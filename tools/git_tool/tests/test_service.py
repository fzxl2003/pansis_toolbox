from __future__ import annotations

import os
import subprocess
from contextlib import contextmanager
from pathlib import Path

import pytest

from backend.app.core.config import get_settings
from backend.app.core.errors import ToolboxError
from backend.app.services import github_key_service, ssh_server_service
from backend.app.services.auth_service import User
from backend.app.services.data_management import get_tool_categories
from tools.git_tool.backend import service

USER_A = User(id="git_user_a", username="git_a", display_name="Git A")
USER_B = User(id="git_user_b", username="git_b", display_name="Git B")


class LocalSession:
    written: list[str] = []
    removed: list[str] = []

    def exec(self, command: str, timeout: int = 30, max_output: int = service.MAX_OUTPUT):
        try:
            completed = subprocess.run(
                ["bash", "-c", command],
                capture_output=True,
                timeout=timeout,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise TimeoutError("command timed out") from exc
        raw_out = completed.stdout
        raw_err = completed.stderr
        truncated = len(raw_out) > max_output
        return service.ExecResult(
            out=raw_out[:max_output].decode("utf-8", errors="replace"),
            err=raw_err[:65536].decode("utf-8", errors="replace"),
            code=completed.returncode,
            truncated=truncated,
        )

    def write_bytes(self, path: str, data: bytes, mode: int = 0o600) -> None:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        os.chmod(target, mode)
        self.__class__.written.append(path)

    def read_bytes(self, path: str, max_bytes: int) -> bytes:
        target = Path(path)
        if not target.exists():
            raise FileNotFoundError(path)
        if target.stat().st_size > max_bytes:
            raise ToolboxError("FILE_TOO_LARGE", "文件超过大小限制", status_code=400)
        return target.read_bytes()[: max_bytes + 1]

    def remove_path(self, path: str) -> None:
        self.__class__.removed.append(path)
        Path(path).unlink(missing_ok=True)


@pytest.fixture(autouse=True)
def isolated(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    settings = get_settings()
    monkeypatch.setattr(settings, "platform_db_path", tmp_path / "platform.db")
    monkeypatch.setattr(settings, "storage_dir", tmp_path / "storage")
    service._initialized_dbs.clear()
    service._repo_locks.clear()
    LocalSession.written = []
    LocalSession.removed = []

    @contextmanager
    def fake_transport(user: User, server_id: str):
        yield LocalSession()

    monkeypatch.setattr(service, "_transport", fake_transport)
    yield


def _git(cwd: Path, *args: str) -> str:
    result = subprocess.run(["git", *args], cwd=cwd, text=True, capture_output=True, check=True)
    return result.stdout.strip()


def create_server(user: User, name: str = "Local") -> str:
    server = ssh_server_service.create_server(
        {
            "name": name,
            "host": "127.0.0.1",
            "port": 22,
            "sshUsername": "alice",
            "authType": "password",
            "sshPassword": "secret",
            "privateKey": "",
            "privateKeyPassphrase": "",
            "isPublic": False,
            "allowedUserIds": [],
        },
        user,
    )
    return server["id"]


def make_repo(path: Path, *, branch: str = "main") -> Path:
    path.mkdir(parents=True, exist_ok=True)
    _git(path, "init", "-b", branch)
    _git(path, "config", "user.name", "Test User")
    _git(path, "config", "user.email", "test@example.com")
    (path / "README.md").write_text("hello\n", encoding="utf-8")
    _git(path, "add", "README.md")
    _git(path, "commit", "-m", "initial")
    return path


def register(user: User, server_id: str, path: Path, **kwargs):
    return service.create_repository(
        user,
        server_id=server_id,
        repo_path=str(path),
        name=kwargs.pop("name", path.name),
        **kwargs,
    )


def test_registration_validation_duplicates_and_isolation(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server_a = create_server(USER_A, "A")
    server_b = create_server(USER_B, "B")

    repo = register(USER_A, server_a, path)
    assert repo["repoPath"] == str(path)
    assert [item["id"] for item in service.list_repositories(USER_A)] == [repo["id"]]
    assert service.list_repositories(USER_B) == []

    with pytest.raises(ToolboxError) as exc:
        register(USER_A, server_a, path)
    assert exc.value.code == "REPO_ALREADY_REGISTERED"

    with pytest.raises(ToolboxError) as exc:
        service.get_overview(USER_B, repo["id"])
    assert exc.value.status_code == 404

    with pytest.raises(ToolboxError) as exc:
        service.get_status(USER_B, repo["id"])
    assert exc.value.status_code == 404

    not_repo = tmp_path / "plain"
    not_repo.mkdir()
    with pytest.raises(ToolboxError) as exc:
        register(USER_A, server_a, not_repo)
    assert exc.value.code == "INVALID_REPO_PATH"

    with pytest.raises(ToolboxError) as exc:
        service.create_repository(USER_A, server_id=server_a, repo_path="relative/path", name="x")
    assert exc.value.code == "INVALID_REPO_PATH"

    # Another user's Deploy Key cannot be attached.
    key_a = github_key_service.create_key("key-a", USER_A)["id"]
    other_path = make_repo(tmp_path / "repo2")
    with pytest.raises(ToolboxError) as exc:
        register(USER_B, server_b, other_path, deploy_key_id=key_a)
    assert exc.value.code == "DEPLOY_KEY_NOT_FOUND"

    # Unregistering only removes the platform record by default.
    service.delete_repository(USER_A, repo["id"])
    assert path.exists()
    assert service.list_repositories(USER_A) == []


def test_workspace_commit_history_files_stash_and_reset(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    (path / "README.md").write_text("hello changed\n", encoding="utf-8")
    (path / "new.txt").write_text("new file\n", encoding="utf-8")
    status = service.get_status(USER_A, repo_id)
    assert status["branch"] == "main"
    assert not status["clean"]
    assert {item["path"] for item in status["files"]} == {"README.md", "new.txt"}
    assert any(item["untracked"] for item in status["files"] if item["path"] == "new.txt")

    diff = service.get_diff(USER_A, repo_id, scope="working", path="README.md")
    assert "+hello changed" in diff["diff"]

    service.stage_paths(USER_A, repo_id, ["README.md", "new.txt"])
    staged_status = service.get_status(USER_A, repo_id)
    assert all(item["staged"] for item in staged_status["files"])
    staged_diff = service.get_diff(USER_A, repo_id, scope="staged")
    assert "+new file" in staged_diff["diff"]

    service.unstage_paths(USER_A, repo_id, ["new.txt"])
    after_unstage = service.get_status(USER_A, repo_id)
    untracked = next(item for item in after_unstage["files"] if item["path"] == "new.txt")
    assert untracked["untracked"]

    service.stage_paths(USER_A, repo_id, ["README.md", "new.txt"])
    commit = service.create_commit(USER_A, repo_id, message="second commit")
    assert len(commit["sha"]) == 40
    assert service.get_status(USER_A, repo_id)["clean"] is True

    history = service.list_commits(USER_A, repo_id)
    assert history["items"][0]["subject"] == "second commit"
    assert history["items"][1]["subject"] == "initial"

    detail = service.get_commit(USER_A, repo_id, history["items"][0]["sha"])
    assert detail["message"] == "second commit"
    assert any(item["path"] == "new.txt" for item in detail["files"])
    assert detail["additions"] >= 1
    assert any(item["path"] == "new.txt" and item["additions"] == 1 for item in detail["files"])
    assert "+new file" in detail["diff"]

    tree = service.list_tree(USER_A, repo_id, ref="HEAD", path="")
    assert {item["name"] for item in tree["entries"]} == {"README.md", "new.txt"}

    file_view = service.get_file(USER_A, repo_id, ref="HEAD", path="new.txt")
    assert file_view["content"] == "new file\n"
    assert file_view["editable"] is True

    saved = service.save_file(USER_A, repo_id, path="notes/todo.md", content="task\n")
    assert saved["status"]["clean"] is False
    working = service.get_file(USER_A, repo_id, ref="WORKING", path="notes/todo.md")
    assert working["content"] == "task\n"

    with pytest.raises(ToolboxError) as exc:
        service.save_file(USER_A, repo_id, path="../escape.txt", content="x")
    assert exc.value.code == "INVALID_PATH"

    service.delete_file(USER_A, repo_id, path="notes/todo.md", confirmed=True)
    with pytest.raises(ToolboxError):
        service.get_file(USER_A, repo_id, ref="WORKING", path="notes/todo.md")

    # Discard requires confirmation and restores the working tree from index.
    (path / "README.md").write_text("dirty\n", encoding="utf-8")
    with pytest.raises(ToolboxError) as exc:
        service.discard_paths(USER_A, repo_id, ["README.md"], confirmed=False)
    assert exc.value.code == "CONFIRMATION_REQUIRED"
    discarded = service.discard_paths(USER_A, repo_id, ["README.md"], confirmed=True)
    assert discarded["clean"] is True
    assert (path / "README.md").read_text(encoding="utf-8") == "hello changed\n"

    # Stash
    (path / "README.md").write_text("stash me\n", encoding="utf-8")
    stashed = service.create_stash(USER_A, repo_id, message="wip")
    assert len(stashed["stashes"]) == 1
    assert service.get_status(USER_A, repo_id)["clean"] is True
    applied = service.apply_stash(USER_A, repo_id, 0, pop=True)
    assert (path / "README.md").read_text(encoding="utf-8") == "stash me\n"
    assert service.list_stashes(USER_A, repo_id) == []
    assert applied["status"]["clean"] is False

    # Reset --hard requires confirmation.
    head_before = _git(path, "rev-parse", "HEAD")
    with pytest.raises(ToolboxError) as exc:
        service.reset_repo(USER_A, repo_id, ref="HEAD~1", mode="hard", confirmed=False)
    assert exc.value.code == "CONFIRMATION_REQUIRED"
    reset = service.reset_repo(USER_A, repo_id, ref="HEAD~1", mode="hard", confirmed=True)
    assert reset["status"]["clean"] is True
    assert _git(path, "rev-parse", "HEAD") != head_before
    assert (path / "new.txt").exists() is False

    # Logs are recorded and scoped to the repo.
    logs = service.list_logs(USER_A, repo_id)
    assert any(item["operation"] == "commit" for item in logs["items"])
    assert get_tool_categories(service.TOOL_ID)


def test_branches_tags_merge_conflict_and_revert(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    service.create_branch(USER_A, repo_id, name="feature", checkout=True)
    (path / "README.md").write_text("feature version\n", encoding="utf-8")
    service.stage_paths(USER_A, repo_id, ["README.md"])
    feature_commit = service.create_commit(USER_A, repo_id, message="feature change")["sha"]

    service.checkout_branch(USER_A, repo_id, "main")
    (path / "README.md").write_text("main version\n", encoding="utf-8")
    service.stage_paths(USER_A, repo_id, ["README.md"])
    service.create_commit(USER_A, repo_id, message="main change")

    merged = service.merge_branch(USER_A, repo_id, source_ref="feature", mode="no-ff")
    assert merged["status"] == "conflict"
    operation = service.get_operation_state(USER_A, repo_id)
    assert operation["kind"] == "merge"
    assert any(item["path"] == "README.md" for item in operation["conflicts"])

    conflict = service.get_conflict_file(USER_A, repo_id, "README.md")
    assert "<<<<<<<" in conflict["content"]

    with pytest.raises(ToolboxError) as exc:
        service.continue_operation(USER_A, repo_id, "continue")
    assert exc.value.code == "GIT_CONFLICT" or exc.value.status_code == 400

    resolved = service.resolve_conflict(USER_A, repo_id, "README.md", strategy="ours")
    assert resolved["operation"]["conflictCount"] == 0
    assert resolved["operation"]["canContinue"] is True

    continued = service.continue_operation(USER_A, repo_id, "continue")
    assert continued["status"] == "done"
    assert service.get_operation_state(USER_A, repo_id)["kind"] == "none"
    assert (path / "README.md").read_text(encoding="utf-8") == "main version\n"

    # Manual conflict resolution on revert.
    revert = service.revert_commit(USER_A, repo_id, feature_commit)
    assert revert["status"] in {"ok", "conflict"}
    if revert["status"] == "conflict":
        service.resolve_conflict(USER_A, repo_id, "README.md", strategy="manual", content="resolved\n")
        service.continue_operation(USER_A, repo_id, "continue")

    # Tags
    tags = service.create_tag(USER_A, repo_id, name="v1.0", message="release")["tags"]
    assert any(item["name"] == "v1.0" for item in tags)
    assert service.delete_tag(USER_A, repo_id, "v1.0")["tags"] == []

    # Branch rename and delete
    service.create_branch(USER_A, repo_id, name="temp")
    renamed = service.rename_branch(USER_A, repo_id, "temp", "temp2")["branches"]
    assert any(item["name"] == "temp2" for item in renamed)
    remaining = service.delete_branch(USER_A, repo_id, "temp2")["branches"]
    assert all(item["name"] != "temp2" for item in remaining)

    branches = service.list_branches(USER_A, repo_id)
    assert any(item["name"] == "main" and item["current"] for item in branches)
    assert any(item["name"] == "feature" for item in branches)

    multi = service.list_commits(USER_A, repo_id, refs=["main", "feature"])
    subjects = {item["subject"] for item in multi["items"]}
    assert "feature change" in subjects
    assert "main change" in subjects
    with pytest.raises(ToolboxError) as exc:
        service.list_commits(USER_A, repo_id, refs=["main", "--all"])
    assert exc.value.code == "INVALID_REF"


def test_cherry_pick_conflict_resolution_and_abort(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    service.create_branch(USER_A, repo_id, name="feature", checkout=True)
    (path / "README.md").write_text("feature line\n", encoding="utf-8")
    service.stage_paths(USER_A, repo_id, ["README.md"])
    pick_sha = service.create_commit(USER_A, repo_id, message="feature pick")["sha"]

    service.checkout_branch(USER_A, repo_id, "main")
    (path / "README.md").write_text("main line\n", encoding="utf-8")
    service.stage_paths(USER_A, repo_id, ["README.md"])
    service.create_commit(USER_A, repo_id, message="main line")

    result = service.cherry_pick(USER_A, repo_id, commits=[pick_sha])
    assert result["status"] == "conflict"
    assert result["operation"]["kind"] == "cherry-pick"

    with pytest.raises(ToolboxError) as exc:
        service.resolve_conflict(USER_A, repo_id, "README.md", strategy="manual", content="<<<<<<< x\n=======\n>>>>>>> y\n")
    assert exc.value.code == "UNRESOLVED_CONFLICT_MARKERS"

    service.resolve_conflict(USER_A, repo_id, "README.md", strategy="manual", content="merged manually\n")
    done = service.continue_operation(USER_A, repo_id, "continue")
    assert done["status"] == "done"
    assert (path / "README.md").read_text(encoding="utf-8") == "merged manually\n"

    # Abort path: cherry-pick an empty/conflicting change again.
    service.create_branch(USER_A, repo_id, name="other", checkout=True)
    (path / "README.md").write_text("other line\n", encoding="utf-8")
    service.stage_paths(USER_A, repo_id, ["README.md"])
    other_sha = service.create_commit(USER_A, repo_id, message="other line")["sha"]
    service.checkout_branch(USER_A, repo_id, "main")
    (path / "README.md").write_text("main again\n", encoding="utf-8")
    service.stage_paths(USER_A, repo_id, ["README.md"])
    service.create_commit(USER_A, repo_id, message="main again")
    conflicted = service.cherry_pick(USER_A, repo_id, commits=[other_sha])
    assert conflicted["status"] == "conflict"
    aborted = service.continue_operation(USER_A, repo_id, "abort")
    assert aborted["status"] == "done"
    assert (path / "README.md").read_text(encoding="utf-8") == "main again\n"


def test_interactive_rebase_plan_reorder_reword_and_drop(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]
    base_sha = _git(path, "rev-parse", "HEAD")

    commits = []
    for name in ("a.txt", "b.txt", "c.txt"):
        (path / name).write_text(name + "\n", encoding="utf-8")
        service.stage_paths(USER_A, repo_id, [name])
        commits.append(service.create_commit(USER_A, repo_id, message=f"add {name}")["sha"])

    plan = service.get_rebase_plan(USER_A, repo_id, base_ref=base_sha, head_ref="HEAD")
    assert [item["sha"] for item in plan["commits"]] == commits

    # Reorder b before a, reword a, drop c.
    todo = [
        {"sha": commits[1], "action": "pick", "message": ""},
        {"sha": commits[0], "action": "reword", "message": "reworded a"},
        {"sha": commits[2], "action": "drop", "message": ""},
    ]
    result = service.start_interactive_rebase(
        USER_A, repo_id, base_ref=base_sha, head_ref="HEAD", todo=todo
    )
    assert result["status"] == "ok"
    assert service.get_operation_state(USER_A, repo_id)["kind"] == "none"

    log = _git(path, "log", "--format=%s", "--reverse", f"{base_sha}..HEAD").splitlines()
    assert log == ["add b.txt", "reworded a"]
    assert (path / "a.txt").exists()
    assert (path / "b.txt").exists()
    assert not (path / "c.txt").exists()

    # Invalid plans are rejected.
    with pytest.raises(ToolboxError) as exc:
        service.start_interactive_rebase(
            USER_A,
            repo_id,
            base_ref="HEAD~2",
            head_ref="HEAD",
            todo=[{"sha": commits[0], "action": "drop", "message": ""}],
        )
    assert exc.value.code == "INVALID_REBASE_PLAN"


def test_interactive_rebase_conflict_resolution_and_abort(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]
    base_sha = _git(path, "rev-parse", "HEAD")

    (path / "README.md").write_text("A\n", encoding="utf-8")
    service.stage_paths(USER_A, repo_id, ["README.md"])
    c1 = service.create_commit(USER_A, repo_id, message="change to A")["sha"]
    (path / "README.md").write_text("B\n", encoding="utf-8")
    service.stage_paths(USER_A, repo_id, ["README.md"])
    c2 = service.create_commit(USER_A, repo_id, message="change to B")["sha"]
    original_head = _git(path, "rev-parse", "HEAD")

    todo = [
        {"sha": c2, "action": "pick", "message": ""},
        {"sha": c1, "action": "pick", "message": ""},
    ]
    started = service.start_interactive_rebase(USER_A, repo_id, base_ref=base_sha, head_ref="HEAD", todo=todo)
    assert started["status"] == "paused"
    assert started["operation"]["kind"] == "rebase"
    assert started["rebasePlan"] is not None
    assert service.get_operation_state(USER_A, repo_id)["kind"] == "rebase"

    # Abort returns to the original HEAD and clears the saved plan.
    aborted = service.continue_operation(USER_A, repo_id, "abort")
    assert aborted["status"] == "done"
    assert _git(path, "rev-parse", "HEAD") == original_head
    assert service.get_operation_state(USER_A, repo_id)["kind"] == "none"

    # Start again and resolve the two replay conflicts to completion.
    service.start_interactive_rebase(USER_A, repo_id, base_ref=base_sha, head_ref="HEAD", todo=todo)
    service.resolve_conflict(USER_A, repo_id, "README.md", strategy="manual", content="first resolved\n")
    first_continue = service.continue_operation(USER_A, repo_id, "continue")
    assert first_continue["operation"]["kind"] == "rebase"
    if first_continue["operation"]["conflictCount"] > 0:
        service.resolve_conflict(USER_A, repo_id, "README.md", strategy="manual", content="second resolved\n")
        second_continue = service.continue_operation(USER_A, repo_id, "continue")
        assert second_continue["status"] == "done"
    else:
        assert first_continue["status"] == "done"
    assert service.get_operation_state(USER_A, repo_id)["kind"] == "none"
    log = _git(path, "log", "--format=%s", "--reverse", f"{base_sha}..HEAD").splitlines()
    assert log == ["change to B", "change to A"]


def test_commit_files_to_other_branch_without_switching(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]
    service.create_branch(USER_A, repo_id, name="feature/edit-elsewhere")
    branches = service.list_branches(USER_A, repo_id)
    feature = next(item for item in branches if item["name"] == "feature/edit-elsewhere")
    main_before = _git(path, "rev-parse", "refs/heads/main")

    (path / "README.md").write_text("local dirty change\n", encoding="utf-8")
    status_before = service.get_status(USER_A, repo_id)
    assert status_before["branch"] == "main"
    assert not status_before["clean"]

    result = service.commit_files_to_branch(
        USER_A,
        repo_id,
        branch_ref=feature["fullRef"],
        base_sha=feature["fullSha"],
        message="update readme on feature",
        files=[{"path": "README.md", "content": "feature edited content\n"}],
    )
    assert result["pushed"] is False
    assert len(result["sha"]) == 40
    assert _git(path, "rev-parse", "refs/heads/main") == main_before
    assert (path / "README.md").read_text(encoding="utf-8") == "local dirty change\n"
    assert _git(path, "rev-parse", "refs/heads/feature/edit-elsewhere") == result["sha"]
    assert _git(path, "log", "-1", "--format=%s", "refs/heads/feature/edit-elsewhere") == "update readme on feature"
    edited = service.get_file(USER_A, repo_id, ref=feature["fullRef"], path="README.md")
    assert edited["content"] == "feature edited content\n"
    assert service.get_status(USER_A, repo_id)["branch"] == "main"

    with pytest.raises(ToolboxError) as exc:
        service.commit_files_to_branch(
            USER_A,
            repo_id,
            branch_ref=feature["fullRef"],
            base_sha=feature["fullSha"],
            message="stale base",
            files=[{"path": "README.md", "content": "stale\n"}],
        )
    assert exc.value.code == "BRANCH_CHANGED"

    current = next(item for item in service.list_branches(USER_A, repo_id) if item["current"])
    with pytest.raises(ToolboxError) as exc:
        service.commit_files_to_branch(
            USER_A,
            repo_id,
            branch_ref=current["fullRef"],
            base_sha=current["fullSha"],
            message="dirty worktree should be rejected",
            files=[{"path": "README.md", "content": "nope\n"}],
        )
    assert exc.value.code == "DIRTY_WORKTREE"
    _git(path, "checkout", "--", "README.md")
    current_ok = service.commit_files_to_branch(
        USER_A,
        repo_id,
        branch_ref=current["fullRef"],
        base_sha=current["fullSha"],
        message="update current branch tip",
        files=[{"path": "README.md", "content": "current edited content\n"}],
    )
    assert _git(path, "rev-parse", "refs/heads/main") == current_ok["sha"]
    assert (path / "README.md").read_text(encoding="utf-8") == "current edited content\n"
    assert service.get_status(USER_A, repo_id)["clean"] is True


def test_commit_edit_historical_replay_new_branch_and_overwrite(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    _git(path, "switch", "-c", "feature/history")
    (path / "a.txt").write_text("a1\n", encoding="utf-8")
    (path / "b.txt").write_text("b1\n", encoding="utf-8")
    (path / "e.txt").write_text("e1\n", encoding="utf-8")
    _git(path, "add", ".")
    _git(path, "commit", "-m", "feature c1")
    c1 = _git(path, "rev-parse", "HEAD")
    (path / "a.txt").write_text("a2\n", encoding="utf-8")
    _git(path, "add", "a.txt")
    _git(path, "commit", "-m", "feature c2")
    (path / "c.txt").write_text("c3\n", encoding="utf-8")
    _git(path, "add", "c.txt")
    _git(path, "commit", "-m", "feature c3")
    original_tip = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "main")
    main_before = _git(path, "rev-parse", "main")
    branches = service.list_branches(USER_A, repo_id)
    feature = next(item for item in branches if item["name"] == "feature/history")

    created = service.commit_edit_commit(
        USER_A,
        repo_id,
        branch_ref=feature["fullRef"],
        selected_commit=c1,
        selected_commit_label="提交 · c1",
        expected_branch_tip_sha=feature["fullSha"],
        message="insert edit commit",
        files=[
            {"path": "b.txt", "content": "b1-edited\n"},
            {"path": "d.txt", "content": "new d\n"},
            {"path": "e.txt", "deleted": True},
        ],
        mode="new_branch",
        new_branch_name="feature/history-edited",
    )
    assert created["status"] == "completed"
    assert created["createdNewBranch"] is True
    assert created["branchName"] == "feature/history-edited"
    new_tip = created["newTip"]
    assert _git(path, "rev-parse", "refs/heads/feature/history") == original_tip
    assert _git(path, "rev-parse", "refs/heads/feature/history-edited") == new_tip
    subjects = _git(path, "log", "--format=%s", "--reverse", "main..feature/history-edited").splitlines()
    assert subjects == ["feature c1", "insert edit commit", "feature c2", "feature c3"]
    assert _git(path, "show", f"{new_tip}:b.txt") == "b1-edited"
    assert _git(path, "show", f"{new_tip}:a.txt") == "a2"
    assert _git(path, "show", f"{new_tip}:d.txt") == "new d"
    assert "e.txt" not in _git(path, "ls-tree", "-r", "--name-only", new_tip).splitlines()
    edit_commit_sha = _git(path, "rev-parse", f"{new_tip}~2")
    assert _git(path, "rev-parse", f"{edit_commit_sha}^") == c1
    assert _git(path, "log", "-1", "--format=%s", edit_commit_sha) == "insert edit commit"
    assert _git(path, "rev-parse", "main") == main_before

    # Overwrite the original branch with another historical edit.
    overwritten = service.commit_edit_commit(
        USER_A,
        repo_id,
        branch_ref=feature["fullRef"],
        selected_commit=c1,
        expected_branch_tip_sha=original_tip,
        message="overwrite edit",
        files=[{"path": "b.txt", "content": "b1-overwrite\n"}],
        mode="overwrite",
        confirmed_overwrite=True,
    )
    assert overwritten["status"] == "completed"
    assert overwritten["createdNewBranch"] is False
    assert _git(path, "rev-parse", "refs/heads/feature/history") == overwritten["newTip"]
    assert "overwrite edit" in _git(path, "log", "--format=%s", "feature/history").splitlines()
    assert _git(path, "show", "feature/history:b.txt") == "b1-overwrite"
    assert _git(path, "rev-parse", "main") == main_before

    # Tag / standalone commit edit creates a new branch with the edit commit after the tag commit.
    _git(path, "tag", "v1.0.0", c1)
    tag_edit = service.commit_edit_commit(
        USER_A,
        repo_id,
        selected_commit="refs/tags/v1.0.0",
        message="tag branch edit",
        files=[{"path": "a.txt", "content": "tag edited\n"}],
        mode="new_branch",
        new_branch_name="from-tag",
    )
    assert tag_edit["status"] == "completed"
    assert tag_edit["branchName"] == "from-tag"
    assert _git(path, "rev-parse", "from-tag^") == c1
    assert _git(path, "show", "from-tag:a.txt") == "tag edited"


def test_commit_edit_conflict_continue_and_abort(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    _git(path, "switch", "-c", "feature/conflicts")
    (path / "README.md").write_text("line one\n", encoding="utf-8")
    _git(path, "add", "README.md")
    _git(path, "commit", "-m", "conflict c1")
    c1 = _git(path, "rev-parse", "HEAD")
    (path / "README.md").write_text("line two\n", encoding="utf-8")
    _git(path, "add", "README.md")
    _git(path, "commit", "-m", "conflict c2")
    (path / "extra.txt").write_text("extra\n", encoding="utf-8")
    _git(path, "add", "extra.txt")
    _git(path, "commit", "-m", "conflict c3")
    original_tip = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "main")
    branches = service.list_branches(USER_A, repo_id)
    feature = next(item for item in branches if item["name"] == "feature/conflicts")

    paused = service.commit_edit_commit(
        USER_A,
        repo_id,
        branch_ref=feature["fullRef"],
        selected_commit=c1,
        expected_branch_tip_sha=feature["fullSha"],
        message="edit before conflict",
        files=[{"path": "README.md", "content": "edited line\n"}],
        mode="new_branch",
        new_branch_name="feature/conflicts-resolved",
    )
    assert paused["status"] == "paused"
    operation = service.get_operation_state(USER_A, repo_id)
    assert operation["kind"] == "commit-edit"
    assert any(item["path"] == "README.md" for item in operation["conflicts"])
    assert _git(path, "rev-parse", "refs/heads/feature/conflicts") == original_tip

    conflict = service.get_conflict_file(USER_A, repo_id, "README.md")
    assert "<<<<<<<" in conflict["content"]
    resolved = service.resolve_conflict(USER_A, repo_id, "README.md", strategy="manual", content="resolved line\n")
    assert resolved["operation"]["conflictCount"] == 0
    done = service.continue_operation(USER_A, repo_id, "continue")
    assert done["status"] == "done"
    assert done["result"]["branchName"] == "feature/conflicts-resolved"
    assert service.get_operation_state(USER_A, repo_id)["kind"] == "none"
    assert _git(path, "rev-parse", "refs/heads/feature/conflicts") == original_tip
    assert _git(path, "show", "feature/conflicts-resolved:README.md") == "resolved line"
    subjects = _git(path, "log", "--format=%s", "--reverse", "main..feature/conflicts-resolved").splitlines()
    assert subjects == ["conflict c1", "edit before conflict", "conflict c2", "conflict c3"]

    # Starting a new edit while a paused operation exists is blocked; abort cleans up.
    paused_again = service.commit_edit_commit(
        USER_A,
        repo_id,
        branch_ref=feature["fullRef"],
        selected_commit=c1,
        expected_branch_tip_sha=original_tip,
        message="abort me",
        files=[{"path": "README.md", "content": "aborted edit\n"}],
        mode="overwrite",
        confirmed_overwrite=True,
    )
    assert paused_again["status"] == "paused"
    with pytest.raises(ToolboxError) as exc:
        service.create_branch(USER_A, repo_id, name="blocked/while-paused")
    assert exc.value.code == "REPO_BUSY"
    aborted = service.continue_operation(USER_A, repo_id, "abort")
    assert aborted["status"] == "done"
    assert service.get_operation_state(USER_A, repo_id)["kind"] == "none"
    assert _git(path, "rev-parse", "refs/heads/feature/conflicts") == original_tip


def test_commit_edit_overwrite_force_push_with_lease(tmp_path: Path) -> None:
    server = create_server(USER_A)
    key_id = github_key_service.create_key("push-key", USER_A)["id"]
    remote = tmp_path / "remote.git"
    subprocess.run(["git", "init", "--bare", str(remote)], check=True, capture_output=True)
    source = make_repo(tmp_path / "source")
    _git(source, "remote", "add", "origin", str(remote))
    _git(source, "push", "-u", "origin", "main")
    clone_path = tmp_path / "cloned"
    repo = service.clone_repository(
        USER_A,
        server_id=server,
        repo_path=str(clone_path),
        remote_url=str(remote),
        deploy_key_id=key_id,
        name="clone-force",
    )
    repo_id = repo["id"]
    created = service.create_branch(
        USER_A,
        repo_id,
        name="feature/push-track",
        from_ref="main",
        checkout=True,
        create_remote_branch=True,
        remote="origin",
        remote_branch="feature/push-track",
    )
    assert created["remotePushed"] is True
    (clone_path / "edit.txt").write_text("before\n", encoding="utf-8")
    _git(clone_path, "add", "edit.txt")
    _git(clone_path, "commit", "-m", "c1")
    c1 = _git(clone_path, "rev-parse", "HEAD")
    (clone_path / "later.txt").write_text("later\n", encoding="utf-8")
    _git(clone_path, "add", "later.txt")
    _git(clone_path, "commit", "-m", "c2")
    service.push_remote(USER_A, repo_id, remote="origin", branch="feature/push-track")
    service.fetch_remote(USER_A, repo_id, "origin", "feature/push-track")
    _git(clone_path, "switch", "main")
    branches = service.list_branches(USER_A, repo_id)
    feature = next(item for item in branches if item["name"] == "feature/push-track")

    result = service.commit_edit_commit(
        USER_A,
        repo_id,
        branch_ref=feature["fullRef"],
        selected_commit=c1,
        expected_branch_tip_sha=feature["fullSha"],
        message="force edit c1",
        files=[{"path": "edit.txt", "content": "after\n"}],
        mode="overwrite",
        push=True,
        confirmed_overwrite=True,
        confirmed_force_push=True,
    )
    assert result["status"] == "completed"
    assert result["pushed"] is True
    assert result["pushError"] is None
    assert _git(remote, "rev-parse", "refs/heads/feature/push-track") == result["newTip"]
    assert _git(clone_path, "show", "refs/heads/feature/push-track:edit.txt") == "after"


def test_clone_push_fetch_pull_and_deploy_key_cleanup(tmp_path: Path) -> None:
    server = create_server(USER_A)
    key_id = github_key_service.create_key("deploy", USER_A)["id"]

    remote = tmp_path / "remote.git"
    subprocess.run(["git", "init", "--bare", str(remote)], check=True, capture_output=True)
    source = make_repo(tmp_path / "source")
    _git(source, "remote", "add", "origin", str(remote))
    _git(source, "push", "-u", "origin", "main")

    clone_path = tmp_path / "cloned"
    repo = service.clone_repository(
        USER_A,
        server_id=server,
        repo_path=str(clone_path),
        remote_url=str(remote),
        deploy_key_id=key_id,
        name="cloned",
    )
    repo_id = repo["id"]
    assert repo["defaultBranch"] == "main"
    assert (clone_path / "README.md").read_text(encoding="utf-8") == "hello\n"
    assert LocalSession.written, "deploy key should be written temporarily"
    assert set(LocalSession.written) == set(LocalSession.removed)
    assert all(not Path(item).exists() for item in LocalSession.written)

    # Create a branch and push it to the remote in one operation.
    remote_branch = service.create_branch(
        USER_A,
        repo_id,
        name="feature/remote-sync",
        create_remote_branch=True,
        remote="origin",
    )
    assert remote_branch["remotePushed"] is True
    assert remote_branch["remotePushError"] is None
    assert any(item["name"] == "origin/feature/remote-sync" for item in remote_branch["branches"])

    # Create a differently named local branch that explicitly tracks an existing remote branch.
    tracked = service.create_branch(
        USER_A,
        repo_id,
        name="feature/local-track",
        from_ref="refs/remotes/origin/feature/remote-sync",
        tracking_ref="refs/remotes/origin/feature/remote-sync",
    )
    assert any(
        item["name"] == "feature/local-track" and item["upstream"] == "origin/feature/remote-sync"
        for item in tracked["branches"]
    )

    # Create a local branch with a remote tracking branch whose name differs.
    custom = service.create_branch(
        USER_A,
        repo_id,
        name="feature/custom-local",
        create_remote_branch=True,
        remote="origin",
        remote_branch="custom-remote",
    )
    assert custom["remotePushed"] is True
    assert any(
        item["name"] == "feature/custom-local" and item["upstream"] == "origin/custom-remote"
        for item in custom["branches"]
    )
    assert "refs/heads/custom-remote" in _git(remote, "show-ref")

    with pytest.raises(ToolboxError) as exc:
        service.create_branch(USER_A, repo_id, name="feature/missing", create_remote_branch=True, remote="nope")
    assert exc.value.code == "REMOTE_NOT_FOUND"
    with pytest.raises(ToolboxError) as exc:
        service.create_branch(
            USER_A,
            repo_id,
            name="feature/both",
            tracking_ref="refs/remotes/origin/main",
            create_remote_branch=True,
            remote="origin",
        )
    assert exc.value.code == "INVALID_INPUT"

    # Make a new commit in the source repo and push it.
    _git(source, "config", "user.name", "Other")
    _git(source, "config", "user.email", "other@example.com")
    (source / "README.md").write_text("remote change\n", encoding="utf-8")
    _git(source, "add", "README.md")
    _git(source, "commit", "-m", "remote change")
    _git(source, "push", "origin", "main")

    service.fetch_remote(USER_A, repo_id, "origin", "main")
    overview = service.get_overview(USER_A, repo_id)
    assert overview["status"]["behind"] == 1

    pulled = service.pull_remote(USER_A, repo_id, strategy="ff-only", remote="origin", branch="main")
    assert pulled["status"] == "ok"
    assert (clone_path / "README.md").read_text(encoding="utf-8") == "remote change\n"

    # Local change pushed to origin.
    (clone_path / "README.md").write_text("pushed back\n", encoding="utf-8")
    service.stage_paths(USER_A, repo_id, ["README.md"])
    service.create_commit(USER_A, repo_id, message="local push")
    pushed = service.push_remote(USER_A, repo_id, remote="origin", branch="main")
    assert "error" not in pushed["output"].lower() or pushed["output"] == ""
    _git(source, "fetch", "origin")
    assert _git(source, "log", "-1", "--format=%s", "origin/main") == "local push"

    # Remote management is masked and validated.
    service.add_remote(USER_A, repo_id, name="mirror", url="https://user:secret@example.com/repo.git")
    remotes = service.list_remotes(USER_A, repo_id)
    mirror = next(item for item in remotes if item["name"] == "mirror")
    assert "secret" not in mirror["fetchUrl"]
    updated = service.update_remote(USER_A, repo_id, "mirror", url="git@example.com:group/repo.git")["remotes"]
    assert next(item for item in updated if item["name"] == "mirror")["fetchUrl"] == "git@example.com:group/repo.git"
    service.delete_remote(USER_A, repo_id, "mirror")

    # Failed clone still cleans up the temporary key file.
    before = len(LocalSession.written)
    with pytest.raises(ToolboxError):
        service.clone_repository(
            USER_A,
            server_id=server,
            repo_path=str(tmp_path / "broken"),
            remote_url=str(tmp_path / "missing.git"),
            deploy_key_id=key_id,
        )
    assert len(LocalSession.written) == before + 1
    assert set(LocalSession.written) == set(LocalSession.removed)
    assert all(not Path(item).exists() for item in LocalSession.written)

    # Preferences are per user.
    service.save_preferences(USER_A, {"lastRepoId": repo_id})
    assert service.get_preferences(USER_A)["lastRepoId"] == repo_id
    assert service.get_preferences(USER_B) == {}


def _create_branch_commit(path: Path, branch: str, filename: str, content: str, message: str, *, start: str = "main") -> str:
    _git(path, "switch", "-c", branch, start)
    (path / filename).write_text(content, encoding="utf-8")
    _git(path, "add", filename)
    _git(path, "commit", "-m", message)
    sha = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "main")
    return sha


def test_cherry_pick_context_and_search(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    (path / "a.txt").write_text("main m1\n", encoding="utf-8")
    _git(path, "add", "a.txt")
    _git(path, "commit", "-m", "main m1")
    m1 = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "-c", "feature/search")
    (path / "feature.txt").write_text("feature f1\n", encoding="utf-8")
    _git(path, "add", "feature.txt")
    _git(path, "commit", "-m", "feature first")
    f1 = _git(path, "rev-parse", "HEAD")
    (path / "feature2.txt").write_text("feature f2\n", encoding="utf-8")
    _git(path, "add", "feature2.txt")
    _git(path, "commit", "-m", "feature second")
    f2 = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "main")
    (path / "b.txt").write_text("main m2\n", encoding="utf-8")
    _git(path, "add", "b.txt")
    _git(path, "commit", "-m", "main m2")
    m2 = _git(path, "rev-parse", "HEAD")

    context = service.get_cherry_pick_context(USER_A, repo_id, commit=f1)
    assert context["commit"]["sha"] == f1
    assert context["parentSha"] == m1
    assert [item["name"] for item in context["branches"]] == ["feature/search"]
    branch_info = context["branches"][0]
    assert branch_info["isTip"] is False
    assert branch_info["descendantCount"] == 1
    assert branch_info["current"] is False
    assert context["defaultTargetRef"] == "refs/heads/feature/search"
    assert context["currentBranch"] == "main"

    tip_context = service.get_cherry_pick_context(USER_A, repo_id, commit=m2)
    assert tip_context["parentSha"] == m1
    main_info = tip_context["branches"][0]
    assert main_info["name"] == "main"
    assert main_info["isTip"] is True
    assert main_info["descendantCount"] == 0
    assert main_info["current"] is True

    ancestors = service.get_cherry_pick_ancestors(USER_A, repo_id, commit=m2)
    assert m2 in ancestors["shas"] and m1 in ancestors["shas"]
    assert f1 not in ancestors["shas"] and f2 not in ancestors["shas"]

    searched = service.search_commits(USER_A, repo_id, query="feature second")
    assert [item["sha"] for item in searched] == [f2]
    searched_author = service.search_commits(USER_A, repo_id, query="Test User")
    assert {item["sha"] for item in searched_author} >= {f1, f2, m1, m2}
    searched_sha = service.search_commits(USER_A, repo_id, query=f2[:8])
    assert any(item["sha"] == f2 for item in searched_sha)
    recent = service.search_commits(USER_A, repo_id, query="", limit=3)
    assert len(recent) == 3


def test_cherry_pick_append_and_new_branch(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    (path / "m1.txt").write_text("m1\n", encoding="utf-8")
    _git(path, "add", "m1.txt")
    _git(path, "commit", "-m", "main m1")
    m1 = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "-c", "feature/pick")
    (path / "p1.txt").write_text("pick 1\n", encoding="utf-8")
    _git(path, "add", "p1.txt")
    _git(path, "commit", "-m", "pick one")
    p1 = _git(path, "rev-parse", "HEAD")
    (path / "p2.txt").write_text("pick 2\n", encoding="utf-8")
    _git(path, "add", "p2.txt")
    _git(path, "commit", "-m", "pick two")
    p2 = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "main")
    (path / "m2.txt").write_text("m2\n", encoding="utf-8")
    _git(path, "add", "m2.txt")
    _git(path, "commit", "-m", "main m2")
    m2 = _git(path, "rev-parse", "HEAD")

    appended = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=m2,
        commits=[m2, p1, p2],
        target_branch_ref="refs/heads/main",
        expected_branch_tip_sha=m2,
        mode="overwrite",
        confirmed_overwrite=True,
    )
    assert appended["status"] == "completed"
    assert appended["result"]["branchName"] == "main"
    new_tip = appended["result"]["newTip"]
    assert _git(path, "rev-parse", "main") == new_tip
    assert _git(path, "rev-parse", "HEAD") == new_tip
    assert _git(path, "rev-parse", f"{new_tip}~2") == m2
    subjects = _git(path, "log", "--format=%s", "--reverse", f"{m1}..main").splitlines()
    assert subjects == ["main m2", "pick one", "pick two"]
    assert (path / "p1.txt").read_text(encoding="utf-8") == "pick 1\n"
    assert (path / "p2.txt").read_text(encoding="utf-8") == "pick 2\n"
    main_after = new_tip

    new_branch = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=m2,
        commits=[m2, p1],
        target_branch_ref="refs/heads/main",
        expected_branch_tip_sha=main_after,
        mode="new_branch",
        new_branch_name="feature/picked",
    )
    assert new_branch["status"] == "completed"
    assert new_branch["result"]["createdNewBranch"] is True
    assert _git(path, "rev-parse", "main") == main_after
    branch_subjects = _git(path, "log", "--format=%s", "--reverse", f"{m1}..feature/picked").splitlines()
    assert branch_subjects == ["main m2", "pick one"]
    assert _git(path, "show", "feature/picked:p1.txt") == "pick 1"


def test_cherry_pick_descendants_overwrite_reorder_and_new_branch(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    _git(path, "switch", "-c", "work")
    (path / "a.txt").write_text("a1\n", encoding="utf-8")
    _git(path, "add", "a.txt")
    _git(path, "commit", "-m", "work a")
    a = _git(path, "rev-parse", "HEAD")
    (path / "b.txt").write_text("b1\n", encoding="utf-8")
    _git(path, "add", "b.txt")
    _git(path, "commit", "-m", "work b")
    b = _git(path, "rev-parse", "HEAD")
    (path / "c.txt").write_text("c1\n", encoding="utf-8")
    _git(path, "add", "c.txt")
    _git(path, "commit", "-m", "work c")
    old_tip = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "main")
    (path / "main.txt").write_text("main\n", encoding="utf-8")
    _git(path, "add", "main.txt")
    _git(path, "commit", "-m", "main commit")
    main_tip = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "-c", "other", "main")
    (path / "x.txt").write_text("x1\n", encoding="utf-8")
    _git(path, "add", "x.txt")
    _git(path, "commit", "-m", "other x")
    x = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "main")

    # Reject non-tip overwrite when descendants are not kept.
    with pytest.raises(ToolboxError) as exc:
        service.apply_cherry_pick(
            USER_A,
            repo_id,
            anchor_commit=a,
            commits=[a, x],
            target_branch_ref="refs/heads/work",
            expected_branch_tip_sha=old_tip,
            keep_descendants=False,
            mode="overwrite",
            confirmed_overwrite=True,
        )
    assert exc.value.code == "INVALID_MODE"

    # Non-tip, do not keep descendants: new branch only.
    detached = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=a,
        commits=[a, x],
        target_branch_ref="refs/heads/work",
        expected_branch_tip_sha=old_tip,
        keep_descendants=False,
        mode="new_branch",
        new_branch_name="picked/drop-later",
    )
    assert detached["status"] == "completed"
    assert _git(path, "rev-parse", "refs/heads/work") == old_tip
    subjects = _git(path, "log", "--format=%s", "--reverse", "main..picked/drop-later").splitlines()
    assert subjects == ["work a", "other x"]

    # Keep descendants and overwrite original branch: insert x after a, replay b, c.
    kept = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=a,
        commits=[a, x],
        target_branch_ref="refs/heads/work",
        expected_branch_tip_sha=old_tip,
        keep_descendants=True,
        mode="overwrite",
        confirmed_overwrite=True,
    )
    assert kept["status"] == "completed"
    assert kept["result"]["branchName"] == "work"
    assert kept["result"]["newTip"] != old_tip
    subjects = _git(path, "log", "--format=%s", "--reverse", "main..work").splitlines()
    assert subjects == ["work a", "other x", "work b", "work c"]
    assert _git(path, "rev-parse", f"{kept['result']['newTip']}~3") == a
    assert _git(path, "show", "work:x.txt") == "x1"
    assert _git(path, "rev-parse", "main") == main_tip

    # Reorder anchor: [x, a] replaces a with x then a (new hash), then replay b, c.
    new_work_tip = kept["result"]["newTip"]
    reordered = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=a,
        commits=[x, a],
        target_branch_ref="refs/heads/work",
        expected_branch_tip_sha=new_work_tip,
        keep_descendants=True,
        mode="new_branch",
        new_branch_name="picked/reordered",
    )
    assert reordered["status"] == "completed"
    subjects = _git(path, "log", "--format=%s", "--reverse", "main..picked/reordered").splitlines()
    assert subjects == ["other x", "work a", "work b", "work c"]
    assert _git(path, "rev-parse", "refs/heads/work") == new_work_tip
    # Reordered anchor is a recreated commit (different parent/hash).
    assert _git(path, "rev-parse", "picked/reordered~2") != a

    # Branch changed conflict check.
    with pytest.raises(ToolboxError) as exc:
        service.apply_cherry_pick(
            USER_A,
            repo_id,
            anchor_commit=b,
            commits=[b, x],
            target_branch_ref="refs/heads/work",
            expected_branch_tip_sha=old_tip,
            keep_descendants=True,
            mode="new_branch",
            new_branch_name="picked/stale",
        )
    assert exc.value.code == "BRANCH_CHANGED"


