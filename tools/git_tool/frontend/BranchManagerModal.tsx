import { useEffect, useMemo, useState } from 'react';
import {
  ChevronRight,
  CloudDownload,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Tag,
  Trash2,
} from 'lucide-react';

import { apiDelete, apiGet, apiPatch, apiPost } from '../../../frontend/src/api/client';
import type { Branch, CommitItem, OperationResult, Remote, Tag as TagItem } from './types';
import { API, errorMessage, formatDate } from './utils';
import { ConfirmModal, EmptyBlock, Modal, Spinner } from './ui';

export type BranchManagerMode = 'create' | 'branches' | 'tags';

type BaseSelection =
  | { type: 'branch'; branch: Branch }
  | { type: 'commit'; commit: CommitItem }
  | null;

export function BranchManagerModal({
  repoId,
  mode,
  head,
  onClose,
  onChanged,
  notify,
}: {
  repoId: string;
  mode: BranchManagerMode;
  head?: { sha: string; shortSha: string; subject: string; author: string; date: string } | null;
  onClose: () => void;
  onChanged: () => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [branches, setBranches] = useState<Branch[]>([]);
  const [tags, setTags] = useState<TagItem[]>([]);
  const [remotes, setRemotes] = useState<Remote[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [branchSearch, setBranchSearch] = useState('');

  // Create branch form state
  const [newBranch, setNewBranch] = useState('');
  const [checkoutNew, setCheckoutNew] = useState(true);
  const [baseSelection, setBaseSelection] = useState<BaseSelection>(null);
  const [pickerSearch, setPickerSearch] = useState('');
  const [branchCommits, setBranchCommits] = useState<Record<string, CommitItem[]>>({});
  const [pickerBranchRef, setPickerBranchRef] = useState('');
  const [pickerLoading, setPickerLoading] = useState(false);
  const [fetchingRemotes, setFetchingRemotes] = useState(false);
  const [trackSelectedBranch, setTrackSelectedBranch] = useState(true);
  const [createTrackingBranch, setCreateTrackingBranch] = useState(false);
  const [trackingRemote, setTrackingRemote] = useState('');
  const [trackingBranchName, setTrackingBranchName] = useState('');

  // Nested management modals
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeSource, setMergeSource] = useState('');
  const [mergeMode, setMergeMode] = useState<'no-ff' | 'ff-only'>('no-ff');
  const [tagOpen, setTagOpen] = useState(false);
  const [tagName, setTagName] = useState('');
  const [tagRef, setTagRef] = useState('');
  const [tagMessage, setTagMessage] = useState('');
  const [renameTarget, setRenameTarget] = useState<Branch | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<{ name: string; force: boolean } | null>(null);
  const [tagDelete, setTagDelete] = useState<string | null>(null);

  const localBranches = branches.filter((item) => !item.remote);
  const remoteBranches = branches.filter((item) => item.remote);
  const branchOptions = [...localBranches, ...remoteBranches];

  async function fetchRefs() {
    const [branchResult, tagResult, remoteResult] = await Promise.all([
      apiGet<{ branches: Branch[] }>(`${API}/repositories/${repoId}/branches`),
      apiGet<{ tags: TagItem[] }>(`${API}/repositories/${repoId}/tags`),
      apiGet<{ remotes: Remote[] }>(`${API}/repositories/${repoId}/remotes`),
    ]);
    setBranches(branchResult.branches);
    setTags(tagResult.tags);
    setRemotes(remoteResult.remotes);
    return { branches: branchResult.branches, remotes: remoteResult.remotes };
  }

  async function load() {
    setLoading(true);
    setError('');
    try {
      const { branches: freshBranches, remotes: freshRemotes } = await fetchRefs();
      setMergeSource((current) => {
        if (current) return current;
        const local = freshBranches.find((item) => !item.remote && !item.current);
        return local ? local.name : '';
      });
      setTrackingRemote((current) => current || freshRemotes[0]?.name || 'origin');
      setPickerBranchRef((current) => {
        if (current && freshBranches.some((item) => item.fullRef === current)) return current;
        const currentBranch = freshBranches.find((item) => item.current && !item.remote) || freshBranches[0];
        return currentBranch?.fullRef || '';
      });
      if (mode === 'create') {
        void loadPickerCommits(freshBranches);
      }
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, [repoId, reloadTick]);

  async function loadPickerCommits(refs: Branch[] = branches) {
    setPickerLoading(true);
    try {
      const entries = await Promise.all(
        refs.map(async (branch) => {
          try {
            const params = new URLSearchParams({ refs: branch.fullRef, pageSize: '30' });
            const result = await apiGet<{ items: CommitItem[] }>(`${API}/repositories/${repoId}/commits?${params.toString()}`);
            return [branch.fullRef, result.items] as const;
          } catch {
            return [branch.fullRef, [] as CommitItem[]] as const;
          }
        }),
      );
      setBranchCommits(Object.fromEntries(entries));
    } finally {
      setPickerLoading(false);
    }
  }



  function afterChange() {
    setReloadTick((value) => value + 1);
    onChanged();
  }

  const isRemoteBranchSelection = baseSelection?.type === 'branch' && baseSelection.branch.remote;

  async function createBranch(event: React.FormEvent) {
    event.preventDefault();
    const branchName = newBranch.trim();
    if (!branchName) return;
    let fromRef = '';
    let trackingRef = '';
    let createRemote = false;
    let remote = '';
    let remoteBranch = '';

    if (baseSelection?.type === 'branch') {
      fromRef = baseSelection.branch.fullRef || baseSelection.branch.name;
      if (baseSelection.branch.remote) {
        if (trackSelectedBranch) trackingRef = fromRef;
      } else if (createTrackingBranch) {
        if (remotes.length === 0) {
          notify('当前仓库还没有远端，请先在「仓库设置」中添加远端。', true);
          return;
        }
        createRemote = true;
        remote = trackingRemote.trim() || remotes[0]?.name || 'origin';
        remoteBranch = trackingBranchName.trim() || branchName;
      }
    } else {
      if (baseSelection?.type === 'commit') {
        fromRef = baseSelection.commit.sha;
      }
      if (createTrackingBranch) {
        if (remotes.length === 0) {
          notify('当前仓库还没有远端，请先在「仓库设置」中添加远端。', true);
          return;
        }
        createRemote = true;
        remote = trackingRemote.trim() || remotes[0]?.name || 'origin';
        remoteBranch = trackingBranchName.trim() || branchName;
      }
    }

    setBusy(true);
    try {
      const result = await apiPost<{ branches: Branch[]; remotePushed: boolean; remotePushError: string | null }>(
        `${API}/repositories/${repoId}/branches`,
        {
          name: branchName,
          fromRef,
          checkout: checkoutNew,
          trackingRef,
          createRemoteBranch: createRemote,
          remote,
          remoteBranch,
        },
      );
      if (trackingRef) {
        const label = baseSelection?.type === 'branch' ? baseSelection.branch.name : trackingRef;
        notify(`已创建分支「${branchName}」并跟踪「${label}」。`);
        afterChange();
        onClose();
      } else if (createRemote && !result.remotePushed) {
        notify(`已创建本地分支「${branchName}」，但推送到远端「${remote}」失败：${result.remotePushError || '未知错误'}`, true);
        afterChange();
      } else if (createRemote) {
        notify(`已创建分支「${branchName}」及跟踪分支「${remote}/${remoteBranch}」。`);
        afterChange();
        onClose();
      } else {
        notify(`已创建分支「${branchName}」。`);
        afterChange();
        onClose();
      }
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function checkout(name: string) {
    setBusy(true);
    try {
      await apiPost(`${API}/repositories/${repoId}/branches/${encodeURIComponent(name)}/checkout`, {});
      notify(`已切换到分支「${name}」。`);
      afterChange();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function renameBranch() {
    if (!renameTarget || !renameValue.trim()) return;
    setBusy(true);
    try {
      await apiPatch(`${API}/repositories/${repoId}/branches/${encodeURIComponent(renameTarget.name)}`, { newName: renameValue.trim() });
      notify(`已重命名分支为「${renameValue.trim()}」。`);
      setRenameTarget(null);
      setRenameValue('');
      afterChange();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function deleteBranch(target: { name: string; force: boolean }) {
    setBusy(true);
    try {
      await apiDelete(`${API}/repositories/${repoId}/branches/${encodeURIComponent(target.name)}`, {
        force: target.force,
        confirmed: target.force,
      });
      notify(`已删除分支「${target.name}」。`);
      setDeleteTarget(null);
      afterChange();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function doMerge(event: React.FormEvent) {
    event.preventDefault();
    if (!mergeSource.trim()) return;
    setBusy(true);
    try {
      const result = await apiPost<OperationResult>(`${API}/repositories/${repoId}/merge`, {
        sourceRef: mergeSource.trim(),
        mode: mergeMode,
      });
      setMergeOpen(false);
      notify(result.status === 'conflict' ? '合并遇到冲突，请解决冲突。' : `已合并「${mergeSource.trim()}」。`);
      afterChange();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function createTag(event: React.FormEvent) {
    event.preventDefault();
    if (!tagName.trim()) return;
    setBusy(true);
    try {
      await apiPost(`${API}/repositories/${repoId}/tags`, {
        name: tagName.trim(),
        ref: tagRef.trim(),
        message: tagMessage.trim(),
      });
      notify(`已创建标签「${tagName.trim()}」。`);
      setTagName('');
      setTagRef('');
      setTagMessage('');
      setTagOpen(false);
      afterChange();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function deleteTag(name: string) {
    setBusy(true);
    try {
      await apiDelete(`${API}/repositories/${repoId}/tags/${encodeURIComponent(name)}`);
      notify(`已删除标签「${name}」。`);
      setTagDelete(null);
      afterChange();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function fetchRemoteBranches() {
    if (remotes.length === 0) {
      notify('当前仓库还没有配置远端，请先在「仓库设置」中添加远端。', true);
      return;
    }
    setFetchingRemotes(true);
    try {
      for (const remote of remotes) {
        await apiPost(`${API}/repositories/${repoId}/fetch`, { remote: remote.name });
      }
      const { branches: freshBranches } = await fetchRefs();
      await loadPickerCommits(freshBranches);
      notify('已拉取远端分支。');
      onChanged();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setFetchingRemotes(false);
    }
  }

  function choosePickerBranch(branch: Branch) {
    setBaseSelection({ type: 'branch', branch });
    setPickerBranchRef(branch.fullRef);
    setTrackSelectedBranch(Boolean(branch.remote));
  }

  function choosePickerCommit(commit: CommitItem) {
    setBaseSelection({ type: 'commit', commit });
    setTrackSelectedBranch(false);
  }

  function resetToHead() {
    setBaseSelection(null);
    setTrackSelectedBranch(false);
  }

  const normalizedSearch = pickerSearch.trim().toLowerCase();

  function commitText(commit: CommitItem): string {
    return `${commit.shortSha} ${commit.sha} ${commit.subject} ${commit.author} ${commit.refs.join(' ')}`.toLowerCase();
  }

  const filteredPickerBranches = useMemo(() => {
    if (!normalizedSearch) return branches;
    return branches.filter((branch) => {
      const branchText = `${branch.name} ${branch.sha} ${branch.subject} ${branch.upstream}`.toLowerCase();
      if (branchText.includes(normalizedSearch)) return true;
      const commits = branchCommits[branch.fullRef] || [];
      return commits.some((commit) => commitText(commit).includes(normalizedSearch));
    });
  }, [branches, branchCommits, normalizedSearch]);

  const selectedPickerBranch = useMemo(
    () => branches.find((branch) => branch.fullRef === pickerBranchRef) || null,
    [branches, pickerBranchRef],
  );

  const selectedBranchCommits = selectedPickerBranch ? branchCommits[selectedPickerBranch.fullRef] || [] : [];
  const matchedSelectedCommits = normalizedSearch
    ? selectedBranchCommits.filter((commit) => commitText(commit).includes(normalizedSearch))
    : selectedBranchCommits;
  const visibleSelectedCommits = normalizedSearch && matchedSelectedCommits.length > 0
    ? matchedSelectedCommits
    : selectedBranchCommits;

  const normalizedBranchSearch = branchSearch.trim().toLowerCase();
  const filteredLocalBranches = useMemo(() => {
    if (!normalizedBranchSearch) return localBranches;
    return localBranches.filter((branch) =>
      `${branch.name} ${branch.sha} ${branch.subject} ${branch.upstream} ${branch.current ? '当前分支 current' : ''}`
        .toLowerCase()
        .includes(normalizedBranchSearch),
    );
  }, [localBranches, normalizedBranchSearch]);
  const filteredRemoteBranches = useMemo(() => {
    if (!normalizedBranchSearch) return remoteBranches;
    return remoteBranches.filter((branch) =>
      `${branch.name} ${branch.sha} ${branch.subject} ${branch.upstream}`
        .toLowerCase()
        .includes(normalizedBranchSearch),
    );
  }, [remoteBranches, normalizedBranchSearch]);

  const selectedBaseLabel = useMemo(() => {
    if (!baseSelection) return '当前 HEAD（默认）';
    if (baseSelection.type === 'branch') {
      return `${baseSelection.branch.remote ? '远端分支' : '本地分支'} · ${baseSelection.branch.name} · ${baseSelection.branch.sha}`;
    }
    return `提交 · ${baseSelection.commit.shortSha} · ${baseSelection.commit.subject}`;
  }, [baseSelection]);

  const titleMap: Record<BranchManagerMode, string> = {
    create: '创建分支',
    branches: '分支管理',
    tags: '标签管理',
  };
  const eyebrowMap: Record<BranchManagerMode, string> = {
    create: 'CREATE BRANCH',
    branches: 'BRANCH MANAGEMENT',
    tags: 'TAG MANAGEMENT',
  };

  const footer = mode === 'create' ? (
    <>
      <button className="gt-btn gt-btn-ghost" type="button" onClick={onClose}>取消</button>
      <span className="gt-flex-grow" />
      <button
        className="gt-btn gt-btn-primary"
        type="submit"
        form="gt-create-branch-form"
        disabled={
          busy ||
          !newBranch.trim() ||
          (!isRemoteBranchSelection && createTrackingBranch && remotes.length === 0)
        }
      >
        {busy && <Loader2 size={14} className="gt-spin" />}创建分支
      </button>
    </>
  ) : mode === 'branches' ? (
    <>
      <button className="gt-btn gt-btn-ghost" type="button" onClick={onClose}>取消</button>
      <span className="gt-flex-grow" />
      <button className="gt-btn gt-btn-secondary" type="button" onClick={() => setMergeOpen(true)}>
        <GitMerge size={14} />合并分支
      </button>
    </>
  ) : (
    <>
      <button className="gt-btn gt-btn-ghost" type="button" onClick={onClose}>取消</button>
      <span className="gt-flex-grow" />
      <button className="gt-btn gt-btn-primary" type="button" onClick={() => setTagOpen(true)}>
        <Plus size={14} />新建标签
      </button>
    </>
  );

  return (
    <Modal title={titleMap[mode]} eyebrow={eyebrowMap[mode]} size={mode === 'create' ? 'wide' : 'normal'} onClose={onClose} footer={footer}>
      {error && <div className="gt-alert error" role="alert">{error}</div>}

      {mode === 'create' && (
        <form id="gt-create-branch-form" className="gt-form-grid" onSubmit={createBranch}>
          <label className="gt-field gt-full-col">
            <span>新分支名称</span>
            <input className="gt-input" value={newBranch} placeholder="feature/new-ui" onChange={(event) => setNewBranch(event.target.value)} />
          </label>

          <div className="gt-start-picker gt-full-col">
            <div className="gt-picker-toolbar">
              <label className="gt-field gt-flex-grow">
                <span>搜索分支或分支中的提交</span>
                <span className="gt-search-input">
                  <Search size={14} />
                  <input
                    className="gt-input"
                    value={pickerSearch}
                    placeholder="输入分支名、提交信息、作者或哈希"
                    onChange={(event) => setPickerSearch(event.target.value)}
                  />
                </span>
              </label>
              <button
                className="gt-btn gt-btn-secondary"
                type="button"
                disabled={fetchingRemotes || remotes.length === 0}
                title={remotes.length === 0 ? '当前仓库没有配置远端' : '依次拉取所有远端分支'}
                onClick={() => void fetchRemoteBranches()}
              >
                {fetchingRemotes ? <Loader2 size={14} className="gt-spin" /> : remotes.length > 1 ? <RefreshCw size={14} /> : <CloudDownload size={14} />}
                拉取远端分支
              </button>
            </div>
            <div className="gt-picker-current-line">
              <span>当前起点：<strong>{selectedBaseLabel}</strong></span>
            </div>
            <div className="gt-picker-columns">
              <section className="gt-picker-section">
                <h4>分支 ({filteredPickerBranches.length})</h4>
                <div className="gt-picker-list">
                  <button
                    type="button"
                    className={`gt-picker-row-button gt-picker-head-row${baseSelection === null ? ' is-active' : ''}`}
                    onClick={resetToHead}
                  >
                    <span className="gt-picker-row-icon"><GitCommitHorizontal size={14} /></span>
                    <span className="gt-picker-option-body">
                      <span className="gt-picker-row-title">
                        <strong>当前 HEAD（默认）</strong>
                        {baseSelection === null && <span className="gt-badge gt-badge-success">已选</span>}
                        <span className="gt-badge gt-badge-neutral">HEAD</span>
                      </span>
                      <small title={head ? `${head.sha} · ${head.subject} · ${head.author}` : undefined}>
                        {head ? (
                          <>
                            <code>{head.shortSha}</code> · {head.subject} · {head.author}
                          </>
                        ) : '暂无提交（空仓库）'}
                      </small>
                    </span>
                  </button>
                  {!loading && filteredPickerBranches.length === 0 ? (
                    <div className="gt-picker-empty">没有包含匹配提交或名称匹配的分支</div>
                  ) : filteredPickerBranches.map((branch) => {
                    const commits = branchCommits[branch.fullRef] || [];
                    const matchedCount = normalizedSearch
                      ? commits.filter((commit) => commitText(commit).includes(normalizedSearch)).length
                      : 0;
                    const selectedBranch = baseSelection?.type === 'branch' && baseSelection.branch.fullRef === branch.fullRef;
                    const viewingBranch = baseSelection?.type === 'commit' && pickerBranchRef === branch.fullRef;
                    return (
                      <button
                        type="button"
                        key={branch.fullRef}
                        className={`gt-picker-row-button${selectedBranch || viewingBranch ? ' is-active' : ''}`}
                        onClick={() => choosePickerBranch(branch)}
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
                          </span>
                          <small
                            title={`${branch.sha} · ${branch.subject}${branch.upstream ? ` · 上游 ${branch.upstream}` : ''}`}
                          >
                            <code>{branch.sha}</code> · {branch.subject}
                            {branch.upstream ? ` · → ${branch.upstream}` : ''}
                            {matchedCount > 0 ? ` · ${matchedCount} 个匹配提交` : ''}
                          </small>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              <section className="gt-picker-section">
                <h4>提交 ({visibleSelectedCommits.length})</h4>
                <div className="gt-picker-list">
                  {!selectedPickerBranch ? (
                    <div className="gt-picker-empty">请先在左侧选择一个分支</div>
                  ) : pickerLoading ? (
                    <Spinner label="正在加载分支提交…" />
                  ) : visibleSelectedCommits.length === 0 ? (
                    <div className="gt-picker-empty">该分支没有匹配的提交</div>
                  ) : visibleSelectedCommits.map((commit) => {
                    const selectedCommit = baseSelection?.type === 'commit' && baseSelection.commit.sha === commit.sha;
                    return (
                      <button
                        type="button"
                        key={commit.sha}
                        className={`gt-picker-row-button gt-picker-commit-row${selectedCommit ? ' is-active' : ''}`}
                        onClick={() => choosePickerCommit(commit)}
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
          </div>

          {isRemoteBranchSelection ? (
            <label className="gt-check gt-full-col">
              <input
                type="checkbox"
                checked={trackSelectedBranch}
                onChange={(event) => setTrackSelectedBranch(event.target.checked)}
              />
              <span>跟踪此分支</span>
            </label>
          ) : (
            <>
              <label className="gt-check gt-full-col">
                <input
                  type="checkbox"
                  checked={createTrackingBranch}
                  onChange={(event) => setCreateTrackingBranch(event.target.checked)}
                />
                <span>创建跟踪分支（在远端创建分支并设置上游）</span>
              </label>
              {createTrackingBranch && (
                <>
                  <label className="gt-field">
                    <span>目标远端</span>
                    {remotes.length > 0 ? (
                      <select
                        className="gt-input"
                        value={trackingRemote || remotes[0]?.name || ''}
                        onChange={(event) => setTrackingRemote(event.target.value)}
                      >
                        {remotes.map((remote) => (
                          <option key={remote.name} value={remote.name}>{remote.name} · {remote.fetchUrl}</option>
                        ))}
                      </select>
                    ) : (
                      <p className="gt-muted-note">当前仓库还没有远端，请先在「仓库设置」中添加。</p>
                    )}
                  </label>
                  <label className="gt-field">
                    <span>跟踪分支名称（留空默认与新分支同名）</span>
                    <input
                      className="gt-input"
                      value={trackingBranchName}
                      placeholder={newBranch.trim() || '默认与新分支同名'}
                      onChange={(event) => setTrackingBranchName(event.target.value)}
                    />
                  </label>
                </>
              )}
            </>
          )}

          <label className="gt-check gt-full-col">
            <input type="checkbox" checked={checkoutNew} onChange={(event) => setCheckoutNew(event.target.checked)} />
            <span>创建后切换到该分支</span>
          </label>
        </form>
      )}

      {mode === 'branches' && (
        <>
          {loading ? (
            <Spinner label="正在加载分支…" />
          ) : (
            <>
              <div className="gt-manager-search">
                <span className="gt-search-input">
                  <Search size={14} />
                  <input
                    className="gt-input"
                    value={branchSearch}
                    placeholder="搜索分支名、提交信息、提交哈希或上游分支"
                    aria-label="搜索分支"
                    onChange={(event) => setBranchSearch(event.target.value)}
                  />
                </span>
                <small>匹配 {filteredLocalBranches.length + filteredRemoteBranches.length} / {branches.length} 个分支</small>
              </div>
              {filteredLocalBranches.length === 0 && filteredRemoteBranches.length === 0 && (
                <div className="gt-picker-empty">没有匹配的分支</div>
              )}
              <section className="gt-manager-section">
                <header className="gt-manager-head">
                  <strong>本地分支</strong>
                  <small>{filteredLocalBranches.length} / {localBranches.length} 个</small>
                </header>
                <div className="gt-manager-list">
                  {filteredLocalBranches.length === 0 ? (
                    <EmptyBlock icon={<GitBranch size={22} />} title={branchSearch.trim() ? '没有匹配的本地分支' : '没有分支'} />
                  ) : filteredLocalBranches.map((branch) => (
                    <div className={`gt-ref-row${branch.current ? ' is-current' : ''}`} key={branch.fullRef}>
                      <span className="gt-ref-icon"><GitBranch size={14} /></span>
                      <div className="gt-ref-copy">
                        <strong title={branch.name}>{branch.name}</strong>
                        <small title={branch.subject}>
                          <code>{branch.sha}</code>
                          {(branch.ahead > 0 || branch.behind > 0) ? ` · ↑${branch.ahead} ↓${branch.behind}` : ''}
                          {branch.upstream ? ` · → ${branch.upstream}` : ' · 未设置上游'}
                          {branch.current ? ' · 当前分支' : ''}
                        </small>
                      </div>
                      <div className="gt-ref-actions">
                        {!branch.current && (
                          <button className="gt-icon-btn" type="button" title="切换到该分支" aria-label={`切换到 ${branch.name}`} disabled={busy} onClick={() => void checkout(branch.name)}>
                            <GitBranch size={14} />
                          </button>
                        )}
                        <button
                          className="gt-icon-btn"
                          type="button"
                          title="重命名分支"
                          aria-label={`重命名 ${branch.name}`}
                          disabled={busy}
                          onClick={() => { setRenameTarget(branch); setRenameValue(branch.name); }}
                        >
                          <Pencil size={13} />
                        </button>
                        {!branch.current && (
                          <button
                            className="gt-icon-btn gt-danger"
                            type="button"
                            title="删除分支"
                            aria-label={`删除分支 ${branch.name}`}
                            disabled={busy}
                            onClick={() => setDeleteTarget({ name: branch.name, force: false })}
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
              {(remoteBranches.length > 0 || branchSearch.trim()) && (
                <section className="gt-manager-section">
                  <header className="gt-manager-head">
                    <strong>远端分支</strong>
                    <small>{filteredRemoteBranches.length} / {remoteBranches.length} 个</small>
                  </header>
                  <div className="gt-manager-list">
                    {filteredRemoteBranches.length === 0 ? (
                      <div className="gt-ref-empty">没有匹配的远端分支</div>
                    ) : filteredRemoteBranches.map((branch) => (
                      <div className="gt-ref-row gt-ref-row-remote" key={branch.fullRef}>
                        <span className="gt-ref-icon"><CloudDownload size={14} /></span>
                        <div className="gt-ref-copy">
                          <strong title={branch.name}>{branch.name}</strong>
                          <small title={branch.subject}><code>{branch.sha}</code> · {branch.subject}</small>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </>
      )}

      {mode === 'tags' && (
        <section className="gt-manager-section">
          <header className="gt-manager-head">
            <strong>标签</strong>
            <small>{tags.length} 个</small>
          </header>
          <div className="gt-manager-list">
            {loading ? (
              <Spinner label="正在加载标签…" />
            ) : tags.length === 0 ? (
              <div className="gt-ref-empty">暂无标签</div>
            ) : tags.map((tag) => (
              <div className="gt-ref-row" key={tag.name}>
                <span className="gt-ref-icon"><Tag size={14} /></span>
                <div className="gt-ref-copy">
                  <strong title={tag.name}>{tag.name}</strong>
                  <small title={tag.subject || '轻量标签'}>{tag.subject || '轻量标签'} · {formatDate(tag.date)}</small>
                </div>
                <div className="gt-ref-actions">
                  <button className="gt-icon-btn gt-danger" type="button" aria-label={`删除标签 ${tag.name}`} title="删除标签" onClick={() => setTagDelete(tag.name)}>
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {mergeOpen && (
        <Modal
          nested
          title="合并分支"
          eyebrow="MERGE"
          size="compact"
          onClose={() => setMergeOpen(false)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" onClick={() => setMergeOpen(false)}>取消</button>
              <span className="gt-flex-grow" />
              <button className="gt-btn gt-btn-primary" type="submit" form="gt-merge-form" disabled={busy || !mergeSource.trim()}>
                {busy && <Loader2 size={14} className="gt-spin" />}合并到当前分支
              </button>
            </>
          }
        >
          <form id="gt-merge-form" className="gt-form-grid" onSubmit={doMerge}>
            <p className="gt-muted-note gt-full-col">将所选来源分支合并到当前分支；遇到冲突时会暂停并进入冲突解决流程。</p>
            <label className="gt-field gt-full-col">
              <span>来源引用</span>
              <select className="gt-input" value={mergeSource} onChange={(event) => setMergeSource(event.target.value)}>
                <option value="">请选择分支</option>
                {branchOptions.map((branch) => (
                  <option key={branch.fullRef} value={branch.name}>
                    {branch.name}{branch.current ? '（当前）' : branch.remote ? '（远端）' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="gt-field gt-full-col">
              <span>合并模式</span>
              <select className="gt-input" value={mergeMode} onChange={(event) => setMergeMode(event.target.value as 'no-ff' | 'ff-only')}>
                <option value="no-ff">--no-ff（始终创建合并提交）</option>
                <option value="ff-only">--ff-only（仅允许快进）</option>
              </select>
            </label>
          </form>
        </Modal>
      )}

      {tagOpen && (
        <Modal
          nested
          title="新建标签"
          eyebrow="NEW TAG"
          size="compact"
          onClose={() => setTagOpen(false)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" onClick={() => setTagOpen(false)}>取消</button>
              <span className="gt-flex-grow" />
              <button className="gt-btn gt-btn-primary" type="submit" form="gt-create-tag-form" disabled={busy || !tagName.trim()}>
                {busy && <Loader2 size={14} className="gt-spin" />}创建标签
              </button>
            </>
          }
        >
          <form id="gt-create-tag-form" className="gt-form-grid" onSubmit={createTag}>
            <label className="gt-field gt-full-col">
              <span>标签名</span>
              <input className="gt-input" value={tagName} placeholder="v1.0.0" onChange={(event) => setTagName(event.target.value)} />
            </label>
            <label className="gt-field gt-full-col">
              <span>目标引用（可选）</span>
              <input className="gt-input" value={tagRef} placeholder="默认 HEAD" onChange={(event) => setTagRef(event.target.value)} />
            </label>
            <label className="gt-field gt-full-col">
              <span>附注信息（可选，填写后创建附注标签）</span>
              <input className="gt-input" value={tagMessage} placeholder="Release notes" onChange={(event) => setTagMessage(event.target.value)} />
            </label>
          </form>
        </Modal>
      )}

      {renameTarget && (
        <Modal
          nested
          title="重命名分支"
          eyebrow="RENAME BRANCH"
          size="compact"
          onClose={() => setRenameTarget(null)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" onClick={() => setRenameTarget(null)}>取消</button>
              <span className="gt-flex-grow" />
              <button className="gt-btn gt-btn-primary" type="button" disabled={busy || !renameValue.trim()} onClick={() => void renameBranch()}>保存</button>
            </>
          }
        >
          <div className="gt-form-grid">
            <div className="gt-source-summary gt-full-col"><strong>{renameTarget.name}</strong></div>
            <label className="gt-field gt-full-col">
              <span>新的分支名</span>
              <input className="gt-input" value={renameValue} onChange={(event) => setRenameValue(event.target.value)} />
            </label>
          </div>
        </Modal>
      )}

      {deleteTarget && (
        <ConfirmModal
          nested
          title="删除分支"
          description="删除后会移除该分支引用；普通删除仅允许删除已合并分支，强制删除会丢弃未合并提交。"
          target={deleteTarget.name}
          confirmLabel={deleteTarget.force ? '强制删除分支' : '删除分支'}
          busy={busy}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => void deleteBranch(deleteTarget)}
        >
          <label className="gt-check">
            <input
              type="checkbox"
              checked={deleteTarget.force}
              onChange={(event) => setDeleteTarget({ ...deleteTarget, force: event.target.checked })}
            />
            <span>强制删除未合并分支（-D）</span>
          </label>
        </ConfirmModal>
      )}

      {tagDelete && (
        <ConfirmModal
          nested
          title="删除标签"
          description="将删除服务器仓库中的标签引用。"
          target={tagDelete}
          confirmLabel="删除标签"
          busy={busy}
          onClose={() => setTagDelete(null)}
          onConfirm={() => void deleteTag(tagDelete)}
        />
      )}
    </Modal>
  );
}
