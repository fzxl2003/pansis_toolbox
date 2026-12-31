import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CloudDownload,
  GitBranch,
  GitCommitHorizontal,
  GripVertical,
  Loader2,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';

import { apiGet, apiPost } from '../../../frontend/src/api/client';
import type {
  Branch,
  CherryPickBranchOption,
  CherryPickContext,
  CommitItem,
  OperationState,
} from './types';
import { API, errorMessage, formatDate } from './utils';
import { ConfirmModal, Modal, Spinner } from './ui';

type SelectedCommit = {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  date: string;
  refs: string[];
};

type ApplyResult = {
  status: string;
  operation?: OperationState;
  result?: {
    branchRef?: string;
    branchName?: string;
    newTip?: string;
    createdNewBranch?: boolean;
    pushed?: boolean;
    pushError?: string | null;
  };
};

function suggestBranchName(branch: CherryPickBranchOption | null, shortSha: string): string {
  const base = branch ? `${branch.name}-cherry-pick` : `cherry-pick-${shortSha}`;
  return base.slice(0, 180);
}

function commitMatches(commit: CommitItem, query: string): boolean {
  const haystack = [
    commit.sha,
    commit.shortSha,
    commit.subject,
    commit.message,
    commit.author,
    commit.authorEmail,
    commit.refs.join(' '),
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(query);
}

export function CherryPickModal({
  repoId,
  anchorCommit,
  onClose,
  onRefresh,
  onOpenConflicts,
  notify,
}: {
  repoId: string;
  anchorCommit: string;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onOpenConflicts: () => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [context, setContext] = useState<CherryPickContext | null>(null);
  const [contextLoading, setContextLoading] = useState(true);
  const [contextError, setContextError] = useState('');

  const [selected, setSelected] = useState<SelectedCommit[]>([]);
  const [targetRef, setTargetRef] = useState('');
  const [keepDescendants, setKeepDescendants] = useState(true);
  const [mode, setMode] = useState<'new_branch' | 'overwrite'>('new_branch');
  const [newBranchName, setNewBranchName] = useState('');
  const [newBranchTouched, setNewBranchTouched] = useState(false);
  const [overwriteConfirmed, setOverwriteConfirmed] = useState(false);
  const [push, setPush] = useState(false);
  const [squashMode, setSquashMode] = useState<'none' | 'include' | 'exclude'>('none');
  const [squashMessage, setSquashMessage] = useState('');
  const [forceConfirmOpen, setForceConfirmOpen] = useState(false);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerBranches, setPickerBranches] = useState<Branch[]>([]);
  const [pickerBranchRef, setPickerBranchRef] = useState('');
  const [pickerBranchCommits, setPickerBranchCommits] = useState<Record<string, CommitItem[]>>({});
  const [pickerAncestorShas, setPickerAncestorShas] = useState<Set<string>>(new Set());
  const [pickerChosen, setPickerChosen] = useState<SelectedCommit[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dragIndexRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    setContextLoading(true);
    setContextError('');
    setContext(null);
    setSelected([]);
    apiGet<CherryPickContext>(
      `${API}/repositories/${repoId}/cherry-pick/context?commit=${encodeURIComponent(anchorCommit)}`,
    )
      .then((result) => {
        if (cancelled) return;
        setContext(result);
        const initialCommit: SelectedCommit = {
          sha: result.commit.sha,
          shortSha: result.commit.shortSha,
          subject: result.commit.subject,
          author: result.commit.author,
          date: result.commit.date,
          refs: [],
        };
        setSelected([initialCommit]);
        const defaultBranch =
          result.branches.find((item) => item.fullRef === result.defaultTargetRef) ||
          result.branches[0] ||
          null;
        const dirtyCurrent = Boolean(defaultBranch && defaultBranch.current && !result.worktreeClean);
        setTargetRef(defaultBranch?.fullRef || '');
        setKeepDescendants(Boolean(defaultBranch && !defaultBranch.isTip));
        setMode(defaultBranch && defaultBranch.isTip && !dirtyCurrent ? 'overwrite' : 'new_branch');
        setNewBranchName(suggestBranchName(defaultBranch, result.commit.shortSha));
        setNewBranchTouched(false);
        setOverwriteConfirmed(false);
        setPush(false);
        setSquashMode('none');
        setSquashMessage('');
        setError('');
      })
      .catch((exc) => {
        if (!cancelled) setContextError(errorMessage(exc));
      })
      .finally(() => {
        if (!cancelled) setContextLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repoId, anchorCommit]);

  const targetBranch = useMemo(
    () => context?.branches.find((item) => item.fullRef === targetRef) || null,
    [context, targetRef],
  );
  const hasDescendants = Boolean(targetBranch && !targetBranch.isTip);
  const preserveAnchor = Boolean(
    context && squashMode !== 'include' && selected.length > 0 && selected[0]?.sha === context.commit.sha,
  );
  const effectiveMode: 'new_branch' | 'overwrite' = !targetBranch || (hasDescendants && !keepDescendants)
    ? 'new_branch'
    : mode;
  const rewritten = Boolean(
    targetBranch && effectiveMode === 'overwrite' && !(targetBranch.isTip && preserveAnchor),
  );
  const overwriteDisabled = Boolean(
    targetBranch && targetBranch.current && context && !context.worktreeClean,
  );
  const needsForce = Boolean(
    effectiveMode === 'overwrite' && push && targetBranch?.upstream && rewritten,
  );
  const selectedCount = selected.length;
  const selectedShas = useMemo(() => new Set(selected.map((item) => item.sha)), [selected]);
  const needsMore = selectedCount < 2;
  const squashInvalid =
    squashMode !== 'none' &&
    (selectedCount < 2 ||
      !squashMessage.trim() ||
      (squashMode === 'exclude' && selected[0]?.sha !== context?.commit.sha));
  const branchNameInvalid = effectiveMode === 'new_branch' && !newBranchName.trim();
  const targetMissing = Boolean(context && context.branches.length > 0 && !targetBranch);
  const overwriteInvalid = effectiveMode === 'overwrite' && (!overwriteConfirmed || overwriteDisabled);
  const canSubmit =
    Boolean(context) &&
    !busy &&
    !needsMore &&
    !squashInvalid &&
    !branchNameInvalid &&
    !targetMissing &&
    !overwriteInvalid;
  const normalizedPickerSearch = pickerSearch.trim().toLowerCase();
  const pickerFilteredBranches = useMemo(() => {
    if (!normalizedPickerSearch) return pickerBranches;
    return pickerBranches.filter((branch) => {
      const branchText = `${branch.name} ${branch.fullRef} ${branch.sha} ${branch.subject} ${branch.upstream}`.toLowerCase();
      if (branchText.includes(normalizedPickerSearch)) return true;
      return (pickerBranchCommits[branch.fullRef] || []).some((commit) => commitMatches(commit, normalizedPickerSearch));
    });
  }, [pickerBranches, pickerBranchCommits, normalizedPickerSearch]);
  const pickerSelectedBranch = useMemo(
    () => pickerBranches.find((branch) => branch.fullRef === pickerBranchRef) || null,
    [pickerBranches, pickerBranchRef],
  );
  const pickerSourceCommits = pickerBranchRef ? pickerBranchCommits[pickerBranchRef] || [] : [];
  const pickerMatchedCommits = normalizedPickerSearch
    ? pickerSourceCommits.filter((commit) => commitMatches(commit, normalizedPickerSearch))
    : pickerSourceCommits;
  const pickerVisibleCommits =
    normalizedPickerSearch && pickerMatchedCommits.length > 0 ? pickerMatchedCommits : pickerSourceCommits;

  function handleTargetChange(ref: string) {
    setTargetRef(ref);
    const branch = context?.branches.find((item) => item.fullRef === ref) || null;
    const dirtyCurrent = Boolean(branch && branch.current && context && !context.worktreeClean);
    setKeepDescendants(Boolean(branch && !branch.isTip));
    setMode(branch && branch.isTip && !dirtyCurrent ? 'overwrite' : 'new_branch');
    setOverwriteConfirmed(false);
    setPush(false);
    setForceConfirmOpen(false);
    setError('');
    if (!newBranchTouched) {
      setNewBranchName(suggestBranchName(branch, context?.commit.shortSha || ''));
    }
  }

  function handleKeepDescendantsChange(keep: boolean) {
    setKeepDescendants(keep);
    if (!keep) {
      setMode('new_branch');
      setOverwriteConfirmed(false);
      setPush(false);
      setForceConfirmOpen(false);
    }
    setError('');
  }

  function handleModeChange(next: 'new_branch' | 'overwrite') {
    setMode(next);
    setOverwriteConfirmed(false);
    setPush(false);
    setForceConfirmOpen(false);
    setError('');
  }

  async function openCommitPicker() {
    setPickerOpen(true);
    setPickerSearch('');
    setPickerChosen([]);
    setPickerAncestorShas(new Set());
    setPickerError('');
    setPickerLoading(true);
    const anchorSha = context?.commit.sha || anchorCommit;
    try {
      const [branchResult, ancestorResult] = await Promise.all([
        apiGet<{ branches: Branch[] }>(`${API}/repositories/${repoId}/branches`),
        apiGet<{ shas: string[] }>(
          `${API}/repositories/${repoId}/cherry-pick/ancestors?commit=${encodeURIComponent(anchorSha)}&limit=2000`,
        ).catch(() => ({ shas: [] as string[] })),
      ]);
      const ancestorSet = new Set(ancestorResult.shas);
      ancestorSet.add(anchorSha);
      setPickerAncestorShas(ancestorSet);
      const branches = branchResult.branches;
      setPickerBranches(branches);
      const entries = await Promise.all(
        branches.map(async (branch) => {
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
      const commitsMap = Object.fromEntries(entries);
      setPickerBranchCommits(commitsMap);
      setPickerBranchRef(
        (current) =>
          branches.find((branch) => branch.fullRef === current)?.fullRef ||
          branches.find((branch) => branch.fullRef === targetBranch?.fullRef)?.fullRef ||
          branches.find((branch) => branch.current)?.fullRef ||
          branches[0]?.fullRef ||
          '',
      );
    } catch (exc) {
      setPickerError(errorMessage(exc));
    } finally {
      setPickerLoading(false);
    }
  }

  function togglePickerCommit(commit: CommitItem) {
    if (selectedShas.has(commit.sha) || pickerAncestorShas.has(commit.sha)) return;
    setPickerChosen((current) =>
      current.some((item) => item.sha === commit.sha)
        ? current.filter((item) => item.sha !== commit.sha)
        : [
            ...current,
            {
              sha: commit.sha,
              shortSha: commit.shortSha,
              subject: commit.subject,
              author: commit.author,
              date: commit.date,
              refs: commit.refs,
            },
          ],
    );
  }

  function confirmPickerAdd() {
    setSelected((current) => {
      const existing = new Set(current.map((item) => item.sha));
      return [...current, ...pickerChosen.filter((item) => !existing.has(item.sha))];
    });
    setPickerChosen([]);
    setPickerOpen(false);
  }

  function removeCommit(sha: string) {
    if (sha === context?.commit.sha) return;
    setSelected((current) => current.filter((item) => item.sha !== sha));
  }

  function moveCommit(from: number, to: number) {
    setSelected((current) => {
      if (to < 0 || to >= current.length || from < 0 || from >= current.length || from === to) {
        return current;
      }
      const next = [...current];
      const [entry] = next.splice(from, 1);
      next.splice(to, 0, entry);
      return next;
    });
  }

  function defaultSquashMessage(next: 'include' | 'exclude'): string {
    const source = next === 'exclude' ? selected.slice(1) : selected;
    return source.map((item) => item.subject).join('\n');
  }

  function handleSquashMode(next: 'none' | 'include' | 'exclude') {
    if (next === 'exclude' && selected[0]?.sha !== context?.commit.sha) return;
    setSquashMode(next);
    setSquashMessage(next === 'none' ? '' : defaultSquashMessage(next));
  }

  function handleMainClose() {
    if (pickerOpen) {
      setPickerOpen(false);
      setPickerChosen([]);
      return;
    }
    onClose();
  }

  async function submit(confirmedForcePush: boolean) {
    if (!context || !canSubmit) return;
    if (needsForce && !confirmedForcePush) {
      setForceConfirmOpen(true);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const omitTargetBranch = Boolean(targetBranch && hasDescendants && !keepDescendants);
      const payload = {
        anchorCommit: context.commit.sha,
        commits: selected.map((item) => item.sha),
        targetBranchRef: omitTargetBranch ? '' : targetBranch?.fullRef || '',
        expectedBranchTipSha: omitTargetBranch ? '' : targetBranch?.tipSha || '',
        keepDescendants: Boolean(targetBranch && hasDescendants && keepDescendants),
        squash: squashMode === 'include',
        squashMode,
        squashMessage: squashMode !== 'none' ? squashMessage.trim() : '',
        mode: effectiveMode,
        newBranchName: effectiveMode === 'new_branch' ? newBranchName.trim() : '',
        push: effectiveMode === 'overwrite' && push,
        confirmedOverwrite: effectiveMode === 'overwrite' ? overwriteConfirmed : false,
        confirmedForcePush: effectiveMode === 'overwrite' ? confirmedForcePush : false,
      };
      const result = await apiPost<ApplyResult>(`${API}/repositories/${repoId}/cherry-pick/apply`, payload);
      setForceConfirmOpen(false);
      const paused =
        result.status === 'paused' ||
        result.status === 'conflict' ||
        Boolean(result.operation?.inProgress);
      if (paused) {
        notify('Cherry-pick 遇到冲突，请依次解决冲突。');
        await onRefresh();
        onClose();
        onOpenConflicts();
        return;
      }
      const final = result.result;
      const branchLabel = final?.branchName || targetBranch?.name || newBranchName.trim() || '';
      if (effectiveMode === 'new_branch') {
        notify(`已创建新分支「${branchLabel}」并完成 Cherry-pick。`);
      } else if (push && targetBranch?.upstream) {
        if (final?.pushError) {
          notify(`已更新分支「${branchLabel}」，但推送失败：${final.pushError}`, true);
        } else {
          notify(`已更新分支「${branchLabel}」并推送到 ${targetBranch.upstream}。`);
        }
      } else {
        notify(`已更新分支「${branchLabel}」。`);
      }
      await onRefresh();
      onClose();
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setBusy(false);
    }
  }

  const title = context ? `Cherry-pick · ${context.commit.shortSha}` : 'Cherry-pick';
  const footer = context && !contextError ? (
    <>
      <button className="gt-btn gt-btn-ghost" type="button" disabled={busy} onClick={handleMainClose}>取消</button>
      <span className="gt-flex-grow" />
      <button
        className="gt-btn gt-btn-primary"
        type="button"
        disabled={!canSubmit}
        onClick={() => void submit(false)}
      >
        {busy ? <Loader2 size={14} className="gt-spin" /> : <GitBranch size={14} />}
        {effectiveMode === 'new_branch' ? '创建分支并 Cherry-pick' : '覆盖分支并 Cherry-pick'}
      </button>
    </>
  ) : null;

  return (
    <>
    <Modal title={title} eyebrow="CHERRY-PICK" size="wide" onClose={handleMainClose} footer={footer}>
      {contextLoading ? (
        <Spinner label="正在读取提交与分支信息…" />
      ) : contextError ? (
        <div className="gt-alert error" role="alert">
          <AlertTriangle size={15} />
          <span>{contextError}</span>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={onClose}>关闭</button>
        </div>
      ) : context ? (
        <>
          {error && <div className="gt-alert error" role="alert">{error}</div>}

          <div className="gt-cp-base">
            <div>
              <span>基准提交</span>
              <strong title={context.commit.subject}>{context.commit.subject}</strong>
              <small>
                <code>{context.commit.sha}</code> · {context.commit.author} · {formatDate(context.commit.date)}
              </small>
            </div>
            <div>
              <span>当前检出分支</span>
              <strong>{context.currentBranch || 'detached HEAD'}</strong>
              <small>{context.worktreeClean ? '工作区干净' : '工作区存在未提交修改'}</small>
            </div>
          </div>

          <section className="gt-cp-section">
            <div className="gt-cp-section-head">
              <div>
                <h4>待应用提交（按顺序）</h4>
              </div>
              <div className="gt-row-actions">
                <span className="gt-badge gt-badge-neutral">{selected.length} 个</span>
                <button
                  className="gt-btn gt-btn-secondary gt-btn-sm"
                  type="button"
                  onClick={() => void openCommitPicker()}
                >
                  <Plus size={13} />搜索并添加提交
                </button>
              </div>
            </div>
            <div className="gt-cp-selected-list">
              {selected.map((item, index) => (
                <div
                  className={`gt-cp-selected-row${item.sha === context.commit.sha ? ' is-anchor' : ''}`}
                  key={item.sha}
                  draggable
                  onDragStart={(event) => {
                    dragIndexRef.current = index;
                    event.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragOver={(event) => {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const from = dragIndexRef.current;
                    dragIndexRef.current = null;
                    if (from !== null && from !== index) moveCommit(from, index);
                  }}
                  onDragEnd={() => {
                    dragIndexRef.current = null;
                  }}
                >
                  <span className="gt-cp-drag" title="拖拽调整顺序"><GripVertical size={14} /></span>
                  <span className="gt-cp-index">{index + 1}</span>
                  <div className="gt-cp-selected-main">
                    <strong title={item.subject}>
                      {item.subject}
                      {item.sha === context.commit.sha && <span className="gt-cp-tag">当前提交</span>}
                    </strong>
                    <small>
                      <code>{item.shortSha}</code> · {item.author} · {formatDate(item.date)}
                    </small>
                  </div>
                  <div className="gt-cp-row-actions">
                    <button
                      className="gt-icon-btn"
                      type="button"
                      aria-label="上移"
                      title="上移"
                      disabled={index === 0}
                      onClick={() => moveCommit(index, index - 1)}
                    >
                      <ArrowUp size={14} />
                    </button>
                    <button
                      className="gt-icon-btn"
                      type="button"
                      aria-label="下移"
                      title="下移"
                      disabled={index === selected.length - 1}
                      onClick={() => moveCommit(index, index + 1)}
                    >
                      <ArrowDown size={14} />
                    </button>
                    {item.sha !== context.commit.sha && (
                      <button
                        className="gt-icon-btn gt-danger"
                        type="button"
                        aria-label={`移除 ${item.shortSha}`}
                        title="移除该提交"
                        onClick={() => removeCommit(item.sha)}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="gt-cp-section">
            <div className="gt-cp-section-head">
              <div>
                <h4>合并提交</h4>
              </div>
            </div>
            <div className="gt-cp-squash-modes" role="group" aria-label="合并方式">
              <button
                type="button"
                className={squashMode === 'none' ? 'is-active' : ''}
                onClick={() => handleSquashMode('none')}
              >
                <strong>不合并</strong>
                <small>按顺序逐个应用，保留各自提交信息。</small>
              </button>
              <button
                type="button"
                className={squashMode === 'include' ? 'is-active' : ''}
                onClick={() => handleSquashMode('include')}
              >
                <strong>合并（含当前提交）</strong>
                <small>当前提交与其余提交合并为一个，作者取第一个选中提交。</small>
              </button>
              <button
                type="button"
                className={squashMode === 'exclude' ? 'is-active' : ''}
                disabled={selected[0]?.sha !== context.commit.sha}
                title={selected[0]?.sha !== context.commit.sha ? '请将当前提交保持在列表第一位' : undefined}
                onClick={() => handleSquashMode('exclude')}
              >
                <strong>合并（不含当前提交）</strong>
                <small>保留当前提交不变，仅合并其余提交，作者取第一个其余提交。</small>
              </button>
            </div>
            {squashMode !== 'none' && (
              <label className="gt-field">
                <span>合并后的提交信息</span>
                <textarea
                  className="gt-input"
                  rows={3}
                  maxLength={5000}
                  value={squashMessage}
                  placeholder="描述合并后的提交"
                  onChange={(event) => setSquashMessage(event.target.value)}
                />
              </label>
            )}
          </section>

          <section className="gt-cp-section">
            <div className="gt-cp-section-head">
              <div>
                <h4>应用目标</h4>
              </div>
            </div>
            {context.branches.length === 0 && (
              <div className="gt-picker-note">
                当前提交不属于任何本地分支历史，只能基于该提交创建新分支。
              </div>
            )}

            {targetBranch && hasDescendants && (
              <div className="gt-cp-options">
                <div className="gt-field">
                  <span>后续提交处理</span>
                  <div className="gt-edit-modes is-horizontal">
                    <label className={`gt-edit-mode${keepDescendants ? ' is-active' : ''}`}>
                      <input
                        type="radio"
                        name="gt-cp-keep-descendants"
                        checked={keepDescendants}
                        onChange={() => handleKeepDescendantsChange(true)}
                      />
                      <span>
                        <strong>保留当前分支的后续提交</strong>
                        <small>按原顺序将这 {targetBranch.descendantCount} 个后续提交重放到新序列之后</small>
                      </span>
                    </label>
                    <label className={`gt-edit-mode is-danger${!keepDescendants ? ' is-active' : ''}`}>
                      <input
                        type="radio"
                        name="gt-cp-keep-descendants"
                        checked={!keepDescendants}
                        onChange={() => handleKeepDescendantsChange(false)}
                      />
                      <span>
                        <strong>不保留后续提交</strong>
                        <small>仅保留新序列，必须创建新分支，原分支保持不变</small>
                      </span>
                    </label>
                  </div>
                </div>

                {keepDescendants && (
                  <div className="gt-field">
                    <span>应用方式</span>
                    <div className="gt-edit-modes is-horizontal">
                      <label className={`gt-edit-mode${mode === 'new_branch' ? ' is-active' : ''}`}>
                        <input
                          type="radio"
                          name="gt-cp-mode"
                          checked={mode === 'new_branch'}
                          onChange={() => handleModeChange('new_branch')}
                        />
                        <span>
                          <strong>创建新分支</strong>
                          <small>原分支及后续提交保持不变，新分支指向重放后的最终结果</small>
                        </span>
                      </label>
                      <label className={`gt-edit-mode is-danger${mode === 'overwrite' ? ' is-active' : ''}${overwriteDisabled ? ' is-disabled' : ''}`}>
                        <input
                          type="radio"
                          name="gt-cp-mode"
                          checked={mode === 'overwrite'}
                          disabled={overwriteDisabled}
                          onChange={() => handleModeChange('overwrite')}
                        />
                        <span>
                          <strong>覆盖原分支</strong>
                          <small>
                            {overwriteDisabled
                              ? '当前工作区存在未提交修改，请先清理后再覆盖当前分支'
                              : '重写目标分支历史，后续提交会生成新哈希'}
                          </small>
                        </span>
                      </label>
                    </div>
                  </div>
                )}
              </div>
            )}

            {context.branches.length > 0 && !(targetBranch && hasDescendants && !keepDescendants) && (
              <label className="gt-field">
                <span>目标分支</span>
                <select
                  className="gt-input"
                  value={targetRef}
                  onChange={(event) => handleTargetChange(event.target.value)}
                >
                  {context.branches.map((branch) => (
                    <option key={branch.fullRef} value={branch.fullRef}>
                      {branch.current ? '当前分支 · ' : ''}{branch.name}
                      {branch.isTip ? '（当前提交为最新提交）' : `（后续 ${branch.descendantCount} 个提交）`}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {targetBranch && targetBranch.isTip && (
              <div className="gt-cp-options">
                <div className="gt-field">
                  <span>应用方式</span>
                  <div className="gt-edit-modes is-horizontal">
                    <label className={`gt-edit-mode is-danger${mode === 'overwrite' ? ' is-active' : ''}${overwriteDisabled ? ' is-disabled' : ''}`}>
                      <input
                        type="radio"
                        name="gt-cp-mode-tip"
                        checked={mode === 'overwrite'}
                        disabled={overwriteDisabled}
                        onChange={() => handleModeChange('overwrite')}
                      />
                      <span>
                        <strong>
                          {targetBranch.current
                            ? `在当前分支「${targetBranch.name}」上增加提交`
                            : `在分支「${targetBranch.name}」上增加提交`}
                        </strong>
                        <small>
                          {overwriteDisabled
                            ? '当前工作区存在未提交修改，请先清理后再更新当前分支'
                            : preserveAnchor
                              ? '在当前最新提交之后追加新的提交'
                              : '调整顺序或合并后，当前提交会被重写为新提交'}
                        </small>
                      </span>
                    </label>
                    <label className={`gt-edit-mode${mode === 'new_branch' ? ' is-active' : ''}`}>
                      <input
                        type="radio"
                        name="gt-cp-mode-tip"
                        checked={mode === 'new_branch'}
                        onChange={() => handleModeChange('new_branch')}
                      />
                      <span>
                        <strong>创建新分支</strong>
                        <small>目标分支保持不变，新分支从新提交序列开始</small>
                      </span>
                    </label>
                  </div>
                </div>
              </div>
            )}

            {effectiveMode === 'overwrite' && rewritten && (
              <div className="gt-alert error" role="alert">
                <AlertTriangle size={15} />
                <span>
                  覆盖原分支将重写历史，后续提交会生成新哈希
                  {push && targetBranch?.upstream ? '；推送到远端需要使用 --force-with-lease' : ''}。
                </span>
              </div>
            )}

            {effectiveMode === 'overwrite' && (
              <div className="gt-cp-options">
                <label className="gt-check">
                  <input
                    type="checkbox"
                    checked={overwriteConfirmed}
                    disabled={overwriteDisabled}
                    onChange={(event) => setOverwriteConfirmed(event.target.checked)}
                  />
                  <span>我确认覆盖分支「{targetBranch?.name}」</span>
                </label>
                {targetBranch?.upstream && (
                  <>
                    <label className="gt-check">
                      <input
                        type="checkbox"
                        checked={push}
                        disabled={busy}
                        onChange={(event) => setPush(event.target.checked)}
                      />
                      <span>
                        同时推送到跟踪分支 {targetBranch.upstream}
                        {push && rewritten && '（需要使用 --force-with-lease 二次确认）'}
                      </span>
                    </label>
                  </>
                )}
              </div>
            )}

            {effectiveMode === 'new_branch' && (
              <label className="gt-field">
                <span>新分支名称</span>
                <input
                  className="gt-input"
                  value={newBranchName}
                  maxLength={200}
                  placeholder="例如 feature/cherry-pick"
                  onChange={(event) => {
                    setNewBranchTouched(true);
                    setNewBranchName(event.target.value);
                  }}
                />
              </label>
            )}
          </section>

        </>
      ) : null}
    </Modal>
    {pickerOpen && (
      <Modal
        nested
        title="搜索并添加提交"
        eyebrow="SELECT COMMITS"
        size="wide"
        onClose={() => {
          setPickerOpen(false);
          setPickerChosen([]);
        }}
        footer={
          <>
            <button
              className="gt-btn gt-btn-ghost"
              type="button"
              onClick={() => {
                setPickerOpen(false);
                setPickerChosen([]);
              }}
            >
              取消
            </button>
            <span className="gt-flex-grow" />
            <span className="gt-muted-note">已选择 {pickerChosen.length} 个提交</span>
            <button
              className="gt-btn gt-btn-primary"
              type="button"
              disabled={pickerChosen.length === 0}
              onClick={confirmPickerAdd}
            >
              <Plus size={14} />添加所选{pickerChosen.length > 0 ? ` (${pickerChosen.length})` : ''}
            </button>
          </>
        }
      >
        {pickerError && <div className="gt-alert error" role="alert">{pickerError}</div>}
        <div className="gt-picker-toolbar">
          <label className="gt-field gt-flex-grow">
            <span>搜索分支或提交</span>
            <span className="gt-search-input">
              <Search size={14} />
              <input
                className="gt-input"
                value={pickerSearch}
                maxLength={200}
                placeholder="输入分支名、提交信息、作者或哈希"
                aria-label="搜索分支或提交"
                onChange={(event) => setPickerSearch(event.target.value)}
              />
            </span>
          </label>
        </div>
        <div className="gt-picker-columns">
          <section className="gt-picker-section">
            <h4>分支 ({pickerFilteredBranches.length})</h4>
            <div className="gt-picker-list">
              {pickerLoading ? (
                <Spinner label="正在加载分支…" />
              ) : pickerFilteredBranches.length === 0 ? (
                <div className="gt-picker-empty">没有匹配的分支</div>
              ) : (
                pickerFilteredBranches.map((branch) => {
                  const commits = pickerBranchCommits[branch.fullRef] || [];
                  const matchedCount = normalizedPickerSearch
                    ? commits.filter((commit) => commitMatches(commit, normalizedPickerSearch)).length
                    : 0;
                  const active = pickerBranchRef === branch.fullRef;
                  return (
                    <button
                      type="button"
                      key={branch.fullRef}
                      className={`gt-picker-row-button${active ? ' is-active' : ''}`}
                      onClick={() => setPickerBranchRef(branch.fullRef)}
                    >
                      <span className="gt-picker-row-icon">
                        {branch.remote ? <CloudDownload size={14} /> : <GitBranch size={14} />}
                      </span>
                      <span className="gt-picker-option-body">
                        <span className="gt-picker-row-title">
                          <strong title={branch.name}>{branch.name}</strong>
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
                })
              )}
            </div>
          </section>

          <section className="gt-picker-section">
            <h4>提交 ({pickerVisibleCommits.length})</h4>
            <div className="gt-picker-list">
              {pickerLoading ? (
                <Spinner label="正在加载分支提交…" />
              ) : !pickerSelectedBranch ? (
                <div className="gt-picker-empty">请先在左侧选择一个分支</div>
              ) : pickerVisibleCommits.length === 0 ? (
                <div className="gt-picker-empty">该分支没有匹配的提交</div>
              ) : (
                pickerVisibleCommits.map((commit) => {
                  const alreadyAdded = selectedShas.has(commit.sha);
                  const blockedAncestor = pickerAncestorShas.has(commit.sha);
                  const disabled = alreadyAdded || blockedAncestor;
                  const chosen = !disabled && pickerChosen.some((item) => item.sha === commit.sha);
                  return (
                    <button
                      type="button"
                      key={commit.sha}
                      className={`gt-picker-row-button gt-picker-commit-row${chosen ? ' is-active' : ''}${disabled ? ' is-disabled' : ''}`}
                      disabled={disabled}
                      onClick={() => togglePickerCommit(commit)}
                    >
                      <span className="gt-picker-row-icon">
                        {chosen ? <Check size={13} /> : <GitCommitHorizontal size={13} />}
                      </span>
                      <span className="gt-picker-option-body">
                        <span className="gt-picker-row-title">
                          <strong title={commit.subject}>{commit.subject}</strong>
                          {alreadyAdded && <span className="gt-badge gt-badge-neutral">已添加</span>}
                          {!alreadyAdded && blockedAncestor && <span className="gt-badge gt-badge-neutral">当前提交之前</span>}
                          {chosen && <span className="gt-badge gt-badge-success">已选择</span>}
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
                })
              )}
            </div>
          </section>
        </div>
      </Modal>
    )}
    {forceConfirmOpen && targetBranch?.upstream && (
      <ConfirmModal
        nested
        title="强制推送覆盖后的分支"
        description="覆盖历史后普通推送会被拒绝，将使用 --force-with-lease 强制推送；请确认远端跟踪分支目标。"
        target={`${targetBranch.upstream} (--force-with-lease)`}
        confirmLabel="确认强制推送并提交"
        busy={busy}
        onClose={() => setForceConfirmOpen(false)}
        onConfirm={() => {
          setForceConfirmOpen(false);
          void submit(true);
        }}
      />
    )}
    </>
  );
}
