import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, GitCommitHorizontal, Loader2, RefreshCw, RotateCcw, Search, Undo2 } from 'lucide-react';

import { apiGet, apiPost } from '../../../frontend/src/api/client';
import type { CommitDetail, CommitItem, OperationResult } from './types';
import { API, errorMessage, formatDate } from './utils';
import { ConfirmModal, DiffView, EmptyBlock, Spinner } from './ui';
import { RebasePlanModal, ResetModal } from './modals';

export function HistoryTab({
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
  const [refInput, setRefInput] = useState('');
  const [queryInput, setQueryInput] = useState('');
  const [authorInput, setAuthorInput] = useState('');
  const [applied, setApplied] = useState({ ref: '', query: '', author: '' });
  const [page, setPage] = useState(1);
  const [commits, setCommits] = useState<CommitItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedSha, setSelectedSha] = useState('');
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [reloadTick, setReloadTick] = useState(0);
  const [confirmPick, setConfirmPick] = useState<string[] | null>(null);
  const [confirmRevert, setConfirmRevert] = useState<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [rebaseOpen, setRebaseOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const listRequest = useRef(0);
  const detailRequest = useRef(0);

  useEffect(() => {
    const current = ++listRequest.current;
    setLoading(true);
    setError('');
    const params = new URLSearchParams({
      page: String(page),
      pageSize: '30',
    });
    if (applied.ref) params.set('ref', applied.ref);
    if (applied.query) params.set('query', applied.query);
    if (applied.author) params.set('author', applied.author);
    apiGet<{ items: CommitItem[]; hasMore: boolean }>(`${API}/repositories/${repoId}/commits?${params.toString()}`)
      .then((result) => {
        if (listRequest.current !== current) return;
        setCommits(result.items);
        setHasMore(result.hasMore);
        if (result.items.length && !result.items.some((item) => item.sha === selectedSha)) {
          setSelectedSha(result.items[0].sha);
        }
      })
      .catch((exc) => {
        if (listRequest.current === current) setError(errorMessage(exc));
      })
      .finally(() => {
        if (listRequest.current === current) setLoading(false);
      });
  }, [repoId, page, applied, reloadTick]);

  useEffect(() => {
    if (!selectedSha) {
      setDetail(null);
      return;
    }
    const current = ++detailRequest.current;
    setDetailLoading(true);
    apiGet<{ commit: CommitDetail }>(`${API}/repositories/${repoId}/commits/${selectedSha}`)
      .then((result) => {
        if (detailRequest.current === current) setDetail(result.commit);
      })
      .catch((exc) => {
        if (detailRequest.current === current) notify(errorMessage(exc), true);
      })
      .finally(() => {
        if (detailRequest.current === current) setDetailLoading(false);
      });
  }, [repoId, selectedSha, reloadTick]);

  function applyFilters(event: React.FormEvent) {
    event.preventDefault();
    setPage(1);
    setApplied({ ref: refInput.trim(), query: queryInput.trim(), author: authorInput.trim() });
  }

  function togglePicked(sha: string) {
    setPicked((current) => (current.includes(sha) ? current.filter((item) => item !== sha) : [...current, sha]));
  }

  async function afterMutation(message: string, operation?: OperationResult) {
    notify(message);
    await onRefresh();
    setReloadTick((value) => value + 1);
    if (operation?.operation?.inProgress) {
      onOpenConflicts();
    }
  }

  async function doCherryPick(shas: string[]) {
    setBusy(true);
    try {
      const result = await apiPost<OperationResult>(`${API}/repositories/${repoId}/cherry-pick`, { commits: shas });
      setPicked([]);
      setConfirmPick(null);
      await afterMutation(result.status === 'conflict' ? 'Cherry-pick 遇到冲突，请解决冲突。' : 'Cherry-pick 已完成。', result);
    } catch (exc) {
      notify(errorMessage(exc), true);
      setConfirmPick(null);
    } finally {
      setBusy(false);
    }
  }

  async function doRevert(sha: string) {
    setBusy(true);
    try {
      const result = await apiPost<OperationResult>(`${API}/repositories/${repoId}/commits/${sha}/revert`, {});
      setConfirmRevert(null);
      await afterMutation(result.status === 'conflict' ? 'Revert 遇到冲突，请解决冲突。' : '已创建 revert 提交。', result);
    } catch (exc) {
      notify(errorMessage(exc), true);
      setConfirmRevert(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="gt-history">
      <section className="gt-panel">
        <header className="gt-panel-head">
          <div>
            <h2>提交历史</h2>
            <p>浏览提交、查看差异，或执行 revert / cherry-pick / reset / 交互式 rebase。</p>
          </div>
          <div className="gt-row-actions">
            <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setReloadTick((value) => value + 1)}>
              <RefreshCw size={13} />刷新
            </button>
            <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setRebaseOpen(true)}>
              交互式 Rebase
            </button>
            <button
              className="gt-btn gt-btn-primary gt-btn-sm"
              type="button"
              disabled={picked.length === 0}
              onClick={() => setConfirmPick(picked)}
            >
              Cherry-pick 所选 ({picked.length})
            </button>
          </div>
        </header>
        <form className="gt-filter-bar" onSubmit={applyFilters}>
          <label className="gt-field">
            <span>引用</span>
            <input className="gt-input" value={refInput} placeholder="留空为 HEAD，可填分支/标签/提交" onChange={(event) => setRefInput(event.target.value)} />
          </label>
          <label className="gt-field">
            <span>提交信息搜索</span>
            <input className="gt-input" value={queryInput} placeholder="grep 提交信息" onChange={(event) => setQueryInput(event.target.value)} />
          </label>
          <label className="gt-field">
            <span>作者</span>
            <input className="gt-input" value={authorInput} placeholder="作者名称或邮箱" onChange={(event) => setAuthorInput(event.target.value)} />
          </label>
          <button className="gt-btn gt-btn-secondary" type="submit">
            <Search size={14} />查询
          </button>
        </form>
      </section>

      <div className="gt-history-layout">
        <section className="gt-panel gt-commit-list-panel">
          <header className="gt-panel-head">
            <div><h2>提交列表</h2><p>第 {page} 页 · 每页 30 条</p></div>
            <div className="gt-row-actions">
              <button className="gt-icon-btn" type="button" aria-label="上一页" disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>
                <ChevronLeft size={16} />
              </button>
              <button className="gt-icon-btn" type="button" aria-label="下一页" disabled={!hasMore} onClick={() => setPage((value) => value + 1)}>
                <ChevronRight size={16} />
              </button>
            </div>
          </header>
          <div className="gt-commit-list">
            {loading ? (
              <Spinner label="正在加载提交…" />
            ) : error ? (
              <div className="gt-alert error" role="alert">
                {error}
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setReloadTick((value) => value + 1)}>重试</button>
              </div>
            ) : commits.length === 0 ? (
              <EmptyBlock icon={<GitCommitHorizontal size={26} />} title="没有提交" description="当前引用或筛选条件下没有提交记录。" />
            ) : (
              commits.map((commit) => (
                <div
                  key={commit.sha}
                  className={`gt-commit-row${selectedSha === commit.sha ? ' is-active' : ''}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedSha(commit.sha)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') setSelectedSha(commit.sha);
                  }}
                >
                  <input
                    type="checkbox"
                    aria-label={`选择提交 ${commit.shortSha} 用于 cherry-pick`}
                    checked={picked.includes(commit.sha)}
                    onClick={(event) => event.stopPropagation()}
                    onChange={() => togglePicked(commit.sha)}
                  />
                  <div className="gt-commit-main">
                    <strong>{commit.subject}</strong>
                    <small>
                      <code>{commit.shortSha}</code> · {commit.author} · {formatDate(commit.date)}
                    </small>
                    {commit.refs.length > 0 && (
                      <div className="gt-ref-list">
                        {commit.refs.map((ref) => <span className="gt-badge gt-badge-working" key={ref}>{ref}</span>)}
                      </div>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        <section className="gt-panel gt-commit-detail-panel">
          <header className="gt-panel-head">
            <div>
              <h2>{detail ? detail.shortSha : '提交详情'}</h2>
              <p>{detail ? detail.message.split('\n')[0] : '选择左侧提交查看详情'}</p>
            </div>
            {detail && (
              <div className="gt-row-actions">
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setConfirmPick([detail.sha])}>
                  Cherry-pick
                </button>
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setConfirmRevert(detail.sha)}>
                  <Undo2 size={13} />Revert
                </button>
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setResetOpen(true)}>
                  <RotateCcw size={13} />Reset
                </button>
              </div>
            )}
          </header>
          <div className="gt-detail-body">
            {!selectedSha ? (
              <div className="gt-empty gt-empty-sm"><strong>尚未选择提交</strong></div>
            ) : detailLoading ? (
              <Spinner label="正在读取提交详情…" />
            ) : detail ? (
              <>
                <div className="gt-detail-meta">
                  <div><span>作者</span><strong>{detail.author} &lt;{detail.authorEmail}&gt;</strong></div>
                  <div><span>时间</span><strong>{formatDate(detail.date)}</strong></div>
                  <div><span>提交</span><strong><code>{detail.sha}</code></strong></div>
                  {detail.parents.length > 0 && (
                    <div><span>父提交</span><strong><code>{detail.parents.map((item) => item.slice(0, 8)).join(', ')}</code></strong></div>
                  )}
                  {detail.refs.length > 0 && (
                    <div><span>引用</span><strong>{detail.refs.join(', ')}</strong></div>
                  )}
                </div>
                <pre className="gt-commit-message">{detail.message}</pre>
                <h4>变更文件 ({detail.files.length})</h4>
                <div className="gt-changed-files">
                  {detail.files.map((file) => (
                    <div key={`${file.status}-${file.path}`}>
                      <span className="gt-file-state">{file.status}</span>
                      <code title={file.path}>{file.path}</code>
                    </div>
                  ))}
                </div>
                <h4>差异</h4>
                {detail.diffTruncated && <div className="gt-muted-note">差异内容较长，已截断显示。</div>}
                <DiffView diff={detail.diff} />
              </>
            ) : null}
          </div>
        </section>
      </div>

      {confirmPick && (
        <ConfirmModal
          title="Cherry-pick 提交"
          description="将在当前分支依次应用所选提交；若遇到冲突会暂停并进入冲突解决流程。"
          target={confirmPick.map((sha) => sha.slice(0, 10)).join(', ')}
          confirmLabel="执行 Cherry-pick"
          busy={busy}
          danger={false}
          onClose={() => setConfirmPick(null)}
          onConfirm={() => void doCherryPick(confirmPick)}
        />
      )}
      {confirmRevert && (
        <ConfirmModal
          title="Revert 提交"
          description="将创建一个反向提交来撤销所选提交的改动；若遇到冲突会暂停并进入冲突解决流程。"
          target={confirmRevert.slice(0, 12)}
          confirmLabel="执行 Revert"
          busy={busy}
          danger={false}
          onClose={() => setConfirmRevert(null)}
          onConfirm={() => void doRevert(confirmRevert)}
        />
      )}
      {resetOpen && (
        <ResetModal
          repoId={repoId}
          initialRef={detail?.sha || 'HEAD~1'}
          onClose={() => setResetOpen(false)}
          onDone={async () => {
            await onRefresh();
            setReloadTick((value) => value + 1);
          }}
          notify={notify}
        />
      )}
      {rebaseOpen && (
        <RebasePlanModal
          repoId={repoId}
          initialBaseRef={detail?.parents?.[0] || ''}
          onClose={() => setRebaseOpen(false)}
          notify={notify}
          onDone={async (paused) => {
            await onRefresh();
            setReloadTick((value) => value + 1);
            if (paused) onOpenConflicts();
          }}
        />
      )}
    </div>
  );
}
