"""A persistent 24-hour snapshot of every regular file under STORAGE_DIR."""
from __future__ import annotations

import fcntl
import os
import time
from contextlib import closing
from pathlib import Path

from backend.app.core.config import get_settings
from backend.app.core.errors import ToolboxError
from backend.app.db.database import get_connection

SNAPSHOT_TTL_SECONDS = 24 * 60 * 60


def _directory_bytes(root: Path) -> int:
    """Do not follow symlinks or count files outside the configured root."""
    total = 0
    pending = [root]
    while pending:
        directory = pending.pop()
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            pending.append(Path(entry.path))
                        elif entry.is_file(follow_symlinks=False):
                            total += entry.stat(follow_symlinks=False).st_size
                    except FileNotFoundError:
                        # Live tools may remove temporary files during a scan.
                        continue
        except FileNotFoundError:
            continue
    return total


def get_storage_directory_snapshot(*, refresh: bool = False) -> dict[str, int]:
    root = get_settings().storage_dir.resolve()
    data_dir = root / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    # A file lock prevents multiple workers from repeating the daily scan. No
    # platform DB write transaction is held while traversing the directory.
    with (data_dir / ".storage-snapshot.lock").open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            with closing(get_connection()) as conn:
                conn.execute("""CREATE TABLE IF NOT EXISTS platform_storage_snapshots (
                    root TEXT PRIMARY KEY, total_bytes INTEGER NOT NULL, captured_at REAL NOT NULL
                )""")
                conn.commit()
                row = conn.execute("SELECT total_bytes,captured_at FROM platform_storage_snapshots WHERE root=?", (str(root),)).fetchone()
                if not refresh and row and row["total_bytes"] >= 0 and 0 <= time.time() - row["captured_at"] < SNAPSHOT_TTL_SECONDS:
                    return {"totalBytes": row["total_bytes"]}
                # Allocate the cache row before scanning, so its SQLite pages
                # are included in the total on the very first snapshot.
                conn.execute("INSERT OR IGNORE INTO platform_storage_snapshots(root,total_bytes,captured_at) VALUES(?,-1,0)", (str(root),))
                conn.commit()
                try:
                    total = _directory_bytes(root)
                except OSError as error:
                    raise ToolboxError("STORAGE_SCAN_FAILED", "扫描 storage 目录失败，请稍后重试", status_code=500) from error
                conn.execute("UPDATE platform_storage_snapshots SET total_bytes=?,captured_at=? WHERE root=?", (total, time.time(), str(root)))
                conn.commit()
                return {"totalBytes": total}
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
