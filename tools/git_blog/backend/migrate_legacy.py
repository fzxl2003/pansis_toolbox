"""Offline migration from the shared Git blog store into per-user stores.

Stop old application workers first. Backups are mandatory and outside STORAGE_DIR.
Use --dry-run to preflight; --delete-legacy removes only verified old data.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from backend.app.core.config import get_settings
from backend.app.db.database import get_user_tool_data_dir
from tools.git_blog.backend import storage
from tools.git_blog.backend.schema import init_schema

TABLES = (
    "git_blog_blogs", "git_blog_themes", "git_blog_articles", "git_blog_assets",
    "git_blog_runs", "git_blog_snapshots", "git_blog_access_logs", "git_blog_access_users",
    "git_blog_access_passwords", "git_blog_access_sessions", "git_blog_shares",
    "git_blog_share_visitors", "git_blog_share_unlocks",
)
RECEIPT = "user-storage-migration.json"


def _digest(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def _manifest(root: Path) -> dict[str, str]:
    if root.is_symlink():
        raise ValueError(f"Refusing symlink: {root}")
    result = {}
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise ValueError(f"Refusing symlink: {path}")
        if path.is_file():
            result[path.relative_to(root).as_posix()] = _digest(path)
    return result


def _atomic_json(path: Path, value: dict) -> None:
    temp = path.with_name(path.name + ".tmp")
    with temp.open("w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temp, path)
    descriptor = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _source_state(root: Path) -> dict:
    """Exclude coordination/receipt and SQLite's mutable shared-memory file."""
    return {name: digest for name, digest in _manifest(root).items()
            if name not in {".storage.lock", ".sync.lock", RECEIPT, RECEIPT + ".tmp", "data.db-shm"}}


def _known_users() -> set[str]:
    path = get_settings().platform_db_path
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
        return {row[0] for row in conn.execute("SELECT id FROM users")}


def _partition(conn, *, archive_orphans=False):
    tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    unknown = tables - set(TABLES) - {"sqlite_sequence", "git_blog_pending_files"}
    if unknown:
        raise ValueError(f"Unrecognized legacy tables: {sorted(unknown)}")
    if conn.execute("SELECT COUNT(*) FROM git_blog_pending_files").fetchone()[0]:
        raise ValueError("Legacy database contains unresolved file cleanup")
    blogs = {row["id"]: row["owner_user_id"] for row in conn.execute("SELECT * FROM git_blog_blogs")}
    shares = {row["id"]: row["blog_id"] for row in conn.execute("SELECT * FROM git_blog_shares")}
    known = _known_users()
    groups, orphans = {}, {}
    for table in TABLES:
        for record in conn.execute(f'SELECT * FROM "{table}"'):
            row = dict(record)
            if table in {"git_blog_blogs", "git_blog_themes"}:
                owner = row["owner_user_id"]
            elif table in {"git_blog_share_visitors", "git_blog_share_unlocks"}:
                owner = blogs.get(shares.get(row["share_id"]))
            else:
                owner = blogs.get(row["blog_id"])
            if owner not in known:
                orphans[table] = orphans.get(table, 0) + 1
                continue
            get_user_tool_data_dir(owner, storage.TOOL_ID, create=False)
            groups.setdefault(owner, {name: [] for name in TABLES})[table].append(row)
    if orphans and not archive_orphans:
        raise ValueError(f"Unresolvable owner; orphan row counts: {orphans}. Review --archive-orphans to retain these records in the full backup")
    return groups, orphans


