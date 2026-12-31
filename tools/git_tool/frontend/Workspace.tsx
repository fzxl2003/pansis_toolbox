import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Clock3,
  GitBranch,
  Loader2,
  RefreshCw,
  Settings,
  Tag,
} from 'lucide-react';

import { apiGet } from '../../../frontend/src/api/client';
import type { GithubKey } from '../../../frontend/src/api/settings';
import type { Overview, Repo, Server, TabKey } from './types';
import { API, errorMessage, formatDate, operationKindLabel, statusKind } from './utils';
import { ConflictsModal, SettingsModal } from './modals';
import { ChangesTab } from './ChangesTab';
import { BranchesHub } from './BranchesHub';
import { BranchManagerModal, type BranchManagerMode } from './BranchManagerModal';
import { FilesTab } from './FilesTab';
import { TerminalTab } from './TerminalTab';
import { LogsTab } from './LogsTab';
import { ConfirmModal, Modal } from './ui';

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'changes', label: '变更' },
  { key: 'branches', label: '分支' },
  { key: 'files', label: '文件' },
  { key: 'terminal', label: '终端' },
];

export function RepoWorkspace({
  repo,
  servers,
  keys,
  onRepoUpdated,
  onBack,
  notify,
}: {
  repo: Repo;
  servers: Server[];
  keys: GithubKey[];
  onRepoUpdated: (repo: Repo) => void;
  onBack: () => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<TabKey>('changes');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [conflictsOpen, setConflictsOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [managerMode, setManagerMode] = useState<BranchManagerMode | null>(null);
  const [manageVersion, setManageVersion] = useState(0);
  const [filesDirty, setFilesDirty] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<null | { kind: 'tab'; tab: TabKey } | { kind: 'back' }>(null);

  const loadOverview = useCallback(async () => {
    try {
      const result = await apiGet<Overview>(`${API}/repositories/${repo.id}/overview`);
      setOverview(result);
      setError('');
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setLoading(false);
    }
  }, [repo.id]);

  useEffect(() => {
    setLoading(true);
    setOverview(null);
    setTab('changes');
    setConflictsOpen(false);
    setLogsOpen(false);
    setManagerMode(null);
    setFilesDirty(false);
    setPendingLeave(null);
    void loadOverview();
  }, [repo.id, loadOverview]);

  if (loading && !overview) {
    return (
      <div className="gt-panel">
        <div className="gt-loading"><Loader2 size={18} className="gt-spin" />正在读取仓库状态…</div>
      </div>
    );
  }

  if (error && !overview) {
    return (
      <div className="gt-panel gt-panel-pad">
        <div className="gt-alert error" role="alert">{error}</div>
        <div className="gt-row-actions">
          <button className="gt-btn gt-btn-secondary" type="button" onClick={() => void loadOverview()}>
            <RefreshCw size={14} />重试
          </button>
          <button className="gt-btn gt-btn-ghost" type="button" onClick={onBack}>
            <ArrowLeft size={14} />返回仓库列表
          </button>
        </div>
      </div>
    );
  }

  if (!overview) return null;
  const { status, operation, head } = overview;
  const badge = statusKind(status, operation);

  function handleTabChange(next: TabKey) {
    if (next === tab) return;
    if (tab === 'files' && filesDirty) {
      setPendingLeave({ kind: 'tab', tab: next });
      return;
    }
    setTab(next);
  }

  function handleBack() {
    if (filesDirty) {
      setPendingLeave({ kind: 'back' });
      return;
    }
    onBack();
  }

  function confirmLeave() {
    const pending = pendingLeave;
    setPendingLeave(null);
    setFilesDirty(false);
    if (!pending) return;
    if (pending.kind === 'tab') setTab(pending.tab);
    else onBack();
  }

  return (
    <div className="gt-workspace">
      <header className="gt-repo-header">
        <div className="gt-repo-title">
          <button
            className="gt-icon-btn gt-back-icon"
            type="button"
            aria-label="返回仓库列表"
            title="返回仓库列表"
            onClick={handleBack}
          >
            <ArrowLeft size={17} />
          </button>
          <div className="gt-repo-heading">
            <h1>{overview.repository.name}</h1>
            <p title={overview.repository.repoPath}>
              {overview.repository.serverName || overview.repository.serverId} · <code>{overview.repository.repoPath}</code>
            </p>
          </div>
        </div>
        <div className="gt-repo-actions">
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => void loadOverview()}>
            <RefreshCw size={14} className={loading ? 'gt-spin' : ''} />刷新
          </button>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setLogsOpen(true)}>
            <Clock3 size={14} />操作记录
          </button>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setManagerMode('create')}>
            <GitBranch size={14} />创建分支
          </button>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setManagerMode('branches')}>
            <GitBranch size={14} />分支管理
          </button>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setManagerMode('tags')}>
            <Tag size={14} />标签管理
          </button>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setSettingsOpen(true)}>
            <Settings size={14} />仓库设置
          </button>
        </div>
      </header>

      {error && (
        <div className="gt-alert error" role="alert">
          <AlertTriangle size={15} />
          <span>{error}（已保留上次加载的数据）</span>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => void loadOverview()}>重试</button>
        </div>
      )}

      {operation.inProgress && (
        <div className="gt-operation-banner" role="status">
          <span className="gt-operation-icon"><AlertTriangle size={17} /></span>
          <div>
            <strong>{operationKindLabel(operation.kind)} 进行中</strong>
            <small>
              {operation.conflictCount > 0
                ? `还有 ${operation.conflictCount} 个冲突文件需要解决`
                : '冲突已全部解决，可以继续完成操作'}
              {operation.kind === 'cherry-pick' && operation.cherryPick
                ? operation.cherryPick.phase === 'replay'
                  ? ` · 正在重放后续提交（${operation.cherryPick.descendantCount} 个）`
                  : ` · 选中提交进度 ${operation.cherryPick.currentStep}/${operation.cherryPick.selectedCount}`
                : ''}
            </small>
          </div>
          <button className="gt-btn gt-btn-primary gt-btn-sm" type="button" onClick={() => setConflictsOpen(true)}>
            打开冲突解决
          </button>
        </div>
      )}

      <div className="gt-workspace-navbar">
        <nav className="gt-tabs" role="tablist" aria-label="仓库功能">
          {TABS.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={tab === item.key}
              className={tab === item.key ? 'is-active' : ''}
              onClick={() => handleTabChange(item.key)}
            >
              {item.label}
              {item.key === 'changes' && status.files.length > 0 && <span>{status.files.length}</span>}
              {item.key === 'branches' && operation.inProgress && <span>!</span>}
            </button>
          ))}
        </nav>
        <div className="gt-nav-meta">
          <div className="gt-nav-branch">
            <span className="gt-badge gt-badge-working">
              <GitBranch size={12} />{status.detached ? 'detached HEAD' : status.branch || '—'}
            </span>
            <span className={`gt-badge gt-badge-${badge.kind}`}>{badge.label}</span>
            {status.upstream && (
              <span className="gt-badge gt-badge-neutral">↑{status.ahead} ↓{status.behind} · {status.upstream}</span>
            )}
          </div>
          {head ? (
            <div className="gt-head-inline" title={`${head.sha} · ${head.subject} · ${head.author}`}>
              <span className="gt-head-label">HEAD</span>
              <code>{head.shortSha}</code>
              <span className="gt-head-inline-subject">{head.subject}</span>
              <small>{formatDate(head.date)}</small>
            </div>
          ) : (
            <span className="gt-head-inline"><small>仓库还没有提交</small></span>
          )}
        </div>
      </div>

      <div className="gt-tab-body">
        {tab === 'changes' && (
          <ChangesTab
            repoId={repo.id}
            status={status}
            operation={operation}
            onRefresh={loadOverview}
            onOpenConflicts={() => setConflictsOpen(true)}
            notify={notify}
          />
        )}
        {tab === 'branches' && (
          <BranchesHub
            repoId={repo.id}
            status={status}
            syncStrategy={overview.repository.syncStrategy}
            reloadToken={manageVersion}
            onRefresh={loadOverview}
            onOpenConflicts={() => setConflictsOpen(true)}
            notify={notify}
          />
        )}
        {tab === 'files' && (
          <FilesTab
            repoId={repo.id}
            onRefresh={loadOverview}
            onOpenConflicts={() => setConflictsOpen(true)}
            notify={notify}
            onDirtyChange={setFilesDirty}
          />
        )}
        {tab === 'terminal' && (
          <TerminalTab
            repoId={repo.id}
            repoPath={overview.repository.repoPath}
            serverName={overview.repository.serverName || overview.repository.serverId}
            notify={notify}
          />
        )}
      </div>

      {settingsOpen && (
        <SettingsModal
          repo={overview.repository}
          keys={keys}
          onClose={() => setSettingsOpen(false)}
          onSaved={(updated) => {
            onRepoUpdated(updated);
            void loadOverview();
          }}
          onRemotesChanged={() => {
            setManageVersion((value) => value + 1);
            void loadOverview();
          }}
          notify={notify}
        />
      )}

      {conflictsOpen && (
        <ConflictsModal
          repoId={repo.id}
          operation={operation}
          onRefresh={loadOverview}
          onClose={() => setConflictsOpen(false)}
          notify={notify}
        />
      )}
      {pendingLeave && (
        <ConfirmModal
          title="存在未提交的草稿修改"
          description="文件页中存在仅保存在当前页面内的草稿修改或未保存编辑，离开后这些内容会丢失。"
          target={pendingLeave.kind === 'tab' ? `切换到「${TABS.find((item) => item.key === pendingLeave.tab)?.label || ''}」` : '返回仓库列表'}
          confirmLabel="放弃修改并离开"
          onClose={() => setPendingLeave(null)}
          onConfirm={confirmLeave}
        />
      )}

      {logsOpen && (
        <Modal title="操作记录" eyebrow="AUDIT LOG" size="wide" onClose={() => setLogsOpen(false)}>
          <LogsTab repoId={repo.id} />
        </Modal>
      )}

      {managerMode && (
        <BranchManagerModal
          repoId={repo.id}
          mode={managerMode}
          head={head}
          onClose={() => setManagerMode(null)}
          onChanged={() => {
            setManageVersion((value) => value + 1);
            void loadOverview();
          }}
          notify={notify}
        />
      )}

    </div>
  );
}
