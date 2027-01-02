import { type ComponentType, useState, useEffect, useRef, useCallback } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  MessagesSquare,
  PanelLeft,
  Plus,
  Search,
  ArrowUp,
  Square,
  Copy,
  Trash2,
  Clock3,
  Terminal,
  ChevronDown,
  Shrink,
  Server,
  LoaderCircle,
  X,
  Settings,
  CheckCircle2,
  CircleAlert,
} from 'lucide-react';
import { apiGet, apiPost, apiDelete, ApiError } from '../../api/client';
import { fetchSshServers, type SshServer } from '../../api/settings';
import { LoginPanel } from '../../components/LoginPanel';
import { profilesPath, type Profile } from './AgentSettings';
import { ContextDebug } from './ContextDebug';
import './agent.css';

type Session = {
  id: string;
  title: string;
  temporary: number;
  toolName: string | null;
  updated: number;
  expires: number | null;
  profileId: string;
  model?: string;
  source?: string;
  status?: string;
};
type Run = {
  id: string;
  status: string;
  error?: string;
  ended: number | null;
  serverId: string;
  toolId: string;
};
type Call = {
  id: string;
  command: string;
  purpose: string;
  target: string;
  declared: boolean;
  approval: boolean;
  allowed: boolean;
  delivery: string;
};
type Item = {
  rid: string | null;
  seq: number;
  kind: string;
  content: string;
  created: number;
  details: Call & {
    source?: string;
    model?: string;
    hidden?: boolean;
    toolId?: string;
    structured?: boolean;
  };
};
type Detail = Session & {
  items: Item[];
  run: Run | null;
  tokens: number;
  summary?: { content: string; through: number };
};
type Progress = { partial?: string; progress?: string; approval?: Call; done?: boolean };
type Mode = 'new' | 'continue' | 'copy';
export type AgentEntry = {
  id: string;
  path: string;
  title: string;
  modes: Mode[];
  ssh?: boolean;
  retention?: string[];
  structured?: { path: string; label: string; Result: ComponentType<{ runId: string }> };
  presets: { label: string; text: string }[];
};
const base = '/api/conversations';
const dateText = (t: number) =>
  new Date(t * 1000).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

export function useAgentRun(id: string | undefined, refresh: () => void) {
  const [event, setEvent] = useState<Progress>({});
  useEffect(() => {
    setEvent({});
    if (!id) return;
    let phase = '';
    const stream = new EventSource('/api/agent/runs/' + id + '/events');
    stream.onmessage = (e) => {
      const update = JSON.parse(e.data) as Progress;
      if (update.done) stream.close();
      setEvent(update);
      if (update.done || phase !== update.progress) {
        phase = update.progress || '';
        refresh();
      }
    };
    stream.onerror = () => {
      setEvent({ progress: '正在重新连接…' });
      refresh();
    };
    return () => stream.close();
  }, [id, refresh]);
  return event;
}

function Command({ item, cid }: { item: Item; cid: string }) {
  const [content, setContent] = useState<string>();
  const [open, setOpen] = useState(false);
  const d = item.details;
  async function toggle() {
    setOpen(!open);
    if (open || content) return;
    try {
      const data = await apiGet<{ content: string }>(
        base + '/' + cid + '/messages/' + item.seq + '/delivery',
      );
      setContent(data.content || '未确认发送');
    } catch (e) {
      setContent((e as Error).message);
    }
  }
  return (
    <div className="ag-command">
      <div className="ag-line">
        <Terminal size={15} />
        <strong>{d.declared ? '预设命令' : '自拟命令'}</strong> ·{' '}
        {d.approval ? (d.allowed ? '用户批准' : '已拒绝') : '自动执行'} <small>{d.target}</small>
      </div>
      <pre>{item.content}</pre>
      <span>{d.purpose}</span>
      {d.delivery === 'sent' ? (
        <button className="ag-link" onClick={toggle}>
          <ChevronDown size={14} />
          {open ? '收起' : '查看发送内容'}
        </button>
      ) : (
        <small>未确认发送</small>
      )}
      {open && <pre>{content || '读取中…'}</pre>}
    </div>
  );
}