def _file_groups(root: Path, groups: dict, *, archive_orphans=False):
    blogs = {row["id"]: owner for owner, tables in groups.items() for row in tables["git_blog_blogs"]}
    paths = {owner: [] for owner in groups}
    archived = []
    for entry in root.iterdir():
        if entry.name in {".storage.lock", ".sync.lock", RECEIPT, RECEIPT + ".tmp", "data.db", "data.db-wal", "data.db-shm", "data.db-journal"}:
            continue
        if entry.name not in {"snapshots", "templates"} or not entry.is_dir() or entry.is_symlink():
            raise ValueError(f"Unrecognized legacy file/directory: {entry.name}")
        for folder in entry.iterdir():
            if not folder.is_dir() or folder.is_symlink():
                raise ValueError(f"Unresolvable legacy files: {folder}")
            _manifest(folder)
            if folder.name not in blogs:
                if not archive_orphans:
                    raise ValueError(f"Unresolvable legacy files: {folder}")
                archived.append(folder.relative_to(root).as_posix())
                continue
            paths[blogs[folder.name]].append(folder.relative_to(root).as_posix())
    for owner, tables in groups.items():
        for row in tables["git_blog_snapshots"]:
            path = root / "snapshots" / row["blog_id"] / row["commit_hash"]
            if not path.is_dir():
                raise ValueError(f"Missing recorded snapshot: {path}")
        for row in tables["git_blog_blogs"]:
            if row["current_commit"] and not (root / "snapshots" / row["id"] / row["current_commit"]).is_dir():
                raise ValueError(f'Missing published snapshot: {row["id"]}')
            if json.loads(row["config_json"]).get("site", {}).get("customTemplate") and not (root / "templates" / row["id"]).is_dir():
                raise ValueError(f'Missing configured template: {row["id"]}')
    return paths, archived


def _primary_key(conn, table):
    return [row["name"] for row in sorted(conn.execute(f'PRAGMA table_info("{table}")'), key=lambda row: row["pk"]) if row["pk"]]


def _copy_rows(conn, tables, *, verify_only=False):
    for table, records in tables.items():
        keys = _primary_key(conn, table)
        for row in records:
            where = " AND ".join(f'"{key}"=?' for key in keys)
            existing = conn.execute(f'SELECT * FROM "{table}" WHERE {where}', [row[key] for key in keys]).fetchone()
            if existing is not None:
                if dict(existing) != row:
                    raise ValueError(f"Target row conflict in {table}")
                continue
            if verify_only:
                raise ValueError(f"Missing migrated row in {table}")
            columns = list(row)
            quoted = ",".join(f'"{column}"' for column in columns)
            conn.execute(f'INSERT INTO "{table}" ({quoted}) VALUES ({",".join("?" for _ in columns)})', list(row.values()))


def _check_global_slugs(groups):
    incoming = {row["slug"]: (owner, row["id"]) for owner, tables in groups.items() for row in tables["git_blog_blogs"]}
    incoming_ids = {row["id"]: owner for owner, tables in groups.items() for row in tables["git_blog_blogs"]}
    for owner, path in storage.user_databases():
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
            if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='git_blog_blogs'").fetchone():
                continue
            for blog_id, slug in conn.execute("SELECT id,slug FROM git_blog_blogs"):
                if (slug in incoming and incoming[slug] != (owner, blog_id)) or (blog_id in incoming_ids and incoming_ids[blog_id] != owner):
                    raise ValueError("Target blog id or slug conflict")


def _verify_target(root, groups, files):
    for owner, tables in groups.items():
        target = get_user_tool_data_dir(owner, storage.TOOL_ID, create=False)
        with closing(sqlite3.connect((target / "data.db").resolve().as_uri() + "?mode=ro", uri=True)) as conn:
            conn.row_factory = sqlite3.Row
            if conn.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise ValueError("Target database integrity failure")
            _copy_rows(conn, tables, verify_only=True)
        for relative in files[owner]:
            if _manifest(root / relative) != _manifest(target / "files" / relative):
                raise ValueError(f"Target file verification failed: {relative}")


