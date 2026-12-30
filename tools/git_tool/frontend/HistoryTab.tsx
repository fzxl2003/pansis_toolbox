import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Filter,
  GitBranch,
  GitCommitHorizontal,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Undo2,
} from 'lucide-react';

import { apiGet, apiPost } from '../../../frontend/src/api/client';
import type { Branch, CommitDetail, CommitItem, OperationResult, Remote, Tag as TagItem } from './types';
import { API, errorMessage, formatDate } from './utils';
import { ConfirmModal, DiffView, EmptyBlock, Modal, Spinner } from './ui';
import { ResetModal } from './modals';

const LANE_COLORS = ['#4f46e5', '#0ea5e9', '#f59e0b', '#10b981', '#ec4899', '#8b5cf6', '#ef4444', '#14b8a6'];
const LANE_WIDTH = 14;
const ROW_HEIGHT = 56;
const CURRENT_REF_TOKEN = '__current_branch__';
const UPSTREAM_REF_TOKEN = '__upstream_branch__';

type GraphRow = {
  lane: number;
  parentLanes: number[];
  before: Array<string | null>;
  after: Array<string | null>;
  width: number;
};

function computeGraph(commits: CommitItem[]): GraphRow[] {
  const active: Array<string | null> = [];
  return commits.map((commit) => {
    const before = [...active];
    let lane = active.findIndex((sha) => sha === commit.sha);
    if (lane === -1) {
      lane = active.findIndex((sha) => sha === null);
      if (lane === -1) {
        lane = active.length;
        active.push(commit.sha);
      } else {
        active[lane] = commit.sha;
      }
    }
    const parentLanes: number[] = [];
    const parents = commit.parents;
    if (parents.length === 0) {
      active[lane] = null;
    } else {
      const first = parents[0];
      const existing = active.findIndex((sha, index) => index !== lane && sha === first);
      if (existing !== -1) {
        active[lane] = null;
        parentLanes.push(existing);
      } else {
        active[lane] = first;
        parentLanes.push(lane);
      }
      for (const parent of parents.slice(1)) {
        let target = active.findIndex((sha) => sha === parent);
        if (target === -1) {
          target = active.findIndex((sha, index) => sha === null && index !== lane);
          if (target === -1) {
            target = active.length;
            active.push(parent);
          } else {
            active[target] = parent;
          }
        }
        if (!parentLanes.includes(target)) parentLanes.push(target);
      }
    }
    const after = [...active];
    while (after.length && after[after.length - 1] === null) after.pop();
    while (active.length && active[active.length - 1] === null) active.pop();
    const width = Math.max(
      lane + 1,
      before.length,
      after.length,
      ...parentLanes.map((item) => item + 1),
    );
    return { lane, parentLanes, before, after, width };
  });
}

function CommitGraph({ row }: { row: GraphRow }) {
  const width = row.width * LANE_WIDTH + 8;
  const height = ROW_HEIGHT;
  const cx = (index: number) => 8 + index * LANE_WIDTH;
  const cy = height / 2;
  const lines: ReactNode[] = [];
  const laneCount = Math.max(row.before.length, row.after.length);
  for (let index = 0; index < laneCount; index += 1) {
    if (index === row.lane) continue;
    const before = row.before[index];
    const after = row.after[index];
    const color = LANE_COLORS[index % LANE_COLORS.length];
    if (before && after && before === after) {
      lines.push(
        <line key={`through-${index}`} x1={cx(index)} y1={0} x2={cx(index)} y2={height} stroke={color} strokeWidth={2} strokeOpacity={0.5} />,
      );
    } else if (before) {
      lines.push(
        <line key={`end-${index}`} x1={cx(index)} y1={0} x2={cx(index)} y2={cy} stroke={color} strokeWidth={2} strokeOpacity={0.5} />,
      );
    }
  }
  if (row.before[row.lane]) {
    lines.push(
      <line
        key="incoming"
        x1={cx(row.lane)}
        y1={0}
        x2={cx(row.lane)}
        y2={cy}
        stroke={LANE_COLORS[row.lane % LANE_COLORS.length]}
        strokeWidth={2}
        strokeOpacity={0.75}
      />,
    );
  }
  row.parentLanes.forEach((parentLane, index) => {
    lines.push(
      <line
        key={`parent-${parentLane}-${index}`}
        x1={cx(row.lane)}
        y1={cy}
        x2={cx(parentLane)}
        y2={height}
        stroke={LANE_COLORS[parentLane % LANE_COLORS.length]}
        strokeWidth={2}
        strokeOpacity={0.8}
      />,
    );
  });
  return (
    <svg className="gt-graph-svg" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      {lines}
      <circle
        cx={cx(row.lane)}
        cy={cy}
        r={row.parentLanes.length > 1 ? 5.5 : 4.5}
        fill={LANE_COLORS[row.lane % LANE_COLORS.length]}
        stroke="#fff"
        strokeWidth={1.5}
      />
    </svg>
  );
}

