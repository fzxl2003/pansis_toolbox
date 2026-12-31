import './style.css';
import { useEffect, useRef, useState } from 'react';
import { FolderGit2, KeyRound, Loader2, Plus, RefreshCw, Settings, Trash2, Upload } from 'lucide-react';

import { apiDelete, apiGet, apiPost, apiPut } from '../../../frontend/src/api/client';
import { fetchMe, type AuthState } from '../../../frontend/src/api/auth';
import { fetchGithubKeys, type GithubKey } from '../../../frontend/src/api/settings';
import { LoginPanel } from '../../../frontend/src/components/LoginPanel';
import type { Notice, Repo, Server } from './types';
import { API, errorMessage, formatDate } from './utils';
import { ConfirmModal, EmptyBlock, NoticeBar, Spinner } from './ui';
import { RepoFormModal, SettingsModal } from './modals';
import { RepoWorkspace } from './Workspace';

export default function GitToolView() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [authError, setAuthError] = useState('');

  useEffect(() => {
    fetchMe()
      .then(setAuth)
      .catch((exc) => setAuthError(errorMessage(exc)));
  }, []);

  if (!auth) {
    return (
      <section className="git-tool gt-root">
        <header className="gt-header">
          <div>
            <p className="gt-eyebrow">GIT WORKSPACE</p>
            <h1>Git 工作台</h1>
            <p>通过 SSH 管理服务器上的 Git 仓库，查看变更、提交代码并同步远端。</p>
          </div>
        </header>
        {authError ? <div className="gt-alert error" role="alert">{authError}</div> : <Spinner label="正在检查登录状态…" />}
      </section>
    );
  }

  if (!auth.authenticated) {
    return (
      <section className="git-tool gt-root">
        <header className="gt-header">
          <div>
            <p className="gt-eyebrow">GIT WORKSPACE</p>
            <h1>Git 工作台</h1>
            <p>通过 SSH 管理服务器上的 Git 仓库，查看变更、提交代码并同步远端。</p>
          </div>
        </header>
        <LoginPanel />
      </section>
    );
  }

  return <GitWorkspace />;
}

