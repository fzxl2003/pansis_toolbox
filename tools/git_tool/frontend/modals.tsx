import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, CheckCircle2, ChevronLeft, ChevronRight, CloudDownload, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';

import { apiDelete, apiGet, apiPost, apiPut } from '../../../frontend/src/api/client';
import type { GithubKey } from '../../../frontend/src/api/settings';
import type {
  Branch,
  CommitDetail,
  OperationResult,
  OperationState,
  RebasePlan,
  RebasePlanState,
  Remote,
  Repo,
  Server,
  StashItem,
  StatusFile,
  SyncStrategy,
} from './types';
import { API, encodePath, errorMessage, formatDate, operationKindLabel } from './utils';
import { ConfirmModal, KeyPickerModal, KeySummary, Modal, Spinner } from './ui';

export function RepoFormModal({
  mode,
  servers,
  keys,
  initial,
  onClose,
  onSaved,
  notify,
}: {
  mode: 'add' | 'clone';
  servers: Server[];
  keys: GithubKey[];
  initial?: Repo | null;
  onClose: () => void;
  onSaved: (repo: Repo) => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [serverId, setServerId] = useState(initial?.serverId || servers[0]?.id || '');
  const [repoPath, setRepoPath] = useState(initial?.repoPath || '');
  const [name, setName] = useState(initial?.name || '');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [deployKeyId, setDeployKeyId] = useState(initial?.deployKeyId || '');
  const [defaultBranch, setDefaultBranch] = useState(initial?.defaultBranch || '');
  const [syncStrategy, setSyncStrategy] = useState<SyncStrategy>(initial?.syncStrategy || 'merge');
  const [keyPickerOpen, setKeyPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    if (!serverId) {
      setError('请先选择 SSH 服务器');
      return;
    }
    setBusy(true);
    try {
      const payload = {
        serverId,
        repoPath: repoPath.trim(),
        name: name.trim(),
        deployKeyId,
        defaultBranch: defaultBranch.trim(),
        syncStrategy,
      };
      const result = mode === 'clone'
        ? await apiPost<{ repository: Repo }>(`${API}/repositories/clone`, {
            ...payload,
            remoteUrl: remoteUrl.trim(),
          })
        : await apiPost<{ repository: Repo }>(`${API}/repositories`, payload);
      onSaved(result.repository);
      notify(mode === 'clone' ? `已克隆并注册仓库「${result.repository.name}」。` : `已注册仓库「${result.repository.name}」。`);
      onClose();
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={mode === 'clone' ? '克隆仓库' : initial ? '编辑仓库' : '添加仓库'}
      eyebrow={mode === 'clone' ? 'CLONE REPOSITORY' : 'REGISTER REPOSITORY'}
      onClose={onClose}
      footer={
        <>
          <button className="gt-btn gt-btn-ghost" type="button" onClick={onClose}>
            取消
          </button>
          <span className="gt-flex-grow" />
          <button className="gt-btn gt-btn-primary" type="submit" form="gt-repo-form" disabled={busy}>
            {busy && <Loader2 size={14} className="gt-spin" />}
            {mode === 'clone' ? '开始克隆' : '保存'}
          </button>
        </>
      }
    >
      {servers.length === 0 ? (
        <div className="gt-alert error" role="alert">
          当前账号没有可用的 SSH 服务器，请先在平台设置中添加并授权服务器。
        </div>
      ) : (
        <form id="gt-repo-form" className="gt-form-grid" onSubmit={submit}>
          {error && <div className="gt-alert error gt-full-col" role="alert">{error}</div>}
          <label className="gt-field">
            <span>SSH 服务器</span>
            <select className="gt-input" value={serverId} onChange={(event) => setServerId(event.target.value)}>
              {servers.map((server) => (
                <option key={server.id} value={server.id}>
                  {server.name} · {server.sshUsername}@{server.host}:{server.port}
                </option>
              ))}
            </select>
          </label>
          <label className="gt-field">
            <span>显示名</span>
            <input className="gt-input" value={name} maxLength={120} placeholder="默认使用目录名" onChange={(event) => setName(event.target.value)} />
          </label>
          {mode === 'clone' && (
            <label className="gt-field gt-full-col">
              <span>远端 SSH 地址</span>
              <input
                className="gt-input"
                value={remoteUrl}
                required
                placeholder="git@github.com:owner/repo.git"
                onChange={(event) => setRemoteUrl(event.target.value)}
              />
            </label>
          )}
          <label className="gt-field gt-full-col">
            <span>服务器上的仓库绝对路径</span>
            <input
              className="gt-input"
              value={repoPath}
              required
              placeholder="/home/user/projects/my-repo"
              onChange={(event) => setRepoPath(event.target.value)}
            />
            <small className="gt-field-note">
              {mode === 'clone' ? '目标目录将在服务器上创建并克隆。' : '必须是服务器上已有 Git 工作仓库的根目录。'}
            </small>
          </label>
          <label className="gt-field">
            <span>默认分支</span>
            <input className="gt-input" value={defaultBranch} maxLength={200} placeholder="留空自动识别" onChange={(event) => setDefaultBranch(event.target.value)} />
          </label>
          <label className="gt-field">
            <span>同步策略</span>
            <select className="gt-input" value={syncStrategy} onChange={(event) => setSyncStrategy(event.target.value as SyncStrategy)}>
              <option value="merge">pull: merge</option>
              <option value="rebase">pull: rebase</option>
              <option value="ff-only">pull: fast-forward only</option>
            </select>
          </label>
          <div className="gt-field gt-full-col">
            <span>认证密钥</span>
            <KeySummary keys={keys} keyId={deployKeyId} onConfigure={() => setKeyPickerOpen(true)} />
          </div>
          {keyPickerOpen && (
            <KeyPickerModal
              keys={keys}
              selectedId={deployKeyId}
              onSelect={setDeployKeyId}
              onClose={() => setKeyPickerOpen(false)}
            />
          )}
        </form>
      )}
    </Modal>
  );
}

export function SettingsModal({
  repo,
  keys,
  onClose,
  onSaved,
  onRemotesChanged,
  notify,
}: {
  repo: Repo;
  keys: GithubKey[];
  onClose: () => void;
  onSaved: (repo: Repo) => void;
  onRemotesChanged?: () => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [name, setName] = useState(repo.name);
  const [deployKeyId, setDeployKeyId] = useState(repo.deployKeyId);
  const [defaultBranch, setDefaultBranch] = useState(repo.defaultBranch);
  const [syncStrategy, setSyncStrategy] = useState<SyncStrategy>(repo.syncStrategy);
  const [keyPickerOpen, setKeyPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [remotes, setRemotes] = useState<Remote[]>([]);
  const [remotesLoading, setRemotesLoading] = useState(true);
  const [remoteError, setRemoteError] = useState('');
  const [newRemoteName, setNewRemoteName] = useState('');
  const [newRemoteUrl, setNewRemoteUrl] = useState('');
  const [addRemoteOpen, setAddRemoteOpen] = useState(false);
  const [newRemoteError, setNewRemoteError] = useState('');
  const [editRemoteName, setEditRemoteName] = useState('');
  const [editRemoteUrl, setEditRemoteUrl] = useState('');
  const [deleteRemoteTarget, setDeleteRemoteTarget] = useState<string | null>(null);
  const [remoteBusy, setRemoteBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setRemotesLoading(true);
    setRemoteError('');
    apiGet<{ remotes: Remote[] }>(`${API}/repositories/${repo.id}/remotes`)
      .then((result) => {
        if (!cancelled) setRemotes(result.remotes);
      })
      .catch((exc) => {
        if (!cancelled) setRemoteError(errorMessage(exc));
      })
      .finally(() => {
        if (!cancelled) setRemotesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repo.id]);

  function applyRemotes(next: Remote[]) {
    setRemotes(next);
    onRemotesChanged?.();
  }

  function handleSettingsClose() {
    if (addRemoteOpen) {
      closeAddRemote();
      return;
    }
    if (deleteRemoteTarget) {
      if (!remoteBusy) setDeleteRemoteTarget(null);
      return;
    }
    if (keyPickerOpen) {
      setKeyPickerOpen(false);
      return;
    }
    onClose();
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await apiPut<{ repository: Repo }>(`${API}/repositories/${repo.id}`, {
        name: name.trim(),
        deployKeyId,
        defaultBranch: defaultBranch.trim(),
        syncStrategy,
      });
      onSaved(result.repository);
      notify('仓库设置已保存。');
      onClose();
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setBusy(false);
    }
  }

  function openAddRemote() {
    setNewRemoteName('');
    setNewRemoteUrl('');
    setNewRemoteError('');
    setAddRemoteOpen(true);
  }

  function closeAddRemote() {
    if (remoteBusy) return;
    setAddRemoteOpen(false);
    setNewRemoteError('');
  }

  async function addRemote(event: React.FormEvent) {
    event.preventDefault();
    if (!newRemoteName.trim() || !newRemoteUrl.trim()) return;
    setRemoteBusy(true);
    setNewRemoteError('');
    try {
      const result = await apiPost<{ remotes: Remote[] }>(`${API}/repositories/${repo.id}/remotes`, {
        name: newRemoteName.trim(),
        url: newRemoteUrl.trim(),
      });
      applyRemotes(result.remotes);
      setNewRemoteName('');
      setNewRemoteUrl('');
      setAddRemoteOpen(false);
      notify('已添加远端。');
    } catch (exc) {
      setNewRemoteError(errorMessage(exc));
    } finally {
      setRemoteBusy(false);
    }
  }

  async function saveRemoteEdit(event: React.FormEvent) {
    event.preventDefault();
    if (!editRemoteName || !editRemoteUrl.trim()) return;
    setRemoteBusy(true);
    try {
      const result = await apiPut<{ remotes: Remote[] }>(`${API}/repositories/${repo.id}/remotes/${encodeURIComponent(editRemoteName)}`, {
        url: editRemoteUrl.trim(),
      });
      applyRemotes(result.remotes);
      setEditRemoteName('');
      setEditRemoteUrl('');
      notify('已更新远端地址。');
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setRemoteBusy(false);
    }
  }

  async function deleteRemote(remoteName: string) {
    setRemoteBusy(true);
    try {
      const result = await apiDelete<{ remotes: Remote[] }>(`${API}/repositories/${repo.id}/remotes/${encodeURIComponent(remoteName)}`);
      applyRemotes(result.remotes);
      setDeleteRemoteTarget(null);
      notify(`已移除远端「${remoteName}」。`);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setRemoteBusy(false);
    }
  }

  return (
    <Modal
      title="仓库设置"
      eyebrow="REPOSITORY SETTINGS"
      onClose={handleSettingsClose}
      footer={
        <>
          <button className="gt-btn gt-btn-ghost" type="button" onClick={handleSettingsClose}>取消</button>
          <span className="gt-flex-grow" />
          <button className="gt-btn gt-btn-primary" type="submit" form="gt-settings-form" disabled={busy}>
            {busy && <Loader2 size={14} className="gt-spin" />}保存
          </button>
        </>
      }
    >
      <form id="gt-settings-form" className="gt-form-grid" onSubmit={submit}>
        {error && <div className="gt-alert error gt-full-col" role="alert">{error}</div>}
        <div className="gt-source-summary gt-full-col">
          <strong>{repo.serverName || repo.serverId}</strong>
          <code title={repo.repoPath}>{repo.repoPath}</code>
        </div>
        <label className="gt-field">
          <span>显示名</span>
          <input className="gt-input" value={name} required maxLength={120} onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="gt-field">
          <span>默认分支</span>
          <input className="gt-input" value={defaultBranch} maxLength={200} onChange={(event) => setDefaultBranch(event.target.value)} />
        </label>
        <label className="gt-field">
          <span>同步策略</span>
          <select className="gt-input" value={syncStrategy} onChange={(event) => setSyncStrategy(event.target.value as SyncStrategy)}>
            <option value="merge">pull: merge</option>
            <option value="rebase">pull: rebase</option>
            <option value="ff-only">pull: fast-forward only</option>
          </select>
        </label>
        <div className="gt-field">
          <span>Deploy Key</span>
          <KeySummary keys={keys} keyId={deployKeyId} onConfigure={() => setKeyPickerOpen(true)} />
        </div>
        {keyPickerOpen && (
          <KeyPickerModal
            keys={keys}
            selectedId={deployKeyId}
            onSelect={setDeployKeyId}
            onClose={() => setKeyPickerOpen(false)}
          />
        )}
      </form>

      <section className="gt-settings-remotes">
        <header className="gt-settings-remotes-head">
          <div>
            <h4>远端仓库</h4>
            <p>管理该仓库配置的远端。远程认证优先使用关联的 Deploy Key，未关联时使用服务器自带密钥。</p>
          </div>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={openAddRemote}>
            <Plus size={14} />添加远端
          </button>
        </header>
        {remoteError && <div className="gt-alert error" role="alert">{remoteError}</div>}
        {remotesLoading ? (
          <Spinner label="正在加载远端…" />
        ) : remotes.length === 0 ? (
          <div className="gt-ref-empty">还没有远端，点击右上角「添加远端」添加一个 SSH 远端地址。</div>
        ) : (
          <div className="gt-remote-manager-list">
            {remotes.map((remote) => (
              <div className="gt-remote-manager-item" key={remote.name}>
                {editRemoteName === remote.name ? (
                  <form className="gt-remote-edit-form" onSubmit={saveRemoteEdit}>
                    <strong>{remote.name}</strong>
                    <input
                      className="gt-input"
                      value={editRemoteUrl}
                      aria-label={`${remote.name} 的新地址`}
                      onChange={(event) => setEditRemoteUrl(event.target.value)}
                    />
                    <div className="gt-row-actions">
                      <button className="gt-btn gt-btn-primary gt-btn-sm" type="submit" disabled={remoteBusy || !editRemoteUrl.trim()}>保存</button>
                      <button className="gt-btn gt-btn-ghost gt-btn-sm" type="button" onClick={() => { setEditRemoteName(''); setEditRemoteUrl(''); }}>取消</button>
                    </div>
                  </form>
                ) : (
                  <>
                    <div className="gt-remote-copy">
                      <strong>{remote.name}</strong>
                      <code title={remote.fetchUrl}>{remote.fetchUrl}</code>
                      {remote.pushUrl && remote.pushUrl !== remote.fetchUrl && <code title={remote.pushUrl}>push: {remote.pushUrl}</code>}
                    </div>
                    <div className="gt-row-actions">
                      <button
                        className="gt-icon-btn"
                        type="button"
                        aria-label={`编辑远端 ${remote.name}`}
                        title="编辑地址"
                        disabled={remoteBusy}
                        onClick={() => { setEditRemoteName(remote.name); setEditRemoteUrl(remote.fetchUrl); }}
                      >
                        <Pencil size={14} />
                      </button>
                      <button
                        className="gt-icon-btn gt-danger"
                        type="button"
                        aria-label={`移除远端 ${remote.name}`}
                        title="移除远端"
                        disabled={remoteBusy}
                        onClick={() => setDeleteRemoteTarget(remote.name)}
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
        )}
        {deleteRemoteTarget && (
          <ConfirmModal
            nested
            title="移除远端"
            description="将从服务器仓库配置中移除该远端，不会删除远端服务器上的仓库。"
            target={deleteRemoteTarget}
            confirmLabel="移除远端"
            busy={remoteBusy}
            onClose={() => setDeleteRemoteTarget(null)}
            onConfirm={() => void deleteRemote(deleteRemoteTarget)}
          />
        )}
        {addRemoteOpen && (
          <Modal
            nested
            title="添加远端"
            eyebrow="ADD REMOTE"
            size="compact"
            onClose={closeAddRemote}
            footer={
              <>
                <button className="gt-btn gt-btn-ghost" type="button" disabled={remoteBusy} onClick={closeAddRemote}>取消</button>
                <span className="gt-flex-grow" />
                <button
                  className="gt-btn gt-btn-primary"
                  type="submit"
                  form="gt-remote-add-form"
                  disabled={remoteBusy || !newRemoteName.trim() || !newRemoteUrl.trim()}
                >
                  {remoteBusy ? <Loader2 size={14} className="gt-spin" /> : <Plus size={14} />}
                  添加远端
                </button>
              </>
            }
          >
            {newRemoteError && <div className="gt-alert error" role="alert">{newRemoteError}</div>}
            <form id="gt-remote-add-form" className="gt-form-grid" onSubmit={addRemote}>
              <label className="gt-field">
                <span>远端名称</span>
                <input
                  className="gt-input"
                  value={newRemoteName}
                  placeholder="origin"
                  autoFocus
                  onChange={(event) => setNewRemoteName(event.target.value)}
                />
              </label>
              <label className="gt-field">
                <span>SSH 地址</span>
                <input
                  className="gt-input"
                  value={newRemoteUrl}
                  placeholder="git@example.com:owner/repo.git"
                  onChange={(event) => setNewRemoteUrl(event.target.value)}
                />
              </label>
            </form>
          </Modal>
        )}
      </section>
    </Modal>
  );
}

export function ResetModal({
  repoId,
  initialRef,
  onClose,
  onDone,
  notify,
}: {
  repoId: string;
  initialRef: string;
  onClose: () => void;
  onDone: () => Promise<void>;
  notify: (text: string, error?: boolean) => void;
}) {
  const [ref, setRef] = useState(initialRef || 'HEAD~1');
  const [mode, setMode] = useState<'soft' | 'mixed' | 'hard'>('mixed');
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const blocked = mode === 'hard' && !acknowledged;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await apiPost(`${API}/repositories/${repoId}/reset`, {
        ref: ref.trim(),
        mode,
        confirmed: mode === 'hard' ? acknowledged : false,
      });
      notify(`已执行 reset --${mode} 到 ${ref.trim()}。`);
      await onDone();
      onClose();
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="重置仓库"
      eyebrow="GIT RESET"
      size="compact"
      onClose={onClose}
      footer={
        <>
          <button className="gt-btn gt-btn-ghost" type="button" onClick={onClose}>取消</button>
          <span className="gt-flex-grow" />
          <button className="gt-btn gt-btn-danger" type="submit" form="gt-reset-form" disabled={busy || blocked}>
            {busy && <Loader2 size={14} className="gt-spin" />}执行 Reset
          </button>
        </>
      }
    >
      <form id="gt-reset-form" className="gt-form-grid" onSubmit={submit}>
        {error && <div className="gt-alert error gt-full-col" role="alert">{error}</div>}
        <label className="gt-field gt-full-col">
          <span>目标引用</span>
          <input className="gt-input" value={ref} required onChange={(event) => setRef(event.target.value)} />
        </label>
        <label className="gt-field gt-full-col">
          <span>重置模式</span>
          <select className="gt-input" value={mode} onChange={(event) => setMode(event.target.value as 'soft' | 'mixed' | 'hard')}>
            <option value="soft">soft：仅移动 HEAD，保留暂存区与工作区</option>
            <option value="mixed">mixed：移动 HEAD 并重置暂存区，保留工作区</option>
            <option value="hard">hard：移动 HEAD，丢弃暂存区与工作区改动</option>
          </select>
        </label>
        {mode === 'hard' && (
          <label className="gt-check gt-full-col">
            <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
            <span>我确认丢弃工作区与暂存区中的全部改动</span>
          </label>
        )}
      </form>
    </Modal>
  );
}

export function StashesModal({
  repoId,
  onClose,
  onDone,
  notify,
}: {
  repoId: string;
  onClose: () => void;
  onDone: () => Promise<void>;
  notify: (text: string, error?: boolean) => void;
}) {
  const [stashes, setStashes] = useState<StashItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  async function load() {
    setLoading(true);
    try {
      const result = await apiGet<{ stashes: StashItem[] }>(`${API}/repositories/${repoId}/stashes`);
      setStashes(result.stashes);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, [repoId]);

  async function create(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const result = await apiPost<{ stashes: StashItem[] }>(`${API}/repositories/${repoId}/stashes`, { message });
      setStashes(result.stashes);
      setMessage('');
      notify('已保存 stash。');
      await onDone();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function apply(index: number, pop: boolean) {
    setBusy(true);
    try {
      await apiPost(`${API}/repositories/${repoId}/stashes/${index}/${pop ? 'pop' : 'apply'}`, {});
      notify(pop ? '已恢复并删除该 Stash。' : '已恢复该 Stash（记录保留）。');
      await load();
      await onDone();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function drop(index: number) {
    setBusy(true);
    try {
      const result = await apiDelete<{ stashes: StashItem[] }>(`${API}/repositories/${repoId}/stashes/${index}`);
      setStashes(result.stashes);
      notify('已删除 stash。');
      setDropIndex(null);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Stash 管理" eyebrow="STASH" onClose={onClose}>
      <form className="gt-inline-form" onSubmit={create}>
        <label className="gt-field gt-flex-grow">
          <span>新建 stash 说明（可选）</span>
          <input className="gt-input" value={message} maxLength={300} onChange={(event) => setMessage(event.target.value)} />
        </label>
        <button className="gt-btn gt-btn-primary" type="submit" disabled={busy}>
          <Plus size={14} />保存 Stash
        </button>
      </form>
      {loading ? (
        <Spinner label="正在加载 stash…" />
      ) : stashes.length === 0 ? (
        <div className="gt-empty gt-empty-sm"><strong>暂无 Stash</strong><p>暂存当前工作区改动以便之后恢复。</p></div>
      ) : (
        <div className="gt-list">
          {stashes.map((item) => (
            <div className="gt-list-row" key={item.ref}>
              <div>
                <strong>{item.message}</strong>
                <small>{item.ref} · {formatDate(item.date)}</small>
              </div>
              <div className="gt-row-actions">
                <button
                  className="gt-btn gt-btn-secondary gt-btn-sm"
                  type="button"
                  title="将改动恢复到工作区，并保留这条 Stash 记录"
                  disabled={busy}
                  onClick={() => void apply(item.index, false)}
                >
                  恢复（保留）
                </button>
                <button
                  className="gt-btn gt-btn-secondary gt-btn-sm"
                  type="button"
                  title="将改动恢复到工作区，并从 Stash 列表删除这条记录"
                  disabled={busy}
                  onClick={() => void apply(item.index, true)}
                >
                  恢复并删除
                </button>
                <button className="gt-icon-btn gt-danger" type="button" aria-label="删除 stash" onClick={() => setDropIndex(item.index)}>
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {dropIndex !== null && (
        <ConfirmModal
          title="删除 Stash"
          description="删除后无法通过 git stash 列表恢复该暂存内容。"
          target={`stash@{${dropIndex}}`}
          confirmLabel="删除 Stash"
          busy={busy}
          onClose={() => setDropIndex(null)}
          onConfirm={() => void drop(dropIndex)}
        />
      )}
    </Modal>
  );
}

export function RebasePlanModal({
  repoId,
  initialBaseRef,
  onClose,
  onDone,
  notify,
}: {
  repoId: string;
  initialBaseRef?: string;
  onClose: () => void;
  onDone: (paused: boolean) => Promise<void>;
  notify: (text: string, error?: boolean) => void;
}) {
  const [baseRef, setBaseRef] = useState(initialBaseRef || '');
  const [headRef, setHeadRef] = useState('HEAD');
  const [plan, setPlan] = useState<RebasePlan | null>(null);
  const [todo, setTodo] = useState<Array<{ sha: string; shortSha: string; subject: string; author: string; action: string; message: string }>>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function loadPlan(event?: React.FormEvent) {
    event?.preventDefault();
    setError('');
    if (!baseRef.trim()) {
      setError('请输入基准引用（分支、标签或提交）');
      return;
    }
    setLoading(true);
    try {
      const result = await apiGet<RebasePlan>(
        `${API}/repositories/${repoId}/rebase/plan?baseRef=${encodeURIComponent(baseRef.trim())}&headRef=${encodeURIComponent(headRef.trim() || 'HEAD')}`,
      );
      setPlan(result);
      setTodo(result.commits.map((commit) => ({ ...commit, action: 'pick', message: '' })));
    } catch (exc) {
      setError(errorMessage(exc));
      setPlan(null);
      setTodo([]);
    } finally {
      setLoading(false);
    }
  }

  function move(index: number, delta: number) {
    const target = index + delta;
    if (target < 0 || target >= todo.length) return;
    const next = [...todo];
    [next[index], next[target]] = [next[target], next[index]];
    setTodo(next);
  }

  function updateItem(index: number, patch: Partial<{ action: string; message: string }>) {
    setTodo(todo.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  }

  async function submit() {
    if (!plan) return;
    setBusy(true);
    setError('');
    try {
      const result = await apiPost<OperationResult>(`${API}/repositories/${repoId}/rebase/start`, {
        baseRef: plan.baseRef,
        headRef: plan.headRef || 'HEAD',
        todo: todo.map((item) => ({ sha: item.sha, action: item.action, message: item.message })),
      });
      if (result.status === 'paused') {
        notify('Rebase 已暂停，请解决冲突或继续后续步骤。');
        await onDone(true);
      } else {
        notify('交互式 Rebase 已完成。');
        await onDone(false);
      }
      onClose();
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="交互式 Rebase"
      eyebrow="INTERACTIVE REBASE"
      size="wide"
      onClose={onClose}
      footer={
        <>
          <button className="gt-btn gt-btn-ghost" type="button" onClick={onClose}>取消</button>
          <span className="gt-flex-grow" />
          <button className="gt-btn gt-btn-primary" type="button" disabled={!plan || busy || todo.length === 0} onClick={() => void submit()}>
            {busy && <Loader2 size={14} className="gt-spin" />}开始 Rebase
          </button>
        </>
      }
    >
      <form className="gt-inline-form" onSubmit={loadPlan}>
        <label className="gt-field gt-flex-grow">
          <span>基准引用（不含该提交）</span>
          <input className="gt-input" value={baseRef} placeholder="例如 main / HEAD~3 / 提交哈希" onChange={(event) => setBaseRef(event.target.value)} />
        </label>
        <label className="gt-field">
          <span>目标引用</span>
          <input className="gt-input" value={headRef} placeholder="HEAD" onChange={(event) => setHeadRef(event.target.value)} />
        </label>
        <button className="gt-btn gt-btn-secondary" type="submit" disabled={loading}>
          {loading ? <Loader2 size={14} className="gt-spin" /> : null}加载计划
        </button>
      </form>
      {error && <div className="gt-alert error" role="alert">{error}</div>}
      {loading ? (
        <Spinner label="正在读取提交列表…" />
      ) : !plan ? (
        <div className="gt-empty gt-empty-sm"><strong>输入基准引用后加载计划</strong><p>将按从旧到新的顺序展示可重排的提交。</p></div>
      ) : todo.length === 0 ? (
        <div className="gt-empty gt-empty-sm"><strong>范围内没有提交</strong></div>
      ) : (
        <>
          <p className="gt-muted-note">
            共 {todo.length} 个提交，从旧到新执行。reword 必填新消息；squash 可选合并后的提交信息；drop 将丢弃提交。
          </p>
          <div className="gt-rebase-list">
            {todo.map((item, index) => (
              <div className="gt-rebase-item" key={item.sha}>
                <div className="gt-rebase-head">
                  <div className="gt-rebase-order">
                    <button className="gt-icon-btn" type="button" aria-label="上移" disabled={index === 0} onClick={() => move(index, -1)}>
                      <ArrowUp size={15} />
                    </button>
                    <button className="gt-icon-btn" type="button" aria-label="下移" disabled={index === todo.length - 1} onClick={() => move(index, 1)}>
                      <ArrowDown size={15} />
                    </button>
                  </div>
                  <div className="gt-rebase-copy">
                    <strong>{item.subject}</strong>
                    <small><code>{item.shortSha}</code> · {item.author}</small>
                  </div>
                  <select
                    className="gt-input gt-rebase-select"
                    aria-label={`提交 ${item.shortSha} 的动作`}
                    value={item.action}
                    onChange={(event) => updateItem(index, { action: event.target.value })}
                  >
                    <option value="pick">pick</option>
                    <option value="reword">reword</option>
                    <option value="edit">edit</option>
                    <option value="squash">squash</option>
                    <option value="fixup">fixup</option>
                    <option value="drop">drop</option>
                  </select>
                </div>
                {(item.action === 'reword' || item.action === 'squash') && (
                  <label className="gt-field gt-rebase-message">
                    <span>{item.action === 'reword' ? '新的提交信息' : '合并后的提交信息（可选）'}</span>
                    <textarea
                      className="gt-input"
                      rows={2}
                      value={item.message}
                      onChange={(event) => updateItem(index, { message: event.target.value })}
                    />
                  </label>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}

type DiffPreviewRow = {
  kind: 'meta' | 'hunk' | 'ctx' | 'add' | 'del';
  text: string;
  oldNo: number | null;
  newNo: number | null;
};

function parseUnifiedDiffRows(diff: string): DiffPreviewRow[] {
  const rows: DiffPreviewRow[] = [];
  const lines = (diff ?? '').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  let oldNo = 0;
  let newNo = 0;
  for (const line of lines) {
    if (line.startsWith('@@')) {
      const match = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (match) {
        oldNo = Number(match[1]);
        newNo = Number(match[2]);
      }
      rows.push({ kind: 'hunk', text: line, oldNo: null, newNo: null });
      continue;
    }
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('\\ No newline')
    ) {
      rows.push({ kind: 'meta', text: line, oldNo: null, newNo: null });
      continue;
    }
    if (line.startsWith('+')) {
      rows.push({ kind: 'add', text: line.slice(1), oldNo: null, newNo });
      newNo += 1;
      continue;
    }
    if (line.startsWith('-')) {
      rows.push({ kind: 'del', text: line.slice(1), oldNo, newNo: null });
      oldNo += 1;
      continue;
    }
    if (line.startsWith(' ')) {
      rows.push({ kind: 'ctx', text: line.slice(1), oldNo, newNo });
      oldNo += 1;
      newNo += 1;
      continue;
    }
    rows.push({ kind: 'meta', text: line, oldNo: null, newNo: null });
  }
  return rows;
}

function DiffPreview({ diff }: { diff: string }) {
  const rows = parseUnifiedDiffRows(diff);
  return (
    <div className="gt-gl-diff gt-cp-diff-frame">
      <div className="gt-gl-diff-scroll">
        <table className="gt-gl-table gt-gl-table-inline">
          <colgroup>
            <col className="gt-gl-col-ln" />
            <col className="gt-gl-col-ln" />
            <col className="gt-gl-col-sign" />
            <col />
          </colgroup>
          <tbody>
            {rows.map((row, index) => {
              if (row.kind === 'hunk') {
                return (
                  <tr className="gt-gl-row-hunk" key={`h-${index}`}>
                    <td colSpan={4}>{row.text}</td>
                  </tr>
                );
              }
              if (row.kind === 'meta') {
                return (
                  <tr className="gt-gl-row-meta" key={`m-${index}`}>
                    <td colSpan={4}>{row.text || ' '}</td>
                  </tr>
                );
              }
              return (
                <tr className={`gt-gl-row-${row.kind}`} key={`r-${index}`}>
                  <td className="gt-gl-ln">{row.oldNo ?? ''}</td>
                  <td className="gt-gl-ln">{row.newNo ?? ''}</td>
                  <td className="gt-gl-sign">{row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}</td>
                  <td className="gt-gl-code"><pre>{row.text || ' '}</pre></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ResolvedFilePreview({
  content,
  ranges,
}: {
  content: string;
  ranges: Array<[number, number]>;
}) {
  const lines = (content ?? '').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const highlighted = (lineNo: number) =>
    ranges.some(([start, end]) => lineNo >= start && lineNo <= end);
  return (
    <div className="gt-gl-diff gt-cp-diff-frame">
      <div className="gt-gl-diff-scroll">
        <table className="gt-gl-table gt-gl-table-resolved">
          <colgroup>
            <col className="gt-gl-col-ln" />
            <col />
          </colgroup>
          <tbody>
            {lines.map((line, index) => {
              const lineNo = index + 1;
              const isHighlighted = highlighted(lineNo);
              return (
                <tr className={isHighlighted ? 'gt-cp-line-resolved' : ''} key={lineNo}>
                  <td className="gt-gl-ln">{lineNo}</td>
                  <td className="gt-gl-code"><pre>{line || ' '}</pre></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function normalizeLineRanges(value: number[][] | undefined | null): Array<[number, number]> {
  if (!Array.isArray(value)) return [];
  return value
    .filter((range) => Array.isArray(range) && range.length >= 2)
    .map((range) => [Number(range[0]), Number(range[1])] as [number, number])
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && start >= 1 && end >= start);
}

type ConflictChoice = 'ours' | 'theirs' | 'both' | 'custom';
type ConflictBlock = { ours: string; theirs: string; original: string };
type ConflictPart =
  | { type: 'text'; lines: string[] }
  | { type: 'conflict'; id: number; block: ConflictBlock };

function parseConflictContent(raw: string): { parts: ConflictPart[]; hasConflicts: boolean } {
  const lines = (raw ?? '').split('\n');
  const parts: ConflictPart[] = [];
  let textLines: string[] = [];
  let id = 0;
  let hasConflicts = false;
  const flushText = () => {
    if (textLines.length) {
      parts.push({ type: 'text', lines: textLines });
      textLines = [];
    }
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.startsWith('<<<<<<<')) {
      textLines.push(line);
      continue;
    }
    let baseMark = -1;
    let sep = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (baseMark === -1 && lines[j].startsWith('|||||||')) baseMark = j;
      if (lines[j].startsWith('=======')) {
        sep = j;
        break;
      }
    }
    if (sep === -1) {
      textLines.push(line);
      continue;
    }
    let end = -1;
    for (let j = sep + 1; j < lines.length; j += 1) {
      if (lines[j].startsWith('>>>>>>>')) {
        end = j;
        break;
      }
    }
    if (end === -1) {
      textLines.push(line);
      continue;
    }
    flushText();
    const oursEnd = baseMark !== -1 && baseMark < sep ? baseMark : sep;
    parts.push({
      type: 'conflict',
      id,
      block: {
        ours: lines.slice(i + 1, oursEnd).join('\n'),
        theirs: lines.slice(sep + 1, end).join('\n'),
        original: lines.slice(i, end + 1).join('\n'),
      },
    });
    id += 1;
    hasConflicts = true;
    i = end;
  }
  flushText();
  if (parts.length === 0) parts.push({ type: 'text', lines: [''] });
  return { parts, hasConflicts };
}

function resolveConflictBlockLines(block: ConflictBlock, choice: ConflictChoice, customText = ''): string[] {
  if (choice === 'custom') return customText === '' ? [] : customText.split('\n');
  if (choice === 'ours') return block.ours === '' ? [] : block.ours.split('\n');
  if (choice === 'theirs') return block.theirs === '' ? [] : block.theirs.split('\n');
  if (!block.ours) return block.theirs === '' ? [] : block.theirs.split('\n');
  if (!block.theirs) return block.ours.split('\n');
  const combined = block.ours.endsWith('\n') ? block.ours + block.theirs : `${block.ours}\n${block.theirs}`;
  return combined.split('\n');
}

function buildConflictContent(
  parts: ConflictPart[],
  choices: Record<number, ConflictChoice>,
  customTexts: Record<number, string> = {},
): string {
  const out: string[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      out.push(...part.lines);
      continue;
    }
    const choice = choices[part.id];
    if (choice) {
      out.push(...resolveConflictBlockLines(part.block, choice, customTexts[part.id] ?? ''));
    } else {
      out.push(...part.block.original.split('\n'));
    }
  }
  return out.join('\n');
}

function ConflictStructuredView({
  parts,
  choices,
  customTexts,
  onChoose,
  onCustom,
  onCustomText,
  onReset,
}: {
  parts: ConflictPart[];
  choices: Record<number, ConflictChoice>;
  customTexts: Record<number, string>;
  onChoose: (id: number, choice: ConflictChoice) => void;
  onCustom: (id: number) => void;
  onCustomText: (id: number, text: string) => void;
  onReset: (id: number) => void;
}) {
  const labels: Record<ConflictChoice, string> = {
    ours: '采用我方',
    theirs: '采用对方',
    both: '采用双方',
    custom: '自由编辑',
  };
  const nodes: ReactNode[] = [];
  let lineNo = 0;
  for (const part of parts) {
    if (part.type === 'text') {
      part.lines.forEach((line, idx) => {
        lineNo += 1;
        nodes.push(
          <div className="gt-cp-code-line" key={`text-${lineNo}-${idx}`}>
            <span className="gt-cp-line-no">{lineNo}</span>
            <span className="gt-cp-line-text">{line || ' '}</span>
          </div>,
        );
      });
      continue;
    }
    const choice = choices[part.id];
    const customText = customTexts[part.id] ?? '';
    const customLines = customText === '' ? [] : customText.split('\n');
    const resolvedLines = choice && choice !== 'custom' ? resolveConflictBlockLines(part.block, choice) : [];
    const oursLines = part.block.ours === '' ? [] : part.block.ours.split('\n');
    const theirsLines = part.block.theirs === '' ? [] : part.block.theirs.split('\n');
    const blockStart = lineNo + 1;
    nodes.push(
      <div className={`gt-cp-conflict-block${choice ? ' is-resolved' : ''}`} key={`conflict-${part.id}`}>
        <div className="gt-cp-conflict-head">
          <div className="gt-cp-conflict-title">
            <span>冲突点 {part.id + 1}</span>
            <span className={`gt-cp-conflict-state is-${choice || 'unresolved'}`}>
              {choice ? labels[choice] : '未解决'}
            </span>
          </div>
          <div className="gt-cp-conflict-actions">
            {(['ours', 'theirs', 'both'] as const).map((strategy) => (
              <button
                type="button"
                key={strategy}
                className={`gt-cp-conflict-action${choice === strategy ? ' is-active' : ''}`}
                onClick={() => onChoose(part.id, strategy)}
              >
                {labels[strategy]}
              </button>
            ))}
            <button
              type="button"
              className={`gt-cp-conflict-action${choice === 'custom' ? ' is-active' : ''}`}
              onClick={() => onCustom(part.id)}
            >
              自由编辑
            </button>
            <button
              type="button"
              className="gt-cp-conflict-action"
              disabled={!choice}
              onClick={() => onReset(part.id)}
            >
              还原
            </button>
          </div>
        </div>
        {choice === 'custom' ? (
          <div className="gt-cp-conflict-result is-custom">
            <div className="gt-cp-editor gt-cp-inline-editor">
              <div className="gt-cp-editor-gutter" aria-hidden="true">
                {Array.from({ length: Math.max(1, customLines.length) }, (_, index) => (
                  <div key={index}>{blockStart + index}</div>
                ))}
              </div>
              <textarea
                className="gt-cp-editor-textarea"
                spellCheck={false}
                rows={Math.max(3, Math.min(14, customLines.length || 1))}
                value={customText}
                onChange={(event) => onCustomText(part.id, event.target.value)}
                onScroll={(event) => {
                  const gutter = event.currentTarget.previousElementSibling;
                  if (gutter instanceof HTMLElement) gutter.scrollTop = event.currentTarget.scrollTop;
                }}
              />
            </div>
          </div>
        ) : choice ? (
          <div className={`gt-cp-conflict-result is-${choice}`}>
            {resolvedLines.length === 0 ? (
              <div className="gt-cp-code-line">
                <span className="gt-cp-line-no">{blockStart}</span>
                <span className="gt-cp-line-text"><em className="gt-cp-empty-note">（空）</em></span>
              </div>
            ) : (
              resolvedLines.map((line, idx) => (
                <div className="gt-cp-code-line is-resolved-line" key={idx}>
                  <span className="gt-cp-line-no">{blockStart + idx}</span>
                  <span className="gt-cp-line-text">{line || ' '}</span>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="gt-cp-conflict-sides">
            <div className="gt-cp-conflict-side is-ours">
              <div className="gt-cp-conflict-side-title">我方</div>
              {oursLines.length === 0 ? (
                <div className="gt-cp-conflict-side-line">
                  <span className="gt-cp-side-ln">{blockStart}</span>
                  <span><em className="gt-cp-empty-note">（空）</em></span>
                </div>
              ) : (
                oursLines.map((line, idx) => (
                  <div className="gt-cp-conflict-side-line" key={idx}>
                    <span className="gt-cp-side-ln">{blockStart + idx}</span>
                    <span>{line || ' '}</span>
                  </div>
                ))
              )}
            </div>
            <div className="gt-cp-conflict-side is-theirs">
              <div className="gt-cp-conflict-side-title">对方</div>
              {theirsLines.length === 0 ? (
                <div className="gt-cp-conflict-side-line">
                  <span className="gt-cp-side-ln">{blockStart}</span>
                  <span><em className="gt-cp-empty-note">（空）</em></span>
                </div>
              ) : (
                theirsLines.map((line, idx) => (
                  <div className="gt-cp-conflict-side-line" key={idx}>
                    <span className="gt-cp-side-ln">{blockStart + idx}</span>
                    <span>{line || ' '}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>,
    );
    lineNo += choice ? (choice === 'custom' ? customLines.length : resolvedLines.length) : part.block.original.split('\n').length;
  }
  return <div className="gt-cp-code-lines">{nodes}</div>;
}

export function ConflictsModal({
  repoId,
  operation,
  onRefresh,
  onClose,
  notify,
}: {
  repoId: string;
  operation: OperationState;
  onRefresh: () => Promise<void>;
  onClose: () => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const conflicts: StatusFile[] = operation.conflicts;
  const cherry = operation.kind === 'cherry-pick' ? operation.cherryPick : undefined;
  const steps = useMemo(() => cherry?.steps || [], [cherry]);
  const resolvedFiles = useMemo(() => cherry?.resolvedConflictFiles || [], [cherry]);
  const [viewIndex, setViewIndex] = useState<number | null>(null);
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [selectedPath, setSelectedPath] = useState('');
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [panelError, setPanelError] = useState('');
  const [previewStrategy, setPreviewStrategy] = useState<'' | 'ours' | 'theirs' | 'both'>('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [fileDiff, setFileDiff] = useState('');
  const [diffLoading, setDiffLoading] = useState(false);
  const [resolvedRanges, setResolvedRanges] = useState<Array<[number, number]>>([]);
  const [structuredParts, setStructuredParts] = useState<ConflictPart[]>([]);
  const [conflictChoices, setConflictChoices] = useState<Record<number, ConflictChoice>>({});
  const [conflictCustomTexts, setConflictCustomTexts] = useState<Record<number, string>>({});
  const [manualMode, setManualMode] = useState(false);

  const conflictPathSet = useMemo(() => new Set(conflicts.map((item) => item.path)), [conflicts]);
  const resolvedPathSet = useMemo(() => new Set(resolvedFiles), [resolvedFiles]);
  const isCherry = Boolean(cherry);
  const currentStepIndex = useMemo(() => {
    if (!steps.length) return -1;
    const conflictIdx = steps.findIndex((item) => item.status === 'conflict' || item.status === 'resolved');
    if (conflictIdx >= 0) return conflictIdx;
    const currentSha = cherry?.currentCommitSha;
    if (currentSha) {
      const idx = steps.findIndex((item) => item.sha === currentSha);
      if (idx >= 0) return idx;
    }
    return Math.max(0, steps.length - 1);
  }, [steps, cherry?.currentCommitSha]);
  const activeIndex =
    viewIndex !== null && viewIndex >= 0 && viewIndex < steps.length
      ? viewIndex
      : Math.max(0, currentStepIndex);
  const viewedStep = steps.length > 0 ? steps[activeIndex] : null;
  const viewedSha = isCherry && viewedStep ? viewedStep.sha : '';
  const viewedIsConflictStep = Boolean(
    isCherry && viewedStep && (viewedStep.status === 'conflict' || viewedStep.status === 'resolved'),
  );
  const viewedResolvedHistory = useMemo(
    () => new Set(viewedStep?.resolvedConflictFiles || []),
    [viewedStep],
  );
  const viewedHadResolvedConflicts =
    viewedResolvedHistory.size > 0 || viewedStep?.status === 'resolved';
  const currentKey = cherry
    ? `${cherry.phase}:${cherry.currentStep}:${cherry.currentCommitSha}:${steps.map((item) => `${item.sha}:${item.status}`).join('|')}`
    : '';

  useEffect(() => {
    setViewIndex(null);
  }, [currentKey]);

  useEffect(() => {
    if (!viewedSha) {
      setDetail(null);
      setDetailError('');
      setDetailLoading(false);
      return undefined;
    }
    let cancelled = false;
    setDetail(null);
    setDetailError('');
    setDetailLoading(true);
    apiGet<{ commit: CommitDetail }>(`${API}/repositories/${repoId}/commits/${viewedSha}`)
      .then((result) => {
        if (!cancelled) setDetail(result.commit);
      })
      .catch((exc) => {
        if (!cancelled) setDetailError(errorMessage(exc));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repoId, viewedSha]);

  const displayFiles = useMemo(() => {
    const list: Array<{ path: string; status: string; oldPath?: string; tone: 'red' | 'yellow' | 'green' }> = [];
    const seen = new Set<string>();
    if (!isCherry) {
      for (const item of conflicts) {
        list.push({
          path: item.path,
          status: `${item.indexStatus}${item.worktreeStatus}`.trim(),
          oldPath: item.oldPath || undefined,
          tone: 'red',
        });
      }
      return list;
    }
    if (viewedIsConflictStep) {
      for (const item of conflicts) {
        if (seen.has(item.path)) continue;
        seen.add(item.path);
        list.push({
          path: item.path,
          status: `${item.indexStatus}${item.worktreeStatus}`.trim(),
          oldPath: item.oldPath || undefined,
          tone: 'red',
        });
      }
      for (const path of resolvedFiles) {
        if (seen.has(path)) continue;
        seen.add(path);
        list.push({ path, status: 'M', tone: 'yellow' });
      }
    }
    if (!viewedIsConflictStep && viewedResolvedHistory.size > 0) {
      for (const path of viewedResolvedHistory) {
        if (seen.has(path)) continue;
        seen.add(path);
        list.push({ path, status: 'M', tone: 'yellow' });
      }
    }
    for (const file of detail?.files || []) {
      if (seen.has(file.path)) continue;
      seen.add(file.path);
      list.push({ path: file.path, status: file.status, oldPath: file.oldPath, tone: 'green' });
    }
    return list;
  }, [isCherry, conflicts, resolvedFiles, detail, viewedIsConflictStep, viewedResolvedHistory]);

  const displayPathsKey = displayFiles.map((item) => `${item.path}:${item.tone}`).join('|');
  useEffect(() => {
    if (!selectedPath || !displayFiles.some((item) => item.path === selectedPath)) {
      setSelectedPath(displayFiles[0]?.path || '');
    }
  }, [displayPathsKey, selectedPath]);

  const selectedFile = displayFiles.find((item) => item.path === selectedPath) || null;
  const selectedTone = selectedFile?.tone;
  const viewedStepKey = viewedStep ? `${viewedStep.phase}:${viewedStep.sha}` : '';
  const resolvedKey = resolvedFiles.join('|');
  const rangesKey = JSON.stringify(cherry?.resolvedFileRanges || {});
  const stepRangesKey = JSON.stringify(viewedStep?.resolvedFileRanges || {});
  const contentReloadKey = `${operation.kind}:${conflictPathSet.size}:${resolvedKey}:${selectedPath}:${viewedSha}:${selectedTone || ''}:${viewedIsConflictStep}:${viewedStepKey}:${rangesKey}:${stepRangesKey}`;

  const structuredActive =
    selectedTone === 'red' &&
    !manualMode &&
    structuredParts.some((part) => part.type === 'conflict');
  const effectiveContent = structuredActive
    ? buildConflictContent(structuredParts, conflictChoices, conflictCustomTexts)
    : content;
  const unresolvedBlockCount = structuredActive
    ? structuredParts.filter((part) => part.type === 'conflict' && !conflictChoices[part.id]).length
    : 0;

  useEffect(() => {
    if (!selectedPath || !selectedTone) {
      setContent('');
      setFileDiff('');
      setResolvedRanges([]);
      setPanelError('');
      setStructuredParts([]);
      setConflictChoices({});
      setConflictCustomTexts({});
      setManualMode(false);
      return undefined;
    }
    let cancelled = false;
    setPanelError('');
    setPreviewStrategy('');
    if (selectedTone !== 'red') {
      setStructuredParts([]);
      setConflictChoices({});
      setConflictCustomTexts({});
      setManualMode(false);
    }
    if (selectedTone === 'green') {
      if (!viewedSha) {
        setFileDiff('');
        return undefined;
      }
      setDiffLoading(true);
      setFileDiff('');
      apiGet<{ diff: string }>(
        `${API}/repositories/${repoId}/diff?scope=commit&ref=${encodeURIComponent(viewedSha)}&path=${encodeURIComponent(selectedPath)}`,
      )
        .then((result) => {
          if (!cancelled) setFileDiff(result.diff || '没有可显示的差异');
        })
        .catch((exc) => {
          if (!cancelled) setPanelError(errorMessage(exc));
        })
        .finally(() => {
          if (!cancelled) setDiffLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }
    if (selectedTone === 'yellow' && !viewedIsConflictStep) {
      setLoading(true);
      setContent('');
      setResolvedRanges([]);
      apiGet<{ path: string; content: string; ranges: number[][]; binary: boolean }>(
        `${API}/repositories/${repoId}/cherry-pick/resolved-file?stepKey=${encodeURIComponent(viewedStepKey)}&path=${encodeURIComponent(selectedPath)}`,
      )
        .then((result) => {
          if (cancelled) return;
          setContent(result.content);
          setResolvedRanges(normalizeLineRanges(result.ranges));
          if (result.binary) setPanelError('二进制文件无法以文本方式预览。');
        })
        .catch((exc) => {
          if (!cancelled) setPanelError(errorMessage(exc));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }
    setLoading(true);
    setContent('');
    if (selectedTone === 'yellow') {
      setResolvedRanges(normalizeLineRanges(cherry?.resolvedFileRanges?.[selectedPath]));
    } else {
      setResolvedRanges([]);
    }
    apiGet<{ path: string; content: string; binary: boolean; resolved?: boolean }>(
      `${API}/repositories/${repoId}/conflicts/${encodePath(selectedPath)}`,
    )
      .then((result) => {
        if (cancelled) return;
        setContent(result.content);
        if (result.binary) setPanelError('二进制文件无法以文本方式预览。');
        if (selectedTone === 'red') {
          const parsed = parseConflictContent(result.content);
          setStructuredParts(parsed.parts);
          setConflictChoices({});
          setConflictCustomTexts({});
          setManualMode(!parsed.hasConflicts);
        }
      })
      .catch((exc) => {
        if (!cancelled) setPanelError(errorMessage(exc));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repoId, selectedPath, selectedTone, viewedSha, viewedIsConflictStep, viewedStepKey, contentReloadKey]);

  function chooseConflictPoint(id: number, choice: ConflictChoice) {
    setConflictChoices((current) => ({ ...current, [id]: choice }));
    setPreviewStrategy('');
  }

  function defaultCustomTextForPart(id: number): string {
    const part = structuredParts.find((item) => item.type === 'conflict' && item.id === id);
    if (!part || part.type !== 'conflict') return '';
    const previous = conflictChoices[id];
    if (previous && previous !== 'custom') {
      return resolveConflictBlockLines(part.block, previous).join('\n');
    }
    const { ours, theirs } = part.block;
    if (ours && theirs) {
      return ours.endsWith('\n') ? `${ours}${theirs}` : `${ours}\n${theirs}`;
    }
    return ours || theirs;
  }

  function chooseCustomConflict(id: number) {
    const previous = conflictChoices[id];
    const defaultText = previous === 'custom' ? '' : defaultCustomTextForPart(id);
    setConflictCustomTexts((current) => {
      if (current[id] !== undefined) return current;
      return { ...current, [id]: defaultText };
    });
    setConflictChoices((current) => ({ ...current, [id]: 'custom' }));
    setPreviewStrategy('');
  }

  function updateCustomConflictText(id: number, text: string) {
    setConflictCustomTexts((current) => ({ ...current, [id]: text }));
  }

  function resetConflictPoint(id: number) {
    setConflictChoices((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setConflictCustomTexts((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setPreviewStrategy('');
  }

  function applyStructuredStrategy(strategy: 'ours' | 'theirs' | 'both') {
    const next: Record<number, ConflictChoice> = {};
    for (const part of structuredParts) {
      if (part.type === 'conflict') next[part.id] = strategy;
    }
    setConflictChoices(next);
    setPreviewStrategy(strategy);
  }

  function toggleManualMode() {
    if (structuredActive) {
      setContent(buildConflictContent(structuredParts, conflictChoices, conflictCustomTexts));
      setManualMode(true);
      return;
    }
    const parsed = parseConflictContent(content);
    if (parsed.hasConflicts) {
      setStructuredParts(parsed.parts);
      setConflictChoices({});
      setConflictCustomTexts({});
      setManualMode(false);
      setPreviewStrategy('');
    } else {
      setPanelError('当前内容已没有冲突标记，可直接编辑并保存。');
    }
  }

  async function restoreConflictContent() {
    if (!selectedPath) return;
    setPreviewBusy(true);
    setPanelError('');
    try {
      const result = await apiGet<{ content: string; binary: boolean }>(
        `${API}/repositories/${repoId}/conflicts/${encodePath(selectedPath)}`,
      );
      if (result.binary) {
        setPanelError('二进制文件无法以文本方式预览，请手动处理冲突。');
        return;
      }
      setContent(result.content);
      const parsed = parseConflictContent(result.content);
      setStructuredParts(parsed.parts);
      setConflictChoices({});
      setConflictCustomTexts({});
      setManualMode(!parsed.hasConflicts);
      setPreviewStrategy('');
    } catch (exc) {
      setPanelError(errorMessage(exc));
    } finally {
      setPreviewBusy(false);
    }
  }

  async function previewResolution(strategy: 'ours' | 'theirs' | 'both') {
    if (!selectedPath) return;
    if (structuredActive) {
      applyStructuredStrategy(strategy);
      return;
    }
    setPreviewBusy(true);
    setPanelError('');
    try {
      const result = await apiGet<{ content: string; binary: boolean }>(
        `${API}/repositories/${repoId}/conflicts/${encodePath(selectedPath)}?strategy=${strategy}`,
      );
      if (result.binary) {
        setPanelError('二进制文件无法以文本方式预览，请手动处理冲突。');
        return;
      }
      setContent(result.content);
      setPreviewStrategy(strategy);
    } catch (exc) {
      setPanelError(errorMessage(exc));
    } finally {
      setPreviewBusy(false);
    }
  }

  async function resolveSelected() {
    if (!selectedPath) return;
    setBusy(true);
    setPanelError('');
    try {
      await apiPost(`${API}/repositories/${repoId}/conflicts/${encodePath(selectedPath)}/resolve`, {
        strategy: 'manual',
        content: effectiveContent,
      });
      notify(`已保存并标记「${selectedPath}」为已解决。`);
      setPreviewStrategy('');
      await onRefresh();
    } catch (exc) {
      setPanelError(errorMessage(exc));
    } finally {
      setBusy(false);
    }
  }

  async function unresolveSelected() {
    if (!selectedPath) return;
    setRestoreBusy(true);
    setPanelError('');
    try {
      await apiPost(`${API}/repositories/${repoId}/conflicts/${encodePath(selectedPath)}/unresolve`, {});
      notify(`已将「${selectedPath}」还原为冲突状态。`);
      setPreviewStrategy('');
      await onRefresh();
    } catch (exc) {
      setPanelError(errorMessage(exc));
    } finally {
      setRestoreBusy(false);
    }
  }

  async function operationAction(action: 'continue' | 'skip' | 'abort') {
    setBusy(true);
    setError('');
    try {
      const result = await apiPost<OperationResult>(`${API}/repositories/${repoId}/operations/${action}`, {});
      await onRefresh();
      if (action === 'continue') {
        notify(result.status === 'paused' || result.operation?.inProgress ? '已继续，仍有待处理提交或冲突，请继续解决。' : '已继续并完成操作。');
      } else if (action === 'skip') {
        notify(result.status === 'paused' || result.operation?.inProgress ? '已跳过当前提交，请继续处理后续提交。' : '已跳过当前步骤。');
      } else {
        notify('已中止当前操作。');
      }
      if (result.status === 'done' || result.status === 'completed' || action === 'abort') onClose();
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setBusy(false);
    }
  }

  function goStep(nextIndex: number) {
    if (nextIndex < 0 || nextIndex >= steps.length || nextIndex === activeIndex) return;
    setViewIndex(nextIndex);
    setSelectedPath('');
    setPanelError('');
    setPreviewStrategy('');
    setError('');
  }

  const allResolved = conflicts.length === 0;
  const opLabel = operationKindLabel(operation.kind);
  const barColor: 'red' | 'yellow' | 'green' = viewedIsConflictStep
    ? conflicts.length > 0
      ? 'red'
      : viewedHadResolvedConflicts
        ? 'yellow'
        : 'green'
    : viewedHadResolvedConflicts
      ? 'yellow'
      : 'green';
  const barStateText = barColor === 'red' ? '有冲突未解决' : barColor === 'yellow' ? '有冲突已解决' : '无冲突';
  const listColor = viewedIsConflictStep
    ? conflicts.length > 0
      ? 'red'
      : resolvedFiles.length > 0
        ? 'yellow'
        : 'green'
    : viewedHadResolvedConflicts
      ? 'yellow'
      : 'green';
  const progressPercent = steps.length > 0
    ? Math.min(100, Math.round(((activeIndex + 1) / steps.length) * 100))
    : cherry && cherry.selectedCount > 0
      ? Math.min(100, Math.round((cherry.handledCount / cherry.selectedCount) * 100))
      : 0;
  const progressText = cherry
    ? viewedStep
      ? viewedStep.status === 'conflict' || viewedStep.status === 'resolved'
        ? viewedStep.phase === 'replay'
          ? `正在重放后续提交 ${activeIndex + 1}/${steps.length} · ${viewedStep.sha.slice(0, 10)}`
          : `正在应用选中提交 ${activeIndex + 1}/${steps.length} · ${viewedStep.sha.slice(0, 10)}`
        : viewedStep.phase === 'replay'
          ? `查看后续提交 ${activeIndex + 1}/${steps.length} · ${viewedStep.sha.slice(0, 10)}`
          : `查看提交 ${activeIndex + 1}/${steps.length} · ${viewedStep.sha.slice(0, 10)}`
      : cherry.phase === 'replay'
        ? `正在重放后续提交（共 ${cherry.descendantCount} 个）`
        : `正在应用选中提交 ${cherry.currentStep}/${cherry.selectedCount}${cherry.currentCommitSha ? ` · ${cherry.currentCommitSha.slice(0, 10)}` : ''}`
    : '';
  const previewLabel = previewStrategy === 'ours' ? '采用我方' : previewStrategy === 'theirs' ? '采用对方' : '采用双方';

  return (
    <Modal
      title={`解决冲突 · ${opLabel}`}
      eyebrow="CONFLICT RESOLUTION"
      size="diff"
      onClose={onClose}
      footer={
        <>
          <button className="gt-btn gt-btn-ghost" type="button" disabled={busy} onClick={() => void operationAction('abort')}>中止操作</button>
          <button className="gt-btn gt-btn-secondary" type="button" disabled={busy || allResolved} onClick={() => void operationAction('skip')}>跳过</button>
          <span className="gt-flex-grow" />
          <button
            className="gt-btn gt-btn-primary"
            type="button"
            disabled={busy || !allResolved}
            onClick={() => void operationAction('continue')}
          >
            <CheckCircle2 size={15} />继续
          </button>
        </>
      }
    >
      <div className="gt-conflict-modal">
      {error && <div className="gt-alert error" role="alert">{error}</div>}
      {cherry && (
        <div className={`gt-conflict-progress is-${barColor}`} role="status">
          <div className="gt-conflict-progress-head">
            <strong>{opLabel}</strong>
            <span>{progressText}</span>
            <span className={`gt-cp-state-badge is-${barColor}`}>{barStateText}</span>
          </div>
          {steps.length > 0 ? (
            <div className="gt-cp-progress-segments" role="group" aria-label="提交进度，可点击跳转">
              {steps.map((step, index) => {
                const stepHadResolved = (step.resolvedConflictFiles?.length || 0) > 0;
                const tone =
                  step.status === 'conflict'
                    ? 'red'
                    : step.status === 'resolved' || stepHadResolved
                      ? 'yellow'
                      : 'green';
                const statusLabel =
                  step.status === 'conflict'
                    ? '有冲突未解决'
                    : step.status === 'resolved' || stepHadResolved
                      ? '有冲突已解决'
                      : step.status === 'done'
                        ? '已完成'
                        : '无冲突';
                return (
                  <button
                    type="button"
                    key={`${step.sha}-${index}`}
                    className={`gt-cp-progress-segment is-${tone}${index === activeIndex ? ' is-active' : ''}`}
                    title={`${index + 1}/${steps.length} · ${step.shortSha} · ${step.subject || '提交'} · ${statusLabel}`}
                    aria-label={`跳转到第 ${index + 1} 个提交 ${step.shortSha}，${statusLabel}`}
                    onClick={() => goStep(index)}
                  />
                );
              })}
            </div>
          ) : (
            <span className={`gt-cp-progress-bar is-${barColor}`}>
              <span style={{ width: `${progressPercent}%` }} />
            </span>
          )}
        </div>
      )}
      {isCherry && steps.length > 0 && viewedStep && (
        <div className="gt-cp-step-nav">
          <button
            className="gt-btn gt-btn-secondary gt-btn-sm"
            type="button"
            disabled={activeIndex <= 0}
            onClick={() => goStep(activeIndex - 1)}
          >
            <ChevronLeft size={14} />上一提交
          </button>
          <div className="gt-cp-step-info">
            <strong title={viewedStep.subject}>{viewedStep.subject || viewedStep.shortSha}</strong>
            <small>
              <code>{viewedStep.shortSha}</code> · {viewedStep.author} · {formatDate(viewedStep.date)}
            </small>
          </div>
          <button
            className="gt-btn gt-btn-secondary gt-btn-sm"
            type="button"
            disabled={activeIndex >= steps.length - 1}
            onClick={() => goStep(activeIndex + 1)}
          >
            下一提交<ChevronRight size={14} />
          </button>
        </div>
      )}
      {!isCherry && allResolved ? (
        <div className="gt-alert success" role="status">
          <CheckCircle2 size={16} />所有冲突文件已标记为已解决，可以点击「继续」完成当前{opLabel}步骤。
        </div>
      ) : (
        <div className="gt-conflict-layout">
          <aside className="gt-conflict-list">
            <p className={`gt-cp-file-count is-${isCherry ? listColor : 'red'}`}>
              {isCherry && viewedStep && !viewedIsConflictStep ? `变更文件 ${displayFiles.length} 个` : `冲突文件 ${conflicts.length} 个`}
            </p>
            {detailLoading && isCherry && displayFiles.length === 0 ? (
              <Spinner label="正在读取提交文件…" />
            ) : null}
            {!detailLoading || displayFiles.length > 0 ? (
              displayFiles.length === 0 ? (
                <div className="gt-picker-empty">该提交没有文件变更</div>
              ) : (
                displayFiles.map((file) => (
                  <button
                    type="button"
                    key={file.path}
                    className={`gt-conflict-file tone-${file.tone}${file.path === selectedPath ? ' is-active' : ''}`}
                    onClick={() => setSelectedPath(file.path)}
                    title={file.path}
                  >
                    <span className="gt-cp-file-dot" />
                    <span className="gt-cp-file-path">{file.path}</span>
                    <span className={`gt-cp-file-tag is-${file.tone}`}>
                      {file.tone === 'red' ? '未解决' : file.tone === 'yellow' ? '已解决' : '无冲突'}
                    </span>
                  </button>
                ))
              )
            ) : null}
          </aside>
          <section className="gt-conflict-panel">
            {detailError && <div className="gt-alert error" role="alert">{detailError}</div>}
            {panelError && <div className="gt-alert error" role="alert">{panelError}</div>}
            {selectedTone === 'red' ? (
              <>
                <div className="gt-conflict-toolbar">
                  <strong title={selectedPath}>{selectedPath}</strong>
                  <div className="gt-row-actions">
                    <button
                      className="gt-btn gt-btn-secondary gt-btn-sm"
                      type="button"
                      disabled={busy || loading || previewBusy}
                      onClick={() => void previewResolution('ours')}
                    >
                      采用我方
                    </button>
                    <button
                      className="gt-btn gt-btn-secondary gt-btn-sm"
                      type="button"
                      disabled={busy || loading || previewBusy}
                      onClick={() => void previewResolution('theirs')}
                    >
                      采用对方
                    </button>
                    <button
                      className="gt-btn gt-btn-secondary gt-btn-sm"
                      type="button"
                      disabled={busy || loading || previewBusy}
                      onClick={() => void previewResolution('both')}
                    >
                      采用双方
                    </button>
                    <button
                      className="gt-btn gt-btn-secondary gt-btn-sm"
                      type="button"
                      disabled={busy || loading || previewBusy}
                      onClick={() => void restoreConflictContent()}
                    >
                      还原
                    </button>
                  </div>
                </div>
                {previewStrategy && (
                  <div className="gt-cp-preview-note">
                    当前为「{previewLabel}」预览，尚未标记为已解决；可继续编辑后点击下方按钮保存。
                  </div>
                )}
                {loading ? (
                  <Spinner label="正在读取冲突内容…" />
                ) : (
                  <>
                    <div className="gt-cp-editor-field">
                      <div className="gt-cp-editor-head">
                        <span>
                          {structuredActive
                            ? '冲突内容（逐个冲突点选择解决方式）'
                            : previewStrategy
                              ? `${previewLabel}预览内容（可编辑）`
                              : '冲突内容（可手动编辑，保存前需清理冲突标记）'}
                        </span>
                        {(structuredActive || manualMode) && (
                          <button
                            className="gt-btn gt-btn-secondary gt-btn-sm"
                            type="button"
                            disabled={busy || loading || previewBusy}
                            onClick={toggleManualMode}
                          >
                            {structuredActive ? '手动编辑' : '冲突视图'}
                          </button>
                        )}
                      </div>
                      {structuredActive ? (
                        <div className="gt-cp-conflict-editor">
                          <ConflictStructuredView
                            parts={structuredParts}
                            choices={conflictChoices}
                            customTexts={conflictCustomTexts}
                            onChoose={chooseConflictPoint}
                            onCustom={chooseCustomConflict}
                            onCustomText={updateCustomConflictText}
                            onReset={resetConflictPoint}
                          />
                        </div>
                      ) : (
                        <div className="gt-cp-editor">
                          <div className="gt-cp-editor-gutter" aria-hidden="true">
                            {Array.from({ length: Math.max(1, content.split('\n').length) }, (_, index) => (
                              <div key={index}>{index + 1}</div>
                            ))}
                          </div>
                          <textarea
                            className="gt-cp-editor-textarea"
                            spellCheck={false}
                            value={content}
                            onChange={(event) => setContent(event.target.value)}
                            onScroll={(event) => {
                              const gutter = event.currentTarget.previousElementSibling;
                              if (gutter instanceof HTMLElement) gutter.scrollTop = event.currentTarget.scrollTop;
                            }}
                          />
                        </div>
                      )}
                    </div>
                    <div className="gt-conflict-footer">
                      {structuredActive && unresolvedBlockCount > 0 && (
                        <span className="gt-muted-note">还有 {unresolvedBlockCount} 个冲突点未选择解决方式</span>
                      )}
                      <span className="gt-flex-grow" />
                      <button
                        className="gt-btn gt-btn-primary"
                        type="button"
                        disabled={busy || loading || previewBusy || (structuredActive && unresolvedBlockCount > 0)}
                        onClick={() => void resolveSelected()}
                      >
                        保存并标记为已解决
                      </button>
                    </div>
                  </>
                )}
              </>
            ) : selectedTone === 'yellow' ? (
              <>
                <div className="gt-conflict-toolbar">
                  <strong title={selectedPath}>{selectedPath}</strong>
                  <div className="gt-row-actions">
                    <span className="gt-cp-file-tag is-yellow">已解决</span>
                    {viewedIsConflictStep && resolvedFiles.includes(selectedPath) && (
                      <button
                        className="gt-btn gt-btn-secondary gt-btn-sm"
                        type="button"
                        disabled={restoreBusy || busy || loading}
                        onClick={() => void unresolveSelected()}
                      >
                        还原为冲突
                      </button>
                    )}
                  </div>
                </div>
                {loading ? (
                  <Spinner label="正在读取已解决内容…" />
                ) : (
                  <ResolvedFilePreview content={content || ''} ranges={resolvedRanges} />
                )}
              </>
            ) : selectedTone === 'green' ? (
              <>
                <div className="gt-conflict-toolbar">
                  <strong title={selectedPath}>{selectedPath}</strong>
                  <span className="gt-cp-file-tag is-green">无冲突</span>
                </div>
                {diffLoading ? (
                  <Spinner label="正在读取提交差异…" />
                ) : (
                  <DiffPreview diff={fileDiff || '没有可显示的差异'} />
                )}
              </>
            ) : detailLoading ? (
              <Spinner label="正在读取提交信息…" />
            ) : (
              <div className="gt-picker-empty">请选择左侧文件查看修改内容</div>
            )}
          </section>
        </div>
      )}
      </div>
    </Modal>
  );
}
