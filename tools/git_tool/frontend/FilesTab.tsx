import { useEffect, useState } from 'react';
import { ChevronRight, FileCode2, FilePlus2, Folder, Loader2, Pencil, RefreshCw, Save, Trash2 } from 'lucide-react';

import { apiDelete, apiGet, apiPut } from '../../../frontend/src/api/client';
import type { FileView, RepoStatus, TreeEntry } from './types';
import { API, errorMessage, formatSize } from './utils';
import { ConfirmModal, EmptyBlock, Modal, Spinner } from './ui';

export function FilesTab({
  repoId,
  onRefresh,
  notify,
}: {
  repoId: string;
  onRefresh: () => Promise<void>;
  notify: (text: string, error?: boolean) => void;
}) {
  const [refInput, setRefInput] = useState('HEAD');
  const [appliedRef, setAppliedRef] = useState('HEAD');
  const [path, setPath] = useState('');
  const [entries, setEntries] = useState<TreeEntry[]>([]);
  const [treeLoading, setTreeLoading] = useState(true);
  const [treeError, setTreeError] = useState('');
  const [selectedFile, setSelectedFile] = useState<FileView | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState('');
  const [editMode, setEditMode] = useState(false);
  const [editContent, setEditContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newPath, setNewPath] = useState('');
  const [newContent, setNewContent] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function loadTree(targetPath = path, ref = appliedRef) {
    setTreeLoading(true);
    setTreeError('');
    try {
      const params = new URLSearchParams();
      if (ref) params.set('ref', ref);
      if (targetPath) params.set('path', targetPath);
      const result = await apiGet<{ entries: TreeEntry[] }>(`${API}/repositories/${repoId}/tree?${params.toString()}`);
      setEntries(result.entries);
    } catch (exc) {
      setTreeError(errorMessage(exc));
    } finally {
      setTreeLoading(false);
    }
  }

  useEffect(() => {
    void loadTree(path, appliedRef);
  }, [repoId, appliedRef, path]);

  function applyRef(event: React.FormEvent) {
    event.preventDefault();
    setSelectedFile(null);
    setEditMode(false);
    setPath('');
    setAppliedRef(refInput.trim() || 'HEAD');
  }

  async function openFile(filePath: string) {
    setFileLoading(true);
    setFileError('');
    setEditMode(false);
    try {
      const result = await apiGet<FileView>(
        `${API}/repositories/${repoId}/file?ref=${encodeURIComponent(appliedRef || 'HEAD')}&path=${encodeURIComponent(filePath)}`,
      );
      setSelectedFile(result);
      setEditContent(result.content);
    } catch (exc) {
      setFileError(errorMessage(exc));
      setSelectedFile(null);
    } finally {
      setFileLoading(false);
    }
  }

  async function saveEdit() {
    if (!selectedFile) return;
    setSaving(true);
    try {
      await apiPut(`${API}/repositories/${repoId}/file`, { path: selectedFile.path, content: editContent });
      notify(`已保存「${selectedFile.path}」到服务器工作区，可在变更中提交。`);
      setEditMode(false);
      await onRefresh();
      await openFile(selectedFile.path);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setSaving(false);
    }
  }

  async function createFile(event: React.FormEvent) {
    event.preventDefault();
    if (!newPath.trim()) return;
    setBusy(true);
    try {
      await apiPut(`${API}/repositories/${repoId}/file`, { path: newPath.trim(), content: newContent });
      notify(`已创建文件「${newPath.trim()}」到服务器工作区。`);
      setNewFileOpen(false);
      setNewPath('');
      setNewContent('');
      await onRefresh();
      setPath('');
      setAppliedRef(refInput.trim() || 'HEAD');
      await loadTree(path, appliedRef);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  async function deleteFile(filePath: string) {
    setBusy(true);
    try {
      await apiDelete(`${API}/repositories/${repoId}/file`, { path: filePath, confirmed: true });
      notify(`已从服务器工作区删除「${filePath}」。`);
      setDeleteTarget(null);
      setSelectedFile(null);
      setEditMode(false);
      await onRefresh();
      await loadTree(path, appliedRef);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setBusy(false);
    }
  }

  const crumbs = path ? path.split('/') : [];

  return (
    <div className="gt-files">
      <section className="gt-panel">
        <header className="gt-panel-head">
          <div>
            <h2>仓库文件</h2>
            <p>按分支/标签/提交浏览文件；保存与新建会写入服务器工作区，不会自动提交。</p>
          </div>
          <div className="gt-row-actions">
            <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setNewFileOpen(true)}>
              <FilePlus2 size={14} />新建文件
            </button>
            <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => void loadTree()}>
              <RefreshCw size={13} />刷新
            </button>
          </div>
        </header>
        <form className="gt-filter-bar" onSubmit={applyRef}>
          <label className="gt-field gt-flex-grow">
            <span>浏览引用</span>
            <input className="gt-input" value={refInput} placeholder="HEAD / 分支 / 标签 / 提交哈希" onChange={(event) => setRefInput(event.target.value)} />
          </label>
          <button className="gt-btn gt-btn-secondary" type="submit">应用</button>
        </form>
      </section>

      <div className="gt-files-layout">
        <section className="gt-panel gt-tree-panel">
          <header className="gt-panel-head">
            <div className="gt-breadcrumb">
              <button type="button" className="gt-link-btn" onClick={() => setPath('')}>根目录</button>
              {crumbs.map((crumb, index) => {
                const target = crumbs.slice(0, index + 1).join('/');
                return (
                  <span key={target}>
                    <ChevronRight size={13} />
                    <button type="button" className="gt-link-btn" onClick={() => setPath(target)}>{crumb}</button>
                  </span>
                );
              })}
            </div>
          </header>
          <div className="gt-tree-body">
            {treeLoading ? (
              <Spinner label="正在读取目录…" />
            ) : treeError ? (
              <div className="gt-alert error" role="alert">{treeError}</div>
            ) : entries.length === 0 ? (
              <EmptyBlock icon={<Folder size={24} />} title="空目录" description="该引用下此目录没有文件。" />
            ) : (
              <div className="gt-tree-list">
                {entries.map((entry) => (
                  <button
                    type="button"
                    key={entry.path}
                    className={`gt-tree-row${selectedFile?.path === entry.path ? ' is-active' : ''}`}
                    onClick={() => {
                      if (entry.type === 'dir') {
                        setPath(entry.path);
                        setSelectedFile(null);
                        setEditMode(false);
                      } else {
                        void openFile(entry.path);
                      }
                    }}
                  >
                    {entry.type === 'dir' ? <Folder size={15} /> : <FileCode2 size={15} />}
                    <span title={entry.path}>{entry.name}</span>
                    {entry.type === 'file' && <small>{formatSize(entry.size)}</small>}
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>

        <section className="gt-panel gt-file-viewer">
          <header className="gt-panel-head">
            <div>
              <h2>{selectedFile ? selectedFile.path : '文件内容'}</h2>
              <p>
                {selectedFile
                  ? `${selectedFile.ref} · ${formatSize(selectedFile.size)}${selectedFile.binary ? ' · 二进制' : ''}${selectedFile.truncated ? ' · 已截断' : ''}`
                  : '选择左侧文件查看内容'}
              </p>
            </div>
            {selectedFile && (
              <div className="gt-row-actions">
                {!editMode && selectedFile.editable && (
                  <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => { setEditMode(true); setEditContent(selectedFile.content); }}>
                    <Pencil size={13} />编辑
                  </button>
                )}
                {editMode && (
                  <button className="gt-btn gt-btn-primary gt-btn-sm" type="button" disabled={saving} onClick={() => void saveEdit()}>
                    {saving ? <Loader2 size={13} className="gt-spin" /> : <Save size={13} />}保存
                  </button>
                )}
                {editMode && (
                  <button className="gt-btn gt-btn-ghost gt-btn-sm" type="button" onClick={() => setEditMode(false)}>取消</button>
                )}
                <button className="gt-icon-btn gt-danger" type="button" aria-label="删除工作区文件" title="删除工作区文件" onClick={() => setDeleteTarget(selectedFile.path)}>
                  <Trash2 size={15} />
                </button>
              </div>
            )}
          </header>
          <div className="gt-file-body">
            {fileLoading ? (
              <Spinner label="正在读取文件…" />
            ) : fileError ? (
              <div className="gt-alert error" role="alert">{fileError}</div>
            ) : !selectedFile ? (
              <div className="gt-empty gt-empty-sm"><strong>尚未选择文件</strong><p>从左侧选择一个文件查看或编辑。</p></div>
            ) : selectedFile.binary || selectedFile.truncated ? (
              <div className="gt-empty gt-empty-sm">
                <strong>{selectedFile.binary ? '二进制文件' : '文件过大'}</strong>
                <p>不支持在线查看或编辑此文件。</p>
              </div>
            ) : editMode ? (
              <>
                <div className="gt-muted-note">保存后将写入服务器工作区（不自动提交），可在「变更」标签页中查看并提交。</div>
                <textarea className="gt-input gt-code-area" rows={22} value={editContent} onChange={(event) => setEditContent(event.target.value)} />
              </>
            ) : (
              <pre className="gt-file-content">{selectedFile.content}</pre>
            )}
          </div>
        </section>
      </div>

      {newFileOpen && (
        <Modal
          title="新建工作区文件"
          eyebrow="NEW FILE"
          size="normal"
          onClose={() => setNewFileOpen(false)}
          footer={
            <>
              <button className="gt-btn gt-btn-ghost" type="button" onClick={() => setNewFileOpen(false)}>取消</button>
              <span className="gt-flex-grow" />
              <button className="gt-btn gt-btn-primary" type="submit" form="gt-new-file-form" disabled={busy || !newPath.trim()}>
                {busy && <Loader2 size={14} className="gt-spin" />}创建
              </button>
            </>
          }
        >
          <form id="gt-new-file-form" className="gt-form-grid" onSubmit={createFile}>
            <label className="gt-field gt-full-col">
              <span>仓库内相对路径</span>
              <input className="gt-input" value={newPath} placeholder="docs/notes.md" onChange={(event) => setNewPath(event.target.value)} />
            </label>
            <label className="gt-field gt-full-col">
              <span>文件内容</span>
              <textarea className="gt-input gt-code-area" rows={12} value={newContent} onChange={(event) => setNewContent(event.target.value)} />
            </label>
          </form>
        </Modal>
      )}

      {deleteTarget && (
        <ConfirmModal
          title="删除工作区文件"
          description="将从服务器工作区删除该文件；如果文件已被跟踪，删除会显示在未暂存变更中。"
          target={deleteTarget}
          confirmLabel="删除文件"
          busy={busy}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => void deleteFile(deleteTarget)}
        />
      )}
    </div>
  );
}
