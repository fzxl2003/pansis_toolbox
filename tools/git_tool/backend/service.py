"""Backend service for the Git tool.

All Git operations are executed on a user-authorized SSH server through the
platform SSH connection pool.  The platform database stores only per-user
repository registrations, operation logs, interactive rebase plans and UI
preferences; repository contents never leave the SSH server.
"""
from __future__ import annotations

import asyncio
import base64
import difflib
import json
import posixpath
import re
import shlex
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Iterator

from starlette.websockets import WebSocketDisconnect

from backend.app.core.config import get_settings
from backend.app.core.errors import ToolboxError
from backend.app.db.database import user_tool_connection_context
from backend.app.services import github_key_service, ssh_connection_service, ssh_server_service
from backend.app.services.auth_service import User, get_user_by_session_token
from backend.app.services.data_management import DataCategory, register_tool_categories
from backend.app.services.ssh_connection_service import SSHConnectionSpec
from backend.app.services.tool_access_service import require_tool_access

TOOL_ID = "git_tool"
DEFAULT_TIMEOUT = 30
NETWORK_TIMEOUT = 120
MAX_OUTPUT = 2 * 1024 * 1024
MAX_FILE_SIZE = 512 * 1024
MAX_DIFF_SIZE = 512 * 1024
MAX_REBASE_COMMITS = 200
MAX_CHERRY_PICK_COMMITS = 100
TEMP_PREFIX = "pansis_git_tool_"

CONFLICT_STATUSES = {"DD", "AU", "UD", "UA", "DU", "AA", "UU"}
SYNC_STRATEGIES = {"merge", "rebase", "ff-only"}

_initialized_dbs: set[str] = set()
_repo_locks_guard = threading.Lock()
_repo_locks: dict[str, threading.Lock] = {}