def test_cherry_pick_squash_and_validation(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    _git(path, "switch", "-c", "squash-src")
    (path / "one.txt").write_text("one\n", encoding="utf-8")
    _git(path, "add", "one.txt")
    _git(path, "commit", "-m", "one")
    one = _git(path, "rev-parse", "HEAD")
    (path / "two.txt").write_text("two\n", encoding="utf-8")
    _git(path, "add", "two.txt")
    _git(path, "commit", "-m", "two")
    two = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "main")

    squashed = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=one,
        commits=[one, two],
        target_branch_ref="refs/heads/squash-src",
        expected_branch_tip_sha=two,
        squash=True,
        squash_message="squashed one and two",
        mode="new_branch",
        new_branch_name="squash-result",
    )
    assert squashed["status"] == "completed"
    tip = squashed["result"]["newTip"]
    assert _git(path, "log", "-1", "--format=%s", tip) == "squashed one and two"
    assert _git(path, "rev-parse", f"{tip}^") == _git(path, "rev-parse", f"{one}^")
    assert _git(path, "show", f"{tip}:one.txt") == "one"
    assert _git(path, "show", f"{tip}:two.txt") == "two"
    assert _git(path, "show", "-s", "--format=%an", tip) == "Test User"

    # Validations: duplicate commit, missing anchor, single-commit squash, root reorder.
    with pytest.raises(ToolboxError) as exc:
        service.apply_cherry_pick(
            USER_A, repo_id, anchor_commit=one, commits=[one, one],
            target_branch_ref="refs/heads/squash-src", expected_branch_tip_sha=two,
            mode="new_branch", new_branch_name="dup",
        )
    assert exc.value.code == "INVALID_INPUT"
    with pytest.raises(ToolboxError) as exc:
        service.apply_cherry_pick(
            USER_A, repo_id, anchor_commit=one, commits=[two],
            target_branch_ref="refs/heads/squash-src", expected_branch_tip_sha=two,
            mode="new_branch", new_branch_name="missing-anchor",
        )
    assert exc.value.code == "INVALID_INPUT"
    with pytest.raises(ToolboxError) as exc:
        service.apply_cherry_pick(
            USER_A, repo_id, anchor_commit=one, commits=[one],
            target_branch_ref="refs/heads/squash-src", expected_branch_tip_sha=two,
            squash=True, squash_message="x",
            mode="new_branch", new_branch_name="single-squash",
        )
    assert exc.value.code == "INVALID_INPUT"
    # Dirty worktree blocks overwriting the current checked-out branch.
    _git(path, "switch", "squash-src")
    (path / "dirty.txt").write_text("dirty\n", encoding="utf-8")
    with pytest.raises(ToolboxError) as exc:
        service.apply_cherry_pick(
            USER_A, repo_id, anchor_commit=two, commits=[two, one],
            target_branch_ref="refs/heads/squash-src", expected_branch_tip_sha=two,
            mode="overwrite", confirmed_overwrite=True,
        )
    assert exc.value.code == "DIRTY_WORKTREE"
    (path / "dirty.txt").unlink()


