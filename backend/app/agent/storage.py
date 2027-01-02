"""One conversation store per account, independent of all calling tools."""

import json
import shutil
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from backend.app.core.config import get_settings
from backend.app.core.errors import ToolboxError
from backend.app.db.database import _ensure_column

_schema_lock = threading.Lock()
DAY = 86400


def ident():
    return uuid.uuid4().hex


def directory(uid):
    base = get_settings().storage_dir.resolve() / "user_data"
    root = base / uid / "conversations"
    if not uid or Path(uid).name != uid or uid in (".", "..") or root.resolve() != root:
        raise ValueError("Invalid user directory")
    return root


@contextmanager
def connect(uid, write=False):
    root = directory(uid)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(root / "data.db", timeout=10)
    db.row_factory = sqlite3.Row
    try:
        db.executescript("""
        PRAGMA foreign_keys=ON;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS conversations(
          id TEXT PRIMARY KEY,title TEXT,initiator TEXT,toolId TEXT,toolName TEXT,temporary INTEGER,
          created REAL,updated REAL,expires REAL,source TEXT,sourceSeq INTEGER,
          profileId TEXT,baseUrl TEXT,sessionReady INTEGER DEFAULT 0,summaryId TEXT,revision INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS runs(
          id TEXT PRIMARY KEY,cid TEXT REFERENCES conversations ON DELETE CASCADE,
          toolId TEXT,action TEXT,serverId TEXT,target TEXT,profileId TEXT,model TEXT,version INTEGER,
          status TEXT,started REAL,ended REAL,error TEXT);
        CREATE UNIQUE INDEX IF NOT EXISTS single_run ON runs(cid) WHERE ended IS NULL;
        CREATE TABLE IF NOT EXISTS run_results(
          rid TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
          structured INTEGER NOT NULL, private_value TEXT);
        CREATE TABLE IF NOT EXISTS run_prompts(
          rid TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
          prompt TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS model_inputs(
          rid TEXT REFERENCES runs(id) ON DELETE CASCADE,
          step INTEGER,summaryId TEXT,through INTEGER,tools TEXT,extra TEXT,
          PRIMARY KEY(rid,step));
        CREATE TABLE IF NOT EXISTS messages(
          seq INTEGER PRIMARY KEY AUTOINCREMENT,cid TEXT REFERENCES conversations ON DELETE CASCADE,
          rid TEXT,kind TEXT,content TEXT,details TEXT,created REAL);
        CREATE INDEX IF NOT EXISTS timeline ON messages(cid,seq);
        CREATE TABLE IF NOT EXISTS summaries(
          id TEXT PRIMARY KEY,cid TEXT REFERENCES conversations ON DELETE CASCADE,
          through INTEGER,content TEXT,previous TEXT,created REAL);
        CREATE TABLE IF NOT EXISTS garbage(id TEXT PRIMARY KEY);
        """)
        with _schema_lock:
            if _ensure_column(db, "conversations", "model", "TEXT"):
                db.execute(
                    "UPDATE conversations SET model=(SELECT model FROM runs WHERE cid=conversations.id ORDER BY rowid DESC LIMIT 1)"
                )
                db.commit()
        if write:
            db.execute("BEGIN IMMEDIATE")
        yield db
        db.commit()
    finally:
        db.close()


def active(db, cid):
    row = db.execute(
        "SELECT * FROM runs WHERE cid=? ORDER BY rowid DESC LIMIT 1", (cid,)
    ).fetchone()
    return dict(row) if row else None


def get(db, cid, idle=False):
    row = db.execute("SELECT * FROM conversations WHERE id=?", (cid,)).fetchone()
    run = active(db, cid) if row else None
    busy = run and run["ended"] is None
    if not row or (row["expires"] and row["expires"] <= time.time() and not busy):
        raise ToolboxError("MISSING", "对话不存在或已过期", 404)
    if idle and busy:
        raise ToolboxError("BUSY", "请先等待当前任务完成", 409)
    return dict(row)


def touch(db, cid):
    now = time.time()
    db.execute(
        "UPDATE conversations SET revision=revision+1,updated=?,expires=CASE WHEN temporary THEN ? END WHERE id=?",
        (now, now + DAY, cid),
    )


def append(db, cid, rid, kind, content, details=None, created=None):
    return db.execute(
        "INSERT INTO messages(cid,rid,kind,content,details,created) VALUES(?,?,?,?,?,?)",
        (
            cid,
            rid,
            kind,
            content,
            json.dumps(details or {}, ensure_ascii=False),
            created or time.time(),
        ),
    ).lastrowid


