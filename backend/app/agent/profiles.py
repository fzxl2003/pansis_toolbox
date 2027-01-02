"""Private model settings and the OpenAI-compatible transport."""

import http.client
import ipaddress
import json
import os
import socket
import ssl
import threading
import uuid
from urllib.parse import urlsplit

from cryptography.fernet import Fernet, InvalidToken
from pydantic import BaseModel, Field, SecretStr

from backend.app.core.config import get_settings
from backend.app.core.errors import ToolboxError
from backend.app.db.database import _ensure_column, connection_context

_lock = threading.Lock()


class ModelOption(BaseModel):
    model: str = Field(min_length=1, max_length=160)
    window: int = Field(ge=4096, le=10000000, default=128000)


class Profile(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    baseUrl: str = Field(min_length=1, max_length=500)
    model: str = Field(default="", max_length=160)
    models: list[ModelOption] | None = None
    defaultIndex: int = Field(default=0, ge=0)
    apiKey: SecretStr = SecretStr("")
    window: int = Field(ge=4096, le=10000000, default=128000)


def cipher():
    path = get_settings().storage_dir / "data" / "agent.key"
    with _lock:
        path.parent.mkdir(exist_ok=True, parents=True)
        if not path.exists():
            with os.fdopen(
                os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb"
            ) as f:
                f.write(Fernet.generate_key())
        return Fernet(path.read_bytes())


def db(conn):
    conn.execute("""CREATE TABLE IF NOT EXISTS agent_profiles (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL, baseUrl TEXT NOT NULL, model TEXT NOT NULL, window INTEGER NOT NULL,
    secret BLOB NOT NULL, version INTEGER DEFAULT 1, UNIQUE(owner,name))""")
    with _lock:
        _ensure_column(
            conn, "agent_profiles", "extraModels", "TEXT NOT NULL DEFAULT '[]'"
        )
        _ensure_column(
            conn, "agent_profiles", "defaultIndex", "INTEGER NOT NULL DEFAULT 0"
        )
    return conn


def with_models(row):
    data = dict(row)
    data["models"] = json.loads(data.pop("extraModels"))
    data["models"].insert(
        data["defaultIndex"], dict(model=data["model"], window=data["window"])
    )
    return data


def profiles(uid):
    with connection_context() as conn:
        return [
            with_models(row)
            for row in db(conn).execute(
                "SELECT id,name,baseUrl,model,window,version,extraModels,defaultIndex FROM agent_profiles WHERE owner=? ORDER BY rowid",
                (uid,),
            )
        ]


def resolve(uid, pid, model=None):
    with connection_context() as conn:
        row = (
            db(conn)
            .execute("SELECT * FROM agent_profiles WHERE id=? AND owner=?", (pid, uid))
            .fetchone()
        )
    if not row:
        raise ToolboxError("PROFILE", "请先选择有效的个人模型配置", 404)
    data = with_models(row)
    if model is not None:
        option = next((m for m in data["models"] if m["model"] == model), None)
        if not option:
            raise ToolboxError("MODEL", "此配置中没有该模型，请重新选择", 400)
        data.update(option)
    try:
        data["key"] = cipher().decrypt(data.pop("secret")).decode()
    except InvalidToken:
        raise ToolboxError("KEY", "无法解密，请检查加密密钥或重新配置")
    return data


def endpoint(url):
    try:
        u = urlsplit(url)
        if (
            u.scheme == "https"
            and u.hostname
            and not (u.username or u.password or u.query or u.fragment)
            and (u.port or 443) > 0
        ):
            return u
    except ValueError:
        pass
    raise ToolboxError("URL", "请填写 HTTPS 服务地址，不含凭据、查询参数或锚点")


def save(uid, p, pid=None):
    url = p.baseUrl.strip().rstrip("/")
    endpoint(url)
    key = p.apiKey.get_secret_value().strip()
    if not key and pid:
        old = resolve(uid, pid)
        if old["baseUrl"] == url:
            key = old["key"]
    models = (
        [dict(model=p.model.strip(), window=p.window)]
        if p.models is None
        else [dict(model=m.model.strip(), window=m.window) for m in p.models]
    )
    names = {m["model"] for m in models}
    if not models or "" in names or len(names) != len(models):
        raise ToolboxError("MODEL", "请至少填写一个模型，模型名称不能为空或重复")
    if not key or not p.name.strip():
        raise ToolboxError("KEY", "名称、模型和密钥不能为空，更换地址时须重新填写密钥")
    import sqlite3

    if p.defaultIndex >= len(models):
        raise ToolboxError("MODEL", "所选默认模型不存在")
    default = models.pop(p.defaultIndex)
    values = (
        p.name.strip(),
        url,
        default["model"],
        default["window"],
        json.dumps(models),
        p.defaultIndex,
        cipher().encrypt(key.encode()),
    )
    try:
        with connection_context() as conn:
            if pid:
                if (
                    not db(conn)
                    .execute(
                        "UPDATE agent_profiles SET name=?,baseUrl=?,model=?,window=?,extraModels=?,defaultIndex=?,secret=?,version=version+1 WHERE id=? AND owner=?",
                        (*values, pid, uid),
                    )
                    .rowcount
                ):
                    raise ToolboxError("PROFILE", "配置不存在", 404)
            else:
                pid = uuid.uuid4().hex
                db(conn).execute(
                    "INSERT INTO agent_profiles(name,baseUrl,model,window,extraModels,defaultIndex,secret,id,owner) VALUES(?,?,?,?,?,?,?,?,?)",
                    (*values, pid, uid),
                )
    except sqlite3.IntegrityError:
        raise ToolboxError("NAME", "配置名称已存在")
    return {"id": pid}


class PublicHTTPS(http.client.HTTPSConnection):
    """Pin the validated public address while retaining hostname TLS checks."""

    def connect(self):
        for *_, address in socket.getaddrinfo(
            self.host, self.port, type=socket.SOCK_STREAM
        ):
            ip = ipaddress.ip_address(address[0])
            if not ip.is_global or ip.is_multicast:
                raise ToolboxError("URL", "模型服务必须使用公网 HTTPS 地址")
            try:
                raw = socket.create_connection(address[:2], self.timeout)
            except OSError:
                continue
            self.sock = ssl.create_default_context().wrap_socket(
                raw, server_hostname=self.host
            )
            return
        raise OSError()


def stream_reply(response, emit):
    """Reassemble split OpenAI tool arguments. Only display public text."""
    message = {"role": "assistant", "content": ""}
    calls = {}
    usage = {}
    finished = False
    size = 0
    for line in response:
        size += len(line)
        if size > 8_000_000:
            raise ValueError("response too large")
        if not line.startswith(b"data:"):
            continue
        body = line[5:].strip()
        if body == b"[DONE]":
            break
        chunk = json.loads(body)
        if chunk.get("usage"):
            usage = chunk["usage"]
        for choice in chunk.get("choices", []):
            if choice.get("index", 0) != 0:
                continue
            delta = choice.get("delta") or {}
            for key in ("content", "reasoning_content"):
                if delta.get(key):
                    message[key] = message.get(key, "") + delta[key]
                    if key == "content":
                        emit(message[key])
            for part in delta.get("tool_calls") or []:
                call = calls.setdefault(
                    part["index"],
                    dict(
                        id="", type="function", function={"name": "", "arguments": ""}
                    ),
                )
                if part.get("id"):
                    call["id"] = part["id"]
                for key in ("name", "arguments"):
                    call["function"][key] += (part.get("function") or {}).get(key) or ""
            if choice.get("finish_reason") in ("stop", "tool_calls"):
                finished = True
    if not finished:
        raise ToolboxError("MODEL", "模型响应中断或达到输出限制，未执行未完成的命令")
    if calls:
        message["tool_calls"] = list(calls.values())
    return message, usage


def complete(profile, messages, tools=None, emit=None):
    u = endpoint(profile["baseUrl"])
    payload = {
        "model": profile["model"],
        "messages": messages,
        "stream": emit is not None,
    }
    if tools:
        payload["tools"] = tools
    conn = PublicHTTPS(u.hostname, u.port, timeout=120)
    try:
        conn.request(
            "POST",
            u.path.rstrip("/") + "/chat/completions",
            json.dumps(payload, ensure_ascii=False).encode(),
            {
                "Authorization": "Bearer " + profile["key"],
                "Content-Type": "application/json",
            },
        )
        response = conn.getresponse()
        if response.status != 200:
            raise ToolboxError(
                "MODEL", f"模型服务返回 HTTP {response.status}，请检查地址、模型与密钥"
            )
        if emit and "event-stream" in response.getheader("Content-Type", ""):
            return stream_reply(response, emit)
        data = json.loads(response.read(8_000_000))
        choice = data["choices"][0]
        if choice.get("finish_reason") not in ("stop", "tool_calls", None):
            raise ToolboxError("MODEL", "模型未完成响应，已停止执行")
        msg = choice["message"]
        if not isinstance(msg, dict):
            raise ValueError()
        return msg, data.get("usage") or {}
    except (
        OSError,
        ValueError,
        http.client.HTTPException,
        KeyError,
        IndexError,
        TypeError,
    ):
        raise ToolboxError("MODEL", "模型服务连接失败或返回格式不兼容")
    finally:
        conn.close()