type BranchGroup = {
  name: string;
  local: Branch | null;
  remotes: Branch[];
  refs: string[];
  current: boolean;
};

function remoteShortName(branch: Branch, remotes: Remote[]): string {
  if (!branch.remote) return branch.name;
  for (const remote of remotes) {
    const prefix = `${remote.name}/`;
    if (branch.name.startsWith(prefix)) return branch.name.slice(prefix.length);
  }
  const slash = branch.name.indexOf('/');
  return slash >= 0 ? branch.name.slice(slash + 1) : branch.name;
}

function buildBranchGroups(branches: Branch[], remotes: Remote[]): BranchGroup[] {
  const groups = new Map<string, BranchGroup>();
  for (const branch of branches) {
    const name = remoteShortName(branch, remotes);
    let group = groups.get(name);
    if (!group) {
      group = { name, local: null, remotes: [], refs: [], current: false };
      groups.set(name, group);
    }
    if (branch.remote) {
      group.remotes.push(branch);
    } else {
      group.local = branch;
      group.current = branch.current;
    }
  }
  const result = Array.from(groups.values());
  for (const group of result) {
    group.refs = [
      ...(group.local ? [group.local.fullRef] : []),
      ...group.remotes.map((item) => item.fullRef),
    ];
  }
  result.sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    if (Boolean(a.local) !== Boolean(b.local)) return a.local ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return result;
}

function defaultRefsFor(branches: Branch[]): string[] {
  const current = branches.find((item) => item.current && !item.remote);
  return current?.upstream ? [CURRENT_REF_TOKEN, UPSTREAM_REF_TOKEN] : [CURRENT_REF_TOKEN];
}

