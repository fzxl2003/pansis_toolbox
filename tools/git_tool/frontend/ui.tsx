import { useEffect, type ReactNode } from 'react';
import { CircleAlert, CheckCircle2, KeyRound, Loader2, X } from 'lucide-react';

import type { GithubKey } from '../../../frontend/src/api/settings';
import type { Notice } from './types';

export function Modal({
  title,
  eyebrow,
  onClose,
  children,
  footer,
  size = 'normal',
  nested = false,
}: {
  title: string;
  eyebrow?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'normal' | 'compact' | 'wide' | 'diff';
  nested?: boolean;
}) {
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className={`gt-modal-backdrop${nested ? ' gt-nested-backdrop' : ''}${size === 'diff' ? ' gt-modal-backdrop-diff' : ''}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className={`gt-modal gt-modal-${size}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header>
          <div>
            {eyebrow && <p className="gt-eyebrow">{eyebrow}</p>}
            <h3>{title}</h3>
          </div>
          <button className="gt-icon-btn" type="button" aria-label="关闭弹窗" onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        <div className="gt-modal-body">{children}</div>
        {footer && <footer>{footer}</footer>}
      </section>
    </div>
  );
}

export function ConfirmModal({
  title,
  description,
  target,
  confirmLabel = '确认执行',
  busy = false,
  onConfirm,
  onClose,
  danger = true,
  nested = false,
  children,
}: {
  title: string;
  description: string;
  target?: string;
  confirmLabel?: string;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  danger?: boolean;
  nested?: boolean;
  children?: ReactNode;
}) {
  return (
    <Modal
      title={title}
      eyebrow="DANGER ZONE"
      size="compact"
      nested={nested}
      onClose={onClose}
      footer={
        <>
          <button className="gt-btn gt-btn-ghost" type="button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <span className="gt-flex-grow" />
          <button
            className={`gt-btn ${danger ? 'gt-btn-danger' : 'gt-btn-primary'}`}
            type="button"
            onClick={onConfirm}
            disabled={busy}
          >
            {busy && <Loader2 size={14} className="gt-spin" />}
            {confirmLabel}
          </button>
        </>
      }
    >
      <div className="gt-confirm">
        <span className="gt-confirm-icon" aria-hidden="true">
          <CircleAlert size={22} />
        </span>
        <div>
          <p>{description}</p>
          {target && (
            <code className="gt-confirm-target" title={target}>
              {target}
            </code>
          )}
        </div>
      </div>
      {children}
    </Modal>
  );
}

export function KeyPickerModal({
  keys,
  selectedId,
  onSelect,
  onClose,
}: {
  keys: GithubKey[];
  selectedId: string;
  onSelect: (keyId: string) => void;
  onClose: () => void;
}) {
  return (
    <Modal title="选择 Deploy Key" eyebrow="DEPLOY KEY" size="compact" nested onClose={onClose}>
      <div className="gt-key-list">
        <button
          type="button"
          className={`gt-key-item${!selectedId ? ' is-selected' : ''}`}
          onClick={() => {
            onSelect('');
            onClose();
          }}
        >
          <span className="gt-key-icon">
            <KeyRound size={16} />
          </span>
          <span>
            <strong>不关联 Deploy Key</strong>
            <small>仅适用于不需要远端认证的操作</small>
          </span>
        </button>
        {keys.map((key) => (
          <button
            type="button"
            key={key.id}
            className={`gt-key-item${selectedId === key.id ? ' is-selected' : ''}`}
            onClick={() => {
              onSelect(key.id);
              onClose();
            }}
          >
            <span className="gt-key-icon">
              <KeyRound size={16} />
            </span>
            <span>
              <strong>{key.name}</strong>
              <small title={key.publicKey}>{key.publicKey.slice(0, 48)}…</small>
            </span>
          </button>
        ))}
        {keys.length === 0 && (
          <p className="gt-muted-note">
            当前用户还没有 Deploy Key，请先在平台设置中创建 GitHub Deploy Key。
          </p>
        )}
      </div>
    </Modal>
  );
}

export function NoticeBar({ notice, onClose }: { notice: Notice; onClose: () => void }) {
  const Icon = notice.kind === 'error' ? CircleAlert : CheckCircle2;
  return (
    <div className={`gt-alert ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
      <Icon size={16} />
      <span>{notice.text}</span>
      <button type="button" aria-label="关闭提示" onClick={onClose}>
        <X size={15} />
      </button>
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="gt-spinner">
      <Loader2 size={16} className="gt-spin" />
      {label && <span>{label}</span>}
    </span>
  );
}

export function EmptyBlock({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="gt-empty">
      {icon && <span className="gt-empty-icon">{icon}</span>}
      <strong>{title}</strong>
      {description && <p>{description}</p>}
      {action}
    </div>
  );
}

export function KeySummary({
  keys,
  keyId,
  onConfigure,
}: {
  keys: GithubKey[];
  keyId: string;
  onConfigure: () => void;
}) {
  const key = keys.find((item) => item.id === keyId);
  return (
    <div className="gt-key-summary">
      <div>
        <span>{key ? key.name : '未关联 Deploy Key'}</span>
        <small>{key ? key.publicKey.slice(0, 40) + '…' : '默认使用服务器自带密钥进行远端认证（如 ~/.ssh 密钥或 ssh-agent）'}</small>
      </div>
      <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={onConfigure}>
        配置…
      </button>
    </div>
  );
}

export function DiffView({ diff }: { diff: string }) {
  if (!diff) return <div className="gt-diff-empty">没有可显示的差异。</div>;
  return (
    <pre className="gt-diff" aria-label="差异内容">
      {diff.split('\n').map((line, index) => {
        const className = line.startsWith('+++') || line.startsWith('---')
          ? 'gt-diff-meta'
          : line.startsWith('@@')
            ? 'gt-diff-hunk'
            : line.startsWith('+')
              ? 'gt-diff-add'
              : line.startsWith('-')
                ? 'gt-diff-del'
                : '';
        return (
          <span key={index} className={className}>
            {line || ' '}
            {'\n'}
          </span>
        );
      })}
    </pre>
  );
}
