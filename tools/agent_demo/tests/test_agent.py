import json
import socket
import threading
import time
from importlib.util import find_spec

import paramiko
import pytest
from fastapi.testclient import TestClient

from backend.app.agent import profiles
from backend.app.agent import storage as st
from backend.app.core.config import get_settings
from backend.app.core.errors import ToolboxError
from backend.app.main import create_app
from backend.app.services import agent_service, auth_service, ssh_server_service


@pytest.fixture
def client(tmp_path, monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "platform_db_path", tmp_path / "platform.db")
    monkeypatch.setattr(settings, "storage_dir", tmp_path)
    with TestClient(create_app()) as c:
        u, t = auth_service.login(
            settings.default_admin_username, settings.default_admin_password
        )
        c.cookies.set(settings.session_cookie_name, t)
        c.user = u
        c.profile = c.post(
            "/api/settings/agent-profiles",
            json=dict(
                name="demo",
                model="deepseek-v4-flash",
                baseUrl="https://api.deepseek.com",
                apiKey="mock-key",
            ),
        ).json()["id"]
        yield c


def test_isolation_cleanup(client):
    uid = client.user.id
    assert "mock-key" not in client.get("/api/settings/agent-profiles").text
    assert not profiles.profiles("other")
    with pytest.raises(ToolboxError):
        profiles.resolve("other", client.profile)
    p = profiles.resolve(uid, client.profile)
    with st.connect(uid, True) as db:
        a = st.create(db, "one", True, p)
        b = st.create(db, "two", False, p)
        db.execute("UPDATE conversations SET expires=0.1 WHERE id=?", (a,))
    assert not st.listing("other")
    st.cleanup(uid, expired=True)
    assert [r["id"] for r in st.listing(uid)] == [b]
    pre = st.cleanup(uid)
    with st.connect(uid, True) as db:
        st.touch(db, b)
    assert not st.cleanup(uid, selection=pre)["deleted"]
    assert st.cleanup(uid, selection=st.cleanup(uid))["deleted"] == 1


def wait(c, cid, approval=None):
    for _ in range(500):
        d = c.get("/api/conversations/" + cid).json()
        if d["run"]["ended"]:
            assert not d["run"]["error"], d
            return d
        if d["run"]["status"] == "waiting" and approval is not None:
            rid = d["run"]["id"]
            info = agent_service.lookup(c.user.id, rid).approval
            if info:
                path = "/api/agent/runs/" + rid + "/decision"
                data = dict(approvalId=info["id"], allow=approval)
                assert c.post(path, json=data).status_code == 200
                assert c.post(path, json=data).status_code in (404, 409)
                approval = None
        time.sleep(0.08)
    pytest.fail("timeout")


class SampleSSH(paramiko.ServerInterface):
    def check_auth_password(self, username, password):
        return paramiko.AUTH_SUCCESSFUL

    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_SUCCEEDED

    def check_channel_exec_request(self, channel, command):
        self.calls.append(command)

        def reply():
            time.sleep(0.03)
            channel.send(b"disk: 42%")
            channel.send_exit_status(0)
            channel.close()

        threading.Thread(target=reply, daemon=True).start()
        return True


