import { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  CloudDownload,
  FileCode2,
  FilePlus2,
  Folder,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  Pencil,
  RefreshCw,
  Save,
  Search,
  Tag,
  Trash2,
  Upload,
} from 'lucide-react';

import { apiDelete, apiGet, apiPost, apiPut } from '../../../frontend/src/api/client';
import type { Branch, CommitItem, FileView, Remote, Tag as TagItem, TreeEntry } from './types';
import { API, errorMessage, formatDate, formatSize } from './utils';
import { ConfirmModal, EmptyBlock, Modal, Spinner } from './ui';

type VersionKind = 'head' | 'branch' | 'remote' | 'tag' | 'commit';
type SelectedVersion = {
  ref: string;
  label: string;
  detail?: string;
  fullSha?: string;
  kind?: VersionKind;
  sourceBranchRef?: string;
};
type DraftFile = { content?: string; deleted?: boolean; isNew?: boolean };
type BranchDraft = {
  baseSha: string;
  label: string;
  files: Record<string, DraftFile>;
  kind?: 'branch-tip' | 'commit-edit';
  branchRef?: string;
  branchName?: string;
  newBranchOnly?: boolean;
  selectedCommit?: string;
  selectedCommitLabel?: string;
  selectedCommitDetail?: string;
  expectedBranchTipSha?: string;
};

function currentBranchOf(branches: Branch[]): Branch | null {
  return branches.find((branch) => branch.current && !branch.remote) || null;
}

function currentBranchLabel(branches: Branch[]): string {
  const current = currentBranchOf(branches);
  return current ? `当前分支 · ${current.name}` : '当前分支 · HEAD';
}

function currentBranchDetail(branches: Branch[]): string | undefined {
  const current = currentBranchOf(branches);
  return current ? `${current.sha} · ${current.subject}` : undefined;
}

function commitMatches(commit: CommitItem, query: string): boolean {
  return `${commit.shortSha} ${commit.sha} ${commit.subject} ${commit.author} ${commit.refs.join(' ')}`
    .toLowerCase()
    .includes(query);
}

function isWorkingTreeVersion(ref: string, branches: Branch[]): boolean {
  if (ref === 'HEAD') return true;
  const current = currentBranchOf(branches);
  return Boolean(current && ref === current.fullRef);
}