export function HistoryTab({
  repoId,
  branches,
  tags,
  remotes,
  onRefresh,
  onOpenConflicts,
  notify,
}: {
  repoId: string;
  branches: Branch[];
  tags: TagItem[];
  remotes: Remote[];
  onRefresh: () => Promise<void>;
  onOpenConflicts: () => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [filters, setFilters] = useState({ query: '', author: '' });
  const [applied, setApplied] = useState({ query: '', author: '' });
  const [filterOpen, setFilterOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [draftRefs, setDraftRefs] = useState<string[]>([]);
  const [selectedRefs, setSelectedRefs] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [commits, setCommits] = useState<CommitItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedSha, setSelectedSha] = useState('');
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [confirmPick, setConfirmPick] = useState<string[] | null>(null);
  const [confirmRevert, setConfirmRevert] = useState<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const listRequest = useRef(0);
  const detailRequest = useRef(0);
  const initializedRepo = useRef('');

  const currentBranch = branches.find((item) => item.current && !item.remote);
  const upstreamName = currentBranch?.upstream || '';
  const upstreamBranch = upstreamName
    ? branches.find((item) => item.remote && (item.name === upstreamName || item.fullRef === upstreamName))
    : undefined;
  const upstreamRef = upstreamBranch?.fullRef || upstreamName;

  const resolvedRefs = useMemo(() => {
    const tokens = selectedRefs.length ? selectedRefs : [CURRENT_REF_TOKEN];
    const result: string[] = [];
    for (const token of tokens) {
      let ref = token;
      if (token === CURRENT_REF_TOKEN) {
        ref = currentBranch?.fullRef || 'HEAD';
      } else if (token === UPSTREAM_REF_TOKEN) {
        if (!upstreamRef) continue;
        ref = upstreamRef;
      }
      if (ref && !result.includes(ref)) result.push(ref);
    }
    return result.length ? result : ['HEAD'];
  }, [selectedRefs, currentBranch?.fullRef, upstreamRef]);

  useEffect(() => {
    if (!branches.length) return;
    if (initializedRepo.current === repoId) return;
    initializedRepo.current = repoId;
    setSelectedRefs(defaultRefsFor(branches));
    setPage(1);
  }, [repoId, branches]);

  useEffect(() => {
    if (!branches.length && !tags.length) return;
    const special = new Set([CURRENT_REF_TOKEN, UPSTREAM_REF_TOKEN, 'HEAD']);
    const available = new Set<string>([
      ...branches.map((item) => item.fullRef),
      ...tags.map((item) => `refs/tags/${item.name}`),
    ]);
    setSelectedRefs((current) => {
      if (!current.length) return current;
      const filtered = current.filter(
        (item) =>
          special.has(item) ||
          available.has(item) ||
          branches.some((branch) => branch.name === item || branch.upstream === item),
      );
      if (!filtered.length) return defaultRefsFor(branches);
      if (filtered.length === current.length && filtered.every((value, index) => value === current[index])) {
        return current;
      }
      return filtered;
    });
  }, [branches, tags]);

  useEffect(() => {
    const current = ++listRequest.current;
    setLoading(true);
    setError('');
    const params = new URLSearchParams({ page: String(page), pageSize: '30' });
    resolvedRefs.forEach((item) => params.append('refs', item));
    if (applied.query) params.set('query', applied.query);
    if (applied.author) params.set('author', applied.author);
    apiGet<{ items: CommitItem[]; hasMore: boolean }>(`${API}/repositories/${repoId}/commits?${params.toString()}`)
      .then((result) => {
        if (listRequest.current !== current) return;
        setCommits(result.items);
        setHasMore(result.hasMore);
        setSelectedSha((currentSha) => {
          if (result.items.some((item) => item.sha === currentSha)) return currentSha;
          return result.items[0]?.sha || '';
        });
      })
      .catch((exc) => {
        if (listRequest.current === current) setError(errorMessage(exc));
      })
      .finally(() => {
        if (listRequest.current === current) setLoading(false);
      });
  }, [repoId, page, applied, resolvedRefs, reloadTick]);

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

  const graphRows = useMemo(() => computeGraph(commits), [commits]);

  function applyFilters(event: React.FormEvent) {
    event.preventDefault();
    setPage(1);
    setApplied({ query: filters.query.trim(), author: filters.author.trim() });
    setFilterOpen(false);
  }

  function clearFilters() {
    const empty = { query: '', author: '' };
    setFilters(empty);
    setApplied(empty);
    setPage(1);
  }

  const activeFilterCount = [applied.query, applied.author].filter(Boolean).length;

  function openPicker() {
    setDraftRefs(selectedRefs.length ? selectedRefs : defaultRefsFor(branches));
    setPickerOpen(true);
  }

  function toggleDraftGroup(refs: string[]) {
    if (!refs.length) return;
    setDraftRefs((current) => {
      const anySelected = refs.some((ref) => current.includes(ref));
      if (anySelected) {
        return current.filter((item) => !refs.includes(item));
      }
      return [...current, ...refs.filter((ref) => !current.includes(ref))];
    });
  }

  function applyPicker() {
    if (!draftRefs.length) return;
    setSelectedRefs(draftRefs);
    setPage(1);
    setPickerOpen(false);
  }

  function refName(ref: string): { label: string; isCurrent: boolean; isUpstream: boolean; autoFollow?: boolean } {
    if (ref === CURRENT_REF_TOKEN) {
      return {
        label: `当前分支${currentBranch ? ` · ${currentBranch.name}` : ''}`,
        isCurrent: true,
        isUpstream: false,
        autoFollow: true,
      };
    }
    if (ref === UPSTREAM_REF_TOKEN) {
      return {
        label: upstreamRef ? `跟踪分支 · ${upstreamBranch?.name || upstreamName}` : '跟踪分支（未设置）',
        isCurrent: false,
        isUpstream: Boolean(upstreamRef),
        autoFollow: true,
      };
    }
    if (ref === 'HEAD') return { label: 'HEAD', isCurrent: false, isUpstream: false };
    const branch = branches.find((item) => item.fullRef === ref || item.name === ref);
    if (branch) {
      return {
        label: branch.name,
        isCurrent: !branch.remote && branch.current,
        isUpstream: Boolean(upstreamRef && (branch.fullRef === upstreamRef || branch.name === upstreamRef)),
      };
    }
    const tag = tags.find((item) => `refs/tags/${item.name}` === ref || item.name === ref);
    if (tag) return { label: `tag: ${tag.name}`, isCurrent: false, isUpstream: false };
    return { label: ref, isCurrent: false, isUpstream: false };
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

  const branchGroups = useMemo(() => buildBranchGroups(branches, remotes), [branches, remotes]);

  return (
    <div className="gt-history">
      <section className="gt-panel">
        <header className="gt-panel-head">
          <div>
            <h2>提交时间线</h2>
            <p>可同时查看多条分支的时间线，支持合并提交的多泳道图。</p>
          </div>
          <div className="gt-row-actions">
            <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={openPicker}>
              <GitBranch size={13} />选择分支 ({resolvedRefs.length})
            </button>
            <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setFilterOpen(true)}>
              <Filter size={13} />筛选{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
            </button>
            <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setReloadTick((value) => value + 1)}>
              <RefreshCw size={13} />刷新
            </button>
          </div>
        </header>
        <div className="gt-selected-refs">
          <span className="gt-muted-note">当前时间线：</span>
          {(selectedRefs.length ? selectedRefs : [CURRENT_REF_TOKEN]).map((ref) => {
            const info = refName(ref);
            return (
              <span
                key={ref}
                className={`gt-ref-chip${info.isCurrent ? ' is-current' : ''}${info.isUpstream ? ' is-upstream' : ''}`}
                title={ref}
              >
                <span className="gt-ref-chip-name">{info.label}</span>
                {info.autoFollow && <em>自动跟随</em>}
              </span>
            );
          })}
          <button className="gt-link-btn" type="button" onClick={openPicker}>修改</button>
        </div>
        {activeFilterCount > 0 && (
          <div className="gt-active-filters">
            {applied.query && <span className="gt-badge gt-badge-neutral">消息: {applied.query}</span>}
            {applied.author && <span className="gt-badge gt-badge-neutral">作者: {applied.author}</span>}
            <button className="gt-link-btn" type="button" onClick={clearFilters}>清除筛选</button>
          </div>
        )}
        <div className="gt-timeline-meta">
          <span>第 {page} 页 · 每页 30 条 · 同时展示 {resolvedRefs.length} 条分支时间线</span>
          <div className="gt-row-actions">
            <button className="gt-icon-btn" type="button" aria-label="上一页" disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>
              <ChevronLeft size={16} />
            </button>
            <button className="gt-icon-btn" type="button" aria-label="下一页" disabled={!hasMore} onClick={() => setPage((value) => value + 1)}>
              <ChevronRight size={16} />
            </button>
          </div>
        </div>
      </section>

      <div className="gt-history-layout">
        <section className="gt-panel gt-timeline-panel">
          <div className="gt-timeline-body">
            {loading ? (
              <Spinner label="正在加载提交…" />
            ) : error ? (
              <div className="gt-alert error" role="alert">
                {error}
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setReloadTick((value) => value + 1)}>重试</button>
              </div>
            ) : commits.length === 0 ? (
              <EmptyBlock icon={<GitCommitHorizontal size={26} />} title="没有提交" description="当前分支或筛选条件下没有提交记录。" />
            ) : (
              <ol className="gt-timeline" aria-label="提交时间线">
                {commits.map((commit, index) => (
                  <li key={commit.sha}>
                    <button
                      type="button"
                      className={`gt-timeline-item${selectedSha === commit.sha ? ' is-active' : ''}`}
                      onClick={() => setSelectedSha(commit.sha)}
                    >
                      <span className="gt-timeline-graph">
                        <CommitGraph row={graphRows[index] || { lane: 0, parentLanes: [], before: [], after: [], width: 1 }} />
                      </span>
                      <span className="gt-timeline-card">
                        <span className="gt-timeline-title">
                          <strong title={commit.subject}>{commit.subject}</strong>
                          {commit.refs.length > 0 && (
                            <span className="gt-ref-list">
                              {commit.refs.map((ref) => <span className="gt-badge gt-badge-working" key={ref}>{ref}</span>)}
                            </span>
                          )}
                        </span>
                        <small>
                          <code>{commit.shortSha}</code> · {commit.author} · {formatDate(commit.date)}
                        </small>
                      </span>
                    </button>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </section>

        <section className="gt-panel gt-commit-detail-panel">
          <header className="gt-panel-head">
            <div>
              <h2>{detail ? detail.shortSha : '提交详情'}</h2>
              <p>{detail ? detail.message.split('\n')[0] : '点击左侧时间线节点查看详情'}</p>
            </div>
            {detail && (
              <div className="gt-row-actions">
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setActionsOpen(true)}>
                  <MoreHorizontal size={14} />提交操作
                </button>
              </div>
            )}
          </header>
          <div className="gt-detail-body">
            {!selectedSha ? (
              <div className="gt-empty gt-empty-sm"><strong>尚未选择提交</strong><p>从左侧时间线选择一个提交。</p></div>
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

      {pickerOpen && (
        <Modal
          title="选择时间线分支"
          eyebrow="BRANCHES & TRACKING"
          size="normal"
          onClose={() => setPickerOpen(false)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" onClick={() => setDraftRefs(defaultRefsFor(branches))}>重置默认</button>
              <span className="gt-flex-grow" />
              <button className="gt-btn gt-btn-secondary" type="button" onClick={() => setPickerOpen(false)}>取消</button>
              <button className="gt-btn gt-btn-primary" type="button" disabled={draftRefs.length === 0} onClick={applyPicker}>
                应用选择 ({draftRefs.length})
              </button>
            </>
          }
        >
          <section className="gt-picker-section">
            <h4>选择分支（可多选）</h4>
            <div className="gt-picker-list">
              <label className="gt-picker-option is-dynamic">
                <input
                  type="checkbox"
                  checked={draftRefs.includes(CURRENT_REF_TOKEN)}
                  onChange={() => toggleDraftGroup([CURRENT_REF_TOKEN])}
                />
                <span className="gt-picker-option-body">
                  <strong>当前分支</strong>
                  <span className="gt-badge gt-badge-success">自动跟随</span>
                  <small>
                    当前：{currentBranch ? currentBranch.name : 'detached HEAD'}；切换当前分支后时间线会自动切换到新分支
                  </small>
                </span>
              </label>
              <label className="gt-picker-option is-dynamic">
                <input
                  type="checkbox"
                  checked={draftRefs.includes(UPSTREAM_REF_TOKEN)}
                  onChange={() => toggleDraftGroup([UPSTREAM_REF_TOKEN])}
                />
                <span className="gt-picker-option-body">
                  <strong>当前分支的跟踪分支</strong>
                  <span className="gt-badge gt-badge-working">自动跟随</span>
                  <small>
                    {upstreamRef ? `当前跟踪：${upstreamBranch?.name || upstreamName}` : '当前分支未设置跟踪分支'}
                  </small>
                </span>
              </label>
              <div className="gt-picker-divider" />
              {branchGroups.map((group) => {
                const displayBranch = group.local || group.remotes[0];
                if (!displayBranch) return null;
                const checked = group.refs.some((ref) => draftRefs.includes(ref));
                return (
                  <label className="gt-picker-option" key={group.name}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleDraftGroup(group.refs)}
                    />
                    <span className="gt-picker-option-body">
                      <strong>{group.name}</strong>
                      {group.local && <span className="gt-badge gt-badge-neutral">本地</span>}
                      {group.remotes.map((remote) => (
                        <span className="gt-badge gt-badge-pending" key={remote.fullRef}>远端 {remote.name}</span>
                      ))}
                      <small>
                        <code>{displayBranch.sha}</code> · {displayBranch.subject}
                        {(group.local && group.remotes.length > 0) ? ' · 勾选会同时选择本地与远端时间线' : ''}
                      </small>
                    </span>
                  </label>
                );
              })}
            </div>
          </section>
        </Modal>
      )}

      {filterOpen && (
        <Modal
          title="筛选提交"
          eyebrow="FILTER COMMITS"
          size="compact"
          onClose={() => setFilterOpen(false)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" onClick={clearFilters}>清空</button>
              <span className="gt-flex-grow" />
              <button className="gt-btn gt-btn-secondary" type="button" onClick={() => setFilterOpen(false)}>取消</button>
              <button className="gt-btn gt-btn-primary" type="submit" form="gt-filter-form">应用筛选</button>
            </>
          }
        >
          <form id="gt-filter-form" className="gt-form-grid" onSubmit={applyFilters}>
            <label className="gt-field gt-full-col">
              <span>提交信息搜索</span>
              <input
                className="gt-input"
                value={filters.query}
                placeholder="按提交信息 grep"
                onChange={(event) => setFilters({ ...filters, query: event.target.value })}
              />
            </label>
            <label className="gt-field gt-full-col">
              <span>作者</span>
              <input
                className="gt-input"
                value={filters.author}
                placeholder="作者名称或邮箱"
                onChange={(event) => setFilters({ ...filters, author: event.target.value })}
              />
            </label>
          </form>
        </Modal>
      )}

      {actionsOpen && detail && (
        <Modal
          title="提交操作"
          eyebrow={`COMMIT ${detail.shortSha}`}
          size="compact"
          onClose={() => setActionsOpen(false)}
        >
          <div className="gt-action-list">
            <button
              type="button"
              className="gt-action-item"
              onClick={() => {
                setActionsOpen(false);
                setConfirmPick([detail.sha]);
              }}
            >
              <GitBranch size={16} />
              <span><strong>Cherry-pick 此提交</strong><small>将当前提交应用到当前分支</small></span>
            </button>
            <button
              type="button"
              className="gt-action-item"
              onClick={() => {
                setActionsOpen(false);
                setConfirmRevert(detail.sha);
              }}
            >
              <Undo2 size={16} />
              <span><strong>Revert 此提交</strong><small>创建一个反向提交撤销此提交的改动</small></span>
            </button>
            <button
              type="button"
              className="gt-action-item"
              onClick={() => {
                setActionsOpen(false);
                setResetOpen(true);
              }}
            >
              <RotateCcw size={16} />
              <span><strong>Reset 到此提交…</strong><small>选择 soft / mixed / hard 重置当前分支</small></span>
            </button>
          </div>
        </Modal>
      )}

      {confirmPick && (
        <ConfirmModal
          title="Cherry-pick 提交"
          description="将在当前分支应用所选提交；若遇到冲突会暂停并进入冲突解决流程。"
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
    </div>
  );
}
