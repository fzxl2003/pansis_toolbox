import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  GitBranch,
  GitCommitHorizontal,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Search,
  Undo2,
} from 'lucide-react';

import { apiGet, apiPost } from '../../../frontend/src/api/client';
import type { Branch, CommitDetail, CommitItem, OperationResult, Remote, Tag as TagItem } from './types';
import { API, errorMessage, formatDate } from './utils';
import { ConfirmModal, EmptyBlock, Modal, Spinner } from './ui';
import { ResetModal } from './modals';
import { CherryPickModal } from './CherryPickModal';
import { DiffViewer } from './diffViewer';

const LANE_COLORS = ['#4f46e5', '#0ea5e9', '#f59e0b', '#10b981', '#ec4899', '#8b5cf6', '#ef4444', '#14b8a6'];
const LANE_WIDTH = 14;
const ROW_HEIGHT = 56;
const CURRENT_REF_TOKEN = '__current_branch__';
const UPSTREAM_REF_TOKEN = '__upstream_branch__';
const TIMELINE_REFS_COOKIE_PREFIX = 'pansis_git_tool_timeline_refs_';

function timelineRefsCookieName(repoId: string): string {
  return `${TIMELINE_REFS_COOKIE_PREFIX}${repoId}`;
}

function readTimelineRefsCookie(repoId: string): string[] | null {
  try {
    const name = timelineRefsCookieName(repoId);
    const entry = document.cookie
      .split('; ')
      .find((row) => row.startsWith(`${name}=`));
    if (!entry) return null;
    const raw = decodeURIComponent(entry.slice(entry.indexOf('=') + 1));
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const refs = parsed.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
    return refs.length > 0 ? refs : null;
  } catch {
    return null;
  }
}

function writeTimelineRefsCookie(repoId: string, refs: string[]) {
  try {
    const name = timelineRefsCookieName(repoId);
    const value = encodeURIComponent(JSON.stringify(refs));
    document.cookie = `${name}=${value}; path=/; max-age=31536000; SameSite=Lax`;
  } catch {
    // Ignore cookie write failures (e.g. restricted browser contexts).
  }
}
type GraphRow = {
  lane: number;
  parentLanes: number[];
  before: Array<string | null>;
  after: Array<string | null>;
  width: number;
  isCurrent: boolean;
  beforeCurrent: boolean[];
  afterCurrent: boolean[];
};

function computeGraph(commits: CommitItem[], currentTipSha: string): GraphRow[] {
  const active: Array<string | null> = [];
  const currentFlags: boolean[] = [];
  return commits.map((commit) => {
    const before = [...active];
    const beforeCurrent = [...currentFlags];
    let lane = active.findIndex((sha) => sha === commit.sha);
    if (lane === -1) {
      lane = active.findIndex((sha) => sha === null);
      if (lane === -1) {
        lane = active.length;
        active.push(commit.sha);
        currentFlags.push(false);
      } else {
        active[lane] = commit.sha;
        currentFlags[lane] = false;
      }
    }
    const isTipCommit =
      (Boolean(currentTipSha) && commit.sha === currentTipSha) ||
      commit.refs.some((ref) => ref.startsWith('HEAD ->') || ref === 'HEAD');
    const isCurrent = Boolean(currentFlags[lane]) || isTipCommit;
    if (isCurrent) currentFlags[lane] = true;
    const parentLanes: number[] = [];
    const parents = commit.parents;
    if (parents.length === 0) {
      active[lane] = null;
      currentFlags[lane] = false;
    } else {
      const first = parents[0];
      const existing = active.findIndex((sha, index) => index !== lane && sha === first);
      if (existing !== -1) {
        active[lane] = null;
        currentFlags[lane] = false;
        if (isCurrent) currentFlags[existing] = true;
        parentLanes.push(existing);
      } else {
        active[lane] = first;
        currentFlags[lane] = isCurrent;
        parentLanes.push(lane);
      }
      for (const parent of parents.slice(1)) {
        let target = active.findIndex((sha) => sha === parent);
        if (target === -1) {
          target = active.findIndex((sha, index) => sha === null && index !== lane);
          if (target === -1) {
            target = active.length;
            active.push(parent);
            currentFlags.push(false);
          } else {
            active[target] = parent;
            currentFlags[target] = false;
          }
        }
        if (!parentLanes.includes(target)) parentLanes.push(target);
      }
    }
    const after = [...active];
    const afterCurrent = [...currentFlags];
    while (after.length && after[after.length - 1] === null) {
      after.pop();
      afterCurrent.pop();
    }
    while (active.length && active[active.length - 1] === null) {
      active.pop();
      currentFlags.pop();
    }
    const width = Math.max(
      lane + 1,
      before.length,
      after.length,
      ...parentLanes.map((item) => item + 1),
    );
    return { lane, parentLanes, before, after, width, isCurrent, beforeCurrent, afterCurrent };
  });
}

