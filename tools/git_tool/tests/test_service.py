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
            message="should be rejected",
            files=[{"path": "README.md", "content": "nope\n"}],
        )
    assert exc.value.code == "CURRENT_BRANCH_EDIT"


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
