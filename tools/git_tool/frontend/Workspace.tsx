import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  GitBranch,
  Loader2,
  RefreshCw,
  Settings,
  SlidersHorizontal,
} from 'lucide-react';

import { apiGet } from '../../../frontend/src/api/client';
import type { GithubKey } from '../../../frontend/src/api/settings';
import type { Overview, Repo, Server, TabKey } from './types';
import { API, errorMessage, formatDate, statusKind } from './utils';
import { ConflictsModal, SettingsModal } from './modals';
import { ChangesTab } from './ChangesTab';
import { HistoryTab } from './HistoryTab';
import { BranchesTab } from './BranchesTab';
import { FilesTab } from './FilesTab';
import { RemotesTab } from './RemotesTab';
import { LogsTab } from './LogsTab';

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'changes', label: '变更' },
  { key: 'history', label: '历史' },
  { key: 'branches', label: '分支与标签' },
  { key: 'files', label: '文件' },
  { key: 'remotes', label: '远端同步' },
  { key: 'logs', label: '操作记录' },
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

  return (
    <div className="gt-workspace">
      <header className="gt-repo-header">
        <div className="gt-repo-title">
          <button className="gt-btn gt-btn-ghost gt-btn-sm" type="button" onClick={onBack}>
            <ArrowLeft size={14} />仓库列表
          </button>
          <div className="gt-repo-heading">
            <div>
              <h1>{overview.repository.name}</h1>
              <p title={overview.repository.repoPath}>
                {overview.repository.serverName || overview.repository.serverId} · <code>{overview.repository.repoPath}</code>
              </p>
            </div>
            <div className="gt-repo-badges">
              <span className="gt-badge gt-badge-working">
                <GitBranch size={12} />{status.detached ? 'detached HEAD' : status.branch || '—'}
              </span>
              <span className={`gt-badge gt-badge-${badge.kind}`}>{badge.label}</span>
              {status.upstream && (
                <span className="gt-badge gt-badge-neutral">↑{status.ahead} ↓{status.behind} · {status.upstream}</span>
              )}
            </div>
          </div>
        </div>
        <div className="gt-repo-actions">
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => void loadOverview()}>
            <RefreshCw size={14} className={loading ? 'gt-spin' : ''} />刷新
          </button>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setSettingsOpen(true)}>
            <Settings size={14} />仓库设置
          </button>
        </div>
      </header>

      <div className="gt-head-strip">
        <span><SlidersHorizontal size={14} />HEAD</span>
        {head ? (
          <div>
            <code>{head.shortSha}</code>
            <span className="gt-head-subject" title={head.subject}>{head.subject}</span>
            <small>{head.author} · {formatDate(head.date)}</small>
          </div>
        ) : (
          <small>仓库还没有提交</small>
        )}
      </div>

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
            <strong>{operation.kind} 进行中</strong>
            <small>
              {operation.conflictCount > 0
                ? `还有 ${operation.conflictCount} 个冲突文件需要解决`
                : '冲突已全部解决，可以继续完成操作'}
            </small>
          </div>
          <button className="gt-btn gt-btn-primary gt-btn-sm" type="button" onClick={() => setConflictsOpen(true)}>
            打开冲突解决
          </button>
        </div>
      )}

      <nav className="gt-tabs" role="tablist" aria-label="仓库功能">
        {TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            className={tab === item.key ? 'is-active' : ''}
            onClick={() => setTab(item.key)}
          >
            {item.label}
            {item.key === 'changes' && status.files.length > 0 && <span>{status.files.length}</span>}
            {item.key === 'logs' && operation.inProgress && <span>!</span>}
          </button>
        ))}
      </nav>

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
        {tab === 'history' && (
          <HistoryTab
            repoId={repo.id}
            onRefresh={loadOverview}
            onOpenConflicts={() => setConflictsOpen(true)}
            notify={notify}
          />
        )}
        {tab === 'branches' && (
          <BranchesTab
            repoId={repo.id}
            onRefresh={loadOverview}
            onOpenConflicts={() => setConflictsOpen(true)}
            notify={notify}
          />
        )}
        {tab === 'files' && (
          <FilesTab repoId={repo.id} onRefresh={loadOverview} notify={notify} />
        )}
        {tab === 'remotes' && (
          <RemotesTab
            repoId={repo.id}
            status={status}
            onRefresh={loadOverview}
            onOpenConflicts={() => setConflictsOpen(true)}
            notify={notify}
          />
        )}
        {tab === 'logs' && <LogsTab repoId={repo.id} />}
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
    </div>
  );
}