def timeline(db, cid):
    return [
        dict(r, details=json.loads(r["details"]))
        for r in db.execute("SELECT * FROM messages WHERE cid=? ORDER BY seq", (cid,))
    ]


def summary(db, c):
    if c["summaryId"]:
        return dict(
            db.execute(
                "SELECT * FROM summaries WHERE id=? AND cid=?",
                (c["summaryId"], c["id"]),
            ).fetchone()
        )


def create(db, title, temporary, profile, tool=None, source=None):
    old = get(db, source, True) if source else None
    history = timeline(db, source) if source else []
    cid = ident()
    now = time.time()
    if old:
        temporary = old["temporary"]
        title = old["title"][:66] + " · 副本"
    db.execute(
        """INSERT INTO conversations(id,title,initiator,toolId,toolName,temporary,created,updated,expires,source,sourceSeq,profileId,baseUrl)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (
            cid,
            title[:80],
            "tool" if tool else "user",
            tool.tool_id if tool else None,
            tool.manifest.name if tool else None,
            int(temporary),
            now,
            now,
            now + DAY if temporary else None,
            source,
            history[-1]["seq"] if history else None,
            profile["id"],
            profile["baseUrl"],
        ),
    )
    if old:
        db.execute("UPDATE conversations SET model=? WHERE id=?", (old["model"], cid))
        sm = summary(db, old)
        for item in history:
            seq = append(
                db,
                cid,
                None,
                item["kind"],
                item["content"],
                item["details"],
                item["created"],
            )
            if sm and item["seq"] == sm["through"]:
                sid = ident()
                db.execute(
                    "INSERT INTO summaries VALUES(?,?,?,?,?,?)",
                    (sid, cid, seq, sm["content"], None, now),
                )
                db.execute(
                    "UPDATE conversations SET summaryId=? WHERE id=?", (sid, cid)
                )
    return cid


def listing(uid):
    with connect(uid) as db:
        return [
            dict(r)
            for r in db.execute(
                """SELECT c.*, (SELECT status FROM runs WHERE cid=c.id ORDER BY rowid DESC LIMIT 1) AS status
        FROM conversations c WHERE expires IS NULL OR expires>? OR EXISTS(SELECT 1 FROM runs WHERE cid=c.id AND ended IS NULL) ORDER BY updated DESC""",
                (time.time(),),
            )
        ]


def sweep(uid):
    root = directory(uid)
    with connect(uid, True) as db:
        for (cid,) in db.execute("SELECT id FROM garbage").fetchall():
            path = root / "sessions" / cid
            if path.exists():
                try:
                    shutil.rmtree(path)
                except OSError:
                    continue
            db.execute("DELETE FROM garbage WHERE id=?", (cid,))


def cleanup(uid, start=None, end=None, *, expired=False, cid=None, selection=None):
    with connect(uid, True) as db:
        if cid:
            get(db, cid, True)
        rows = db.execute(
            """SELECT id,revision FROM conversations WHERE updated>=? AND updated<?
            AND NOT EXISTS(SELECT 1 FROM runs WHERE cid=conversations.id AND ended IS NULL)
            AND (? IS NULL OR id=?) AND (?=0 OR expires<=?)""",
            (
                start or 0,
                end if end is not None else 1e12,
                cid,
                cid,
                expired,
                time.time(),
            ),
        )
        matches = {r[0]: r[1] for r in rows}
        if not expired and not cid and selection is None:
            return matches
        ids = [
            (k,)
            for k, v in matches.items()
            if selection is None or selection.get(k) == v
        ]
        db.executemany("INSERT OR IGNORE INTO garbage VALUES(?)", ids)
        db.executemany("DELETE FROM conversations WHERE id=?", ids)
    sweep(uid)
    if ids:
        with connect(uid) as db:
            db.execute("VACUUM")
    return {"deleted": len(ids)}


def housekeeping(restart=False):
    for path in (get_settings().storage_dir / "user_data").glob(
        "*/conversations/data.db"
    ):
        uid = path.parents[1].name
        if restart:
            with connect(uid, True) as db:
                db.execute(
                    "UPDATE runs SET status='interrupted',ended=?,error='服务已重启，远端状态未知' WHERE ended IS NULL",
                    (time.time(),),
                )
        cleanup(uid, expired=True)