@pytest.mark.skipif(not find_spec("deepseek_harness"), reason="install agent extra")
def test_harness_roundtrip(client, monkeypatch):
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen(1)
    ssh = SampleSSH()
    ssh.calls = []

    def serve():
        conn, _ = sock.accept()
        t = paramiko.Transport(conn)
        t.add_server_key(paramiko.RSAKey.generate(2048))
        t.start_server(server=ssh)
        while t.is_active():
            ch = t.accept(5)
            if ch:
                while not ch.closed:
                    time.sleep(0.01)

    threading.Thread(target=serve, daemon=True).start()
    server = ssh_server_service.create_server(
        dict(
            name="test",
            host="127.0.0.1",
            port=sock.getsockname()[1],
            sshUsername="test",
            authType="password",
            sshPassword="demo",
        ),
        client.user,
    )
    seen = []

    def fake(p, messages, tools=None, emit=None):
        seen.append(json.loads(json.dumps(messages)))
        if not tools:
            return dict(
                role="assistant",
                content="summary" if "概括" in messages[0]["content"] else "plain",
            ), {}
        if messages[-1]["role"] == "tool":
            if "InspectionReport" in messages[0]["content"]:
                text = json.dumps(
                    dict(
                        severity="normal",
                        summary="private-final",
                        findings=["42%"],
                        suggestions=[],
                    )
                )
                emit(text)
                return dict(role="assistant", content=text), {}
            return dict(role="assistant", content="result"), {}
        args = dict(command=messages[-1]["content"], purpose="test")
        return dict(
            role="assistant",
            content=None,
            tool_calls=[
                dict(
                    type="function",
                    id="call_" + st.ident(),
                    function=dict(name="ssh_exec", arguments=json.dumps(args)),
                )
            ],
        ), {}

    monkeypatch.setattr(profiles, "complete", fake)
    cfg = dict(profileId=client.profile)
    cid = client.post(
        "/api/conversations", json=dict(**cfg, text="hello" * 100)
    ).json()["conversationId"]
    assert wait(client, cid)["items"][-1]["content"] == "plain"
    path = "/api/conversations/" + cid
    for text, approve in [
        ("df -h", None),
        ("uptime | head", False),
        ("du -sh /var/log", True),
    ]:
        ans = client.post(
            "/api/tools/agent-demo/runs",
            json=dict(
                **cfg,
                serverId=server["id"],
                mode="continue",
                conversationId=cid,
                text=text,
            ),
        )
        assert ans.json()["conversationId"] == cid
        d = wait(client, cid, approve)
        seq = d["items"][-2]["seq"]
        assert (
            client.get(f"{path}/messages/{seq}/delivery").json()["content"]
            == seen[-1][-1]["content"]
        )
    assert ssh.calls == [b"df -h", b"du -sh /var/log"]
    assert client.put("/api/settings/agent-debug", json={"enabled": True}).is_success
    context = client.get(path + "/context").json()
    assert context["recorded"] and context["tools"][0]["function"]["name"] == "ssh_exec"
    assert [
        dict(role="system", content=context["runs"][0]["prompt"]),
        *context["messages"],
        *context["steps"][0],
    ] == seen[-1]
    first_id = context["runs"][-1]["id"]
    assert (
        agent_service.get_result(
            client.user, d["run"]["id"], tool_id="agent_demo", action_id="diagnose"
        )
        == "result"
    )
    report_path = "/api/tools/agent-demo/reports"
    run = client.post(
        report_path,
        json=dict(
            **cfg,
            serverId=server["id"],
            mode="continue",
            conversationId=cid,
            text="du -sh /var/log",
        ),
    ).json()
    assert run["conversationId"] == cid
    private = wait(client, cid, True)
    assert private["items"][-1]["details"]["hidden"]
    assert "private-final" not in json.dumps(private)
    assert "private-final" not in client.get(path + "/context").text
    assert ssh.calls == [b"df -h", b"du -sh /var/log", b"du -sh /var/log"]
    report_url = report_path + "/" + run["runId"]
    assert client.get(report_url).json() == dict(
        status="正常", summary="private-final", findings=["42%"], suggestions=[]
    )
    assert client.get(report_path + "/" + d["run"]["id"]).status_code == 409
    assert client.post(path + "/turns", json=dict(**cfg, text="follow-up")).is_success
    d = wait(client, cid)
    assert d["items"][-1]["content"] == "plain"
    assert "private-final" not in json.dumps(seen[-1])
    assert client.get(report_url).json()["summary"] == "private-final"
    assert client.post(path + "/compact", json=cfg).is_success
    after = wait(client, cid)
    assert after["tokens"] < d["tokens"]
    prior = client.get(path + "/context", params={"runId": first_id}).json()
    assert prior["messages"] == seen[0][1:]
    assert prior["runs"][-1]["prompt"] == seen[0][0]["content"]
    assert prior["history"][0]["content"].endswith("summary")
    assert client.get(path + "/context?runId=unrelated").status_code == 404
    copy = client.post(path + "/copy").json()["conversationId"]
    assert client.delete(path).is_success
    assert client.get(report_url).status_code == 404
    assert (
        client.get("/api/conversations/" + copy).json()["summary"]["content"]
        == "summary"
    )
    sock.close()


