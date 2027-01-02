import time

from backend.app.core.errors import ToolboxError
from backend.app.services import ssh_connection_service as pool
from backend.app.services import ssh_server_service as servers


def target(credentials):
    return "{ssh_username}@{host}:{port}".format(**credentials)


def execute(run, command):
    import paramiko

    server = run.authorize()
    key = (
        servers.load_private_key(
            server["private_key"], server["private_key_passphrase"], paramiko
        )
        if server["auth_type"] != "password"
        else None
    )
    spec = pool.SSHConnectionSpec(
        tool_id=run.tool.tool_id,
        server_id=run.server,
        host=server["host"],
        port=server["port"],
        username=server["ssh_username"],
        password=server["ssh_password"] if key is None else None,
        pkey=key,
        auth_fingerprint=pool.auth_fingerprint(
            run.uid,
            server["ssh_password"],
            server["private_key"],
            server["private_key_passphrase"],
        ),
    )
    out, err = bytearray(), bytearray()
    with pool.borrowed_client(spec) as client:
        with client.get_transport().open_session(timeout=15) as ch:
            ch.settimeout(20)
            run.check()
            ch.exec_command(command)
            ch.shutdown_write()
            deadline = time.monotonic() + 60
            while True:
                run.check()
                if time.monotonic() > deadline:
                    raise ToolboxError(
                        "SSH_LIMIT", "命令超时，远端状态未知。请缩小查询范围。"
                    )
                if ch.recv_ready():
                    out.extend(ch.recv(16384))
                if ch.recv_stderr_ready():
                    err.extend(ch.recv_stderr(16384))
                if len(out) + len(err) > 512 * 1024:
                    raise ToolboxError(
                        "SSH_LIMIT", "输出超过 512 KiB，远端状态未知。请缩小查询范围。"
                    )
                if ch.exit_status_ready() and not (
                    ch.recv_ready() or ch.recv_stderr_ready()
                ):
                    break
                time.sleep(0.01)
            return dict(
                stdout=out.decode(errors="replace"),
                stderr=err.decode(errors="replace"),
                exitCode=ch.recv_exit_status(),
            )
