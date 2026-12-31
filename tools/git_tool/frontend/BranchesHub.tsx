import { useEffect, useMemo, useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, CloudDownload, GitBranch, Loader2 } from 'lucide-react';

import { apiGet, apiPost } from '../../../frontend/src/api/client';
import type { Branch, OperationResult, Remote, RepoStatus, SyncStrategy, Tag as TagItem } from './types';
import { API, errorMessage } from './utils';
import { Modal } from './ui';
import { HistoryTab } from './HistoryTab';

function parseUpstream(upstream: string, remotes: Remote[]): { remote: string; branch: string } | null {
  const value = (upstream || '').trim();
  if (!value) return null;
  for (const remote of remotes) {
    const prefix = `${remote.name}/`;
    if (value.startsWith(prefix)) {
      return { remote: remote.name, branch: value.slice(prefix.length) };
    }
  }
  const slash = value.indexOf('/');
  if (slash > 0 && slash < value.length - 1) {
    return { remote: value.slice(0, slash), branch: value.slice(slash + 1) };
  }
  return null;
}

export function BranchesHub({
  repoId,
  status,
  syncStrategy,
  reloadToken,
  onRefresh,
  onOpenConflicts,
  notify,
}: {
  repoId: string;
  status: RepoStatus;
  syncStrategy: SyncStrategy;
  reloadToken: number;
  onRefresh: () => Promise<void>;
  onOpenConflicts: () => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [branches, setBranches] = useState<Branch[]>([]);
  const [tags, setTags] = useState<TagItem[]>([]);
  const [remotes, setRemotes] = useState<Remote[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'fetch' | 'pull' | 'push' | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [publishOpen, setPublishOpen] = useState(false);
  const [publishRemote, setPublishRemote] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    Promise.all([
      apiGet<{ branches: Branch[] }>(`${API}/repositories/${repoId}/branches`),
      apiGet<{ tags: TagItem[] }>(`${API}/repositories/${repoId}/tags`),
      apiGet<{ remotes: Remote[] }>(`${API}/repositories/${repoId}/remotes`),
    ])
      .then(([branchResult, tagResult, remoteResult]) => {
        if (cancelled) return;
        setBranches(branchResult.branches);
        setTags(tagResult.tags);
        setRemotes(remoteResult.remotes);
      })
      .catch((exc) => {
        if (!cancelled) setError(errorMessage(exc));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repoId, reloadTick, reloadToken]);

  const currentBranch = useMemo(
    () => branches.find((item) => item.current && !item.remote) || null,
    [branches],
  );
  const currentBranchName = currentBranch?.name || (status.detached ? '' : status.branch || '');
  const upstreamShort = currentBranch?.upstream || status.upstream || '';
  const upstreamInfo = useMemo(() => parseUpstream(upstreamShort, remotes), [upstreamShort, remotes]);
  const upstreamLabel = upstreamInfo ? `${upstreamInfo.remote}/${upstreamInfo.branch}` : upstreamShort;

  async function runSync(
    kind: 'fetch' | 'pull' | 'push',
    path: string,
    body: Record<string, unknown>,
    label: string,
  ) {
    setBusy(kind);
    try {
      const result = await apiPost<OperationResult>(`${API}/repositories/${repoId}/${path}`, body);
      const conflicted = result.status === 'conflict' || Boolean(result.operation?.inProgress);
      notify(conflicted ? `${label} 遇到冲突，请解决冲突。` : `${label} 完成。`);
      setReloadTick((value) => value + 1);
      await onRefresh();
      if (conflicted) onOpenConflicts();
      return true;
    } catch (exc) {
      notify(errorMessage(exc), true);
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function handleFetch() {
    if (!upstreamInfo) {
      notify('当前分支未设置跟踪分支，无法执行 Fetch。', true);
      return;
    }
    await runSync('fetch', 'fetch', { remote: upstreamInfo.remote, branch: upstreamInfo.branch }, 'Fetch');
  }

  async function handlePull() {
    if (!upstreamInfo) {
      notify('当前分支未设置跟踪分支，无法执行 Pull。', true);
      return;
    }
    await runSync(
      'pull',
      'pull',
      { strategy: syncStrategy, remote: upstreamInfo.remote, branch: upstreamInfo.branch },
      'Pull',
    );
  }

  function handlePush() {
    if (!currentBranchName) {
      notify('detached HEAD 或空仓库无法直接推送，请先切换到本地分支。', true);
      return;
    }
    if (upstreamInfo) {
      void runSync(
        'push',
        'push',
        {
          remote: upstreamInfo.remote,
          branch: upstreamInfo.branch,
          setUpstream: false,
          forceWithLease: false,
          confirmed: false,
        },
        'Push',
      );
      return;
    }
    if (remotes.length === 0) {
      notify('当前仓库还没有配置远端，请先在「远端仓库」中添加。', true);
      return;
    }
    setPublishRemote(remotes[0]?.name || 'origin');
    setPublishOpen(true);
  }

  async function publishBranch() {
    if (!currentBranchName || !publishRemote.trim()) return;
    const ok = await runSync(
      'push',
      'push',
      {
        remote: publishRemote.trim(),
        branch: currentBranchName,
        setUpstream: true,
        forceWithLease: false,
        confirmed: false,
      },
      'Push',
    );
    if (ok) setPublishOpen(false);
  }

  const hasUpstream = Boolean(upstreamInfo);
  const syncDisabled = busy !== null;

  return (
    <div className="gt-branch-hub">
      {error && <div className="gt-alert error" role="alert">{error}</div>}

      <section className="gt-panel gt-git-toolbar">
        <div className="gt-current-branch">
          <span className="gt-eyebrow">CURRENT BRANCH</span>
          <strong><GitBranch size={15} />{status.detached ? 'detached HEAD' : currentBranchName || '—'}</strong>
          <small>
            {hasUpstream
              ? `跟踪 ${upstreamLabel} · ↑${status.ahead} ↓${status.behind}`
              : '未设置跟踪分支 · 首次推送时可设置上游'}
          </small>
        </div>
        <div className="gt-toolbar-actions">
          <div className="gt-sync-group" role="group" aria-label="当前分支同步">
            <button
              className="gt-btn gt-btn-secondary gt-btn-sm"
              type="button"
              title={hasUpstream ? `Fetch ${upstreamLabel}` : '当前分支未设置跟踪分支'}
              disabled={syncDisabled || !hasUpstream}
              onClick={() => void handleFetch()}
            >
              {busy === 'fetch' ? <Loader2 size={14} className="gt-spin" /> : <CloudDownload size={14} />}Fetch
            </button>
            <button
              className="gt-btn gt-btn-secondary gt-btn-sm"
              type="button"
              title={hasUpstream ? `Pull ${upstreamLabel}（策略：${syncStrategy}）` : '当前分支未设置跟踪分支'}
              disabled={syncDisabled || !hasUpstream}
              onClick={() => void handlePull()}
            >
              {busy === 'pull' ? <Loader2 size={14} className="gt-spin" /> : <ArrowDownToLine size={14} />}Pull
            </button>
            <button
              className="gt-btn gt-btn-secondary gt-btn-sm"
              type="button"
              title={hasUpstream ? `Push 到 ${upstreamLabel}` : '当前分支未设置跟踪分支，点击后推送到远端并设置上游'}
              disabled={syncDisabled}
              onClick={handlePush}
            >
              {busy === 'push' ? <Loader2 size={14} className="gt-spin" /> : <ArrowUpFromLine size={14} />}Push
            </button>
          </div>
          <span className="gt-muted-note">
            {hasUpstream ? `同步范围：当前分支 ${currentBranchName} ↔ ${upstreamLabel}` : `同步范围：当前分支 ${currentBranchName || '—'}`}
          </span>
        </div>
      </section>

      <div className="gt-git-layout gt-git-layout-single">
        <div className="gt-git-main">
          <HistoryTab
            repoId={repoId}
            branches={branches}
            tags={tags}
            remotes={remotes}
            refreshToken={`${reloadToken}:${reloadTick}`}
            onRefresh={async () => {
              await onRefresh();
              setReloadTick((value) => value + 1);
            }}
            onOpenConflicts={onOpenConflicts}
            notify={notify}
          />
        </div>
      </div>

      {loading && branches.length === 0 && <span className="gt-muted-note">正在加载分支信息…</span>}

      {publishOpen && (
        <Modal
          title="推送当前分支并设置上游"
          eyebrow="PUBLISH BRANCH"
          size="compact"
          onClose={() => setPublishOpen(false)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" onClick={() => setPublishOpen(false)}>取消</button>
              <span className="gt-flex-grow" />
              <button className="gt-btn gt-btn-primary" type="button" disabled={syncDisabled || !publishRemote.trim()} onClick={() => void publishBranch()}>
                {busy === 'push' && <Loader2 size={14} className="gt-spin" />}推送并设置上游
              </button>
            </>
          }
        >
          <p className="gt-muted-note">
            当前分支「{currentBranchName}」还没有跟踪分支。选择远端后执行 <code>git push -u &lt;remote&gt; {currentBranchName}</code>，推送成功后即可使用 Fetch / Pull / Push。
          </p>
          <label className="gt-field">
            <span>目标远端</span>
            <select className="gt-input" value={publishRemote} onChange={(event) => setPublishRemote(event.target.value)}>
              {remotes.map((remote) => (
                <option key={remote.name} value={remote.name}>{remote.name} · {remote.fetchUrl}</option>
              ))}
            </select>
          </label>
        </Modal>
      )}
    </div>
  );
}
