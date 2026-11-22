"""Category cleanup keeps user-owned files and published state consistent."""
from __future__ import annotations

import json
import logging
import shutil
from pathlib import Path

from backend.app.db.database import get_user_tool_data_dir
from backend.app.services.data_management import DataCategory, register_tool_categories, register_user_data_handler
from tools.git_blog.backend import storage

logger = logging.getLogger(__name__)

CATEGORIES = [
    DataCategory("blogs", ["git_blog_blogs"], None, "博客配置", cascade_categories=["published", "snapshots", "access", "shares", "runs", "access_logs"]),
    DataCategory("published", ["git_blog_assets", "git_blog_articles"], None, "文章发布索引"),
    # Snapshot selection is protected by the handler, including time-based cleanup.
    DataCategory("snapshots", ["git_blog_snapshots"], "created_at", "历史仓库快照（保留当前发布版本）"),
    DataCategory("themes", ["git_blog_themes"], None, "自定义主题"),
    DataCategory("access", ["git_blog_access_sessions", "git_blog_access_passwords", "git_blog_access_users"], None, "博客访问授权"),
    DataCategory("shares", ["git_blog_share_unlocks", "git_blog_share_visitors", "git_blog_shares"], None, "分享链接及访问记录"),
    DataCategory("runs", ["git_blog_runs"], "started_at", "同步历史"),
    DataCategory("access_logs", ["git_blog_access_logs"], "requested_at", "访问日志"),
]


def register_categories() -> None:
    from backend.app.services.tool_access_service import register_tool_storage_lock

    register_tool_categories(storage.TOOL_ID, CATEGORIES)
    register_user_data_handler(storage.TOOL_ID, handle_user_data)
    register_tool_storage_lock(storage.TOOL_ID, storage.operation_lock)


def _queue_file(conn, relative: str) -> None:
    conn.execute("INSERT OR IGNORE INTO git_blog_pending_files(path) VALUES(?)", (relative,))


@storage.exclusive
def retry_pending_files(user_id: str) -> int:
    """A committed outbox survives disk errors and process restarts."""
    root = get_user_tool_data_dir(user_id, storage.TOOL_ID, create=False)
    if not (root / "data.db").exists():
        return 0
    pending = 0
    with storage.connection(user_id) as conn:
        paths = conn.execute("SELECT path FROM git_blog_pending_files").fetchall()
        for row in paths:
            path = root / row["path"]
            try:
                if not path.resolve().is_relative_to((root / "files").resolve()):
                    raise ValueError("Cleanup path escapes user files")
                if path.is_symlink():
                    path.unlink()
                elif path.is_dir():
                    shutil.rmtree(path)
                else:
                    path.unlink(missing_ok=True)
                conn.execute("DELETE FROM git_blog_pending_files WHERE path=?", (row["path"],))
            except (OSError, ValueError):
                pending += 1
                logger.exception("Could not remove Git blog file for user %s", user_id)
    return pending


def _selected_rows(conn, table, time_column, before, after, *, keep_current):
    clauses, values = [], []
    if before and time_column:
        clauses.append(f'"{time_column}" < ?')
        values.append(before)
    if after and time_column:
        clauses.append(f'"{time_column}" >= ?')
        values.append(after)
    if table == "git_blog_snapshots" and keep_current:
        clauses.append("NOT EXISTS (SELECT 1 FROM git_blog_blogs b WHERE b.id=git_blog_snapshots.blog_id AND b.current_commit=git_blog_snapshots.commit_hash)")
    return conn.execute(f'SELECT rowid AS _rowid, * FROM "{table}"' + (" WHERE " + " AND ".join(clauses) if clauses else ""), values).fetchall()


def handle_user_data(operation, user_id, categories, before, after):
    with storage.operation_lock(exclusive=operation == "delete"):
        storage.require_migrated()
        return _handle_user_data(operation, user_id, categories, before, after)


def _handle_user_data(operation, user_id, categories, before, after):
    root = get_user_tool_data_dir(user_id, storage.TOOL_ID, create=False)
    if not (root / "data.db").exists():
        return 0 if operation == "count" else {}
    names = {category.name for category in categories}
    deleting_blogs = "blogs" in names
    deleted = {}
    with storage.connection(user_id) as conn:
        # Select everything before deleting parents or making derived-state updates.
        selections = [
            (category, table, _selected_rows(conn, table, category.table_time_columns.get(table, category.time_column), before, after, keep_current=not deleting_blogs))
            for category in categories for table in category.tables
        ]
        if operation == "count":
            return sum(len(rows) for _, _, rows in selections)
        if deleting_blogs:
            for row in conn.execute("SELECT id FROM git_blog_blogs"):
                _queue_file(conn, f'files/snapshots/{row["id"]}')
                _queue_file(conn, f'files/templates/{row["id"]}')
        else:
            for category, table, rows in selections:
                if table == "git_blog_snapshots":
                    for row in rows:
                        _queue_file(conn, f'files/snapshots/{row["blog_id"]}/{row["commit_hash"]}')
            if "published" in names:
                conn.execute("UPDATE git_blog_blogs SET sync_status='queued', render_fingerprint='', next_sync_at=? WHERE current_commit<>''", ("1970-01-01T00:00:00+00:00",))
            if "themes" in names:
                for blog in conn.execute("SELECT id,config_json FROM git_blog_blogs").fetchall():
                    config = json.loads(blog["config_json"])
                    if config.get("site", {}).get("customThemeId"):
                        config["site"]["customThemeId"] = ""
                        conn.execute("UPDATE git_blog_blogs SET config_json=?,sync_status=CASE WHEN current_commit<>'' THEN 'queued' ELSE sync_status END,next_sync_at=? WHERE id=?", (json.dumps(config, ensure_ascii=False), "1970-01-01T00:00:00+00:00", blog["id"]))
        for category, table, rows in selections:
            if rows:
                conn.executemany(f'DELETE FROM "{table}" WHERE rowid=?', [(row["_rowid"],) for row in rows])
                deleted.setdefault(category.name, {})[table] = len(rows)
    retry_pending_files(user_id)
    return deleted
