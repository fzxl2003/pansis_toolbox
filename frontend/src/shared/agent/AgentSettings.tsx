import { useState, useEffect, useRef, FormEvent } from 'react';
import {
  Database,
  KeyRound,
  Plus,
  Check,
  X,
  Activity,
  LoaderCircle,
  CircleCheck,
  CircleAlert,
  Box,
} from 'lucide-react';
import { apiGet, apiPost, apiPut, apiDelete } from '../../api/client';
import './agent.css';
type ModelOption = { model: string; window: number };
export type Profile = {
  id: string;
  name: string;
  defaultIndex: number;
  models: ModelOption[];
  baseUrl: string;
  version: number;
};
export const profilesPath = '/api/settings/agent-profiles';
const blank = {
  id: '',
  defaultIndex: 0,
  name: '',
  baseUrl: 'https://api.deepseek.com',
  models: [{ model: 'deepseek-v4-flash', window: 128000 }],
  apiKey: '',
};

function TestModel({ profile, option }: { profile: Profile; option: ModelOption }) {
  const [state, setState] = useState<'idle' | 'busy' | 'ok' | 'failed'>('idle');
  const [error, setError] = useState('');
  async function test() {
    if (state === 'busy') return;
    setState('busy');
    try {
      await apiPost(profilesPath + '/' + profile.id + '/test', { model: option.model });
      setState('ok');
    } catch (e) {
      setError((e as Error).message);
      setState('failed');
    }
  }
  const isDefault = profile.models[profile.defaultIndex] === option;
  const Icon = { idle: Activity, busy: LoaderCircle, ok: CircleCheck, failed: CircleAlert }[state];
  return (
    <button
      type="button"
      className={'ag-model-card ag-result-' + state}
      onClick={test}
      disabled={state === 'busy'}
      aria-label={'测试 ' + option.model}
      title={'测试 ' + option.model}
    >
      <span className="ag-card-heading">
        <Box size={16} />
        {isDefault && <span className="ag-default-tag">默认</span>}
      </span>
      <strong>{option.model}</strong>
      <span className="ag-card-info">
        <span>{option.window.toLocaleString()} tokens</span>
        <span className="ag-card-state" role="status">
          <Icon size={14} className={state === 'busy' ? 'ag-spin' : ''} />
          {{ idle: '', busy: '测试中', ok: '可用', failed: '失败' }[state]}
        </span>
      </span>
      {state === 'failed' && <span className="ag-test-failed">{error}</span>}
    </button>
  );
}

