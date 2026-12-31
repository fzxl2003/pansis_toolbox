import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { AlertCircle, ChevronDown, Loader2, Plus, RotateCw, SquareTerminal, Trash2 } from 'lucide-react';

import { apiDelete, apiGet, apiPost } from '../../../frontend/src/api/client';
import { API, errorMessage } from './utils';
import { ConfirmModal, Modal } from './ui';

type ConnectionStatus = 'connecting' | 'connected' | 'error' | 'closed';
type SavedCommand = { id: string; name: string; command: string; createdAt: string; updatedAt: string };

const BUILTIN_COMMANDS = [
  { name: '查看状态', command: 'git status' },
  { name: '提交图', command: 'git log --oneline --graph --decorate --all' },
  { name: '分支列表', command: 'git branch -a' },
  { name: '工作区差异', command: 'git diff' },
  { name: 'Stash 列表', command: 'git stash list' },
];

export function TerminalTab({
  repoId,
  repoPath,
  serverName,
  notify,
}: {
  repoId: string;
  repoPath: string;
  serverName: string;
  notify: (text: string, error?: boolean) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [errorMsg, setErrorMsg] = useState('');
  const [reconnectKey, setReconnectKey] = useState(0);

  const [commandsOpen, setCommandsOpen] = useState(false);
  const [customCommands, setCustomCommands] = useState<SavedCommand[]>([]);
  const [commandsModalOpen, setCommandsModalOpen] = useState(false);
  const [newCommandName, setNewCommandName] = useState('');
  const [newCommandText, setNewCommandText] = useState('');
  const [commandError, setCommandError] = useState('');
  const [commandSaving, setCommandSaving] = useState(false);
  const [deleteCommandTarget, setDeleteCommandTarget] = useState<SavedCommand | null>(null);
  const [deleteCommandBusy, setDeleteCommandBusy] = useState(false);

  async function loadCommands() {
    try {
      const result = await apiGet<{ commands: SavedCommand[] }>(`${API}/terminal-commands`);
      setCustomCommands(result.commands);
    } catch {
      // Non-fatal: built-in commands remain available.
    }
  }

  useEffect(() => {
    void loadCommands();
  }, []);

  useEffect(() => {
    if (!commandsOpen) return undefined;
    function onPointerDown(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setCommandsOpen(false);
      }
    }
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [commandsOpen]);

  useEffect(() => {
    if (!containerRef.current) return;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace',
      theme: {
        background: '#0f172a',
        foreground: '#e2e8f0',
        cursor: '#e2e8f0',
        selectionBackground: '#334155',
        black: '#1e293b',
        red: '#f87171',
        green: '#4ade80',
        yellow: '#facc15',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#e2e8f0',
        brightBlack: '#475569',
        brightRed: '#fca5a5',
        brightGreen: '#86efac',
        brightYellow: '#fde047',
        brightBlue: '#93c5fd',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#f8fafc',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);
    try {
      fit.fit();
    } catch {
      // ignore initial fit failure before layout settles
    }
    termRef.current = term;
    fitRef.current = fit;

    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const params = new URLSearchParams({
      repositoryId: repoId,
      cols: String(term.cols || 80),
      rows: String(term.rows || 24),
    });
    const url = `${protocol}://${window.location.host}/api/tools/git-tool/ws/terminal?${params.toString()}`;
    const ws = new WebSocket(url);
    wsRef.current = ws;
    setStatus('connecting');
    setErrorMsg('');
    let gotServerError = false;

    ws.onopen = () => {
      setStatus('connected');
    };
    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);
        if (message.type === 'output') {
          term.write(message.data);
        } else if (message.type === 'status') {
          if (message.status === 'connected') setStatus('connected');
          else if (message.status === 'closed') setStatus('closed');
        } else if (message.type === 'error') {
          gotServerError = true;
          setErrorMsg(message.message || '终端连接错误');
          setStatus('error');
        }
      } catch {
        // ignore non-JSON frames
      }
    };
    ws.onclose = (event) => {
      if (!gotServerError && event.code !== 1000) {
        if (event.code === 4401) {
          setErrorMsg('未登录或登录已过期，请刷新页面重新登录');
        } else if (event.code === 4404) {
          setErrorMsg('仓库或 SSH 服务器不可访问');
        } else if (event.reason) {
          setErrorMsg(event.reason);
        }
      }
      setStatus((previous) => (previous === 'error' ? previous : 'closed'));
    };
    ws.onerror = () => {
      setErrorMsg((previous) => previous || 'WebSocket 连接失败，请检查后端服务是否正常');
      setStatus('error');
    };

    const inputDisposable = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols, rows }));
      }
    });
    const pingTimer = window.setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, 25000);

    return () => {
      inputDisposable.dispose();
      resizeDisposable.dispose();
      window.clearInterval(pingTimer);
      try {
        ws.close();
      } catch {
        // ignore
      }
      try {
        term.dispose();
      } catch {
        // ignore
      }
      termRef.current = null;
      fitRef.current = null;
      wsRef.current = null;
    };
  }, [repoId, reconnectKey]);

  useEffect(() => {
    if (!containerRef.current) return;
    const observer = new ResizeObserver(() => {
      if (resizeTimerRef.current) window.clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = window.setTimeout(() => {
        try {
          fitRef.current?.fit();
        } catch {
          // ignore
        }
      }, 100);
    });
    observer.observe(containerRef.current);
    return () => {
      observer.disconnect();
      if (resizeTimerRef.current) window.clearTimeout(resizeTimerRef.current);
    };
  }, []);

  function insertCommand(command: string) {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      notify('终端当前未连接，无法插入命令。', true);
      return;
    }
    ws.send(JSON.stringify({ type: 'input', data: command }));
    setCommandsOpen(false);
    termRef.current?.focus();
  }

  async function createCommand(event: React.FormEvent) {
    event.preventDefault();
    if (!newCommandName.trim() || !newCommandText.trim()) return;
    setCommandSaving(true);
    setCommandError('');
    try {
      const result = await apiPost<{ command: SavedCommand }>(`${API}/terminal-commands`, {
        name: newCommandName.trim(),
        command: newCommandText.trim(),
      });
      setCustomCommands((current) =>
        [...current, result.command].sort((a, b) => a.name.localeCompare(b.name)),
      );
      setNewCommandName('');
      setNewCommandText('');
      notify('已添加快捷命令。');
    } catch (exc) {
      setCommandError(errorMessage(exc));
    } finally {
      setCommandSaving(false);
    }
  }

  async function deleteCommand(target: SavedCommand) {
    setDeleteCommandBusy(true);
    try {
      await apiDelete(`${API}/terminal-commands/${encodeURIComponent(target.id)}`);
      setCustomCommands((current) => current.filter((item) => item.id !== target.id));
      setDeleteCommandTarget(null);
      notify(`已删除快捷命令「${target.name}」。`);
    } catch (exc) {
      notify(errorMessage(exc), true);
    } finally {
      setDeleteCommandBusy(false);
    }
  }

  const statusText: Record<ConnectionStatus, string> = {
    connecting: '连接中',
    connected: '已连接',
    error: '连接错误',
    closed: '已断开',
  };
  const canInsert = status === 'connected';

  return (
    <section className="gt-panel gt-terminal-panel">
      <header className="gt-terminal-toolbar">
        <div className="gt-terminal-title">
          <SquareTerminal size={15} />
          <strong>终端</strong>
          <span title={repoPath}>{serverName || 'SSH 服务器'} · <code>{repoPath}</code></span>
        </div>
        <div className="gt-terminal-toolbar-right">
          <div className="gt-terminal-commands-wrap" ref={menuRef}>
            <button
              className="gt-btn gt-btn-secondary gt-btn-sm"
              type="button"
              aria-expanded={commandsOpen}
              onClick={() => setCommandsOpen((value) => !value)}
            >
              快捷命令<ChevronDown size={12} />
            </button>
            {commandsOpen && (
              <div className="gt-terminal-commands-menu" role="menu">
                <div className="gt-terminal-menu-section">预设命令（点击仅插入，不自动执行）</div>
                {BUILTIN_COMMANDS.map((item) => (
                  <button
                    type="button"
                    key={item.command}
                    className="gt-terminal-menu-item"
                    role="menuitem"
                    disabled={!canInsert}
                    title={canInsert ? `插入：${item.command}` : '终端未连接'}
                    onClick={() => insertCommand(item.command)}
                  >
                    <strong>{item.name}</strong>
                    <code>{item.command}</code>
                  </button>
                ))}
                {customCommands.length > 0 && (
                  <>
                    <div className="gt-terminal-menu-section">自定义命令</div>
                    {customCommands.map((item) => (
                      <button
                        type="button"
                        key={item.id}
                        className="gt-terminal-menu-item"
                        role="menuitem"
                        disabled={!canInsert}
                        title={canInsert ? `插入：${item.command}` : '终端未连接'}
                        onClick={() => insertCommand(item.command)}
                      >
                        <strong>{item.name}</strong>
                        <code>{item.command}</code>
                      </button>
                    ))}
                  </>
                )}
                <div className="gt-terminal-menu-footer">
                  <button
                    className="gt-link-btn"
                    type="button"
                    onClick={() => {
                      setCommandsOpen(false);
                      setCommandError('');
                      setCommandsModalOpen(true);
                    }}
                  >
                    管理自定义命令…
                  </button>
                </div>
              </div>
            )}
          </div>
          <div className="gt-terminal-status-group">
            <span className={`gt-terminal-status is-${status}`}>
              {status === 'connecting' && <Loader2 size={12} className="gt-spin" />}
              {status === 'error' && <AlertCircle size={12} />}
              {statusText[status]}
            </span>
            {(status === 'closed' || status === 'error') && (
              <button
                className="gt-btn gt-btn-secondary gt-btn-sm"
                type="button"
                onClick={() => setReconnectKey((value) => value + 1)}
              >
                <RotateCw size={12} />重连
              </button>
            )}
          </div>
        </div>
      </header>
      <div className="gt-terminal-wrapper">
        <div ref={containerRef} className="gt-terminal-container" />
        {status === 'error' && errorMsg && (
          <div className="gt-terminal-overlay">
            <AlertCircle size={24} />
            <span>{errorMsg}</span>
            <button
              className="gt-btn gt-btn-primary gt-btn-sm"
              type="button"
              onClick={() => setReconnectKey((value) => value + 1)}
            >
              <RotateCw size={12} />重连
            </button>
          </div>
        )}
      </div>

      {commandsModalOpen && (
        <Modal
          title="自定义快捷命令"
          eyebrow="TERMINAL COMMANDS"
          size="normal"
          onClose={() => setCommandsModalOpen(false)}
          footer={
            <>
              <span className="gt-muted-note">快捷命令仅插入到终端，不会自动回车执行</span>
              <span className="gt-flex-grow" />
              <button className="gt-btn gt-btn-secondary" type="button" onClick={() => setCommandsModalOpen(false)}>关闭</button>
            </>
          }
        >
          {commandError && <div className="gt-alert error" role="alert">{commandError}</div>}
          <div className="gt-terminal-cmd-list">
            {customCommands.length === 0 ? (
              <div className="gt-ref-empty">暂无自定义快捷命令</div>
            ) : customCommands.map((item) => (
              <div className="gt-terminal-cmd-row" key={item.id}>
                <div>
                  <strong>{item.name}</strong>
                  <code>{item.command}</code>
                </div>
                <button
                  className="gt-icon-btn gt-danger"
                  type="button"
                  aria-label={`删除快捷命令 ${item.name}`}
                  title="删除快捷命令"
                  onClick={() => setDeleteCommandTarget(item)}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
          <form className="gt-terminal-cmd-form" onSubmit={createCommand}>
            <label className="gt-field">
              <span>命令名称</span>
              <input
                className="gt-input"
                value={newCommandName}
                maxLength={80}
                placeholder="例如：查看最近提交"
                onChange={(event) => setNewCommandName(event.target.value)}
              />
            </label>
            <label className="gt-field">
              <span>命令内容（单行）</span>
              <input
                className="gt-input"
                value={newCommandText}
                maxLength={500}
                placeholder="git log -5 --oneline"
                onChange={(event) => setNewCommandText(event.target.value)}
              />
            </label>
            <div className="gt-form-actions-right">
              <button
                className="gt-btn gt-btn-primary"
                type="submit"
                disabled={commandSaving || !newCommandName.trim() || !newCommandText.trim()}
              >
                {commandSaving ? <Loader2 size={14} className="gt-spin" /> : <Plus size={14} />}
                添加命令
              </button>
            </div>
          </form>
          {deleteCommandTarget && (
            <ConfirmModal
              nested
              title="删除快捷命令"
              description="删除后将不再显示该自定义快捷命令。"
              target={`${deleteCommandTarget.name} · ${deleteCommandTarget.command}`}
              confirmLabel="删除命令"
              busy={deleteCommandBusy}
              onClose={() => setDeleteCommandTarget(null)}
              onConfirm={() => void deleteCommand(deleteCommandTarget)}
            />
          )}
        </Modal>
      )}
    </section>
  );
}
