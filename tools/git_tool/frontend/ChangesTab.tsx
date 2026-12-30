import { useEffect, useRef, useState } from 'react';
import { Check, FilePlus2, Loader2, RefreshCw, RotateCcw, Trash2, Upload } from 'lucide-react';

import { apiGet, apiPost } from '../../../frontend/src/api/client';
import type { OperationState, RepoStatus, StatusFile } from './types';
import { API, errorMessage, fileStatusLabel, shortPath } from './utils';
import { ConfirmModal, DiffView, EmptyBlock, Spinner } from './ui';
import { StashesModal } from './modals';

export function ChangesTab({
  repoId,
  status,
  operation,
  onRefresh,
  onOpenConflicts,
  notify,
}: {
  repoId: string;
  status: RepoStatus;
  operation: OperationState;
  onRefresh: () => Promise<void>;
  onOpenConflicts: () => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [selectedPath, setSelectedPath] = useState('');
  const [scope, setScope] = useState<'working' | 'staged'>('working');
  const [diff, setDiff] = useState('');
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [untrackedContent, setUntrackedContent] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState(false);
  const [discardPaths, setDiscardPaths] = useState<string[] | null>(null);
  const [confirmAmend, setConfirmAmend] = useState(false);
  const [stashOpen, setStashOpen] = useState(false);
  const requestId = useRef(0);

  const staged = status.files.filter((item) => item.staged);
  const unstaged = status.files.filter((item) => item.unstaged || item.untracked);
  const selected = status.files.find((item) => item.path === selectedPath) || null;

  useEffect(() => {
    if (selectedPath && !status.files.some((item) => item.path === selectedPath)) {
      setSelectedPath('');
    }
  }, [status.files, selectedPath]);

  useEffect(() => {
    const current = ++requestId.current;
    if (!selectedPath) {
      setDiff('');
      setUntrackedContent(null);
      setDiffError('');
      return;
    }
    const file = status.files.find((item) => item.path === selectedPath);
    if (!file) return;
    setDiffLoading(true);
    setDiffError('');
    setUntrackedContent(null);
    if (file.untracked) {
      apiGet<{ content: string; binary: boolean }>(`${API}/repositories/${repoId}/file?ref=WORKING&path=${encodeURIComponent(selectedPath)}`)
        .then((result) => {
          if (requestId.current !== current) return;
          setUntrackedContent(result.binary ? '（二进制文件）' : result.content);
          setDiff('');
        })
        .catch((exc) => {
          if (requestId.current === current) setDiffError(errorMessage(exc));
        })
        .finally(() => {
          if (requestId.current === current) setDiffLoading(false);
        });
      return;
    }
    const effectiveScope = file.staged && !file.unstaged ? 'staged' : scope;
    apiGet<{ diff: string }>(
      `${API}/repositories/${repoId}/diff?scope=${effectiveScope}&path=${encodeURIComponent(selectedPath)}`,
    )
      .then((result) => {
        if (requestId.current !== current) return;
        setDiff(result.diff);
      })
      .catch((exc) => {
        if (requestId.current === current) setDiffError(errorMessage(exc));
      })
      .finally(() => {
        if (requestId.current === current) setDiffLoading(false);
      });
  }, [repoId, selectedPath, scope, status]);

  async function mutate(action: () => Promise<void>, success: string) {
    setBusy(true);
    try {
      await action();
      notify(success);
      await onRefresh();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function stage(paths: string[]) {
    await mutate(
      async () => {
        await apiPost(`${API}/repositories/${repoId}/stage`, { paths });
      },
      `已暂存 ${paths.length} 个文件。`,
    );
  }

  async function unstage(paths: string[]) {
    await mutate(
      async () => {
        await apiPost(`${API}/repositories/${repoId}/unstage`, { paths });
      },
      `已取消暂存 ${paths.length} 个文件。`,
    );
  }

  async function discard(paths: string[]) {
    await mutate(
      async () => {
        await apiPost(`${API}/repositories/${repoId}/discard`, { paths, confirmed: true });
      },
      `已丢弃 ${paths.length} 个文件的改动。`,
    );
    setDiscardPaths(null);
  }

  async function doCommit() {
    await mutate(
      async () => {
        await apiPost(`${API}/repositories/${repoId}/commit`, { message: message.trim(), amend });
      },
      amend ? '已 amend 提交。' : '已创建提交。',
    );
    setMessage('');
    setAmend(false);
    setConfirmAmend(false);
  }

  function submitCommit(event: React.FormEvent) {
    event.preventDefault();
    if (!message.trim()) {
      notify('请输入提交信息。', true);
      return;
    }
    if (amend) {
      setConfirmAmend(true);
      return;
    }
    void doCommit();
  }

  function renderFileRow(file: StatusFile) {
    return (
      <div
        key={file.path}
        className={`gt-file-row${selectedPath === file.path ? ' is-active' : ''}`}
        onClick={() => setSelectedPath(file.path)}
        role="button"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') setSelectedPath(file.path);
        }}
      >
        <div className="gt-file-main">
          <span className={`gt-status-dot ${file.conflicted ? 'is-danger' : file.staged ? 'is-staged' : 'is-changed'}`} aria-hidden="true" />
          <span className="gt-file-path" title={file.path}>{shortPath(file.path)}</span>
          <span className="gt-file-state">{fileStatusLabel(file)}</span>
        </div>
        {!file.conflicted && (
          <div className="gt-row-actions" onClick={(event) => event.stopPropagation()}>
            {file.staged && (
              <button className="gt-icon-btn" type="button" aria-label={`取消暂存 ${file.path}`} title="取消暂存" disabled={busy} onClick={() => void unstage([file.path])}>
                <RotateCcw size={14} />
              </button>
            )}
            {(file.unstaged || file.untracked) && (
              <button className="gt-icon-btn" type="button" aria-label={`暂存 ${file.path}`} title="暂存" disabled={busy} onClick={() => void stage([file.path])}>
                <Check size={14} />
              </button>
            )}
            {file.unstaged && !file.untracked && (
              <button className="gt-icon-btn gt-danger" type="button" aria-label={`丢弃 ${file.path} 的改动`} title="丢弃改动" disabled={busy} onClick={() => setDiscardPaths([file.path])}>
                <Trash2 size={14} />
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="gt-changes">
      {operation.inProgress && (
        <div className="gt-inline-banner">
          <span>{operation.kind} 进行中：{operation.conflictCount} 个冲突文件。</span>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={onOpenConflicts}>
            打开冲突解决
          </button>
        </div>
      )}
      <div className="gt-changes-layout">
        <section className="gt-panel gt-file-panel">
          <header className="gt-panel-head">
            <div>
              <h2>工作区变更</h2>
              <p>{status.files.length} 个文件 · 已暂存 {staged.length} · 未暂存 {unstaged.length}</p>
            </div>
            <div className="gt-row-actions">
              <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" disabled={busy || unstaged.length === 0} onClick={() => void stage(unstaged.map((item) => item.path))}>
                <Upload size={13} />全部暂存
              </button>
              <button className="gt-btn gt-btn-ghost gt-btn-sm" type="button" disabled={busy || staged.length === 0} onClick={() => void unstage(staged.map((item) => item.path))}>
                全部取消
              </button>
            </div>
          </header>
          <div className="gt-file-lists">
            {status.files.length === 0 ? (
              <EmptyBlock
                icon={<FilePlus2 size={26} />}
                title="工作区干净"
                description="修改文件后，变更会显示在这里；也可以到「文件」标签页编辑或新建文件。"
              />
            ) : (
              <>
                {status.files.some((item) => item.conflicted) && (
                  <div className="gt-file-group">
                    <h3>冲突 ({status.files.filter((item) => item.conflicted).length})</h3>
                    {status.files.filter((item) => item.conflicted).map(renderFileRow)}
                  </div>
                )}
                {staged.length > 0 && (
                  <div className="gt-file-group">
                    <h3>已暂存 ({staged.length})</h3>
                    {staged.map(renderFileRow)}
                  </div>
                )}
                {unstaged.length > 0 && (
                  <div className="gt-file-group">
                    <h3>未暂存 ({unstaged.length})</h3>
                    {unstaged.map(renderFileRow)}
                  </div>
                )}
              </>
            )}
          </div>
          <form className="gt-commit-box" onSubmit={submitCommit}>
            <label className="gt-field">
              <span>提交信息</span>
              <textarea
                className="gt-input"
                rows={3}
                value={message}
                maxLength={5000}
                placeholder="描述本次提交的改动"
                onChange={(event) => setMessage(event.target.value)}
              />
            </label>
            <div className="gt-commit-actions">
              <label className="gt-check">
                <input type="checkbox" checked={amend} onChange={(event) => setAmend(event.target.checked)} />
                <span>Amend 上一条提交</span>
              </label>
              <div className="gt-row-actions">
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setStashOpen(true)}>
                  Stash
                </button>
                <button className="gt-btn gt-btn-primary" type="submit" disabled={busy || !message.trim() || (staged.length === 0 && !amend && !status.files.some((item) => item.conflicted))}>
                  {busy && <Loader2 size={14} className="gt-spin" />}
                  {amend ? 'Amend 提交' : '提交'}
                </button>
              </div>
            </div>
          </form>
        </section>
        <section className="gt-panel gt-diff-panel">
          <header className="gt-panel-head">
            <div>
              <h2>{selectedPath ? selectedPath : '差异预览'}</h2>
              <p>{selected ? fileStatusLabel(selected) : '选择左侧文件查看差异'}</p>
            </div>
            {selected && !selected.untracked && !selected.conflicted && (
              <div className="gt-segmented" role="tablist" aria-label="差异范围">
                <button type="button" className={scope === 'working' ? 'is-active' : ''} onClick={() => setScope('working')}>工作区</button>
                <button type="button" className={scope === 'staged' ? 'is-active' : ''} onClick={() => setScope('staged')}>已暂存</button>
              </div>
            )}
          </header>
          <div className="gt-diff-body">
            {!selectedPath ? (
              <div className="gt-empty gt-empty-sm"><strong>尚未选择文件</strong><p>点击左侧文件查看变更详情。</p></div>
            ) : diffLoading ? (
              <Spinner label="正在读取差异…" />
            ) : diffError ? (
              <div className="gt-alert error" role="alert">{diffError}</div>
            ) : untrackedContent !== null ? (
              <pre className="gt-diff">{untrackedContent}</pre>
            ) : (
              <DiffView diff={diff} />
            )}
          </div>
        </section>
      </div>
      {discardPaths && (
        <ConfirmModal
          title="丢弃工作区改动"
          description="将不可恢复地丢弃所选文件在工作区中的改动；未跟踪文件会被删除。"
          target={discardPaths.join(', ')}
          confirmLabel="丢弃改动"
          busy={busy}
          onClose={() => setDiscardPaths(null)}
          onConfirm={() => void discard(discardPaths)}
        />
      )}
      {confirmAmend && (
        <ConfirmModal
          title="Amend 上一条提交"
          description="将用当前暂存区内容重写上一条提交，提交哈希会改变；请确认该提交尚未被他人依赖。"
          target="HEAD (amend)"
          confirmLabel="确认 Amend"
          busy={busy}
          onClose={() => setConfirmAmend(false)}
          onConfirm={() => void doCommit()}
        />
      )}
      {stashOpen && (
        <StashesModal
          repoId={repoId}
          onClose={() => setStashOpen(false)}
          onDone={onRefresh}
          notify={notify}
        />
      )}
    </div>
  );
}
