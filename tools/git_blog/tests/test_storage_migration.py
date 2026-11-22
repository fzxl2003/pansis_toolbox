from __future__ import annotations

import json
import shutil
import sqlite3
from contextlib import closing
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.app.core.config import get_settings
from backend.app.core.errors import ToolboxError
from backend.app.db.database import get_user_tool_data_dir
from backend.app.services import data_management, tool_access_service
from backend.app.services.auth_service import User
from tools.git_blog.backend import cleanup, migrate_legacy, service, storage
from tools.git_blog.backend.schema import init_schema


@pytest.fixture
def legacy(monkeypatch, tmp_path):
    users = [User(id=f"owner-{i}", username=f"writer{i}", display_name=f"Writer {i}") for i in range(3)]
    monkeypatch.setattr(service, "list_users", lambda: users)
    monkeypatch.setattr(service, "can_access_tool", lambda *_: True)
    platform = get_settings().platform_db_path
    platform.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(platform) as conn:
        conn.execute("CREATE TABLE users(id TEXT PRIMARY KEY)")
        conn.executemany("INSERT INTO users VALUES(?)", [(user.id,) for user in users])
    blogs, shares = [], []
    for i, user in enumerate(users[:2]):
        blog = service.create_blog({"slug": f"notes-{i}", "repoUrl": "https://github.com/acme/docs"}, user)
        service.set_sharing_enabled(blog["id"], True, user)
        service.add_access_password(blog["id"], "Guest", "secret", True, user)
        for commit, date in (("a" * 40, "2025-01-01"), ("b" * 40, "2026-01-01")):
            path = service._snapshot_dir(blog["id"], commit)
            (path / ".git/objects").mkdir(parents=True)
            (path / ".git/objects/pack").write_bytes(b"git-object-bytes")
            (path / "intro.md").write_text("# Intro")
            (path / "image.png").write_bytes(b"image-bytes")
            with service._conn(user.id) as conn:
                conn.execute("INSERT INTO git_blog_snapshots VALUES(?,?,?)", (blog["id"], commit, date))
        template = service.template_dir(blog["id"])
        template.mkdir(parents=True)
        (template / "style.css").write_text("body { color: green; }")
        with service._conn(user.id) as conn:
            conn.execute("UPDATE git_blog_blogs SET current_commit=? WHERE id=?", ("b" * 40, blog["id"]))
            conn.execute("INSERT INTO git_blog_articles(blog_id,slug,source_path,title,summary,author,published_at,updated_at,tags_json,html,plain_text) VALUES(?,?,?,?,?,?,?,?,?,?,?)", (blog["id"], "intro", "intro.md", "Intro", "Summary", "", service._now(), service._now(), "[]", "<h1>Intro</h1>", "Intro"))
            conn.execute("INSERT INTO git_blog_assets VALUES(?,?)", (blog["id"], "image.png"))
            conn.execute("INSERT INTO git_blog_runs(id,blog_id,status,started_at) VALUES(?,?,?,?)", (f"run-{i}", blog["id"], "success", "2025-01-01"))
        blog = service.get_blog(blog["id"], user)
        service.unlock_blog(blog, "secret", "existing-browser")
        share = service.create_share(blog["slug"], "intro", {"password": "share-secret", "expiresAt": None, "maxViews": 1}, user, "creator")
        token = share["url"].rsplit("/", 1)[1]
        service.unlock_share(token, "share-secret", "existing-browser")
        service.open_share(token, None, "existing-browser")
        blogs.append(blog)
        shares.append(token)
    theme = service.save_theme(SimpleNamespace(filename="Theme.css", file=BytesIO(b"#write { color: red; }")), users[2])
    root = storage.legacy_root()
    root.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(root / "data.db")) as old:
        old.row_factory = sqlite3.Row
        init_schema(old)
        for user in users:
            user_root = storage.user_root(user.id)
            with closing(sqlite3.connect(user_root / "data.db")) as conn:
                conn.row_factory = sqlite3.Row
                for table in migrate_legacy.TABLES:
                    for row in conn.execute(f'SELECT * FROM "{table}"'):
                        columns = ",".join(f'"{name}"' for name in row.keys())
                        old.execute(f'INSERT INTO "{table}" ({columns}) VALUES ({",".join("?" for _ in row)})', tuple(row))
            for kind in ("snapshots", "templates"):
                source = user_root / "files" / kind
                if source.exists():
                    shutil.copytree(source, root / kind, dirs_exist_ok=True)
        old.commit()
    shutil.rmtree(get_settings().storage_dir / "user_data")
    return SimpleNamespace(root=root, users=users, blogs=blogs, shares=shares, theme=theme, backup=tmp_path / "backups")


def test_preflight_makes_no_user_store_and_runtime_waits_for_migration(legacy):
    before = migrate_legacy._source_state(legacy.root)
    report = migrate_legacy.migrate_legacy(dry_run=True)
    assert len(report["users"]) == 3
    assert migrate_legacy._source_state(legacy.root) == before
    assert not (get_settings().storage_dir / "user_data").exists()
    with pytest.raises(ToolboxError) as error:
        service.list_blogs(legacy.users[0])
    assert error.value.status_code == 503


def test_migrate_all_tables_files_and_existing_links_then_delete_old(legacy):
    report = migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
    assert report["legacyDeleted"]
    assert not (legacy.root / "data.db").exists()
    assert not (legacy.root / "snapshots").exists()
    assert not (legacy.root / "templates").exists()
    assert (Path(report["backup"]) / "data.db").is_file()
    for i, user in enumerate(legacy.users[:2]):
        assert [blog["id"] for blog in service.list_blogs(user)] == [legacy.blogs[i]["id"]]
        assert service.public_blog(f"notes-{i}")["id"] == legacy.blogs[i]["id"]
        assert service.open_share(legacy.shares[i], None, "existing-browser")[2]["slug"] == "intro"
        assert service.blog_access(service.public_blog(f"notes-{i}"), None, "existing-browser")["kind"] == "password"
        asset = service.public_asset(service.public_blog(f"notes-{i}"), "image.png")
        assert asset.read_bytes() == b"image-bytes"
        assert service.template_dir(legacy.blogs[i]["id"]).joinpath("style.css").is_file()
        assert service._snapshot_dir(legacy.blogs[i]["id"], "b" * 40).joinpath(".git/objects/pack").read_bytes() == b"git-object-bytes"
    assert service.theme_css(legacy.theme["id"], legacy.users[2]) == b"#write { color: red; }"
    assert migrate_legacy.migrate_legacy(delete_legacy=True)["status"] == "already_migrated"


def test_copy_then_verify_then_delete_is_idempotent(legacy):
    first = migrate_legacy.migrate_legacy(backup_dir=legacy.backup)
    assert first["status"] == "verified"
    assert (legacy.root / "data.db").is_file()
    second = migrate_legacy.migrate_legacy(delete_legacy=True)
    assert second["backup"] == first["backup"]
    assert len(service.list_blogs(legacy.users[0])) == 1


def test_failed_target_verification_cannot_delete_legacy(legacy, monkeypatch):
    def fail(*_):
        raise ValueError("Verification failure")
    monkeypatch.setattr(migrate_legacy, "_verify_target", fail)
    with pytest.raises(ValueError, match="Verification failure"):
        migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
    assert (legacy.root / "data.db").is_file()
    assert (legacy.root / "snapshots").is_dir()


def test_interrupted_file_copy_can_resume(legacy, monkeypatch):
    original = migrate_legacy.shutil.copytree
    def fail_copy(source, destination, *args, **kwargs):
        if str(destination).endswith(".migrating"):
            Path(destination).mkdir(parents=True)
            raise OSError("Disk full")
        return original(source, destination, *args, **kwargs)
    monkeypatch.setattr(migrate_legacy.shutil, "copytree", fail_copy)
    with pytest.raises(OSError, match="Disk full"):
        migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
    assert (legacy.root / "data.db").is_file()
    monkeypatch.setattr(migrate_legacy.shutil, "copytree", original)
    assert migrate_legacy.migrate_legacy(delete_legacy=True)["legacyDeleted"]


def test_interrupted_legacy_deletion_resumes_from_backup(legacy, monkeypatch):
    original = migrate_legacy.shutil.rmtree
    def fail_templates(path, *args, **kwargs):
        if Path(path) == legacy.root / "templates":
            raise OSError("Interrupted deletion")
        return original(path, *args, **kwargs)
    monkeypatch.setattr(migrate_legacy.shutil, "rmtree", fail_templates)
    with pytest.raises(OSError, match="Interrupted deletion"):
        migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
    assert not (legacy.root / "snapshots").exists()
    assert (legacy.root / "data.db").exists()
    monkeypatch.setattr(migrate_legacy.shutil, "rmtree", original)
    assert migrate_legacy.migrate_legacy(delete_legacy=True)["legacyDeleted"]


def test_migration_rejects_missing_files_and_unknown_owners(legacy):
    with sqlite3.connect(legacy.root / "data.db") as conn:
        conn.execute("UPDATE git_blog_blogs SET owner_user_id='missing-owner'")
    with pytest.raises(ValueError, match="Unresolvable owner"):
        migrate_legacy.migrate_legacy(dry_run=True, archive_orphans=False)
    assert (legacy.root / "data.db").exists()


def test_missing_snapshot_is_reported_without_deletion(legacy):
    shutil.rmtree(legacy.root / "snapshots" / legacy.blogs[0]["id"] / ("b" * 40))
    with pytest.raises(ValueError, match="Missing recorded snapshot"):
        migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
    assert (legacy.root / "data.db").exists()


def test_changed_target_row_blocks_cleanup(legacy):
    migrate_legacy.migrate_legacy(backup_dir=legacy.backup)
    path = get_user_tool_data_dir(legacy.users[0].id, storage.TOOL_ID) / "data.db"
    with sqlite3.connect(path) as conn:
        conn.execute("UPDATE git_blog_blogs SET name='conflict'")
    with pytest.raises(ValueError, match="Target row conflict"):
        migrate_legacy.migrate_legacy(delete_legacy=True)
    assert (legacy.root / "data.db").exists()


def test_changed_backup_or_source_blocks_cleanup(legacy):
    first = migrate_legacy.migrate_legacy(backup_dir=legacy.backup)
    (Path(first["backup"]) / "templates" / legacy.blogs[0]["id"] / "style.css").write_text("changed")
    with pytest.raises(ValueError, match="backup changed"):
        migrate_legacy.migrate_legacy(delete_legacy=True)
    assert (legacy.root / "data.db").exists()


def test_legacy_wal_and_old_schema_are_migrated(legacy):
    with closing(sqlite3.connect(legacy.root / "data.db")) as conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("ALTER TABLE git_blog_blogs DROP COLUMN everyone_can_share")
        conn.execute("UPDATE git_blog_blogs SET name='Uncheckpointed title'")
        conn.commit()
        assert (legacy.root / "data.db-wal").exists()
        report = migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
        assert report["legacyDeleted"]
        blog = service.get_blog(legacy.blogs[0]["id"], legacy.users[0])
        assert blog["name"] == "Uncheckpointed title"
        assert blog["everyoneCanShare"]


def test_backup_must_be_outside_active_storage(legacy):
    with pytest.raises(ValueError, match="outside"):
        migrate_legacy.migrate_legacy(backup_dir=get_settings().storage_dir / "backup", delete_legacy=True)


def test_user_isolation_global_slug_and_storage_stats(legacy, monkeypatch):
    migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
    first, second = legacy.users[:2]
    with pytest.raises(ToolboxError):
        service.get_blog(legacy.blogs[0]["id"], second)
    with pytest.raises(ToolboxError, match="博客地址已被占用"):
        service.create_blog({"slug": "notes-0", "repoUrl": "https://github.com/acme/docs"}, second)
    with pytest.raises(ToolboxError, match="博客地址已被占用"):
        service.update_blog(legacy.blogs[1]["id"], {"slug": "notes-0"}, second)
    monkeypatch.setattr(tool_access_service, "ensure_tool_access_tables", lambda: None)
    usage = tool_access_service.get_user_storage_usage(first, [SimpleNamespace(tool_id="git_blog", manifest=SimpleNamespace(name="Git 博客"))])
    expected = sum(path.stat().st_size for path in storage.user_root(first.id).rglob("*") if path.is_file())
    assert usage["totalBytes"] == expected
    tool_access_service.clear_user_tool_storage("git_blog", first.id)
    assert not storage.user_root(first.id).joinpath("data.db").exists()
    assert service.get_blog(legacy.blogs[1]["id"], second)["slug"] == "notes-1"


def test_time_cleanup_preserves_current_snapshot_and_other_user(legacy):
    migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
    owner = legacy.users[0]
    assert data_management.count_data("git_blog", owner.id, "snapshots") == 1
    result = data_management.delete_data("git_blog", owner.id, "snapshots", before_date="2027-01-01")
    assert result["deleted"]["snapshots"]["git_blog_snapshots"] == 1
    assert not service._snapshot_dir(legacy.blogs[0]["id"], "a" * 40).exists()
    assert service._snapshot_dir(legacy.blogs[0]["id"], "b" * 40).exists()
    assert service._snapshot_dir(legacy.blogs[1]["id"], "a" * 40).exists()
    assert data_management.get_data_usage_by_category("git_blog", owner.id)


def test_blog_category_cleanup_cascades_and_removes_files(legacy):
    migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
    owner = legacy.users[0]
    expected = data_management.count_data("git_blog", owner.id, "blogs")
    result = data_management.delete_data("git_blog", owner.id, "blogs")
    assert sum(sum(tables.values()) for tables in result["deleted"].values()) == expected
    assert not (storage.user_root(owner.id) / "files/snapshots" / legacy.blogs[0]["id"]).exists()
    assert not (storage.user_root(owner.id) / "files/templates" / legacy.blogs[0]["id"]).exists()
    assert service.list_blogs(owner) == []
    assert service.get_blog(legacy.blogs[1]["id"], legacy.users[1])


def test_failed_file_cleanup_retries_and_published_cache_rebuilds(legacy, monkeypatch):
    migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
    owner = legacy.users[0]
    original = cleanup.shutil.rmtree
    monkeypatch.setattr(cleanup.shutil, "rmtree", lambda *_: (_ for _ in ()).throw(OSError("busy")))
    data_management.delete_data("git_blog", owner.id, "snapshots")
    with service._conn(owner.id) as conn:
        assert conn.execute("SELECT COUNT(*) FROM git_blog_pending_files").fetchone()[0] == 1
    monkeypatch.setattr(cleanup.shutil, "rmtree", original)
    assert cleanup.retry_pending_files(owner.id) == 0
    data_management.delete_data("git_blog", owner.id, "published")
    assert service.get_blog(legacy.blogs[0]["id"], owner)["syncStatus"] == "queued"


def test_default_orphan_cleanup_preserves_full_backup(legacy):
    with sqlite3.connect(legacy.root / "data.db") as conn:
        conn.execute("DELETE FROM git_blog_blogs WHERE id=?", (legacy.blogs[0]["id"],))
    report = migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
    assert report["orphanRows"]["git_blog_articles"] == 1
    assert report["archivedDirectories"]
    backup = Path(report["backup"])
    with sqlite3.connect(backup / "data.db") as conn:
        assert conn.execute("SELECT COUNT(*) FROM git_blog_articles").fetchone()[0] == 2
    assert (backup / "snapshots" / legacy.blogs[0]["id"]).is_dir()
    assert service.list_blogs(legacy.users[0]) == []
    assert service.get_blog(legacy.blogs[1]["id"], legacy.users[1])


def test_startup_migrates_before_public_blog_is_served(legacy):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from tools.git_blog.backend import router

    app = FastAPI()
    router.mount_extra(app)
    with TestClient(app) as client:
        assert client.get("/blog/notes-0").status_code == 200
    assert not (legacy.root / "data.db").exists()


def test_target_file_conflict_and_symlink_are_not_overwritten(legacy):
    owner = legacy.users[0]
    target = get_user_tool_data_dir(owner.id, storage.TOOL_ID) / "files/snapshots" / legacy.blogs[0]["id"]
    target.mkdir(parents=True)
    (target / "other").write_text("Keep me")
    with pytest.raises(ValueError, match="Target file conflict"):
        migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
    assert (target / "other").read_text() == "Keep me"
    assert (legacy.root / "data.db").exists()
    (legacy.root / "snapshots" / legacy.blogs[0]["id"] / "escape").symlink_to("/etc/passwd")
    with pytest.raises(ValueError, match="symlink"):
        migrate_legacy.migrate_legacy(dry_run=True)


def test_theme_cleanup_resets_only_owners_blog_config(monkeypatch):
    owner = User(id="theme-owner", username="writer", display_name="Writer")
    theme = service.save_theme(SimpleNamespace(filename="Theme.css", file=BytesIO(b"body{}")), owner)
    blog = service.create_blog({"slug": "themed", "repoUrl": "https://github.com/acme/docs", "config": {"site": {"customThemeId": theme["id"]}}}, owner)
    data_management.delete_data("git_blog", owner.id, "themes")
    assert service.get_blog(blog["id"], owner)["config"]["site"]["customThemeId"] == ""
    assert service.list_themes(owner) == []


def test_sync_does_not_block_public_requests_and_cleanup_waits(legacy, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    migrate_legacy.migrate_legacy(backup_dir=legacy.backup, delete_legacy=True)
    entered, release, cleaning = Event(), Event(), Event()
    def waiting_git(*_, **__):
        entered.set()
        assert release.wait(5)
        return ""
    monkeypatch.setattr(service, "_git", waiting_git)
    def clean():
        cleaning.set()
        return data_management.delete_data("git_blog", legacy.users[0].id, "blogs")
    with ThreadPoolExecutor(max_workers=3) as executor:
        syncing = executor.submit(service.sync_blog, legacy.blogs[0]["id"])
        try:
            assert entered.wait(3)
            assert executor.submit(service.public_blog, "notes-0").result(timeout=2)
            deleting = executor.submit(clean)
            assert cleaning.wait(2)
            assert not deleting.done()
        finally:
            release.set()
        syncing.result(timeout=3)
        deleting.result(timeout=3)
    assert service.list_blogs(legacy.users[0]) == []


def test_slug_uniqueness_is_preserved_between_worker_processes():
    import os
    import subprocess
    import sys

    settings = get_settings()
    code = '''from tools.git_blog.backend import service
from backend.app.services.auth_service import User
from backend.app.core.errors import ToolboxError
import sys
try:
    service.create_blog({"slug":"same-slug","repoUrl":"https://github.com/acme/docs"}, User(id=sys.argv[1],username=sys.argv[1],display_name="Writer"))
    print("created")
except ToolboxError as error:
    print(error.code)
'''
    env = {**os.environ, "STORAGE_DIR": str(settings.storage_dir), "PLATFORM_DB_PATH": str(settings.platform_db_path)}
    processes = [subprocess.Popen([sys.executable, "-c", code, f"process-{i}"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for i in range(2)]
    outputs = []
    for process in processes:
        output, error = process.communicate(timeout=10)
        assert process.returncode == 0, error
        outputs.append(output.strip())
    assert sorted(outputs) == ["BLOG_SLUG_EXISTS", "created"]


def test_startup_cleans_orphans_and_serves_remaining_blogs(legacy):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from tools.git_blog.backend import router

    with sqlite3.connect(legacy.root / "data.db") as conn:
        conn.execute("DELETE FROM git_blog_blogs WHERE id=?", (legacy.blogs[0]["id"],))
    app = FastAPI()
    router.mount_extra(app)
    with TestClient(app) as client:
        assert client.get("/blog/notes-1").status_code == 200
        assert client.get("/blog/notes-0").status_code == 404
    assert not (legacy.root / "data.db").exists()
    receipt = json.loads((legacy.root / migrate_legacy.RECEIPT).read_text())
    assert receipt["status"] == "complete"
    assert receipt["orphanRows"]["git_blog_articles"] == 1
    assert service.list_blogs(legacy.users[0]) == []


def test_scheduler_quietly_skips_pending_migration(legacy, monkeypatch, caplog):
    from backend.app.services.scheduler_service import Scheduler
    import asyncio

    ran = []
    monkeypatch.setattr(service, "list_users", lambda: ran.append(True))
    scheduler = Scheduler()
    scheduler.add_interval_task(tool_id="git_blog", name="sync_due_blogs", interval_seconds=15, callback=service.sync_due_blogs)
    asyncio.run(scheduler._run_once(scheduler.list_tasks()[0]))
    assert not ran
    assert not caplog.records
    assert (legacy.root / "data.db").exists()


def test_scheduler_keeps_reporting_non_migration_errors(monkeypatch):
    def fail():
        raise ToolboxError("OTHER_FAILURE", "Unexpected failure")
    monkeypatch.setattr(service, "_sync_due_blogs", fail)
    with pytest.raises(ToolboxError, match="Unexpected failure"):
        service.sync_due_blogs()