register_tool_categories(
    TOOL_ID,
    [
        DataCategory(
            "config",
            ["git_repositories", "git_rebase_plans", "git_ui_prefs", "git_terminal_commands", "git_cherry_pick_ops"],
            None,
            "Git 仓库注册与配置",
        ),
        DataCategory(
            "history",
            ["git_operation_logs"],
            "started_at",
            "Git 操作历史",
        ),
    ],
)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def init_database(user_id: str) -> None:
    with user_tool_connection_context(user_id, TOOL_ID) as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS git_repositories (
                id TEXT PRIMARY KEY,
                server_id TEXT NOT NULL,
                repo_path TEXT NOT NULL,
                name TEXT NOT NULL,
                deploy_key_id TEXT NOT NULL DEFAULT '',
                default_branch TEXT NOT NULL DEFAULT '',
                sync_strategy TEXT NOT NULL DEFAULT 'merge',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                UNIQUE(server_id, repo_path)
            );
            CREATE TABLE IF NOT EXISTS git_operation_logs (
                id TEXT PRIMARY KEY,
                repo_id TEXT NOT NULL,
                operation TEXT NOT NULL,
                status TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                started_at TEXT NOT NULL,
                finished_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_git_logs_repo_time
                ON git_operation_logs(repo_id, started_at);
            CREATE TABLE IF NOT EXISTS git_rebase_plans (
                repo_id TEXT PRIMARY KEY,
                base_ref TEXT NOT NULL,
                head_ref TEXT NOT NULL,
                original_head TEXT NOT NULL,
                todo_json TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'active',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS git_ui_prefs (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS git_commit_edit_ops (
                repo_id TEXT PRIMARY KEY,
                branch_ref TEXT NOT NULL DEFAULT '',
                branch_name TEXT NOT NULL DEFAULT '',
                source_tip_sha TEXT NOT NULL DEFAULT '',
                selected_commit_sha TEXT NOT NULL,
                selected_commit_label TEXT NOT NULL DEFAULT '',
                new_commit_sha TEXT NOT NULL,
                mode TEXT NOT NULL,
                new_branch_name TEXT NOT NULL DEFAULT '',
                worktree_dir TEXT NOT NULL,
                push INTEGER NOT NULL DEFAULT 0,
                force_push_confirmed INTEGER NOT NULL DEFAULT 0,
                rewritten INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS git_terminal_commands (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                command TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS git_cherry_pick_ops (
                repo_id TEXT PRIMARY KEY,
                target_branch_ref TEXT NOT NULL DEFAULT '',
                target_branch_name TEXT NOT NULL DEFAULT '',
                anchor_sha TEXT NOT NULL,
                anchor_label TEXT NOT NULL DEFAULT '',
                expected_tip_sha TEXT NOT NULL DEFAULT '',
                commits_json TEXT NOT NULL,
                pending_json TEXT NOT NULL,
                descendant_count INTEGER NOT NULL DEFAULT 0,
                squash INTEGER NOT NULL DEFAULT 0,
                squash_message TEXT NOT NULL DEFAULT '',
                keep_descendants INTEGER NOT NULL DEFAULT 0,
                phase TEXT NOT NULL DEFAULT 'pick',
                current_index INTEGER NOT NULL DEFAULT 0,
                base_sha TEXT NOT NULL DEFAULT '',
                worktree_dir TEXT NOT NULL,
                mode TEXT NOT NULL DEFAULT 'new_branch',
                new_branch_name TEXT NOT NULL DEFAULT '',
                push INTEGER NOT NULL DEFAULT 0,
                force_push_confirmed INTEGER NOT NULL DEFAULT 0,
                rewritten INTEGER NOT NULL DEFAULT 0,
                resolved_files_json TEXT NOT NULL DEFAULT '[]',
                resolved_history_json TEXT NOT NULL DEFAULT '{}',
                resolved_file_meta_json TEXT NOT NULL DEFAULT '{}',
                resolved_history_meta_json TEXT NOT NULL DEFAULT '{}',
                conflict_restore_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            """
        )
        cp_columns = {row["name"] for row in conn.execute("PRAGMA table_info(git_cherry_pick_ops)").fetchall()}
        if "resolved_files_json" not in cp_columns:
            conn.execute("ALTER TABLE git_cherry_pick_ops ADD COLUMN resolved_files_json TEXT NOT NULL DEFAULT '[]'")
        if "resolved_history_json" not in cp_columns:
            conn.execute("ALTER TABLE git_cherry_pick_ops ADD COLUMN resolved_history_json TEXT NOT NULL DEFAULT '{}'")
        if "resolved_file_meta_json" not in cp_columns:
            conn.execute("ALTER TABLE git_cherry_pick_ops ADD COLUMN resolved_file_meta_json TEXT NOT NULL DEFAULT '{}'")
        if "resolved_history_meta_json" not in cp_columns:
            conn.execute("ALTER TABLE git_cherry_pick_ops ADD COLUMN resolved_history_meta_json TEXT NOT NULL DEFAULT '{}'")
        if "conflict_restore_json" not in cp_columns:
            conn.execute("ALTER TABLE git_cherry_pick_ops ADD COLUMN conflict_restore_json TEXT NOT NULL DEFAULT '{}'")
    _initialized_dbs.add(user_id)


def _active_commit_edit_op(user_id: str, repo_id: str) -> dict[str, Any] | None:
    init_database(user_id)
    with user_tool_connection_context(user_id, TOOL_ID) as conn:
        row = conn.execute("SELECT * FROM git_commit_edit_ops WHERE repo_id=?", (repo_id,)).fetchone()
    return dict(row) if row is not None else None


def _save_commit_edit_op(user_id: str, repo_id: str, values: dict[str, Any]) -> None:
    init_database(user_id)
    now = _now()
    with user_tool_connection_context(user_id, TOOL_ID) as conn:
        conn.execute(
            """INSERT INTO git_commit_edit_ops
               (repo_id, branch_ref, branch_name, source_tip_sha, selected_commit_sha, selected_commit_label,
                new_commit_sha, mode, new_branch_name, worktree_dir, push, force_push_confirmed, rewritten,
                created_at, updated_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(repo_id) DO UPDATE SET
                 branch_ref=excluded.branch_ref, branch_name=excluded.branch_name,
                 source_tip_sha=excluded.source_tip_sha, selected_commit_sha=excluded.selected_commit_sha,
                 selected_commit_label=excluded.selected_commit_label, new_commit_sha=excluded.new_commit_sha,
                 mode=excluded.mode, new_branch_name=excluded.new_branch_name,
                 worktree_dir=excluded.worktree_dir, push=excluded.push,
                 force_push_confirmed=excluded.force_push_confirmed, rewritten=excluded.rewritten,
                 updated_at=excluded.updated_at""",
            (
                repo_id,
                values.get("branch_ref", ""),
                values.get("branch_name", ""),
                values.get("source_tip_sha", ""),
                values.get("selected_commit_sha", ""),
                values.get("selected_commit_label", ""),
                values.get("new_commit_sha", ""),
                values.get("mode", "new_branch"),
                values.get("new_branch_name", ""),
                values.get("worktree_dir", ""),
                int(bool(values.get("push", False))),
                int(bool(values.get("force_push_confirmed", False))),
                int(bool(values.get("rewritten", False))),
                now,
                now,
            ),
        )


def _delete_commit_edit_op(user_id: str, repo_id: str) -> None:
    init_database(user_id)
    with user_tool_connection_context(user_id, TOOL_ID) as conn:
        conn.execute("DELETE FROM git_commit_edit_ops WHERE repo_id=?", (repo_id,))


def _active_cherry_pick_op(user_id: str, repo_id: str) -> dict[str, Any] | None:
    init_database(user_id)
    with user_tool_connection_context(user_id, TOOL_ID) as conn:
        row = conn.execute("SELECT * FROM git_cherry_pick_ops WHERE repo_id=?", (repo_id,)).fetchone()
    return dict(row) if row is not None else None


def _save_cherry_pick_op(user_id: str, repo_id: str, values: dict[str, Any]) -> None:
    init_database(user_id)
    now = _now()
    with user_tool_connection_context(user_id, TOOL_ID) as conn:
        conn.execute(
            """INSERT INTO git_cherry_pick_ops
               (repo_id, target_branch_ref, target_branch_name, anchor_sha, anchor_label,
                expected_tip_sha, commits_json, pending_json, descendant_count, squash, squash_message,
                keep_descendants, phase, current_index, base_sha, worktree_dir, mode, new_branch_name,
                push, force_push_confirmed, rewritten, resolved_files_json, resolved_history_json,
                resolved_file_meta_json, resolved_history_meta_json, conflict_restore_json, created_at, updated_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(repo_id) DO UPDATE SET
                 target_branch_ref=excluded.target_branch_ref,
                 target_branch_name=excluded.target_branch_name,
                 anchor_sha=excluded.anchor_sha,
                 anchor_label=excluded.anchor_label,
                 expected_tip_sha=excluded.expected_tip_sha,
                 commits_json=excluded.commits_json,
                 pending_json=excluded.pending_json,
                 descendant_count=excluded.descendant_count,
                 squash=excluded.squash,
                 squash_message=excluded.squash_message,
                 keep_descendants=excluded.keep_descendants,
                 phase=excluded.phase,
                 current_index=excluded.current_index,
                 base_sha=excluded.base_sha,
                 worktree_dir=excluded.worktree_dir,
                 mode=excluded.mode,
                 new_branch_name=excluded.new_branch_name,
                 push=excluded.push,
                 force_push_confirmed=excluded.force_push_confirmed,
                 rewritten=excluded.rewritten,
                 resolved_files_json=excluded.resolved_files_json,
                 resolved_history_json=excluded.resolved_history_json,
                 resolved_file_meta_json=excluded.resolved_file_meta_json,
                 resolved_history_meta_json=excluded.resolved_history_meta_json,
                 conflict_restore_json=excluded.conflict_restore_json,
                 updated_at=excluded.updated_at""",
            (
                repo_id,
                str(values.get("target_branch_ref", "")),
                str(values.get("target_branch_name", "")),
                str(values.get("anchor_sha", "")),
                str(values.get("anchor_label", "")),
                str(values.get("expected_tip_sha", "")),
                str(values.get("commits_json", "[]")),
                str(values.get("pending_json", "[]")),
                int(values.get("descendant_count", 0) or 0),
                int(values.get("squash", 0) or 0) if int(values.get("squash", 0) or 0) in {0, 1, 2} else (1 if values.get("squash") else 0),
                str(values.get("squash_message", "")),
                int(bool(values.get("keep_descendants", False))),
                str(values.get("phase", "pick")),
                int(values.get("current_index", 0) or 0),
                str(values.get("base_sha", "")),
                str(values.get("worktree_dir", "")),
                str(values.get("mode", "new_branch")),
                str(values.get("new_branch_name", "")),
                int(bool(values.get("push", False))),
                int(bool(values.get("force_push_confirmed", False))),
                int(bool(values.get("rewritten", False))),
                str(values.get("resolved_files_json", "[]")),
                str(values.get("resolved_history_json", "{}")),
                str(values.get("resolved_file_meta_json", "{}")),
                str(values.get("resolved_history_meta_json", "{}")),
                str(values.get("conflict_restore_json", "{}")),
                now,
                now,
            ),
        )


def _delete_cherry_pick_op(user_id: str, repo_id: str) -> None:
    init_database(user_id)
    with user_tool_connection_context(user_id, TOOL_ID) as conn:
        conn.execute("DELETE FROM git_cherry_pick_ops WHERE repo_id=?", (repo_id,))


# ============================================================
# SSH transport
# ============================================================


@dataclass
class ExecResult:
    out: str
    err: str
    code: int
    truncated: bool = False


class _SshSession:
    def __init__(self, lease: Any) -> None:
        self.lease = lease

    def exec(self, command: str, timeout: int = DEFAULT_TIMEOUT, max_output: int = MAX_OUTPUT) -> ExecResult:
        _, stdout, stderr = self.lease.exec_command(command, timeout=timeout)
        channel = stdout.channel
        chunks = bytearray()
        truncated = False
        while len(chunks) < max_output:
            chunk = stdout.read(min(65536, max_output - len(chunks)))
            if not chunk:
                break
            chunks.extend(chunk)
        if len(chunks) >= max_output:
            extra = stdout.read(1)
            if extra:
                truncated = True
                try:
                    channel.close()
                except Exception:
                    pass
        err = stderr.read(65536).decode("utf-8", errors="replace")
        try:
            code = channel.recv_exit_status()
        except Exception:
            code = -1 if truncated else 1
        return ExecResult(
            out=chunks.decode("utf-8", errors="replace"),
            err=err,
            code=code,
            truncated=truncated,
        )

    def write_bytes(self, path: str, data: bytes, mode: int = 0o600) -> None:
        sftp = self.lease.open_sftp()
        try:
            with sftp.open(path, "wb") as handle:
                handle.write(data)
            sftp.chmod(path, mode)
        finally:
            sftp.close()

    def read_bytes(self, path: str, max_bytes: int) -> bytes:
        sftp = self.lease.open_sftp()
        try:
            stat = sftp.stat(path)
            if stat.st_size is not None and stat.st_size > max_bytes:
                raise ToolboxError(
                    "FILE_TOO_LARGE",
                    f"文件超过大小限制（{max_bytes // 1024} KiB）",
                    status_code=400,
                    tool_id=TOOL_ID,
                )
            with sftp.open(path, "rb") as handle:
                return handle.read(max_bytes + 1)
        finally:
            sftp.close()

    def remove_path(self, path: str) -> None:
        sftp = self.lease.open_sftp()
        try:
            try:
                sftp.remove(path)
            except Exception:
                pass
        finally:
            sftp.close()


def _ssh_spec(user: User, server_id: str, timeout: int = 20) -> SSHConnectionSpec:
    try:
        import paramiko
    except ImportError as exc:  # pragma: no cover - handled by platform pool too
        raise ToolboxError(
            "SSH_DEPENDENCY_MISSING",
            "缺少 paramiko 依赖，无法执行 SSH 命令",
            status_code=500,
            tool_id=TOOL_ID,
        ) from exc

    credentials = ssh_server_service.get_server_credentials(server_id, user)
    auth_type = credentials["auth_type"]
    if auth_type == "private_key":
        pkey = ssh_server_service.load_private_key(
            credentials["private_key"], credentials["private_key_passphrase"], paramiko
        )
        fingerprint = ssh_connection_service.auth_fingerprint(
            auth_type, credentials["private_key"], credentials["private_key_passphrase"]
        )
        return SSHConnectionSpec(
            tool_id=TOOL_ID,
            server_id=server_id,
            host=credentials["host"],
            port=int(credentials["port"]),
            username=credentials["ssh_username"],
            auth_fingerprint=fingerprint,
            pkey=pkey,
            connect_timeout=timeout,
        )
    return SSHConnectionSpec(
        tool_id=TOOL_ID,
        server_id=server_id,
        host=credentials["host"],
        port=int(credentials["port"]),
        username=credentials["ssh_username"],
        auth_fingerprint=ssh_connection_service.auth_fingerprint(auth_type, credentials["ssh_password"]),
        password=credentials["ssh_password"],
        connect_timeout=timeout,
    )


@contextmanager
def _transport(user: User, server_id: str) -> Iterator[Any]:
    spec = _ssh_spec(user, server_id)
    with ssh_connection_service.borrowed_client(spec) as lease:
        yield _SshSession(lease)


# ============================================================
# Command helpers
# ============================================================


def _q(value: Any) -> str:
    return shlex.quote(str(value))


def _build_command(
    *,
    repo_path: str | None,
    args: list[str],
    env: dict[str, str] | None = None,
    key_path: str | None = None,
) -> str:
    envs: dict[str, str] = {"GIT_TERMINAL_PROMPT": "0", "GIT_EDITOR": "true", "LC_ALL": "C"}
    if key_path:
        ssh_command = (
            f"ssh -i {_q(key_path)} -o IdentitiesOnly=yes -o BatchMode=yes "
            "-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null"
        )
        envs["GIT_SSH_COMMAND"] = ssh_command
    if env:
        envs.update(env)
    env_part = " ".join(f"{name}={_q(value)}" for name, value in envs.items())
    parts = ["git", "--no-pager"]
    if repo_path is not None:
        parts += ["-C", _q(repo_path)]
    parts += [_q(arg) for arg in args]
    return f"{env_part} {' '.join(parts)}"


def _sanitize(text: str, limit: int = 600) -> str:
    text = re.sub(rf"/tmp/{TEMP_PREFIX}[A-Za-z0-9/_.-]+", "<temp>", text or "")
    text = re.sub(r"(?i)(password|token|authorization)\s*[:=]\s*\S+", r"\1=<redacted>", text)
    text = text.strip()
    return text[:limit]


def _git_error(result: ExecResult) -> ToolboxError:
    raw = (result.err or result.out or "Git 命令失败").strip()
    low = raw.lower()
    message = _sanitize(raw)
    if result.code == 127 or "git: command not found" in low or "git: not found" in low:
        return ToolboxError("GIT_NOT_AVAILABLE", "服务器未安装 git 或 git 不在 PATH 中", status_code=400, tool_id=TOOL_ID)
    if "not a git repository" in low or "cannot change to" in low or "does not exist" in low:
        return ToolboxError("REPO_NOT_FOUND", "仓库路径不存在或不是 Git 仓库", status_code=404, tool_id=TOOL_ID, extra={"detail": message})
    if "index.lock" in low:
        return ToolboxError("REPO_BUSY", "仓库存在未释放的 index.lock，或正在执行其他操作", status_code=409, tool_id=TOOL_ID)
    if "permission denied" in low and "publickey" in low:
        return ToolboxError("REMOTE_AUTH_FAILED", "远端认证失败，请检查 Deploy Key 权限", status_code=502, tool_id=TOOL_ID)
    if "host key verification failed" in low or "could not read from remote repository" in low:
        return ToolboxError("REMOTE_AUTH_FAILED", "无法访问远端仓库，请检查远端地址、网络或 Deploy Key", status_code=502, tool_id=TOOL_ID, extra={"detail": message})
    if "please tell me who you are" in low:
        return ToolboxError("GIT_IDENTITY_MISSING", "服务器上的 Git 未配置 user.name / user.email", status_code=400, tool_id=TOOL_ID)
    if "non-fast-forward" in low or "fetch first" in low or "rejected" in low:
        return ToolboxError("PUSH_REJECTED", "推送被拒绝：远端包含本地没有的提交，请先拉取同步", status_code=409, tool_id=TOOL_ID, extra={"detail": message})
    if "timed out" in low or "timeout" in low:
        return ToolboxError("GIT_TIMEOUT", "Git 操作超时", status_code=504, tool_id=TOOL_ID)
    code = "GIT_COMMAND_FAILED"
    if "conflict" in low or "needs merge" in low or "unmerged" in low:
        code = "GIT_CONFLICT"
    return ToolboxError(code, message or "Git 命令失败", status_code=400, tool_id=TOOL_ID)


def _run_git(
    tr: Any,
    repo_path: str | None,
    args: list[str],
    *,
    timeout: int = DEFAULT_TIMEOUT,
    env: dict[str, str] | None = None,
    key_path: str | None = None,
    allow_fail: bool = False,
    max_output: int = MAX_OUTPUT,
) -> ExecResult:
    command = _build_command(repo_path=repo_path, args=args, env=env, key_path=key_path)
    try:
        result = tr.exec(command, timeout=timeout, max_output=max_output)
    except Exception as exc:  # noqa: BLE001
        if isinstance(exc, ToolboxError):
            raise
        low = str(exc).lower()
        if "timeout" in low or "timed out" in low:
            raise ToolboxError("GIT_TIMEOUT", "Git 操作超时", status_code=504, tool_id=TOOL_ID) from exc
        ssh_connection_service.invalidate(tool_id=TOOL_ID)
        raise ToolboxError("SSH_COMMAND_FAILED", _sanitize(str(exc)) or "SSH 命令执行失败", status_code=502, tool_id=TOOL_ID) from exc
    if result.truncated and not allow_fail:
        # Most commands tolerate truncated output; only large diffs/files are
        # explicitly capped by their calling endpoints.
        pass
    if result.code != 0 and not allow_fail:
        raise _git_error(result)
    return result


def _run_shell(tr: Any, command: str, *, timeout: int = DEFAULT_TIMEOUT, max_output: int = 65536) -> ExecResult:
    try:
        return tr.exec(command, timeout=timeout, max_output=max_output)
    except Exception as exc:  # noqa: BLE001
        if isinstance(exc, ToolboxError):
            raise
        raise ToolboxError("SSH_COMMAND_FAILED", _sanitize(str(exc)) or "SSH 命令执行失败", status_code=502, tool_id=TOOL_ID) from exc


@contextmanager
def _deploy_key_file(tr: Any, user: User, key_id: str) -> Iterator[str | None]:
    if not key_id:
        yield None
        return
    private_key = github_key_service.get_private_key(key_id, user)
    path = f"/tmp/{TEMP_PREFIX}{uuid.uuid4().hex}.key"
    try:
        tr.write_bytes(path, (private_key.rstrip("\n") + "\n").encode("utf-8"), 0o600)
    except Exception as exc:  # noqa: BLE001
        raise ToolboxError("DEPLOY_KEY_WRITE_FAILED", "无法在服务器上准备 Deploy Key", status_code=502, tool_id=TOOL_ID) from exc
    try:
        yield path
    finally:
        try:
            tr.remove_path(path)
        except Exception:
            pass


def _validate_deploy_key(user: User, key_id: str) -> str:
    key_id = (key_id or "").strip()
    if not key_id:
        return ""
    keys = github_key_service.list_keys(user)
    if not any(item["id"] == key_id for item in keys):
        raise ToolboxError("DEPLOY_KEY_NOT_FOUND", "Deploy Key 不存在或不属于当前用户", status_code=404, tool_id=TOOL_ID)
    return key_id


# ============================================================
# Validation helpers
# ============================================================

_REF_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/@{}~^+-]*$")
_SHA_RE = re.compile(r"^[0-9a-fA-F]{4,40}$")
_REMOTE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_BRANCH_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$")


def _validate_ref(ref: str, *, field: str = "ref") -> str:
    value = (ref or "").strip()
    if not value or value.startswith("-") or value.startswith("/") or value.endswith("/"):
        raise ToolboxError("INVALID_REF", f"{field} 不合法", status_code=400, tool_id=TOOL_ID)
    if ".." in value or " " in value or "\n" in value or "\r" in value or "\t" in value:
        raise ToolboxError("INVALID_REF", f"{field} 不合法", status_code=400, tool_id=TOOL_ID)
    if not _REF_RE.fullmatch(value):
        raise ToolboxError("INVALID_REF", f"{field} 包含不支持的字符", status_code=400, tool_id=TOOL_ID)
    return value


def _validate_branch_name(name: str) -> str:
    value = (name or "").strip()
    if not _BRANCH_NAME_RE.fullmatch(value) or ".." in value or "//" in value or "@{" in value:
        raise ToolboxError("INVALID_BRANCH", "分支名称不合法", status_code=400, tool_id=TOOL_ID)
    return value


def _validate_remote_name(name: str) -> str:
    value = (name or "").strip()
    if not _REMOTE_NAME_RE.fullmatch(value):
        raise ToolboxError("INVALID_REMOTE", "远端名称不合法", status_code=400, tool_id=TOOL_ID)
    return value


def _validate_repo_path(path: str) -> str:
    value = (path or "").strip()
    if not value or not value.startswith("/") or "\x00" in value or "\n" in value or "\r" in value:
        raise ToolboxError("INVALID_REPO_PATH", "仓库路径必须是服务器上的绝对路径", status_code=400, tool_id=TOOL_ID)
    normalized = posixpath.normpath(value)
    if normalized == "/":
        raise ToolboxError("INVALID_REPO_PATH", "仓库路径不能是根目录", status_code=400, tool_id=TOOL_ID)
    return normalized


def _validate_remote_url(url: str) -> str:
    value = (url or "").strip()
    if not value or value.startswith("-") or "\x00" in value or "\n" in value or "\r" in value:
        raise ToolboxError("INVALID_REMOTE_URL", "远端地址不合法", status_code=400, tool_id=TOOL_ID)
    if len(value) > 2000:
        raise ToolboxError("INVALID_REMOTE_URL", "远端地址过长", status_code=400, tool_id=TOOL_ID)
    return value


def _safe_rel_path(path: str, *, allow_empty: bool = False) -> str:
    value = (path or "").strip()
    if not value:
        if allow_empty:
            return ""
        raise ToolboxError("INVALID_PATH", "文件路径不能为空", status_code=400, tool_id=TOOL_ID)
    if value.startswith("/") or "\\" in value or "\x00" in value or "\n" in value or "\r" in value:
        raise ToolboxError("INVALID_PATH", "文件路径不合法", status_code=400, tool_id=TOOL_ID)
    normalized = posixpath.normpath(value)
    if normalized in {".", ".."} or normalized.startswith("../"):
        raise ToolboxError("INVALID_PATH", "文件路径不合法", status_code=400, tool_id=TOOL_ID)
    parts = normalized.split("/")
    if any(part in {"", ".", "..", ".git"} for part in parts):
        raise ToolboxError("INVALID_PATH", "文件路径不合法", status_code=400, tool_id=TOOL_ID)
    return normalized


def _remote_path(repo_path: str, rel_path: str) -> str:
    return posixpath.join(repo_path, rel_path)


def _mask_url(url: str) -> str:
    return re.sub(r"(://)[^/@\s]+@", r"\1***@", url or "")


def _sanitize_ref_arg(ref: str) -> str:
    return ref if ref else "HEAD"


# ============================================================
# Per-user repository records
# ============================================================


def _public_repo(row: Any, server_name: str = "") -> dict[str, Any]:
    return {
        "id": row["id"],
        "serverId": row["server_id"],
        "serverName": server_name,
        "repoPath": row["repo_path"],
        "name": row["name"],
        "deployKeyId": row["deploy_key_id"],
        "defaultBranch": row["default_branch"],
        "syncStrategy": row["sync_strategy"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _server_names(user: User) -> dict[str, str]:
    try:
        return {item["id"]: item["name"] for item in ssh_server_service.list_servers(user)}
    except Exception:
        return {}


def _require_repo(user: User, repo_id: str) -> dict[str, Any]:
    init_database(user.id)
    with user_tool_connection_context(user.id, TOOL_ID) as conn:
        row = conn.execute("SELECT * FROM git_repositories WHERE id=?", (repo_id,)).fetchone()
    if row is None:
        raise ToolboxError("REPO_NOT_FOUND", "仓库不存在或无权访问", status_code=404, tool_id=TOOL_ID)
    return dict(row)


@contextmanager
def _repo_lock(
    user_id: str,
    repo_id: str,
    *,
    allow_commit_edit: bool = False,
    allow_cherry_pick: bool = False,
) -> Iterator[None]:
    with _repo_locks_guard:
        lock = _repo_locks.setdefault(f"{user_id}:{repo_id}", threading.Lock())
    if not lock.acquire(blocking=False):
        raise ToolboxError("REPO_BUSY", "该仓库正在执行其他操作，请稍后再试", status_code=409, tool_id=TOOL_ID)
    try:
        if not allow_commit_edit and not allow_cherry_pick:
            if _active_commit_edit_op(user_id, repo_id) is not None:
                raise ToolboxError(
                    "REPO_BUSY",
                    "该仓库有进行中的历史提交修改操作，请先完成或中止后再执行其他操作",
                    status_code=409,
                    tool_id=TOOL_ID,
                )
            if _active_cherry_pick_op(user_id, repo_id) is not None:
                raise ToolboxError(
                    "REPO_BUSY",
                    "该仓库有进行中的 Cherry-pick 操作，请先完成或中止后再执行其他操作",
                    status_code=409,
                    tool_id=TOOL_ID,
                )
        yield
    finally:
        lock.release()


def _record_log(user_id: str, repo_id: str, operation: str, status: str, summary: str = "") -> None:
    try:
        with user_tool_connection_context(user_id, TOOL_ID) as conn:
            conn.execute(
                "INSERT INTO git_operation_logs(id, repo_id, operation, status, summary, started_at, finished_at) VALUES(?,?,?,?,?,?,?)",
                (uuid.uuid4().hex, repo_id, operation, status, _sanitize(summary, 300), _now(), _now()),
            )
    except Exception:
        pass


@contextmanager
def _audited(user: User, repo_id: str, operation: str) -> Iterator[dict[str, Any]]:
    info: dict[str, Any] = {"summary": ""}
    try:
        yield info
    except ToolboxError as exc:
        _record_log(user.id, repo_id, operation, "failed", f"{exc.code}: {exc.message}")
        raise
    except Exception as exc:  # noqa: BLE001
        _record_log(user.id, repo_id, operation, "failed", str(exc))
        raise
    else:
        _record_log(user.id, repo_id, operation, "success", info.get("summary", ""))


def _require_confirmed(confirmed: bool, action: str) -> None:
    if not confirmed:
        raise ToolboxError("CONFIRMATION_REQUIRED", f"执行「{action}」需要二次确认", status_code=400, tool_id=TOOL_ID)


def list_servers(user: User) -> list[dict[str, Any]]:
    servers = ssh_server_service.list_servers(user)
    return [
        {
            "id": item["id"],
            "name": item["name"],
            "host": item["host"],
            "port": item["port"],
            "sshUsername": item["sshUsername"],
            "authType": item["authType"],
        }
        for item in servers
        if item.get("enabled", True)
    ]


def list_repositories(user: User) -> list[dict[str, Any]]:
    init_database(user.id)
    names = _server_names(user)
    with user_tool_connection_context(user.id, TOOL_ID) as conn:
        rows = conn.execute("SELECT * FROM git_repositories ORDER BY updated_at DESC, name COLLATE NOCASE").fetchall()
    return [_public_repo(row, names.get(row["server_id"], "")) for row in rows]


def _insert_repo(
    user: User,
    *,
    server_id: str,
    repo_path: str,
    name: str,
    deploy_key_id: str,
    default_branch: str,
    sync_strategy: str,
) -> dict[str, Any]:
    init_database(user.id)
    repo_id = uuid.uuid4().hex
    now = _now()
    try:
        with user_tool_connection_context(user.id, TOOL_ID) as conn:
            conn.execute(
                """INSERT INTO git_repositories
                   (id, server_id, repo_path, name, deploy_key_id, default_branch, sync_strategy, created_at, updated_at)
                   VALUES(?,?,?,?,?,?,?,?,?)""",
                (repo_id, server_id, repo_path, name, deploy_key_id, default_branch, sync_strategy, now, now),
            )
            row = conn.execute("SELECT * FROM git_repositories WHERE id=?", (repo_id,)).fetchone()
    except Exception as exc:
        if "unique" in str(exc).lower():
            raise ToolboxError("REPO_ALREADY_REGISTERED", "该服务器上的这个仓库已经注册", status_code=409, tool_id=TOOL_ID) from exc
        raise
    names = _server_names(user)
    return _public_repo(row, names.get(server_id, ""))


def _inspect_repo_path(tr: Any, path: str) -> str:
    check = _run_shell(tr, f"cd {_q(path)} 2>/dev/null && pwd -P")
    if check.code != 0 or not check.out.strip():
        raise ToolboxError("INVALID_REPO_PATH", "服务器上不存在该目录", status_code=400, tool_id=TOOL_ID)
    real_path = check.out.strip().splitlines()[-1]
    inside = _run_git(tr, real_path, ["rev-parse", "--is-inside-work-tree"], allow_fail=True)
    if inside.code != 0 or inside.out.strip() != "true":
        raise ToolboxError("INVALID_REPO_PATH", "该路径不是 Git 工作仓库（不支持裸仓库）", status_code=400, tool_id=TOOL_ID)
    toplevel = _run_git(tr, real_path, ["rev-parse", "--show-toplevel"])
    top = toplevel.out.strip().splitlines()[-1]
    if posixpath.normpath(path) != posixpath.normpath(top):
        raise ToolboxError("INVALID_REPO_PATH", "请填写仓库根目录路径", status_code=400, tool_id=TOOL_ID)
    return top


def create_repository(
    user: User,
    *,
    server_id: str,
    repo_path: str,
    name: str,
    deploy_key_id: str = "",
    default_branch: str = "",
    sync_strategy: str = "merge",
) -> dict[str, Any]:
    server_id = (server_id or "").strip()
    if not server_id:
        raise ToolboxError("INVALID_INPUT", "请选择 SSH 服务器", status_code=400, tool_id=TOOL_ID)
    ssh_server_service.get_server(server_id, user)
    normalized_path = _validate_repo_path(repo_path)
    deploy_key_id = _validate_deploy_key(user, deploy_key_id)
    sync_strategy = sync_strategy if sync_strategy in SYNC_STRATEGIES else "merge"
    default_branch = _validate_branch_name(default_branch) if default_branch else ""
    display_name = (name or "").strip()[:120] or posixpath.basename(normalized_path.rstrip("/")) or "git-repo"
    with _transport(user, server_id) as tr:
        real_path = _inspect_repo_path(tr, normalized_path)
        if posixpath.normpath(real_path) != normalized_path:
            normalized_path = real_path
    repo = _insert_repo(
        user,
        server_id=server_id,
        repo_path=normalized_path,
        name=display_name,
        deploy_key_id=deploy_key_id,
        default_branch=default_branch,
        sync_strategy=sync_strategy,
    )
    _record_log(user.id, repo["id"], "register", "success", f"{server_id}:{normalized_path}")
    return repo


def clone_repository(
    user: User,
    *,
    server_id: str,
    repo_path: str,
    remote_url: str,
    deploy_key_id: str = "",
    name: str = "",
    default_branch: str = "",
    sync_strategy: str = "merge",
) -> dict[str, Any]:
    server_id = (server_id or "").strip()
    if not server_id:
        raise ToolboxError("INVALID_INPUT", "请选择 SSH 服务器", status_code=400, tool_id=TOOL_ID)
    ssh_server_service.get_server(server_id, user)
    target = _validate_repo_path(repo_path)
    url = _validate_remote_url(remote_url)
    deploy_key_id = _validate_deploy_key(user, deploy_key_id)
    if not deploy_key_id:
        raise ToolboxError("DEPLOY_KEY_REQUIRED", "克隆仓库需要选择一个 Deploy Key", status_code=400, tool_id=TOOL_ID)
    display_name = (name or "").strip()[:120] or posixpath.basename(target.rstrip("/")) or "git-repo"
    parent = posixpath.dirname(target) or "/"
    with _transport(user, server_id) as tr:
        mkdir = _run_shell(tr, f"mkdir -p -- {_q(parent)}")
        if mkdir.code != 0:
            raise ToolboxError("CLONE_FAILED", _sanitize(mkdir.err or mkdir.out) or "无法创建目标父目录", status_code=400, tool_id=TOOL_ID)
        with _deploy_key_file(tr, user, deploy_key_id) as key_path:
            result = _run_git(
                tr,
                None,
                ["clone", "--", url, target],
                timeout=NETWORK_TIMEOUT,
                key_path=key_path,
                allow_fail=True,
            )
        if result.code != 0:
            raise _git_error(result)
        real_path = _inspect_repo_path(tr, target)
        if not default_branch:
            branch = _run_git(tr, real_path, ["symbolic-ref", "--short", "HEAD"], allow_fail=True)
            if branch.code == 0:
                default_branch = branch.out.strip()
    repo = _insert_repo(
        user,
        server_id=server_id,
        repo_path=real_path,
        name=display_name,
        deploy_key_id=deploy_key_id,
        default_branch=default_branch,
        sync_strategy=sync_strategy if sync_strategy in SYNC_STRATEGIES else "merge",
    )
    _record_log(user.id, repo["id"], "clone", "success", f"{url} -> {real_path}")
    return repo


def get_repository(user: User, repo_id: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    names = _server_names(user)
    return _public_repo(repo, names.get(repo["server_id"], ""))


def update_repository(user: User, repo_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    name = str(payload.get("name", repo["name"])).strip()[:120]
    if not name:
        raise ToolboxError("INVALID_INPUT", "仓库显示名不能为空", status_code=400, tool_id=TOOL_ID)
    deploy_key_id = _validate_deploy_key(user, str(payload.get("deployKeyId", repo["deploy_key_id"])))
    default_branch_raw = payload.get("defaultBranch", repo["default_branch"])
    default_branch = _validate_branch_name(str(default_branch_raw)) if default_branch_raw else ""
    sync_strategy = str(payload.get("syncStrategy", repo["sync_strategy"]))
    if sync_strategy not in SYNC_STRATEGIES:
        raise ToolboxError("INVALID_SYNC_STRATEGY", "同步策略不合法", status_code=400, tool_id=TOOL_ID)
    with user_tool_connection_context(user.id, TOOL_ID) as conn:
        conn.execute(
            "UPDATE git_repositories SET name=?, deploy_key_id=?, default_branch=?, sync_strategy=?, updated_at=? WHERE id=?",
            (name, deploy_key_id, default_branch, sync_strategy, _now(), repo["id"]),
        )
        row = conn.execute("SELECT * FROM git_repositories WHERE id=?", (repo["id"],)).fetchone()
    _record_log(user.id, repo["id"], "update", "success", f"name={name}")
    return _public_repo(row, _server_names(user).get(repo["server_id"], ""))


def delete_repository(user: User, repo_id: str, *, delete_on_server: bool = False, confirmed: bool = False) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    if delete_on_server:
        _require_confirmed(confirmed, "删除服务器上的仓库目录")
        with _repo_lock(user.id, repo_id):
            with _transport(user, repo["server_id"]) as tr:
                check = _run_shell(tr, f"test -d {_q(repo['repo_path'])}")
                if check.code == 0:
                    marker = posixpath.join(repo["repo_path"], ".git")
                    has_git = _run_shell(tr, f"test -e {_q(marker)}")
                    if has_git.code != 0:
                        raise ToolboxError("INVALID_REPO_PATH", "目标目录缺少 .git，拒绝删除", status_code=400, tool_id=TOOL_ID)
                    result = _run_shell(tr, f"rm -rf -- {_q(repo['repo_path'])}")
                    if result.code != 0:
                        raise ToolboxError("DELETE_FAILED", _sanitize(result.err or result.out) or "删除服务器仓库失败", status_code=400, tool_id=TOOL_ID)
        _record_log(user.id, repo_id, "delete-repo", "success", f"server_dir={repo['repo_path']}")
    with user_tool_connection_context(user.id, TOOL_ID) as conn:
        conn.execute("DELETE FROM git_repositories WHERE id=?", (repo_id,))
        conn.execute("DELETE FROM git_rebase_plans WHERE repo_id=?", (repo_id,))
    if not delete_on_server:
        _record_log(user.id, repo_id, "unregister", "success", repo["repo_path"])
    return {"deleted": True, "removedOnServer": delete_on_server}


# ============================================================
# Status / operation parsing
# ============================================================


def _parse_status(output: str) -> dict[str, Any]:
    branch = ""
    detached = False
    upstream = ""
    ahead = 0
    behind = 0
    files: list[dict[str, Any]] = []
    tokens = output.split("\0")
    index = 0
    while index < len(tokens):
        token = tokens[index]
        index += 1
        if not token:
            continue
        if token.startswith("## "):
            line = token[3:].strip()
            if line.startswith("No commits yet on "):
                branch = line[len("No commits yet on "):]
                continue
            if line.startswith("HEAD (no branch)"):
                detached = True
                continue
            track = ""
            if line.endswith("]") and " [" in line:
                line, track = line.rsplit(" [", 1)
                track = track[:-1]
            if "..." in line:
                head, upstream = line.split("...", 1)
                branch = head
            else:
                branch = line
            match_ahead = re.search(r"ahead (\d+)", track)
            match_behind = re.search(r"behind (\d+)", track)
            ahead = int(match_ahead.group(1)) if match_ahead else 0
            behind = int(match_behind.group(1)) if match_behind else 0
            continue
        if len(token) < 4:
            continue
        xy = token[:2]
        path = token[3:]
        old_path = None
        if xy[0] in {"R", "C"} or xy[1] in {"R", "C"}:
            if index < len(tokens):
                old_path = tokens[index]
                index += 1
        staged = xy[0] not in {" ", "?"}
        unstaged = xy[1] not in {" ", "?"}
        untracked = xy == "??"
        conflicted = xy in CONFLICT_STATUSES or "U" in xy
        files.append(
            {
                "path": path,
                "oldPath": old_path,
                "indexStatus": xy[0],
                "worktreeStatus": xy[1],
                "staged": staged,
                "unstaged": unstaged,
                "untracked": untracked,
                "conflicted": conflicted,
            }
        )
    return {
        "branch": branch,
        "detached": detached,
        "upstream": upstream,
        "ahead": ahead,
        "behind": behind,
        "files": files,
        "clean": len(files) == 0,
        "conflictedCount": sum(1 for item in files if item["conflicted"]),
    }


def _operation_kind(tr: Any, repo_path: str) -> str:
    script = (
        f"gd=$(git -C {_q(repo_path)} rev-parse --absolute-git-dir 2>/dev/null) || exit 0; "
        'if [ -d "$gd/rebase-merge" ] || [ -d "$gd/rebase-apply" ]; then echo rebase; '
        'elif [ -f "$gd/MERGE_HEAD" ]; then echo merge; '
        'elif [ -f "$gd/CHERRY_PICK_HEAD" ]; then echo cherry-pick; '
        'elif [ -f "$gd/REVERT_HEAD" ]; then echo revert; '
        "fi"
    )
    result = _run_shell(tr, script, max_output=1024)
    kind = result.out.strip()
    return kind if kind in {"rebase", "merge", "cherry-pick", "revert"} else "none"


def _get_status(tr: Any, repo_path: str) -> dict[str, Any]:
    result = _run_git(tr, repo_path, ["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all"])
    return _parse_status(result.out)


def _operation_payload(tr: Any, repo_path: str, status: dict[str, Any] | None = None) -> dict[str, Any]:
    status = status or _get_status(tr, repo_path)
    kind = _operation_kind(tr, repo_path)
    conflicts = [item for item in status["files"] if item["conflicted"]]
    return {
        "kind": kind,
        "inProgress": kind != "none",
        "conflicts": conflicts,
        "conflictCount": len(conflicts),
        "canContinue": kind != "none" and len(conflicts) == 0,
        "status": status,
    }


def _commit_edit_operation_payload(tr: Any, op: dict[str, Any]) -> dict[str, Any]:
    status = _get_status(tr, op["worktree_dir"])
    conflicts = [item for item in status["files"] if item["conflicted"]]
    return {
        "kind": "commit-edit",
        "inProgress": True,
        "conflicts": conflicts,
        "conflictCount": len(conflicts),
        "canContinue": len(conflicts) == 0,
        "status": status,
        "commitEdit": {
            "branchName": op.get("branch_name", ""),
            "selectedCommitSha": op.get("selected_commit_sha", ""),
            "selectedCommitLabel": op.get("selected_commit_label", ""),
            "mode": op.get("mode", ""),
            "newBranchName": op.get("new_branch_name", ""),
        },
    }


def _load_resolved_files(op: dict[str, Any]) -> list[str]:
    try:
        values = json.loads(op.get("resolved_files_json") or "[]")
    except Exception:
        return []
    if not isinstance(values, list):
        return []
    return [str(item) for item in values if isinstance(item, str) and item]


def _load_json_dict(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    try:
        values = json.loads(raw or "{}")
    except Exception:
        return {}
    return values if isinstance(values, dict) else {}


def _load_resolved_history(op: dict[str, Any]) -> dict[str, list[str]]:
    raw = _load_json_dict(op.get("resolved_history_json"))
    result: dict[str, list[str]] = {}
    for key, value in raw.items():
        if isinstance(value, list):
            result[str(key)] = [str(item) for item in value if isinstance(item, str) and item]
    return result


def _cherry_pick_descendant_shas(tr: Any, op: dict[str, Any], work_path: str) -> list[str]:
    if not bool(op.get("keep_descendants")) or int(op.get("descendant_count") or 0) <= 0:
        return []
    anchor_sha = str(op.get("anchor_sha") or "")
    tip_sha = str(op.get("expected_tip_sha") or "")
    if not anchor_sha or not tip_sha:
        return []
    desc_result = _run_git(tr, work_path, ["rev-list", "--reverse", f"{anchor_sha}..{tip_sha}"], allow_fail=True)
    if desc_result.code != 0:
        return []
    return [line.strip() for line in desc_result.out.splitlines() if line.strip()]


def _cherry_pick_rebase_index(tr: Any, work_path: str, count: int) -> int:
    if count <= 0:
        return -1
    script = (
        f"gd=$(git -C {_q(work_path)} rev-parse --absolute-git-dir 2>/dev/null) || exit 0; "
        '[ -f "$gd/rebase-merge/msgnum" ] && cat "$gd/rebase-merge/msgnum" || true'
    )
    counter = _run_shell(tr, script, max_output=64)
    try:
        number = int(counter.out.strip().splitlines()[-1])
        return max(0, min(number - 1, count - 1))
    except Exception:
        return 0


def _cherry_pick_current_step_key(tr: Any, op: dict[str, Any], work_path: str) -> tuple[str, str]:
    phase = str(op.get("phase") or "pick")
    if phase == "pick":
        try:
            pending = json.loads(op.get("pending_json") or "[]")
        except Exception:
            pending = []
        index = max(0, min(int(op.get("current_index") or 0), max(0, len(pending) - 1)))
        if index < len(pending):
            sha = str(pending[index])
            return f"pick:{sha}", sha
        return "", ""
    if phase == "replay":
        descendants = _cherry_pick_descendant_shas(tr, op, work_path)
        if descendants:
            index = _cherry_pick_rebase_index(tr, work_path, len(descendants))
            sha = descendants[index]
            return f"replay:{sha}", sha
    return "", ""


def _conflict_raw_block_ranges(raw_lines: list[str]) -> list[tuple[int, int]]:
    blocks: list[tuple[int, int]] = []
    index = 0
    while index < len(raw_lines):
        if not raw_lines[index].startswith("<<<<<<<"):
            index += 1
            continue
        sep = -1
        scan = index + 1
        while scan < len(raw_lines):
            if raw_lines[scan].startswith("======="):
                sep = scan
                break
            scan += 1
        if sep == -1:
            index += 1
            continue
        end = -1
        scan = sep + 1
        while scan < len(raw_lines):
            if raw_lines[scan].startswith(">>>>>>>"):
                end = scan
                break
            scan += 1
        if end == -1:
            index += 1
            continue
        blocks.append((index, end + 1))
        index = end + 1
    return blocks


def _compute_resolved_line_ranges(raw_content: str, resolved_content: str) -> list[list[int]]:
    raw_lines = raw_content.split("\n")
    resolved_lines = resolved_content.split("\n")
    blocks = _conflict_raw_block_ranges(raw_lines)
    if not blocks:
        return []
    matcher = difflib.SequenceMatcher(None, raw_lines, resolved_lines, autojunk=False)
    ranges: list[list[int]] = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if j2 <= j1:
            continue
        if tag == "insert":
            touches = any(start <= i1 <= end for start, end in blocks)
        else:
            touches = any(i1 < end and i2 > start for start, end in blocks)
        if not touches:
            continue
        start_line = j1 + 1
        end_line = j2
        if ranges and start_line <= ranges[-1][1] + 1:
            ranges[-1][1] = max(ranges[-1][1], end_line)
        else:
            ranges.append([start_line, end_line])
    return ranges


def _cherry_pick_operation_payload(tr: Any, op: dict[str, Any]) -> dict[str, Any]:
    work_path = op["worktree_dir"]
    status = _get_status(tr, work_path)
    conflicts = [item for item in status["files"] if item["conflicted"]]
    resolved_files = _load_resolved_files(op)
    resolved_history = _load_resolved_history(op)
    resolved_meta = _load_json_dict(op.get("resolved_file_meta_json"))
    resolved_history_meta = _load_json_dict(op.get("resolved_history_meta_json"))
    current_ranges: dict[str, Any] = {}
    for path, entry in resolved_meta.items():
        if isinstance(entry, dict):
            current_ranges[str(path)] = entry.get("ranges") or []
    history_ranges: dict[str, dict[str, Any]] = {}
    for key, step_entries in resolved_history_meta.items():
        if not isinstance(step_entries, dict):
            continue
        step_ranges: dict[str, Any] = {}
        for path, entry in step_entries.items():
            if isinstance(entry, dict):
                step_ranges[str(path)] = entry.get("ranges") or []
        history_ranges[str(key)] = step_ranges
    try:
        commits = json.loads(op.get("commits_json") or "[]")
    except Exception:
        commits = []
    try:
        pending = json.loads(op.get("pending_json") or "[]")
    except Exception:
        pending = []
    offset = max(0, len(commits) - len(pending))
    index = max(0, min(int(op.get("current_index") or 0), len(pending)))
    phase = str(op.get("phase") or "pick")
    current_sha = pending[index] if phase == "pick" and index < len(pending) else ""
    handled = offset + index

    step_entries: list[tuple[str, str, str]] = []
    if offset == 1 and commits:
        step_entries.append((commits[0], "pick", "done"))
    for pending_idx, sha in enumerate(pending):
        if phase == "pick":
            if pending_idx < index:
                step_status = "done"
            elif pending_idx == index:
                step_status = "conflict" if conflicts else ("resolved" if resolved_files else "pending")
            else:
                step_status = "pending"
        else:
            step_status = "done"
        step_entries.append((sha, "pick", step_status))

    descendant_shas = _cherry_pick_descendant_shas(tr, op, work_path)
    replay_index = -1
    if phase == "replay" and descendant_shas:
        replay_index = _cherry_pick_rebase_index(tr, work_path, len(descendant_shas))
    for desc_idx, sha in enumerate(descendant_shas):
        if phase == "replay":
            if desc_idx < replay_index:
                step_status = "done"
            elif desc_idx == replay_index:
                step_status = "conflict" if conflicts else ("resolved" if resolved_files else "pending")
            else:
                step_status = "pending"
        else:
            step_status = "pending"
        step_entries.append((sha, "replay", step_status))

    metadata: dict[str, dict[str, str]] = {}
    step_shas = [sha for sha, _, _ in step_entries]
    if step_shas:
        meta_result = _run_git(
            tr,
            work_path,
            ["show", "-s", "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e", *step_shas],
            allow_fail=True,
        )
        if meta_result.code == 0:
            for record in meta_result.out.split("\x1e"):
                record = record.strip("\n")
                if not record:
                    continue
                parts = record.split("\x1f")
                if len(parts) >= 5:
                    metadata[parts[0]] = {
                        "shortSha": parts[1],
                        "author": parts[2],
                        "date": parts[3],
                        "subject": parts[4],
                    }
    steps = []
    for sha, step_phase, step_status in step_entries:
        info = metadata.get(sha, {})
        step_key = f"{step_phase}:{sha}"
        step_resolved = list(resolved_history.get(step_key, []))
        if step_status in {"resolved", "conflict"}:
            for path in resolved_files:
                if path not in step_resolved:
                    step_resolved.append(path)
        steps.append(
            {
                "sha": sha,
                "shortSha": info.get("shortSha", sha[:10]),
                "subject": info.get("subject", ""),
                "author": info.get("author", ""),
                "date": info.get("date", ""),
                "phase": step_phase,
                "status": step_status,
                "resolvedConflictFiles": step_resolved,
                "resolvedFileRanges": history_ranges.get(step_key, {}),
            }
        )

    return {
        "kind": "cherry-pick",
        "inProgress": True,
        "conflicts": conflicts,
        "conflictCount": len(conflicts),
        "canContinue": len(conflicts) == 0,
        "status": status,
        "cherryPick": {
            "targetBranchName": op.get("target_branch_name", ""),
            "anchorSha": op.get("anchor_sha", ""),
            "mode": op.get("mode", ""),
            "newBranchName": op.get("new_branch_name", ""),
            "phase": phase,
            "squash": bool(op.get("squash")),
            "squashMode": {0: "none", 1: "include", 2: "exclude"}.get(int(op.get("squash") or 0), "none"),
            "keepDescendants": bool(op.get("keep_descendants")),
            "selectedCount": len(commits),
            "pendingCount": len(pending),
            "handledCount": handled,
            "currentStep": (handled + 1) if current_sha else handled,
            "currentCommitSha": current_sha,
            "descendantCount": int(op.get("descendant_count") or 0),
            "resolvedConflictFiles": resolved_files,
            "resolvedFileRanges": current_ranges,
            "steps": steps,
        },
    }


def _strip_operation(operation: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in operation.items() if key != "status"}


def get_overview(user: User, repo_id: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    active_op = _active_commit_edit_op(user.id, repo_id)
    active_cp = None if active_op else _active_cherry_pick_op(user.id, repo_id)
    with _transport(user, repo["server_id"]) as tr:
        status = _get_status(tr, repo["repo_path"])
        if active_op:
            operation = _commit_edit_operation_payload(tr, active_op)
        elif active_cp:
            operation = _cherry_pick_operation_payload(tr, active_cp)
        else:
            operation = _operation_payload(tr, repo["repo_path"], status)
        head_result = _run_git(
            tr,
            repo["repo_path"],
            ["log", "-1", "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s"],
            allow_fail=True,
        )
        head = None
        if head_result.code == 0 and head_result.out.strip():
            parts = head_result.out.strip().split("\x1f")
            if len(parts) >= 5:
                head = {
                    "sha": parts[0],
                    "shortSha": parts[1],
                    "author": parts[2],
                    "date": parts[3],
                    "subject": parts[4],
                }
        remotes = _list_remotes(tr, repo["repo_path"])
    return {
        "repository": get_repository(user, repo_id),
        "status": status,
        "operation": _strip_operation(operation),
        "head": head,
        "remotes": remotes,
        "rebasePlan": get_rebase_plan_state(user, repo_id),
    }


def get_status(user: User, repo_id: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    with _transport(user, repo["server_id"]) as tr:
        return _get_status(tr, repo["repo_path"])


# ============================================================
# Diff / files / staging
# ============================================================


def get_diff(
    user: User,
    repo_id: str,
    *,
    scope: str = "working",
    path: str = "",
    ref: str = "",
) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    rel_path = _safe_rel_path(path, allow_empty=True) if path else ""
    with _transport(user, repo["server_id"]) as tr:
        if scope == "working":
            args = ["diff", "--no-color", "--no-ext-diff"]
            if rel_path:
                args += ["--", rel_path]
        elif scope == "staged":
            args = ["diff", "--cached", "--no-color", "--no-ext-diff"]
            if rel_path:
                args += ["--", rel_path]
        elif scope == "commit":
            if not ref:
                raise ToolboxError("INVALID_REF", "缺少提交引用", status_code=400, tool_id=TOOL_ID)
            checked = _validate_ref(ref, field="ref")
            args = ["show", "--format=", "--no-color", "--no-ext-diff", checked]
            if rel_path:
                args += ["--", rel_path]
        elif scope == "range":
            if ".." not in ref:
                raise ToolboxError("INVALID_REF", "range 需要形如 base..head 的引用", status_code=400, tool_id=TOOL_ID)
            left, right = ref.split("..", 1)
            if left.startswith("."):
                raise ToolboxError("INVALID_REF", "range 引用不合法", status_code=400, tool_id=TOOL_ID)
            left = _validate_ref(left, field="baseRef")
            right = _validate_ref(right.lstrip(".") or "HEAD", field="headRef")
            args = ["diff", "--no-color", "--no-ext-diff", left, right]
            if rel_path:
                args += ["--", rel_path]
        else:
            raise ToolboxError("INVALID_SCOPE", "不支持的 diff 范围", status_code=400, tool_id=TOOL_ID)
        result = _run_git(tr, repo["repo_path"], args, allow_fail=False, max_output=MAX_DIFF_SIZE)
    return {"scope": scope, "path": rel_path, "diff": result.out, "truncated": result.truncated}


def stage_paths(user: User, repo_id: str, paths: list[str]) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    normalized = [_safe_rel_path(path) for path in paths]
    if not normalized:
        raise ToolboxError("INVALID_INPUT", "请选择要暂存的文件", status_code=400, tool_id=TOOL_ID)
    with _repo_lock(user.id, repo_id), _transport(user, repo["server_id"]) as tr:
        _run_git(tr, repo["repo_path"], ["add", "--", *normalized])
        status = _get_status(tr, repo["repo_path"])
    _record_log(user.id, repo_id, "stage", "success", ", ".join(normalized[:20]))
    return status


def unstage_paths(user: User, repo_id: str, paths: list[str]) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    normalized = [_safe_rel_path(path) for path in paths]
    if not normalized:
        raise ToolboxError("INVALID_INPUT", "请选择要取消暂存的文件", status_code=400, tool_id=TOOL_ID)
    with _repo_lock(user.id, repo_id), _transport(user, repo["server_id"]) as tr:
        has_head = _run_git(tr, repo["repo_path"], ["rev-parse", "--verify", "--quiet", "HEAD"], allow_fail=True)
        if has_head.code == 0:
            _run_git(tr, repo["repo_path"], ["reset", "-q", "HEAD", "--", *normalized])
        else:
            _run_git(tr, repo["repo_path"], ["rm", "--cached", "-q", "-r", "--", *normalized])
        status = _get_status(tr, repo["repo_path"])
    _record_log(user.id, repo_id, "unstage", "success", ", ".join(normalized[:20]))
    return status


def discard_paths(user: User, repo_id: str, paths: list[str], confirmed: bool) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    _require_confirmed(confirmed, "丢弃工作区改动")
    normalized = [_safe_rel_path(path) for path in paths]
    if not normalized:
        raise ToolboxError("INVALID_INPUT", "请选择要丢弃的文件", status_code=400, tool_id=TOOL_ID)
    with _repo_lock(user.id, repo_id), _transport(user, repo["server_id"]) as tr:
        status = _get_status(tr, repo["repo_path"])
        by_path = {item["path"]: item for item in status["files"]}
        for path in normalized:
            item = by_path.get(path)
            if item is None:
                continue
            if item["conflicted"]:
                raise ToolboxError("GIT_CONFLICT", "冲突文件请通过冲突解决流程处理", status_code=400, tool_id=TOOL_ID)
            if item["untracked"]:
                _run_git(tr, repo["repo_path"], ["clean", "-f", "-d", "--", path])
            elif item["staged"] and not item["unstaged"]:
                _run_git(tr, repo["repo_path"], ["reset", "-q", "HEAD", "--", path], allow_fail=True)
                _run_git(tr, repo["repo_path"], ["checkout", "--", path])
            else:
                _run_git(tr, repo["repo_path"], ["checkout", "--", path])
        updated = _get_status(tr, repo["repo_path"])
    _record_log(user.id, repo_id, "discard", "success", ", ".join(normalized[:20]))
    return updated


def _read_remote_file(tr: Any, remote_path: str) -> bytes:
    try:
        return tr.read_bytes(remote_path, MAX_FILE_SIZE)
    except ToolboxError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise ToolboxError("FILE_NOT_FOUND", "文件不存在或无法读取", status_code=404, tool_id=TOOL_ID) from exc


def _write_remote_file(tr: Any, remote_path: str, content: str, *, mode: int = 0o644) -> None:
    try:
        tr.write_bytes(remote_path, content.encode("utf-8"), mode)
    except Exception as exc:  # noqa: BLE001
        raise ToolboxError("FILE_WRITE_FAILED", "写入服务器文件失败", status_code=502, tool_id=TOOL_ID) from exc


def list_tree(user: User, repo_id: str, *, ref: str = "", path: str = "") -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    checked_ref = _validate_ref(ref or "HEAD", field="ref")
    rel_path = _safe_rel_path(path, allow_empty=True)
    if checked_ref == "WORKING":
        work_dir = _remote_path(repo["repo_path"], rel_path) if rel_path else repo["repo_path"]
        script = (
            f"cd {_q(work_dir)} 2>/dev/null || exit 0; "
            "find . -mindepth 1 -maxdepth 1 -not -name .git -exec sh -c '"
            'for item do name=${item#./}; '
            'if [ -d "$item" ] && [ ! -L "$item" ]; then '
            "printf \"d\\000%s\\000\\000\" \"$name\"; "
            "else size=$(wc -c < \"$item\" 2>/dev/null | tr -d \"[:space:]\"); "
            "printf \"f\\000%s\\000%s\\000\" \"$name\" \"$size\"; fi; done; "
            "' sh {} +"
        )
        with _transport(user, repo["server_id"]) as tr:
            result = _run_shell(tr, script, max_output=MAX_OUTPUT)
        tokens = result.out.split("\0")
        entries: list[dict[str, Any]] = []
        index = 0
        while index + 2 < len(tokens):
            kind = tokens[index]
            name = tokens[index + 1]
            size_text = tokens[index + 2]
            index += 3
            if not name or name in {".", ".."}:
                continue
            entry_path = f"{rel_path}/{name}" if rel_path else name
            entries.append(
                {
                    "name": name,
                    "path": entry_path,
                    "type": "dir" if kind == "d" else "file",
                    "size": int(size_text) if size_text.isdigit() else None,
                }
            )
        entries.sort(key=lambda item: (0 if item["type"] == "dir" else 1, item["name"].lower()))
        return {"ref": "WORKING", "path": rel_path, "entries": entries}
    treeish = f"{checked_ref}:{rel_path}" if rel_path else checked_ref
    with _transport(user, repo["server_id"]) as tr:
        result = _run_git(tr, repo["repo_path"], ["ls-tree", "-z", "-l", treeish], allow_fail=True)
        if result.code != 0:
            low = (result.err or result.out).lower()
            if any(token in low for token in ("not a valid object", "unknown revision", "bad revision", "ambiguous argument", "does not exist")):
                return {"ref": checked_ref, "path": rel_path, "entries": []}
            raise _git_error(result)
    entries: list[dict[str, Any]] = []
    for item in result.out.split("\0"):
        if not item:
            continue
        meta, _, name = item.partition("\t")
        parts = meta.split()
        if len(parts) < 4:
            continue
        kind = parts[1]
        size_text = parts[3]
        entry_path = f"{rel_path}/{name}" if rel_path else name
        entries.append(
            {
                "name": name,
                "path": entry_path,
                "type": "dir" if kind == "tree" else "file",
                "size": int(size_text) if size_text.isdigit() else None,
            }
        )
    entries.sort(key=lambda item: (0 if item["type"] == "dir" else 1, item["name"].lower()))
    return {"ref": checked_ref, "path": rel_path, "entries": entries}


def get_file(user: User, repo_id: str, *, ref: str = "", path: str = "") -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    rel_path = _safe_rel_path(path)
    checked_ref = (ref or "HEAD").strip()
    with _transport(user, repo["server_id"]) as tr:
        if checked_ref == "WORKING":
            data = _read_remote_file(tr, _remote_path(repo["repo_path"], rel_path))
            is_binary = b"\x00" in data[:8192]
            return {
                "ref": checked_ref,
                "path": rel_path,
                "size": len(data),
                "binary": is_binary,
                "editable": not is_binary,
                "content": "" if is_binary else data.decode("utf-8", errors="replace"),
                "truncated": False,
            }
        if checked_ref == "INDEX":
            spec = f":{rel_path}"
        else:
            checked_ref = _validate_ref(checked_ref, field="ref")
            spec = f"{checked_ref}:{rel_path}"
        size_result = _run_git(tr, repo["repo_path"], ["cat-file", "-s", spec], allow_fail=True)
        if size_result.code != 0:
            raise _git_error(size_result)
        size = int(size_result.out.strip() or "0")
        if size > MAX_FILE_SIZE:
            return {
                "ref": checked_ref,
                "path": rel_path,
                "size": size,
                "binary": False,
                "editable": False,
                "content": "",
                "truncated": True,
            }
        content_result = _run_git(tr, repo["repo_path"], ["cat-file", "blob", spec], max_output=MAX_FILE_SIZE + 16)
    content = content_result.out
    is_binary = "\x00" in content[:4096]
    return {
        "ref": checked_ref,
        "path": rel_path,
        "size": size,
        "binary": is_binary,
        "editable": not is_binary,
        "content": "" if is_binary else content,
        "truncated": content_result.truncated,
    }


def save_file(user: User, repo_id: str, *, path: str, content: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    rel_path = _safe_rel_path(path)
    if "\x00" in content:
        raise ToolboxError("INVALID_FILE_CONTENT", "不支持保存包含二进制内容的文件", status_code=400, tool_id=TOOL_ID)
    if len(content.encode("utf-8")) > MAX_FILE_SIZE:
        raise ToolboxError("FILE_TOO_LARGE", f"文件内容超过 {MAX_FILE_SIZE // 1024} KiB 限制", status_code=400, tool_id=TOOL_ID)
    target = _remote_path(repo["repo_path"], rel_path)
    parent = posixpath.dirname(target)
    with _repo_lock(user.id, repo_id), _transport(user, repo["server_id"]) as tr:
        mkdir = _run_shell(tr, f"mkdir -p -- {_q(parent)}")
        if mkdir.code != 0:
            raise ToolboxError("FILE_WRITE_FAILED", "无法创建目标目录", status_code=502, tool_id=TOOL_ID)
        _write_remote_file(tr, target, content)
        status = _get_status(tr, repo["repo_path"])
    _record_log(user.id, repo_id, "save-file", "success", rel_path)
    return {"path": rel_path, "saved": True, "status": status}


def delete_file(user: User, repo_id: str, *, path: str, confirmed: bool) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    _require_confirmed(confirmed, "删除工作区文件")
    rel_path = _safe_rel_path(path)
    target = _remote_path(repo["repo_path"], rel_path)
    with _repo_lock(user.id, repo_id), _transport(user, repo["server_id"]) as tr:
        check = _run_shell(tr, f"test -f {_q(target)}")
        if check.code != 0:
            raise ToolboxError("FILE_NOT_FOUND", "文件不存在", status_code=404, tool_id=TOOL_ID)
        tr.remove_path(target)
        status = _get_status(tr, repo["repo_path"])
    _record_log(user.id, repo_id, "delete-file", "success", rel_path)
    return {"path": rel_path, "deleted": True, "status": status}


def _gitignore_pattern(rel_path: str) -> str:
    escaped: list[str] = []
    for char in rel_path:
        if char in {"\\", "*", "?", "[", "]", " ", "#", "!"}:
            escaped.append("\\" + char)
        else:
            escaped.append(char)
    return "/" + "".join(escaped)


def add_to_gitignore(
    user: User,
    repo_id: str,
    *,
    path: str = "",
    content: str = "",
) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    rel_path = ""
    requested_patterns: list[str] = []
    if (content or "").strip():
        if len(content) > 10000:
            raise ToolboxError("INVALID_INPUT", "忽略规则内容过长", status_code=400, tool_id=TOOL_ID)
        normalized_content = content.replace("\r\n", "\n").replace("\r", "\n")
        if "\x00" in normalized_content:
            raise ToolboxError("INVALID_INPUT", "忽略规则不能包含空字符", status_code=400, tool_id=TOOL_ID)
        seen_input: set[str] = set()
        for raw_line in normalized_content.split("\n"):
            line = raw_line.strip()
            if not line:
                continue
            if len(line) > 500:
                raise ToolboxError("INVALID_INPUT", "单条忽略规则过长", status_code=400, tool_id=TOOL_ID)
            if line not in seen_input:
                seen_input.add(line)
                requested_patterns.append(line)
        if not requested_patterns:
            raise ToolboxError("INVALID_INPUT", "请输入要添加的忽略规则", status_code=400, tool_id=TOOL_ID)
        if len(requested_patterns) > 100:
            raise ToolboxError("INVALID_INPUT", "一次最多添加 100 条忽略规则", status_code=400, tool_id=TOOL_ID)
    else:
        if not (path or "").strip():
            raise ToolboxError("INVALID_INPUT", "请输入要添加的忽略规则", status_code=400, tool_id=TOOL_ID)
        rel_path = _safe_rel_path(path)
        if rel_path == ".gitignore":
            raise ToolboxError("INVALID_PATH", "不能将 .gitignore 自身加入忽略列表", status_code=400, tool_id=TOOL_ID)
        requested_patterns = [_gitignore_pattern(rel_path)]
    single_pattern = requested_patterns[0] if rel_path else ""
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "gitignore") as audit:
        with _transport(user, repo["server_id"]) as tr:
            gitignore_path = _remote_path(repo["repo_path"], ".gitignore")
            try:
                data = _read_remote_file(tr, gitignore_path)
                existing = data.decode("utf-8", errors="replace")
            except ToolboxError as exc:
                if exc.code != "FILE_NOT_FOUND":
                    raise
                existing = ""
            existing_lines = {line.strip() for line in existing.splitlines() if line.strip()}
            added_patterns = [pattern for pattern in requested_patterns if pattern not in existing_lines]
            if added_patterns:
                if existing and not existing.endswith("\n"):
                    existing += "\n"
                existing += "\n".join(added_patterns) + "\n"
                _write_remote_file(tr, gitignore_path, existing)
            status = _get_status(tr, repo["repo_path"])
            audit["summary"] = (
                f"{rel_path} -> {single_pattern} already ignored"
                if rel_path and not added_patterns
                else f"{rel_path + ' -> ' if rel_path else ''}{', '.join(added_patterns[:10]) or requested_patterns[:10]}"
            )
    return {
        "path": rel_path,
        "pattern": single_pattern,
        "patterns": requested_patterns,
        "addedPatterns": added_patterns,
        "added": bool(added_patterns),
        "status": status,
    }


# ============================================================
# Commits / history / stash / reset / revert
# ============================================================


def create_commit(user: User, repo_id: str, *, message: str, amend: bool = False) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    text = (message or "").strip()
    if not text:
        raise ToolboxError("INVALID_INPUT", "提交信息不能为空", status_code=400, tool_id=TOOL_ID)
    if len(text) > 5000:
        raise ToolboxError("INVALID_INPUT", "提交信息过长", status_code=400, tool_id=TOOL_ID)
    args = ["commit", "-m", text]
    if amend:
        args.append("--amend")
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "amend" if amend else "commit") as audit:
        with _transport(user, repo["server_id"]) as tr:
            result = _run_git(tr, repo["repo_path"], args)
            head = _run_git(tr, repo["repo_path"], ["rev-parse", "HEAD"])
            status = _get_status(tr, repo["repo_path"])
        audit["summary"] = text.splitlines()[0]
    return {"sha": head.out.strip(), "status": status, "output": result.out.strip()[:1000]}


def list_commits(
    user: User,
    repo_id: str,
    *,
    ref: str = "",
    refs: list[str] | None = None,
    page: int = 1,
    page_size: int = 30,
    author: str = "",
    since: str = "",
    until: str = "",
    path: str = "",
    query: str = "",
) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    page = max(1, int(page))
    page_size = max(1, min(100, int(page_size)))
    selected_refs: list[str] = []
    for item in refs or []:
        value = (item or "").strip()
        if not value:
            continue
        checked = _validate_ref(value, field="refs")
        if checked not in selected_refs:
            selected_refs.append(checked)
    if not selected_refs:
        selected_refs = [_validate_ref(ref or "HEAD", field="ref")]
    rel_path = _safe_rel_path(path, allow_empty=True) if path else ""
    args = [
        "log",
        "--topo-order",
        f"--skip={(page - 1) * page_size}",
        f"--max-count={page_size + 1}",
        "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D%x1f%s%x1e",
    ]
    if author:
        args += ["--author", author[:200]]
    if since:
        args += ["--since", since[:64]]
    if until:
        args += ["--until", until[:64]]
    if query:
        args += ["--grep", query[:200]]
    args.extend(selected_refs)
    if rel_path:
        args += ["--", rel_path]
    with _transport(user, repo["server_id"]) as tr:
        result = _run_git(tr, repo["repo_path"], args, allow_fail=True)
    if result.code != 0:
        low = (result.err or result.out).lower()
        if any(token in low for token in ("does not have any commits", "unknown revision", "bad revision", "ambiguous argument")):
            return {"items": [], "page": page, "pageSize": page_size, "hasMore": False}
        raise _git_error(result)
    items = _parse_commits(result.out)
    has_more = len(items) > page_size
    items = items[:page_size]
    return {"items": items, "page": page, "pageSize": page_size, "hasMore": has_more}


def _parse_commits(output: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for record in output.split("\x1e"):
        record = record.strip("\n")
        if not record:
            continue
        parts = record.split("\x1f")
        if len(parts) < 8:
            continue
        decorations = [item.strip() for item in parts[6].split(",") if item.strip()]
        items.append(
            {
                "sha": parts[0],
                "shortSha": parts[1],
                "author": parts[2],
                "authorEmail": parts[3],
                "date": parts[4],
                "parents": [parent for parent in parts[5].split() if parent],
                "refs": decorations,
                "subject": parts[7],
                "message": parts[7],
            }
        )
    return items


def get_commit(user: User, repo_id: str, sha: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    if not _SHA_RE.fullmatch((sha or "").strip()):
        raise ToolboxError("INVALID_REF", "提交哈希不合法", status_code=400, tool_id=TOOL_ID)
    sha = sha.strip()
    with _transport(user, repo["server_id"]) as tr:
        detail = _run_git(tr, repo["repo_path"], ["show", "-s", "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D%x1f%B", sha])
        files_result = _run_git(
            tr,
            repo["repo_path"],
            ["show", "--name-status", "--format=", "-M", sha],
            max_output=MAX_OUTPUT,
        )
        numstat_result = _run_git(
            tr,
            repo["repo_path"],
            ["show", "--numstat", "--format=", "-M", "-z", sha],
            max_output=MAX_OUTPUT,
        )
        diff_result = _run_git(tr, repo["repo_path"], ["show", "--format=", "--no-color", "--no-ext-diff", "-M", sha], max_output=MAX_DIFF_SIZE)
    parts = detail.out.split("\x1f")
    if len(parts) < 8:
        raise ToolboxError("COMMIT_NOT_FOUND", "提交不存在", status_code=404, tool_id=TOOL_ID)
    file_stats = _parse_numstat_z(numstat_result.out)
    files: list[dict[str, Any]] = []
    for line in files_result.out.splitlines():
        if not line.strip():
            continue
        pieces = line.split("\t")
        if len(pieces) >= 2:
            status = pieces[0]
            if status.startswith(("R", "C")) and len(pieces) >= 3:
                entry: dict[str, Any] = {"status": status, "path": pieces[2], "oldPath": pieces[1]}
            else:
                entry = {"status": status, "path": pieces[1]}
            stats = file_stats.get(entry["path"]) or file_stats.get(entry.get("oldPath", ""), (None, None))
            entry["additions"], entry["deletions"] = stats
            files.append(entry)
    additions = sum(item["additions"] for item in files if item["additions"] is not None)
    deletions = sum(item["deletions"] for item in files if item["deletions"] is not None)
    return {
        "sha": parts[0],
        "shortSha": parts[1],
        "author": parts[2],
        "authorEmail": parts[3],
        "date": parts[4],
        "parents": [item for item in parts[5].split() if item],
        "refs": [item.strip() for item in parts[6].split(",") if item.strip()],
        "message": parts[7].strip(),
        "files": files,
        "additions": additions,
        "deletions": deletions,
        "diff": diff_result.out,
        "diffTruncated": diff_result.truncated,
    }


def _parse_numstat_z(output: str) -> dict[str, tuple[int | None, int | None]]:
    stats: dict[str, tuple[int | None, int | None]] = {}
    tokens = output.split("\0")
    index = 0
    while index < len(tokens):
        token = tokens[index]
        index += 1
        if not token:
            continue
        parts = token.split("\t")
        if len(parts) < 3:
            continue
        add_text, del_text, path = parts[0], parts[1], parts[2]
        additions = int(add_text) if add_text.isdigit() else None
        deletions = int(del_text) if del_text.isdigit() else None
        if path:
            stats[path] = (additions, deletions)
        else:
            # Rename/copy: followed by NUL-separated old path and new path.
            old_path = tokens[index] if index < len(tokens) else ""
            new_path = tokens[index + 1] if index + 1 < len(tokens) else ""
            index += 2
            if new_path:
                stats[new_path] = (additions, deletions)
            if old_path and old_path not in stats:
                stats[old_path] = (additions, deletions)
    return stats


def commit_files_to_branch(
    user: User,
    repo_id: str,
    *,
    branch_ref: str,
    base_sha: str,
    message: str,
    files: list[dict[str, str]],
    push: bool = False,
) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    branch_ref = (branch_ref or "").strip()
    if not branch_ref.startswith("refs/heads/"):
        raise ToolboxError("INVALID_BRANCH", "只能提交到本地分支的最新提交", status_code=400, tool_id=TOOL_ID)
    branch = _validate_branch_name(branch_ref[len("refs/heads/"):])
    text = (message or "").strip()
    if not text:
        raise ToolboxError("INVALID_INPUT", "提交信息不能为空", status_code=400, tool_id=TOOL_ID)
    if len(text) > 5000:
        raise ToolboxError("INVALID_INPUT", "提交信息过长", status_code=400, tool_id=TOOL_ID)
    base_sha = (base_sha or "").strip()
    if not _SHA_RE.fullmatch(base_sha):
        raise ToolboxError("INVALID_REF", "基准提交哈希不合法", status_code=400, tool_id=TOOL_ID)
    normalized_files: list[tuple[str, str]] = []
    seen_paths: set[str] = set()
    if not files:
        raise ToolboxError("INVALID_INPUT", "没有可提交的文件修改", status_code=400, tool_id=TOOL_ID)
    if len(files) > 200:
        raise ToolboxError("INVALID_INPUT", "一次最多提交 200 个文件", status_code=400, tool_id=TOOL_ID)
    for item in files:
        rel_path = _safe_rel_path(str(item.get("path") or ""))
        content = item.get("content")
        if not isinstance(content, str) or "\x00" in content:
            raise ToolboxError("INVALID_FILE_CONTENT", "只支持修改文本文件", status_code=400, tool_id=TOOL_ID)
        if len(content.encode("utf-8")) > MAX_FILE_SIZE:
            raise ToolboxError("FILE_TOO_LARGE", f"文件内容超过 {MAX_FILE_SIZE // 1024} KiB 限制", status_code=400, tool_id=TOOL_ID)
        if rel_path in seen_paths:
            raise ToolboxError("INVALID_INPUT", f"文件重复：{rel_path}", status_code=400, tool_id=TOOL_ID)
        seen_paths.add(rel_path)
        normalized_files.append((rel_path, content))

    pushed = False
    push_error: str | None = None
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "commit-branch") as audit:
        with _transport(user, repo["server_id"]) as tr:
            status = _get_status(tr, repo["repo_path"])
            is_current_branch = not status["detached"] and status["branch"] == branch
            if is_current_branch and not status["clean"]:
                raise ToolboxError(
                    "DIRTY_WORKTREE",
                    "当前分支工作区存在未提交修改，请先清理后再提交到该分支",
                    status_code=400,
                    tool_id=TOOL_ID,
                )
            head_full = _run_git(tr, repo["repo_path"], ["rev-parse", f"refs/heads/{branch}"]).out.strip()
            if not (head_full.startswith(base_sha) or base_sha.startswith(head_full)):
                raise ToolboxError(
                    "BRANCH_CHANGED",
                    "目标分支的最新提交已发生变化，请刷新后重新编辑",
                    status_code=409,
                    tool_id=TOOL_ID,
                )
            old_tree = _run_git(tr, repo["repo_path"], ["rev-parse", f"{head_full}^{{tree}}"]).out.strip()
            temp_dir = f"/tmp/{TEMP_PREFIX}{uuid.uuid4().hex}"
            mkdir = _run_shell(tr, f"mkdir -p -- {_q(temp_dir)} && chmod 700 {_q(temp_dir)}")
            if mkdir.code != 0:
                raise ToolboxError("COMMIT_FAILED", "无法创建临时目录", status_code=502, tool_id=TOOL_ID)
            index_path = posixpath.join(temp_dir, "index")
            env = {"GIT_INDEX_FILE": index_path}
            new_commit = ""
            try:
                _run_git(tr, repo["repo_path"], ["read-tree", branch_ref], env=env)
                for idx, (rel_path, content) in enumerate(normalized_files):
                    ls_result = _run_git(tr, repo["repo_path"], ["ls-tree", "-z", branch_ref, "--", rel_path], allow_fail=True)
                    if ls_result.code != 0:
                        raise _git_error(ls_result)
                    entry = ls_result.out.split("\0")[0] if ls_result.out else ""
                    if not entry:
                        raise ToolboxError("FILE_NOT_FOUND", f"目标分支中不存在文件：{rel_path}", status_code=404, tool_id=TOOL_ID)
                    meta = entry.split("\t", 1)[0]
                    parts = meta.split()
                    mode = parts[0] if parts else ""
                    if mode not in {"100644", "100755"}:
                        raise ToolboxError("UNSUPPORTED_FILE_TYPE", "只支持修改普通文本文件", status_code=400, tool_id=TOOL_ID)
                    upload_path = posixpath.join(temp_dir, f"blob-{idx}")
                    tr.write_bytes(upload_path, content.encode("utf-8"), 0o600)
                    blob_result = _run_git(
                        tr,
                        repo["repo_path"],
                        ["hash-object", "-w", "--no-filters", "--", upload_path],
                    )
                    blob_sha = blob_result.out.strip().splitlines()[-1]
                    _run_git(
                        tr,
                        repo["repo_path"],
                        ["update-index", "--add", "--cacheinfo", mode, blob_sha, rel_path],
                        env=env,
                    )
                new_tree = _run_git(tr, repo["repo_path"], ["write-tree"], env=env).out.strip()
                if new_tree == old_tree:
                    raise ToolboxError("NO_CHANGES", "没有检测到文件改动", status_code=400, tool_id=TOOL_ID)
                commit_result = _run_git(
                    tr,
                    repo["repo_path"],
                    ["commit-tree", new_tree, "-p", head_full, "-m", text],
                )
                new_commit = commit_result.out.strip().splitlines()[-1]
                update_result = _run_git(
                    tr,
                    repo["repo_path"],
                    ["update-ref", branch_ref, new_commit, head_full],
                    allow_fail=True,
                )
                if update_result.code != 0:
                    raise ToolboxError("BRANCH_CHANGED", "提交时目标分支已被更新，请刷新后重试", status_code=409, tool_id=TOOL_ID)
            finally:
                _run_shell(tr, f"rm -rf -- {_q(temp_dir)}")
            if is_current_branch:
                _run_git(tr, repo["repo_path"], ["reset", "--hard", new_commit])
            if push:
                upstream = _run_git(
                    tr,
                    repo["repo_path"],
                    ["for-each-ref", "--format=%(upstream:remotename)%1f%(upstream:remoteref)", branch_ref],
                    allow_fail=True,
                )
                fields = upstream.out.strip().split("\x1f") if upstream.code == 0 else []
                if len(fields) >= 2 and fields[0] and fields[1]:
                    remote_name, remote_ref = fields[0], fields[1]
                    with _deploy_key_file(tr, user, repo["deploy_key_id"]) as key_path:
                        push_result = _run_git(
                            tr,
                            repo["repo_path"],
                            ["push", remote_name, f"{branch_ref}:{remote_ref}"],
                            timeout=NETWORK_TIMEOUT,
                            key_path=key_path,
                            allow_fail=True,
                        )
                    if push_result.code == 0:
                        pushed = True
                    else:
                        push_error = _sanitize((push_result.err or push_result.out).strip() or "推送到远端失败")
                else:
                    push_error = "目标分支未设置跟踪分支"
            audit["summary"] = f"{branch} ({len(normalized_files)} files) {new_commit[:10]}" + (" +push" if push else "")
    return {"sha": new_commit, "branch": branch, "pushed": pushed, "pushError": push_error}


def _cleanup_worktree(tr: Any, repo_path: str, work_path: str) -> None:
    _run_git(tr, repo_path, ["worktree", "remove", "--force", "--", work_path], allow_fail=True)
    _run_shell(tr, f"rm -rf -- {_q(work_path)}")
    _run_git(tr, repo_path, ["worktree", "prune"], allow_fail=True)


def _build_edit_commit(
    tr: Any,
    repo_path: str,
    base_commit: str,
    message: str,
    files: list[dict[str, Any]],
) -> str:
    old_tree = _run_git(tr, repo_path, ["rev-parse", f"{base_commit}^{{tree}}"]).out.strip()
    temp_dir = f"/tmp/{TEMP_PREFIX}{uuid.uuid4().hex}"
    mkdir = _run_shell(tr, f"mkdir -p -- {_q(temp_dir)} && chmod 700 {_q(temp_dir)}")
    if mkdir.code != 0:
        raise ToolboxError("COMMIT_FAILED", "无法创建临时目录", status_code=502, tool_id=TOOL_ID)
    index_path = posixpath.join(temp_dir, "index")
    env = {"GIT_INDEX_FILE": index_path}
    try:
        _run_git(tr, repo_path, ["read-tree", base_commit], env=env)
        for idx, item in enumerate(files):
            rel_path = _safe_rel_path(str(item.get("path") or ""))
            if rel_path.startswith("-"):
                raise ToolboxError("INVALID_PATH", "文件路径不合法", status_code=400, tool_id=TOOL_ID)
            deleted = bool(item.get("deleted", False))
            ls_result = _run_git(tr, repo_path, ["ls-tree", "-z", base_commit, "--", rel_path], allow_fail=True)
            entry = ls_result.out.split("\0")[0] if ls_result.code == 0 and ls_result.out else ""
            mode = ""
            entry_type = ""
            if entry:
                meta = entry.split("\t", 1)[0]
                meta_parts = meta.split()
                mode = meta_parts[0] if meta_parts else ""
                entry_type = meta_parts[1] if len(meta_parts) > 1 else ""
            if deleted:
                if not entry:
                    raise ToolboxError("FILE_NOT_FOUND", f"要删除的文件不存在：{rel_path}", status_code=404, tool_id=TOOL_ID)
                if entry_type != "blob" or mode not in {"100644", "100755"}:
                    raise ToolboxError("UNSUPPORTED_FILE_TYPE", "只支持修改或删除普通文本文件", status_code=400, tool_id=TOOL_ID)
                _run_git(tr, repo_path, ["update-index", "--force-remove", "--", rel_path], env=env)
                continue
            content = item.get("content")
            if not isinstance(content, str) or "\x00" in content:
                raise ToolboxError("INVALID_FILE_CONTENT", "只支持修改文本文件", status_code=400, tool_id=TOOL_ID)
            if len(content.encode("utf-8")) > MAX_FILE_SIZE:
                raise ToolboxError("FILE_TOO_LARGE", f"文件内容超过 {MAX_FILE_SIZE // 1024} KiB 限制", status_code=400, tool_id=TOOL_ID)
            if entry:
                if entry_type != "blob" or mode not in {"100644", "100755"}:
                    raise ToolboxError("UNSUPPORTED_FILE_TYPE", "只支持修改普通文本文件", status_code=400, tool_id=TOOL_ID)
            else:
                mode = "100644"
            upload_path = posixpath.join(temp_dir, f"blob-{idx}")
            tr.write_bytes(upload_path, content.encode("utf-8"), 0o600)
            blob_result = _run_git(tr, repo_path, ["hash-object", "-w", "--no-filters", "--", upload_path])
            blob_sha = blob_result.out.strip().splitlines()[-1]
            _run_git(
                tr,
                repo_path,
                ["update-index", "--add", "--cacheinfo", mode, blob_sha, rel_path],
                env=env,
            )
        new_tree = _run_git(tr, repo_path, ["write-tree"], env=env).out.strip()
        if new_tree == old_tree:
            raise ToolboxError("NO_CHANGES", "没有检测到文件改动", status_code=400, tool_id=TOOL_ID)
        commit_result = _run_git(tr, repo_path, ["commit-tree", new_tree, "-p", base_commit, "-m", message])
        return commit_result.out.strip().splitlines()[-1]
    finally:
        _run_shell(tr, f"rm -rf -- {_q(temp_dir)}")


def _apply_commit_edit_result(
    tr: Any,
    user: User,
    repo: dict[str, Any],
    *,
    mode: str,
    branch_ref: str,
    branch_name: str,
    new_branch_name: str,
    source_tip_sha: str,
    new_tip: str,
    push: bool,
    rewritten: bool,
    confirmed_force_push: bool,
    sync_current_branch: bool = False,
) -> dict[str, Any]:
    repo_path = repo["repo_path"]
    result_branch_ref = branch_ref
    result_branch_name = branch_name
    created_new_branch = False
    if mode == "new_branch":
        new_branch = _validate_branch_name(new_branch_name)
        new_ref = f"refs/heads/{new_branch}"
        exists = _run_git(tr, repo_path, ["show-ref", "--verify", "--quiet", new_ref], allow_fail=True)
        if exists.code == 0:
            raise ToolboxError("BRANCH_ALREADY_EXISTS", f"分支「{new_branch}」已存在", status_code=409, tool_id=TOOL_ID)
        zero_sha = "0" * 40
        updated = _run_git(tr, repo_path, ["update-ref", new_ref, new_tip, zero_sha], allow_fail=True)
        if updated.code != 0:
            raise ToolboxError("BRANCH_CHANGED", "创建分支失败：分支名冲突或仓库已变化", status_code=409, tool_id=TOOL_ID)
        result_branch_ref = new_ref
        result_branch_name = new_branch
        created_new_branch = True
    else:
        if not branch_ref:
            raise ToolboxError("INVALID_BRANCH", "覆盖模式需要指定目标分支", status_code=400, tool_id=TOOL_ID)
        if sync_current_branch:
            main_status = _get_status(tr, repo_path)
            if not main_status["clean"]:
                raise ToolboxError(
                    "DIRTY_WORKTREE",
                    "当前工作区有未提交修改，请先清理后再覆盖当前分支",
                    status_code=400,
                    tool_id=TOOL_ID,
                )
        updated = _run_git(tr, repo_path, ["update-ref", branch_ref, new_tip, source_tip_sha], allow_fail=True)
        if updated.code != 0:
            raise ToolboxError("BRANCH_CHANGED", "提交时目标分支已被更新，请刷新后重试", status_code=409, tool_id=TOOL_ID)
        if sync_current_branch:
            _run_git(tr, repo_path, ["reset", "--hard", new_tip])
    pushed = False
    push_error: str | None = None
    if push and mode == "overwrite":
        upstream = _run_git(
            tr,
            repo_path,
            ["for-each-ref", "--format=%(upstream:remotename)%1f%(upstream:remoteref)", branch_ref],
            allow_fail=True,
        )
        fields = upstream.out.strip().split("\x1f") if upstream.code == 0 else []
        if len(fields) >= 2 and fields[0] and fields[1]:
            remote_name, remote_ref = fields[0], fields[1]
            if rewritten and not confirmed_force_push:
                raise ToolboxError(
                    "FORCE_PUSH_CONFIRMATION_REQUIRED",
                    "覆盖历史后推送需要使用 --force-with-lease 并二次确认",
                    status_code=400,
                    tool_id=TOOL_ID,
                )
            push_args = ["push"]
            if rewritten:
                push_args.append("--force-with-lease")
            push_args += [remote_name, f"{branch_ref}:{remote_ref}"]
            with _deploy_key_file(tr, user, repo["deploy_key_id"]) as key_path:
                push_result = _run_git(
                    tr,
                    repo_path,
                    push_args,
                    timeout=NETWORK_TIMEOUT,
                    key_path=key_path,
                    allow_fail=True,
                )
            if push_result.code == 0:
                pushed = True
            else:
                push_error = _sanitize((push_result.err or push_result.out).strip() or "推送到远端失败")
        else:
            push_error = "目标分支未设置跟踪分支"
    return {
        "branchRef": result_branch_ref,
        "branchName": result_branch_name,
        "newTip": new_tip,
        "createdNewBranch": created_new_branch,
        "pushed": pushed,
        "pushError": push_error,
    }


def commit_edit_commit(
    user: User,
    repo_id: str,
    *,
    branch_ref: str = "",
    selected_commit: str,
    selected_commit_label: str = "",
    expected_branch_tip_sha: str = "",
    message: str,
    files: list[dict[str, Any]],
    mode: str = "new_branch",
    new_branch_name: str = "",
    push: bool = False,
    confirmed_overwrite: bool = False,
    confirmed_force_push: bool = False,
) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    if mode not in {"new_branch", "overwrite"}:
        raise ToolboxError("INVALID_MODE", "提交方式不合法", status_code=400, tool_id=TOOL_ID)
    text = (message or "").strip()
    if not text:
        raise ToolboxError("INVALID_INPUT", "提交信息不能为空", status_code=400, tool_id=TOOL_ID)
    if len(text) > 5000:
        raise ToolboxError("INVALID_INPUT", "提交信息过长", status_code=400, tool_id=TOOL_ID)
    if not files or len(files) > 200:
        raise ToolboxError("INVALID_INPUT", "待提交文件数量不合法", status_code=400, tool_id=TOOL_ID)
    branch_ref = (branch_ref or "").strip()
    branch = ""
    if branch_ref:
        if not branch_ref.startswith("refs/heads/"):
            raise ToolboxError("INVALID_BRANCH", "目标分支引用不合法", status_code=400, tool_id=TOOL_ID)
        branch = _validate_branch_name(branch_ref[len("refs/heads/"):])
        branch_ref = f"refs/heads/{branch}"
    if mode == "new_branch":
        if not new_branch_name.strip():
            raise ToolboxError("INVALID_BRANCH", "请输入新分支名称", status_code=400, tool_id=TOOL_ID)
        new_branch_name = _validate_branch_name(new_branch_name)
        if not branch_ref and push:
            raise ToolboxError("INVALID_INPUT", "新分支暂不支持自动推送", status_code=400, tool_id=TOOL_ID)
    else:
        if not branch_ref:
            raise ToolboxError("INVALID_BRANCH", "覆盖模式需要指定本地分支", status_code=400, tool_id=TOOL_ID)
        if not confirmed_overwrite:
            raise ToolboxError("CONFIRMATION_REQUIRED", "覆盖原分支需要二次确认", status_code=400, tool_id=TOOL_ID)
        if push and not branch_ref:
            raise ToolboxError("INVALID_BRANCH", "覆盖模式需要指定分支", status_code=400, tool_id=TOOL_ID)
    selected_ref = _validate_ref((selected_commit or "").strip(), field="selectedCommit")
    label = (selected_commit_label or "").strip()[:200] or selected_ref[:20]
    audit_operation = "commit-edit"
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, audit_operation) as audit:
        with _transport(user, repo["server_id"]) as tr:
            if branch_ref:
                status = _get_status(tr, repo["repo_path"])
                target_is_current = not status["detached"] and status["branch"] == branch
                if mode == "overwrite" and target_is_current and not status["clean"]:
                    raise ToolboxError(
                        "DIRTY_WORKTREE",
                        "当前工作区有未提交修改，请先清理后再覆盖当前分支",
                        status_code=400,
                        tool_id=TOOL_ID,
                    )
                tip_result = _run_git(tr, repo["repo_path"], ["rev-parse", f"refs/heads/{branch}"], allow_fail=True)
                if tip_result.code != 0:
                    raise ToolboxError("BRANCH_NOT_FOUND", f"分支「{branch}」不存在", status_code=404, tool_id=TOOL_ID)
                tip_sha = tip_result.out.strip()
                expected = (expected_branch_tip_sha or "").strip()
                if not expected or not (tip_sha.startswith(expected) or expected.startswith(tip_sha)):
                    raise ToolboxError("BRANCH_CHANGED", "目标分支的最新提交已发生变化，请刷新后重新编辑", status_code=409, tool_id=TOOL_ID)
                commit_result = _run_git(tr, repo["repo_path"], ["rev-parse", "--verify", f"{selected_ref}^{{commit}}"], allow_fail=True)
                if commit_result.code != 0:
                    raise ToolboxError("INVALID_REF", "选中的提交不存在", status_code=400, tool_id=TOOL_ID)
                selected_sha = commit_result.out.strip()
                ancestor = _run_git(tr, repo["repo_path"], ["merge-base", "--is-ancestor", selected_sha, tip_sha], allow_fail=True)
                if ancestor.code != 0:
                    raise ToolboxError("COMMIT_NOT_ON_BRANCH", "选中的提交不属于目标本地分支历史", status_code=400, tool_id=TOOL_ID)
                rewritten = selected_sha != tip_sha
                if mode == "overwrite" and push and rewritten and not confirmed_force_push:
                    raise ToolboxError(
                        "FORCE_PUSH_CONFIRMATION_REQUIRED",
                        "覆盖历史后推送需要使用 --force-with-lease 并二次确认",
                        status_code=400,
                        tool_id=TOOL_ID,
                    )
                if mode == "new_branch":
                    new_ref_check = f"refs/heads/{_validate_branch_name(new_branch_name)}"
                    exists = _run_git(tr, repo["repo_path"], ["show-ref", "--verify", "--quiet", new_ref_check], allow_fail=True)
                    if exists.code == 0:
                        raise ToolboxError("BRANCH_ALREADY_EXISTS", f"分支「{new_branch_name}」已存在", status_code=409, tool_id=TOOL_ID)
                edit_commit = _build_edit_commit(tr, repo["repo_path"], selected_sha, text, files)
                if not rewritten:
                    result = _apply_commit_edit_result(
                        tr,
                        user,
                        repo,
                        mode=mode,
                        branch_ref=branch_ref,
                        branch_name=branch,
                        new_branch_name=new_branch_name,
                        source_tip_sha=tip_sha,
                        new_tip=edit_commit,
                        push=push and mode == "overwrite",
                        rewritten=False,
                        confirmed_force_push=confirmed_force_push,
                        sync_current_branch=target_is_current and mode == "overwrite",
                    )
                    audit["summary"] = f"{result['branchName']} edit commit {edit_commit[:10]}"
                    return {"status": "completed", "mode": mode, **result}
                worktree_dir = f"/tmp/{TEMP_PREFIX}wt_{uuid.uuid4().hex}"
                add_result = _run_git(
                    tr,
                    repo["repo_path"],
                    ["worktree", "add", "--detach", "--", worktree_dir, tip_sha],
                    allow_fail=True,
                )
                if add_result.code != 0:
                    raise _git_error(add_result)
                rebase_result = _run_git(
                    tr,
                    worktree_dir,
                    ["rebase", "--onto", edit_commit, selected_sha],
                    timeout=NETWORK_TIMEOUT,
                    env={"GIT_EDITOR": "true", "GIT_SEQUENCE_EDITOR": "true"},
                    allow_fail=True,
                )
                rebase_kind = _operation_kind(tr, worktree_dir)
                if rebase_kind == "rebase":
                    op_values = {
                        "branch_ref": branch_ref,
                        "branch_name": branch,
                        "source_tip_sha": tip_sha,
                        "selected_commit_sha": selected_sha,
                        "selected_commit_label": label,
                        "new_commit_sha": edit_commit,
                        "mode": mode,
                        "new_branch_name": new_branch_name,
                        "worktree_dir": worktree_dir,
                        "push": push and mode == "overwrite",
                        "force_push_confirmed": confirmed_force_push,
                        "rewritten": True,
                    }
                    _save_commit_edit_op(user.id, repo_id, op_values)
                    operation = _commit_edit_operation_payload(tr, op_values)
                    audit["summary"] = f"{branch} paused replay after {selected_sha[:10]}"
                    return {
                        "status": "paused",
                        "mode": mode,
                        "operation": _strip_operation(operation),
                        "newCommitSha": edit_commit,
                    }
                if rebase_result.code != 0:
                    _cleanup_worktree(tr, repo["repo_path"], worktree_dir)
                    raise _git_error(rebase_result)
                new_tip = _run_git(tr, worktree_dir, ["rev-parse", "HEAD"]).out.strip()
                _cleanup_worktree(tr, repo["repo_path"], worktree_dir)
                result = _apply_commit_edit_result(
                    tr,
                    user,
                    repo,
                    mode=mode,
                    branch_ref=branch_ref,
                    branch_name=branch,
                    new_branch_name=new_branch_name,
                    source_tip_sha=tip_sha,
                    new_tip=new_tip,
                    push=push and mode == "overwrite",
                    rewritten=True,
                    confirmed_force_push=confirmed_force_push,
                    sync_current_branch=target_is_current and mode == "overwrite",
                )
                audit["summary"] = f"{result['branchName']} replayed after {selected_sha[:10]} -> {new_tip[:10]}"
                return {"status": "completed", "mode": mode, **result}
            # Tag or standalone commit: create a new branch from the edited commit only.
            if push:
                raise ToolboxError("INVALID_INPUT", "新分支暂不支持自动推送", status_code=400, tool_id=TOOL_ID)
            commit_result = _run_git(tr, repo["repo_path"], ["rev-parse", "--verify", f"{selected_ref}^{{commit}}"], allow_fail=True)
            if commit_result.code != 0:
                raise ToolboxError("INVALID_REF", "选中的提交不存在", status_code=400, tool_id=TOOL_ID)
            selected_sha = commit_result.out.strip()
            edit_commit = _build_edit_commit(tr, repo["repo_path"], selected_sha, text, files)
            result = _apply_commit_edit_result(
                tr,
                user,
                repo,
                mode="new_branch",
                branch_ref="",
                branch_name="",
                new_branch_name=new_branch_name,
                source_tip_sha="",
                new_tip=edit_commit,
                push=False,
                rewritten=False,
                confirmed_force_push=False,
            )
            audit["summary"] = f"{result['branchName']} from {selected_sha[:10]} -> {edit_commit[:10]}"
            return {"status": "completed", "mode": "new_branch", **result}


def _continue_commit_edit(
    user: User,
    repo: dict[str, Any],
    op: dict[str, Any],
    action: str,
) -> dict[str, Any]:
    repo_id = repo["id"]
    repo_path = repo["repo_path"]
    work_path = op["worktree_dir"]
    with _repo_lock(user.id, repo_id, allow_commit_edit=True), _audited(user, repo_id, f"commit-edit-{action}") as audit:
        with _transport(user, repo["server_id"]) as tr:
            if action == "abort":
                _run_git(tr, work_path, ["rebase", "--abort"], allow_fail=True)
                _cleanup_worktree(tr, repo_path, work_path)
                _delete_commit_edit_op(user.id, repo_id)
                operation = _operation_payload(tr, repo_path)
                audit["summary"] = f"abort {op.get('branch_name', '')}"
                return {
                    "status": "done",
                    "operation": _strip_operation(operation),
                    "rebasePlan": get_rebase_plan_state(user, repo_id),
                    "output": "已中止历史提交修改。",
                }
            if action == "continue":
                pre_status = _get_status(tr, work_path)
                if any(item["conflicted"] for item in pre_status["files"]):
                    raise ToolboxError("GIT_CONFLICT", "仍有未解决的冲突文件，请全部标记为已解决后再继续", status_code=400, tool_id=TOOL_ID)
                args = ["rebase", "--continue"]
            else:
                args = ["rebase", "--skip"]
            result = _run_git(
                tr,
                work_path,
                args,
                timeout=NETWORK_TIMEOUT,
                env={"GIT_EDITOR": "true", "GIT_SEQUENCE_EDITOR": "true"},
                allow_fail=True,
            )
            kind = _operation_kind(tr, work_path)
            if kind == "rebase":
                operation = _commit_edit_operation_payload(tr, op)
                audit["summary"] = f"paused {op.get('branch_name', '')}"
                return {
                    "status": "paused",
                    "operation": _strip_operation(operation),
                    "rebasePlan": get_rebase_plan_state(user, repo_id),
                    "output": (result.out or result.err).strip()[:1000],
                }
            if result.code != 0:
                raise _git_error(result)
            new_tip = _run_git(tr, work_path, ["rev-parse", "HEAD"]).out.strip()
            main_status = _get_status(tr, repo_path)
            sync_current = (
                op["mode"] == "overwrite"
                and bool(op["branch_ref"])
                and not main_status["detached"]
                and main_status["branch"] == op["branch_name"]
            )
            if sync_current and not main_status["clean"]:
                raise ToolboxError(
                    "DIRTY_WORKTREE",
                    "当前工作区有未提交修改，请先清理后再覆盖当前分支",
                    status_code=400,
                    tool_id=TOOL_ID,
                )
            _cleanup_worktree(tr, repo_path, work_path)
            try:
                result_data = _apply_commit_edit_result(
                    tr,
                    user,
                    repo,
                    mode=op["mode"],
                    branch_ref=op["branch_ref"],
                    branch_name=op["branch_name"],
                    new_branch_name=op["new_branch_name"],
                    source_tip_sha=op["source_tip_sha"],
                    new_tip=new_tip,
                    push=bool(op["push"]),
                    rewritten=bool(op["rewritten"]),
                    confirmed_force_push=bool(op["force_push_confirmed"]),
                    sync_current_branch=sync_current,
                )
            except Exception:
                _delete_commit_edit_op(user.id, repo_id)
                raise
            _delete_commit_edit_op(user.id, repo_id)
            operation = _operation_payload(tr, repo_path)
            audit["summary"] = f"{result_data['branchName']} -> {new_tip[:10]}"
            return {
                "status": "done",
                "operation": _strip_operation(operation),
                "result": result_data,
                "rebasePlan": get_rebase_plan_state(user, repo_id),
                "output": (result.out or result.err).strip()[:1000],
            }


def reset_repo(user: User, repo_id: str, *, ref: str, mode: str, confirmed: bool) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    if mode not in {"soft", "mixed", "hard"}:
        raise ToolboxError("INVALID_RESET_MODE", "重置模式只能为 soft / mixed / hard", status_code=400, tool_id=TOOL_ID)
    if mode == "hard":
        _require_confirmed(confirmed, "git reset --hard")
    checked_ref = _validate_ref(ref, field="ref")
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, f"reset-{mode}") as audit:
        with _transport(user, repo["server_id"]) as tr:
            result = _run_git(tr, repo["repo_path"], ["reset", f"--{mode}", checked_ref])
            status = _get_status(tr, repo["repo_path"])
        audit["summary"] = f"{mode} -> {checked_ref}"
    return {"status": status, "output": result.out.strip()[:1000]}


def revert_commit(user: User, repo_id: str, sha: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    if not _SHA_RE.fullmatch((sha or "").strip()):
        raise ToolboxError("INVALID_REF", "提交哈希不合法", status_code=400, tool_id=TOOL_ID)
    sha = sha.strip()
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "revert") as audit:
        with _transport(user, repo["server_id"]) as tr:
            result = _run_git(tr, repo["repo_path"], ["revert", "--no-edit", sha], allow_fail=True)
            operation = _operation_payload(tr, repo["repo_path"])
        if result.code != 0 and operation["kind"] != "revert":
            raise _git_error(result)
        audit["summary"] = sha
    return {"status": "conflict" if operation["conflicts"] or operation["kind"] == "revert" else "ok", "operation": {key: value for key, value in operation.items() if key != "status"}}


def _list_stashes_tr(tr: Any, repo_path: str) -> list[dict[str, Any]]:
    result = _run_git(tr, repo_path, ["stash", "list", "--format=%gd%x1f%aI%x1f%s"], allow_fail=True)
    if result.code != 0:
        return []
    items = []
    for index, line in enumerate(result.out.splitlines()):
        parts = line.split("\x1f")
        if len(parts) >= 3:
            items.append({"index": index, "ref": parts[0], "date": parts[1], "message": parts[2]})
    return items


def list_stashes(user: User, repo_id: str) -> list[dict[str, Any]]:
    repo = _require_repo(user, repo_id)
    with _transport(user, repo["server_id"]) as tr:
        return _list_stashes_tr(tr, repo["repo_path"])


def create_stash(user: User, repo_id: str, *, message: str = "") -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    args = ["stash", "push"]
    if (message or "").strip():
        args += ["-m", message.strip()[:300]]
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "stash-push") as audit:
        with _transport(user, repo["server_id"]) as tr:
            result = _run_git(tr, repo["repo_path"], args)
            stashes = _list_stashes_tr(tr, repo["repo_path"])
        audit["summary"] = message[:100]
    return {"stashes": stashes, "output": result.out.strip()[:500]}


def _stash_ref(index: int) -> str:
    if index < 0 or index > 9999:
        raise ToolboxError("INVALID_STASH", "stash 序号不合法", status_code=400, tool_id=TOOL_ID)
    return f"stash@{{{index}}}"


def apply_stash(user: User, repo_id: str, index: int, pop: bool = False) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    ref = _stash_ref(int(index))
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "stash-pop" if pop else "stash-apply") as audit:
        with _transport(user, repo["server_id"]) as tr:
            result = _run_git(tr, repo["repo_path"], ["stash", "pop" if pop else "apply", ref], allow_fail=True)
            status = _get_status(tr, repo["repo_path"])
        if result.code != 0:
            raise _git_error(result)
        audit["summary"] = ref
    return {"status": status}


def drop_stash(user: User, repo_id: str, index: int) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    ref = _stash_ref(int(index))
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "stash-drop") as audit:
        with _transport(user, repo["server_id"]) as tr:
            _run_git(tr, repo["repo_path"], ["stash", "drop", ref])
            stashes = _list_stashes_tr(tr, repo["repo_path"])
        audit["summary"] = ref
    return {"stashes": stashes}


# ============================================================
# Branches / tags / merge
# ============================================================


def _list_branches_tr(tr: Any, repo_path: str) -> list[dict[str, Any]]:
    result = _run_git(
        tr,
        repo_path,
        [
            "for-each-ref",
            "--format=%(refname)%1f%(refname:short)%1f%(objectname)%1f%(objectname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:iso-strict)%1f%(contents:subject)",
            "refs/heads",
            "refs/remotes",
        ],
    )
    status = _get_status(tr, repo_path)
    current = status["branch"] if not status["detached"] else ""
    branches: list[dict[str, Any]] = []
    for line in result.out.splitlines():
        parts = line.split("\x1f")
        if len(parts) < 8:
            continue
        full_ref, name = parts[0], parts[1]
        if name.endswith("/HEAD") or full_ref.endswith("/HEAD"):
            continue
        remote = full_ref.startswith("refs/remotes/")
        track = parts[5]
        ahead_match = re.search(r"ahead (\d+)", track)
        behind_match = re.search(r"behind (\d+)", track)
        branches.append(
            {
                "name": name,
                "fullRef": full_ref,
                "remote": remote,
                "current": not remote and name == current,
                "sha": parts[3],
                "fullSha": parts[2],
                "upstream": parts[4],
                "ahead": int(ahead_match.group(1)) if ahead_match else 0,
                "behind": int(behind_match.group(1)) if behind_match else 0,
                "date": parts[6],
                "subject": parts[7],
            }
        )
    branches.sort(key=lambda item: (item["remote"], not item["current"], item["name"].lower()))
    return branches


def list_branches(user: User, repo_id: str) -> list[dict[str, Any]]:
    repo = _require_repo(user, repo_id)
    with _transport(user, repo["server_id"]) as tr:
        return _list_branches_tr(tr, repo["repo_path"])


def create_branch(
    user: User,
    repo_id: str,
    *,
    name: str,
    from_ref: str = "",
    checkout: bool = False,
    tracking_ref: str = "",
    create_remote_branch: bool = False,
    remote: str = "",
    remote_branch: str = "",
) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    branch = _validate_branch_name(name)
    if tracking_ref and create_remote_branch:
        raise ToolboxError(
            "INVALID_INPUT",
            "不能同时指定已有跟踪分支和创建新的跟踪分支",
            status_code=400,
            tool_id=TOOL_ID,
        )
    tracking = _validate_ref(tracking_ref, field="trackingRef") if tracking_ref else ""
    base_ref = _validate_ref(from_ref, field="fromRef") if from_ref else tracking
    remote_name = ""
    remote_branch_name = ""
    if create_remote_branch:
        remote_name = _validate_remote_name(remote or "origin")
        remote_branch_name = _validate_branch_name(remote_branch) if remote_branch else branch
    args = ["check-ref-format", "--branch", branch]
    remote_push_error: str | None = None
    remote_pushed = False
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "branch-create") as audit:
        with _transport(user, repo["server_id"]) as tr:
            if create_remote_branch:
                existing_remotes = {item["name"] for item in _list_remotes(tr, repo["repo_path"])}
                if remote_name not in existing_remotes:
                    raise ToolboxError("REMOTE_NOT_FOUND", f"远端「{remote_name}」不存在", status_code=404, tool_id=TOOL_ID)
            if _run_git(tr, repo["repo_path"], args, allow_fail=True).code != 0:
                raise ToolboxError("INVALID_BRANCH", "分支名称不合法", status_code=400, tool_id=TOOL_ID)
            create_args = ["branch", "--", branch]
            if base_ref:
                create_args.append(base_ref)
            _run_git(tr, repo["repo_path"], create_args)
            if tracking:
                _run_git(tr, repo["repo_path"], ["branch", f"--set-upstream-to={tracking}", branch])
            if checkout:
                _run_git(tr, repo["repo_path"], ["checkout", branch])
            if create_remote_branch:
                push_refspec = branch if remote_branch_name == branch else f"{branch}:{remote_branch_name}"
                with _deploy_key_file(tr, user, repo["deploy_key_id"]) as key_path:
                    push_result = _run_git(
                        tr,
                        repo["repo_path"],
                        ["push", "-u", remote_name, push_refspec],
                        timeout=NETWORK_TIMEOUT,
                        key_path=key_path,
                        allow_fail=True,
                    )
                if push_result.code == 0:
                    remote_pushed = True
                    # Ensure upstream tracking is set even when the remote branch
                    # name differs from the local branch name.
                    _run_git(
                        tr,
                        repo["repo_path"],
                        ["branch", f"--set-upstream-to={remote_name}/{remote_branch_name}", branch],
                        allow_fail=True,
                    )
                else:
                    remote_push_error = _sanitize((push_result.err or push_result.out).strip() or "推送到远端失败")
            branches = _list_branches_tr(tr, repo["repo_path"])
        audit_parts = [branch]
        if tracking:
            audit_parts.append(f"tracks {tracking}")
        if create_remote_branch:
            audit_parts.append(f"push -> {remote_name}/{remote_branch_name}")
        audit["summary"] = " ".join(audit_parts)
    return {"branches": branches, "remotePushed": remote_pushed, "remotePushError": remote_push_error}


def checkout_branch(user: User, repo_id: str, name: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    branch = _validate_branch_name(name)
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "checkout") as audit:
        with _transport(user, repo["server_id"]) as tr:
            result = _run_git(tr, repo["repo_path"], ["checkout", branch], allow_fail=True)
            if result.code != 0:
                raise _git_error(result)
            status = _get_status(tr, repo["repo_path"])
        audit["summary"] = branch
    return {"status": status}


def rename_branch(user: User, repo_id: str, name: str, new_name: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    old_branch = _validate_branch_name(name)
    new_branch = _validate_branch_name(new_name)
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "branch-rename") as audit:
        with _transport(user, repo["server_id"]) as tr:
            _run_git(tr, repo["repo_path"], ["branch", "-m", old_branch, new_branch])
            branches = _list_branches_tr(tr, repo["repo_path"])
        audit["summary"] = f"{old_branch} -> {new_branch}"
    return {"branches": branches}


def delete_branch(user: User, repo_id: str, name: str, *, force: bool = False, confirmed: bool = False) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    branch = _validate_branch_name(name)
    if force:
        _require_confirmed(confirmed, "强制删除未合并分支")
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "branch-delete") as audit:
        with _transport(user, repo["server_id"]) as tr:
            _run_git(tr, repo["repo_path"], ["branch", "-D" if force else "-d", branch])
            branches = _list_branches_tr(tr, repo["repo_path"])
        audit["summary"] = branch
    return {"branches": branches}


def merge_branch(user: User, repo_id: str, *, source_ref: str, mode: str = "no-ff") -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    source = _validate_ref(source_ref, field="sourceRef")
    if mode not in {"ff-only", "no-ff"}:
        raise ToolboxError("INVALID_MERGE_MODE", "合并模式只能为 ff-only 或 no-ff", status_code=400, tool_id=TOOL_ID)
    flag = "--ff-only" if mode == "ff-only" else "--no-ff"
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "merge") as audit:
        with _transport(user, repo["server_id"]) as tr:
            args = ["merge", flag, "-m", f"Merge branch '{source}'", "--", source]
            result = _run_git(tr, repo["repo_path"], args, allow_fail=True)
            operation = _operation_payload(tr, repo["repo_path"])
            if result.code != 0 and operation["kind"] != "merge":
                raise _git_error(result)
        audit["summary"] = f"{source} ({mode})"
    return {
        "status": "conflict" if operation["conflicts"] else "ok",
        "operation": {key: value for key, value in operation.items() if key != "status"},
        "output": (result.out or result.err).strip()[:1000],
    }


def _list_tags_tr(tr: Any, repo_path: str) -> list[dict[str, Any]]:
    result = _run_git(
        tr,
        repo_path,
        ["for-each-ref", "--format=%(refname:short)%1f%(objectname:short)%1f%(creatordate:iso-strict)%1f%(contents:subject)", "refs/tags"],
        allow_fail=True,
    )
    tags = []
    if result.code == 0:
        for line in result.out.splitlines():
            parts = line.split("\x1f")
            if len(parts) >= 4:
                tags.append({"name": parts[0], "sha": parts[1], "date": parts[2], "subject": parts[3]})
    return tags


def list_tags(user: User, repo_id: str) -> list[dict[str, Any]]:
    repo = _require_repo(user, repo_id)
    with _transport(user, repo["server_id"]) as tr:
        return _list_tags_tr(tr, repo["repo_path"])


def create_tag(user: User, repo_id: str, *, name: str, ref: str = "", message: str = "") -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    tag = _validate_branch_name(name)
    args = ["tag"]
    if (message or "").strip():
        args += ["-a", tag, "-m", message.strip()[:1000]]
    else:
        args.append(tag)
    if ref:
        args.append(_validate_ref(ref, field="ref"))
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "tag-create") as audit:
        with _transport(user, repo["server_id"]) as tr:
            _run_git(tr, repo["repo_path"], args)
            tags = _list_tags_tr(tr, repo["repo_path"])
        audit["summary"] = tag
    return {"tags": tags}


def delete_tag(user: User, repo_id: str, name: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    tag = _validate_branch_name(name)
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "tag-delete") as audit:
        with _transport(user, repo["server_id"]) as tr:
            _run_git(tr, repo["repo_path"], ["tag", "-d", tag])
            tags = _list_tags_tr(tr, repo["repo_path"])
        audit["summary"] = tag
    return {"tags": tags}


# ============================================================
# Remotes / sync
# ============================================================


def _list_remotes(tr: Any, repo_path: str) -> list[dict[str, Any]]:
    result = _run_git(tr, repo_path, ["remote", "-v"], allow_fail=True)
    if result.code != 0:
        return []
    remotes: dict[str, dict[str, Any]] = {}
    for line in result.out.splitlines():
        parts = line.split()
        if len(parts) < 3:
            continue
        name, url, direction = parts[0], parts[1], parts[2]
        entry = remotes.setdefault(name, {"name": name, "fetchUrl": "", "pushUrl": ""})
        if "(fetch)" in direction:
            entry["fetchUrl"] = _mask_url(url)
        elif "(push)" in direction:
            entry["pushUrl"] = _mask_url(url)
    return [remotes[name] for name in sorted(remotes)]


def list_remotes(user: User, repo_id: str) -> list[dict[str, Any]]:
    repo = _require_repo(user, repo_id)
    with _transport(user, repo["server_id"]) as tr:
        return _list_remotes(tr, repo["repo_path"])


def add_remote(user: User, repo_id: str, *, name: str, url: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    remote_name = _validate_remote_name(name)
    remote_url = _validate_remote_url(url)
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "remote-add") as audit:
        with _transport(user, repo["server_id"]) as tr:
            _run_git(tr, repo["repo_path"], ["remote", "add", "--", remote_name, remote_url])
            remotes = _list_remotes(tr, repo["repo_path"])
        audit["summary"] = f"{remote_name} -> {_mask_url(remote_url)}"
    return {"remotes": remotes}


def update_remote(user: User, repo_id: str, name: str, *, url: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    remote_name = _validate_remote_name(name)
    remote_url = _validate_remote_url(url)
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "remote-update") as audit:
        with _transport(user, repo["server_id"]) as tr:
            _run_git(tr, repo["repo_path"], ["remote", "set-url", remote_name, remote_url])
            remotes = _list_remotes(tr, repo["repo_path"])
        audit["summary"] = f"{remote_name} -> {_mask_url(remote_url)}"
    return {"remotes": remotes}


def delete_remote(user: User, repo_id: str, name: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    remote_name = _validate_remote_name(name)
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "remote-remove") as audit:
        with _transport(user, repo["server_id"]) as tr:
            _run_git(tr, repo["repo_path"], ["remote", "remove", remote_name])
            remotes = _list_remotes(tr, repo["repo_path"])
        audit["summary"] = remote_name
    return {"remotes": remotes}


def _network_git(user: User, repo: dict[str, Any], args: list[str], *, operation: str) -> ExecResult:
    with _repo_lock(user.id, repo["id"]), _audited(user, repo["id"], operation) as audit:
        with _transport(user, repo["server_id"]) as tr:
            with _deploy_key_file(tr, user, repo["deploy_key_id"]) as key_path:
                result = _run_git(
                    tr,
                    repo["repo_path"],
                    args,
                    timeout=NETWORK_TIMEOUT,
                    key_path=key_path,
                    allow_fail=True,
                )
            audit["summary"] = " ".join(args[:4])
            if result.code != 0:
                raise _git_error(result)
            status = _get_status(tr, repo["repo_path"])
            operation_state = _operation_payload(tr, repo["repo_path"], status)
        return result


def fetch_remote(user: User, repo_id: str, remote: str = "", branch: str = "") -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    args = ["fetch"]
    if remote:
        remote_name = _validate_remote_name(remote)
        args.append(remote_name)
        if branch:
            branch_name = _validate_branch_name(branch)
            args.append(f"+refs/heads/{branch}:refs/remotes/{remote_name}/{branch}")
    elif branch:
        raise ToolboxError("INVALID_INPUT", "指定分支时必须同时指定远端", status_code=400, tool_id=TOOL_ID)
    result = _network_git(user, repo, args, operation="fetch")
    return {"output": (result.out or result.err).strip()[:1000]}


def pull_remote(user: User, repo_id: str, *, strategy: str = "merge", remote: str = "", branch: str = "") -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    if strategy not in {"ff-only", "merge", "rebase"}:
        raise ToolboxError("INVALID_PULL_STRATEGY", "拉取策略不合法", status_code=400, tool_id=TOOL_ID)
    args = ["pull"]
    if strategy == "ff-only":
        args.append("--ff-only")
    elif strategy == "rebase":
        args.append("--rebase")
    else:
        args.append("--no-rebase")
    if remote:
        args.append(_validate_remote_name(remote))
    if branch:
        args.append(_validate_branch_name(branch))
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "pull") as audit:
        with _transport(user, repo["server_id"]) as tr:
            with _deploy_key_file(tr, user, repo["deploy_key_id"]) as key_path:
                result = _run_git(
                    tr,
                    repo["repo_path"],
                    args,
                    timeout=NETWORK_TIMEOUT,
                    key_path=key_path,
                    allow_fail=True,
                )
            operation = _operation_payload(tr, repo["repo_path"])
            if result.code != 0 and operation["kind"] == "none":
                raise _git_error(result)
            audit["summary"] = " ".join(args[:4])
        status_value = "conflict" if operation["conflicts"] else "ok"
    return {
        "status": status_value,
        "operation": {key: value for key, value in operation.items() if key != "status"},
        "output": (result.out or result.err).strip()[:1000],
    }


def push_remote(
    user: User,
    repo_id: str,
    *,
    remote: str = "",
    branch: str = "",
    set_upstream: bool = False,
    force_with_lease: bool = False,
    confirmed: bool = False,
) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    if set_upstream and (not remote or not branch):
        raise ToolboxError("INVALID_INPUT", "设置上游分支需要指定远端和分支", status_code=400, tool_id=TOOL_ID)
    if force_with_lease:
        _require_confirmed(confirmed, "强制推送（--force-with-lease）")
    args = ["push"]
    if force_with_lease:
        args.append("--force-with-lease")
    if set_upstream:
        args.append("-u")
    if remote:
        args.append(_validate_remote_name(remote))
    if branch:
        args.append(_validate_branch_name(branch))
    result = _network_git(user, repo, args, operation="push")
    return {"output": (result.out or result.err).strip()[:1000]}


# ============================================================
# Cherry-pick / interactive rebase / conflict resolution
# ============================================================


def cherry_pick(user: User, repo_id: str, *, commits: list[str]) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    normalized: list[str] = []
    for item in commits:
        value = (item or "").strip()
        if not _SHA_RE.fullmatch(value):
            raise ToolboxError("INVALID_REF", "Cherry-pick 提交哈希不合法", status_code=400, tool_id=TOOL_ID)
        normalized.append(value)
    if not normalized:
        raise ToolboxError("INVALID_INPUT", "请选择要 cherry-pick 的提交", status_code=400, tool_id=TOOL_ID)
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "cherry-pick") as audit:
        with _transport(user, repo["server_id"]) as tr:
            result = _run_git(tr, repo["repo_path"], ["cherry-pick", *normalized], allow_fail=True)
            operation = _operation_payload(tr, repo["repo_path"])
            if result.code != 0 and operation["kind"] != "cherry-pick":
                raise _git_error(result)
            audit["summary"] = ", ".join(normalized[:10])
        status_value = "conflict" if operation["conflicts"] or operation["kind"] == "cherry-pick" else "ok"
    return {"status": status_value, "operation": {key: value for key, value in operation.items() if key != "status"}}


def _resolve_cherry_pick_commit(tr: Any, repo_path: str, value: str) -> tuple[str, str]:
    raw = (value or "").strip()
    if not _SHA_RE.fullmatch(raw):
        raise ToolboxError("INVALID_REF", "提交哈希不合法", status_code=400, tool_id=TOOL_ID)
    result = _run_git(tr, repo_path, ["rev-parse", "--verify", f"{raw}^{{commit}}"], allow_fail=True)
    if result.code != 0:
        raise ToolboxError("COMMIT_NOT_FOUND", "提交不存在", status_code=404, tool_id=TOOL_ID)
    full_sha = result.out.strip().splitlines()[-1]
    subject = _run_git(tr, repo_path, ["show", "-s", "--format=%s", full_sha], allow_fail=True)
    label = subject.out.strip().splitlines()[0] if subject.code == 0 and subject.out.strip() else full_sha[:10]
    return full_sha, label[:200]


def get_cherry_pick_context(user: User, repo_id: str, *, commit: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    raw = (commit or "").strip()
    if not _SHA_RE.fullmatch(raw):
        raise ToolboxError("INVALID_REF", "提交哈希不合法", status_code=400, tool_id=TOOL_ID)
    with _transport(user, repo["server_id"]) as tr:
        sha, _ = _resolve_cherry_pick_commit(tr, repo["repo_path"], raw)
        detail_result = _run_git(
            tr,
            repo["repo_path"],
            ["show", "-s", "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s%x1f%B", sha],
        )
        parts = detail_result.out.split("\x1f", 7)
        if len(parts) < 8:
            raise ToolboxError("COMMIT_NOT_FOUND", "提交不存在", status_code=404, tool_id=TOOL_ID)
        parents = [item for item in parts[5].split() if item]
        status = _get_status(tr, repo["repo_path"])
        current_branch = "" if status["detached"] else status["branch"]
        refs_result = _run_git(
            tr,
            repo["repo_path"],
            ["for-each-ref", "--format=%(refname)%1f%(objectname)%1f%(upstream:short)%1f%(HEAD)", "refs/heads"],
            allow_fail=True,
        )
        branches: list[dict[str, Any]] = []
        for line in refs_result.out.splitlines():
            if not line.strip():
                continue
            fields = line.split("\x1f")
            if len(fields) < 4:
                continue
            full_ref, tip_sha, upstream, head_marker = fields[0], fields[1], fields[2], fields[3]
            if not full_ref.startswith("refs/heads/"):
                continue
            ancestor = _run_git(
                tr,
                repo["repo_path"],
                ["merge-base", "--is-ancestor", sha, tip_sha],
                allow_fail=True,
            )
            if ancestor.code != 0:
                continue
            if tip_sha == sha:
                descendant_count = 0
            else:
                count_result = _run_git(
                    tr,
                    repo["repo_path"],
                    ["rev-list", "--count", f"{sha}..{tip_sha}"],
                    allow_fail=True,
                )
                descendant_count = int(count_result.out.strip()) if count_result.code == 0 and count_result.out.strip().isdigit() else 0
            branches.append(
                {
                    "name": full_ref[len("refs/heads/"):],
                    "fullRef": full_ref,
                    "current": head_marker.strip() == "*" or full_ref[len("refs/heads/"):] == current_branch,
                    "tipSha": tip_sha,
                    "upstream": upstream,
                    "isTip": tip_sha == sha,
                    "descendantCount": descendant_count,
                }
            )
        branches.sort(key=lambda item: (0 if item["current"] else 1, 0 if item["isTip"] else 1, item["name"].lower()))
        default_target = next((item["fullRef"] for item in branches if item["current"]), "")
        if not default_target and branches:
            default_target = branches[0]["fullRef"]
    return {
        "commit": {
            "sha": parts[0],
            "shortSha": parts[1],
            "author": parts[2],
            "authorEmail": parts[3],
            "date": parts[4],
            "parents": parents,
            "subject": parts[6],
            "message": parts[7].strip(),
        },
        "label": f"{parts[1]} · {parts[6]}"[:200],
        "parentSha": parents[0] if parents else "",
        "branches": branches,
        "defaultTargetRef": default_target,
        "currentBranch": current_branch,
        "worktreeClean": status["clean"],
    }


def get_cherry_pick_ancestors(
    user: User,
    repo_id: str,
    *,
    commit: str,
    limit: int = 2000,
) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    cap = max(1, min(5000, int(limit)))
    with _transport(user, repo["server_id"]) as tr:
        sha, _ = _resolve_cherry_pick_commit(tr, repo["repo_path"], commit)
        result = _run_git(
            tr,
            repo["repo_path"],
            ["rev-list", f"--max-count={cap + 1}", sha],
            allow_fail=True,
        )
        if result.code != 0:
            raise _git_error(result)
    shas = [line.strip() for line in result.out.splitlines() if line.strip()]
    return {"shas": shas[:cap], "truncated": len(shas) > cap}


def search_commits(
    user: User,
    repo_id: str,
    *,
    query: str = "",
    limit: int = 30,
) -> list[dict[str, Any]]:
    repo = _require_repo(user, repo_id)
    q = (query or "").strip()[:200]
    cap = max(1, min(100, int(limit)))
    fmt = "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D%x1f%s%x1e"
    items: list[dict[str, Any]] = []
    seen: set[str] = set()

    def collect(args: list[str]) -> None:
        if len(items) >= cap:
            return
        result = _run_git(tr, repo["repo_path"], args, allow_fail=True)
        if result.code != 0:
            return
        for item in _parse_commits(result.out):
            if item["sha"] in seen:
                continue
            seen.add(item["sha"])
            items.append(item)
            if len(items) >= cap:
                return

    with _transport(user, repo["server_id"]) as tr:
        if not q:
            collect(["log", "--all", "--date-order", f"--max-count={cap}", fmt])
        else:
            if _SHA_RE.fullmatch(q):
                exact = _run_git(tr, repo["repo_path"], ["rev-parse", "--verify", f"{q}^{{commit}}"], allow_fail=True)
                if exact.code == 0:
                    sha = exact.out.strip().splitlines()[-1]
                    collect(["show", "-s", "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D%x1f%s%x1e", sha])
            collect(["log", "--all", f"--max-count={cap}", "--regexp-ignore-case", "--fixed-strings", "--grep", q, fmt])
            collect(["log", "--all", f"--max-count={cap}", "--regexp-ignore-case", "--author", re.escape(q), fmt])
    return items[:cap]


def _run_cherry_pick_pending(tr: Any, user: User, repo: dict[str, Any], op: dict[str, Any]) -> dict[str, Any]:
    repo_id = repo["id"]
    work_path = op["worktree_dir"]
    pending = json.loads(op.get("pending_json") or "[]")
    index = int(op.get("current_index") or 0)
    while index < len(pending):
        op["phase"] = "pick"
        op["current_index"] = index
        op["resolved_files_json"] = "[]"
        op["resolved_file_meta_json"] = "{}"
        op["conflict_restore_json"] = "{}"
        _save_cherry_pick_op(user.id, repo_id, op)
        result = _run_git(
            tr,
            work_path,
            ["cherry-pick", "--allow-empty", pending[index]],
            env={"GIT_EDITOR": "true"},
            allow_fail=True,
        )
        kind = _operation_kind(tr, work_path)
        if kind == "cherry-pick":
            op["phase"] = "pick"
            op["current_index"] = index
            _save_cherry_pick_op(user.id, repo_id, op)
            operation = _cherry_pick_operation_payload(tr, op)
            return {"status": "paused", "operation": _strip_operation(operation)}
        if result.code != 0:
            raise _git_error(result)
        index += 1
        op["current_index"] = index
    if bool(op.get("squash")):
        _squash_cherry_pick(tr, op)
    return _after_cherry_pick_picks(tr, user, repo, op)


def _squash_cherry_pick(tr: Any, op: dict[str, Any]) -> None:
    work_path = op["worktree_dir"]
    commits = json.loads(op.get("commits_json") or "[]")
    pending = json.loads(op.get("pending_json") or "[]")
    squash_mode = int(op.get("squash") or 0)
    env: dict[str, str] = {"GIT_EDITOR": "true"}
    first_sha = pending[0] if squash_mode == 2 and pending else (commits[0] if commits else "")
    if first_sha:
        info = _run_git(tr, work_path, ["show", "-s", "--format=%an%x1f%ae%x1f%aI", first_sha], allow_fail=True)
        parts = info.out.strip().split("\x1f") if info.code == 0 else []
        if len(parts) >= 3:
            env["GIT_AUTHOR_NAME"] = parts[0]
            env["GIT_AUTHOR_EMAIL"] = parts[1]
            env["GIT_AUTHOR_DATE"] = parts[2]
    _run_git(tr, work_path, ["reset", "--soft", op["base_sha"]])
    _run_git(tr, work_path, ["commit", "--allow-empty", "-m", op.get("squash_message") or ""], env=env)


def _after_cherry_pick_picks(tr: Any, user: User, repo: dict[str, Any], op: dict[str, Any]) -> dict[str, Any]:
    work_path = op["worktree_dir"]
    descendant_count = int(op.get("descendant_count") or 0)
    if bool(op.get("keep_descendants")) and descendant_count > 0 and op.get("expected_tip_sha"):
        new_base = _run_git(tr, work_path, ["rev-parse", "HEAD"]).out.strip()
        pending = json.loads(op.get("pending_json") or "[]")
        op["phase"] = "replay"
        op["current_index"] = len(pending)
        op["resolved_files_json"] = "[]"
        op["resolved_file_meta_json"] = "{}"
        op["conflict_restore_json"] = "{}"
        _save_cherry_pick_op(user.id, repo["id"], op)
        result = _run_git(
            tr,
            work_path,
            ["rebase", "--onto", new_base, op["anchor_sha"], op["expected_tip_sha"]],
            timeout=NETWORK_TIMEOUT,
            env={"GIT_EDITOR": "true", "GIT_SEQUENCE_EDITOR": "true"},
            allow_fail=True,
        )
        kind = _operation_kind(tr, work_path)
        if kind == "rebase":
            _save_cherry_pick_op(user.id, repo["id"], op)
            operation = _cherry_pick_operation_payload(tr, op)
            return {"status": "paused", "operation": _strip_operation(operation)}
        if result.code != 0:
            raise _git_error(result)
    return _finalize_cherry_pick_op(tr, user, repo, op)


def _apply_cherry_pick_result(
    tr: Any,
    user: User,
    repo: dict[str, Any],
    op: dict[str, Any],
    *,
    new_tip: str,
    is_current_branch: bool,
) -> dict[str, Any]:
    repo_path = repo["repo_path"]
    mode = op["mode"]
    branch_ref = op["target_branch_ref"]
    branch_name = op["target_branch_name"]
    result_branch_ref = branch_ref
    result_branch_name = branch_name
    created_new_branch = False
    if mode == "new_branch":
        new_branch = _validate_branch_name(op.get("new_branch_name") or "")
        new_ref = f"refs/heads/{new_branch}"
        exists = _run_git(tr, repo_path, ["show-ref", "--verify", "--quiet", new_ref], allow_fail=True)
        if exists.code == 0:
            raise ToolboxError("BRANCH_ALREADY_EXISTS", f"分支「{new_branch}」已存在", status_code=409, tool_id=TOOL_ID)
        zero_sha = "0" * 40
        updated = _run_git(tr, repo_path, ["update-ref", new_ref, new_tip, zero_sha], allow_fail=True)
        if updated.code != 0:
            raise ToolboxError("BRANCH_CHANGED", "创建分支失败：分支名冲突或仓库已变化", status_code=409, tool_id=TOOL_ID)
        result_branch_ref = new_ref
        result_branch_name = new_branch
        created_new_branch = True
    else:
        updated = _run_git(tr, repo_path, ["update-ref", branch_ref, new_tip, op["expected_tip_sha"]], allow_fail=True)
        if updated.code != 0:
            raise ToolboxError("BRANCH_CHANGED", "提交时目标分支已被更新，请刷新后重试", status_code=409, tool_id=TOOL_ID)
        if is_current_branch:
            _run_git(tr, repo_path, ["reset", "--hard", new_tip])
    pushed = False
    push_error: str | None = None
    if bool(op.get("push")) and mode == "overwrite":
        upstream = _run_git(
            tr,
            repo_path,
            ["for-each-ref", "--format=%(upstream:remotename)%1f%(upstream:remoteref)", branch_ref],
            allow_fail=True,
        )
        fields = upstream.out.strip().split("\x1f") if upstream.code == 0 else []
        if len(fields) >= 2 and fields[0] and fields[1]:
            remote_name, remote_ref = fields[0], fields[1]
            ancestor = _run_git(
                tr,
                repo_path,
                ["merge-base", "--is-ancestor", op["expected_tip_sha"], new_tip],
                allow_fail=True,
            )
            rewritten = ancestor.code != 0
            push_args = ["push"]
            if rewritten:
                if not bool(op.get("force_push_confirmed")):
                    push_error = "覆盖历史后推送需要确认使用 --force-with-lease"
                else:
                    push_args.append("--force-with-lease")
            if push_error is None:
                push_args += [remote_name, f"{branch_ref}:{remote_ref}"]
                with _deploy_key_file(tr, user, repo["deploy_key_id"]) as key_path:
                    push_result = _run_git(
                        tr,
                        repo_path,
                        push_args,
                        timeout=NETWORK_TIMEOUT,
                        key_path=key_path,
                        allow_fail=True,
                    )
                if push_result.code == 0:
                    pushed = True
                else:
                    push_error = _sanitize((push_result.err or push_result.out).strip() or "推送到远端失败")
        else:
            push_error = "目标分支未设置跟踪分支"
    return {
        "branchRef": result_branch_ref,
        "branchName": result_branch_name,
        "newTip": new_tip,
        "createdNewBranch": created_new_branch,
        "pushed": pushed,
        "pushError": push_error,
    }


def _finalize_cherry_pick_op(tr: Any, user: User, repo: dict[str, Any], op: dict[str, Any]) -> dict[str, Any]:
    repo_id = repo["id"]
    repo_path = repo["repo_path"]
    work_path = op["worktree_dir"]
    mode = op["mode"]
    branch_ref = op["target_branch_ref"]
    branch_name = op["target_branch_name"]
    new_tip = _run_git(tr, work_path, ["rev-parse", "HEAD"]).out.strip()
    is_current_branch = False
    if mode == "overwrite":
        main_status = _get_status(tr, repo_path)
        is_current_branch = not main_status["detached"] and main_status["branch"] == branch_name
        if is_current_branch and not main_status["clean"]:
            raise ToolboxError(
                "DIRTY_WORKTREE",
                "当前工作区有未提交修改，无法同步目标分支，请清理后重试",
                status_code=400,
                tool_id=TOOL_ID,
            )
        tip_now = _run_git(tr, repo_path, ["rev-parse", f"refs/heads/{branch_name}"], allow_fail=True)
        if tip_now.code != 0 or tip_now.out.strip() != op["expected_tip_sha"]:
            raise ToolboxError("BRANCH_CHANGED", "提交时目标分支已被更新，请刷新后重试", status_code=409, tool_id=TOOL_ID)
    else:
        new_branch = _validate_branch_name(op.get("new_branch_name") or "")
        exists = _run_git(tr, repo_path, ["show-ref", "--verify", "--quiet", f"refs/heads/{new_branch}"], allow_fail=True)
        if exists.code == 0:
            raise ToolboxError("BRANCH_ALREADY_EXISTS", f"分支「{new_branch}」已存在", status_code=409, tool_id=TOOL_ID)
    _cleanup_worktree(tr, repo_path, work_path)
    result = _apply_cherry_pick_result(tr, user, repo, op, new_tip=new_tip, is_current_branch=is_current_branch)
    _delete_cherry_pick_op(user.id, repo_id)
    operation = _operation_payload(tr, repo_path)
    return {
        "status": "completed",
        "operation": _strip_operation(operation),
        "result": result,
    }


def apply_cherry_pick(
    user: User,
    repo_id: str,
    *,
    anchor_commit: str,
    commits: list[str],
    target_branch_ref: str = "",
    expected_branch_tip_sha: str = "",
    keep_descendants: bool = False,
    squash: bool = False,
    squash_mode: str = "",
    squash_message: str = "",
    mode: str = "new_branch",
    new_branch_name: str = "",
    push: bool = False,
    confirmed_overwrite: bool = False,
    confirmed_force_push: bool = False,
) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    if mode not in {"new_branch", "overwrite"}:
        raise ToolboxError("INVALID_MODE", "提交方式不合法", status_code=400, tool_id=TOOL_ID)
    if not commits or len(commits) > MAX_CHERRY_PICK_COMMITS:
        raise ToolboxError("INVALID_INPUT", f"请选择 1-{MAX_CHERRY_PICK_COMMITS} 个提交", status_code=400, tool_id=TOOL_ID)
    raw_commits: list[str] = []
    for item in commits:
        value = (item or "").strip()
        if not _SHA_RE.fullmatch(value):
            raise ToolboxError("INVALID_REF", "Cherry-pick 提交哈希不合法", status_code=400, tool_id=TOOL_ID)
        raw_commits.append(value)
    if len({value.lower() for value in raw_commits}) != len(raw_commits):
        raise ToolboxError("INVALID_INPUT", "提交列表中不能包含重复提交", status_code=400, tool_id=TOOL_ID)
    anchor_raw = (anchor_commit or "").strip()
    if not _SHA_RE.fullmatch(anchor_raw):
        raise ToolboxError("INVALID_REF", "基准提交哈希不合法", status_code=400, tool_id=TOOL_ID)
    if anchor_raw.lower() not in {value.lower() for value in raw_commits}:
        raise ToolboxError("INVALID_INPUT", "当前提交必须保留在待应用提交列表中", status_code=400, tool_id=TOOL_ID)
    effective_squash_mode = (squash_mode or ("include" if squash else "none")).strip()
    if effective_squash_mode not in {"none", "include", "exclude"}:
        raise ToolboxError("INVALID_INPUT", "合并方式不合法", status_code=400, tool_id=TOOL_ID)
    if effective_squash_mode != "none":
        if len(raw_commits) < 2:
            raise ToolboxError("INVALID_INPUT", "至少选择两个提交才能合并为一个提交", status_code=400, tool_id=TOOL_ID)
        squash_message = (squash_message or "").strip()
        if not squash_message:
            raise ToolboxError("INVALID_INPUT", "请输入合并后的提交信息", status_code=400, tool_id=TOOL_ID)
        if len(squash_message) > 5000:
            raise ToolboxError("INVALID_INPUT", "合并提交信息过长", status_code=400, tool_id=TOOL_ID)
    else:
        squash_message = ""
    branch_ref = (target_branch_ref or "").strip()
    branch = ""
    if branch_ref:
        if not branch_ref.startswith("refs/heads/"):
            raise ToolboxError("INVALID_BRANCH", "目标分支引用不合法", status_code=400, tool_id=TOOL_ID)
        branch = _validate_branch_name(branch_ref[len("refs/heads/"):])
        branch_ref = f"refs/heads/{branch}"
    expected_tip = (expected_branch_tip_sha or "").strip()
    if mode == "new_branch":
        new_branch = _validate_branch_name(new_branch_name)
        if push:
            raise ToolboxError("INVALID_INPUT", "新分支暂不支持自动推送", status_code=400, tool_id=TOOL_ID)
        if branch_ref and not expected_tip:
            expected_tip = ""
    else:
        if not branch_ref:
            raise ToolboxError("INVALID_BRANCH", "覆盖模式需要指定目标分支", status_code=400, tool_id=TOOL_ID)
        if not confirmed_overwrite:
            raise ToolboxError("CONFIRMATION_REQUIRED", "覆盖原分支需要二次确认", status_code=400, tool_id=TOOL_ID)
    audit_operation = "cherry-pick-apply"
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, audit_operation) as audit:
        with _transport(user, repo["server_id"]) as tr:
            repo_path = repo["repo_path"]
            if _operation_kind(tr, repo_path) != "none":
                raise ToolboxError("REPO_BUSY", "当前仓库有进行中的 Git 操作，请先完成或中止", status_code=409, tool_id=TOOL_ID)
            resolved_commits: list[str] = []
            resolved_labels: dict[str, str] = {}
            for value in raw_commits:
                full_sha, label = _resolve_cherry_pick_commit(tr, repo_path, value)
                if full_sha in resolved_commits:
                    raise ToolboxError("INVALID_INPUT", "提交列表中不能包含重复提交", status_code=400, tool_id=TOOL_ID)
                resolved_commits.append(full_sha)
                resolved_labels[full_sha] = label
            anchor_sha, anchor_label = _resolve_cherry_pick_commit(tr, repo_path, anchor_raw)
            if anchor_sha not in resolved_commits:
                raise ToolboxError("INVALID_INPUT", "当前提交必须保留在待应用提交列表中", status_code=400, tool_id=TOOL_ID)
            anchor_parent_result = _run_git(tr, repo_path, ["rev-parse", "--verify", f"{anchor_sha}^"], allow_fail=True)
            parent_sha = anchor_parent_result.out.strip() if anchor_parent_result.code == 0 else ""
            descendants = 0
            tip_sha = ""
            if branch_ref:
                tip_result = _run_git(tr, repo_path, ["rev-parse", f"refs/heads/{branch}"], allow_fail=True)
                if tip_result.code != 0:
                    raise ToolboxError("BRANCH_NOT_FOUND", f"分支「{branch}」不存在", status_code=404, tool_id=TOOL_ID)
                tip_sha = tip_result.out.strip()
                if not expected_tip or not (tip_sha.startswith(expected_tip) or expected_tip.startswith(tip_sha)):
                    raise ToolboxError("BRANCH_CHANGED", "目标分支的最新提交已发生变化，请刷新后重试", status_code=409, tool_id=TOOL_ID)
                expected_tip = tip_sha
                ancestor = _run_git(tr, repo_path, ["merge-base", "--is-ancestor", anchor_sha, tip_sha], allow_fail=True)
                if ancestor.code != 0:
                    raise ToolboxError("COMMIT_NOT_ON_BRANCH", "当前提交不属于目标分支历史", status_code=400, tool_id=TOOL_ID)
                if tip_sha != anchor_sha:
                    count_result = _run_git(tr, repo_path, ["rev-list", "--count", f"{anchor_sha}..{tip_sha}"], allow_fail=True)
                    descendants = int(count_result.out.strip()) if count_result.code == 0 and count_result.out.strip().isdigit() else 0
                    if descendants > MAX_REBASE_COMMITS:
                        raise ToolboxError(
                            "CHERRY_PICK_RANGE_TOO_LARGE",
                            f"后续提交超过 {MAX_REBASE_COMMITS} 个，无法在当前操作中重放",
                            status_code=400,
                            tool_id=TOOL_ID,
                        )
            elif keep_descendants:
                raise ToolboxError("INVALID_INPUT", "未指定目标分支时不能保留后续提交", status_code=400, tool_id=TOOL_ID)
            if descendants > 0 and not keep_descendants and mode == "overwrite":
                raise ToolboxError(
                    "INVALID_MODE",
                    "不保留后续提交时只能创建新分支，避免丢失原分支后续提交",
                    status_code=400,
                    tool_id=TOOL_ID,
                )
            if effective_squash_mode == "exclude" and resolved_commits[0] != anchor_sha:
                raise ToolboxError(
                    "INVALID_INPUT",
                    "合并（不含当前提交）时，当前提交必须位于提交列表第一位",
                    status_code=400,
                    tool_id=TOOL_ID,
                )
            preserve_anchor = resolved_commits[0] == anchor_sha and effective_squash_mode != "include"
            if not preserve_anchor and not parent_sha:
                raise ToolboxError(
                    "INVALID_INPUT",
                    "根提交不支持调整顺序、替换或合并；请保留在当前提交之后追加",
                    status_code=400,
                    tool_id=TOOL_ID,
                )
            base_sha = anchor_sha if preserve_anchor else parent_sha
            pending = resolved_commits[1:] if preserve_anchor else list(resolved_commits)
            if not pending:
                raise ToolboxError("NO_CHANGES", "请至少添加一个要 cherry-pick 的提交", status_code=400, tool_id=TOOL_ID)
            if mode == "new_branch":
                exists = _run_git(tr, repo_path, ["show-ref", "--verify", "--quiet", f"refs/heads/{new_branch}"], allow_fail=True)
                if exists.code == 0:
                    raise ToolboxError("BRANCH_ALREADY_EXISTS", f"分支「{new_branch}」已存在", status_code=409, tool_id=TOOL_ID)
            tipped = bool(branch_ref) and descendants == 0
            expect_rewritten = not (tipped and preserve_anchor)
            if mode == "overwrite" and push and expect_rewritten and not confirmed_force_push:
                raise ToolboxError(
                    "FORCE_PUSH_CONFIRMATION_REQUIRED",
                    "覆盖历史后推送需要使用 --force-with-lease 并二次确认",
                    status_code=400,
                    tool_id=TOOL_ID,
                )
            status_main = _get_status(tr, repo_path)
            if mode == "overwrite":
                target_is_current = not status_main["detached"] and status_main["branch"] == branch
                if target_is_current and not status_main["clean"]:
                    raise ToolboxError(
                        "DIRTY_WORKTREE",
                        "当前工作区有未提交修改，请先清理后再覆盖当前分支",
                        status_code=400,
                        tool_id=TOOL_ID,
                    )
            worktree_dir = f"/tmp/{TEMP_PREFIX}wt_{uuid.uuid4().hex}"
            add_result = _run_git(
                tr,
                repo_path,
                ["worktree", "add", "--detach", "--", worktree_dir, base_sha],
                allow_fail=True,
            )
            if add_result.code != 0:
                raise _git_error(add_result)
            op_values: dict[str, Any] = {
                "target_branch_ref": branch_ref,
                "target_branch_name": branch,
                "anchor_sha": anchor_sha,
                "anchor_label": anchor_label,
                "expected_tip_sha": expected_tip,
                "commits_json": json.dumps(resolved_commits),
                "pending_json": json.dumps(pending),
                "descendant_count": descendants,
                "squash": 1 if effective_squash_mode == "include" else 2 if effective_squash_mode == "exclude" else 0,
                "squash_message": squash_message,
                "keep_descendants": bool(keep_descendants),
                "phase": "pick",
                "current_index": 0,
                "base_sha": base_sha,
                "worktree_dir": worktree_dir,
                "mode": mode,
                "new_branch_name": new_branch_name if mode == "new_branch" else "",
                "push": bool(push),
                "force_push_confirmed": bool(confirmed_force_push),
                "rewritten": bool(expect_rewritten),
                "resolved_files_json": "[]",
                "resolved_history_json": "{}",
                "resolved_file_meta_json": "{}",
                "resolved_history_meta_json": "{}",
                "conflict_restore_json": "{}",
            }
            _save_cherry_pick_op(user.id, repo_id, op_values)
            try:
                result = _run_cherry_pick_pending(tr, user, repo, op_values)
            except Exception:
                _cleanup_worktree(tr, repo_path, worktree_dir)
                _delete_cherry_pick_op(user.id, repo_id)
                raise
            if result["status"] == "paused":
                audit["summary"] = f"{branch or new_branch_name} paused ({len(resolved_commits)} commits)"
            else:
                final = result.get("result") or {}
                audit["summary"] = (
                    f"{final.get('branchName', branch or new_branch_name)} "
                    f"cherry-pick {len(resolved_commits)} commits -> {str(final.get('newTip', ''))[:10]}"
                )
            return result


def _continue_cherry_pick_operation(
    user: User,
    repo: dict[str, Any],
    op: dict[str, Any],
    action: str,
) -> dict[str, Any]:
    repo_id = repo["id"]
    repo_path = repo["repo_path"]
    work_path = op["worktree_dir"]
    with _repo_lock(user.id, repo_id, allow_cherry_pick=True), _audited(user, repo_id, f"cherry-pick-{action}") as audit:
        with _transport(user, repo["server_id"]) as tr:
            phase = str(op.get("phase") or "pick")
            if action == "abort":
                if phase == "replay":
                    _run_git(tr, work_path, ["rebase", "--abort"], allow_fail=True)
                else:
                    _run_git(tr, work_path, ["cherry-pick", "--abort"], allow_fail=True)
                _cleanup_worktree(tr, repo_path, work_path)
                _delete_cherry_pick_op(user.id, repo_id)
                operation = _operation_payload(tr, repo_path)
                audit["summary"] = f"abort {op.get('target_branch_name') or op.get('new_branch_name') or ''}"
                return {
                    "status": "done",
                    "aborted": True,
                    "operation": _strip_operation(operation),
                    "output": "已中止 Cherry-pick 操作。",
                }
            if action == "continue":
                pre_status = _get_status(tr, work_path)
                if any(item["conflicted"] for item in pre_status["files"]):
                    raise ToolboxError("GIT_CONFLICT", "仍有未解决的冲突文件，请全部标记为已解决后再继续", status_code=400, tool_id=TOOL_ID)
            try:
                if phase == "replay":
                    args = ["rebase", "--continue" if action == "continue" else "--skip"]
                    result = _run_git(
                        tr,
                        work_path,
                        args,
                        timeout=NETWORK_TIMEOUT,
                        env={"GIT_EDITOR": "true", "GIT_SEQUENCE_EDITOR": "true"},
                        allow_fail=True,
                    )
                    kind = _operation_kind(tr, work_path)
                    if kind == "rebase":
                        replay_status = _get_status(tr, work_path)
                        if any(item["conflicted"] for item in replay_status["files"]):
                            op["resolved_files_json"] = "[]"
                            op["resolved_file_meta_json"] = "{}"
                            op["conflict_restore_json"] = "{}"
                        _save_cherry_pick_op(user.id, repo_id, op)
                        operation = _cherry_pick_operation_payload(tr, op)
                        return {
                            "status": "paused",
                            "operation": _strip_operation(operation),
                            "output": (result.out or result.err).strip()[:1000],
                        }
                    if result.code != 0:
                        raise _git_error(result)
                    result_data = _finalize_cherry_pick_op(tr, user, repo, op)
                    audit["summary"] = f"{action} replay {op.get('target_branch_name') or ''}"
                    return result_data
                args = ["cherry-pick", "--continue" if action == "continue" else "--skip"]
                result = _run_git(tr, work_path, args, env={"GIT_EDITOR": "true"}, allow_fail=True)
                kind = _operation_kind(tr, work_path)
                if kind == "cherry-pick":
                    _save_cherry_pick_op(user.id, repo_id, op)
                    operation = _cherry_pick_operation_payload(tr, op)
                    return {
                        "status": "paused",
                        "operation": _strip_operation(operation),
                        "output": (result.out or result.err).strip()[:1000],
                    }
                if result.code != 0:
                    raise _git_error(result)
                pending = json.loads(op.get("pending_json") or "[]")
                op["current_index"] = min(int(op.get("current_index") or 0) + 1, len(pending))
                op["phase"] = "pick"
                _save_cherry_pick_op(user.id, repo_id, op)
                result_data = _run_cherry_pick_pending(tr, user, repo, op)
                audit["summary"] = f"{action} {op.get('target_branch_name') or op.get('new_branch_name') or ''}"
                return result_data
            except Exception:
                _cleanup_worktree(tr, repo_path, work_path)
                _delete_cherry_pick_op(user.id, repo_id)
                raise


def get_rebase_plan(user: User, repo_id: str, *, base_ref: str, head_ref: str = "HEAD") -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    base = _validate_ref(base_ref, field="baseRef")
    head = _validate_ref(head_ref or "HEAD", field="headRef")
    with _transport(user, repo["server_id"]) as tr:
        base_sha = _run_git(tr, repo["repo_path"], ["rev-parse", "--verify", f"{base}^{{commit}}"], allow_fail=True)
        head_sha = _run_git(tr, repo["repo_path"], ["rev-parse", "--verify", f"{head}^{{commit}}"], allow_fail=True)
        if base_sha.code != 0 or head_sha.code != 0:
            raise ToolboxError("INVALID_REF", "基准或目标引用不存在", status_code=400, tool_id=TOOL_ID)
        anc = _run_git(tr, repo["repo_path"], ["merge-base", "--is-ancestor", base_sha.out.strip(), head_sha.out.strip()], allow_fail=True)
        if anc.code != 0:
            raise ToolboxError("INVALID_REBASE_RANGE", "基准提交不是目标分支的祖先", status_code=400, tool_id=TOOL_ID)
        result = _run_git(
            tr,
            repo["repo_path"],
            ["log", "--reverse", "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e", f"{base_sha.out.strip()}..{head_sha.out.strip()}"],
        )
    commits = []
    for record in result.out.split("\x1e"):
        record = record.strip("\n")
        if not record:
            continue
        parts = record.split("\x1f")
        if len(parts) >= 5:
            commits.append(
                {
                    "sha": parts[0],
                    "shortSha": parts[1],
                    "author": parts[2],
                    "date": parts[3],
                    "subject": parts[4],
                }
            )
    if not commits:
        raise ToolboxError("EMPTY_REBASE_RANGE", "该范围内没有可 rebase 的提交", status_code=400, tool_id=TOOL_ID)
    if len(commits) > MAX_REBASE_COMMITS:
        raise ToolboxError("REBASE_RANGE_TOO_LARGE", f"一次最多交互式 rebase {MAX_REBASE_COMMITS} 个提交", status_code=400, tool_id=TOOL_ID)
    return {"baseRef": base, "headRef": head, "baseSha": base_sha.out.strip(), "headSha": head_sha.out.strip(), "commits": commits}


def get_rebase_plan_state(user: User, repo_id: str) -> dict[str, Any] | None:
    init_database(user.id)
    with user_tool_connection_context(user.id, TOOL_ID) as conn:
        row = conn.execute("SELECT * FROM git_rebase_plans WHERE repo_id=? AND status='active'", (repo_id,)).fetchone()
    if row is None:
        return None
    import json

    try:
        todo = json.loads(row["todo_json"])
    except Exception:
        todo = []
    return {
        "repoId": row["repo_id"],
        "baseRef": row["base_ref"],
        "headRef": row["head_ref"],
        "originalHead": row["original_head"],
        "todo": todo,
        "status": row["status"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _save_rebase_plan(user: User, repo: dict[str, Any], *, base_ref: str, head_ref: str, original_head: str, todo: list[dict[str, Any]]) -> None:
    import json

    now = _now()
    with user_tool_connection_context(user.id, TOOL_ID) as conn:
        conn.execute(
            """INSERT INTO git_rebase_plans(repo_id, base_ref, head_ref, original_head, todo_json, status, created_at, updated_at)
               VALUES(?,?,?,?,?,?,?,?)
               ON CONFLICT(repo_id) DO UPDATE SET
                 base_ref=excluded.base_ref, head_ref=excluded.head_ref, original_head=excluded.original_head,
                 todo_json=excluded.todo_json, status='active', updated_at=excluded.updated_at""",
            (repo["id"], base_ref, head_ref, original_head, json.dumps(todo, ensure_ascii=False), "active", now, now),
        )


def _clear_rebase_plan(user_id: str, repo_id: str) -> None:
    with user_tool_connection_context(user_id, TOOL_ID) as conn:
        conn.execute("DELETE FROM git_rebase_plans WHERE repo_id=?", (repo_id,))


def start_interactive_rebase(
    user: User,
    repo_id: str,
    *,
    base_ref: str,
    head_ref: str = "HEAD",
    todo: list[dict[str, Any]],
) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    base = _validate_ref(base_ref, field="baseRef")
    head = _validate_ref(head_ref or "HEAD", field="headRef")
    plan = get_rebase_plan(user, repo_id, base_ref=base, head_ref=head)
    valid_shas = {item["sha"]: item for item in plan["commits"]}
    if not todo:
        raise ToolboxError("INVALID_REBASE_PLAN", "Rebase 计划不能为空", status_code=400, tool_id=TOOL_ID)
    normalized_todo: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in todo:
        sha = str(item.get("sha") or "").strip()
        action = str(item.get("action") or "pick").strip()
        if sha not in valid_shas or sha in seen:
            raise ToolboxError("INVALID_REBASE_PLAN", "Rebase 计划包含无效或重复的提交", status_code=400, tool_id=TOOL_ID)
        if action not in {"pick", "reword", "edit", "squash", "fixup", "drop"}:
            raise ToolboxError("INVALID_REBASE_PLAN", f"不支持的 Rebase 动作：{action}", status_code=400, tool_id=TOOL_ID)
        message = str(item.get("message") or "")
        if action == "reword" and not message.strip():
            raise ToolboxError("INVALID_REBASE_PLAN", "reword 需要填写新的提交信息", status_code=400, tool_id=TOOL_ID)
        if len(message) > 5000:
            raise ToolboxError("INVALID_REBASE_PLAN", "提交信息过长", status_code=400, tool_id=TOOL_ID)
        seen.add(sha)
        normalized_todo.append({"sha": sha, "action": action, "message": message})
    if seen != set(valid_shas):
        raise ToolboxError("INVALID_REBASE_PLAN", "Rebase 计划必须包含范围内的全部提交", status_code=400, tool_id=TOOL_ID)
    if all(item["action"] == "drop" for item in normalized_todo):
        raise ToolboxError("INVALID_REBASE_PLAN", "不能丢弃全部提交", status_code=400, tool_id=TOOL_ID)
    if normalized_todo[0]["action"] in {"squash", "fixup"}:
        raise ToolboxError("INVALID_REBASE_PLAN", "第一个提交不能是 squash 或 fixup", status_code=400, tool_id=TOOL_ID)

    with _repo_lock(user.id, repo_id), _audited(user, repo_id, "rebase") as audit:
        with _transport(user, repo["server_id"]) as tr:
            operation_before = _operation_kind(tr, repo["repo_path"])
            if operation_before != "none":
                raise ToolboxError("OPERATION_IN_PROGRESS", f"当前存在未完成的 {operation_before} 操作", status_code=409, tool_id=TOOL_ID)
            current_head = _run_git(tr, repo["repo_path"], ["rev-parse", "HEAD"], allow_fail=True)
            if current_head.code != 0 or current_head.out.strip() != plan["headSha"]:
                raise ToolboxError("HEAD_MISMATCH", "请先切换到要 rebase 的目标分支", status_code=400, tool_id=TOOL_ID)
            temp_dir = f"/tmp/{TEMP_PREFIX}{uuid.uuid4().hex}"
            mkdir = _run_shell(tr, f"mkdir -p -- {_q(temp_dir)}")
            if mkdir.code != 0:
                raise ToolboxError("REBASE_FAILED", "无法创建临时目录", status_code=502, tool_id=TOOL_ID)
            todo_path = posixpath.join(temp_dir, "todo")
            lines: list[str] = []
            message_files: list[str] = []
            for index, item in enumerate(normalized_todo):
                action = item["action"]
                sha = item["sha"]
                if action == "drop":
                    lines.append(f"drop {sha}")
                    continue
                if action == "reword":
                    lines.append(f"pick {sha}")
                    message_path = posixpath.join(temp_dir, f"msg-{index}")
                    _write_remote_file(tr, message_path, item["message"].rstrip("\n") + "\n", mode=0o600)
                    message_files.append(message_path)
                    lines.append(f"exec git -C {_q(repo['repo_path'])} commit --amend -F {_q(message_path)}")
                    continue
                if action == "squash":
                    lines.append(f"squash {sha}")
                    if item["message"].strip():
                        message_path = posixpath.join(temp_dir, f"msg-{index}")
                        _write_remote_file(tr, message_path, item["message"].rstrip("\n") + "\n", mode=0o600)
                        message_files.append(message_path)
                        lines.append(f"exec git -C {_q(repo['repo_path'])} commit --amend -F {_q(message_path)}")
                    continue
                lines.append(f"{action} {sha}")
            _write_remote_file(tr, todo_path, "\n".join(lines) + "\n", mode=0o600)
            env = {
                "GIT_SEQUENCE_EDITOR": f"cp {_q(todo_path)}",
                "GIT_EDITOR": "true",
            }
            result = _run_git(
                tr,
                repo["repo_path"],
                ["rebase", "-i", base],
                timeout=NETWORK_TIMEOUT,
                env=env,
                allow_fail=True,
            )
            _run_shell(tr, f"rm -rf -- {_q(temp_dir)}")
            operation = _operation_payload(tr, repo["repo_path"])
            if operation["kind"] == "rebase":
                _save_rebase_plan(
                    user,
                    repo,
                    base_ref=base,
                    head_ref=head,
                    original_head=plan["headSha"],
                    todo=normalized_todo,
                )
                status_value = "paused"
            elif result.code != 0:
                _clear_rebase_plan(user.id, repo_id)
                raise _git_error(result)
            else:
                _clear_rebase_plan(user.id, repo_id)
                status_value = "ok"
            audit["summary"] = f"{base}..{head} ({len(normalized_todo)} commits)"
    return {
        "status": status_value,
        "operation": {key: value for key, value in operation.items() if key != "status"},
        "rebasePlan": get_rebase_plan_state(user, repo_id),
        "output": (result.out or result.err).strip()[:1000],
    }


def get_operation_state(user: User, repo_id: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    active_op = _active_commit_edit_op(user.id, repo_id)
    active_cp = None if active_op else _active_cherry_pick_op(user.id, repo_id)
    with _transport(user, repo["server_id"]) as tr:
        if active_op:
            operation = _commit_edit_operation_payload(tr, active_op)
        elif active_cp:
            operation = _cherry_pick_operation_payload(tr, active_cp)
        else:
            operation = _operation_payload(tr, repo["repo_path"])
    return {**_strip_operation(operation), "rebasePlan": get_rebase_plan_state(user, repo_id)}


def continue_operation(user: User, repo_id: str, action: str) -> dict[str, Any]:
    if action not in {"continue", "skip", "abort"}:
        raise ToolboxError("INVALID_ACTION", "不支持的操作", status_code=400, tool_id=TOOL_ID)
    repo = _require_repo(user, repo_id)
    active_op = _active_commit_edit_op(user.id, repo_id)
    if active_op is not None:
        return _continue_commit_edit(user, repo, active_op, action)
    active_cp = _active_cherry_pick_op(user.id, repo_id)
    if active_cp is not None:
        return _continue_cherry_pick_operation(user, repo, active_cp, action)
    with _repo_lock(user.id, repo_id), _audited(user, repo_id, f"operation-{action}") as audit:
        with _transport(user, repo["server_id"]) as tr:
            kind = _operation_kind(tr, repo["repo_path"])
            if kind == "none":
                raise ToolboxError("NO_OPERATION", "当前没有进行中的 Git 操作", status_code=400, tool_id=TOOL_ID)
            if action == "continue":
                pre_status = _get_status(tr, repo["repo_path"])
                if any(item["conflicted"] for item in pre_status["files"]):
                    raise ToolboxError("GIT_CONFLICT", "仍有未解决的冲突文件，请全部标记为已解决后再继续", status_code=400, tool_id=TOOL_ID)
            if kind == "rebase":
                args = ["rebase", f"--{action}"]
                env = {"GIT_EDITOR": "true", "GIT_SEQUENCE_EDITOR": "true"}
            elif kind == "merge":
                if action == "continue":
                    args = ["merge", "--continue"]
                elif action == "skip":
                    args = ["merge", "--abort"]
                else:
                    args = ["merge", "--abort"]
                env = {"GIT_EDITOR": "true"}
            else:
                args = [kind, f"--{action}"]
                env = {"GIT_EDITOR": "true"}
            result = _run_git(tr, repo["repo_path"], args, timeout=NETWORK_TIMEOUT, env=env, allow_fail=True)
            operation = _operation_payload(tr, repo["repo_path"])
            if action == "abort" or kind == "merge" and action == "skip":
                if result.code != 0 and operation["kind"] == kind:
                    raise _git_error(result)
                if operation["kind"] == "none":
                    _clear_rebase_plan(user.id, repo_id)
            elif operation["kind"] == kind:
                if result.code != 0:
                    # Still paused due to conflicts or edit stop; surface message
                    # as conflict state unless the failure is fatal.
                    if operation["conflicts"]:
                        pass
                    else:
                        raise _git_error(result)
            else:
                if result.code != 0:
                    raise _git_error(result)
                _clear_rebase_plan(user.id, repo_id)
            audit["summary"] = f"{kind} {action}"
            status = operation["status"]
            payload = {
                "status": "paused" if operation["kind"] != "none" else "done",
                "operation": {key: value for key, value in operation.items() if key != "status"},
                "rebasePlan": get_rebase_plan_state(user, repo_id),
                "output": (result.out or result.err).strip()[:1000],
            }
    return payload


def get_conflict_file(user: User, repo_id: str, path: str, *, strategy: str = "") -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    rel_path = _safe_rel_path(path)
    if strategy and strategy not in {"ours", "theirs", "both"}:
        raise ToolboxError("INVALID_STRATEGY", "冲突预览策略不合法", status_code=400, tool_id=TOOL_ID)
    active_op = _active_commit_edit_op(user.id, repo_id)
    active_cp = None if active_op else _active_cherry_pick_op(user.id, repo_id)
    work_path = active_op["worktree_dir"] if active_op else active_cp["worktree_dir"] if active_cp else repo["repo_path"]
    with _transport(user, repo["server_id"]) as tr:
        status = _get_status(tr, work_path)
        conflicted = any(item["path"] == rel_path and item["conflicted"] for item in status["files"])
        if strategy:
            if not conflicted:
                raise ToolboxError("NOT_CONFLICTED", "该文件当前不是冲突文件", status_code=400, tool_id=TOOL_ID)
            if strategy in {"ours", "theirs"}:
                stage = "2" if strategy == "ours" else "3"
                preview = _run_git(tr, work_path, ["show", f":{stage}:{rel_path}"], allow_fail=True)
                if preview.code != 0:
                    raise ToolboxError("PREVIEW_UNAVAILABLE", "无法预览该解决策略，请手动编辑冲突内容", status_code=400, tool_id=TOOL_ID)
                content = preview.out
            else:
                ours = _run_git(tr, work_path, ["show", f":2:{rel_path}"], allow_fail=True)
                theirs = _run_git(tr, work_path, ["show", f":3:{rel_path}"], allow_fail=True)
                if ours.code != 0 or theirs.code != 0:
                    raise ToolboxError("PREVIEW_UNAVAILABLE", "无法预览双方合并内容，请手动编辑冲突内容", status_code=400, tool_id=TOOL_ID)
                content = ours.out
                if content and not content.endswith("\n"):
                    content += "\n"
                content += theirs.out
            binary = "\x00" in content[:4096]
            return {
                "path": rel_path,
                "content": "" if binary else content,
                "binary": binary,
                "previewStrategy": strategy,
            }
        if conflicted:
            data = _read_remote_file(tr, _remote_path(work_path, rel_path))
            content = data.decode("utf-8", errors="replace")
            binary = b"\x00" in data[:8192]
            return {"path": rel_path, "content": "" if binary else content, "binary": binary, "resolved": False}
        if active_cp and rel_path in _load_resolved_files(active_cp):
            data = _read_remote_file(tr, _remote_path(work_path, rel_path))
            content = data.decode("utf-8", errors="replace")
            binary = b"\x00" in data[:8192]
            return {"path": rel_path, "content": "" if binary else content, "binary": binary, "resolved": True}
        raise ToolboxError("NOT_CONFLICTED", "该文件当前不是冲突文件", status_code=400, tool_id=TOOL_ID)


def resolve_conflict(user: User, repo_id: str, path: str, *, strategy: str, content: str = "") -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    rel_path = _safe_rel_path(path)
    if strategy not in {"ours", "theirs", "both", "manual"}:
        raise ToolboxError("INVALID_STRATEGY", "冲突解决策略不合法", status_code=400, tool_id=TOOL_ID)
    active_op = _active_commit_edit_op(user.id, repo_id)
    active_cp = None if active_op else _active_cherry_pick_op(user.id, repo_id)
    work_path = active_op["worktree_dir"] if active_op else active_cp["worktree_dir"] if active_cp else repo["repo_path"]
    with _repo_lock(user.id, repo_id, allow_commit_edit=True, allow_cherry_pick=True), _audited(user, repo_id, "resolve-conflict") as audit:
        with _transport(user, repo["server_id"]) as tr:
            status = _get_status(tr, work_path)
            if not any(item["path"] == rel_path and item["conflicted"] for item in status["files"]):
                raise ToolboxError("NOT_CONFLICTED", "该文件当前不是冲突文件", status_code=400, tool_id=TOOL_ID)
            if active_cp:
                restore_map = _load_json_dict(active_cp.get("conflict_restore_json"))
                if rel_path not in restore_map:
                    stages_result = _run_git(tr, work_path, ["ls-files", "-u", "-z", "--", rel_path], allow_fail=True)
                    stages: list[dict[str, Any]] = []
                    if stages_result.code == 0:
                        for entry in stages_result.out.split("\0"):
                            if not entry:
                                continue
                            meta, _, _ = entry.partition("\t")
                            bits = meta.split()
                            if len(bits) >= 3 and bits[2].isdigit():
                                stages.append({"mode": bits[0], "sha": bits[1], "stage": int(bits[2])})
                    try:
                        raw_data = _read_remote_file(tr, _remote_path(work_path, rel_path))
                        raw_binary = b"\x00" in raw_data[:8192]
                        raw_content = "" if raw_binary else raw_data.decode("utf-8", errors="replace")
                    except Exception:
                        raw_binary = True
                        raw_content = ""
                    restore_map[rel_path] = {"stages": stages, "content": raw_content, "binary": raw_binary}
                    active_cp["conflict_restore_json"] = json.dumps(restore_map)
            if strategy in {"ours", "theirs"}:
                _run_git(tr, work_path, ["checkout", f"--{strategy}", "--", rel_path])
                _run_git(tr, work_path, ["add", "--", rel_path])
            elif strategy == "both":
                ours = _run_git(tr, work_path, ["show", f":2:{rel_path}"], allow_fail=True)
                theirs = _run_git(tr, work_path, ["show", f":3:{rel_path}"], allow_fail=True)
                if ours.code != 0 or theirs.code != 0:
                    raise ToolboxError("BOTH_UNSUPPORTED", "无法读取双方内容，请使用手动编辑解决冲突", status_code=400, tool_id=TOOL_ID)
                combined = ours.out
                if combined and not combined.endswith("\n"):
                    combined += "\n"
                combined += theirs.out
                _write_remote_file(tr, _remote_path(work_path, rel_path), combined)
                _run_git(tr, work_path, ["add", "--", rel_path])
            else:
                if "\x00" in content:
                    raise ToolboxError("INVALID_FILE_CONTENT", "手动解决内容不能包含二进制数据", status_code=400, tool_id=TOOL_ID)
                if len(content.encode("utf-8")) > MAX_FILE_SIZE:
                    raise ToolboxError("FILE_TOO_LARGE", "内容超过大小限制", status_code=400, tool_id=TOOL_ID)
                if "<<<<<<<" in content and ">>>>>>>" in content and "=======" in content:
                    raise ToolboxError("UNRESOLVED_CONFLICT_MARKERS", "内容中仍包含冲突标记，请清理后再保存", status_code=400, tool_id=TOOL_ID)
                _write_remote_file(tr, _remote_path(work_path, rel_path), content)
                _run_git(tr, work_path, ["add", "--", rel_path])
            if active_cp:
                resolved = _load_resolved_files(active_cp)
                if rel_path not in resolved:
                    resolved.append(rel_path)
                active_cp["resolved_files_json"] = json.dumps(resolved)
                step_key, _ = _cherry_pick_current_step_key(tr, active_cp, work_path)
                if step_key:
                    history = _load_resolved_history(active_cp)
                    files = history.get(step_key, [])
                    if rel_path not in files:
                        files.append(rel_path)
                    history[step_key] = files
                    active_cp["resolved_history_json"] = json.dumps(history)
                snapshot = _load_json_dict(active_cp.get("conflict_restore_json")).get(rel_path)
                if isinstance(snapshot, dict) and not bool(snapshot.get("binary")):
                    raw_content = str(snapshot.get("content") or "")
                    try:
                        final_data = _read_remote_file(tr, _remote_path(work_path, rel_path))
                        final_binary = b"\x00" in final_data[:8192]
                        final_content = "" if final_binary else final_data.decode("utf-8", errors="replace")
                    except Exception:
                        final_binary = True
                        final_content = ""
                    ranges = [] if final_binary else _compute_resolved_line_ranges(raw_content, final_content)
                    meta_entry = {"ranges": ranges, "content": final_content, "binary": final_binary}
                    file_meta = _load_json_dict(active_cp.get("resolved_file_meta_json"))
                    file_meta[rel_path] = meta_entry
                    active_cp["resolved_file_meta_json"] = json.dumps(file_meta)
                    if step_key:
                        history_meta = _load_json_dict(active_cp.get("resolved_history_meta_json"))
                        step_meta = history_meta.get(step_key)
                        if not isinstance(step_meta, dict):
                            step_meta = {}
                        step_meta[rel_path] = meta_entry
                        history_meta[step_key] = step_meta
                        active_cp["resolved_history_meta_json"] = json.dumps(history_meta)
                _save_cherry_pick_op(user.id, repo_id, active_cp)
            if active_op:
                operation = _commit_edit_operation_payload(tr, active_op)
            elif active_cp:
                operation = _cherry_pick_operation_payload(tr, active_cp)
            else:
                operation = _operation_payload(tr, repo["repo_path"])
            audit["summary"] = f"{rel_path} ({strategy})"
    return {
        "operation": _strip_operation(operation),
        "status": operation["status"],
        "rebasePlan": get_rebase_plan_state(user, repo_id),
    }


def unresolve_conflict(user: User, repo_id: str, path: str) -> dict[str, Any]:
    repo = _require_repo(user, repo_id)
    rel_path = _safe_rel_path(path)
    active_op = _active_commit_edit_op(user.id, repo_id)
    if active_op is not None:
        raise ToolboxError("UNSUPPORTED_OPERATION", "仅 Cherry-pick 冲突支持还原冲突状态", status_code=400, tool_id=TOOL_ID)
    active_cp = _active_cherry_pick_op(user.id, repo_id)
    if active_cp is None:
        raise ToolboxError("NO_OPERATION", "当前没有进行中的 Cherry-pick 操作", status_code=400, tool_id=TOOL_ID)
    work_path = active_cp["worktree_dir"]
    with _repo_lock(user.id, repo_id, allow_cherry_pick=True), _audited(user, repo_id, "unresolve-conflict") as audit:
        with _transport(user, repo["server_id"]) as tr:
            resolved = _load_resolved_files(active_cp)
            if rel_path not in resolved:
                raise ToolboxError("NOT_RESOLVED", "该文件当前不是已解决状态", status_code=400, tool_id=TOOL_ID)
            restore_map = _load_json_dict(active_cp.get("conflict_restore_json"))
            snapshot = restore_map.get(rel_path)
            if not isinstance(snapshot, dict):
                raise ToolboxError("RESTORE_UNAVAILABLE", "缺少该文件的冲突快照，无法还原", status_code=400, tool_id=TOOL_ID)
            if bool(snapshot.get("binary")):
                raise ToolboxError("RESTORE_UNSUPPORTED", "二进制冲突文件不支持还原为冲突状态", status_code=400, tool_id=TOOL_ID)
            stages = snapshot.get("stages")
            if not isinstance(stages, list) or not stages:
                raise ToolboxError("RESTORE_UNAVAILABLE", "缺少冲突阶段信息，无法还原", status_code=400, tool_id=TOOL_ID)
            raw_content = str(snapshot.get("content") or "")
            stage_lines: list[str] = []
            for item in stages:
                if not isinstance(item, dict):
                    continue
                mode = str(item.get("mode") or "").strip()
                sha = str(item.get("sha") or "").strip()
                try:
                    stage_no = int(item.get("stage") or 0)
                except Exception:
                    stage_no = 0
                if not mode or not sha or stage_no not in {1, 2, 3}:
                    continue
                stage_lines.append(f"{mode} {sha} {stage_no}\t{rel_path}\n")
            if not stage_lines:
                raise ToolboxError("RESTORE_UNAVAILABLE", "冲突阶段信息不完整，无法还原", status_code=400, tool_id=TOOL_ID)
            _write_remote_file(tr, _remote_path(work_path, rel_path), raw_content)
            _run_git(tr, work_path, ["update-index", "--force-remove", "--", rel_path], allow_fail=True)
            temp_path = f"/tmp/{TEMP_PREFIX}idx_{uuid.uuid4().hex}"
            try:
                tr.write_bytes(temp_path, "".join(stage_lines).encode("utf-8"), 0o600)
                index_result = _run_shell(
                    tr,
                    f"git -C {_q(work_path)} update-index --index-info < {_q(temp_path)}",
                )
                if index_result.code != 0:
                    raise ToolboxError(
                        "RESTORE_FAILED",
                        _sanitize(index_result.err or index_result.out or "无法还原冲突状态"),
                        status_code=400,
                        tool_id=TOOL_ID,
                    )
            finally:
                try:
                    tr.remove_path(temp_path)
                except Exception:
                    pass
            after_status = _get_status(tr, work_path)
            if not any(item["path"] == rel_path and item["conflicted"] for item in after_status["files"]):
                raise ToolboxError("RESTORE_FAILED", "还原冲突状态失败，请重试", status_code=400, tool_id=TOOL_ID)
            resolved = [item for item in resolved if item != rel_path]
            active_cp["resolved_files_json"] = json.dumps(resolved)
            step_key, _ = _cherry_pick_current_step_key(tr, active_cp, work_path)
            if step_key:
                history = _load_resolved_history(active_cp)
                if step_key in history:
                    remaining = [item for item in history[step_key] if item != rel_path]
                    if remaining:
                        history[step_key] = remaining
                    else:
                        history.pop(step_key, None)
                    active_cp["resolved_history_json"] = json.dumps(history)
            file_meta = _load_json_dict(active_cp.get("resolved_file_meta_json"))
            if rel_path in file_meta:
                file_meta.pop(rel_path, None)
                active_cp["resolved_file_meta_json"] = json.dumps(file_meta)
            if step_key:
                history_meta = _load_json_dict(active_cp.get("resolved_history_meta_json"))
                step_meta = history_meta.get(step_key)
                if isinstance(step_meta, dict) and rel_path in step_meta:
                    step_meta.pop(rel_path, None)
                    if step_meta:
                        history_meta[step_key] = step_meta
                    else:
                        history_meta.pop(step_key, None)
                    active_cp["resolved_history_meta_json"] = json.dumps(history_meta)
            _save_cherry_pick_op(user.id, repo_id, active_cp)
            operation = _cherry_pick_operation_payload(tr, active_cp)
            audit["summary"] = rel_path
    return {
        "operation": _strip_operation(operation),
        "status": operation["status"],
        "rebasePlan": get_rebase_plan_state(user, repo_id),
    }


def get_cherry_pick_resolved_file(
    user: User,
    repo_id: str,
    *,
    step_key: str,
    path: str,
) -> dict[str, Any]:
    _require_repo(user, repo_id)
    rel_path = _safe_rel_path(path)
    key = (step_key or "").strip()
    if not key:
        raise ToolboxError("INVALID_INPUT", "缺少提交步骤标识", status_code=400, tool_id=TOOL_ID)
    active_cp = _active_cherry_pick_op(user.id, repo_id)
    if active_cp is None:
        raise ToolboxError("NO_OPERATION", "当前没有进行中的 Cherry-pick 操作", status_code=404, tool_id=TOOL_ID)
    history_meta = _load_json_dict(active_cp.get("resolved_history_meta_json"))
    step_meta = history_meta.get(key)
    entry = step_meta.get(rel_path) if isinstance(step_meta, dict) else None
    if not isinstance(entry, dict):
        raise ToolboxError("RESOLVED_FILE_NOT_FOUND", "没有找到该提交的已解决文件快照", status_code=404, tool_id=TOOL_ID)
    return {
        "path": rel_path,
        "content": "" if bool(entry.get("binary")) else str(entry.get("content") or ""),
        "ranges": entry.get("ranges") or [],
        "binary": bool(entry.get("binary")),
    }


# ============================================================
# Logs & preferences
# ============================================================


def list_logs(user: User, repo_id: str, *, page: int = 1, page_size: int = 30) -> dict[str, Any]:
    _require_repo(user, repo_id)
    page = max(1, int(page))
    page_size = max(1, min(100, int(page_size)))
    with user_tool_connection_context(user.id, TOOL_ID) as conn:
        rows = conn.execute(
            "SELECT * FROM git_operation_logs WHERE repo_id=? ORDER BY started_at DESC LIMIT ? OFFSET ?",
            (repo_id, page_size + 1, (page - 1) * page_size),
        ).fetchall()
    items = [
        {
            "id": row["id"],
            "repoId": row["repo_id"],
            "operation": row["operation"],
            "status": row["status"],
            "summary": row["summary"],
            "startedAt": row["started_at"],
            "finishedAt": row["finished_at"],
        }
        for row in rows[:page_size]
    ]
    return {"items": items, "page": page, "pageSize": page_size, "hasMore": len(rows) > page_size}


def get_preferences(user: User) -> dict[str, str]:
    init_database(user.id)
    with user_tool_connection_context(user.id, TOOL_ID) as conn:
        rows = conn.execute("SELECT key, value FROM git_ui_prefs").fetchall()
    return {row["key"]: row["value"] for row in rows}


def save_preferences(user: User, values: dict[str, str]) -> dict[str, str]:
    init_database(user.id)
    now = _now()
    with user_tool_connection_context(user.id, TOOL_ID) as conn:
        for key, value in values.items():
            clean_key = str(key)[:80]
            if not clean_key:
                continue
            conn.execute(
                "INSERT INTO git_ui_prefs(key, value, updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                (clean_key, str(value)[:500], now),
            )
        rows = conn.execute("SELECT key, value FROM git_ui_prefs").fetchall()
    return {row["key"]: row["value"] for row in rows}


def _public_terminal_command(row: Any) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "command": row["command"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def list_terminal_commands(user: User) -> list[dict[str, Any]]:
    init_database(user.id)
    with user_tool_connection_context(user.id, TOOL_ID) as conn:
        rows = conn.execute(
            "SELECT * FROM git_terminal_commands ORDER BY name COLLATE NOCASE, created_at"
        ).fetchall()
    return [_public_terminal_command(row) for row in rows]


def create_terminal_command(user: User, *, name: str, command: str) -> dict[str, Any]:
    label = (name or "").strip()
    text = (command or "").strip()
    if not label:
        raise ToolboxError("INVALID_INPUT", "命令名称不能为空", status_code=400, tool_id=TOOL_ID)
    if len(label) > 80:
        raise ToolboxError("INVALID_INPUT", "命令名称过长", status_code=400, tool_id=TOOL_ID)
    if not text:
        raise ToolboxError("INVALID_INPUT", "命令内容不能为空", status_code=400, tool_id=TOOL_ID)
    if len(text) > 500:
        raise ToolboxError("INVALID_INPUT", "命令内容过长", status_code=400, tool_id=TOOL_ID)
    if "\n" in text or "\r" in text or "\x00" in text:
        raise ToolboxError("INVALID_INPUT", "快捷命令只能为单行文本，不能包含换行符", status_code=400, tool_id=TOOL_ID)
    init_database(user.id)
    command_id = uuid.uuid4().hex
    now = _now()
    with user_tool_connection_context(user.id, TOOL_ID) as conn:
        conn.execute(
            "INSERT INTO git_terminal_commands(id, name, command, created_at, updated_at) VALUES(?,?,?,?,?)",
            (command_id, label, text, now, now),
        )
        row = conn.execute("SELECT * FROM git_terminal_commands WHERE id=?", (command_id,)).fetchone()
    return _public_terminal_command(row)


def delete_terminal_command(user: User, command_id: str) -> dict[str, Any]:
    init_database(user.id)
    with user_tool_connection_context(user.id, TOOL_ID) as conn:
        result = conn.execute("DELETE FROM git_terminal_commands WHERE id=?", (command_id,))
    if result.rowcount == 0:
        raise ToolboxError("TERMINAL_COMMAND_NOT_FOUND", "快捷命令不存在", status_code=404, tool_id=TOOL_ID)
    return {"deleted": True}


# ============================================================
# Interactive SSH terminal
# ============================================================


async def _handle_terminal_control(channel: Any, text: str) -> bool:
    try:
        payload = json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return False
    message_type = payload.get("type")
    if message_type == "resize":
        cols = max(20, min(int(payload.get("cols") or 80), 400))
        rows = max(5, min(int(payload.get("rows") or 24), 120))
        await asyncio.to_thread(channel.resize_pty, width=cols, height=rows)
        return True
    if message_type == "ping":
        return True
    if message_type == "input":
        await asyncio.to_thread(channel.send, payload.get("data") or "")
        return True
    return False


async def terminal_websocket(
    websocket: Any,
    repository_id: str,
    *,
    cols: int = 80,
    rows: int = 24,
) -> None:
    await websocket.accept()
    token = websocket.cookies.get(get_settings().session_cookie_name)
    user = get_user_by_session_token(token)
    if user is None:
        await websocket.send_json({"type": "error", "message": "未登录或登录已过期，请刷新页面重新登录"})
        await websocket.close(code=4401)
        return
    try:
        require_tool_access(TOOL_ID, user)
        repo = _require_repo(user, repository_id)
        spec = _ssh_spec(user, repo["server_id"], timeout=20)
    except ToolboxError as exc:
        await websocket.send_json({"type": "error", "message": exc.message})
        await websocket.close(code=4404)
        return

    lease: Any = None
    channel: Any = None
    try:
        lease = await asyncio.to_thread(ssh_connection_service.borrow_client, spec)
        cols = max(20, min(int(cols) or 80, 400))
        rows = max(5, min(int(rows) or 24, 120))
        channel = await asyncio.to_thread(lease.invoke_shell, "xterm-256color", cols, rows)
        channel.settimeout(0.0)
        await websocket.send_json({"type": "status", "status": "connected"})
        await asyncio.to_thread(channel.send, f"cd -- {shlex.quote(repo['repo_path'])}\n")

        async def read_ssh() -> None:
            while True:
                try:
                    if channel.recv_ready():
                        data = await asyncio.to_thread(channel.recv, 32768)
                        if data:
                            await websocket.send_json({"type": "output", "data": data.decode("utf-8", errors="replace")})
                    if channel.recv_stderr_ready():
                        data = await asyncio.to_thread(channel.recv_stderr, 32768)
                        if data:
                            await websocket.send_json({"type": "output", "data": data.decode("utf-8", errors="replace")})
                    if channel.exit_status_ready():
                        await websocket.send_json({"type": "status", "status": "closed"})
                        break
                except Exception:
                    break
                await asyncio.sleep(0.02)

        async def read_ws() -> None:
            while True:
                message = await websocket.receive()
                if message.get("type") == "websocket.disconnect":
                    raise WebSocketDisconnect()
                if message.get("text") is not None:
                    text = message["text"]
                    if text.startswith("{") and await _handle_terminal_control(channel, text):
                        continue
                    await asyncio.to_thread(channel.send, text)
                elif message.get("bytes") is not None:
                    await asyncio.to_thread(channel.send, message["bytes"])

        tasks = [asyncio.create_task(read_ssh()), asyncio.create_task(read_ws())]
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        for task in done:
            exc = task.exception()
            if exc and not isinstance(exc, (WebSocketDisconnect, asyncio.CancelledError)):
                try:
                    await websocket.send_json({"type": "error", "message": str(exc)})
                except Exception:
                    pass
    except WebSocketDisconnect:
        pass
    except Exception as exc:  # noqa: BLE001
        try:
            await websocket.send_json({"type": "error", "message": _sanitize(str(exc)) or "终端连接失败"})
        except Exception:
            pass
    finally:
        if channel is not None:
            try:
                channel.close()
            except Exception:
                pass
        if lease is not None:
            try:
                lease.close()
            except Exception:
                pass