export function FilesTab({
  repoId,
  onRefresh,
  onOpenConflicts,
  notify,
}: {
  repoId: string;
  onRefresh: () => Promise<void>;
  onOpenConflicts: () => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [appliedRef, setAppliedRef] = useState('HEAD');
  const [selectedVersion, setSelectedVersion] = useState<SelectedVersion>({
    ref: 'HEAD',
    label: '当前分支',
    kind: 'head',
  });
  const [branches, setBranches] = useState<Branch[]>([]);
  const [tags, setTags] = useState<TagItem[]>([]);
  const [versionModalOpen, setVersionModalOpen] = useState(false);
  const [versionSearch, setVersionSearch] = useState('');
  const [draftVersion, setDraftVersion] = useState<SelectedVersion | null>(null);
  const [pickerBranchRef, setPickerBranchRef] = useState('');
  const [branchCommits, setBranchCommits] = useState<Record<string, CommitItem[]>>({});
  const [versionCommitsLoading, setVersionCommitsLoading] = useState(false);
  const [versionFetching, setVersionFetching] = useState(false);

  const [path, setPath] = useState('');
  const [entries, setEntries] = useState<TreeEntry[]>([]);
  const [treeLoading, setTreeLoading] = useState(true);
  const [treeError, setTreeError] = useState('');
  const [selectedFile, setSelectedFile] = useState<FileView | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState('');
  const [editMode, setEditMode] = useState(false);
  const [editContent, setEditContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newPath, setNewPath] = useState('');
  const [newContent, setNewContent] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [draftsByBranch, setDraftsByBranch] = useState<Record<string, BranchDraft>>({});
  const [commitModalOpen, setCommitModalOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');
  const [commitBusy, setCommitBusy] = useState(false);
  const [commitError, setCommitError] = useState('');
  const [editSubmitMode, setEditSubmitMode] = useState<'new_branch' | 'overwrite'>('new_branch');
  const [editNewBranchName, setEditNewBranchName] = useState('');
  const [editOverwriteConfirmed, setEditOverwriteConfirmed] = useState(false);
  const [forceConfirmOpen, setForceConfirmOpen] = useState(false);

  const currentBranch = useMemo(() => currentBranchOf(branches), [branches]);
  const workingTreeView = isWorkingTreeVersion(appliedRef, branches);
  const targetDraftBranch =
    !workingTreeView &&
    (selectedVersion.kind === 'branch' || selectedVersion.kind === 'head' || selectedVersion.kind === undefined)
      ? branches.find((branch) => !branch.remote && branch.fullRef === appliedRef) || null
      : null;
  const commitEditSourceBranch =
    !workingTreeView && !targetDraftBranch && selectedVersion.kind === 'commit' && selectedVersion.sourceBranchRef
      ? branches.find((branch) => !branch.remote && branch.fullRef === selectedVersion.sourceBranchRef) || null
      : null;
  const commitEditIndependent =
    !workingTreeView &&
    !targetDraftBranch &&
    (selectedVersion.kind === 'tag' || (selectedVersion.kind === 'commit' && !commitEditSourceBranch));
  const commitEditView = !workingTreeView && !targetDraftBranch && (Boolean(commitEditSourceBranch) || commitEditIndependent);
  const draftKey = workingTreeView
    ? ''
    : targetDraftBranch
      ? `branch:${targetDraftBranch.fullRef}`
      : commitEditView
        ? `commit:${appliedRef}`
        : '';
  const draftEntry = draftKey ? draftsByBranch[draftKey] : undefined;
  const draftFiles = draftEntry?.files || {};
  const draftCount = Object.keys(draftFiles).length;
  const versionReadOnly = !workingTreeView && !targetDraftBranch && !commitEditView;
  const readonlyNote = appliedRef.startsWith('refs/remotes/')
    ? '远端分支只读 · 请先创建/切换到对应本地分支'
    : '当前版本只读';

  function createCommitEditDraft(): BranchDraft {
    const branch = commitEditSourceBranch;
    return {
      baseSha: branch?.fullSha || '',
      label: selectedVersion.label,
      files: {},
      kind: 'commit-edit',
      branchRef: branch?.fullRef || '',
      branchName: branch?.name || '',
      newBranchOnly: !branch,
      selectedCommit: selectedVersion.ref,
      selectedCommitLabel: selectedVersion.label,
      selectedCommitDetail: selectedVersion.detail || '',
      expectedBranchTipSha: branch?.fullSha || '',
    };
  }

  async function loadTree(targetPath = path, ref = appliedRef) {
    setTreeLoading(true);
    setTreeError('');
    try {
      const params = new URLSearchParams();
      if (ref) params.set('ref', ref);
      if (targetPath) params.set('path', targetPath);
      const result = await apiGet<{ entries: TreeEntry[] }>(`${API}/repositories/${repoId}/tree?${params.toString()}`);
      setEntries(result.entries);
    } catch (exc) {
      setTreeError(errorMessage(exc));
    } finally {
      setTreeLoading(false);
    }
  }

  useEffect(() => {
    void loadTree(path, appliedRef);
  }, [repoId, appliedRef, path]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      apiGet<{ branches: Branch[] }>(`${API}/repositories/${repoId}/branches`),
      apiGet<{ tags: TagItem[] }>(`${API}/repositories/${repoId}/tags`),
    ])
      .then(([branchResult, tagResult]) => {
        if (cancelled) return;
        setBranches(branchResult.branches);
        setTags(tagResult.tags);
        setSelectedVersion((current) =>
          current.ref === 'HEAD'
            ? {
                ref: 'HEAD',
                label: currentBranchLabel(branchResult.branches),
                detail: currentBranchDetail(branchResult.branches),
                fullSha: currentBranchOf(branchResult.branches)?.fullSha,
                kind: 'head',
              }
            : current,
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [repoId]);

  async function refreshVersionRefs(): Promise<Branch[]> {
    const [branchResult, tagResult] = await Promise.all([
      apiGet<{ branches: Branch[] }>(`${API}/repositories/${repoId}/branches`),
      apiGet<{ tags: TagItem[] }>(`${API}/repositories/${repoId}/tags`),
    ]);
    setBranches(branchResult.branches);
    setTags(tagResult.tags);
    setSelectedVersion((current) => {
      if (current.ref === 'HEAD') {
        return {
          ref: 'HEAD',
          label: currentBranchLabel(branchResult.branches),
          detail: currentBranchDetail(branchResult.branches),
          fullSha: currentBranchOf(branchResult.branches)?.fullSha,
          kind: 'head',
        };
      }
      const branch = branchResult.branches.find((item) => item.fullRef === current.ref);
      if (branch) {
        return {
          ...current,
          label: `${branch.remote ? '远端分支' : '分支'} · ${branch.name}`,
          detail: `${branch.sha} · ${branch.subject}`,
          fullSha: branch.fullSha,
        };
      }
      return current;
    });
    const entries = await Promise.all(
      branchResult.branches.map(async (branch) => {
        try {
          const result = await apiGet<{ items: CommitItem[] }>(
            `${API}/repositories/${repoId}/commits?refs=${encodeURIComponent(branch.fullRef)}&pageSize=30`,
          );
          return [branch.fullRef, result.items] as const;
        } catch {
          return [branch.fullRef, [] as CommitItem[]] as const;
        }
      }),
    );
    setBranchCommits(Object.fromEntries(entries));
    return branchResult.branches;
  }

  async function openVersionPicker() {
    setVersionModalOpen(true);
    setVersionSearch('');
    setDraftVersion(selectedVersion);
    setVersionCommitsLoading(true);
    try {
      const freshBranches = await refreshVersionRefs();
      const current = currentBranchOf(freshBranches);
      const selectedBranch = freshBranches.find((branch) => branch.fullRef === selectedVersion.ref);
      setPickerBranchRef(selectedBranch?.fullRef || current?.fullRef || freshBranches[0]?.fullRef || '');
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setVersionCommitsLoading(false);
    }
  }

  async function fetchRemoteBranches() {
    setVersionFetching(true);
    try {
      const remoteResult = await apiGet<{ remotes: Remote[] }>(`${API}/repositories/${repoId}/remotes`);
      if (remoteResult.remotes.length === 0) {
        notify('当前仓库还没有配置远端，请先在「仓库设置」中添加远端。', true);
        return;
      }
      for (const remote of remoteResult.remotes) {
        await apiPost(`${API}/repositories/${repoId}/fetch`, { remote: remote.name });
      }
      const freshBranches = await refreshVersionRefs();
      setPickerBranchRef((currentRef) => {
        if (currentRef && freshBranches.some((branch) => branch.fullRef === currentRef)) return currentRef;
        const current = currentBranchOf(freshBranches);
        return current?.fullRef || freshBranches[0]?.fullRef || '';
      });
      notify('已拉取远端分支。');
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setVersionFetching(false);
    }
  }

  function applyDraftVersion() {
    if (!draftVersion) return;
    setAppliedRef(draftVersion.ref);
    setSelectedVersion(draftVersion);
    setSelectedFile(null);
    setEditMode(false);
    setPath('');
    setVersionModalOpen(false);
  }

  async function openFile(filePath: string) {
    setFileLoading(true);
    setFileError('');
    setEditMode(false);
    const readRef = workingTreeView ? 'WORKING' : appliedRef || 'HEAD';
    const draftFile = draftKey ? draftsByBranch[draftKey]?.files[filePath] : undefined;
    try {
      if (draftFile && draftFile.deleted) {
        let original = '';
        try {
          const result = await apiGet<FileView>(
            `${API}/repositories/${repoId}/file?ref=${encodeURIComponent(readRef)}&path=${encodeURIComponent(filePath)}`,
          );
          if (!result.binary && !result.truncated) original = result.content;
        } catch {
          original = '';
        }
        setSelectedFile({
          ref: appliedRef || 'HEAD',
          path: filePath,
          size: new TextEncoder().encode(original).length,
          binary: false,
          editable: false,
          content: original,
          truncated: false,
        });
        setEditContent(original);
        return;
      }
      if (draftFile && draftFile.content !== undefined) {
        setSelectedFile({
          ref: appliedRef || 'HEAD',
          path: filePath,
          size: new TextEncoder().encode(draftFile.content).length,
          binary: false,
          editable: true,
          content: draftFile.content,
          truncated: false,
        });
        setEditContent(draftFile.content);
        return;
      }
      const result = await apiGet<FileView>(
        `${API}/repositories/${repoId}/file?ref=${encodeURIComponent(readRef)}&path=${encodeURIComponent(filePath)}`,
      );
      setSelectedFile(result);
      setEditContent(result.content);
    } catch (exc) {
      setFileError(errorMessage(exc));
      setSelectedFile(null);
    } finally {
      setFileLoading(false);
    }
  }

  async function saveEdit() {
    if (!selectedFile) return;
    if (versionReadOnly) {
      notify(readonlyNote, true);
      return;
    }
    if (targetDraftBranch || commitEditView) {
      const path = selectedFile.path;
      const content = editContent;
      const baseSha =
        targetDraftBranch
          ? selectedVersion.fullSha || targetDraftBranch.fullSha || targetDraftBranch.sha
          : selectedVersion.fullSha || '';
      setDraftsByBranch((current) => {
        const existing =
          current[draftKey] ||
          (targetDraftBranch
            ? { baseSha, label: selectedVersion.label, files: {}, kind: 'branch-tip' as const }
            : createCommitEditDraft());
        const previous = existing.files[path];
        const nextFile: DraftFile = {
          ...(previous?.isNew ? { isNew: true } : {}),
          content,
        };
        return {
          ...current,
          [draftKey]: { ...existing, files: { ...existing.files, [path]: nextFile } },
        };
      });
      setSelectedFile({ ...selectedFile, content, editable: true });
      setEditContent(content);
      setEditMode(false);
      notify(`已保存「${path}」到待提交修改，可继续修改其他文件后统一提交。`);
      return;
    }
    setSaving(true);
    try {
      await apiPut(`${API}/repositories/${repoId}/file`, { path: selectedFile.path, content: editContent });
      notify(`已保存「${selectedFile.path}」到服务器工作区，可在变更中提交。`);
      setEditMode(false);
      await onRefresh();
      await openFile(selectedFile.path);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setSaving(false);
    }
  }

  function removeDraftFile(path: string) {
    if (!draftKey) return;
    setDraftsByBranch((current) => {
      const entry = current[draftKey];
      if (!entry) return current;
      const files = { ...entry.files };
      delete files[path];
      const next = { ...current };
      if (Object.keys(files).length === 0) {
        delete next[draftKey];
      } else {
        next[draftKey] = { ...entry, files };
      }
      return next;
    });
    if (selectedFile?.path === path) {
      setSelectedFile(null);
      setEditMode(false);
    }
  }

  function openCommitModal() {
    setCommitMessage('');
    setCommitError('');
    if (commitEditView) {
      setEditSubmitMode('new_branch');
      setEditNewBranchName(
        commitEditSourceBranch ? `${commitEditSourceBranch.name}-edited` : 'edited-branch',
      );
      setEditOverwriteConfirmed(false);
      setForceConfirmOpen(false);
    }
    setCommitModalOpen(true);
  }

  async function commitEditDrafts(pushAfter: boolean, confirmedForcePush: boolean) {
    if (!commitEditView || !draftKey) return;
    const message = commitMessage.trim();
    const entry = draftsByBranch[draftKey];
    if (!message) {
      setCommitError('请输入提交信息');
      return;
    }
    if (!entry || Object.keys(entry.files).length === 0) {
      setCommitError('没有待提交的修改');
      return;
    }
    const newBranchOnly = Boolean(entry.newBranchOnly);
    const mode = newBranchOnly ? 'new_branch' : editSubmitMode;
    if (mode === 'new_branch' && !editNewBranchName.trim()) {
      setCommitError('请输入新分支名称');
      return;
    }
    if (mode === 'overwrite' && !editOverwriteConfirmed) {
      setCommitError('请确认覆盖原分支');
      return;
    }
    setCommitBusy(true);
    setCommitError('');
    try {
      const result = await apiPost<{
        status: 'completed' | 'paused';
        mode?: string;
        branchRef?: string;
        branchName?: string;
        newTip?: string;
        createdNewBranch?: boolean;
        pushed?: boolean;
        pushError?: string | null;
        operation?: unknown;
      }>(`${API}/repositories/${repoId}/commit-edit`, {
        branchRef: commitEditSourceBranch?.fullRef || '',
        selectedCommit: entry.selectedCommit || selectedVersion.ref,
        selectedCommitLabel: entry.selectedCommitLabel || selectedVersion.label,
        expectedBranchTipSha: commitEditSourceBranch?.fullSha || '',
        message,
        files: Object.entries(entry.files).map(([filePath, draft]) => ({
          path: filePath,
          content: draft.deleted ? undefined : (draft.content ?? ''),
          deleted: Boolean(draft.deleted),
        })),
        mode,
        newBranchName: mode === 'new_branch' ? editNewBranchName.trim() : '',
        push: pushAfter && mode === 'overwrite' && Boolean(commitEditSourceBranch?.upstream),
        confirmedOverwrite: mode === 'overwrite' ? editOverwriteConfirmed : false,
        confirmedForcePush: mode === 'overwrite' ? confirmedForcePush : false,
      });
      setDraftsByBranch((current) => {
        const next = { ...current };
        delete next[draftKey];
        return next;
      });
      setForceConfirmOpen(false);
      setCommitModalOpen(false);
      setCommitMessage('');
      setCommitError('');
      if (result.status === 'paused') {
        notify('历史提交修改已开始，重放后续提交时遇到冲突，请依次解决冲突。');
        await onRefresh();
        onOpenConflicts();
        return;
      }
      const targetName = result.branchName || '';
      if (mode === 'new_branch') {
        notify(`已创建新分支「${targetName}」并提交修改。`);
      } else if (pushAfter && commitEditSourceBranch?.upstream) {
        if (result.pushError) {
          notify(`已覆盖分支「${targetName}」，但推送失败：${result.pushError}`, true);
        } else {
          notify(`已覆盖分支「${targetName}」并推送到 ${commitEditSourceBranch.upstream}。`);
        }
      } else {
        notify(`已覆盖分支「${targetName}」。`);
      }
      const freshBranches = await refreshVersionRefs();
      await onRefresh();
      const targetBranch = freshBranches.find((branch) => branch.fullRef === result.branchRef);
      if (targetBranch) {
        setAppliedRef(targetBranch.fullRef);
        setSelectedVersion({
          ref: targetBranch.fullRef,
          label: `${targetBranch.remote ? '远端分支' : '分支'} · ${targetBranch.name}`,
          detail: `${targetBranch.sha} · ${targetBranch.subject}`,
          fullSha: targetBranch.fullSha,
          kind: targetBranch.remote ? 'remote' : 'branch',
        });
        setPath('');
        setSelectedFile(null);
        setEditMode(false);
      }
    } catch (exc) {
      setCommitError(errorMessage(exc));
    } finally {
      setCommitBusy(false);
    }
  }

  async function commitDrafts(pushAfter: boolean) {
    if (!targetDraftBranch || !draftKey) return;
    const message = commitMessage.trim();
    if (!message) {
      setCommitError('请输入提交信息');
      return;
    }
    const entry = draftsByBranch[draftKey];
    if (!entry || Object.keys(entry.files).length === 0) {
      setCommitError('没有待提交的修改');
      return;
    }
    setCommitBusy(true);
    setCommitError('');
    try {
      const shouldPush = pushAfter && Boolean(targetDraftBranch.upstream);
      const result = await apiPost<{ sha: string; branch: string; pushed: boolean; pushError: string | null }>(
        `${API}/repositories/${repoId}/branch-commit`,
        {
          branchRef: targetDraftBranch.fullRef,
          baseSha: entry.baseSha,
          message,
          files: Object.entries(entry.files).map(([filePath, draft]) => ({ path: filePath, content: draft.content ?? '' })),
          push: shouldPush,
        },
      );
      setDraftsByBranch((current) => {
        const next = { ...current };
        delete next[draftKey];
        return next;
      });
      setCommitModalOpen(false);
      setCommitMessage('');
      setCommitError('');
      if (shouldPush) {
        if (result.pushError) {
          notify(`已提交到分支「${targetDraftBranch.name}」，但推送失败：${result.pushError}`, true);
        } else {
          notify(`已提交到分支「${targetDraftBranch.name}」并推送到 ${targetDraftBranch.upstream}。`);
        }
      } else {
        notify(`已提交到分支「${targetDraftBranch.name}」。`);
      }
      await refreshVersionRefs();
      await onRefresh();
      await loadTree(path, appliedRef);
      if (selectedFile) {
        await openFile(selectedFile.path);
      }
    } catch (exc) {
      setCommitError(errorMessage(exc));
    } finally {
      setCommitBusy(false);
    }
  }

  async function createFile(event: React.FormEvent) {
    event.preventDefault();
    const relPath = newPath.trim();
    if (!relPath) return;
    if (commitEditView) {
      setBusy(true);
      try {
        if (draftFiles[relPath]) {
          notify('待提交修改中已存在同名文件。', true);
          return;
        }
        try {
          await apiGet(
            `${API}/repositories/${repoId}/file?ref=${encodeURIComponent(appliedRef || 'HEAD')}&path=${encodeURIComponent(relPath)}`,
          );
          notify('该版本中已存在同名文件，请直接打开编辑。', true);
          return;
        } catch {
          // File does not exist in the viewed commit: expected for a new file.
        }
        setDraftsByBranch((current) => {
          const existing = current[draftKey] || createCommitEditDraft();
          return {
            ...current,
            [draftKey]: {
              ...existing,
              files: { ...existing.files, [relPath]: { content: newContent, isNew: true } },
            },
          };
        });
        setNewFileOpen(false);
        setNewPath('');
        setNewContent('');
        setSelectedFile({
          ref: appliedRef || 'HEAD',
          path: relPath,
          size: new TextEncoder().encode(newContent).length,
          binary: false,
          editable: true,
          content: newContent,
          truncated: false,
        });
        setEditContent(newContent);
        notify(`已添加新文件「${relPath}」到待提交修改。`);
      } finally {
        setBusy(false);
      }
      return;
    }
    setBusy(true);
    try {
      await apiPut(`${API}/repositories/${repoId}/file`, { path: relPath, content: newContent });
      notify(`已创建文件「${relPath}」到服务器工作区。`);
      setNewFileOpen(false);
      setNewPath('');
      setNewContent('');
      await onRefresh();
      setPath('');
      await loadTree('', appliedRef);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function deleteFile(filePath: string) {
    if (commitEditView) {
      const previous = draftFiles[filePath];
      setDraftsByBranch((current) => {
        const entry = current[draftKey] || createCommitEditDraft();
        const files = { ...entry.files };
        if (previous?.isNew) {
          delete files[filePath];
        } else {
          files[filePath] = { deleted: true };
        }
        const next = { ...current };
        if (Object.keys(files).length === 0) {
          delete next[draftKey];
        } else {
          next[draftKey] = { ...entry, files };
        }
        return next;
      });
      setDeleteTarget(null);
      setEditMode(false);
      if (previous?.isNew) {
        if (selectedFile?.path === filePath) setSelectedFile(null);
        notify(`已移除新增文件「${filePath}」。`);
      } else {
        if (selectedFile?.path === filePath) {
          setSelectedFile({ ...selectedFile, editable: false });
        }
        notify(`已标记删除「${filePath}」，提交时生效。`);
      }
      return;
    }
    setBusy(true);
    try {
      await apiDelete(`${API}/repositories/${repoId}/file`, { path: filePath, confirmed: true });
      notify(`已从服务器工作区删除「${filePath}」。`);
      setDeleteTarget(null);
      setSelectedFile(null);
      setEditMode(false);
      await onRefresh();
      await loadTree(path, appliedRef);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  const normalizedSearch = versionSearch.trim().toLowerCase();
  const currentBranchMatches = useMemo(() => {
    if (!normalizedSearch) return true;
    const current = currentBranch;
    return `当前分支 ${current?.name || 'head'} ${current?.sha || ''} ${current?.subject || ''}`
      .toLowerCase()
      .includes(normalizedSearch);
  }, [currentBranch, normalizedSearch]);
  const filteredBranches = useMemo(() => {
    if (!normalizedSearch) return branches;
    return branches.filter((branch) => {
      const branchText = `${branch.name} ${branch.fullRef} ${branch.sha} ${branch.subject} ${branch.upstream}`.toLowerCase();
      if (branchText.includes(normalizedSearch)) return true;
      return (branchCommits[branch.fullRef] || []).some((commit) => commitMatches(commit, normalizedSearch));
    });
  }, [branches, branchCommits, normalizedSearch]);
  const filteredTags = useMemo(() => {
    if (!normalizedSearch) return tags;
    return tags.filter((tag) =>
      `${tag.name} ${tag.sha} ${tag.subject}`.toLowerCase().includes(normalizedSearch),
    );
  }, [tags, normalizedSearch]);
  const selectedPickerBranch = useMemo(
    () => branches.find((branch) => branch.fullRef === pickerBranchRef) || null,
    [branches, pickerBranchRef],
  );
  const selectedBranchCommits = selectedPickerBranch ? branchCommits[selectedPickerBranch.fullRef] || [] : [];
  const matchedSelectedCommits = normalizedSearch
    ? selectedBranchCommits.filter((commit) => commitMatches(commit, normalizedSearch))
    : selectedBranchCommits;
  const visibleSelectedCommits = normalizedSearch && matchedSelectedCommits.length > 0
    ? matchedSelectedCommits
    : selectedBranchCommits;
  const hasVersionMatches =
    (currentBranchMatches && Boolean(currentBranch)) ||
    filteredBranches.length > 0 ||
    filteredTags.length > 0;
  const editBranchCommits = commitEditSourceBranch ? branchCommits[commitEditSourceBranch.fullRef] || [] : [];
  const editSelectedCommitIndex = editBranchCommits.findIndex((commit) => commit.sha === selectedVersion.ref);
  const editDescendantsCount = commitEditSourceBranch
    ? editSelectedCommitIndex >= 0
      ? editSelectedCommitIndex
      : null
    : 0;
  const editCanOverwrite = Boolean(commitEditSourceBranch && !commitEditSourceBranch.current);
  const editHasUpstream = Boolean(commitEditSourceBranch?.upstream);
  const editNeedsForce =
    editSubmitMode === 'overwrite' &&
    editCanOverwrite &&
    (editDescendantsCount === null || editDescendantsCount > 0);

  const crumbs = path ? path.split('/') : [];

  return (
    <div className="gt-files">
      <section className="gt-panel">
        <header className="gt-panel-head">
          <div>
            <h2>仓库文件</h2>
          </div>
          <div className="gt-row-actions">
            <button
              className="gt-version-button"
              type="button"
              title={`查看版本${selectedVersion.detail ? ` · ${selectedVersion.detail}` : ''}`}
              onClick={() => void openVersionPicker()}
            >
              <span className="gt-version-button-icon"><GitBranch size={15} /></span>
              <span className="gt-version-button-copy">
                <strong>{selectedVersion.label}</strong>
              </span>
              <ChevronDown size={14} />
            </button>
            {(workingTreeView || commitEditView) && (
              <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setNewFileOpen(true)}>
                <FilePlus2 size={14} />新建文件
              </button>
            )}
            {(targetDraftBranch || commitEditView) && draftCount > 0 && (
              <button
                className="gt-btn gt-btn-primary gt-btn-sm"
                type="button"
                onClick={openCommitModal}
              >
                <GitCommitHorizontal size={14} />提交修改 ({draftCount})
              </button>
            )}
            <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => void loadTree()}>
              <RefreshCw size={13} />刷新
            </button>
          </div>
        </header>
      </section>

      <div className="gt-files-layout">
        <section className="gt-panel gt-tree-panel">
          <header className="gt-panel-head">
            <div className="gt-breadcrumb">
              <button type="button" className="gt-link-btn" onClick={() => setPath('')}>根目录</button>
              {crumbs.map((crumb, index) => {
                const target = crumbs.slice(0, index + 1).join('/');
                return (
                  <span key={target}>
                    <ChevronRight size={13} />
                    <button type="button" className="gt-link-btn" onClick={() => setPath(target)}>{crumb}</button>
                  </span>
                );
              })}
            </div>
          </header>
          <div className="gt-tree-body">
            {treeLoading ? (
              <Spinner label="正在读取目录…" />
            ) : treeError ? (
              <div className="gt-alert error" role="alert">{treeError}</div>
            ) : entries.length === 0 ? (
              <EmptyBlock icon={<Folder size={24} />} title="空目录" description="该版本下此目录没有文件。" />
            ) : (
              <div className="gt-tree-list">
                {entries.map((entry) => (
                  <button
                    type="button"
                    key={entry.path}
                    className={`gt-tree-row${selectedFile?.path === entry.path ? ' is-active' : ''}`}
                    onClick={() => {
                      if (entry.type === 'dir') {
                        setPath(entry.path);
                        setSelectedFile(null);
                        setEditMode(false);
                      } else {
                        void openFile(entry.path);
                      }
                    }}
                  >
                    {entry.type === 'dir' ? <Folder size={15} /> : <FileCode2 size={15} />}
                    <span title={entry.path}>{entry.name}</span>
                    {entry.type === 'file' && draftFiles[entry.path] !== undefined && (
                      <span className={`gt-tree-draft${draftFiles[entry.path].deleted ? ' is-delete' : ''}`}>
                        {draftFiles[entry.path].deleted ? '待删除' : '已修改'}
                      </span>
                    )}
                    {entry.type === 'file' && <small>{formatSize(entry.size)}</small>}
                  </button>
                ))}
              </div>
            )}
          </div>
          {draftCount > 0 && (
            <div className="gt-tree-drafts">
              <div className="gt-tree-drafts-head">待提交修改 ({draftCount})</div>
              {Object.entries(draftFiles).map(([filePath, draft]) => (
                <button
                  type="button"
                  key={filePath}
                  className={`gt-tree-row${selectedFile?.path === filePath ? ' is-active' : ''}`}
                  onClick={() => {
                    setFileError('');
                    void openFile(filePath);
                  }}
                >
                  <FileCode2 size={15} />
                  <span title={filePath}>{filePath}</span>
                  <span className={`gt-tree-draft${draft.deleted ? ' is-delete' : draft.isNew ? ' is-new' : ''}`}>
                    {draft.deleted ? '删除' : draft.isNew ? '新增' : '修改'}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="gt-panel gt-file-viewer">
          <header className="gt-panel-head">
            <div>
              <h2>{selectedFile ? selectedFile.path : '文件内容'}</h2>
              <p>
                {selectedFile
                  ? `${selectedVersion.label} · ${formatSize(selectedFile.size)}${selectedFile.binary ? ' · 二进制' : ''}${selectedFile.truncated ? ' · 已截断' : ''}${draftFiles[selectedFile.path] ? (draftFiles[selectedFile.path].deleted ? ' · 待删除' : ' · 已修改（待提交）') : ''}`
                  : '选择左侧文件查看内容'}
              </p>
            </div>
            {selectedFile && (
              <div className="gt-row-actions">
                {versionReadOnly ? (
                  <span className="gt-readonly-note" title={readonlyNote}>{readonlyNote}</span>
                ) : (
                  <>
                    {draftFiles[selectedFile.path] && (
                      <span className="gt-draft-note">
                        {draftFiles[selectedFile.path].deleted ? '待删除' : '待提交'}
                      </span>
                    )}
                    {commitEditView && draftFiles[selectedFile.path]?.deleted ? (
                      <button
                        className="gt-btn gt-btn-secondary gt-btn-sm"
                        type="button"
                        onClick={() => {
                          removeDraftFile(selectedFile.path);
                          notify('已撤销删除。');
                        }}
                      >
                        撤销删除
                      </button>
                    ) : (
                      <>
                        {!editMode && selectedFile.editable && (
                          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => { setEditMode(true); setEditContent(selectedFile.content); }}>
                            <Pencil size={13} />编辑
                          </button>
                        )}
                        {editMode && (
                          <button className="gt-btn gt-btn-primary gt-btn-sm" type="button" disabled={saving} onClick={() => void saveEdit()}>
                            {saving ? <Loader2 size={13} className="gt-spin" /> : <Save size={13} />}
                            {workingTreeView ? '保存' : '保存修改'}
                          </button>
                        )}
                        {editMode && (
                          <button className="gt-btn gt-btn-ghost gt-btn-sm" type="button" onClick={() => setEditMode(false)}>取消</button>
                        )}
                        {!editMode && (workingTreeView || commitEditView) && (
                          <button
                            className="gt-icon-btn gt-danger"
                            type="button"
                            aria-label="删除文件"
                            title={workingTreeView ? '删除工作区文件' : '从该版本中删除文件'}
                            onClick={() => setDeleteTarget(selectedFile.path)}
                          >
                            <Trash2 size={15} />
                          </button>
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </header>
          <div className="gt-file-body">
            {fileLoading ? (
              <Spinner label="正在读取文件…" />
            ) : fileError ? (
              <div className="gt-alert error" role="alert">{fileError}</div>
            ) : !selectedFile ? (
              <div className="gt-empty gt-empty-sm"><strong>尚未选择文件</strong><p>从左侧选择一个文件查看或编辑。</p></div>
            ) : selectedFile.binary || selectedFile.truncated ? (
              <div className="gt-empty gt-empty-sm">
                <strong>{selectedFile.binary ? '二进制文件' : '文件过大'}</strong>
                <p>不支持在线查看或编辑此文件。</p>
              </div>
            ) : editMode ? (
              <textarea className="gt-input gt-code-area" rows={22} value={editContent} onChange={(event) => setEditContent(event.target.value)} />
            ) : (
              <pre className="gt-file-content">{selectedFile.content}</pre>
            )}
          </div>
        </section>
      </div>

      {versionModalOpen && (
        <Modal
          title="选择查看版本"
          eyebrow="BROWSE VERSION"
          size="wide"
          onClose={() => setVersionModalOpen(false)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" onClick={() => setVersionModalOpen(false)}>取消</button>
              <span className="gt-flex-grow" />
              <button className="gt-btn gt-btn-primary" type="button" disabled={!draftVersion} onClick={applyDraftVersion}>
                选择此版本
              </button>
            </>
          }
        >
          <div className="gt-picker-toolbar">
            <label className="gt-field gt-flex-grow">
              <span>搜索分支、标签或分支中的提交</span>
              <span className="gt-search-input">
                <Search size={14} />
                <input
                  className="gt-input"
                  value={versionSearch}
                  placeholder="输入分支名、标签、提交信息、作者或哈希"
                  aria-label="搜索版本"
                  onChange={(event) => setVersionSearch(event.target.value)}
                />
              </span>
            </label>
            <button
              className="gt-btn gt-btn-secondary"
              type="button"
              disabled={versionFetching}
              title="依次拉取所有远端分支"
              onClick={() => void fetchRemoteBranches()}
            >
              {versionFetching ? <Loader2 size={14} className="gt-spin" /> : <RefreshCw size={14} />}
              拉取远端分支
            </button>
          </div>
          <div className="gt-picker-current-line">
            <span>当前选择：<strong>{draftVersion?.label || '未选择'}</strong></span>
          </div>
          {!hasVersionMatches && !versionCommitsLoading ? (
            <EmptyBlock icon={<Search size={22} />} title="没有匹配的版本" />
          ) : (
            <div className="gt-picker-columns">
              <section className="gt-picker-section">
                <h4>分支与标签 ({filteredBranches.length + filteredTags.length})</h4>
                <div className="gt-picker-list">
                  {versionCommitsLoading ? (
                    <Spinner label="正在加载分支…" />
                  ) : (
                    <>
                      {currentBranchMatches && currentBranch && (
                        <button
                          type="button"
                          className={`gt-picker-row-button${draftVersion?.ref === 'HEAD' ? ' is-active' : ''}`}
                          onClick={() => {
                            setDraftVersion({
                              ref: 'HEAD',
                              label: currentBranchLabel(branches),
                              detail: currentBranchDetail(branches),
                              fullSha: currentBranch.fullSha,
                              kind: 'head',
                            });
                            setPickerBranchRef(currentBranch.fullRef);
                          }}
                        >
                          <span className="gt-picker-row-icon"><GitCommitHorizontal size={14} /></span>
                          <span className="gt-picker-option-body">
                            <span className="gt-picker-row-title">
                              <strong>当前分支 · {currentBranch.name}</strong>
                              {draftVersion?.ref === 'HEAD' && <span className="gt-badge gt-badge-success">已选</span>}
                              <span className="gt-badge gt-badge-success">HEAD</span>
                            </span>
                            <small><code>{currentBranch.sha}</code> · {currentBranch.subject}</small>
                          </span>
                        </button>
                      )}
                      {filteredBranches.map((branch) => {
                        const commits = branchCommits[branch.fullRef] || [];
                        const matchedCount = normalizedSearch
                          ? commits.filter((commit) => commitMatches(commit, normalizedSearch)).length
                          : 0;
                        const selectedBranch = draftVersion?.ref === branch.fullRef;
                        const viewingBranch = draftVersion?.ref !== 'HEAD' && draftVersion?.ref !== branch.fullRef && pickerBranchRef === branch.fullRef;
                        return (
                          <button
                            type="button"
                            key={branch.fullRef}
                            className={`gt-picker-row-button${selectedBranch || viewingBranch ? ' is-active' : ''}`}
                            onClick={() => {
                              setDraftVersion({
                                ref: branch.fullRef,
                                label: `${branch.remote ? '远端分支' : '分支'} · ${branch.name}`,
                                detail: `${branch.sha} · ${branch.subject}`,
                                fullSha: branch.fullSha,
                                kind: branch.remote ? 'remote' : 'branch',
                              });
                              setPickerBranchRef(branch.fullRef);
                            }}
                          >
                            <span className="gt-picker-row-icon">
                              {branch.remote ? <CloudDownload size={14} /> : <GitBranch size={14} />}
                            </span>
                            <span className="gt-picker-option-body">
                              <span className="gt-picker-row-title">
                                <strong title={branch.name}>{branch.name}</strong>
                                {selectedBranch && <span className="gt-badge gt-badge-success">已选</span>}
                                {branch.current && <span className="gt-badge gt-badge-success">当前</span>}
                                <span className={`gt-badge ${branch.remote ? 'gt-badge-pending' : 'gt-badge-neutral'}`}>
                                  {branch.remote ? '远端' : '本地'}
                                </span>
                                {matchedCount > 0 && <span className="gt-badge gt-badge-working">{matchedCount} 个匹配提交</span>}
                              </span>
                              <small title={`${branch.sha} · ${branch.subject}`}>
                                <code>{branch.sha}</code> · {branch.subject}
                              </small>
                            </span>
                          </button>
                        );
                      })}
                      {filteredTags.length > 0 && <div className="gt-picker-divider" />}
                      {filteredTags.map((tag) => {
                        const tagRef = `refs/tags/${tag.name}`;
                        const selectedTag = draftVersion?.ref === tagRef;
                        return (
                          <button
                            type="button"
                            key={tag.name}
                            className={`gt-picker-row-button${selectedTag ? ' is-active' : ''}`}
                            onClick={() => {
                              setDraftVersion({
                                ref: tagRef,
                                label: `标签 · ${tag.name}`,
                                detail: tag.subject || '轻量标签',
                                kind: 'tag',
                              });
                            }}
                          >
                            <span className="gt-picker-row-icon"><Tag size={14} /></span>
                            <span className="gt-picker-option-body">
                              <span className="gt-picker-row-title">
                                <strong>{tag.name}</strong>
                                {selectedTag && <span className="gt-badge gt-badge-success">已选</span>}
                                <span className="gt-badge gt-badge-neutral">TAG</span>
                              </span>
                              <small><code>{tag.sha}</code> · {tag.subject || '轻量标签'}</small>
                            </span>
                          </button>
                        );
                      })}
                      {!currentBranchMatches && filteredBranches.length === 0 && filteredTags.length === 0 && (
                        <div className="gt-picker-empty">没有匹配的分支或标签</div>
                      )}
                    </>
                  )}
                </div>
              </section>

              <section className="gt-picker-section">
                <h4>提交 ({visibleSelectedCommits.length})</h4>
                <div className="gt-picker-list">
                  {versionCommitsLoading ? (
                    <Spinner label="正在加载分支提交…" />
                  ) : !selectedPickerBranch ? (
                    <div className="gt-picker-empty">请先在左侧选择一个分支</div>
                  ) : visibleSelectedCommits.length === 0 ? (
                    <div className="gt-picker-empty">该分支没有匹配的提交</div>
                  ) : visibleSelectedCommits.map((commit) => {
                    const selectedCommit = draftVersion?.ref === commit.sha;
                    return (
                      <button
                        type="button"
                        key={commit.sha}
                        className={`gt-picker-row-button gt-picker-commit-row${selectedCommit ? ' is-active' : ''}`}
                        onClick={() =>
                          setDraftVersion({
                            ref: commit.sha,
                            label: `提交 · ${commit.shortSha}`,
                            detail: commit.subject,
                            kind: 'commit',
                            sourceBranchRef: pickerBranchRef,
                          })
                        }
                      >
                        <span className="gt-picker-row-icon"><GitCommitHorizontal size={13} /></span>
                        <span className="gt-picker-option-body">
                          <span className="gt-picker-row-title">
                            <strong title={commit.subject}>{commit.subject}</strong>
                            {selectedCommit && <span className="gt-badge gt-badge-success">已选</span>}
                            {commit.refs.slice(0, 2).map((ref) => (
                              <span className="gt-picker-ref-chip" key={ref} title={ref}>{ref}</span>
                            ))}
                            {commit.refs.length > 2 && <span className="gt-picker-ref-chip">+{commit.refs.length - 2}</span>}
                          </span>
                          <small>
                            <code>{commit.shortSha}</code> · {commit.author} · {formatDate(commit.date)}
                          </small>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            </div>
          )}
        </Modal>
      )}

      {commitModalOpen && targetDraftBranch && draftEntry && (
        <Modal
          title="提交修改到分支"
          eyebrow={`COMMIT · ${targetDraftBranch.name}`}
          size="normal"
          onClose={() => setCommitModalOpen(false)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" disabled={commitBusy} onClick={() => setCommitModalOpen(false)}>取消</button>
              <span className="gt-flex-grow" />
              {targetDraftBranch.upstream ? (
                <>
                  <button
                    className="gt-btn gt-btn-secondary"
                    type="button"
                    disabled={commitBusy || !commitMessage.trim() || draftCount === 0}
                    onClick={() => void commitDrafts(false)}
                  >
                    {commitBusy && <Loader2 size={14} className="gt-spin" />}仅提交
                  </button>
                  <button
                    className="gt-btn gt-btn-primary"
                    type="button"
                    disabled={commitBusy || !commitMessage.trim() || draftCount === 0}
                    onClick={() => void commitDrafts(true)}
                  >
                    {commitBusy ? <Loader2 size={14} className="gt-spin" /> : <Upload size={14} />}
                    提交并推送
                  </button>
                </>
              ) : (
                <button
                  className="gt-btn gt-btn-primary"
                  type="button"
                  disabled={commitBusy || !commitMessage.trim() || draftCount === 0}
                  onClick={() => void commitDrafts(false)}
                >
                  {commitBusy ? <Loader2 size={14} className="gt-spin" /> : <GitCommitHorizontal size={14} />}
                  提交
                </button>
              )}
            </>
          }
        >
          {commitError && <div className="gt-alert error" role="alert">{commitError}</div>}
          <div className="gt-commit-target">
            <div><span>目标分支</span><strong>{targetDraftBranch.name}</strong></div>
            <div><span>基于提交</span><code>{(draftEntry.baseSha || '').slice(0, 10)}</code></div>
            <div>
              <span>跟踪分支</span>
              {targetDraftBranch.upstream ? <code>{targetDraftBranch.upstream}</code> : <small>未设置（仅支持提交）</small>}
            </div>
          </div>
          <div className="gt-commit-draft-list">
            {Object.keys(draftFiles).map((filePath) => (
              <div className="gt-commit-draft-row" key={filePath}>
                <code title={filePath}>{filePath}</code>
                <button
                  className="gt-icon-btn gt-danger"
                  type="button"
                  aria-label={`移除 ${filePath} 的修改`}
                  title="移除该文件的修改"
                  disabled={commitBusy}
                  onClick={() => removeDraftFile(filePath)}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
          <label className="gt-field">
            <span>提交信息</span>
            <textarea
              className="gt-input"
              rows={3}
              value={commitMessage}
              maxLength={5000}
              placeholder="描述本次修改"
              onChange={(event) => setCommitMessage(event.target.value)}
            />
          </label>
          <p className="gt-muted-note">未提交的修改仅保存在当前页面中，刷新页面后会丢失。</p>
        </Modal>
      )}

      {commitModalOpen && commitEditView && draftEntry && (
        <Modal
          title="提交历史提交修改"
          eyebrow={`COMMIT EDIT · ${commitEditSourceBranch ? commitEditSourceBranch.name : 'NEW BRANCH'}`}
          size="normal"
          onClose={() => setCommitModalOpen(false)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" disabled={commitBusy} onClick={() => setCommitModalOpen(false)}>取消</button>
              <span className="gt-flex-grow" />
              {editSubmitMode === 'new_branch' || draftEntry.newBranchOnly ? (
                <button
                  className="gt-btn gt-btn-primary"
                  type="button"
                  disabled={commitBusy || !commitMessage.trim() || draftCount === 0 || !editNewBranchName.trim()}
                  onClick={() => void commitEditDrafts(false, false)}
                >
                  {commitBusy ? <Loader2 size={14} className="gt-spin" /> : <GitBranch size={14} />}
                  创建分支并提交
                </button>
              ) : editHasUpstream ? (
                <>
                  <button
                    className="gt-btn gt-btn-secondary"
                    type="button"
                    disabled={commitBusy || !commitMessage.trim() || draftCount === 0 || !editOverwriteConfirmed}
                    onClick={() => void commitEditDrafts(false, false)}
                  >
                    {commitBusy && <Loader2 size={14} className="gt-spin" />}仅提交
                  </button>
                  <button
                    className="gt-btn gt-btn-primary"
                    type="button"
                    disabled={commitBusy || !commitMessage.trim() || draftCount === 0 || !editOverwriteConfirmed}
                    onClick={() => {
                      if (editNeedsForce) {
                        setForceConfirmOpen(true);
                        return;
                      }
                      void commitEditDrafts(true, false);
                    }}
                  >
                    {commitBusy ? <Loader2 size={14} className="gt-spin" /> : <Upload size={14} />}
                    提交并推送
                  </button>
                </>
              ) : (
                <button
                  className="gt-btn gt-btn-primary"
                  type="button"
                  disabled={commitBusy || !commitMessage.trim() || draftCount === 0 || !editOverwriteConfirmed}
                  onClick={() => void commitEditDrafts(false, false)}
                >
                  {commitBusy ? <Loader2 size={14} className="gt-spin" /> : <GitCommitHorizontal size={14} />}
                  提交
                </button>
              )}
            </>
          }
        >
          {commitError && <div className="gt-alert error" role="alert">{commitError}</div>}
          <div className="gt-commit-target">
            <div>
              <span>目标分支</span>
              <strong>{commitEditSourceBranch ? commitEditSourceBranch.name : '不覆盖原分支'}</strong>
            </div>
            <div>
              <span>选中提交</span>
              <strong>{draftEntry.selectedCommitLabel || selectedVersion.label}</strong>
              {draftEntry.selectedCommitDetail && <small title={draftEntry.selectedCommitDetail}>{draftEntry.selectedCommitDetail}</small>}
            </div>
            <div>
              <span>后续提交</span>
              <strong>
                {commitEditSourceBranch
                  ? editDescendantsCount === null
                    ? '将依次重放全部后续提交'
                    : `${editDescendantsCount} 个提交将依次重放`
                  : '无（新分支基于该提交）'}
              </strong>
            </div>
          </div>
          <div className="gt-commit-draft-list">
            {Object.entries(draftFiles).map(([filePath, draft]) => (
              <div className="gt-commit-draft-row" key={filePath}>
                <span className={`gt-tree-draft${draft.deleted ? ' is-delete' : draft.isNew ? ' is-new' : ''}`}>
                  {draft.deleted ? '删除' : draft.isNew ? '新增' : '修改'}
                </span>
                <code title={filePath}>{filePath}</code>
                <button
                  className="gt-icon-btn gt-danger"
                  type="button"
                  aria-label={`移除 ${filePath} 的修改`}
                  title="移除该文件的修改"
                  disabled={commitBusy}
                  onClick={() => removeDraftFile(filePath)}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>

          {!draftEntry.newBranchOnly && (
            <div className="gt-field">
              <span>提交方式</span>
              <div className="gt-edit-modes">
                <label className={`gt-edit-mode${editSubmitMode === 'new_branch' ? ' is-active' : ''}`}>
                  <input
                    type="radio"
                    name="gt-edit-submit-mode"
                    checked={editSubmitMode === 'new_branch'}
                    onChange={() => {
                      setEditSubmitMode('new_branch');
                      setEditOverwriteConfirmed(false);
                      setForceConfirmOpen(false);
                    }}
                  />
                  <span>
                    <strong>创建新分支</strong>
                    <small>原分支保持不变，新分支直接指向重放后的最终结果</small>
                  </span>
                </label>
                <label className={`gt-edit-mode is-danger${editSubmitMode === 'overwrite' ? ' is-active' : ''}${!editCanOverwrite ? ' is-disabled' : ''}`}>
                  <input
                    type="radio"
                    name="gt-edit-submit-mode"
                    checked={editSubmitMode === 'overwrite'}
                    disabled={!editCanOverwrite}
                    onChange={() => {
                      setEditSubmitMode('overwrite');
                      setEditOverwriteConfirmed(false);
                    }}
                  />
                  <span>
                    <strong>强行覆盖原分支</strong>
                    <small>
                      {editCanOverwrite
                        ? '重写目标分支历史，后续提交会生成新哈希'
                        : '当前分支正在工作区检出，不能覆盖；请选择创建新分支'}
                    </small>
                  </span>
                </label>
              </div>
            </div>
          )}

          {(editSubmitMode === 'new_branch' || draftEntry.newBranchOnly) && (
            <label className="gt-field">
              <span>新分支名称</span>
              <input
                className="gt-input"
                value={editNewBranchName}
                placeholder="例如 feature/edited"
                onChange={(event) => setEditNewBranchName(event.target.value)}
              />
            </label>
          )}

          {editSubmitMode === 'overwrite' && !draftEntry.newBranchOnly && (
            <>
              {editDescendantsCount !== 0 && (
                <div className="gt-alert error" role="alert">
                  覆盖原分支将重写其历史，后续提交会生成新哈希
                  {editNeedsForce ? '；推送到远端需要使用 --force-with-lease' : ''}。
                </div>
              )}
              <label className="gt-check">
                <input
                  type="checkbox"
                  checked={editOverwriteConfirmed}
                  onChange={(event) => setEditOverwriteConfirmed(event.target.checked)}
                />
                <span>我确认覆盖分支「{commitEditSourceBranch?.name}」</span>
              </label>
            </>
          )}

          <label className="gt-field">
            <span>编辑提交信息</span>
            <textarea
              className="gt-input"
              rows={3}
              value={commitMessage}
              maxLength={5000}
              placeholder="描述新增的编辑提交"
              onChange={(event) => setCommitMessage(event.target.value)}
            />
          </label>
          <p className="gt-muted-note">
            将在选中提交之后新增一个编辑提交，然后依次重放该分支后续提交；原选中提交及后续提交的信息保持不变。
          </p>
        </Modal>
      )}

      {forceConfirmOpen && editHasUpstream && (
        <ConfirmModal
          nested
          title="强制推送覆盖后的分支"
          description="覆盖历史后普通推送会被拒绝，将使用 --force-with-lease 强制推送；请确认远端跟踪分支目标。"
          target={`${commitEditSourceBranch?.upstream || ''} (--force-with-lease)`}
          confirmLabel="确认强制推送"
          busy={commitBusy}
          onClose={() => setForceConfirmOpen(false)}
          onConfirm={() => {
            setForceConfirmOpen(false);
            void commitEditDrafts(true, true);
          }}
        />
      )}

      {newFileOpen && (
        <Modal
          title={commitEditView ? '新建文件到待提交修改' : '新建工作区文件'}
          eyebrow="NEW FILE"
          size="normal"
          onClose={() => setNewFileOpen(false)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" onClick={() => setNewFileOpen(false)}>取消</button>
              <span className="gt-flex-grow" />
              <button className="gt-btn gt-btn-primary" type="submit" form="gt-new-file-form" disabled={busy || !newPath.trim()}>
                {busy && <Loader2 size={14} className="gt-spin" />}创建
              </button>
            </>
          }
        >
          <form id="gt-new-file-form" className="gt-form-grid" onSubmit={createFile}>
            <label className="gt-field gt-full-col">
              <span>仓库内相对路径</span>
              <input className="gt-input" value={newPath} placeholder="docs/notes.md" onChange={(event) => setNewPath(event.target.value)} />
            </label>
            <label className="gt-field gt-full-col">
              <span>文件内容</span>
              <textarea className="gt-input gt-code-area" rows={12} value={newContent} onChange={(event) => setNewContent(event.target.value)} />
            </label>
          </form>
        </Modal>
      )}

      {deleteTarget && (
        <ConfirmModal
          title={commitEditView ? '删除文件' : '删除工作区文件'}
          description={
            commitEditView
              ? '将从该版本的待提交修改中删除该文件；提交后才会真正写入历史。'
              : '将从服务器工作区删除该文件；如果文件已被跟踪，删除会显示在未暂存变更中。'
          }
          target={deleteTarget}
          confirmLabel="删除文件"
          busy={busy}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => void deleteFile(deleteTarget)}
        />
      )}
    </div>
  );
}