export function AgentProfiles() {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [form, setForm] = useState(blank);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (editing) dialog.current?.showModal();
  }, [editing]);
  function openEditor(p?: Profile) {
    setStatus('');
    setForm(
      p
        ? {
            id: p.id,
            name: p.name,
            defaultIndex: p.defaultIndex,
            baseUrl: p.baseUrl,
            models: p.models,
            apiKey: '',
          }
        : blank,
    );
    setEditing(true);
  }
  function closeEditor() {
    dialog.current?.close();
    setEditing(false);
    setForm(blank);
    setStatus('');
  }
  const load = () => apiGet<Profile[]>(profilesPath).then(setProfiles);
  useEffect(() => {
    void load().catch((e) => setStatus(e.message));
  }, []);
  async function perform(fn: () => Promise<unknown>, message: string) {
    setBusy(true);
    setStatus('');
    try {
      await fn();
      await load();
      setStatus(message);
    } catch (e) {
      setStatus((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function updateModel(i: number, patch: Partial<ModelOption>) {
    setForm({ ...form, models: form.models.map((m, j) => (j === i ? { ...m, ...patch } : m)) });
  }
  function save(e: FormEvent) {
    e.preventDefault();
    void perform(async () => {
      if (form.id) await apiPut(profilesPath + '/' + form.id, form);
      else await apiPost(profilesPath, form);
      closeEditor();
    }, '已保存个人配置');
  }
  return (
    <section className="panel agent-settings">
      <div className="result-header">
        <span>
          <KeyRound size={17} />
          个人模型配置
        </span>
        <button className="secondary-button" disabled={busy} onClick={() => openEditor()}>
          <Plus size={15} />
          新增配置
        </button>
      </div>
      <p className="muted">密钥加密保存，所有工具共用个人配置。点击模型卡片即可测试，可能产生模型费用。</p>
      {profiles.map((p) => (
        <section key={p.id} className="ag-account">
          <div className="ag-profile">
            <div>
              <strong>{p.name}</strong>
              <small>{p.baseUrl}</small>
            </div>
            <button className="chip" disabled={busy} onClick={() => openEditor(p)}>
              编辑
            </button>
            <button
              className="chip"
              disabled={busy}
              onClick={() => {
                if (confirm('删除该配置？历史对话将保留。'))
                  void perform(async () => {
                    await apiDelete(profilesPath + '/' + p.id);
                    if (form.id === p.id) setForm(blank);
                  }, '已删除');
              }}
            >
              删除
            </button>
          </div>
          <div className="ag-model-grid">
            {p.models.map((m) => (
              <TestModel key={p.version + '-' + m.model} profile={p} option={m} />
            ))}
          </div>
        </section>
      ))}
      {!editing && status && (
        <div role="status" className="ag-note">
          {status}
        </div>
      )}
      {editing && (
        <dialog
          className="modal-panel ag-editor"
          ref={dialog}
          aria-labelledby="agent-config-title"
          onCancel={(e) => {
            e.preventDefault();
            if (!busy) closeEditor();
          }}
        >
          <form onSubmit={save}>
            <header className="modal-header">
              <h2 id="agent-config-title">{form.id ? '编辑配置' : '新增配置'}</h2>
              <button type="button" aria-label="关闭" className="chip" disabled={busy} onClick={closeEditor}>
                <X size={16} />
              </button>
            </header>
            <div className="ag-fields">
              <label>
                配置名称
                <input
                  className="text-input"
                  required
                  maxLength={80}
                  placeholder="例如 DeepSeek 官方"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </label>
              <label>
                API Key
                <input
                  className="text-input"
                  type="password"
                  required={!form.id}
                  autoComplete="new-password"
                  placeholder={form.id ? '留空保留原密钥，更换地址须重新输入' : '输入个人密钥'}
                  value={form.apiKey}
                  onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                />
              </label>
              <label>
                Base URL
                <input
                  className="text-input"
                  type="url"
                  required
                  value={form.baseUrl}
                  onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                />
              </label>
            </div>
            <div className="ag-inline">
              <strong>模型列表</strong>
              <button
                type="button"
                className="chip"
                onClick={() => setForm({ ...form, models: [...form.models, { model: '', window: 128000 }] })}
              >
                <Plus size={14} />
                添加模型
              </button>
            </div>
            {form.models.map((m, i) => (
              <div className="ag-fields ag-model-edit" key={i}>
                <label>
                  模型 ID
                  <input
                    className="text-input"
                    required
                    maxLength={160}
                    placeholder="填写模型 ID"
                    value={m.model}
                    onChange={(e) => updateModel(i, { model: e.target.value })}
                  />
                </label>
                <label>
                  上下文窗口（Token）
                  <input
                    className="text-input"
                    type="number"
                    required
                    min={4096}
                    max={10000000}
                    value={m.window || ''}
                    onChange={(e) => updateModel(i, { window: Number(e.target.value) })}
                  />
                </label>
                <div className="ag-inline">
                  <label className="ag-default-choice">
                    <input
                      type="checkbox"
                      checked={i === form.defaultIndex}
                      aria-label={'默认模型 ' + (m.model || String(i + 1))}
                      onChange={() => setForm({ ...form, defaultIndex: i })}
                    />
                    默认
                  </label>
                  {form.models.length > 1 && (
                    <button
                      type="button"
                      className="chip"
                      onClick={() =>
                        setForm({
                          ...form,
                          models: form.models.filter((_, j) => j !== i),
                          defaultIndex:
                            i === form.defaultIndex ? 0 : form.defaultIndex - Number(i < form.defaultIndex),
                        })
                      }
                    >
                      移除
                    </button>
                  )}
                </div>
              </div>
            ))}
            <p className="muted">
              填写支持 Chat Completions 的公网 HTTPS 地址，不含 /chat/completions。同一配置下的模型共用 API
              Key。保存后可逐个测试，窗口大小用于估算自动压缩时机。
            </p>
            {status && (
              <div role="alert" className="ag-test-failed">
                {status}
              </div>
            )}
            <footer className="ag-inline">
              <button type="button" className="secondary-button" disabled={busy} onClick={closeEditor}>
                取消
              </button>
              <button className="primary-button" disabled={busy}>
                <Check size={16} />
                {busy ? '处理中…' : '保存配置'}
              </button>
            </footer>
          </form>
        </dialog>
      )}
    </section>
  );
}

export function ConversationStorage({ bytes, reload }: { bytes: number; reload: () => unknown }) {
  const [start, setStart] = useState(''),
    [end, setEnd] = useState(''),
    [status, setStatus] = useState('');
  async function preview() {
    try {
      const path = '/api/conversations/cleanup';
      const range = { start: start || null, end: end || null };
      const selection = await apiPost<Record<string, number>>(path, range);
      const count = Object.keys(selection).length;
      setStatus('匹配 ' + count + ' 条空闲对话');
      if (count && confirm('将永久删除 ' + count + ' 条完整对话及相关文件，包括范围外的早期消息。继续？')) {
        const result = await apiPost<{ deleted: number }>(path, { ...range, selection });
        setStatus('已清理 ' + result.deleted + ' 条对话');
        reload();
      }
    } catch (e) {
      setStatus((e as Error).message);
    }
  }
  return (
    <section className="panel agent-settings">
      <div className="result-header">
        <span>
          <Database size={17} />
          对话存储空间
        </span>
        <strong>{(bytes / 1048576).toFixed(2)} MB</strong>
      </div>
      <p className="muted">
        按最后活跃日期（UTC）整场清理，包含长期和临时对话。留空表示不限日期，自动跳过执行或审批中的对话。
      </p>
      <div className="ag-inline">
        <input
          className="text-input"
          aria-label="起始日期"
          type="date"
          value={start}
          onChange={(e) => setStart(e.target.value)}
        />
        至
        <input
          className="text-input"
          aria-label="结束日期"
          type="date"
          value={end}
          onChange={(e) => setEnd(e.target.value)}
        />
        <button className="secondary-button" disabled={!!(end && start > end)} onClick={preview}>
          预览清理范围
        </button>
        {status}
      </div>
    </section>
  );
}