def test_cherry_pick_sequential_conflicts_skip_abort(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    (path / "README.md").write_text("main base\n", encoding="utf-8")
    _git(path, "add", "README.md")
    _git(path, "commit", "-m", "main base")
    base = _git(path, "rev-parse", "HEAD")
    initial = _git(path, "rev-parse", "HEAD~1")
    _git(path, "switch", "-c", "conflict-src", initial)
    (path / "README.md").write_text("source x\n", encoding="utf-8")
    _git(path, "add", "README.md")
    _git(path, "commit", "-m", "source x")
    x = _git(path, "rev-parse", "HEAD")
    (path / "README.md").write_text("source y\n", encoding="utf-8")
    _git(path, "add", "README.md")
    _git(path, "commit", "-m", "source y")
    y = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "main")

    first = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=base,
        commits=[base, x, y],
        target_branch_ref="refs/heads/main",
        expected_branch_tip_sha=base,
        mode="new_branch",
        new_branch_name="conflict-resolved",
    )
    assert first["status"] == "paused"
    operation = service.get_operation_state(USER_A, repo_id)
    assert operation["kind"] == "cherry-pick"
    assert operation["cherryPick"]["phase"] == "pick"
    assert operation["cherryPick"]["currentStep"] == 2
    assert any(item["path"] == "README.md" for item in operation["conflicts"])
    assert [step["status"] for step in operation["cherryPick"]["steps"]] == ["done", "conflict", "pending"]
    preview = service.get_conflict_file(USER_A, repo_id, "README.md", strategy="theirs")
    assert preview["previewStrategy"] == "theirs"
    assert "source x" in preview["content"]
    assert "<<<<<<<" in service.get_conflict_file(USER_A, repo_id, "README.md")["content"]

    # Other mutations are blocked while paused.
    with pytest.raises(ToolboxError) as exc:
        service.create_branch(USER_A, repo_id, name="blocked-while-cherry-pick")
    assert exc.value.code == "REPO_BUSY"

    resolved_state = service.resolve_conflict(USER_A, repo_id, "README.md", strategy="manual", content="resolved one\n")
    assert resolved_state["operation"]["cherryPick"]["resolvedConflictFiles"] == ["README.md"]
    assert [step["status"] for step in resolved_state["operation"]["cherryPick"]["steps"]] == ["done", "resolved", "pending"]
    resolved_view = service.get_conflict_file(USER_A, repo_id, "README.md")
    assert resolved_view["resolved"] is True
    assert resolved_view["content"] == "resolved one\n"
    second = service.continue_operation(USER_A, repo_id, "continue")
    assert second["status"] == "paused"
    operation = service.get_operation_state(USER_A, repo_id)
    assert operation["cherryPick"]["currentStep"] == 3
    assert operation["cherryPick"]["resolvedConflictFiles"] == []
    assert [step["status"] for step in operation["cherryPick"]["steps"]] == ["done", "done", "conflict"]
    assert any(item["path"] == "README.md" for item in operation["conflicts"])
    service.resolve_conflict(USER_A, repo_id, "README.md", strategy="manual", content="resolved two\n")
    done = service.continue_operation(USER_A, repo_id, "continue")
    assert done["status"] == "completed"
    assert done["result"]["branchName"] == "conflict-resolved"
    assert _git(path, "show", "conflict-resolved:README.md") == "resolved two"
    assert _git(path, "rev-parse", "main") == base
    assert service.get_operation_state(USER_A, repo_id)["kind"] == "none"

    # Skip path: skip first conflicting pick, skip second, branch completes.
    skipped = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=base,
        commits=[base, x, y],
        target_branch_ref="refs/heads/main",
        expected_branch_tip_sha=base,
        mode="new_branch",
        new_branch_name="conflict-skipped",
    )
    assert skipped["status"] == "paused"
    step1 = service.continue_operation(USER_A, repo_id, "skip")
    assert step1["status"] == "paused"
    step2 = service.continue_operation(USER_A, repo_id, "skip")
    assert step2["status"] == "completed"
    assert _git(path, "show", "conflict-skipped:README.md") == "main base"

    # Abort path: cleans op and worktree, does not create branch.
    aborted_start = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=base,
        commits=[base, x],
        target_branch_ref="refs/heads/main",
        expected_branch_tip_sha=base,
        mode="new_branch",
        new_branch_name="conflict-aborted",
    )
    assert aborted_start["status"] == "paused"
    aborted = service.continue_operation(USER_A, repo_id, "abort")
    assert aborted["status"] == "done"
    assert aborted["aborted"] is True
    assert service.get_operation_state(USER_A, repo_id)["kind"] == "none"
    with pytest.raises(subprocess.CalledProcessError):
        _git(path, "rev-parse", "--verify", "refs/heads/conflict-aborted")