export function ConversationView({ entry }: { entry?: AgentEntry }) {
  const nav = useNavigate();
  const params = useParams();
  const [query, setQuery] = useSearchParams();
  const cid = entry ? query.get('chat') || '' : params.id || '';
  const [history, setHistory] = useState<Session[]>([]);
  const [detail, setDetail] = useState<Detail>();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [servers, setServers] = useState<SshServer[]>([]);
  const [choice, setProfile] = useState('');
  const [serverId, setServer] = useState('');
  const [filter, setFilter] = useState('');
  const [kind, setKind] = useState('');
  const [temporary, setTemporary] = useState(
    entry?.retention?.length === 1 && entry.retention[0] === 'temporary',
  );
  const [copy, setCopy] = useState(false);
  const [structured, setStructured] = useState(false);
  const Result = entry?.structured?.Result;
  const [draft, setDraft] = useState('');
  const [drawer, setDrawer] = useState(false);
  const [error, setError] = useState('');
  const [login, setLogin] = useState(false);
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);
  const messages = useRef<HTMLDivElement>(null);
  const current = detail?.id === cid ? detail : undefined;
  const busy = current?.run && !current.run.ended ? current.run : null;
  const profile = profiles.find((p) => choice === p.id || choice.startsWith(p.id + '/'));
  const selected = profile?.models.find(
    (m, i) => choice === profile.id + '/' + m.model || (choice === profile.id && i === profile.defaultIndex),
  );
  const choiceId = selected && profile ? profile.id + '/' + selected.model : '';
  const showError = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.status === 401) setLogin(true);
    else setError((e as Error).message);
  }, []);
  const refresh = useCallback(() => {
    const stamp = ++seq.current;
    Promise.all([apiGet<Session[]>(base), cid ? apiGet<Detail>(base + '/' + cid) : undefined])
      .then(([rows, d]) => {
        if (seq.current !== stamp) return;
        setHistory(rows);
        setDetail(d);
        if (d) {
          setProfile((p) => p || (d.model ? d.profileId + '/' + d.model : d.profileId));
          if (entry && d.run?.toolId === entry.id) setServer((s) => s || d.run!.serverId);
        }
      })
      .catch((e) => {
        if (seq.current === stamp) showError(e);
      })
      .finally(() => {
        if (seq.current === stamp) setLoading(false);
      });
  }, [cid, entry, showError]);
  const event = useAgentRun(busy?.id, refresh);
  useEffect(() => {
    setLoading(true);
    setError('');
    setDetail(undefined);
    setProfile('');
    setServer('');
    setDraft('');
    setCopy(!!entry && !entry.modes.includes('continue'));
    setDrawer(false);
    refresh();
    const onFocus = () => refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      seq.current++;
      window.removeEventListener('focus', onFocus);
    };
  }, [cid, refresh, entry]);
  useEffect(() => {
    apiGet<Profile[]>(profilesPath).then(setProfiles).catch(showError);
    if (entry?.ssh)
      fetchSshServers()
        .then((d) => setServers(d.servers))
        .catch(showError);
  }, [entry, showError]);
  useEffect(() => {
    if (!cid && profiles.length) setProfile((prev) => prev || profiles[0].id);
  }, [cid, profiles]);
  useEffect(() => {
    if (messages.current) messages.current.scrollTop = messages.current.scrollHeight;
  }, [current?.items.length, event.approval?.id, event.partial]);
  function choose(id: string) {
    setDrawer(false);
    if (entry) setQuery(id ? { chat: id } : {});
    else nav('/conversations' + (id ? '/' + id : ''));
  }
  async function action(fn: () => Promise<void>) {
    setError('');
    setSending(true);
    try {
      await fn();
    } catch (e) {
      showError(e);
    } finally {
      setSending(false);
    }
  }
  function send(compact = false) {
    if (!profile || !selected || sending || busy || (!compact && !draft.trim())) return;
    if (!compact && entry?.ssh && !serverId) {
      setError('请先选择 SSH 服务器');
      return;
    }
    const body = {
      profileId: profile.id,
      model: selected.model,
      mode: cid ? (copy ? 'copy' : 'continue') : 'new',
      conversationId: cid || null,
      text: draft,
      temporary,
      serverId: !compact && entry?.ssh ? serverId : '',
      acceptEndpointChange: false,
    };
    const url = compact
      ? base + '/' + cid + '/compact'
      : structured && entry?.structured
        ? entry.structured.path
        : entry?.path || (cid ? base + '/' + cid + '/turns' : base);
    void action(async () => {
      const submit = () => apiPost<{ conversationId: string }>(url, body);
      const res = await submit().catch((e) => {
        if (e.code === 'ENDPOINT' && confirm(e.message)) {
          body.acceptEndpointChange = true;
          return submit();
        }
        throw e;
      });
      if (!compact) setDraft('');
      if (res.conversationId === cid) refresh();
      else choose(res.conversationId);
    });
  }
  function remove() {
    if (confirm('永久删除这条对话和关联文件？已有副本不受影响。'))
      void action(async () => {
        await apiDelete(base + '/' + cid);
        choose('');
      });
  }
  const visible = history.filter(
    (h) =>
      (!entry?.retention || entry.retention.includes(h.temporary ? 'temporary' : 'persistent')) &&
      (h.title + ' ' + (h.toolName || '用户')).toLowerCase().includes(filter.toLowerCase()) &&
      (!kind ||
        (kind === 'temp'
          ? h.temporary
          : kind === 'long'
            ? !h.temporary
            : kind === 'user'
              ? !h.toolName
              : !!h.toolName)),
  );
  const ap = event.approval;
  const usage = current && selected ? Math.ceil((current.tokens / selected.window) * 100) : 0;
  const canNew = !entry || entry.modes.includes('new');
  const canSelect = !entry || entry.modes.some((m) => m !== 'new');
  if (login) return <LoginPanel />;
  return (
    <div className={'ag-root' + (entry ? ' ag-demo' : '')}>
      <header className="ag-title">
        <button className="ag-icon ag-mobile" aria-label="打开对话列表" onClick={() => setDrawer(true)}>
          <PanelLeft size={19} />
        </button>
        <h1>{entry?.title || '对话'}</h1>
        <Link className="ag-link" to="/settings#agent">
          <Settings size={16} />
          模型配置
        </Link>
      </header>
      <div className={'ag-layout' + (drawer ? ' ag-open' : '')}>
        {drawer && <button className="ag-scrim" aria-label="关闭列表" onClick={() => setDrawer(false)} />}
        <aside className="ag-history">
          <div className="ag-line">
            {canNew && (
              <button
                className="primary-button"
                onClick={() => {
                  choose('');
                  setDraft('');
                  setTemporary(entry?.retention?.length === 1 && entry.retention[0] === 'temporary');
                }}
              >
                <Plus size={17} />
                新建对话
              </button>
            )}
            <button className="ag-icon ag-mobile" onClick={() => setDrawer(false)} aria-label="关闭">
              <X size={17} />
            </button>
          </div>
          {canSelect && (
            <>
              <label className="ag-search">
                <Search size={15} />
                <input
                  placeholder="搜索标题或来源"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              </label>
              <select aria-label="筛选对话" value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="">全部对话</option>
                <option value="user">用户发起</option>
                <option value="tool">工具发起</option>
                <option value="temp">临时对话</option>
                <option value="long">长期对话</option>
              </select>
              <div className="ag-rows">
                {visible.map((h) => (
                  <button key={h.id} className={h.id === cid ? 'selected' : ''} onClick={() => choose(h.id)}>
                    <strong>{h.title}</strong>
                    <small>
                      {h.toolName || '用户'} · {h.temporary ? '临时' : '长期'} · {dateText(h.updated)}
                    </small>
                  </button>
                ))}
                {!visible.length && (
                  <p className="muted">
                    {loading ? '正在加载…' : filter || kind ? '没有匹配的对话' : '暂无对话'}
                  </p>
                )}
              </div>
            </>
          )}
        </aside>
        <section className="ag-work">
          <div className="ag-bar">
            <select
              value={choiceId}
              aria-label="模型配置"
              disabled={!!busy}
              onChange={(e) => setProfile(e.target.value)}
            >
              <option value="" disabled>
                选择模型配置
              </option>
              {profiles.map((p) => (
                <optgroup key={p.id} label={p.name}>
                  {p.models.map((m) => (
                    <option key={m.model} value={p.id + '/' + m.model}>
                      {p.name} · {m.model}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            {current ? (
              <>
                <span className="ag-tag">
                  {current.toolName || '用户'}发起 · {current.temporary ? '临时' : '长期'}
                  {current.source ? ' · 副本' : ''}
                </span>
                {!entry && (
                  <>
                    <button
                      className="ag-icon"
                      disabled={!!busy || sending}
                      title="复制对话"
                      aria-label="复制对话"
                      onClick={() =>
                        action(async () =>
                          choose(
                            (await apiPost<{ conversationId: string }>(base + '/' + cid + '/copy', {}))
                              .conversationId,
                          ),
                        )
                      }
                    >
                      <Copy size={16} />
                    </button>
                    <button
                      className="ag-icon"
                      disabled={!!busy || sending}
                      title="删除对话"
                      aria-label="删除对话"
                      onClick={remove}
                    >
                      <Trash2 size={16} />
                    </button>
                  </>
                )}
              </>
            ) : (
              <label className="ag-inline">
                <input
                  type="checkbox"
                  disabled={entry?.retention?.length === 1}
                  checked={temporary}
                  onChange={(e) => setTemporary(e.target.checked)}
                />
                <Clock3 size={14} />
                临时对话
              </label>
            )}
          </div>
          {entry && (
            <div className="ag-remote">
              {entry.ssh && (
                <>
                  <Server size={16} />
                  <select
                    disabled={!!busy}
                    aria-label="SSH 服务器"
                    value={serverId}
                    onChange={(e) => setServer(e.target.value)}
                  >
                    <option value="">选择 SSH 服务器</option>
                    {servers
                      .filter((s) => s.enabled)
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} · {s.host}
                        </option>
                      ))}
                  </select>
                </>
              )}
              {cid && canSelect && (
                <select
                  aria-label="上下文使用方式"
                  disabled={!!busy}
                  value={copy ? 'copy' : 'continue'}
                  onChange={(e) => setCopy(e.target.value === 'copy')}
                >
                  {entry.modes.includes('continue') && <option value="continue">继续原对话</option>}
                  {entry.modes.includes('copy') && <option value="copy">复制后继续</option>}
                </select>
              )}
              {entry.structured && (
                <select
                  aria-label="输出方式"
                  value={structured ? 'structured' : 'text'}
                  disabled={!!busy || sending}
                  onChange={(e) => setStructured(e.target.value === 'structured')}
                >
                  <option value="text">普通对话</option>
                  <option value="structured">{entry.structured.label}</option>
                </select>
              )}
              {entry.ssh && !servers.length && (
                <Link to="/settings#ssh" className="ag-link">
                  配置服务器
                </Link>
              )}
            </div>
          )}
          <div className="ag-messages" ref={messages}>
            {loading ? (
              <p>正在加载…</p>
            ) : !current ? (
              <div className="ag-empty">
                <div className="ag-mark">{entry ? <Terminal size={29} /> : <MessagesSquare size={28} />}</div>
                <h2>{entry?.ssh ? '从一次服务器检查开始' : '新对话'}</h2>
                <p>
                  {entry?.ssh
                    ? '选择服务器，用下方示例填写任务，或描述要排查的问题。'
                    : '在这里提问，或从历史对话中继续。远程操作请在对应工具中发起。'}
                </p>
                {!profiles.length && (
                  <Link className="secondary-button" to="/settings#agent">
                    添加个人模型配置
                  </Link>
                )}
              </div>
            ) : (
              <>
                {current.items.map((i) => (
                  <div key={i.seq}>
                    {i.kind === 'command' ? (
                      <Command item={i} cid={cid} />
                    ) : (
                      <article className={'ag-message ' + i.kind}>
                        <small>
                          {i.details.source || i.details.model} · {dateText(i.created)}
                        </small>
                        {Result &&
                        i.rid &&
                        i.details.toolId === entry?.id &&
                        i.details.hidden &&
                        i.details.structured &&
                        busy?.id !== i.rid ? (
                          <Result runId={i.rid} />
                        ) : (
                          <div>{i.content}</div>
                        )}
                      </article>
                    )}
                    {i.seq === current.summary?.through && (
                      <details className="ag-summary">
                        <summary>已压缩前面的上下文 · 查看摘要</summary>
                        <p>{current.summary.content}</p>
                        <button
                          className="chip"
                          disabled={!!busy || sending}
                          onClick={() =>
                            action(async () => {
                              await apiPost(base + '/' + cid + '/restore', {});
                              refresh();
                            })
                          }
                        >
                          恢复上一版上下文
                        </button>
                      </details>
                    )}
                  </div>
                ))}
              </>
            )}
            {busy && event.partial && (
              <article className="ag-message assistant">
                <small>{selected?.model}</small>
                <div>{event.partial}</div>
              </article>
            )}
          </div>
          <div className="ag-foot">
            {(error || current?.run?.error) && (
              <div className="ag-alert" role="alert">
                <CircleAlert size={15} />
                {error || current?.run?.error}
              </div>
            )}
            {busy && (
              <div className="ag-line" role="status">
                <LoaderCircle size={15} className="ag-spin" />
                {event.progress || '准备中…'}
              </div>
            )}
            {busy && ap && (
              <div className="ag-approval">
                <strong>等待审批 · {ap.target}</strong>
                <pre>{ap.command}</pre>
                <p>{ap.purpose}</p>
                {entry && busy.toolId === entry.id ? (
                  <div className="ag-inline">
                    {[false, true].map((allow) => (
                      <button
                        key={String(allow)}
                        disabled={sending}
                        className={allow ? 'primary-button' : 'secondary-button'}
                        onClick={() =>
                          action(async () => {
                            await apiPost('/api/agent/runs/' + busy.id + '/decision', {
                              approvalId: ap.id,
                              allow,
                            });
                          })
                        }
                      >
                        {allow ? (
                          <>
                            <CheckCircle2 size={15} />
                            允许本次执行
                          </>
                        ) : (
                          '拒绝'
                        )}
                      </button>
                    ))}
                  </div>
                ) : (
                  <Link className="ag-link" to={'/tools/' + busy.toolId + '?chat=' + cid}>
                    回到工具处理审批
                  </Link>
                )}
              </div>
            )}
            {entry && (
              <>
                <div className="ag-inline">
                  {entry.presets.map((p) => (
                    <button key={p.label} className="chip" disabled={!!busy} onClick={() => setDraft(p.text)}>
                      {p.label}
                    </button>
                  ))}
                </div>
                {entry.ssh && <small>命令输出将原样发送到所选模型，可能包含敏感数据。</small>}
              </>
            )}
            {current && (
              <div className="ag-info">
                <span>上下文 {selected ? '约 ' + usage + '%' : '未知'}</span>
                <progress max={100} value={usage} />
                <button
                  className="ag-link"
                  disabled={!selected || sending || !!busy || copy}
                  onClick={() => send(true)}
                >
                  <Shrink size={14} />
                  压缩上下文
                </button>
                <ContextDebug key={cid} cid={cid} />
                {current.expires && <small>{dateText(current.expires)} 到期</small>}
              </div>
            )}
            {!current && temporary && <small>空闲 24 小时后自动清理</small>}
            <div className="ag-compose">
              <textarea
                rows={2}
                maxLength={120000}
                aria-label="输入消息"
                placeholder={entry?.ssh ? '描述检查目标…' : '输入消息，Shift + Enter 换行'}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (!loading && (!cid || current) && (cid || canNew)) send();
                  }
                }}
              />
              {busy ? (
                <button
                  className="ag-send"
                  aria-label="停止"
                  onClick={() =>
                    action(async () => {
                      await apiPost('/api/agent/runs/' + busy.id + '/cancel', {});
                    })
                  }
                >
                  <Square size={17} />
                </button>
              ) : (
                <button
                  className="ag-send"
                  aria-label="发送"
                  disabled={
                    !!(
                      loading ||
                      sending ||
                      !selected ||
                      !draft.trim() ||
                      (cid && !current) ||
                      (!cid && !canNew)
                    )
                  }
                  onClick={() => send()}
                >
                  <ArrowUp size={21} />
                </button>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
