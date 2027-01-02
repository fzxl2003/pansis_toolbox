import asyncio
import json
from datetime import date, datetime, timezone

from fastapi import APIRouter, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from backend.app.agent import profiles
from backend.app.agent import storage as st
from backend.app.core.config import get_settings
from backend.app.core.errors import ToolboxError
from backend.app.core.security import require_admin, require_user
from backend.app.db.database import connection_context
from backend.app.services import agent_service as agent

router = APIRouter()


def token(request):
    return request.cookies.get(get_settings().session_cookie_name)


DEBUG_KEY = "agent.context_debug"


class DebugSetting(BaseModel):
    enabled: bool


def debug_enabled():
    with connection_context() as db:
        row = db.execute(
            "SELECT value FROM platform_settings WHERE key=?", (DEBUG_KEY,)
        ).fetchone()
    return bool(row and row["value"] == "true")


@router.get("/settings/agent-debug")
def get_debug(request: Request, response: Response):
    require_user(request)
    response.headers["Cache-Control"] = "private, no-store"
    return {"enabled": debug_enabled()}


@router.put("/settings/agent-debug")
def set_debug(request: Request, body: DebugSetting):
    require_admin(request)
    with connection_context() as db:
        db.execute(
            """INSERT INTO platform_settings(key,value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP)
               ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at""",
            (DEBUG_KEY, json.dumps(body.enabled)),
        )
    return body


@router.get("/conversations/{cid}/context")
def context(request: Request, cid: str, response: Response, runId: str | None = None):
    uid = require_user(request).id
    if not debug_enabled():
        raise ToolboxError("DEBUG_DISABLED", "管理员已关闭上下文调试", 403)
    response.headers["Cache-Control"] = "private, no-store"
    with st.connect(uid) as db:
        db.execute("BEGIN")
        conversation = st.get(db, cid)
        history = agent.project(db, conversation)
        items = st.timeline(db, cid)
        runs = [
            dict(row)
            for row in db.execute(
                """SELECT r.id,r.toolId,r.action,r.target,r.model,r.status,r.started,r.ended,r.error,p.prompt
               FROM runs r LEFT JOIN run_prompts p ON r.id=p.rid WHERE r.cid=? ORDER BY r.rowid DESC""",
                (cid,),
            )
        ]
        summaries = [
            dict(row)
            for row in db.execute(
                "SELECT id,through,content,created FROM summaries WHERE cid=? ORDER BY rowid DESC",
                (cid,),
            )
        ]
        user_turns = {
            m["rid"]: m["seq"] for m in items if m["kind"] == "user" and m["rid"]
        }
        for run in runs:
            run["userSeq"] = user_turns.get(run["id"])
        selected = (
            next((r for r in runs if r["id"] == runId), None)
            if runId
            else next((r for r in runs if r["userSeq"]), None)
        )
        if runId and not selected:
            raise ToolboxError("MISSING", "未找到该轮对话", 404)
        records = []
        steps = []
        messages = []
        definitions = []
        if selected:
            records = db.execute(
                "SELECT * FROM model_inputs WHERE rid=? ORDER BY step",
                (selected["id"],),
            ).fetchall()
            if records:
                first = records[0]
                messages = agent.project(
                    db,
                    dict(conversation, summaryId=first["summaryId"]),
                    first["through"],
                )
                definitions = json.loads(first["tools"])
                steps = [json.loads(row["extra"]) for row in records[1:]]
            elif selected["userSeq"]:
                # Never attribute today's prompt or a later summary to a past request.
                messages = agent.project(
                    db, dict(conversation, summaryId=None), selected["userSeq"]
                )
        return dict(
            id=cid,
            title=conversation["title"],
            model=conversation["model"],
            summaryId=conversation["summaryId"],
            history=history,
            historyTokens=agent.estimate(history),
            items=items,
            summaries=summaries,
            runs=runs,
            selected=selected["id"] if selected else None,
            recorded=bool(selected and records),
            messages=messages,
            steps=steps,
            tools=definitions,
            referencePrompt=agent.system_prompt()
            if selected and not selected["prompt"] and not selected["toolId"]
            else None,
        )


@router.get("/settings/agent-profiles")
def list_profiles(request: Request):
    return profiles.profiles(require_user(request).id)


@router.post("/settings/agent-profiles")
def create_profile(request: Request, body: profiles.Profile):
    return profiles.save(require_user(request).id, body)


@router.put("/settings/agent-profiles/{pid}")
def update_profile(request: Request, pid: str, body: profiles.Profile):
    return profiles.save(require_user(request).id, body, pid)


@router.delete("/settings/agent-profiles/{pid}")
def delete_profile(request: Request, pid: str):
    with connection_context() as db:
        profiles.db(db).execute(
            "DELETE FROM agent_profiles WHERE owner=? AND id=?",
            (require_user(request).id, pid),
        )
    return {"ok": True}


class ModelTest(BaseModel):
    model: str | None = None