function CommitGraph({ row }: { row: GraphRow }) {
  const width = row.width * LANE_WIDTH + 8;
  const height = ROW_HEIGHT;
  const cx = (index: number) => 8 + index * LANE_WIDTH;
  const cy = height / 2;
  const lines: ReactNode[] = [];
  const laneCount = Math.max(row.before.length, row.after.length);
  const beforeIsCurrent = (index: number) => Boolean(row.beforeCurrent?.[index]);
  const afterIsCurrent = (index: number) => Boolean(row.afterCurrent?.[index]);
  for (let index = 0; index < laneCount; index += 1) {
    if (index === row.lane) continue;
    const before = row.before[index];
    const after = row.after[index];
    const color = LANE_COLORS[index % LANE_COLORS.length];
    const emphasized = beforeIsCurrent(index) || afterIsCurrent(index);
    if (before && after && before === after) {
      lines.push(
        <line
          key={`through-${index}`}
          x1={cx(index)}
          y1={0}
          x2={cx(index)}
          y2={height}
          stroke={color}
          strokeWidth={emphasized ? 4 : 2}
          strokeOpacity={emphasized ? 0.95 : 0.5}
          strokeLinecap="round"
        />,
      );
    } else if (before) {
      lines.push(
        <line
          key={`end-${index}`}
          x1={cx(index)}
          y1={0}
          x2={cx(index)}
          y2={cy}
          stroke={color}
          strokeWidth={emphasized ? 4 : 2}
          strokeOpacity={emphasized ? 0.95 : 0.5}
          strokeLinecap="round"
        />,
      );
    }
  }
  const incomingCurrent = row.isCurrent || beforeIsCurrent(row.lane);
  if (row.before[row.lane]) {
    lines.push(
      <line
        key="incoming"
        x1={cx(row.lane)}
        y1={0}
        x2={cx(row.lane)}
        y2={cy}
        stroke={LANE_COLORS[row.lane % LANE_COLORS.length]}
        strokeWidth={incomingCurrent ? 4 : 2}
        strokeOpacity={incomingCurrent ? 0.95 : 0.75}
        strokeLinecap="round"
      />,
    );
  }
  row.parentLanes.forEach((parentLane, index) => {
    const emphasized = row.isCurrent && index === 0;
    lines.push(
      <line
        key={`parent-${parentLane}-${index}`}
        x1={cx(row.lane)}
        y1={cy}
        x2={cx(parentLane)}
        y2={height}
        stroke={LANE_COLORS[parentLane % LANE_COLORS.length]}
        strokeWidth={emphasized ? 4 : 2}
        strokeOpacity={emphasized ? 0.95 : 0.8}
        strokeLinecap="round"
      />,
    );
  });
  return (
    <svg className={`gt-graph-svg${row.isCurrent ? ' is-current-branch' : ''}`} width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      {lines}
      <circle
        cx={cx(row.lane)}
        cy={cy}
        r={row.parentLanes.length > 1 ? (row.isCurrent ? 6.5 : 5.5) : row.isCurrent ? 5.5 : 4.5}
        fill={LANE_COLORS[row.lane % LANE_COLORS.length]}
        stroke="#fff"
        strokeWidth={row.isCurrent ? 2 : 1.5}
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
  refreshToken = '',
}: {
  repoId: string;
  branches: Branch[];
  tags: TagItem[];
  remotes: Remote[];
  onRefresh: () => Promise<void>;
  onOpenConflicts: () => void;
  notify: (text: string, error?: boolean) => void;
  refreshToken?: string | number;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerSearch, setPickerSearch] = useState('');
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
  const [fileDiff, setFileDiff] = useState<{ path: string; status: string; oldPath?: string } | null>(null);
  const [fileDiffText, setFileDiffText] = useState('');
  const [fileDiffOldContent, setFileDiffOldContent] = useState<string | null>(null);
  const [fileDiffNewContent, setFileDiffNewContent] = useState<string | null>(null);
  const [fileDiffLoading, setFileDiffLoading] = useState(false);
  const [fileDiffError, setFileDiffError] = useState('');
  const [cherryPickTarget, setCherryPickTarget] = useState<string | null>(null);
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
    const storedRefs = readTimelineRefsCookie(repoId);
    setSelectedRefs(storedRefs || defaultRefsFor(branches));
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
  }, [repoId, page, resolvedRefs, reloadTick, refreshToken]);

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
  }, [repoId, selectedSha, reloadTick, refreshToken]);

  const graphRows = useMemo(
    () => computeGraph(commits, currentBranch?.fullSha || ''),
    [commits, currentBranch?.fullSha],
  );
  async function openFileDiff(file: { path: string; status: string; oldPath?: string }) {
    if (!detail) return;
    setFileDiff({ path: file.path, status: file.status, oldPath: file.oldPath });
    setFileDiffText('');
    setFileDiffOldContent(null);
    setFileDiffNewContent(null);
    setFileDiffError('');
    setFileDiffLoading(true);
    const parentSha = detail.parents[0] || '';
    const oldPath = file.oldPath || file.path;
    try {
      const [diffResult, newResult, oldResult] = await Promise.allSettled([
        apiGet<{ diff: string }>(
          `${API}/repositories/${repoId}/diff?scope=commit&ref=${encodeURIComponent(detail.sha)}&path=${encodeURIComponent(file.path)}`,
        ),
        apiGet<{ content: string; binary: boolean; truncated: boolean }>(
          `${API}/repositories/${repoId}/file?ref=${encodeURIComponent(detail.sha)}&path=${encodeURIComponent(file.path)}`,
        ),
        parentSha
          ? apiGet<{ content: string; binary: boolean; truncated: boolean }>(
              `${API}/repositories/${repoId}/file?ref=${encodeURIComponent(parentSha)}&path=${encodeURIComponent(oldPath)}`,
            )
          : Promise.resolve(null),
      ]);
      if (diffResult.status === 'rejected') {
        setFileDiffError(errorMessage(diffResult.reason));
        return;
      }
      setFileDiffText(diffResult.value.diff);
      if (newResult.status === 'fulfilled' && !newResult.value.binary && !newResult.value.truncated) {
        setFileDiffNewContent(newResult.value.content);
      } else if (file.status.startsWith('D')) {
        setFileDiffNewContent('');
      }
      if (oldResult.status === 'fulfilled') {
        const oldValue = oldResult.value;
        if (oldValue === null) {
          setFileDiffOldContent('');
        } else if (!oldValue.binary && !oldValue.truncated) {
          setFileDiffOldContent(oldValue.content);
        } else if (file.status.startsWith('A')) {
          setFileDiffOldContent('');
        }
      } else if (file.status.startsWith('A')) {
        setFileDiffOldContent('');
      }
    } catch (exc) {
      setFileDiffError(errorMessage(exc));
    } finally {
      setFileDiffLoading(false);
    }
  }

  function openPicker() {
    setPickerSearch('');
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
    const nextRefs = [...draftRefs];
    writeTimelineRefsCookie(repoId, nextRefs);
    setSelectedRefs(nextRefs);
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

  async function copyText(text: string, label: string) {
    if (!text) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        ok = document.execCommand('copy');
        document.body.removeChild(area);
      } catch {
        ok = false;
      }
    }
    notify(ok ? `${label}已复制` : '复制失败，请手动复制', !ok);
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
  const normalizedPickerSearch = pickerSearch.trim().toLowerCase();
  const pickerCurrentMatches = useMemo(() => {
    if (!normalizedPickerSearch) return true;
    const text = [
      '当前分支',
      '自动跟随',
      currentBranch?.name,
      currentBranch?.fullRef,
      currentBranch?.sha,
      currentBranch?.subject,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return text.includes(normalizedPickerSearch);
  }, [normalizedPickerSearch, currentBranch]);
  const pickerUpstreamMatches = useMemo(() => {
    if (!normalizedPickerSearch) return true;
    const text = [
      '当前分支的跟踪分支',
      '跟踪分支',
      '自动跟随',
      '未设置跟踪分支',
      upstreamBranch?.name,
      upstreamBranch?.fullRef,
      upstreamName,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return text.includes(normalizedPickerSearch);
  }, [normalizedPickerSearch, upstreamBranch, upstreamName]);
  const filteredBranchGroups = useMemo(() => {
    if (!normalizedPickerSearch) return branchGroups;
    return branchGroups.filter((group) => {
      const text = [
        group.name,
        group.local?.name,
        group.local?.fullRef,
        group.local?.sha,
        group.local?.subject,
        group.local?.upstream,
        ...group.remotes.flatMap((remote) => [
          remote.name,
          remote.fullRef,
          remote.sha,
          remote.subject,
          remote.upstream,
        ]),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return text.includes(normalizedPickerSearch);
    });
  }, [branchGroups, normalizedPickerSearch]);

  return (
    <div className="gt-history">
      <section className="gt-panel gt-history-shell">
      <div className="gt-history-toolbar">
        <div className="gt-selected-refs">
          {(selectedRefs.length ? selectedRefs : [CURRENT_REF_TOKEN]).map((ref) => {
            const info = refName(ref);
            return (
              <span
                key={ref}
                className={`gt-ref-chip${info.isCurrent ? ' is-current' : ''}${info.isUpstream ? ' is-upstream' : ''}`}
                title={ref}
              >
                <span className="gt-ref-chip-name">{info.label}</span>
              </span>
            );
          })}
        </div>
        <div className="gt-row-actions">
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={openPicker}>
            <GitBranch size={13} />选择分支 ({resolvedRefs.length})
          </button>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setReloadTick((value) => value + 1)}>
            <RefreshCw size={13} />刷新
          </button>
        </div>
      </div>

      <div className="gt-history-layout gt-history-layout-inner">
        <section className="gt-timeline-panel">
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
                        <CommitGraph row={graphRows[index] || { lane: 0, parentLanes: [], before: [], after: [], width: 1, isCurrent: false, beforeCurrent: [], afterCurrent: [] }} />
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
          <div className="gt-timeline-pager">
            <button className="gt-icon-btn" type="button" aria-label="上一页" disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>
              <ChevronLeft size={16} />
            </button>
            <span>第 {page} 页</span>
            <button className="gt-icon-btn" type="button" aria-label="下一页" disabled={!hasMore} onClick={() => setPage((value) => value + 1)}>
              <ChevronRight size={16} />
            </button>
          </div>
        </section>

        <section className="gt-commit-detail-panel">
          <header className="gt-panel-head">
            <div>
              <h2 title={detail ? detail.message.split('\n')[0] : undefined}>
                {detail ? detail.message.split('\n')[0] : '提交详情'}
              </h2>
              {detail ? (
                <p className="gt-commit-header-stats" title="本次提交代码改动量">
                  <span className="gt-stat-add">+{detail.additions ?? 0}</span>
                  <span className="gt-stat-del">-{detail.deletions ?? 0}</span>
                </p>
              ) : (
                <p>点击左侧时间线节点查看详情</p>
              )}
            </div>
            {detail && (
              <div className="gt-row-actions">
                <button
                  className="gt-btn gt-btn-secondary gt-btn-sm"
                  type="button"
                  onClick={() => setCherryPickTarget(detail.sha)}
                >
                  <GitBranch size={14} />Cherry-pick
                </button>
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
                  <div>
                    <span>作者</span>
                    <strong>{detail.author} &lt;{detail.authorEmail}&gt;</strong>
                  </div>
                  <div>
                    <span>时间</span>
                    <strong>{formatDate(detail.date)}</strong>
                  </div>
                  <button
                    type="button"
                    className="gt-meta-item"
                    title="点击复制完整提交哈希"
                    onClick={() => void copyText(detail.sha, '提交哈希')}
                  >
                    <span>提交</span>
                    <strong><code>{detail.sha}</code></strong>
                    <Copy size={11} className="gt-meta-copy-icon" aria-hidden="true" />
                  </button>
                  {detail.parents.length === 1 ? (
                    <button
                      type="button"
                      className="gt-meta-item"
                      title="点击复制父提交哈希"
                      onClick={() => void copyText(detail.parents[0], '父提交哈希')}
                    >
                      <span>父提交</span>
                      <strong><code>{detail.parents[0]}</code></strong>
                      <Copy size={11} className="gt-meta-copy-icon" aria-hidden="true" />
                    </button>
                  ) : detail.parents.length > 1 ? (
                    <div className="gt-meta-item gt-meta-item-parents">
                      <span>父提交</span>
                      <strong>
                        {detail.parents.map((parent) => (
                          <button
                            type="button"
                            key={parent}
                            className="gt-meta-parent"
                            title={`点击复制父提交哈希 ${parent}`}
                            onClick={() => void copyText(parent, '父提交哈希')}
                          >
                            <code>{parent.slice(0, 8)}</code>
                            <Copy size={10} aria-hidden="true" />
                          </button>
                        ))}
                      </strong>
                    </div>
                  ) : null}
                  {detail.refs.length > 0 && (
                    <button
                      type="button"
                      className="gt-meta-item"
                      title="点击复制引用信息"
                      onClick={() => void copyText(detail.refs.join(', '), '引用信息')}
                    >
                      <span>引用</span>
                      <strong>{detail.refs.join(', ')}</strong>
                      <Copy size={11} className="gt-meta-copy-icon" aria-hidden="true" />
                    </button>
                  )}
                </div>
                <pre className="gt-commit-message">{detail.message}</pre>
                <h4>变更文件 ({detail.files.length}) <small className="gt-muted-note">点击文件查看差异</small></h4>
                <div className="gt-changed-files">
                  {detail.files.map((file) => (
                    <button
                      type="button"
                      className="gt-changed-file"
                      key={`${file.status}-${file.path}`}
                      title={`查看 ${file.path} 的差异`}
                      onClick={() => void openFileDiff(file)}
                    >
                      <span className="gt-file-state">{file.status}</span>
                      <code>{file.path}</code>
                      {file.additions !== null && file.additions !== undefined && file.deletions !== null && file.deletions !== undefined ? (
                        <span className="gt-file-stats" title={`+${file.additions} -${file.deletions}`}>
                          <span className="is-add">+{file.additions}</span>
                          <span className="is-del">-{file.deletions}</span>
                        </span>
                      ) : (
                        <span className="gt-file-stats is-binary">二进制</span>
                      )}
                      <ChevronRight size={13} className="gt-changed-file-arrow" aria-hidden="true" />
                    </button>
                  ))}
                </div>
              </>
            ) : null}
          </div>
        </section>
      </div>
      </section>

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
          <label className="gt-field">
            <span>搜索分支</span>
            <span className="gt-search-input">
              <Search size={14} />
              <input
                className="gt-input"
                value={pickerSearch}
                maxLength={200}
                placeholder="输入分支名、远端名、提交信息或哈希"
                aria-label="搜索分支"
                onChange={(event) => setPickerSearch(event.target.value)}
              />
            </span>
          </label>
          <section className="gt-picker-section">
            <h4>选择分支（可多选）</h4>
            <div className="gt-picker-list">
              {pickerCurrentMatches && (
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
              )}
              {pickerUpstreamMatches && (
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
              )}
              {(pickerCurrentMatches || pickerUpstreamMatches) && filteredBranchGroups.length > 0 && (
                <div className="gt-picker-divider" />
              )}
              {filteredBranchGroups.map((group) => {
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
              {!pickerCurrentMatches && !pickerUpstreamMatches && filteredBranchGroups.length === 0 && (
                <div className="gt-picker-empty">没有匹配的分支</div>
              )}
            </div>
          </section>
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
                setCherryPickTarget(detail.sha);
              }}
            >
              <GitBranch size={16} />
              <span><strong>Cherry-pick…</strong><small>搜索多个提交、调整顺序、合并并选择分支处理方式</small></span>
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

      {fileDiff && (
        <Modal
          title="文件差异"
          eyebrow="COMMIT DIFF"
          size="diff"
          onClose={() => setFileDiff(null)}
        >
          <DiffViewer
            diff={fileDiffText}
            oldContent={fileDiffOldContent}
            newContent={fileDiffNewContent}
            path={fileDiff.path}
            status={fileDiff.status}
            loading={fileDiffLoading}
            error={fileDiffError}
            onRetry={() => {
              const target = detail?.files.find((item) => item.path === fileDiff.path);
              if (target) void openFileDiff(target);
            }}
          />
        </Modal>
      )}

      {cherryPickTarget && (
        <CherryPickModal
          repoId={repoId}
          anchorCommit={cherryPickTarget}
          onClose={() => setCherryPickTarget(null)}
          onRefresh={async () => {
            await onRefresh();
            setReloadTick((value) => value + 1);
          }}
          onOpenConflicts={onOpenConflicts}
          notify={notify}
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
