"""One short-lived, loopback-only SDK bridge per turn.

Harness owns the tool loop. The platform projects the selected history into the
first request and translates SDK Messages blocks to Chat Completions. SSH has a
separate capability and is absent from ordinary turns.
"""

import json
import os
import secrets
import signal
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from backend.app.core.config import get_settings
from backend.app.core.errors import ToolboxError

from . import profiles, storage


def encode(stream, msg, usage):
    def send(event, **kw):
        data = json.dumps(dict(type=event, **kw))
        stream.write(f"event: {event}\ndata: {data}\n\n".encode())

    send(
        "message_start",
        message=dict(
            id="msg_" + storage.ident(),
            type="message",
            role="assistant",
            model="deepseek-v4-flash",
            content=[],
            usage=dict(input_tokens=usage.get("prompt_tokens", 0), output_tokens=0),
        ),
    )
    index = 0
    if msg.get("content"):
        send(
            "content_block_start", index=index, content_block=dict(type="text", text="")
        )
        send(
            "content_block_delta",
            index=index,
            delta=dict(type="text_delta", text=msg["content"]),
        )
        send("content_block_stop", index=index)
        index += 1
    calls = msg.get("tool_calls") or []
    for call in calls:
        send(
            "content_block_start",
            index=index,
            content_block=dict(
                type="tool_use", name=call["function"]["name"], id=call["id"], input={}
            ),
        )
        send(
            "content_block_delta",
            index=index,
            delta=dict(
                type="input_json_delta", partial_json=call["function"]["arguments"]
            ),
        )
        send("content_block_stop", index=index)
        index += 1
    send(
        "message_delta",
        delta=dict(stop_reason="tool_use" if calls else "end_turn", stop_sequence=None),
        usage=dict(output_tokens=usage.get("completion_tokens", 0)),
    )
    send("message_stop")


class Relay(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        run = self.server.run
        path = self.path
        if path not in [
            self.server.prefix + "/ssh",
            self.server.prefix + "/v1/messages",
        ]:
            return self.send_error(404)
        try:
            run.check()
            n = int(self.headers["Content-Length"])
            if not 0 < n <= 32_000_000:
                raise ToolboxError("SIZE", "会话运行数据过大")
            body = json.loads(self.rfile.read(n))
            if path.endswith("/ssh"):
                if not run.ssh_enabled:
                    return self.send_error(403)
                output = run.ssh(body)
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.end_headers()
                self.wfile.write(output.encode())
                return
            tools = body.get("tools", [])
            if [t["name"] for t in tools] != (["ssh_exec"] if run.ssh_enabled else []):
                raise ToolboxError("TOOLS", "Harness 工具列表异常，已停止执行")
            definitions = [
                {
                    "type": "function",
                    "function": {
                        "name": t["name"],
                        "description": t["description"],
                        "parameters": t["input_schema"],
                    },
                }
                for t in tools
            ]
            if run.rounds:
                blocks = body["messages"][-1]["content"]
                results = [b for b in blocks if b["type"] == "tool_result"]
                if not results:
                    raise ToolboxError("LOOP", "模型未收到工具结果，已停止")
                for block in results:
                    content = block["content"]
                    text = (
                        content
                        if isinstance(content, str)
                        else "\n".join(
                            c["text"] for c in content if c["type"] == "text"
                        )
                    )
                    run.history.append(
                        dict(
                            role="tool", tool_call_id=block["tool_use_id"], content=text
                        )
                    )
            run.check()
            run.authorize()
            run.rounds += 1
            run.notify(
                "正在生成回答"
                if not run.ssh_enabled
                else f"正在分析 · 第 {run.rounds} 轮"
            )
            msg, usage = profiles.complete(
                run.profile, run.history, definitions, emit=run.preview
            )
            run.check()
            run.record_input(definitions)
            run.delivered()
            run.history.append(msg)
            run.expected = list(msg.get("tool_calls") or [])
            if any(
                c["function"]["name"] != "ssh_exec" or not run.ssh_enabled
                for c in run.expected
            ):
                raise ToolboxError("TOOLS", "模型返回未授权的工具调用")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            if not run.show_output and not run.expected:
                # The SDK keeps a session transcript. Withhold the private final
                # answer there too, while letting all SSH calls finish normally.
                run.private_reply = msg.get("content")
                msg = {"content": "结果已交给调用工具处理。"}
            encode(self.wfile, msg, usage)
        except Exception as e:
            run.fail(e)
            self.send_error(400)


def execute(run, resume):
    root = storage.directory(run.uid) / "sessions" / run.cid
    # pkg unpacks ~105 MB of immutable runtime packages under HOME. Keep the
    # package cache separate from dsh_home, which is always conversation-private.
    runtime_home = (get_settings().storage_dir / "data" / "agent-runtime").resolve()
    runtime_home.mkdir(parents=True, exist_ok=True, mode=0o700)
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with ThreadingHTTPServer(("127.0.0.1", 0), Relay) as server:
        server.run = run
        server.prefix = "/" + secrets.token_urlsafe(32)
        threading.Thread(target=server.serve_forever, args=(0.1,), daemon=True).start()
        env = {
            k: os.environ[k]
            for k in ("PATH", "LANG", "SYSTEMROOT", "TMPDIR", "TEMP", "TMP")
            if k in os.environ
        }
        env.update(
            HOME=str(runtime_home),
            TOOLBOX_BRIDGE=f"http://127.0.0.1:{server.server_port}{server.prefix}",
        )
        try:
            with subprocess.Popen(
                [sys.executable, "-I", str(Path(__file__).with_name("worker.py"))],
                env=env,
                cwd=root,
                start_new_session=True,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            ) as proc:
                try:
                    payload = json.dumps(
                        dict(
                            marker=run.rid,
                            id=run.cid,
                            resume=resume,
                            ssh=bool(run.ssh_enabled),
                        )
                    ).encode()
                    while True:
                        run.check()
                        try:
                            out, _ = proc.communicate(payload, timeout=0.25)
                            break
                        except subprocess.TimeoutExpired:
                            payload = None
                    run.check()
                    if proc.returncode or not out:
                        raise ToolboxError(
                            "HARNESS",
                            "Harness 启动或会话恢复失败，请检查 SDK 版本及运行环境",
                        )
                    text = json.loads(out)
                    return text if run.show_output else run.private_reply
                finally:
                    if proc.poll() is None:
                        if os.name == "posix":
                            try:
                                os.killpg(proc.pid, signal.SIGTERM)
                            except ProcessLookupError:
                                pass
                        else:
                            proc.kill()
        finally:
            server.shutdown()
