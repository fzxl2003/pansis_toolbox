import { useEffect, useRef, useState } from 'react';
import {
  Check,
  EyeOff,
  FilePlus2,
  GitCommitHorizontal,
  Loader2,
  Maximize2,
  RotateCcw,
  Trash2,
  Upload,
} from 'lucide-react';

import { apiGet, apiPost } from '../../../frontend/src/api/client';
import type { OperationState, RepoStatus, StatusFile } from './types';
import { API, errorMessage, fileStatusLabel, shortPath } from './utils';
import { ConfirmModal, EmptyBlock, Modal } from './ui';
import { StashesModal } from './modals';
import { DiffViewer } from './diffViewer';

function buildUntrackedDiff(path: string, content: string): string {
  const lines = content.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ].join('\n');
}

function defaultGitignorePattern(path: string): string {
  return `/${path.replace(/[\\*?\[\] #!]/g, (char) => `\\${char}`)}`;
}

function diffStatusOf(file: StatusFile): string {
  if (file.conflicted) return 'U';
  if (file.untracked) return 'A';
  const indexCode = file.indexStatus.trim();
  const worktreeCode = file.worktreeStatus.trim();
  if (indexCode === 'A' || worktreeCode === 'A' || worktreeCode === '?') return 'A';
  if (indexCode === 'D' || worktreeCode === 'D') return 'D';
  if (indexCode === 'R' || worktreeCode === 'R') return 'R';
  return 'M';
}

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
  const [oldContent, setOldContent] = useState<string | null>(null);
  const [newContent, setNewContent] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [diffReload, setDiffReload] = useState(0);
  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState(false);
  const [discardPaths, setDiscardPaths] = useState<string[] | null>(null);
  const [confirmAmend, setConfirmAmend] = useState(false);
  const [stashOpen, setStashOpen] = useState(false);
  const [gitignoreTarget, setGitignoreTarget] = useState<string | null>(null);
  const [gitignoreContent, setGitignoreContent] = useState('');
  const [gitignoreError, setGitignoreError] = useState('');
  const requestId = useRef(0);

  const staged = status.files.filter((item) => item.staged);
  const unstaged = status.files.filter((item) => item.unstaged || item.untracked);
  const conflicted = status.files.filter((item) => item.conflicted);
  const selected = status.files.find((item) => item.path === selectedPath) || null;
  const effectiveScope: 'working' | 'staged' = selected && selected.staged && !selected.unstaged ? 'staged' : scope;

  useEffect(() => {
    if (selectedPath && !status.files.some((item) => item.path === selectedPath)) {
      setSelectedPath('');
      setDiffModalOpen(false);
    }
  }, [status.files, selectedPath]);

  useEffect(() => {
    const current = ++requestId.current;
    if (!selectedPath) {
      setDiff('');
      setOldContent(null);
      setNewContent(null);
      setDiffError('');
      setDiffLoading(false);
      return;
    }
    const file = status.files.find((item) => item.path === selectedPath);
    if (!file) return;
    setDiffLoading(true);
    setDiffError('');
    setDiff('');
    setOldContent(null);
    setNewContent(null);

    if (file.untracked) {
      apiGet<{ content: string; binary: boolean; truncated: boolean }>(
        `${API}/repositories/${repoId}/file?ref=WORKING&path=${encodeURIComponent(file.path)}`,
      )
        .then((result) => {
          if (requestId.current !== current) return;
          if (result.binary || result.truncated) {
            setDiffError(result.binary ? '二进制文件无法以文本方式预览差异。' : '文件过大，无法预览差异。');
            return;
          }
          setDiff(buildUntrackedDiff(file.path, result.content));
          setOldContent('');
          setNewContent(result.content);
        })
        .catch((exc) => {
          if (requestId.current === current) setDiffError(errorMessage(exc));
        })
        .finally(() => {
          if (requestId.current === current) setDiffLoading(false);
        });
      return;
    }

    const oldRef = effectiveScope === 'staged' ? 'HEAD' : 'INDEX';
    const newRef = effectiveScope === 'staged' ? 'INDEX' : 'WORKING';
    const oldPath = file.oldPath || file.path;
    const indexCode = file.indexStatus.trim();
    const worktreeCode = file.worktreeStatus.trim();
    const isNew = indexCode === 'A' || worktreeCode === 'A' || worktreeCode === '?';
    const isDeleted = indexCode === 'D' || worktreeCode === 'D';

    const diffPromise = apiGet<{ diff: string }>(
      `${API}/repositories/${repoId}/diff?scope=${effectiveScope}&path=${encodeURIComponent(file.path)}`,
    );
    const newPromise = apiGet<{ content: string; binary: boolean; truncated: boolean }>(
      `${API}/repositories/${repoId}/file?ref=${newRef}&path=${encodeURIComponent(file.path)}`,
    );
    const oldPromise = apiGet<{ content: string; binary: boolean; truncated: boolean }>(
      `${API}/repositories/${repoId}/file?ref=${oldRef}&path=${encodeURIComponent(oldPath)}`,
    );

    Promise.allSettled([diffPromise, newPromise, oldPromise])
      .then(([diffResult, newResult, oldResult]) => {
        if (requestId.current !== current) return;
        if (diffResult.status === 'rejected') {
          setDiffError(errorMessage(diffResult.reason));
          return;
        }
        setDiff(diffResult.value.diff || '');
        if (newResult.status === 'fulfilled') {
          const value = newResult.value;
          if (!value.binary && !value.truncated) setNewContent(value.content);
          else if (isDeleted) setNewContent('');
          else setNewContent(null);
        } else if (isDeleted) {
          setNewContent('');
        }
        if (oldResult.status === 'fulfilled') {
          const value = oldResult.value;
          if (!value.binary && !value.truncated) setOldContent(value.content);
          else if (isNew) setOldContent('');
          else setOldContent(null);
        } else if (isNew) {
          setOldContent('');
        }
      })
      .catch((exc) => {
        if (requestId.current === current) setDiffError(errorMessage(exc));
      })
      .finally(() => {
        if (requestId.current === current) setDiffLoading(false);
      });
  }, [repoId, selectedPath, effectiveScope, status, diffReload]);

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
      `已取消 ${paths.length} 个文件的更改。`,
    );
    setDiscardPaths(null);
  }

  function openGitignoreModal(filePath: string) {
    setGitignoreTarget(filePath);
    setGitignoreContent(defaultGitignorePattern(filePath));
    setGitignoreError('');
  }

  function closeGitignoreModal() {
    if (busy) return;
    setGitignoreTarget(null);
    setGitignoreError('');
  }

  async function submitGitignore(event: React.FormEvent) {
    event.preventDefault();
    if (!gitignoreContent.trim()) {
      setGitignoreError('请输入要添加的忽略规则');
      return;
    }
    setBusy(true);
    setGitignoreError('');
    try {
      await apiPost(`${API}/repositories/${repoId}/gitignore`, { content: gitignoreContent });
      notify('已更新 .gitignore。');
      setGitignoreTarget(null);
      setGitignoreContent('');
      await onRefresh();
    } catch (exc) {
      setGitignoreError(errorMessage(exc));
    } finally {
      setBusy(false);
    }
  }

  async function doCommit() {
    await mutate(
      async () => {
        await apiPost(`${API}/repositories/${repoId}/commit`, { message: message.trim(), amend });
      },
      amend ? '已与上一个提交合并。' : '已创建提交。',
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
            {file.untracked && (
              <button className="gt-icon-btn" type="button" aria-label={`忽略 ${file.path}（加入 .gitignore）`} title="忽略此文件（加入 .gitignore）" disabled={busy} onClick={() => openGitignoreModal(file.path)}>
                <EyeOff size={14} />
              </button>
            )}
            {(file.unstaged || file.untracked) && (
              <button className="gt-icon-btn gt-danger" type="button" aria-label={`取消 ${file.path} 的更改`} title="取消更改" disabled={busy} onClick={() => setDiscardPaths([file.path])}>
                <Trash2 size={14} />
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  const renderDiffViewer = () => selected ? (
    <DiffViewer
      diff={diff}
      oldContent={oldContent}
      newContent={newContent}
      path={selected.path}
      status={diffStatusOf(selected)}
      loading={diffLoading}
      error={diffError}
      onRetry={() => setDiffReload((value) => value + 1)}
      loadingLabel="正在读取文件差异…"
    />
  ) : null;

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

      <section className="gt-changes-hero">
        <div className="gt-changes-hero-copy">
          <span className="gt-changes-hero-icon"><GitCommitHorizontal size={18} /></span>
          <div>
            <h2>工作区变更</h2>
            <p>
              {status.detached ? 'detached HEAD' : status.branch || '—'}
              {status.upstream ? ` · ↑${status.ahead} ↓${status.behind}` : ''}
              {' · '}
              {status.clean ? '工作区干净' : `${status.files.length} 个文件有变更`}
            </p>
          </div>
        </div>
        <div className="gt-changes-chips">
          <span className="gt-change-chip is-staged">已暂存 {staged.length}</span>
          <span className="gt-change-chip is-unstaged">未暂存 {unstaged.length}</span>
          {conflicted.length > 0 && <span className="gt-change-chip is-conflict">冲突 {conflicted.length}</span>}
          <span className={`gt-change-chip ${status.clean ? 'is-clean' : 'is-dirty'}`}>
            {status.clean ? '干净' : `${status.files.length} 个变更`}
          </span>
        </div>
      </section>

      <div className="gt-changes-layout gt-changes-layout-v2">
        <section className="gt-panel gt-file-panel">
          <header className="gt-panel-head">
            <div>
              <h2>变更文件</h2>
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
                description="修改文件后，变更会显示在这里；也可以到「文件」标签页的工作区中编辑或新建文件。"
              />
            ) : (
              <>
                {conflicted.length > 0 && (
                  <div className="gt-file-group is-conflict">
                    <h3><span>冲突</span><span className="gt-file-group-count">{conflicted.length}</span></h3>
                    {conflicted.map(renderFileRow)}
                  </div>
                )}
                {staged.length > 0 && (
                  <div className="gt-file-group is-staged">
                    <h3><span>已暂存</span><span className="gt-file-group-count">{staged.length}</span></h3>
                    {staged.map(renderFileRow)}
                  </div>
                )}
                {unstaged.length > 0 && (
                  <div className="gt-file-group is-unstaged">
                    <h3><span>未暂存</span><span className="gt-file-group-count">{unstaged.length}</span></h3>
                    {unstaged.map(renderFileRow)}
                  </div>
                )}
              </>
            )}
          </div>
          <form className="gt-commit-box" onSubmit={submitCommit}>
            <label className="gt-field gt-commit-field">
              <span className="gt-commit-field-head">
                <span className="gt-commit-label">提交信息</span>
                <span className="gt-commit-branch">
                  当前分支：{status.detached ? 'detached HEAD' : status.branch || '—'}
                </span>
              </span>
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
                <span>与上一个提交合并</span>
              </label>
              <div className="gt-row-actions">
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setStashOpen(true)}>
                  Stash
                </button>
                <button
                  className="gt-btn gt-btn-primary"
                  type="submit"
                  disabled={busy || !message.trim() || (staged.length === 0 && !amend && !status.files.some((item) => item.conflicted))}
                >
                  {busy ? <Loader2 size={14} className="gt-spin" /> : <GitCommitHorizontal size={14} />}
                  {amend ? '与上一个提交合并' : '提交'}
                </button>
              </div>
            </div>
          </form>
        </section>

        <section className="gt-panel gt-changes-preview">
          <header className="gt-panel-head">
            <div>
              <h2>差异预览</h2>
              <p>{selected ? `${selected.path} · ${fileStatusLabel(selected)}` : '选择左侧文件查看差异'}</p>
            </div>
            {selected && (
              <div className="gt-row-actions">
                {(selected.unstaged || selected.untracked) && !selected.conflicted && (
                  <button
                    className="gt-btn gt-btn-secondary gt-btn-sm"
                    type="button"
                    disabled={busy}
                    onClick={() => setDiscardPaths([selected.path])}
                  >
                    <Trash2 size={13} />取消更改
                  </button>
                )}
                {selected.untracked && (
                  <button
                    className="gt-btn gt-btn-secondary gt-btn-sm"
                    type="button"
                    disabled={busy}
                    title="加入 .gitignore 并忽略此文件"
                    onClick={() => openGitignoreModal(selected.path)}
                  >
                    <EyeOff size={13} />忽略此文件
                  </button>
                )}
                {!selected.untracked && !selected.conflicted && (
                  <div className="gt-segmented" role="tablist" aria-label="差异范围">
                    <button type="button" className={effectiveScope === 'working' ? 'is-active' : ''} onClick={() => setScope('working')}>工作区</button>
                    <button type="button" className={effectiveScope === 'staged' ? 'is-active' : ''} onClick={() => setScope('staged')}>已暂存</button>
                  </div>
                )}
                <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setDiffModalOpen(true)}>
                  <Maximize2 size={13} />放大查看
                </button>
              </div>
            )}
          </header>
          <div className="gt-changes-preview-body">
            {!selectedPath ? (
              <EmptyBlock icon={<GitCommitHorizontal size={24} />} title="尚未选择文件" description="点击左侧文件查看与「文件差异」弹窗一致的差异预览。" />
            ) : renderDiffViewer()}
          </div>
        </section>
      </div>

      {diffModalOpen && selected && (
        <Modal
          title="文件差异"
          eyebrow="FILE DIFF"
          size="diff"
          onClose={() => setDiffModalOpen(false)}
        >
          {renderDiffViewer()}
        </Modal>
      )}
      {gitignoreTarget && (
        <Modal
          title="忽略此文件"
          eyebrow="GITIGNORE"
          size="normal"
          onClose={closeGitignoreModal}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" disabled={busy} onClick={closeGitignoreModal}>
                取消
              </button>
              <span className="gt-flex-grow" />
              <button
                className="gt-btn gt-btn-primary"
                type="submit"
                form="gt-gitignore-form"
                disabled={busy || !gitignoreContent.trim()}
              >
                {busy ? <Loader2 size={14} className="gt-spin" /> : <EyeOff size={14} />}
                忽略此文件
              </button>
            </>
          }
        >
          {gitignoreError && <div className="gt-alert error" role="alert">{gitignoreError}</div>}
          <form id="gt-gitignore-form" className="gt-field" onSubmit={submitGitignore}>
            <span>忽略规则（每行一条，可修改默认路径或添加多行）</span>
            <textarea
              className="gt-input gt-code-area"
              rows={8}
              maxLength={10000}
              value={gitignoreContent}
              spellCheck={false}
              placeholder="/path/to/file"
              autoFocus
              onChange={(event) => setGitignoreContent(event.target.value)}
            />
          </form>
          <p className="gt-muted-note">
            默认已填入当前文件路径；保存后会追加到仓库根目录的 .gitignore，重复规则会自动跳过。
          </p>
        </Modal>
      )}
      {discardPaths && (
        <ConfirmModal
          title="取消更改"
          description="将不可恢复地取消所选文件的未暂存更改；未跟踪文件会被删除。"
          target={discardPaths.join(', ')}
          confirmLabel="取消更改"
          busy={busy}
          onClose={() => setDiscardPaths(null)}
          onConfirm={() => void discard(discardPaths)}
        />
      )}
      {confirmAmend && (
        <ConfirmModal
          title="与上一个提交合并"
          description="将当前暂存区内容合并到上一条提交中，提交哈希会改变；请确认该提交尚未被他人依赖。"
          target="HEAD（上一个提交）"
          confirmLabel="确认合并"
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