def test_cherry_pick_replay_conflict_continue_and_abort(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]
    initial = _git(path, "rev-parse", "HEAD")

    _git(path, "switch", "-c", "work/replay")
    (path / "a.txt").write_text("a\n", encoding="utf-8")
    _git(path, "add", "a.txt")
    _git(path, "commit", "-m", "work add a")
    a = _git(path, "rev-parse", "HEAD")
    (path / "README.md").write_text("work readme\n", encoding="utf-8")
    _git(path, "add", "README.md")
    _git(path, "commit", "-m", "work modify readme")
    (path / "c.txt").write_text("c\n", encoding="utf-8")
    _git(path, "add", "c.txt")
    _git(path, "commit", "-m", "work add c")
    work_tip = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "-c", "other/replay", initial)
    (path / "README.md").write_text("other readme\n", encoding="utf-8")
    _git(path, "add", "README.md")
    _git(path, "commit", "-m", "other modify readme")
    x = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "main")

    paused = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=a,
        commits=[a, x],
        target_branch_ref="refs/heads/work/replay",
        expected_branch_tip_sha=work_tip,
        keep_descendants=True,
        mode="new_branch",
        new_branch_name="replay-resolved",
    )
    assert paused["status"] == "paused"
    operation = service.get_operation_state(USER_A, repo_id)
    assert operation["cherryPick"]["phase"] == "replay"
    assert operation["cherryPick"]["descendantCount"] == 2
    assert any(item["path"] == "README.md" for item in operation["conflicts"])
    assert "<<<<<<<" in service.get_conflict_file(USER_A, repo_id, "README.md")["content"]
    service.resolve_conflict(USER_A, repo_id, "README.md", strategy="manual", content="replay resolved\n")
    done = service.continue_operation(USER_A, repo_id, "continue")
    assert done["status"] == "completed"
    assert done["result"]["branchName"] == "replay-resolved"
    assert _git(path, "show", "replay-resolved:README.md") == "replay resolved"
    assert _git(path, "show", "replay-resolved:c.txt") == "c"
    subjects = _git(path, "log", "--format=%s", "--reverse", "main..replay-resolved").splitlines()
    assert subjects == ["work add a", "other modify readme", "work modify readme", "work add c"]
    assert _git(path, "rev-parse", "work/replay") == work_tip

    # Abort while a replay conflict is pending.
    paused_again = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=a,
        commits=[a, x],
        target_branch_ref="refs/heads/work/replay",
        expected_branch_tip_sha=work_tip,
        keep_descendants=True,
        mode="new_branch",
        new_branch_name="replay-aborted",
    )
    assert paused_again["status"] == "paused"
    aborted = service.continue_operation(USER_A, repo_id, "abort")
    assert aborted["status"] == "done"
    assert service.get_operation_state(USER_A, repo_id)["kind"] == "none"
    assert _git(path, "rev-parse", "work/replay") == work_tip


