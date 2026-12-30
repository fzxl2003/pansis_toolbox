from __future__ import annotations

import os
import subprocess
from contextlib import contextmanager
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.app.core.config import get_settings
from backend.app.core.errors import ToolboxError
from backend.app.db.database import init_database
from backend.app.main import app
from backend.app.services import ssh_server_service
from backend.app.services.auth_service import User, ensure_default_user
from tools.git_tool.backend import service


class LocalSession:
    def __init__(self) -> None:
        self.written: list[str] = []

    def exec(self, command: str, timeout: int = 30, max_output: int = service.MAX_OUTPUT):
        completed = subprocess.run(["bash", "-c", command], capture_output=True, timeout=timeout, check=False)
        return service.ExecResult(
            out=completed.stdout[:max_output].decode("utf-8", errors="replace"),
            err=completed.stderr[:65536].decode("utf-8", errors="replace"),
            code=completed.returncode,
            truncated=len(completed.stdout) > max_output,
        )

    def write_bytes(self, path: str, data: bytes, mode: int = 0o600) -> None:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        os.chmod(target, mode)
        self.written.append(path)

    def read_bytes(self, path: str, max_bytes: int) -> bytes:
        target = Path(path)
        if not target.exists():
            raise FileNotFoundError(path)
        if target.stat().st_size > max_bytes:
            raise ToolboxError("FILE_TOO_LARGE", "文件超过大小限制", status_code=400)
        return target.read_bytes()[: max_bytes + 1]

    def remove_path(self, path: str) -> None:
        Path(path).unlink(missing_ok=True)


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    settings = get_settings()
    monkeypatch.setattr(settings, "platform_db_path", tmp_path / "platform.db")
    monkeypatch.setattr(settings, "storage_dir", tmp_path / "storage")
    service._initialized_dbs.clear()
    service._repo_locks.clear()
    init_database()
    ensure_default_user()

    @contextmanager
    def fake_transport(user: User, server_id: str):
        yield LocalSession()

    monkeypatch.setattr(service, "_transport", fake_transport)
    with TestClient(app) as test_client:
        yield test_client


def _make_repo(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    for args in (
        ["init", "-b", "main"],
        ["config", "user.name", "Admin"],
        ["config", "user.email", "admin@example.com"],
    ):
        subprocess.run(["git", *args], cwd=path, check=True, capture_output=True)
    (path / "README.md").write_text("hello\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=path, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", "initial"], cwd=path, check=True, capture_output=True)
    return path


def test_routes_require_login(client: TestClient, tmp_path: Path) -> None:
    client.cookies.clear()
    response = client.get("/api/tools/git-tool/repositories")
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "LOGIN_REQUIRED"
    response = client.get("/api/tools/git-tool/servers")
    assert response.status_code == 401


def test_routes_repository_workspace_flow(client: TestClient, tmp_path: Path) -> None:
    login = client.post("/api/auth/login", json={"username": "admin", "password": "admin123"})
    assert login.status_code == 200
    user = login.json()["user"]
    admin = User(id=user["id"], username=user["username"], display_name=user["displayName"], role="admin")
    server = ssh_server_service.create_server(
        {
            "name": "Route Server",
            "host": "127.0.0.1",
            "port": 22,
            "sshUsername": "admin",
            "authType": "password",
            "sshPassword": "secret",
            "privateKey": "",
            "privateKeyPassphrase": "",
            "isPublic": False,
            "allowedUserIds": [],
        },
        admin,
    )

    servers = client.get("/api/tools/git-tool/servers")
    assert servers.status_code == 200
    assert any(item["id"] == server["id"] for item in servers.json()["servers"])

    repo_path = _make_repo(tmp_path / "route-repo")
    created = client.post(
        "/api/tools/git-tool/repositories",
        json={"serverId": server["id"], "repoPath": str(repo_path), "name": "Route Repo"},
    )
    assert created.status_code == 201, created.text
    repo_id = created.json()["repository"]["id"]

    overview = client.get(f"/api/tools/git-tool/repositories/{repo_id}/overview")
    assert overview.status_code == 200
    assert overview.json()["status"]["branch"] == "main"
    assert overview.json()["status"]["clean"] is True

    # Create, stage and commit a file through the API.
    saved = client.put(
        f"/api/tools/git-tool/repositories/{repo_id}/file",
        json={"path": "routes/test.txt", "content": "route content\n"},
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["status"]["clean"] is False

    diff = client.get(
        f"/api/tools/git-tool/repositories/{repo_id}/diff",
        params={"scope": "working", "path": "routes/test.txt"},
    )
    assert diff.status_code == 200

    staged = client.post(
        f"/api/tools/git-tool/repositories/{repo_id}/stage",
        json={"paths": ["routes/test.txt"]},
    )
    assert staged.status_code == 200
    assert any(item["path"] == "routes/test.txt" and item["staged"] for item in staged.json()["status"]["files"])

    committed = client.post(
        f"/api/tools/git-tool/repositories/{repo_id}/commit",
        json={"message": "add test file"},
    )
    assert committed.status_code == 201, committed.text

    history = client.get(f"/api/tools/git-tool/repositories/{repo_id}/commits")
    assert history.status_code == 200
    assert history.json()["items"][0]["subject"] == "add test file"

    tree = client.get(f"/api/tools/git-tool/repositories/{repo_id}/tree", params={"ref": "HEAD", "path": "routes"})
    assert tree.status_code == 200
    assert tree.json()["entries"][0]["name"] == "test.txt"

    logs = client.get(f"/api/tools/git-tool/repositories/{repo_id}/logs")
    assert logs.status_code == 200
    assert any(item["operation"] == "commit" for item in logs.json()["items"])

    # Unregister does not delete the server-side directory.
    removed = client.request("DELETE", f"/api/tools/git-tool/repositories/{repo_id}", json={})
    assert removed.status_code == 200
    assert repo_path.exists()
    assert client.get(f"/api/tools/git-tool/repositories/{repo_id}").status_code == 404


def test_terminal_commands_crud(client: TestClient) -> None:
    client.cookies.clear()
    assert client.get("/api/tools/git-tool/terminal-commands").status_code == 401
    login = client.post("/api/auth/login", json={"username": "admin", "password": "admin123"})
    assert login.status_code == 200

    created = client.post(
        "/api/tools/git-tool/terminal-commands",
        json={"name": "查看最近提交", "command": "git log -5 --oneline"},
    )
    assert created.status_code == 201, created.text
    command = created.json()["command"]
    assert command["name"] == "查看最近提交"
    assert command["command"] == "git log -5 --oneline"

    listed = client.get("/api/tools/git-tool/terminal-commands")
    assert listed.status_code == 200
    assert any(item["id"] == command["id"] for item in listed.json()["commands"])

    invalid_newline = client.post(
        "/api/tools/git-tool/terminal-commands",
        json={"name": "多行", "command": "git status\ngit diff"},
    )
    assert invalid_newline.status_code == 400

    blank = client.post(
        "/api/tools/git-tool/terminal-commands",
        json={"name": "   ", "command": "git status"},
    )
    assert blank.status_code in (400, 422)

    deleted = client.delete(f"/api/tools/git-tool/terminal-commands/{command['id']}")
    assert deleted.status_code == 200
    assert deleted.json()["deleted"] is True

    listed_after = client.get("/api/tools/git-tool/terminal-commands")
    assert all(item["id"] != command["id"] for item in listed_after.json()["commands"])
    assert client.delete(f"/api/tools/git-tool/terminal-commands/{command['id']}").status_code == 404