def test_profiles_and_default_policy(client):
    c = client
    uid = c.user.id
    cfg = dict(
        name="private",
        model="other",
        baseUrl="https://example.org/v1",
        apiKey="isolated",
    )
    path = "/api/settings/agent-profiles"
    pid = c.post(path, json=cfg).json()["id"]
    assert profiles.resolve(uid, pid)["key"] == "isolated"
    assert profiles.resolve(uid, c.profile)["key"] == "mock-key"
    assert (
        c.put(
            path + "/" + pid,
            json=dict(cfg, apiKey="", baseUrl="https://new.example.org"),
        ).status_code
        == 400
    )
    assert c.delete(path + "/" + pid).is_success
    assert len(profiles.profiles(uid)) == 1
    assert c.get("/api/conversations/other-user").status_code == 404
    assert c.get("/api/tools/agent_demo").json()["agentActions"][0][
        "unregisteredCommandApproval"
    ]
    assert c.post(
        "/api/conversations",
        json={"profileId": c.profile, "serverId": "x", "text": "test"},
    ).status_code in (403, 503)


def test_automatic_summary_and_copy(client, monkeypatch):
    c = client
    uid = c.user.id
    p = profiles.resolve(uid, c.profile)
    with st.connect(uid, True) as db:
        cid = st.create(db, "long", False, p)
        st.append(db, cid, None, "user", "original facts " * 900)
        st.append(db, cid, None, "assistant", "previous reply")
        st.append(db, cid, None, "user", "recent")
    p["window"] = 4096
    from backend.app.agent import harness

    def fake(run, resume):
        assert len(run.history) == 3
        assert "summary" in run.history[1]["content"]
        assert run.history[-1]["content"] == "recent"
        return "done"

    monkeypatch.setattr(harness, "execute", fake)
    monkeypatch.setattr(
        profiles, "complete", lambda *args: ({"content": "summary"}, {})
    )
    run = agent_service.Run(c.user, None, cid, st.ident(), p, None, None, "", "", False)
    run.prepare()
    with st.connect(uid) as db:
        assert st.summary(db, st.get(db, cid))["content"] == "summary"
        assert st.timeline(db, cid)[0]["content"].startswith("original facts")
    assert c.post("/api/conversations/" + cid + "/restore", json={}).is_success


def test_custom_command_default(client, monkeypatch):
    from backend.app.agent import remote
    from backend.app.registry.models import AgentAction

    uid = client.user.id
    profile = profiles.resolve(uid, client.profile)
    with st.connect(uid, True) as db:
        cid = st.create(db, "test", True, profile)
    policy = AgentAction(id="test", unregisteredCommandApproval=False)
    run = agent_service.Run(
        client.user, None, cid, st.ident(), profile, None, policy, "", "test", False
    )
    args = {"command": "df -h | head", "purpose": "preview"}
    run.expected = [dict(id="call", function=dict(arguments=json.dumps(args)))]
    monkeypatch.setattr(run, "authorize", lambda: None)
    monkeypatch.setattr(remote, "execute", lambda r, c: {"stdout": c})
    assert json.loads(run.ssh(args))["stdout"] == args["command"]
    with pytest.raises(ToolboxError):
        run.ssh(args)


def test_streamed_calls_require_complete_response():
    chunks = [
        {"content": "hello", "reasoning_content": "private"},
        {
            "tool_calls": [
                {
                    "index": 0,
                    "id": "1",
                    "function": {"name": "ssh_exec", "arguments": '{"comm'},
                }
            ]
        },
        {"tool_calls": [{"index": 0, "function": {"arguments": 'and":"df"}'}}]},
    ]
    data = [
        b"data: " + json.dumps({"choices": [{"delta": chunk}]}).encode()
        for chunk in chunks
    ]
    with pytest.raises(ToolboxError):
        profiles.stream_reply(data, lambda _: None)
    data.append(b'data: {"choices":[{"finish_reason":"tool_calls"}]}')
    shown = []
    reply, _ = profiles.stream_reply(data, shown.append)
    assert shown == ["hello"]
    assert json.loads(reply["tool_calls"][0]["function"]["arguments"]) == {
        "command": "df"
    }