function GitWorkspace() {
  const [repos, setRepos] = useState<Repo[]>([]);
  const [servers, setServers] = useState<Server[]>([]);
  const [keys, setKeys] = useState<GithubKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [repoModal, setRepoModal] = useState<'add' | 'clone' | null>(null);
  const [settingsRepo, setSettingsRepo] = useState<Repo | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Repo | null>(null);
  const [deleteOnServer, setDeleteOnServer] = useState(false);
  const [busy, setBusy] = useState(false);
  const noticeTimer = useRef<number | null>(null);

  function notify(text: string, isError = false) {
    setNotice({ kind: isError ? 'error' : 'success', text });
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 5000);
  }

  useEffect(() => {
    return () => {
      if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    };
  }, []);

  async function bootstrap() {
    setLoading(true);
    setError('');
    try {
      const [repoResult, serverResult, keyResult, prefResult] = await Promise.all([
        apiGet<{ repositories: Repo[] }>(`${API}/repositories`),
        apiGet<{ servers: Server[] }>(`${API}/servers`),
        fetchGithubKeys(),
        apiGet<{ preferences: Record<string, string> }>(`${API}/preferences`),
      ]);
      setRepos(repoResult.repositories);
      setServers(serverResult.servers);
      setKeys(keyResult.keys);
      const last = prefResult.preferences.lastRepoId || '';
      if (last && repoResult.repositories.some((item) => item.id === last)) {
        setSelectedId(last);
      }
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void bootstrap();
  }, []);

  function openRepo(repoId: string) {
    setSelectedId(repoId);
    void apiPut(`${API}/preferences`, { lastRepoId: repoId }).catch(() => undefined);
  }

  function backToList() {
    setSelectedId(null);
  }

  async function deleteRepo(repo: Repo) {
    setBusy(true);
    try {
      await apiDelete(`${API}/repositories/${repo.id}`, {
        deleteOnServer,
        confirmed: deleteOnServer,
      });
      setRepos((items) => items.filter((item) => item.id !== repo.id));
      notify(deleteOnServer ? `已移除仓库「${repo.name}」并删除服务器上的仓库目录。` : `已移除仓库「${repo.name}」的注册记录。`);
      if (selectedId === repo.id) setSelectedId(null);
      setDeleteTarget(null);
      setDeleteOnServer(false);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  const selectedRepo = repos.find((item) => item.id === selectedId) || null;

  return (
    <section className="git-tool gt-root">
      {!selectedRepo && (
        <header className="gt-header">
          <div>
            <p className="gt-eyebrow">GIT WORKSPACE</p>
            <h1>Git 工作台</h1>
            <p>通过 SSH 管理服务器上的 Git 仓库，查看变更、提交代码并同步远端。</p>
          </div>
          <div className="gt-header-actions">
            <button className="gt-btn gt-btn-secondary" type="button" onClick={() => void bootstrap()} disabled={loading}>
              <RefreshCw size={15} className={loading ? 'gt-spin' : ''} />刷新
            </button>
            <button className="gt-btn gt-btn-secondary" type="button" onClick={() => setRepoModal('clone')}>
              <Upload size={15} />克隆仓库
            </button>
            <button className="gt-btn gt-btn-primary" type="button" onClick={() => setRepoModal('add')}>
              <Plus size={15} />添加仓库
            </button>
          </div>
        </header>
      )}

      {notice && <NoticeBar notice={notice} onClose={() => setNotice(null)} />}

      {selectedRepo ? (
        <RepoWorkspace
          key={selectedRepo.id}
          repo={selectedRepo}
          servers={servers}
          keys={keys}
          onRepoUpdated={(updated) => {
            setRepos((items) => items.map((item) => (item.id === updated.id ? updated : item)));
            setSettingsRepo(null);
          }}
          onBack={backToList}
          notify={notify}
        />
      ) : (
        <section className="gt-panel">
          <header className="gt-panel-head">
            <div>
              <h2>已注册仓库</h2>
              <p>{repos.length} 个仓库 · {servers.length} 台可用 SSH 服务器</p>
            </div>
          </header>
          {error && (
            <div className="gt-alert error gt-panel-pad" role="alert">
              {error}
              <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => void bootstrap()}>重试</button>
            </div>
          )}
          {loading ? (
            <div className="gt-loading"><Loader2 size={18} className="gt-spin" />正在加载仓库列表…</div>
          ) : repos.length === 0 ? (
            <EmptyBlock
              icon={<FolderGit2 size={30} />}
              title="还没有注册仓库"
              description={servers.length === 0
                ? '请先在平台设置中添加并授权 SSH 服务器，然后回到这里添加服务器上的 Git 仓库。'
                : '添加服务器上已有的 Git 仓库，或从远端克隆一个新仓库。'}
              action={
                <div className="gt-row-actions">
                  <button className="gt-btn gt-btn-secondary" type="button" onClick={() => setRepoModal('clone')}>克隆仓库</button>
                  <button className="gt-btn gt-btn-primary" type="button" onClick={() => setRepoModal('add')}>
                    <Plus size={14} />添加仓库
                  </button>
                </div>
              }
            />
          ) : (
            <div className="gt-table-wrap">
              <table className="gt-table">
                <thead>
                  <tr>
                    <th>仓库</th>
                    <th>服务器</th>
                    <th>服务器路径</th>
                    <th>默认分支 / 策略</th>
                    <th>Deploy Key</th>
                    <th>更新时间</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {repos.map((repo) => {
                    const key = keys.find((item) => item.id === repo.deployKeyId);
                    return (
                      <tr key={repo.id}>
                        <td>
                          <button className="gt-link-btn gt-repo-link" type="button" onClick={() => openRepo(repo.id)}>
                            {repo.name}
                          </button>
                        </td>
                        <td>{repo.serverName || repo.serverId}</td>
                        <td className="gt-repo-path" title={repo.repoPath}><code>{repo.repoPath}</code></td>
                        <td>
                          <code>{repo.defaultBranch || '自动'}</code>
                          <small className="gt-block-note">{repo.syncStrategy}</small>
                        </td>
                        <td>
                          {key ? (
                            <span className="gt-key-tag"><KeyRound size={12} />{key.name}</span>
                          ) : (
                            <span className="gt-muted-note">未关联</span>
                          )}
                        </td>
                        <td className="gt-cell-nowrap">{formatDate(repo.updatedAt)}</td>
                        <td>
                          <div className="gt-row-actions">
                            <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => openRepo(repo.id)}>打开</button>
                            <button className="gt-icon-btn" type="button" aria-label={`设置 ${repo.name}`} title="仓库设置" onClick={() => setSettingsRepo(repo)}>
                              <Settings size={15} />
                            </button>
                            <button className="gt-icon-btn gt-danger" type="button" aria-label={`移除仓库 ${repo.name}`} title="移除仓库" onClick={() => { setDeleteTarget(repo); setDeleteOnServer(false); }}>
                              <Trash2 size={15} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {repoModal && (
        <RepoFormModal
          mode={repoModal}
          servers={servers}
          keys={keys}
          onClose={() => setRepoModal(null)}
          onSaved={(repo) => {
            setRepos((items) => [repo, ...items.filter((item) => item.id !== repo.id)]);
            openRepo(repo.id);
          }}
          notify={notify}
        />
      )}

      {settingsRepo && (
        <SettingsModal
          repo={settingsRepo}
          keys={keys}
          onClose={() => setSettingsRepo(null)}
          onSaved={(updated) => {
            setRepos((items) => items.map((item) => (item.id === updated.id ? updated : item)));
            setSettingsRepo(null);
          }}
          notify={notify}
        />
      )}

      {deleteTarget && (
        <ConfirmModal
          title="移除仓库"
          description="默认只移除本平台中的仓库注册记录，不会触碰服务器上的代码。勾选下方选项将同时删除服务器上的仓库目录，该操作不可恢复。"
          target={`${deleteTarget.serverName || deleteTarget.serverId} : ${deleteTarget.repoPath}`}
          confirmLabel={deleteOnServer ? '删除服务器仓库目录' : '移除注册记录'}
          busy={busy}
          onClose={() => { setDeleteTarget(null); setDeleteOnServer(false); }}
          onConfirm={() => void deleteRepo(deleteTarget)}
        >
          <label className="gt-check gt-danger-check">
            <input type="checkbox" checked={deleteOnServer} onChange={(event) => setDeleteOnServer(event.target.checked)} />
            <span>同时删除服务器上的仓库目录（rm -rf，不可恢复）</span>
          </label>
        </ConfirmModal>
      )}
    </section>
  );
}
