import { useEffect, useState } from 'react';
import { Check, GitBranch, GitMerge, Loader2, Pencil, Plus, RefreshCw, Tag, Trash2 } from 'lucide-react';

import { apiDelete, apiGet, apiPatch, apiPost } from '../../../frontend/src/api/client';
import type { Branch, OperationResult, Tag as TagItem } from './types';
import { API, errorMessage, formatDate } from './utils';
import { ConfirmModal, EmptyBlock, Modal, Spinner } from './ui';

export function BranchesTab({
  repoId,
  onRefresh,
  onOpenConflicts,
  notify,
}: {
  repoId: string;
  onRefresh: () => Promise<void>;
  onOpenConflicts: () => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [branches, setBranches] = useState<Branch[]>([]);
  const [tags, setTags] = useState<TagItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [newBranch, setNewBranch] = useState('');
  const [fromRef, setFromRef] = useState('');
  const [checkoutNew, setCheckoutNew] = useState(true);
  const [tagName, setTagName] = useState('');
  const [tagRef, setTagRef] = useState('');
  const [tagMessage, setTagMessage] = useState('');
  const [mergeSource, setMergeSource] = useState('');
  const [mergeMode, setMergeMode] = useState<'no-ff' | 'ff-only'>('no-ff');
  const [busy, setBusy] = useState(false);
  const [renameTarget, setRenameTarget] = useState<Branch | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<{ name: string; force: boolean } | null>(null);
  const [tagDelete, setTagDelete] = useState<string | null>(null);
  const [mergeConfirm, setMergeConfirm] = useState(false);

  async function load() {
    setLoading(true);
    setError('');
    try {
      const [branchResult, tagResult] = await Promise.all([
        apiGet<{ branches: Branch[] }>(`${API}/repositories/${repoId}/branches`),
        apiGet<{ tags: TagItem[] }>(`${API}/repositories/${repoId}/tags`),
      ]);
      setBranches(branchResult.branches);
      setTags(tagResult.tags);
      if (!mergeSource) {
        const local = branchResult.branches.find((item) => !item.remote && !item.current);
        if (local) setMergeSource(local.name);
      }
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, [repoId, reloadTick]);

  async function createBranch(event: React.FormEvent) {
    event.preventDefault();
    if (!newBranch.trim()) return;
    setBusy(true);
    try {
      await apiPost(`${API}/repositories/${repoId}/branches`, {
        name: newBranch.trim(),
        fromRef: fromRef.trim(),
        checkout: checkoutNew,
      });
      notify(`已创建分支「${newBranch.trim()}」。`);
      setNewBranch('');
      setFromRef('');
      setReloadTick((value) => value + 1);
      if (checkoutNew) await onRefresh();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function checkout(name: string) {
    setBusy(true);
    try {
      await apiPost(`${API}/repositories/${repoId}/branches/${encodeURIComponent(name)}/checkout`, {});
      notify(`已切换到分支「${name}」。`);
      setReloadTick((value) => value + 1);
      await onRefresh();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function renameBranch() {
    if (!renameTarget || !renameValue.trim()) return;
    setBusy(true);
    try {
      await apiPatch(`${API}/repositories/${repoId}/branches/${encodeURIComponent(renameTarget.name)}`, { newName: renameValue.trim() });
      notify(`已重命名分支为「${renameValue.trim()}」。`);
      setRenameTarget(null);
      setRenameValue('');
      setReloadTick((value) => value + 1);
      await onRefresh();
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function deleteBranch(target: { name: string; force: boolean }) {
    setBusy(true);
    try {
      await apiDelete(`${API}/repositories/${repoId}/branches/${encodeURIComponent(target.name)}`, {
        force: target.force,
        confirmed: target.force,
      });
      notify(`已删除分支「${target.name}」。`);
      setDeleteTarget(null);
      setReloadTick((value) => value + 1);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function doMerge() {
    if (!mergeSource.trim()) return;
    setBusy(true);
    try {
      const result = await apiPost<OperationResult>(`${API}/repositories/${repoId}/merge`, {
        sourceRef: mergeSource.trim(),
        mode: mergeMode,
      });
      setMergeConfirm(false);
      notify(result.status === 'conflict' ? '合并遇到冲突，请解决冲突。' : `已合并「${mergeSource.trim()}」。`);
      setReloadTick((value) => value + 1);
      await onRefresh();
      if (result.operation?.inProgress) onOpenConflicts();
    } catch (exc) {
      notify(errorMessage(exc), true);
      setMergeConfirm(false);
    } finally {
      setBusy(false);
    }
  }

  async function createTag(event: React.FormEvent) {
    event.preventDefault();
    if (!tagName.trim()) return;
    setBusy(true);
    try {
      await apiPost(`${API}/repositories/${repoId}/tags`, {
        name: tagName.trim(),
        ref: tagRef.trim(),
        message: tagMessage.trim(),
      });
      notify(`已创建标签「${tagName.trim()}」。`);
      setTagName('');
      setTagRef('');
      setTagMessage('');
      setReloadTick((value) => value + 1);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function deleteTag(name: string) {
    setBusy(true);
    try {
      await apiDelete(`${API}/repositories/${repoId}/tags/${encodeURIComponent(name)}`);
      notify(`已删除标签「${name}」。`);
      setTagDelete(null);
      setReloadTick((value) => value + 1);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  const localBranches = branches.filter((item) => !item.remote);
  const remoteBranches = branches.filter((item) => item.remote);

  return (
    <div className="gt-branches">
      {error && <div className="gt-alert error" role="alert">{error}</div>}
      <section className="gt-panel">
        <header className="gt-panel-head">
          <div><h2>分支与合并</h2><p>管理服务器仓库中的本地与远端跟踪分支，执行切换、重命名、删除与合并。</p></div>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setReloadTick((value) => value + 1)}>
            <RefreshCw size={13} />刷新
          </button>
        </header>
        <div className="gt-split-forms">
          <form className="gt-subform" onSubmit={createBranch}>
            <h3><Plus size={15} />新建分支</h3>
            <label className="gt-field">
              <span>分支名</span>
              <input className="gt-input" value={newBranch} placeholder="feature/new-ui" onChange={(event) => setNewBranch(event.target.value)} />
            </label>
            <label className="gt-field">
              <span>起点引用（可选）</span>
              <input className="gt-input" value={fromRef} placeholder="默认当前 HEAD" onChange={(event) => setFromRef(event.target.value)} />
            </label>
            <label className="gt-check">
              <input type="checkbox" checked={checkoutNew} onChange={(event) => setCheckoutNew(event.target.checked)} />
              <span>创建后切换到该分支</span>
            </label>
            <button className="gt-btn gt-btn-primary" type="submit" disabled={busy || !newBranch.trim()}>
              {busy && <Loader2 size={14} className="gt-spin" />}创建分支
            </button>
          </form>
          <form className="gt-subform" onSubmit={(event) => { event.preventDefault(); setMergeConfirm(true); }}>
            <h3><GitMerge size={15} />合并分支</h3>
            <label className="gt-field">
              <span>来源引用</span>
              <input
                className="gt-input"
                list="gt-branch-options"
                value={mergeSource}
                placeholder="选择或输入要合并的分支/提交"
                onChange={(event) => setMergeSource(event.target.value)}
              />
              <datalist id="gt-branch-options">
                {localBranches.map((branch) => <option key={branch.name} value={branch.name} />)}
              </datalist>
            </label>
            <label className="gt-field">
              <span>合并模式</span>
              <select className="gt-input" value={mergeMode} onChange={(event) => setMergeMode(event.target.value as 'no-ff' | 'ff-only')}>
                <option value="no-ff">--no-ff（始终创建合并提交）</option>
                <option value="ff-only">--ff-only（仅允许快进）</option>
              </select>
            </label>
            <button className="gt-btn gt-btn-primary" type="submit" disabled={busy || !mergeSource.trim()}>
              合并到当前分支
            </button>
          </form>
        </div>
        <div className="gt-branch-table-wrap">
          {loading ? (
            <Spinner label="正在加载分支…" />
          ) : branches.length === 0 ? (
            <EmptyBlock icon={<GitBranch size={26} />} title="没有分支" />
          ) : (
            <table className="gt-table">
              <thead>
                <tr>
                  <th>分支</th>
                  <th>状态</th>
                  <th>最新提交</th>
                  <th>时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {[...localBranches, ...remoteBranches].map((branch) => (
                  <tr key={branch.fullRef}>
                    <td>
                      <div className="gt-branch-name">
                        <strong>{branch.name}</strong>
                        {branch.current && <span className="gt-badge gt-badge-success">当前</span>}
                        {branch.remote && <span className="gt-badge gt-badge-pending">远端</span>}
                      </div>
                    </td>
                    <td>
                      <div className="gt-branch-state">
                        <code>{branch.sha}</code>
                        {(branch.ahead > 0 || branch.behind > 0) && (
                          <small>↑{branch.ahead} ↓{branch.behind}{branch.upstream ? ` · ${branch.upstream}` : ''}</small>
                        )}
                      </div>
                    </td>
                    <td className="gt-cell-truncate" title={branch.subject}>{branch.subject}</td>
                    <td className="gt-cell-nowrap">{formatDate(branch.date)}</td>
                    <td>
                      <div className="gt-row-actions">
                        {!branch.remote && !branch.current && (
                          <button className="gt-icon-btn" type="button" title="切换分支" aria-label={`切换到 ${branch.name}`} disabled={busy} onClick={() => void checkout(branch.name)}>
                            <Check size={15} />
                          </button>
                        )}
                        {!branch.remote && (
                          <button
                            className="gt-icon-btn"
                            type="button"
                            title="重命名分支"
                            aria-label={`重命名 ${branch.name}`}
                            disabled={busy}
                            onClick={() => { setRenameTarget(branch); setRenameValue(branch.name); }}
                          >
                            <Pencil size={14} />
                          </button>
                        )}
                        {!branch.remote && !branch.current && (
                          <button
                            className="gt-icon-btn gt-danger"
                            type="button"
                            title="删除分支"
                            aria-label={`删除分支 ${branch.name}`}
                            disabled={busy}
                            onClick={() => setDeleteTarget({ name: branch.name, force: false })}
                          >
                            <Trash2 size={15} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="gt-panel">
        <header className="gt-panel-head">
          <div><h2>标签</h2><p>创建轻量或附注标签，用于标记发布版本。</p></div>
        </header>
        <form className="gt-filter-bar" onSubmit={createTag}>
          <label className="gt-field">
            <span>标签名</span>
            <input className="gt-input" value={tagName} placeholder="v1.0.0" onChange={(event) => setTagName(event.target.value)} />
          </label>
          <label className="gt-field">
            <span>目标引用（可选）</span>
            <input className="gt-input" value={tagRef} placeholder="默认 HEAD" onChange={(event) => setTagRef(event.target.value)} />
          </label>
          <label className="gt-field gt-flex-grow">
            <span>附注信息（可选，填写后创建附注标签）</span>
            <input className="gt-input" value={tagMessage} placeholder="Release notes" onChange={(event) => setTagMessage(event.target.value)} />
          </label>
          <button className="gt-btn gt-btn-primary" type="submit" disabled={busy || !tagName.trim()}>
            <Tag size={14} />创建标签
          </button>
        </form>
        {tags.length === 0 ? (
          <div className="gt-empty gt-empty-sm"><strong>暂无标签</strong></div>
        ) : (
          <div className="gt-tag-list">
            {tags.map((tag) => (
              <div className="gt-tag-item" key={tag.name}>
                <div>
                  <strong><Tag size={13} />{tag.name}</strong>
                  <small><code>{tag.sha}</code> · {tag.subject || '轻量标签'} · {formatDate(tag.date)}</small>
                </div>
                <button className="gt-icon-btn gt-danger" type="button" aria-label={`删除标签 ${tag.name}`} onClick={() => setTagDelete(tag.name)}>
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {renameTarget && (
        <Modal
          title="重命名分支"
          eyebrow="RENAME BRANCH"
          size="compact"
          onClose={() => setRenameTarget(null)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" onClick={() => setRenameTarget(null)}>取消</button>
              <span className="gt-flex-grow" />
              <button className="gt-btn gt-btn-primary" type="button" disabled={busy || !renameValue.trim()} onClick={() => void renameBranch()}>保存</button>
            </>
          }
        >
          <div className="gt-form-grid">
            <div className="gt-source-summary gt-full-col"><strong>{renameTarget.name}</strong></div>
            <label className="gt-field gt-full-col">
              <span>新的分支名</span>
              <input className="gt-input" value={renameValue} onChange={(event) => setRenameValue(event.target.value)} />
            </label>
          </div>
        </Modal>
      )}

      {deleteTarget && (
        <ConfirmModal
          title="删除分支"
          description="删除后会移除该分支引用；普通删除仅允许删除已合并分支，强制删除会丢弃未合并提交。"
          target={deleteTarget.name}
          confirmLabel={deleteTarget.force ? '强制删除分支' : '删除分支'}
          busy={busy}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => void deleteBranch(deleteTarget)}
        >
          <label className="gt-check">
            <input
              type="checkbox"
              checked={deleteTarget.force}
              onChange={(event) => setDeleteTarget({ ...deleteTarget, force: event.target.checked })}
            />
            <span>强制删除未合并分支（-D）</span>
          </label>
        </ConfirmModal>
      )}

      {tagDelete && (
        <ConfirmModal
          title="删除标签"
          description="将删除服务器仓库中的标签引用。"
          target={tagDelete}
          confirmLabel="删除标签"
          busy={busy}
          onClose={() => setTagDelete(null)}
          onConfirm={() => void deleteTag(tagDelete)}
        />
      )}

      {mergeConfirm && (
        <ConfirmModal
          title="合并分支"
          description="将把来源分支合并到当前分支；遇到冲突时会暂停并进入冲突解决流程。"
          target={`${mergeSource.trim()} → 当前分支 (${mergeMode})`}
          confirmLabel="执行合并"
          busy={busy}
          danger={false}
          onClose={() => setMergeConfirm(false)}
          onConfirm={() => void doMerge()}
        />
      )}
    </div>
  );
}
