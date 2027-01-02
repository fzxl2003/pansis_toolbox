import { useEffect, useRef, useState } from 'react';
import { FileText, X } from 'lucide-react';
import { apiGet, apiPut } from '../../api/client';

const path = '/api/settings/agent-debug';
type Setting = { enabled: boolean };

export function DebugSetting() {
  const [setting, setSetting] = useState<Setting>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    apiGet<Setting>(path)
      .then(setSetting)
      .catch((e) => setError(e.message));
  }, []);
  async function change(enabled: boolean) {
    setSaving(true);
    setError('');
    try {
      setSetting(await apiPut<Setting>(path, { enabled }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="panel agent-settings">
      <label className="ag-inline">
        <input
          type="checkbox"
          checked={setting?.enabled ?? false}
          disabled={!setting || saving}
          onChange={(e) => void change(e.target.checked)}
        />
        <strong>开启对话上下文调试</strong>
      </label>
      <span className="muted">
        全站生效。所有登录用户均可查看自己对话的系统提示词、历史消息、压缩摘要和命令结果。仅管理员可更改。
      </span>
      {error && (
        <span role="alert" className="ag-test-failed">
          {error}
        </span>
      )}
    </section>
  );
}

type Message = { role: string; content?: string; tool_calls?: unknown[]; tool_call_id?: string };
type Item = {
  seq: number;
  rid: string | null;
  kind: string;
  content: string;
  created: number;
  details: {
    source?: string;
    target?: string;
    model?: string;
    approval?: boolean;
    allowed?: boolean;
    purpose?: string;
    sent?: string;
    declared?: boolean;
  };
};
type Run = {
  id: string;
  userSeq: number | null;
  started: number;
  ended: number | null;
  status: string;
  toolId?: string;
  action?: string;
  model: string;
  target?: string;
  prompt?: string;
  error?: string;
};
type Snapshot = {
  id: string;
  title: string;
  model: string;
  summaryId?: string;
  selected?: string;
  recorded: boolean;
  referencePrompt?: string;
  history: Message[];
  historyTokens: number;
  messages: Message[];
  steps: Message[][];
  tools: unknown[];
  items: Item[];
  runs: Run[];
  summaries: { id: string; through: number; content: string; created: number }[];
};
const timestamp = (seconds: number) => new Date(seconds * 1000).toLocaleString('zh-CN', { hour12: false });
const statuses: Record<string, string> = {
  completed: '已完成',
  running: '运行中',
  waiting: '等待审批',
  failed: '失败',
  cancelled: '已停止',
  timed_out: '超时',
  interrupted: '已中断',
  compacting: '压缩中',
};
function MessageCards({ messages }: { messages: Message[] }) {
  return (
    <>
      {messages.map((m, i) => {
        const label =
          m.role === 'tool'
            ? '工具返回'
            : m.tool_calls
              ? '助手调用工具'
              : m.content?.startsWith('历史摘要（仅作参考）')
                ? '压缩摘要'
                : m.content?.startsWith('历史执行记录（仅作参考）')
                  ? '历史命令结果'
                  : m.role === 'user'
                    ? '你'
                    : '助手';
        return (
          <article key={i} className={'ctx-card ctx-' + m.role}>
            <strong>{label}</strong>
            {m.tool_call_id && <small>{m.tool_call_id}</small>}
            {m.content && <pre>{m.content}</pre>}
            {m.tool_calls && <pre>{JSON.stringify(m.tool_calls, null, 2)}</pre>}
          </article>
        );
      })}
    </>
  );
}
function RunInfo({ run }: { run: Run }) {
  return (
    <div className="ctx-meta">
      {[
        run.model,
        run.toolId || (run.userSeq ? '普通对话' : '上下文压缩'),
        run.action,
        run.target,
        statuses[run.status] || run.status,
        timestamp(run.started),
      ]
        .filter(Boolean)
        .map((v, i) => (
          <span key={i}>{v}</span>
        ))}
      {run.error && <span className="ag-test-failed">{run.error}</span>}
    </div>
  );
}
function InputView({ data, choose }: { data: Snapshot; choose: (id: string) => void }) {
  const turns = data.runs.filter((r) => r.userSeq);
  const run = turns.find((r) => r.id === data.selected);
  if (!run) return <p>这条对话还没有独立运行记录。可在「当前上下文」查看已复制的历史。</p>;
  const reply = data.items.find((m) => m.rid === run.id && m.kind === 'assistant');
  return (
    <>
      <div className="ctx-pick">
        <select aria-label="选择对话轮次" value={run.id} onChange={(e) => choose(e.target.value)}>
          {turns.map((r, i) => (
            <option value={r.id} key={r.id}>
              第 {turns.length - i} 轮 ·{' '}
              {data.items.find((item) => item.seq === r.userSeq)?.content.slice(0, 48)}
            </option>
          ))}
        </select>
        <RunInfo run={run} />
      </div>
      <article className="ctx-card ctx-prompt">
        <strong>系统提示词</strong>
        <span className="ctx-badge">
          {run.prompt ? '已保存原文' : data.referencePrompt ? '按当前规则推断' : '未存档'}
        </span>
        <p>
          {run.prompt
            ? 'Toolbox 会在你的消息前加入这段指令，用来说明助手的身份和权限。'
            : data.referencePrompt
              ? '这轮没有保存提示词原文。下方展示当前普通对话使用的指令，历史版本可能不同。'
              : '这轮没有保存提示词，无法核实当时的工具指令。'}
        </p>
        {(run.prompt || data.referencePrompt) && <pre>{run.prompt || data.referencePrompt}</pre>}
      </article>
      {data.tools.length > 0 && (
        <details className="ctx-card">
          <summary>可用工具 · {data.tools.length}</summary>
          <pre>{JSON.stringify(data.tools, null, 2)}</pre>
        </details>
      )}
      <h3>{data.recorded ? '发送给模型的消息' : '本轮及此前的原始消息'}</h3>
      {!data.recorded && <p>没有完整请求记录。下方根据历史整理，无法确认当时使用了哪些消息或摘要。</p>}
      <MessageCards messages={data.messages} />
      {data.steps.map((step, i) => (
        <div className="ctx-stack" key={i}>
          <h3>第 {i + 2} 次请求追加的内容</h3>
          <MessageCards messages={step} />
        </div>
      ))}
      {reply && (
        <>
          <h3>本轮回答</h3>
          <article className="ctx-card">
            <pre>{reply.content}</pre>
          </article>
        </>
      )}
    </>
  );
}
function Archive({ data }: { data: Snapshot }) {
  return (
    <>
      <details className="ctx-card">
        <summary>运行记录与系统提示词 · {data.runs.length}</summary>
        {data.runs.map((r) => (
          <div key={r.id} className="ctx-run">
            <RunInfo run={r} />
            <pre>{r.prompt || '本轮没有保存提示词原文'}</pre>
          </div>
        ))}
      </details>
      <details className="ctx-card">
        <summary>压缩摘要 · {data.summaries.length}</summary>
        {data.summaries.length === 0 && <p>这条对话尚未压缩。</p>}
        {data.summaries.map((s) => (
          <div key={s.id} className="ctx-run">
            <strong>{s.id === data.summaryId ? '正在使用' : '历史摘要'}</strong>
            <small>
              截至 #{s.through} · {timestamp(s.created)}
            </small>
            <pre>{s.content}</pre>
          </div>
        ))}
      </details>
      <h3>原始消息 · {data.items.length} 条</h3>
      {data.items.map((m) => {
        const d = m.details;
        return (
          <article key={m.seq} className={'ctx-card ctx-' + m.kind}>
            <strong>
              #{m.seq} · {m.kind === 'user' ? '你' : m.kind === 'command' ? '远程命令' : '助手'}
            </strong>
            <small>{[d.source, d.model, d.target, timestamp(m.created)].filter(Boolean).join(' · ')}</small>
            <pre>{m.content}</pre>
            {m.kind === 'command' && (
              <>
                <p>
                  {d.declared ? '预设命令' : '自拟命令'} ·{' '}
                  {d.approval ? (d.allowed ? '已批准' : '已拒绝') : '自动执行'} · {d.purpose}
                </p>
                <details>
                  <summary>发送给模型的结果</summary>
                  <pre>{d.sent || '未确认发送'}</pre>
                </details>
              </>
            )}
          </article>
        );
      })}
    </>
  );
}
function ContextDialog({ cid, close }: { cid: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<Snapshot>();
  const [tab, setTab] = useState(0);
  const [runId, choose] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setData(undefined);
    apiGet<Snapshot>(
      '/api/conversations/' + cid + '/context' + (runId ? '?runId=' + encodeURIComponent(runId) : ''),
      controller.signal,
    )
      .then((d) => {
        if (!controller.signal.aborted) {
          setData(d);
          if (!d.selected) setTab(1);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [cid, runId]);
  useEffect(() => {
    body.current?.scrollTo(0, 0);
  }, [tab, data]);
  return (
    <dialog
      ref={dialog}
      className="modal-panel ag-context-dialog"
      aria-labelledby="ag-context-title"
      onCancel={close}
    >
      <header className="modal-header">
        <div>
          <h2 id="ag-context-title">对话上下文</h2>
          <small>{data?.title}</small>
        </div>
        <button className="chip" type="button" aria-label="关闭" onClick={close}>
          <X size={16} />
        </button>
      </header>
      <nav aria-label="上下文视图">
        {['按轮查看', '当前上下文', '完整记录'].map((label, i) => (
          <button type="button" key={label} aria-pressed={tab === i} onClick={() => setTab(i)}>
            {label}
          </button>
        ))}
      </nav>
      <div className="ctx-stack ctx-body" ref={body}>
        {!data ? (
          <p role="status">{error || '正在读取上下文…'}</p>
        ) : tab === 0 ? (
          <InputView data={data} choose={choose} />
        ) : tab === 1 ? (
          <>
            <h3>可用于下一轮的历史 · 约 {data.historyTokens} tokens</h3>
            <p>
              这里包括最新回答{data.summaryId ? '和当前摘要' : ''}
              。估算仅计算历史内容。下一轮还会根据入口加入系统提示词、工具和你的新消息。
            </p>
            <MessageCards messages={data.history} />
          </>
        ) : (
          <Archive data={data} />
        )}
      </div>
      {data && <footer>对话 ID · {data.id}</footer>}
    </dialog>
  );
}

export function ContextDebug({ cid }: { cid: string }) {
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let request: AbortController | undefined;
    function check() {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      apiGet<Setting>(path, controller.signal)
        .catch(() => ({ enabled: false }))
        .then((s) => {
          if (controller.signal.aborted) return;
          setEnabled(s.enabled);
          if (!s.enabled) setOpen(false);
        });
    }
    check();
    const timer = window.setInterval(check, 15000);
    window.addEventListener('focus', check);
    return () => {
      request?.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, []);
  if (!enabled) return null;
  return (
    <>
      <button type="button" className="ag-link" onClick={() => setOpen(true)}>
        <FileText size={14} />
        查看上下文
      </button>
      {open && <ContextDialog cid={cid} close={() => setOpen(false)} />}
    </>
  );
}