def test_cherry_pick_squash_exclude_anchor(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    _git(path, "switch", "-c", "feature/exclude")
    (path / "a.txt").write_text("a\n", encoding="utf-8")
    _git(path, "add", "a.txt")
    _git(path, "commit", "-m", "anchor commit")
    anchor = _git(path, "rev-parse", "HEAD")
    (path / "b.txt").write_text("b\n", encoding="utf-8")
    _git(path, "add", "b.txt")
    _git(path, "commit", "-m", "first added")
    first = _git(path, "rev-parse", "HEAD")
    (path / "c.txt").write_text("c\n", encoding="utf-8")
    _git(path, "add", "c.txt")
    _git(path, "commit", "-m", "second added")
    second = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "main")

    result = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=anchor,
        commits=[anchor, first, second],
        target_branch_ref="refs/heads/feature/exclude",
        expected_branch_tip_sha=second,
        squash_mode="exclude",
        squash_message="merged added only",
        mode="new_branch",
        new_branch_name="exclude-result",
    )
    assert result["status"] == "completed"
    tip = result["result"]["newTip"]
    assert _git(path, "rev-parse", "exclude-result~1") == anchor
    assert _git(path, "log", "-1", "--format=%s", tip) == "merged added only"
    assert _git(path, "show", "exclude-result~1:a.txt") == "a"
    assert _git(path, "show", "exclude-result:b.txt") == "b"
    assert _git(path, "show", "exclude-result:c.txt") == "c"

    with pytest.raises(ToolboxError) as exc:
        service.apply_cherry_pick(
            USER_A,
            repo_id,
            anchor_commit=anchor,
            commits=[first, anchor, second],
            target_branch_ref="refs/heads/feature/exclude",
            expected_branch_tip_sha=second,
            squash_mode="exclude",
            squash_message="invalid order",
            mode="new_branch",
            new_branch_name="exclude-bad-order",
        )
    assert exc.value.code == "INVALID_INPUT"


def test_cherry_pick_unresolve_and_resolved_history_color(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    (path / "README.md").write_text("main base\n", encoding="utf-8")
    _git(path, "add", "README.md")
    _git(path, "commit", "-m", "main base")
    base = _git(path, "rev-parse", "HEAD")
    initial = _git(path, "rev-parse", "HEAD~1")
    _git(path, "switch", "-c", "conflict-history-src", initial)
    (path / "README.md").write_text("source x\n", encoding="utf-8")
    _git(path, "add", "README.md")
    _git(path, "commit", "-m", "source x")
    x = _git(path, "rev-parse", "HEAD")
    (path / "README.md").write_text("source y\n", encoding="utf-8")
    _git(path, "add", "README.md")
    _git(path, "commit", "-m", "source y")
    y = _git(path, "rev-parse", "HEAD")
    _git(path, "switch", "main")

    paused = service.apply_cherry_pick(
        USER_A,
        repo_id,
        anchor_commit=base,
        commits=[base, x, y],
        target_branch_ref="refs/heads/main",
        expected_branch_tip_sha=base,
        mode="new_branch",
        new_branch_name="restore-test",
    )
    assert paused["status"] == "paused"
    service.resolve_conflict(USER_A, repo_id, "README.md", strategy="manual", content="resolved one\n")
    state = service.get_operation_state(USER_A, repo_id)
    assert state["cherryPick"]["steps"][1]["status"] == "resolved"
    assert state["cherryPick"]["steps"][1]["resolvedConflictFiles"] == ["README.md"]
    ranges = state["cherryPick"]["resolvedFileRanges"].get("README.md", [])
    assert ranges and any(start <= 1 <= end for start, end in ranges)
    assert state["cherryPick"]["steps"][1]["resolvedFileRanges"].get("README.md") == ranges
    snapshot = service.get_cherry_pick_resolved_file(
        USER_A, repo_id, step_key=f"pick:{x}", path="README.md"
    )
    assert snapshot["content"] == "resolved one\n"
    assert snapshot["ranges"] == ranges

    # Unresolve restores the file to conflicted state and removes resolved records.
    restored = service.unresolve_conflict(USER_A, repo_id, "README.md")
    assert any(item["path"] == "README.md" for item in restored["operation"]["conflicts"])
    assert restored["operation"]["cherryPick"]["resolvedConflictFiles"] == []
    assert restored["operation"]["cherryPick"]["steps"][1]["status"] == "conflict"
    assert restored["operation"]["cherryPick"]["steps"][1]["resolvedConflictFiles"] == []
    assert restored["operation"]["cherryPick"]["resolvedFileRanges"].get("README.md") in (None, [])
    raw = service.get_conflict_file(USER_A, repo_id, "README.md")
    assert "<<<<<<<" in raw["content"]
    with pytest.raises(ToolboxError) as exc:
        service.continue_operation(USER_A, repo_id, "continue")
    assert exc.value.code == "GIT_CONFLICT"

    service.resolve_conflict(USER_A, repo_id, "README.md", strategy="manual", content="resolved one\n")
    second = service.continue_operation(USER_A, repo_id, "continue")
    assert second["status"] == "paused"
    next_state = service.get_operation_state(USER_A, repo_id)
    assert next_state["cherryPick"]["steps"][1]["status"] == "done"
    assert next_state["cherryPick"]["steps"][1]["resolvedConflictFiles"] == ["README.md"]
    history_ranges = next_state["cherryPick"]["steps"][1]["resolvedFileRanges"].get("README.md", [])
    assert history_ranges
    history_snapshot = service.get_cherry_pick_resolved_file(
        USER_A, repo_id, step_key=f"pick:{x}", path="README.md"
    )
    assert history_snapshot["content"] == "resolved one\n"
    assert history_snapshot["ranges"] == history_ranges
    assert next_state["cherryPick"]["steps"][2]["status"] == "conflict"
    assert next_state["cherryPick"]["resolvedConflictFiles"] == []
    service.resolve_conflict(USER_A, repo_id, "README.md", strategy="manual", content="resolved two\n")
    done = service.continue_operation(USER_A, repo_id, "continue")
    assert done["status"] == "completed"
    assert _git(path, "show", "restore-test:README.md") == "resolved two"



def test_working_tree_listing_and_current_branch_commit_edit(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    (path / "new-file.txt").write_text("new content\n", encoding="utf-8")
    (path / "sub").mkdir()
    (path / "sub" / "child.txt").write_text("child\n", encoding="utf-8")
    root = service.list_tree(USER_A, repo_id, ref="WORKING")
    assert root["ref"] == "WORKING"
    names = [item["name"] for item in root["entries"]]
    assert names == ["sub", "new-file.txt", "README.md"]
    sizes = {item["name"]: item["size"] for item in root["entries"]}
    assert sizes["new-file.txt"] == len("new content\n")
    sub = service.list_tree(USER_A, repo_id, ref="WORKING", path="sub")
    assert [item["name"] for item in sub["entries"]] == ["child.txt"]
    assert service.get_file(USER_A, repo_id, ref="WORKING", path="new-file.txt")["content"] == "new content\n"

    # Current branch historical commit edit overwrite syncs the checked-out worktree.
    (path / "new-file.txt").unlink()
    (path / "sub" / "child.txt").unlink()
    (path / "sub").rmdir()
    (path / "a.txt").write_text("a1\n", encoding="utf-8")
    _git(path, "add", "a.txt")
    _git(path, "commit", "-m", "add a")
    c1 = _git(path, "rev-parse", "HEAD")
    (path / "b.txt").write_text("b1\n", encoding="utf-8")
    _git(path, "add", "b.txt")
    _git(path, "commit", "-m", "add b")
    tip = _git(path, "rev-parse", "HEAD")
    branches = service.list_branches(USER_A, repo_id)
    main = next(item for item in branches if item["name"] == "main")

    (path / "dirty.txt").write_text("dirty\n", encoding="utf-8")
    with pytest.raises(ToolboxError) as exc:
        service.commit_edit_commit(
            USER_A,
            repo_id,
            branch_ref=main["fullRef"],
            selected_commit=c1,
            expected_branch_tip_sha=tip,
            message="edit current dirty",
            files=[{"path": "a.txt", "content": "a-edited\n"}],
            mode="overwrite",
            confirmed_overwrite=True,
        )
    assert exc.value.code == "DIRTY_WORKTREE"
    (path / "dirty.txt").unlink()

    edited = service.commit_edit_commit(
        USER_A,
        repo_id,
        branch_ref=main["fullRef"],
        selected_commit=c1,
        expected_branch_tip_sha=tip,
        message="edit current clean",
        files=[{"path": "a.txt", "content": "a-edited\n"}],
        mode="overwrite",
        confirmed_overwrite=True,
    )
    assert edited["status"] == "completed"
    assert edited["createdNewBranch"] is False
    assert _git(path, "rev-parse", "refs/heads/main") == edited["newTip"]
    assert _git(path, "rev-parse", "HEAD") == edited["newTip"]
    assert (path / "a.txt").read_text(encoding="utf-8") == "a-edited\n"
    assert (path / "b.txt").read_text(encoding="utf-8") == "b1\n"
    assert service.get_status(USER_A, repo_id)["clean"] is True

    (path / "README.md").write_text("index content\n", encoding="utf-8")
    service.stage_paths(USER_A, repo_id, ["README.md"])
    index_file = service.get_file(USER_A, repo_id, ref="INDEX", path="README.md")
    assert index_file["content"] == "index content\n"
    service.unstage_paths(USER_A, repo_id, ["README.md"])
    _git(path, "checkout", "--", "README.md")


def test_add_untracked_file_to_gitignore(tmp_path: Path) -> None:
    path = make_repo(tmp_path / "repo")
    server = create_server(USER_A)
    repo = register(USER_A, server, path)
    repo_id = repo["id"]

    (path / "ignored.log").write_text("log\n", encoding="utf-8")
    (path / "keep.txt").write_text("keep\n", encoding="utf-8")
    (path / "logs").mkdir()
    (path / "logs" / "app.log").write_text("app log\n", encoding="utf-8")

    before = service.get_status(USER_A, repo_id)
    untracked = {item["path"] for item in before["files"] if item["untracked"]}
    assert {"ignored.log", "keep.txt", "logs/app.log"} <= untracked

    result = service.add_to_gitignore(USER_A, repo_id, path="ignored.log")
    assert result["added"] is True
    assert result["pattern"] == "/ignored.log"
    assert (path / ".gitignore").read_text(encoding="utf-8") == "/ignored.log\n"
    after = service.get_status(USER_A, repo_id)
    after_untracked = {item["path"] for item in after["files"] if item["untracked"]}
    assert "ignored.log" not in after_untracked
    assert "keep.txt" in after_untracked
    assert ".gitignore" in after_untracked

    duplicate = service.add_to_gitignore(USER_A, repo_id, path="ignored.log")
    assert duplicate["added"] is False
    assert (path / ".gitignore").read_text(encoding="utf-8") == "/ignored.log\n"

    nested = service.add_to_gitignore(USER_A, repo_id, path="logs/app.log")
    assert nested["added"] is True
    assert (path / ".gitignore").read_text(encoding="utf-8") == "/ignored.log\n/logs/app.log\n"

    multi = service.add_to_gitignore(
        USER_A,
        repo_id,
        content="*.tmp\nbuild/\n\n/ignored.log\n*.tmp\n",
    )
    assert multi["added"] is True
    assert multi["addedPatterns"] == ["*.tmp", "build/"]
    assert (path / ".gitignore").read_text(encoding="utf-8") == (
        "/ignored.log\n/logs/app.log\n*.tmp\nbuild/\n"
    )
    duplicate_multi = service.add_to_gitignore(USER_A, repo_id, content="*.tmp\nbuild/\n")
    assert duplicate_multi["added"] is False
    assert duplicate_multi["addedPatterns"] == []
    with pytest.raises(ToolboxError) as exc:
        service.add_to_gitignore(USER_A, repo_id, content="  \n\n")
    assert exc.value.code == "INVALID_INPUT"

    with pytest.raises(ToolboxError) as exc:
        service.add_to_gitignore(USER_A, repo_id, path=".gitignore")
    assert exc.value.code == "INVALID_PATH"
    with pytest.raises(ToolboxError) as exc:
        service.add_to_gitignore(USER_A, repo_id, path="../outside")
    assert exc.value.code == "INVALID_PATH"