def test_parallel_commands_have_distinct_approvals(client, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    from backend.app.agent import remote
    from backend.app.registry.models import AgentAction

    profile = profiles.resolve(client.user.id, client.profile)
    with st.connect(client.user.id, True) as db:
        cid = st.create(db, "parallel", False, profile)
    run = agent_service.Run(
        client.user,
        None,
        cid,
        st.ident(),
        profile,
        None,
        AgentAction(id="demo", ssh=True),
        "",
        "target",
        False,
    )
    args = [dict(command=cmd, purpose="check") for cmd in ("uptime", "df -h")]
    run.expected = [
        dict(id=str(i), function=dict(arguments=json.dumps(arg)))
        for i, arg in enumerate(args)
    ]
    monkeypatch.setattr(run, "authorize", run.check)
    executed = []
    monkeypatch.setattr(remote, "execute", lambda r, cmd: executed.append(cmd))

    def pending(command):
        with run.condition:
            assert run.condition.wait_for(
                lambda: run.approval and run.approval["command"] == command, timeout=3
            )
            return run.approval["id"]

    with ThreadPoolExecutor(max_workers=2) as pool:
        try:
            first = pool.submit(run.ssh, args[0])
            first_id = pending("uptime")
            second = pool.submit(run.ssh, args[1])
            run.decide(first_id, False)
            assert "error" in json.loads(first.result(timeout=3))
            second_id = pending("df -h")
            with pytest.raises(ToolboxError):
                run.decide(first_id, True)
            run.decide(second_id, True)
            second.result(timeout=3)
            assert executed == ["df -h"]
        finally:
            run.cancel.set()


def test_policy_rejects_ambiguous_rules():
    from backend.app.registry.models import AgentAction

    rule = dict(command="df -h", purpose="usage", approval=True)
    with pytest.raises(ValueError):
        AgentAction(id="demo", commands=[rule, dict(rule, approval=False)])
    with pytest.raises(ValueError):
        AgentAction(id="demo", conversationModes=[])


def test_multiple_models_one_key(client, monkeypatch):
    c = client
    path = "/api/settings/agent-profiles"
    profile = c.get(path).json()[0]
    first = dict(model="deepseek-v4-flash", window=128000)
    second = dict(model="other/large", window=256000)
    assert profile["models"] == [first]
    edit = path + "/" + c.profile
    config = dict(
        name=profile["name"], baseUrl=profile["baseUrl"], models=[first, second]
    )
    assert c.put(edit, json=config).is_success
    assert c.get(path).json()[0]["models"] == [first, second]
    called = []

    def complete(p, messages, **kwargs):
        called.append((p["model"], p["window"], p["key"]))
        if p["model"] == first["model"]:
            raise ToolboxError("MODEL", "failed")
        return {"content": "ok"}, {}

    monkeypatch.setattr(profiles, "complete", complete)
    for model, status in [
        ("missing", 400),
        (first["model"], 400),
        (second["model"], 200),
    ]:
        assert c.post(edit + "/test", json={"model": model}).status_code == status
    assert called == [(m["model"], m["window"], "mock-key") for m in (first, second)]
    assert c.put(edit, json=dict(config, models=[first, first])).status_code == 400
    assert profiles.resolve(c.user.id, c.profile)["model"] == first["model"]
    assert c.put(edit, json=dict(config, defaultIndex=2)).status_code == 400
    assert c.put(edit, json=dict(config, defaultIndex=1)).is_success
    saved = c.get(path).json()[0]
    assert saved["models"] == [first, second]
    assert saved["defaultIndex"] == 1
    assert profiles.resolve(c.user.id, c.profile)["model"] == second["model"]
    assert c.post(edit + "/test", json={}).json()["model"] == second["model"]
    assert c.post(
        "/api/conversations",
        json=dict(profileId=c.profile, text="hello", model="missing"),
    ).status_code in (400, 503)
    if find_spec("deepseek_harness"):
        from backend.app.agent import harness

        monkeypatch.setattr(
            harness, "execute", lambda run, resume: run.profile["model"]
        )
        cid = c.post(
            "/api/conversations",
            json=dict(profileId=c.profile, text="hello", model=second["model"]),
        ).json()["conversationId"]
        detail = wait(c, cid)
        assert detail["model"] == detail["items"][-1]["content"] == second["model"]
        copy = c.post("/api/conversations/" + cid + "/copy").json()["conversationId"]
        assert c.get("/api/conversations/" + copy).json()["model"] == second["model"]


def test_debug_admin_toggle_and_private_context(client):
    c = client
    path = "/api/settings/agent-debug"
    settings = get_settings()
    admin_token = c.cookies.get(settings.session_cookie_name)
    auth_service.create_user("member", "member", "member-pass")
    user, token = auth_service.login("member", "member-pass")
    with st.connect(user.id, True) as db:
        cid = st.create(
            db, "private", False, dict(id="profile", baseUrl="https://example.org")
        )
        db.execute(
            "INSERT INTO runs(id,cid,started,ended,status) VALUES(?,?,?,?,?)",
            ("old", cid, time.time(), time.time(), "completed"),
        )
        seq = st.append(db, cid, "old", "user", "original message")
        db.execute(
            "INSERT INTO summaries VALUES(?,?,?,?,?,?)",
            ("s", cid, seq, "short summary", None, time.time()),
        )
        db.execute("UPDATE conversations SET summaryId='s' WHERE id=?", (cid,))
        st.append(
            db,
            cid,
            None,
            "command",
            "df -h",
            dict(sent="disk 42%", purpose="disk usage"),
        )
    context = "/api/conversations/" + cid + "/context"
    assert not c.get(path).json()["enabled"]
    assert c.get(context).status_code == 403
    assert c.put(path, json=dict(enabled=True)).is_success
    assert c.get(context).status_code == 404
    c.cookies.set(settings.session_cookie_name, token)
    assert c.get(path).json()["enabled"]
    assert c.put(path, json=dict(enabled=False)).status_code == 403
    result = c.get(context)
    assert "no-store" in result.headers["cache-control"]
    for part in ["original message", "short summary", "disk 42%", "df -h"]:
        assert part in result.text
    assert "member-pass" not in result.text
    assert not result.json()["recorded"]
    assert result.json()["runs"][0]["prompt"] is None
    assert "Pansis Toolbox" in result.json()["referencePrompt"]
    c.cookies.set(settings.session_cookie_name, admin_token)
    assert c.put(path, json=dict(enabled=False)).is_success
    c.cookies.set(settings.session_cookie_name, token)
    assert c.get(context).status_code == 403
    assert c.put(path, json=dict(enabled=True)).status_code == 403
    c.cookies.clear()
    assert c.get(context).status_code == 401


def test_output_validation():
    from pydantic import BaseModel

    from backend.app.agent import output

    class Result(BaseModel):
        count: int

    assert output.parse('```json\n{"count":2}\n```', Result)[1].count == 2
    for text in [
        '{"count":"2"}',
        '{"count":true}',
        '{"count":2,"extra":0}',
        '{"count":1,"count":2}',
        '{"count":NaN}',
        '{"count":1e999}',
        "{}",
        'answer: {"count":3}',
        '{"count":',
    ]:
        with pytest.raises(ToolboxError) as exc:
            output.parse(text, Result)
        assert exc.value.code == "INVALID_OUTPUT"


def test_tool_result_visibility_and_failure(client, monkeypatch):
    from pydantic import BaseModel

    from backend.app.agent import harness
    from backend.app.registry.tool_registry import tool_registry

    class Data(BaseModel):
        answer: int

    action = tool_registry.get("agent_demo").manifest.agentActions[0]
    monkeypatch.setattr(action, "ssh", False)
    monkeypatch.setattr(agent_service, "find_spec", lambda name: True)
    c = client
    token = c.cookies.get(get_settings().session_cookie_name)
    tool = dict(tool_id="agent_demo", action_id="diagnose")
    request = agent_service.Turn(profileId=c.profile, text="test")

    def run(text, **options):
        def fake(r, resume):
            r.preview(text)
            assert not r.partial
            return text

        monkeypatch.setattr(harness, "execute", fake)
        task = agent_service.start(c.user, request, token=token, **tool, **options)
        for _ in range(100):
            d = c.get("/api/conversations/" + task["conversationId"]).json()
            if d["run"]["ended"]:
                return d
            time.sleep(0.02)
        pytest.fail("timeout")

    failure = run('{"answer":"secret"}', output_schema=Data)
    assert failure["run"]["status"] == "failed"
    assert "secret" not in json.dumps(failure)
    with pytest.raises(ToolboxError) as exc:
        agent_service.get_result(
            c.user, failure["run"]["id"], **tool, output_schema=Data
        )
    assert exc.value.code == "NO_RESULT"
    public = run('{"answer":7}', output_schema=Data, show_output=True)
    assert json.loads(public["items"][-1]["content"]) == {"answer": 7}
    rid = public["run"]["id"]
    assert agent_service.get_result(c.user, rid, **tool, output_schema=Data).answer == 7
    other = auth_service.create_user("separate", "tester", "password123")
    with pytest.raises(ToolboxError):
        agent_service.get_result(other, rid, **tool, output_schema=Data)
    with pytest.raises(ToolboxError):
        agent_service.get_result(
            c.user, rid, tool_id="agent_demo", action_id="other", output_schema=Data
        )
    private = run("internal-only", show_output=False)
    assert "internal-only" not in json.dumps(private)
    assert (
        agent_service.get_result(c.user, private["run"]["id"], **tool)
        == "internal-only"
    )
