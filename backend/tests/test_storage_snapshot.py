from __future__ import annotations

import sqlite3

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.app.api import routes_tools
from backend.app.core import security
from backend.app.core.config import get_settings
from backend.app.core.errors import ToolboxError, toolbox_error_handler
from backend.app.services import storage_snapshot_service as snapshots
from backend.app.services.auth_service import User


@pytest.fixture
def isolated_snapshot_storage(monkeypatch, tmp_path):
    settings = get_settings()
    monkeypatch.setattr(settings, "storage_dir", tmp_path / "storage")
    monkeypatch.setattr(settings, "platform_db_path", tmp_path / "storage/data/platform.db")
    return settings.storage_dir


def test_snapshot_counts_all_storage_files_without_following_symlinks(isolated_snapshot_storage, tmp_path):
    root = isolated_snapshot_storage
    for relative, data in (("user_data/u/tools/git_blog/files/repo.md", b"repository"), ("data/tools/unregistered/cache", b"cache"), ("temp/pending", b"temporary"), (".hidden", b"hidden")):
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    external = tmp_path / "outside"
    external.mkdir()
    (external / "large").write_bytes(b"x" * 10000)
    (root / "external-file").symlink_to(external / "large")
    (root / "external-dir").symlink_to(external, target_is_directory=True)
    snapshot = snapshots.get_storage_directory_snapshot()
    expected = sum(len(data) for data in (b"repository", b"cache", b"temporary", b"hidden")) + get_settings().platform_db_path.stat().st_size
    assert snapshot == {"totalBytes": expected}


def test_snapshot_is_persistent_for_24_hours_and_refresh_bypasses_cache(isolated_snapshot_storage, monkeypatch):
    clock, calls, size = [1_000_000.0], [], [100]
    monkeypatch.setattr(snapshots.time, "time", lambda: clock[0])
    monkeypatch.setattr(snapshots, "_directory_bytes", lambda root: (calls.append(root), size[0])[1])
    assert snapshots.get_storage_directory_snapshot() == {"totalBytes": 100}
    size[0] = 500
    clock[0] += snapshots.SNAPSHOT_TTL_SECONDS - 1
    assert snapshots.get_storage_directory_snapshot()["totalBytes"] == 100
    assert len(calls) == 1
    clock[0] += 1
    assert snapshots.get_storage_directory_snapshot()["totalBytes"] == 500
    size[0] = 900
    assert snapshots.get_storage_directory_snapshot(refresh=True)["totalBytes"] == 900
    assert len(calls) == 3
    with sqlite3.connect(get_settings().platform_db_path) as conn:
        assert conn.execute("SELECT total_bytes FROM platform_storage_snapshots").fetchone()[0] == 900


def test_failed_refresh_preserves_previous_snapshot(isolated_snapshot_storage, monkeypatch):
    monkeypatch.setattr(snapshots, "_directory_bytes", lambda _: 123)
    snapshots.get_storage_directory_snapshot()
    def fail(_):
        raise PermissionError("Cannot read directory")
    monkeypatch.setattr(snapshots, "_directory_bytes", fail)
    with pytest.raises(ToolboxError) as error:
        snapshots.get_storage_directory_snapshot(refresh=True)
    assert error.value.code == "STORAGE_SCAN_FAILED"
    assert snapshots.get_storage_directory_snapshot() == {"totalBytes": 123}


def test_snapshot_and_manual_refresh_are_admin_only(isolated_snapshot_storage, monkeypatch):
    users = {"admin": User(id="a", username="admin", display_name="Admin", role="admin"), "user": User(id="u", username="reader", display_name="Reader")}
    monkeypatch.setattr(security, "get_optional_user", lambda request: users.get(request.headers.get("x-user")))
    calls = []
    monkeypatch.setattr(snapshots, "_directory_bytes", lambda root: (calls.append(root), 100)[1])
    app = FastAPI()
    app.add_exception_handler(ToolboxError, toolbox_error_handler)
    app.include_router(routes_tools.router, prefix="/api")
    client = TestClient(app)
    for method in (client.get, client.post):
        assert method("/api/tools-admin/storage-snapshot").status_code == 401
        assert method("/api/tools-admin/storage-snapshot", headers={"x-user": "user"}).status_code == 403
    assert not calls
    assert client.get("/api/tools-admin/storage-snapshot", headers={"x-user": "admin"}).json() == {"totalBytes": 100}
    assert client.get("/api/tools-admin/storage-snapshot", headers={"x-user": "admin"}).json() == {"totalBytes": 100}
    assert len(calls) == 1
    assert client.post("/api/tools-admin/storage-snapshot", headers={"x-user": "admin"}).json() == {"totalBytes": 100}
    assert len(calls) == 2
