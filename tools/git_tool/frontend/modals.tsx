import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, CheckCircle2, CloudDownload, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';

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
import { API, encodePath, errorMessage, formatDate } from './utils';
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

  async function addRemote(event: React.FormEvent) {
    event.preventDefault();
    if (!newRemoteName.trim() || !newRemoteUrl.trim()) return;
    setRemoteBusy(true);
    try {
      const result = await apiPost<{ remotes: Remote[] }>(`${API}/repositories/${repo.id}/remotes`, {
        name: newRemoteName.trim(),
        url: newRemoteUrl.trim(),
      });
      applyRemotes(result.remotes);
      setNewRemoteName('');
      setNewRemoteUrl('');
      notify('已添加远端。');
    } catch (exc) {
      notify(errorMessage(exc), true);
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
      onClose={onClose}
      footer={
        <>
          <button className="gt-btn gt-btn-ghost" type="button" onClick={onClose}>取消</button>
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
        </header>
        {remoteError && <div className="gt-alert error" role="alert">{remoteError}</div>}
        {remotesLoading ? (
          <Spinner label="正在加载远端…" />
        ) : remotes.length === 0 ? (
          <div className="gt-ref-empty">还没有远端，在下方添加一个 SSH 远端地址。</div>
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
        <form className="gt-remote-add-form" onSubmit={addRemote}>
          <div className="gt-form-grid">
            <label className="gt-field">
              <span>远端名称</span>
              <input className="gt-input" value={newRemoteName} placeholder="origin" onChange={(event) => setNewRemoteName(event.target.value)} />
            </label>
            <label className="gt-field">
              <span>SSH 地址</span>
              <input className="gt-input" value={newRemoteUrl} placeholder="git@github.com:owner/repo.git" onChange={(event) => setNewRemoteUrl(event.target.value)} />
            </label>
            <div className="gt-full-col gt-form-actions-right">
              <button className="gt-btn gt-btn-secondary" type="submit" disabled={remoteBusy || !newRemoteName.trim() || !newRemoteUrl.trim()}>
                {remoteBusy ? <Loader2 size={14} className="gt-spin" /> : <Plus size={14} />}添加远端
              </button>
            </div>
          </div>
        </form>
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
      notify(pop ? '已 pop stash。' : '已 apply stash。');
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
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" disabled={busy} onClick={() => void apply(item.index, false)}>应用</button>
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" disabled={busy} onClick={() => void apply(item.index, true)}>Pop</button>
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
  const [selectedPath, setSelectedPath] = useState(conflicts[0]?.path || '');
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!conflicts.some((item) => item.path === selectedPath)) {
      setSelectedPath(conflicts[0]?.path || '');
    }
  }, [conflicts, selectedPath]);

  useEffect(() => {
    if (!selectedPath) {
      setContent('');
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    apiGet<{ path: string; content: string; binary: boolean }>(
      `${API}/repositories/${repoId}/conflicts/${encodePath(selectedPath)}`,
    )
      .then((result) => {
        if (!cancelled) setContent(result.content);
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
  }, [repoId, selectedPath]);

  async function resolve(strategy: 'ours' | 'theirs' | 'both' | 'manual') {
    if (!selectedPath) return;
    setBusy(true);
    setError('');
    try {
      await apiPost(`${API}/repositories/${repoId}/conflicts/${encodePath(selectedPath)}/resolve`, {
        strategy,
        content: strategy === 'manual' ? content : '',
      });
      notify(`已${strategy === 'manual' ? '保存并标记' : `采用 ${strategy} 并标记`}「${selectedPath}」为已解决。`);
      await onRefresh();
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setBusy(false);
    }
  }

  async function operationAction(action: 'continue' | 'skip' | 'abort') {
    setBusy(true);
    setError('');
    try {
      const result = await apiPost<OperationResult>(`${API}/repositories/${repoId}/operations/${action}`, {});
      await onRefresh();
      notify(action === 'continue' ? '已继续并完成操作。' : action === 'skip' ? '已跳过当前步骤。' : '已中止当前操作。');
      if (result.status === 'done' || action === 'abort') onClose();
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setBusy(false);
    }
  }

  const allResolved = conflicts.length === 0;

  return (
    <Modal
      title={`解决冲突 · ${operation.kind === 'commit-edit' ? '历史提交修改' : operation.kind}`}
      eyebrow="CONFLICT RESOLUTION"
      size="wide"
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
      {error && <div className="gt-alert error" role="alert">{error}</div>}
      {allResolved ? (
        <div className="gt-alert success" role="status">
          <CheckCircle2 size={16} />所有冲突文件已标记为已解决，可以点击「继续」完成{operation.kind === 'commit-edit' ? '历史提交修改重放' : operation.kind}。
        </div>
      ) : (
        <div className="gt-conflict-layout">
          <aside className="gt-conflict-list">
            <p className="gt-muted-note">冲突文件 {conflicts.length} 个</p>
            {conflicts.map((item) => (
              <button
                type="button"
                key={item.path}
                className={`gt-conflict-file${item.path === selectedPath ? ' is-active' : ''}`}
                onClick={() => setSelectedPath(item.path)}
                title={item.path}
              >
                {item.path}
              </button>
            ))}
          </aside>
          <section className="gt-conflict-panel">
            <div className="gt-conflict-toolbar">
              <strong title={selectedPath}>{selectedPath}</strong>
              <div className="gt-row-actions">
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" disabled={busy || loading} onClick={() => void resolve('ours')}>采用我方</button>
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" disabled={busy || loading} onClick={() => void resolve('theirs')}>采用对方</button>
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" disabled={busy || loading} onClick={() => void resolve('both')}>采用双方</button>
              </div>
            </div>
            {loading ? (
              <Spinner label="正在读取冲突内容…" />
            ) : (
              <>
                <label className="gt-field">
                  <span>冲突内容（可手动编辑，保存前需清理冲突标记）</span>
                  <textarea
                    className="gt-input gt-code-area"
                    rows={16}
                    value={content}
                    onChange={(event) => setContent(event.target.value)}
                  />
                </label>
                <div className="gt-conflict-footer">
                  <button className="gt-btn gt-btn-primary" type="button" disabled={busy || loading} onClick={() => void resolve('manual')}>
                    保存并标记为已解决
                  </button>
                </div>
              </>
            )}
          </section>
        </div>
      )}
    </Modal>
  );
}
