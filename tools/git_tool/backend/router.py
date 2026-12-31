from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Query, Request, WebSocket
from pydantic import BaseModel, Field

from backend.app.core.security import require_user
from tools.git_tool.backend import service

router = APIRouter()


# ---------------- payload models ----------------


class CreateRepositoryPayload(BaseModel):
    serverId: str = Field(min_length=1, max_length=120)
    repoPath: str = Field(min_length=1, max_length=2000)
    name: str = Field(default="", max_length=120)
    deployKeyId: str = Field(default="", max_length=120)
    defaultBranch: str = Field(default="", max_length=200)
    syncStrategy: Literal["merge", "rebase", "ff-only"] = "merge"


class CloneRepositoryPayload(BaseModel):
    serverId: str = Field(min_length=1, max_length=120)
    repoPath: str = Field(min_length=1, max_length=2000)
    remoteUrl: str = Field(min_length=1, max_length=2000)
    deployKeyId: str = Field(min_length=1, max_length=120)
    name: str = Field(default="", max_length=120)
    defaultBranch: str = Field(default="", max_length=200)
    syncStrategy: Literal["merge", "rebase", "ff-only"] = "merge"


class UpdateRepositoryPayload(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    deployKeyId: str = Field(default="", max_length=120)
    defaultBranch: str = Field(default="", max_length=200)
    syncStrategy: Literal["merge", "rebase", "ff-only"] = "merge"


class DeleteRepositoryPayload(BaseModel):
    deleteOnServer: bool = False
    confirmed: bool = False


class PathsPayload(BaseModel):
    paths: list[str] = Field(min_length=1, max_length=500)


class DiscardPayload(BaseModel):
    paths: list[str] = Field(min_length=1, max_length=500)
    confirmed: bool = False


class IgnorePathPayload(BaseModel):
    path: str = Field(default="", max_length=1000)
    content: str = Field(default="", max_length=10000)


class SaveFilePayload(BaseModel):
    path: str = Field(min_length=1, max_length=1000)
    content: str = Field(max_length=service.MAX_FILE_SIZE)


class DeleteFilePayload(BaseModel):
    path: str = Field(min_length=1, max_length=1000)
    confirmed: bool = False


class CommitPayload(BaseModel):
    message: str = Field(min_length=1, max_length=5000)
    amend: bool = False


class ResetPayload(BaseModel):
    ref: str = Field(min_length=1, max_length=200)
    mode: Literal["soft", "mixed", "hard"]
    confirmed: bool = False


class StashPayload(BaseModel):
    message: str = Field(default="", max_length=300)


class BranchPayload(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    fromRef: str = Field(default="", max_length=200)
    checkout: bool = False
    trackingRef: str = Field(default="", max_length=300)
    createRemoteBranch: bool = False
    remote: str = Field(default="", max_length=64)
    remoteBranch: str = Field(default="", max_length=200)


class RenameBranchPayload(BaseModel):
    newName: str = Field(min_length=1, max_length=200)


class DeleteBranchPayload(BaseModel):
    force: bool = False
    confirmed: bool = False


class MergePayload(BaseModel):
    sourceRef: str = Field(min_length=1, max_length=200)
    mode: Literal["ff-only", "no-ff"] = "no-ff"


class TagPayload(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    ref: str = Field(default="", max_length=200)
    message: str = Field(default="", max_length=1000)


class RebaseTodoItem(BaseModel):
    sha: str = Field(min_length=4, max_length=40)
    action: Literal["pick", "reword", "edit", "squash", "fixup", "drop"] = "pick"
    message: str = Field(default="", max_length=5000)


class RebaseStartPayload(BaseModel):
    baseRef: str = Field(min_length=1, max_length=200)
    headRef: str = Field(default="HEAD", max_length=200)
    todo: list[RebaseTodoItem] = Field(min_length=1, max_length=service.MAX_REBASE_COMMITS)


class TerminalCommandPayload(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    command: str = Field(min_length=1, max_length=500)


class BranchCommitFilePayload(BaseModel):
    path: str = Field(min_length=1, max_length=1000)
    content: str = Field(max_length=service.MAX_FILE_SIZE)


class BranchCommitPayload(BaseModel):
    branchRef: str = Field(min_length=1, max_length=300)
    baseSha: str = Field(min_length=4, max_length=40)
    message: str = Field(min_length=1, max_length=5000)
    files: list[BranchCommitFilePayload] = Field(min_length=1, max_length=200)
    push: bool = False


class CommitEditFilePayload(BaseModel):
    path: str = Field(min_length=1, max_length=1000)
    content: str | None = Field(default=None, max_length=service.MAX_FILE_SIZE)
    deleted: bool = False


class CommitEditPayload(BaseModel):
    branchRef: str = Field(default="", max_length=300)
    selectedCommit: str = Field(min_length=1, max_length=300)
    selectedCommitLabel: str = Field(default="", max_length=200)
    expectedBranchTipSha: str = Field(default="", max_length=40)
    message: str = Field(min_length=1, max_length=5000)
    files: list[CommitEditFilePayload] = Field(min_length=1, max_length=200)
    mode: Literal["new_branch", "overwrite"] = "new_branch"
    newBranchName: str = Field(default="", max_length=200)
    push: bool = False
    confirmedOverwrite: bool = False
    confirmedForcePush: bool = False


class CherryPickPayload(BaseModel):
    commits: list[str] = Field(min_length=1, max_length=100)


class CherryPickApplyPayload(BaseModel):
    anchorCommit: str = Field(min_length=4, max_length=64)
    commits: list[str] = Field(min_length=1, max_length=service.MAX_CHERRY_PICK_COMMITS)
    targetBranchRef: str = Field(default="", max_length=300)
    expectedBranchTipSha: str = Field(default="", max_length=64)
    keepDescendants: bool = False
    squash: bool = False
    squashMode: Literal["none", "include", "exclude"] | None = None
    squashMessage: str = Field(default="", max_length=5000)
    mode: Literal["new_branch", "overwrite"] = "new_branch"
    newBranchName: str = Field(default="", max_length=200)
    push: bool = False
    confirmedOverwrite: bool = False
    confirmedForcePush: bool = False


class ResolveConflictPayload(BaseModel):
    strategy: Literal["ours", "theirs", "both", "manual"]
    content: str = Field(default="", max_length=service.MAX_FILE_SIZE)


class RemotePayload(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    url: str = Field(min_length=1, max_length=2000)


class UpdateRemotePayload(BaseModel):
    url: str = Field(min_length=1, max_length=2000)


class FetchPayload(BaseModel):
    remote: str = Field(default="", max_length=64)
    branch: str = Field(default="", max_length=200)


class PullPayload(BaseModel):
    strategy: Literal["ff-only", "merge", "rebase"] = "merge"
    remote: str = Field(default="", max_length=64)
    branch: str = Field(default="", max_length=200)


class PushPayload(BaseModel):
    remote: str = Field(default="", max_length=64)
    branch: str = Field(default="", max_length=200)
    setUpstream: bool = False
    forceWithLease: bool = False
    confirmed: bool = False


# ---------------- servers & repositories ----------------


@router.get("/servers")
def list_servers(request: Request) -> dict[str, Any]:
    user = require_user(request)
    return {"servers": service.list_servers(user)}


@router.get("/repositories")
def list_repositories(request: Request) -> dict[str, Any]:
    user = require_user(request)
    return {"repositories": service.list_repositories(user)}


@router.post("/repositories", status_code=201)
def create_repository(request: Request, payload: CreateRepositoryPayload) -> dict[str, Any]:
    user = require_user(request)
    repo = service.create_repository(
        user,
        server_id=payload.serverId,
        repo_path=payload.repoPath,
        name=payload.name,
        deploy_key_id=payload.deployKeyId,
        default_branch=payload.defaultBranch,
        sync_strategy=payload.syncStrategy,
    )
    return {"repository": repo}


@router.post("/repositories/clone", status_code=201)
def clone_repository(request: Request, payload: CloneRepositoryPayload) -> dict[str, Any]:
    user = require_user(request)
    repo = service.clone_repository(
        user,
        server_id=payload.serverId,
        repo_path=payload.repoPath,
        remote_url=payload.remoteUrl,
        deploy_key_id=payload.deployKeyId,
        name=payload.name,
        default_branch=payload.defaultBranch,
        sync_strategy=payload.syncStrategy,
    )
    return {"repository": repo}


@router.get("/repositories/{repo_id}")
def get_repository(request: Request, repo_id: str) -> dict[str, Any]:
    user = require_user(request)
    return {"repository": service.get_repository(user, repo_id)}


@router.put("/repositories/{repo_id}")
def update_repository(request: Request, repo_id: str, payload: UpdateRepositoryPayload) -> dict[str, Any]:
    user = require_user(request)
    repo = service.update_repository(user, repo_id, payload.model_dump())
    return {"repository": repo}


@router.delete("/repositories/{repo_id}")
def delete_repository(
    request: Request,
    repo_id: str,
    payload: DeleteRepositoryPayload | None = None,
) -> dict[str, Any]:
    user = require_user(request)
    payload = payload or DeleteRepositoryPayload()
    return service.delete_repository(
        user,
        repo_id,
        delete_on_server=payload.deleteOnServer,
        confirmed=payload.confirmed,
    )


@router.get("/repositories/{repo_id}/overview")
def get_overview(request: Request, repo_id: str) -> dict[str, Any]:
    user = require_user(request)
    return service.get_overview(user, repo_id)


@router.get("/repositories/{repo_id}/status")
def get_status(request: Request, repo_id: str) -> dict[str, Any]:
    user = require_user(request)
    return {"status": service.get_status(user, repo_id)}


# ---------------- diff / files / staging ----------------


@router.get("/repositories/{repo_id}/diff")
def get_diff(
    request: Request,
    repo_id: str,
    scope: str = Query(default="working"),
    path: str = Query(default=""),
    ref: str = Query(default=""),
) -> dict[str, Any]:
    user = require_user(request)
    return service.get_diff(user, repo_id, scope=scope, path=path, ref=ref)


@router.post("/repositories/{repo_id}/stage")
def stage(request: Request, repo_id: str, payload: PathsPayload) -> dict[str, Any]:
    user = require_user(request)
    return {"status": service.stage_paths(user, repo_id, payload.paths)}


@router.post("/repositories/{repo_id}/unstage")
def unstage(request: Request, repo_id: str, payload: PathsPayload) -> dict[str, Any]:
    user = require_user(request)
    return {"status": service.unstage_paths(user, repo_id, payload.paths)}


@router.post("/repositories/{repo_id}/discard")
def discard(request: Request, repo_id: str, payload: DiscardPayload) -> dict[str, Any]:
    user = require_user(request)
    return {"status": service.discard_paths(user, repo_id, payload.paths, payload.confirmed)}


@router.post("/repositories/{repo_id}/gitignore")
def add_to_gitignore(request: Request, repo_id: str, payload: IgnorePathPayload) -> dict[str, Any]:
    user = require_user(request)
    return service.add_to_gitignore(user, repo_id, path=payload.path, content=payload.content)


@router.get("/repositories/{repo_id}/tree")
def get_tree(
    request: Request,
    repo_id: str,
    ref: str = Query(default=""),
    path: str = Query(default=""),
) -> dict[str, Any]:
    user = require_user(request)
    return service.list_tree(user, repo_id, ref=ref, path=path)


@router.get("/repositories/{repo_id}/file")
def get_file(
    request: Request,
    repo_id: str,
    ref: str = Query(default=""),
    path: str = Query(default=""),
) -> dict[str, Any]:
    user = require_user(request)
    return service.get_file(user, repo_id, ref=ref, path=path)


@router.put("/repositories/{repo_id}/file")
def save_file(request: Request, repo_id: str, payload: SaveFilePayload) -> dict[str, Any]:
    user = require_user(request)
    return service.save_file(user, repo_id, path=payload.path, content=payload.content)


@router.delete("/repositories/{repo_id}/file")
def delete_file(request: Request, repo_id: str, payload: DeleteFilePayload) -> dict[str, Any]:
    user = require_user(request)
    return service.delete_file(user, repo_id, path=payload.path, confirmed=payload.confirmed)


# ---------------- commits / history / stash / reset ----------------


@router.post("/repositories/{repo_id}/commit", status_code=201)
def create_commit(request: Request, repo_id: str, payload: CommitPayload) -> dict[str, Any]:
    user = require_user(request)
    return service.create_commit(user, repo_id, message=payload.message, amend=payload.amend)


@router.get("/repositories/{repo_id}/commits")
def list_commits(
    request: Request,
    repo_id: str,
    ref: str = Query(default=""),
    refs: list[str] = Query(default=[]),
    page: int = Query(default=1, ge=1),
    pageSize: int = Query(default=30, ge=1, le=100),
    author: str = Query(default=""),
    since: str = Query(default=""),
    until: str = Query(default=""),
    path: str = Query(default=""),
    query: str = Query(default=""),
) -> dict[str, Any]:
    user = require_user(request)
    return service.list_commits(
        user,
        repo_id,
        ref=ref,
        refs=refs,
        page=page,
        page_size=pageSize,
        author=author,
        since=since,
        until=until,
        path=path,
        query=query,
    )


@router.get("/repositories/{repo_id}/commits/search")
def search_commits(
    request: Request,
    repo_id: str,
    q: str = Query(default="", max_length=200),
    limit: int = Query(default=30, ge=1, le=100),
) -> dict[str, Any]:
    user = require_user(request)
    return {"items": service.search_commits(user, repo_id, query=q, limit=limit)}


@router.get("/repositories/{repo_id}/commits/{sha}")
def get_commit(request: Request, repo_id: str, sha: str) -> dict[str, Any]:
    user = require_user(request)
    return {"commit": service.get_commit(user, repo_id, sha)}


@router.get("/repositories/{repo_id}/commits/{sha}/diff")
def get_commit_diff(request: Request, repo_id: str, sha: str) -> dict[str, Any]:
    user = require_user(request)
    detail = service.get_commit(user, repo_id, sha)
    return {
        "sha": detail["sha"],
        "diff": detail["diff"],
        "truncated": detail["diffTruncated"],
        "files": detail["files"],
    }


@router.post("/repositories/{repo_id}/commits/{sha}/revert")
def revert_commit(request: Request, repo_id: str, sha: str) -> dict[str, Any]:
    user = require_user(request)
    return service.revert_commit(user, repo_id, sha)


@router.post("/repositories/{repo_id}/reset")
def reset_repository(request: Request, repo_id: str, payload: ResetPayload) -> dict[str, Any]:
    user = require_user(request)
    return service.reset_repo(user, repo_id, ref=payload.ref, mode=payload.mode, confirmed=payload.confirmed)


@router.get("/repositories/{repo_id}/stashes")
def list_stashes(request: Request, repo_id: str) -> dict[str, Any]:
    user = require_user(request)
    return {"stashes": service.list_stashes(user, repo_id)}


@router.post("/repositories/{repo_id}/stashes", status_code=201)
def create_stash(request: Request, repo_id: str, payload: StashPayload) -> dict[str, Any]:
    user = require_user(request)
    return service.create_stash(user, repo_id, message=payload.message)


@router.post("/repositories/{repo_id}/stashes/{index}/apply")
def apply_stash(request: Request, repo_id: str, index: int) -> dict[str, Any]:
    user = require_user(request)
    return service.apply_stash(user, repo_id, index, pop=False)


@router.post("/repositories/{repo_id}/stashes/{index}/pop")
def pop_stash(request: Request, repo_id: str, index: int) -> dict[str, Any]:
    user = require_user(request)
    return service.apply_stash(user, repo_id, index, pop=True)


@router.delete("/repositories/{repo_id}/stashes/{index}")
def drop_stash(request: Request, repo_id: str, index: int) -> dict[str, Any]:
    user = require_user(request)
    return service.drop_stash(user, repo_id, index)


# ---------------- branches / tags / merge ----------------


@router.get("/repositories/{repo_id}/branches")
def list_branches(request: Request, repo_id: str) -> dict[str, Any]:
    user = require_user(request)
    return {"branches": service.list_branches(user, repo_id)}


@router.post("/repositories/{repo_id}/branches", status_code=201)
def create_branch(request: Request, repo_id: str, payload: BranchPayload) -> dict[str, Any]:
    user = require_user(request)
    return service.create_branch(
        user,
        repo_id,
        name=payload.name,
        from_ref=payload.fromRef,
        checkout=payload.checkout,
        tracking_ref=payload.trackingRef,
        create_remote_branch=payload.createRemoteBranch,
        remote=payload.remote,
        remote_branch=payload.remoteBranch,
    )


@router.post("/repositories/{repo_id}/branches/{name:path}/checkout")
def checkout_branch(request: Request, repo_id: str, name: str) -> dict[str, Any]:
    user = require_user(request)
    return service.checkout_branch(user, repo_id, name)


@router.patch("/repositories/{repo_id}/branches/{name:path}")
def rename_branch(request: Request, repo_id: str, name: str, payload: RenameBranchPayload) -> dict[str, Any]:
    user = require_user(request)
    return service.rename_branch(user, repo_id, name, payload.newName)


@router.delete("/repositories/{repo_id}/branches/{name:path}")
def delete_branch(
    request: Request,
    repo_id: str,
    name: str,
    payload: DeleteBranchPayload | None = None,
) -> dict[str, Any]:
    user = require_user(request)
    payload = payload or DeleteBranchPayload()
    return service.delete_branch(user, repo_id, name, force=payload.force, confirmed=payload.confirmed)


@router.post("/repositories/{repo_id}/merge")
def merge_branch(request: Request, repo_id: str, payload: MergePayload) -> dict[str, Any]:
    user = require_user(request)
    return service.merge_branch(user, repo_id, source_ref=payload.sourceRef, mode=payload.mode)


@router.get("/repositories/{repo_id}/tags")
def list_tags(request: Request, repo_id: str) -> dict[str, Any]:
    user = require_user(request)
    return {"tags": service.list_tags(user, repo_id)}


@router.post("/repositories/{repo_id}/tags", status_code=201)
def create_tag(request: Request, repo_id: str, payload: TagPayload) -> dict[str, Any]:
    user = require_user(request)
    return service.create_tag(user, repo_id, name=payload.name, ref=payload.ref, message=payload.message)


@router.delete("/repositories/{repo_id}/tags/{name:path}")
def delete_tag(request: Request, repo_id: str, name: str) -> dict[str, Any]:
    user = require_user(request)
    return service.delete_tag(user, repo_id, name)


# ---------------- rebase / cherry-pick / conflicts ----------------


@router.get("/repositories/{repo_id}/rebase/plan")
def get_rebase_plan(
    request: Request,
    repo_id: str,
    baseRef: str = Query(min_length=1),
    headRef: str = Query(default="HEAD"),
) -> dict[str, Any]:
    user = require_user(request)
    return service.get_rebase_plan(user, repo_id, base_ref=baseRef, head_ref=headRef)


@router.post("/repositories/{repo_id}/rebase/start")
def start_rebase(request: Request, repo_id: str, payload: RebaseStartPayload) -> dict[str, Any]:
    user = require_user(request)
    todo = [item.model_dump() for item in payload.todo]
    return service.start_interactive_rebase(
        user,
        repo_id,
        base_ref=payload.baseRef,
        head_ref=payload.headRef,
        todo=todo,
    )


@router.post("/repositories/{repo_id}/rebase/{action}")
def rebase_action(request: Request, repo_id: str, action: Literal["continue", "skip", "abort"]) -> dict[str, Any]:
    user = require_user(request)
    return service.continue_operation(user, repo_id, action)


@router.post("/repositories/{repo_id}/branch-commit", status_code=201)
def commit_files_to_branch(request: Request, repo_id: str, payload: BranchCommitPayload) -> dict[str, Any]:
    user = require_user(request)
    return service.commit_files_to_branch(
        user,
        repo_id,
        branch_ref=payload.branchRef,
        base_sha=payload.baseSha,
        message=payload.message,
        files=[item.model_dump() for item in payload.files],
        push=payload.push,
    )


@router.post("/repositories/{repo_id}/commit-edit", status_code=201)
def commit_edit(request: Request, repo_id: str, payload: CommitEditPayload) -> dict[str, Any]:
    user = require_user(request)
    return service.commit_edit_commit(
        user,
        repo_id,
        branch_ref=payload.branchRef,
        selected_commit=payload.selectedCommit,
        selected_commit_label=payload.selectedCommitLabel,
        expected_branch_tip_sha=payload.expectedBranchTipSha,
        message=payload.message,
        files=[
            {"path": item.path, "content": item.content, "deleted": item.deleted}
            for item in payload.files
        ],
        mode=payload.mode,
        new_branch_name=payload.newBranchName,
        push=payload.push,
        confirmed_overwrite=payload.confirmedOverwrite,
        confirmed_force_push=payload.confirmedForcePush,
    )


@router.post("/repositories/{repo_id}/cherry-pick")
def cherry_pick(request: Request, repo_id: str, payload: CherryPickPayload) -> dict[str, Any]:
    user = require_user(request)
    return service.cherry_pick(user, repo_id, commits=payload.commits)


@router.get("/repositories/{repo_id}/cherry-pick/context")
def get_cherry_pick_context(
    request: Request,
    repo_id: str,
    commit: str = Query(min_length=4, max_length=64),
) -> dict[str, Any]:
    user = require_user(request)
    return service.get_cherry_pick_context(user, repo_id, commit=commit)


@router.get("/repositories/{repo_id}/cherry-pick/resolved-file")
def get_cherry_pick_resolved_file(
    request: Request,
    repo_id: str,
    stepKey: str = Query(min_length=1, max_length=300),
    path: str = Query(min_length=1, max_length=1000),
) -> dict[str, Any]:
    user = require_user(request)
    return service.get_cherry_pick_resolved_file(user, repo_id, step_key=stepKey, path=path)


@router.get("/repositories/{repo_id}/cherry-pick/ancestors")
def get_cherry_pick_ancestors(
    request: Request,
    repo_id: str,
    commit: str = Query(min_length=4, max_length=64),
    limit: int = Query(default=2000, ge=1, le=5000),
) -> dict[str, Any]:
    user = require_user(request)
    return service.get_cherry_pick_ancestors(user, repo_id, commit=commit, limit=limit)


@router.post("/repositories/{repo_id}/cherry-pick/apply")
def apply_cherry_pick(
    request: Request,
    repo_id: str,
    payload: CherryPickApplyPayload,
) -> dict[str, Any]:
    user = require_user(request)
    return service.apply_cherry_pick(
        user,
        repo_id,
        anchor_commit=payload.anchorCommit,
        commits=payload.commits,
        target_branch_ref=payload.targetBranchRef,
        expected_branch_tip_sha=payload.expectedBranchTipSha,
        keep_descendants=payload.keepDescendants,
        squash=payload.squash,
        squash_mode=payload.squashMode or "",
        squash_message=payload.squashMessage,
        mode=payload.mode,
        new_branch_name=payload.newBranchName,
        push=payload.push,
        confirmed_overwrite=payload.confirmedOverwrite,
        confirmed_force_push=payload.confirmedForcePush,
    )


@router.get("/repositories/{repo_id}/operation")
def get_operation(request: Request, repo_id: str) -> dict[str, Any]:
    user = require_user(request)
    return service.get_operation_state(user, repo_id)


@router.get("/repositories/{repo_id}/conflicts/{path:path}")
def get_conflict_file(
    request: Request,
    repo_id: str,
    path: str,
    strategy: str = Query(default=""),
) -> dict[str, Any]:
    user = require_user(request)
    return service.get_conflict_file(user, repo_id, path, strategy=strategy)


@router.post("/repositories/{repo_id}/conflicts/{path:path}/unresolve")
def unresolve_conflict(request: Request, repo_id: str, path: str) -> dict[str, Any]:
    user = require_user(request)
    return service.unresolve_conflict(user, repo_id, path)


@router.post("/repositories/{repo_id}/conflicts/{path:path}/resolve")
def resolve_conflict(request: Request, repo_id: str, path: str, payload: ResolveConflictPayload) -> dict[str, Any]:
    user = require_user(request)
    return service.resolve_conflict(
        user,
        repo_id,
        path,
        strategy=payload.strategy,
        content=payload.content,
    )


@router.post("/repositories/{repo_id}/operations/{action}")
def operation_action(request: Request, repo_id: str, action: Literal["continue", "skip", "abort"]) -> dict[str, Any]:
    user = require_user(request)
    return service.continue_operation(user, repo_id, action)


# ---------------- remotes / sync ----------------


@router.get("/repositories/{repo_id}/remotes")
def list_remotes(request: Request, repo_id: str) -> dict[str, Any]:
    user = require_user(request)
    return {"remotes": service.list_remotes(user, repo_id)}


@router.post("/repositories/{repo_id}/remotes", status_code=201)
def add_remote(request: Request, repo_id: str, payload: RemotePayload) -> dict[str, Any]:
    user = require_user(request)
    return service.add_remote(user, repo_id, name=payload.name, url=payload.url)


@router.put("/repositories/{repo_id}/remotes/{name}")
def update_remote(request: Request, repo_id: str, name: str, payload: UpdateRemotePayload) -> dict[str, Any]:
    user = require_user(request)
    return service.update_remote(user, repo_id, name, url=payload.url)


@router.delete("/repositories/{repo_id}/remotes/{name}")
def delete_remote(request: Request, repo_id: str, name: str) -> dict[str, Any]:
    user = require_user(request)
    return service.delete_remote(user, repo_id, name)


@router.post("/repositories/{repo_id}/fetch")
def fetch_remote(request: Request, repo_id: str, payload: FetchPayload | None = None) -> dict[str, Any]:
    user = require_user(request)
    payload = payload or FetchPayload()
    return service.fetch_remote(user, repo_id, remote=payload.remote, branch=payload.branch)


@router.post("/repositories/{repo_id}/pull")
def pull_remote(request: Request, repo_id: str, payload: PullPayload | None = None) -> dict[str, Any]:
    user = require_user(request)
    payload = payload or PullPayload()
    return service.pull_remote(
        user,
        repo_id,
        strategy=payload.strategy,
        remote=payload.remote,
        branch=payload.branch,
    )


@router.post("/repositories/{repo_id}/push")
def push_remote(request: Request, repo_id: str, payload: PushPayload | None = None) -> dict[str, Any]:
    user = require_user(request)
    payload = payload or PushPayload()
    return service.push_remote(
        user,
        repo_id,
        remote=payload.remote,
        branch=payload.branch,
        set_upstream=payload.setUpstream,
        force_with_lease=payload.forceWithLease,
        confirmed=payload.confirmed,
    )


# ---------------- logs & preferences ----------------


@router.get("/repositories/{repo_id}/logs")
def list_logs(
    request: Request,
    repo_id: str,
    page: int = Query(default=1, ge=1),
    pageSize: int = Query(default=30, ge=1, le=100),
) -> dict[str, Any]:
    user = require_user(request)
    return service.list_logs(user, repo_id, page=page, page_size=pageSize)


@router.get("/preferences")
def get_preferences(request: Request) -> dict[str, Any]:
    user = require_user(request)
    return {"preferences": service.get_preferences(user)}


@router.put("/preferences")
def save_preferences(request: Request, payload: dict[str, str]) -> dict[str, Any]:
    user = require_user(request)
    return {"preferences": service.save_preferences(user, payload)}


@router.get("/terminal-commands")
def list_terminal_commands(request: Request) -> dict[str, Any]:
    user = require_user(request)
    return {"commands": service.list_terminal_commands(user)}


@router.post("/terminal-commands", status_code=201)
def create_terminal_command(request: Request, payload: TerminalCommandPayload) -> dict[str, Any]:
    user = require_user(request)
    return {"command": service.create_terminal_command(user, name=payload.name, command=payload.command)}


@router.delete("/terminal-commands/{command_id}")
def delete_terminal_command(request: Request, command_id: str) -> dict[str, Any]:
    user = require_user(request)
    return service.delete_terminal_command(user, command_id)


@router.websocket("/ws/terminal")
async def terminal_ws_route(
    websocket: WebSocket,
    repositoryId: str,
    cols: int = 80,
    rows: int = 24,
) -> None:
    await service.terminal_websocket(websocket, repositoryId, cols=cols, rows=rows)
