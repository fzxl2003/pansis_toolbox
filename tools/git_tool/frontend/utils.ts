import { ApiError } from '../../../frontend/src/api/client';
import type { OperationState, RepoStatus, StatusFile } from './types';

export const API = '/api/tools/git-tool';

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return '操作失败';
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export function formatSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export function encodePath(path: string): string {
  return path
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

export function operationKindLabel(kind: OperationState['kind'] | string): string {
  switch (kind) {
    case 'merge':
      return '合并';
    case 'rebase':
      return 'Rebase';
    case 'cherry-pick':
      return 'Cherry-pick';
    case 'revert':
      return 'Revert';
    case 'commit-edit':
      return '历史提交修改';
    default:
      return kind || 'Git 操作';
  }
}

export function statusKind(status: RepoStatus, operation?: OperationState): {
  kind: 'success' | 'error' | 'working' | 'pending';
  label: string;
} {
  if (operation?.inProgress) {
    const opLabel = operationKindLabel(operation.kind);
    if (operation.conflictCount > 0) {
      return { kind: 'error', label: `${opLabel} 冲突中` };
    }
    return { kind: 'pending', label: `${opLabel} 进行中` };
  }
  if (status.conflictedCount > 0) return { kind: 'error', label: `冲突 ${status.conflictedCount}` };
  if (!status.clean) return { kind: 'pending', label: `变更 ${status.files.length}` };
  return { kind: 'success', label: '工作区干净' };
}

export function fileStatusLabel(file: StatusFile): string {
  if (file.conflicted) return '冲突';
  if (file.untracked) return '未跟踪';
  const code = `${file.indexStatus}${file.worktreeStatus}`.replace(/ /g, '');
  const map: Record<string, string> = {
    M: '修改',
    MM: '修改',
    A: '新增',
    AM: '新增',
    D: '删除',
    R: '重命名',
    C: '复制',
    T: '类型变更',
  };
  if (file.staged && !file.unstaged) return `已暂存 ${map[code] ?? code}`;
  if (file.unstaged) return `未暂存 ${map[code] ?? code}`;
  return code;
}

export function shortPath(path: string, max = 52): string {
  if (path.length <= max) return path;
  const parts = path.split('/');
  return `…/${parts.slice(-2).join('/')}`;
}