def migrate_legacy(*, backup_dir: Path | None = None, dry_run: bool = False, delete_legacy: bool = False, archive_orphans: bool = True) -> dict:
    """Preflight or migrate; deletion always repeats full target verification.

    Existing equal rows/files are accepted for restartability. Conflicting data
    is never overwritten. The old database remains the source of truth until
    every destination passes verification and the source database is removed.
    """
    with storage.operation_lock():
        root = storage.legacy_root()
        source_path = root / "data.db"
        receipt_path = root / RECEIPT
        if not source_path.exists():
            if receipt_path.exists():
                receipt = json.loads(receipt_path.read_text())
                if receipt.get("status") == "deleting":
                    # Source DB was removed last; only final receipt write was interrupted.
                    receipt["status"] = "complete"
                    _atomic_json(receipt_path, receipt)
                return {"status": "already_migrated", "backup": receipt.get("backup"), "legacyDeleted": True}
            return {"status": "no_legacy_data", "legacyDeleted": False}
        if root.is_symlink() or source_path.is_symlink():
            raise ValueError("Legacy storage must not be a symlink")
        previous = json.loads(receipt_path.read_text()) if receipt_path.exists() else None
        if previous:
            archive_orphans = previous.get("archiveOrphans", False)
        # A partially completed deletion resumes using the untouched backup.
        deleting = previous is not None and previous.get("status") == "deleting"
        source = Path(previous["backup"]) if deleting else root
        initial = _source_state(source)
        with closing(sqlite3.connect((source / "data.db").resolve().as_uri() + "?mode=ro", uri=True)) as old:
            with closing(sqlite3.connect(":memory:")) as normalized:
                old.backup(normalized)
                normalized.row_factory = sqlite3.Row
                init_schema(normalized)
                if normalized.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                    raise ValueError("Legacy database integrity failure")
                groups, orphans = _partition(normalized, archive_orphans=archive_orphans)
                source_rows = {table: [dict(row) for row in normalized.execute(f'SELECT * FROM "{table}" ORDER BY rowid')] for table in TABLES}
        files, archived = _file_groups(source, groups, archive_orphans=archive_orphans)
        _check_global_slugs(groups)
        report = {"status": "preflight", "users": {owner: {table: len(rows) for table, rows in tables.items()} for owner, tables in groups.items()}, "orphanRows": orphans, "archivedDirectories": archived, "legacyDeleted": False}
        if dry_run:
            # Validate target rows and existing files without creating user directories.
            for owner, tables in groups.items():
                target = get_user_tool_data_dir(owner, storage.TOOL_ID, create=False)
                with closing(sqlite3.connect(":memory:")) as check:
                    check.row_factory = sqlite3.Row
                    if (target / "data.db").exists():
                        with closing(sqlite3.connect((target / "data.db").resolve().as_uri() + "?mode=ro", uri=True)) as existing:
                            existing.backup(check)
                    init_schema(check)
                    _copy_rows(check, tables)
                for relative in files[owner]:
                    destination = target / "files" / relative
                    if destination.exists() and _manifest(destination) != _manifest(source / relative):
                        raise ValueError(f"Target file conflict: {relative}")
            return report
        if previous:
            backup = Path(previous["backup"])
            if not backup.is_dir():
                raise ValueError("Migration backup is missing")
            if not deleting and previous["sourceState"] != initial:
                raise ValueError("Legacy data changed since migration; stop all old workers")
            if _source_state(backup) != previous["backupState"]:
                raise ValueError("Migration backup changed")
        else:
            if backup_dir is None:
                raise ValueError("--backup-dir is required for migration")
            backup_dir = backup_dir.resolve()
            active = get_settings().storage_dir.resolve()
            if backup_dir == active or backup_dir.is_relative_to(active):
                raise ValueError("Backups must be outside the active storage directory")
            backup = backup_dir / (datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S") + "-" + uuid4().hex[:8])
            backup.mkdir(parents=True, mode=0o700)
            with closing(sqlite3.connect(source_path.resolve().as_uri() + "?mode=ro", uri=True)) as old:
                with closing(sqlite3.connect(backup / "data.db")) as destination:
                    old.backup(destination)
            (backup / "data.db").chmod(0o600)
            for dirname in ("snapshots", "templates"):
                if (root / dirname).exists():
                    shutil.copytree(root / dirname, backup / dirname)
                    if _manifest(root / dirname) != _manifest(backup / dirname):
                        raise ValueError("Backup file verification failed")
            with closing(sqlite3.connect((backup / "data.db").resolve().as_uri() + "?mode=ro", uri=True)) as check:
                if check.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                    raise ValueError("Backup database integrity failure")
            if _source_state(root) != initial:
                raise ValueError("Legacy data changed during backup")
            previous = {"version": 1, "status": "copying", "archiveOrphans": archive_orphans, "orphanRows": orphans, "archivedDirectories": archived, "backup": str(backup), "sourceState": initial, "backupState": _source_state(backup)}
            _atomic_json(receipt_path, previous)
        # Prove the backup contains every legacy row, including archived orphans
        # and commits that were still in the source WAL.
        with closing(sqlite3.connect(":memory:")) as check:
            with closing(sqlite3.connect((backup / "data.db").resolve().as_uri() + "?mode=ro", uri=True)) as backup_conn:
                backup_conn.backup(check)
            check.row_factory = sqlite3.Row
            init_schema(check)
            for table, records in source_rows.items():
                if records != [dict(row) for row in check.execute(f'SELECT * FROM "{table}" ORDER BY rowid')]:
                    raise ValueError(f"Backup row verification failed: {table}")
        # Preflight ALL target databases before committing any of them.
        for owner, tables in groups.items():
            target = get_user_tool_data_dir(owner, storage.TOOL_ID, create=False)
            with closing(sqlite3.connect(":memory:")) as check:
                check.row_factory = sqlite3.Row
                if (target / "data.db").exists():
                    with closing(sqlite3.connect((target / "data.db").resolve().as_uri() + "?mode=ro", uri=True)) as existing:
                        existing.backup(check)
                init_schema(check)
                _copy_rows(check, tables)
            for relative in files[owner]:
                destination = target / "files" / relative
                if destination.exists() and _manifest(destination) != _manifest(source / relative):
                    raise ValueError(f"Target file conflict: {relative}")
        for owner, tables in groups.items():
            target = get_user_tool_data_dir(owner, storage.TOOL_ID)
            for relative in files[owner]:
                destination = target / "files" / relative
                expected = _manifest(source / relative)
                if destination.exists():
                    if _manifest(destination) != expected:
                        raise ValueError(f"Target file conflict: {relative}")
                    continue
                destination.parent.mkdir(parents=True, exist_ok=True)
                temporary = destination.with_name(destination.name + ".migrating")
                if temporary.exists():
                    shutil.rmtree(temporary)
                shutil.copytree(source / relative, temporary)
                if _manifest(temporary) != expected:
                    raise ValueError(f"Copied file verification failed: {relative}")
                os.replace(temporary, destination)
            with closing(sqlite3.connect(target / "data.db")) as conn:
                conn.row_factory = sqlite3.Row
                init_schema(conn)
                with conn:
                    _copy_rows(conn, tables)
        _verify_target(source, groups, files)
        if not deleting and _source_state(root) != initial:
            raise ValueError("Legacy data changed during migration")
        previous["status"] = "verified"
        _atomic_json(receipt_path, previous)
        if delete_legacy or deleting:
            # Verify backups and destinations again before removing originals.
            if _source_state(backup) != previous["backupState"]:
                raise ValueError("Migration backup changed")
            _verify_target(source, groups, files)
            with closing(sqlite3.connect(source_path.resolve().as_uri() + "?mode=rw", uri=True, timeout=1)) as guard:
                guard.execute("BEGIN EXCLUSIVE")
                remaining = _source_state(root)
                if (not deleting and remaining != initial) or any(previous["sourceState"].get(name) != digest for name, digest in remaining.items()):
                    raise ValueError("Legacy data changed before deletion")
                previous["status"] = "deleting"
                _atomic_json(receipt_path, previous)
                for dirname in ("snapshots", "templates"):
                    if (root / dirname).exists():
                        shutil.rmtree(root / dirname)
                for suffix in ("-wal", "-shm", "-journal", ""):
                    (root / ("data.db" + suffix)).unlink(missing_ok=True)
            previous["status"] = "complete"
            _atomic_json(receipt_path, previous)
            report["legacyDeleted"] = True
        report.update(status=previous["status"], backup=str(backup))
        return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--storage-dir", type=Path)
    parser.add_argument("--platform-db", type=Path)
    parser.add_argument("--backup-dir", type=Path)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--delete-legacy", action="store_true", help="Delete old DB and files only after backup and full verification")
    orphan_policy = parser.add_mutually_exclusive_group()
    orphan_policy.add_argument("--archive-orphans", dest="archive_orphans", action="store_true", default=True, help="Default: remove orphan rows/files from active storage, retaining them in the full backup")
    orphan_policy.add_argument("--strict-owners", dest="archive_orphans", action="store_false", help="Stop instead of cleaning records/files with missing owners")
    args = parser.parse_args()
    settings = get_settings()
    if args.storage_dir:
        settings.storage_dir = args.storage_dir
        settings.platform_db_path = args.platform_db or args.storage_dir / "data" / "platform.db"
    elif args.platform_db:
        settings.platform_db_path = args.platform_db
    try:
        print(json.dumps(migrate_legacy(backup_dir=args.backup_dir, dry_run=args.dry_run, delete_legacy=args.delete_legacy, archive_orphans=args.archive_orphans), ensure_ascii=False, indent=2))
    except (ValueError, OSError, sqlite3.Error) as error:
        parser.exit(1, f"Migration stopped; legacy data retained or recoverable from backup: {error}\n")


if __name__ == "__main__":
    main()
