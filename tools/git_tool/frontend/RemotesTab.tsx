import { useEffect, useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, CloudDownload, Loader2, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';

import { apiDelete, apiGet, apiPost, apiPut } from '../../../frontend/src/api/client';
import type { OperationResult, Remote, RepoStatus } from './types';
import { API, errorMessage } from './utils';
import { ConfirmModal, EmptyBlock, Modal, Spinner } from './ui';

export function RemotesTab({
  repoId,
  status,
  onRefresh,
  onOpenConflicts,
  notify,
}: {
  repoId: string;
  status: RepoStatus;
  onRefresh: () => Promise<void>;
  onOpenConflicts: () => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [remotes, setRemotes] = useState<Remote[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [newName, setNewName] = useState('');
  const [newUrl, setNewUrl] = useState('');
  const [editTarget, setEditTarget] = useState<Remote | null>(null);
  const [editUrl, setEditUrl] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [fetchRemote, setFetchRemote] = useState('');
  const [pullStrategy, setPullStrategy] = useState<'merge' | 'rebase' | 'ff-only'>('merge');
  const [pullRemote, setPullRemote] = useState('');
  const [pullBranch, setPullBranch] = useState('');
  const [pushRemote, setPushRemote] = useState('');
  const [pushBranch, setPushBranch] = useState('');
  const [setUpstream, setSetUpstream] = useState(false);
  const [forceWithLease, setForceWithLease] = useState(false);
  const [forceConfirm, setForceConfirm] = useState(false);

  async function load() {
    setLoading(true);
    setError('');
    try {
      const result = await apiGet<{ remotes: Remote[] }>(`${API}/repositories/${repoId}/remotes`);
      setRemotes(result.remotes);
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, [repoId]);

  async function addRemote(event: React.FormEvent) {
    event.preventDefault();
    if (!newName.trim() || !newUrl.trim()) return;
    setBusy(true);
    try {
      const result = await apiPost<{ remotes: Remote[] }>(`${API}/repositories/${repoId}/remotes`, {
        name: newName.trim(),
        url: newUrl.trim(),
      });
      setRemotes(result.remotes);
      setNewName('');
      setNewUrl('');
      notify('已添加远端。');
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function updateRemote() {
    if (!editTarget || !editUrl.trim()) return;
    setBusy(true);
    try {
      const result = await apiPut<{ remotes: Remote[] }>(
        `${API}/repositories/${repoId}/remotes/${encodeURIComponent(editTarget.name)}`,
        { url: editUrl.trim() },
      );
      setRemotes(result.remotes);
      setEditTarget(null);
      setEditUrl('');
      notify('已更新远端地址。');
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function deleteRemote(name: string) {
    setBusy(true);
    try {
      const result = await apiDelete<{ remotes: Remote[] }>(`${API}/repositories/${repoId}/remotes/${encodeURIComponent(name)}`);
      setRemotes(result.remotes);
      setDeleteTarget(null);
      notify(`已移除远端「${name}」。`);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function runSync(path: string, body: Record<string, unknown>, label: string) {
    setSyncBusy(true);
    try {
      const result = await apiPost<OperationResult>(`${API}/repositories/${repoId}/${path}`, body);
      const conflicted = result.status === 'conflict' || Boolean(result.operation?.inProgress);
      notify(conflicted ? `${label} 遇到冲突，请解决冲突。` : `${label} 完成。`);
      await onRefresh();
      if (conflicted) onOpenConflicts();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setSyncBusy(false);
    }
  }

  return (
    <div className="gt-remotes">
      {error && <div className="gt-alert error" role="alert">{error}</div>}
      <section className="gt-panel">
        <header className="gt-panel-head">
          <div>
            <h2>远端仓库</h2>
            <p>当前分支 {status.detached ? 'detached HEAD' : status.branch || '—'}
              {status.upstream ? ` · 跟踪 ${status.upstream} · ↑${status.ahead} ↓${status.behind}` : ' · 未设置上游分支'}
            </p>
          </div>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => void load()}>
            <RefreshCw size={13} />刷新
          </button>
        </header>
        {loading ? (
          <Spinner label="正在读取远端…" />
        ) : remotes.length === 0 ? (
          <EmptyBlock icon={<CloudDownload size={26} />} title="还没有远端" description="在下方添加 SSH 远端地址（使用平台 Deploy Key 认证）。" />
        ) : (
          <div className="gt-list">
            {remotes.map((remote) => (
              <div className="gt-list-row" key={remote.name}>
                <div className="gt-remote-copy">
                  <strong>{remote.name}</strong>
                  <code title={remote.fetchUrl}>{remote.fetchUrl}</code>
                  {remote.pushUrl && remote.pushUrl !== remote.fetchUrl && <code title={remote.pushUrl}>push: {remote.pushUrl}</code>}
                </div>
                <div className="gt-row-actions">
                  <button className="gt-icon-btn" type="button" aria-label={`编辑远端 ${remote.name}`} title="编辑地址" disabled={busy} onClick={() => { setEditTarget(remote); setEditUrl(remote.fetchUrl); }}>
                    <Pencil size={14} />
                  </button>
                  <button className="gt-icon-btn gt-danger" type="button" aria-label={`移除远端 ${remote.name}`} title="移除远端" disabled={busy} onClick={() => setDeleteTarget(remote.name)}>
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        <form className="gt-filter-bar" onSubmit={addRemote}>
          <label className="gt-field">
            <span>远端名称</span>
            <input className="gt-input" value={newName} placeholder="origin" onChange={(event) => setNewName(event.target.value)} />
          </label>
          <label className="gt-field gt-flex-grow">
            <span>SSH 地址</span>
            <input className="gt-input" value={newUrl} placeholder="git@github.com:owner/repo.git" onChange={(event) => setNewUrl(event.target.value)} />
          </label>
          <button className="gt-btn gt-btn-primary" type="submit" disabled={busy || !newName.trim() || !newUrl.trim()}>
            <Plus size={14} />添加远端
          </button>
        </form>
      </section>

      <div className="gt-sync-grid">
        <section className="gt-panel">
          <header className="gt-panel-head">
            <div><h3><CloudDownload size={16} />Fetch</h3><p>获取远端更新，不合并工作区。</p></div>
          </header>
          <div className="gt-subform">
            <label className="gt-field">
              <span>远端（可选）</span>
              <input className="gt-input" list="gt-remote-options" value={fetchRemote} placeholder="默认全部远端" onChange={(event) => setFetchRemote(event.target.value)} />
            </label>
            <button
              className="gt-btn gt-btn-secondary"
              type="button"
              disabled={syncBusy}
              onClick={() => void runSync('fetch', { remote: fetchRemote.trim() }, 'Fetch')}
            >
              {syncBusy ? <Loader2 size={14} className="gt-spin" /> : <ArrowDownToLine size={14} />}执行 Fetch
            </button>
          </div>
        </section>

        <section className="gt-panel">
          <header className="gt-panel-head">
            <div><h3><ArrowDownToLine size={16} />Pull</h3><p>从远端拉取并整合当前分支。</p></div>
          </header>
          <div className="gt-subform">
            <label className="gt-field">
              <span>策略</span>
              <select className="gt-input" value={pullStrategy} onChange={(event) => setPullStrategy(event.target.value as 'merge' | 'rebase' | 'ff-only')}>
                <option value="merge">merge (--no-rebase)</option>
                <option value="rebase">rebase</option>
                <option value="ff-only">fast-forward only</option>
              </select>
            </label>
            <label className="gt-field">
              <span>远端（可选）</span>
              <input className="gt-input" list="gt-remote-options" value={pullRemote} placeholder="默认上游" onChange={(event) => setPullRemote(event.target.value)} />
            </label>
            <label className="gt-field">
              <span>分支（可选）</span>
              <input className="gt-input" value={pullBranch} placeholder="默认当前分支" onChange={(event) => setPullBranch(event.target.value)} />
            </label>
            <button
              className="gt-btn gt-btn-secondary"
              type="button"
              disabled={syncBusy}
              onClick={() => void runSync('pull', { strategy: pullStrategy, remote: pullRemote.trim(), branch: pullBranch.trim() }, 'Pull')}
            >
              {syncBusy ? <Loader2 size={14} className="gt-spin" /> : <ArrowDownToLine size={14} />}执行 Pull
            </button>
          </div>
        </section>

        <section className="gt-panel">
          <header className="gt-panel-head">
            <div><h3><ArrowUpFromLine size={16} />Push</h3><p>推送提交到远端，强制推送必须二次确认。</p></div>
          </header>
          <div className="gt-subform">
            <label className="gt-field">
              <span>远端（可选）</span>
              <input className="gt-input" list="gt-remote-options" value={pushRemote} placeholder="默认上游" onChange={(event) => setPushRemote(event.target.value)} />
            </label>
            <label className="gt-field">
              <span>分支（可选）</span>
              <input className="gt-input" value={pushBranch} placeholder="默认当前分支" onChange={(event) => setPushBranch(event.target.value)} />
            </label>
            <label className="gt-check">
              <input type="checkbox" checked={setUpstream} onChange={(event) => setSetUpstream(event.target.checked)} />
              <span>设置上游分支 (-u，需要填写远端与分支)</span>
            </label>
            <label className="gt-check">
              <input type="checkbox" checked={forceWithLease} onChange={(event) => setForceWithLease(event.target.checked)} />
              <span>使用 --force-with-lease（危险）</span>
            </label>
            <button
              className="gt-btn gt-btn-primary"
              type="button"
              disabled={syncBusy}
              onClick={() => {
                if (forceWithLease) {
                  setForceConfirm(true);
                  return;
                }
                void runSync(
                  'push',
                  {
                    remote: pushRemote.trim(),
                    branch: pushBranch.trim(),
                    setUpstream,
                    forceWithLease: false,
                    confirmed: false,
                  },
                  'Push',
                );
              }}
            >
              {syncBusy ? <Loader2 size={14} className="gt-spin" /> : <ArrowUpFromLine size={14} />}执行 Push
            </button>
          </div>
        </section>
      </div>
      <datalist id="gt-remote-options">
        {remotes.map((remote) => <option key={remote.name} value={remote.name} />)}
      </datalist>

      {editTarget && (
        <Modal
          title="编辑远端地址"
          eyebrow="EDIT REMOTE"
          size="compact"
          onClose={() => setEditTarget(null)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" onClick={() => setEditTarget(null)}>取消</button>
              <span className="gt-flex-grow" />
              <button className="gt-btn gt-btn-primary" type="button" disabled={busy || !editUrl.trim()} onClick={() => void updateRemote()}>保存</button>
            </>
          }
        >
          <div className="gt-form-grid">
            <div className="gt-source-summary gt-full-col"><strong>{editTarget.name}</strong></div>
            <label className="gt-field gt-full-col">
              <span>新的远端地址</span>
              <input className="gt-input" value={editUrl} onChange={(event) => setEditUrl(event.target.value)} />
            </label>
          </div>
        </Modal>
      )}

      {deleteTarget && (
        <ConfirmModal
          title="移除远端"
          description="将从服务器仓库配置中移除该远端，不会删除远端服务器上的仓库。"
          target={deleteTarget}
          confirmLabel="移除远端"
          busy={busy}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => void deleteRemote(deleteTarget)}
        />
      )}

      {forceConfirm && (
        <ConfirmModal
          title="强制推送"
          description="将使用 --force-with-lease 改写远端分支历史，可能覆盖远端提交；请确认目标分支与远端。"
          target={`${pushRemote.trim() || '默认远端'} / ${pushBranch.trim() || '当前分支'} (--force-with-lease)`}
          confirmLabel="确认强制推送"
          busy={syncBusy}
          onClose={() => setForceConfirm(false)}
          onConfirm={() => {
            setForceConfirm(false);
            void runSync(
              'push',
              {
                remote: pushRemote.trim(),
                branch: pushBranch.trim(),
                setUpstream,
                forceWithLease: true,
                confirmed: true,
              },
              '强制 Push',
            );
          }}
        />
      )}
    </div>
  );
}