@router.post("/settings/agent-profiles/{pid}/test")
def test_profile(request: Request, pid: str, body: ModelTest | None = None):
    p = profiles.resolve(require_user(request).id, pid, body.model if body else None)
    answer, _ = profiles.complete(
        p, [dict(role="user", content="Reply only OK")], emit=lambda _: None
    )
    if not (answer.get("content") or "").strip():
        raise ToolboxError("MODEL", "模型没有返回文本，请检查模型与服务配置")
    return {"ok": True, "model": p["model"]}


@router.get("/conversations")
def listing(request: Request):
    return st.listing(require_user(request).id)


class Range(BaseModel):
    start: date | None = None
    end: date | None = None
    selection: dict[str, int] | None = None


@router.post("/conversations/cleanup")
def cleanup(request: Request, body: Range):
    uid = require_user(request).id

    def first(d):
        return datetime(d.year, d.month, d.day, tzinfo=timezone.utc).timestamp()

    return st.cleanup(
        uid,
        first(body.start) if body.start else None,
        first(body.end) + 86400 if body.end else None,
        selection=body.selection,
    )


@router.post("/conversations")
def create(request: Request, body: agent.Turn):
    if body.mode != "new":
        raise ToolboxError("MODE", "请选择新建对话")
    return agent.start(require_user(request), body, token=token(request))


@router.get("/conversations/{cid}")
def detail(request: Request, cid: str):
    uid = require_user(request).id
    with st.connect(uid) as db:
        c = st.get(db, cid)
        count = agent.estimate(agent.project(db, c))
        items = st.timeline(db, cid)
        for item in items:
            item["details"].pop("sent", None)
            item["details"].pop("output", None)
        return dict(
            **c,
            run=st.active(db, cid),
            items=items,
            summary=st.summary(db, c),
            tokens=count,
        )


@router.get("/conversations/{cid}/messages/{seq}/delivery")
def delivery(request: Request, cid: str, seq: int):
    with st.connect(require_user(request).id) as db:
        st.get(db, cid)
        row = db.execute(
            "SELECT details FROM messages WHERE seq=? AND cid=? AND kind='command'",
            (seq, cid),
        ).fetchone()
        if not row:
            raise ToolboxError("CALL", "记录不存在", 404)
        return {"content": json.loads(row["details"]).get("sent")}


@router.post("/conversations/{cid}/turns")
def turn(request: Request, cid: str, body: agent.Turn):
    return agent.start(
        require_user(request),
        body.model_copy(update=dict(mode="continue", conversationId=cid)),
        token=token(request),
    )


@router.post("/conversations/{cid}/compact")
def compact(request: Request, cid: str, body: agent.Turn):
    return agent.start(
        require_user(request),
        body.model_copy(update=dict(mode="continue", conversationId=cid)),
        token=token(request),
        compact=True,
    )


@router.post("/conversations/{cid}/restore")
def restore(request: Request, cid: str):
    uid = require_user(request).id
    with st.connect(uid, True) as db:
        c = st.get(db, cid, True)
        sm = st.summary(db, c)
        if sm:
            c["summaryId"] = sm["previous"]
            if (
                agent.estimate(agent.project(db, c))
                >= profiles.resolve(uid, c["profileId"], c["model"])["window"]
            ):
                raise ToolboxError("WINDOW", "上一版本超出模型窗口")
            db.execute(
                "UPDATE conversations SET summaryId=? WHERE id=?", (sm["previous"], cid)
            )
            st.touch(db, cid)
    return {"ok": True}


@router.post("/conversations/{cid}/copy")
def copy(request: Request, cid: str):
    uid = require_user(request).id
    with st.connect(uid, True) as db:
        c = st.get(db, cid, True)
        return {
            "conversationId": st.create(
                db, "", False, dict(id=c["profileId"], baseUrl=c["baseUrl"]), source=cid
            )
        }


@router.delete("/conversations/{cid}")
def remove(request: Request, cid: str):
    return st.cleanup(require_user(request).id, cid=cid)


class Decision(BaseModel):
    approvalId: str
    allow: bool


@router.post("/agent/runs/{rid}/decision")
def decide(request: Request, rid: str, body: Decision):
    run = agent.lookup(require_user(request).id, rid)
    run.authorize()
    run.decide(body.approvalId, body.allow)
    return {"ok": True}


@router.post("/agent/runs/{rid}/cancel")
def cancel(request: Request, rid: str):
    agent.lookup(require_user(request).id, rid).cancel.set()
    return {"ok": True}


@router.get("/agent/runs/{rid}/events")
async def events(request: Request, rid: str):
    uid = require_user(request).id

    async def stream():
        last = 0
        while True:
            try:
                run = agent.lookup(uid, rid)
            except ToolboxError:
                yield 'data: {"done":true}\n\n'
                break
            if run.sequence != last:
                last = run.sequence
                data = json.dumps(
                    dict(
                        progress=run.progress,
                        approval=run.approval,
                        partial=run.partial,
                    )
                )
                yield f"id: {last}\ndata: {data}\n\n"
            await asyncio.sleep(0.25)

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )
