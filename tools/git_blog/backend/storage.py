"""User-owned databases/files and cross-process coordination for Git blogs."""
from __future__ import annotations

import fcntl
import functools
import sqlite3
import threading
from contextlib import contextmanager, closing
from pathlib import Path

from backend.app.core.config import get_settings
from backend.app.core.errors import ToolboxError
from backend.app.db.database import get_user_tool_data_dir, user_tool_connection_context, list_user_tool_dbs
from tools.git_blog.backend.schema import init_schema

TOOL_ID = "git_blog"
_sync_lock = threading.RLock()
_local = threading.local()


def legacy_root() -> Path:
    return get_settings().storage_dir / "data" / "tools" / TOOL_ID


@contextmanager
def operation_lock(*, exclusive: bool = True):
    """Shared live operations; exclusive migration/deletion/slug allocation.

    Separate file descriptions also coordinate threads in the same process.
    Nested internal calls reuse the outer lock (no lock upgrades).
    """
    if getattr(_local, "locked", False):
        yield
        return
    root = legacy_root()
    root.mkdir(parents=True, exist_ok=True)
    with (root / ".storage.lock").open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        _local.locked = True
        try:
            yield
        finally:
            _local.locked = False
            fcntl.flock(lock, fcntl.LOCK_UN)


def serialized(function):
    @functools.wraps(function)
    def wrapped(*args, **kwargs):
        with operation_lock(exclusive=False):
            require_migrated()
            return function(*args, **kwargs)
    return wrapped


def exclusive(function):
    @functools.wraps(function)
    def wrapped(*args, **kwargs):
        with operation_lock():
            require_migrated()
            return function(*args, **kwargs)
    return wrapped


def sync_serialized(function):
    """Only one sync worker; public reads/writes continue during Git I/O."""
    @functools.wraps(function)
    def wrapped(*args, **kwargs):
        with _sync_lock:
            if getattr(_local, "sync_locked", False):
                return function(*args, **kwargs)
            root = legacy_root()
            root.mkdir(parents=True, exist_ok=True)
            with (root / ".sync.lock").open("a+b") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                _local.sync_locked = True
                try:
                    with operation_lock(exclusive=False):
                        require_migrated()
                        return function(*args, **kwargs)
                finally:
                    _local.sync_locked = False
                    fcntl.flock(lock, fcntl.LOCK_UN)
    return wrapped


def require_migrated() -> None:
    if (legacy_root() / "data.db").exists():
        raise ToolboxError("GIT_BLOG_MIGRATION_REQUIRED", "Git 博客旧数据尚未迁移完成，请运行迁移模块后重试", status_code=503, tool_id=TOOL_ID)


def user_root(user_id: str) -> Path:
    return get_user_tool_data_dir(user_id, TOOL_ID)


def temp_dir(user_id: str) -> Path:
    path = user_root(user_id) / "tmp"
    path.mkdir(parents=True, exist_ok=True)
    return path


@contextmanager
def connection(user_id: str):
    require_migrated()
    with user_tool_connection_context(user_id, TOOL_ID) as conn:
        init_schema(conn)
        yield conn


def user_databases():
    return sorted(list_user_tool_dbs(TOOL_ID))


def lookup_owner(table: str, column: str, value: str) -> str | None:
    # Identifiers come only from this fixed internal whitelist.
    if (table, column) not in {("git_blog_blogs", "id"), ("git_blog_blogs", "slug"), ("git_blog_shares", "token")}:
        raise ValueError("Unsupported lookup")
    require_migrated()
    for user_id, path in user_databases():
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
            if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
                continue
            if conn.execute(f'SELECT 1 FROM "{table}" WHERE "{column}"=?', (value,)).fetchone():
                return user_id
    return None


def find_owner(table: str, column: str, value: str, *, error_code: str = "BLOG_NOT_FOUND") -> str:
    user_id = lookup_owner(table, column, value)
    if user_id is None:
        raise ToolboxError(error_code, "资源不存在", status_code=404, tool_id=TOOL_ID)
    return user_id


def check_slug(slug: str, *, excluding_blog: str = "") -> None:
    owner_id = lookup_owner("git_blog_blogs", "slug", slug)
    if owner_id is not None:
        with connection(owner_id) as conn:
            row = conn.execute("SELECT id FROM git_blog_blogs WHERE slug=?", (slug,)).fetchone()
        if row and row["id"] != excluding_blog:
            raise ToolboxError("BLOG_SLUG_EXISTS", "该博客地址已被占用", status_code=409)
