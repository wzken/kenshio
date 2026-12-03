import * as React from 'react';
import { Activity, Plus, RefreshCw, Save, Search, Trash2, Wand2, X } from 'lucide-react';
import { Modal, Select } from '../components/ui/coss';
import { formatScopeKey } from '../lib/humanize';
import { api, cn, errorCopy } from '../lib/utils';

interface Rule {
  id?: string;
  sessionId: string;
  enabled: boolean;
  mode: 'allow' | 'deny';
  wakeMode: string;
  rateLimitPerMin?: number;
  personaId?: string;
  modelOverride?: { uid?: string };
  disabledPlugins?: string[];
  variables?: Record<string, string>;
  updatedAt?: string;
}

interface RulePayload {
  rules: Rule[];
  defaultRateLimitPerMin: number;
  plugins: string[];
  models: string[];
  personas: string[];
  personaLabels: Record<string, string>;
}

interface ActiveSession {
  sessionId: string;
  platform: string;
  chatType: 'private' | 'group';
  lastSender?: string;
  lastSeenAt: string;
  messageCount: number;
  matchedRule?: string | null;
}

const EMPTY_FORM: Rule = { sessionId: '', enabled: true, mode: 'allow', wakeMode: 'inherit' };

const WAKE_MODES = [
  { id: 'inherit', label: '继承全局' },
  { id: 'always', label: '常醒' },
  { id: 'at_only', label: '仅 @ / 引用' },
  { id: 'observe', label: '旁听' },
];

export function SessionRulesPanel({ showToast }: { showToast: (text: string, type?: 'info' | 'error' | 'success') => void }) {
  const [data, setData] = React.useState<RulePayload>({ rules: [], defaultRateLimitPerMin: 12, plugins: [], models: [], personas: [], personaLabels: {} });
  const [active, setActive] = React.useState<ActiveSession[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [form, setForm] = React.useState<Rule>(EMPTY_FORM);
  const [editing, setEditing] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState('');
  const [simSession, setSimSession] = React.useState('');
  const [simChatType, setSimChatType] = React.useState<'group' | 'private'>('group');
  const [simResult, setSimResult] = React.useState<{ effective?: { mode?: string; wakeMode?: string; rateLimitPerMin?: number; blockedTools?: string[]; modelUid?: string | null; personaId?: string | null } } | null>(null);
  const [simulating, setSimulating] = React.useState(false);
  const [pendingDeleteRule, setPendingDeleteRule] = React.useState<Rule | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const [rulesData, activeData] = await Promise.all([
        api<RulePayload>('GET', '/api/ext/ext-session-rules/rules'),
        api<{ sessions: ActiveSession[] }>('GET', '/api/ext/ext-session-rules/active'),
      ]);
      setData({ ...rulesData, rules: Array.isArray(rulesData.rules) ? rulesData.rules : [] });
      setActive(Array.isArray(activeData.sessions) ? activeData.sessions : []);
    } catch (err) {
      showToast(errorCopy('读取会话规则失败', '请刷新页面后重试', err), 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  React.useEffect(() => { void load(); }, [load]);

  const startEdit = (rule: Rule) => {
    setEditing(rule.sessionId);
    setForm({ ...rule, disabledPlugins: [...(rule.disabledPlugins ?? [])], variables: { ...(rule.variables ?? {}) } });
  };

  const reset = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
  };

  const save = async () => {
    if (!form.sessionId.trim()) {
      showToast('请填写目标对话标识（如 group:123456 或 private:u01）后再保存', 'error');
      return;
    }
    setSaving(true);
    try {
      await api('POST', '/api/ext/ext-session-rules/rules', {
        ...form,
        sessionId: form.sessionId.trim(),
        ...(form.rateLimitPerMin ? { rateLimitPerMin: Number(form.rateLimitPerMin) } : {}),
        ...(form.personaId ? { personaId: form.personaId } : {}),
        ...(form.modelOverride?.uid ? { modelOverride: form.modelOverride } : {}),
      });
      await load();
      reset();
      showToast('会话规则已保存', 'success');
    } catch (err) {
      showToast(errorCopy('保存会话规则失败', '请刷新页面后重试', err), 'error');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (rule: Rule) => {
    try {
      await api('DELETE', `/api/ext/ext-session-rules/rules/${encodeURIComponent(rule.sessionId)}`);
      if (editing === rule.sessionId) reset();
      await load();
      showToast('规则已删除', 'success');
    } catch (err) {
      showToast(errorCopy('删除规则失败', '请刷新页面后重试', err), 'error');
    }
  };

  const simulate = async () => {
    if (!simSession.trim()) return;
    setSimulating(true);
    try {
      const result = await api<{ ok: boolean; effective?: typeof simResult extends null ? never : { mode?: string; wakeMode?: string; rateLimitPerMin?: number; blockedTools?: string[]; modelUid?: string | null; personaId?: string | null }; error?: string }>(
        'POST',
        '/api/ext/ext-session-rules/simulate',
        { sessionId: simSession.trim(), chatType: simChatType },
      );
      if (!result.ok) throw new Error(result.error || '模拟失败');
      setSimResult(result);
    } catch (err) {
      setSimResult(null);
      showToast(errorCopy('模拟失败', '请刷新页面后重试', err), 'error');
    } finally {
      setSimulating(false);
    }
  };

  const filtered = data.rules.filter((rule) => !query.trim() || `${rule.sessionId} ${rule.personaId ?? ''} ${(rule.disabledPlugins ?? []).join(' ')}`.toLowerCase().includes(query.trim().toLowerCase()));
  const inputClass = 'w-full rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-[13px] outline-none focus:border-teal-500/60 focus:ring-2 focus:ring-teal-500/15 dark:border-zinc-800 dark:bg-zinc-900';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">对话专属规则</h2>
          <p className="text-[13px] text-zinc-500 dark:text-zinc-400">按群聊或私聊单独设置唤醒方式、发言限流、专属模型/人格与禁用插件；未配置时继承全局策略</p>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3 -translate-y-1/2 text-zinc-400" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索会话规则" className="w-48 rounded-lg border border-zinc-200 bg-white py-1.5 pl-7 pr-2 text-[12px] outline-none dark:border-zinc-800 dark:bg-zinc-900" />
          </div>
          <button type="button" className="rounded-lg border border-zinc-200 p-1.5 text-zinc-500 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900" title="刷新" onClick={() => void load()}>
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          </button>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-[1.3fr_1fr]">
        <section className="rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">规则列表（{filtered.length}）</h3>
            <button type="button" className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-2 py-1 text-[12px] text-white dark:bg-zinc-100 dark:text-zinc-950" onClick={reset}><Plus className="size-3" />新增</button>
          </div>
          {filtered.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 py-10 text-center text-[13px] text-zinc-400 dark:border-zinc-800">{loading ? '加载中…' : '暂无会话规则，未命中的会话继承全局治理策略'}</div>
          ) : (
            <div className="space-y-1.5">
              {filtered.map((rule) => (
                <button key={rule.sessionId} type="button" onClick={() => startEdit(rule)} className={cn('flex w-full items-center gap-2 rounded-xl border px-3 py-2 text-left text-[12px] transition-colors', editing === rule.sessionId ? 'border-teal-400/70 bg-teal-50/50 dark:border-teal-700 dark:bg-teal-950/30' : 'border-zinc-200/80 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900/60')}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-zinc-800 dark:text-zinc-200" title={rule.sessionId}>{formatScopeKey(rule.sessionId).label}</span>
                    <span className="mt-0.5 block truncate text-[12px] text-zinc-400">{rule.mode === 'deny' ? '拦截' : '放行'} · {WAKE_MODES.find((item) => item.id === rule.wakeMode)?.label ?? rule.wakeMode} · 限流 {rule.rateLimitPerMin ?? data.defaultRateLimitPerMin} 次/分</span>
                  </span>
                  <span className={cn('size-1.5 rounded-full', rule.enabled ? 'bg-teal-500' : 'bg-zinc-300')} />
                  <span
                    className="rounded p-1 text-zinc-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/40"
                    onClick={(event) => { event.stopPropagation(); setPendingDeleteRule(rule); }}
                  >
                    <Trash2 className="size-3" />
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="space-y-4">
          <div className="rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
            <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900 dark:text-zinc-100"><Save className="size-3.5 text-zinc-400" />{editing ? `编辑 ${editing}` : '新增规则'}</h3>
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="space-y-1 sm:col-span-2"><span className="text-[12px] text-zinc-500">目标对话标识（群号或私聊 ID）</span><input className={inputClass} value={form.sessionId} onChange={(event) => setForm({ ...form, sessionId: event.target.value })} placeholder="例如 group:123456 或 private:u01" /></label>
              <div className="space-y-1"><span className="text-[12px] text-zinc-500">模式</span><Select selectSize="sm" aria-label="规则模式" value={form.mode} onValueChange={(next) => setForm({ ...form, mode: next as 'allow' | 'deny' })}><option value="allow">放行</option><option value="deny">拒绝</option></Select></div>
              <div className="space-y-1"><span className="text-[12px] text-zinc-500">唤醒模式</span><Select selectSize="sm" aria-label="唤醒模式" value={form.wakeMode} onValueChange={(next) => setForm({ ...form, wakeMode: next })}>{WAKE_MODES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</Select></div>
              <label className="space-y-1"><span className="text-[12px] text-zinc-500">每分钟限流</span><input type="number" min={0} className={inputClass} value={form.rateLimitPerMin ?? ''} onChange={(event) => setForm({ ...form, rateLimitPerMin: event.target.value ? Number(event.target.value) : undefined })} placeholder={String(data.defaultRateLimitPerMin)} /></label>
              <div className="space-y-1"><span className="text-[12px] text-zinc-500">人格覆盖</span><Select selectSize="sm" searchable searchPlaceholder="搜索人格…" aria-label="人格覆盖" value={form.personaId ?? ''} onValueChange={(next) => setForm({ ...form, personaId: next || undefined })}><option value="">跟随默认</option>{data.personas.map((id) => <option key={id} value={id}>{data.personaLabels[id] ?? id}</option>)}</Select></div>
              <div className="space-y-1"><span className="text-[12px] text-zinc-500">模型覆盖</span><Select selectSize="sm" searchable searchPlaceholder="搜索模型…" aria-label="模型覆盖" value={form.modelOverride?.uid ?? ''} onValueChange={(next) => setForm({ ...form, modelOverride: next ? { uid: next } : undefined })}><option value="">跟随任务路由</option>{data.models.map((uid) => <option key={uid} value={uid}>{uid}</option>)}</Select></div>
              <label className="flex items-center gap-2 text-[12px] text-zinc-600 dark:text-zinc-300"><input type="checkbox" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} />启用此规则</label>
            </div>
            <div className="mt-2 space-y-1">
              <span className="text-[12px] text-zinc-500">禁用插件</span>
              <div className="flex flex-wrap gap-1">
                {data.plugins.map((plugin) => {
                  const checked = (form.disabledPlugins ?? []).includes(plugin);
                  return (
                    <button key={plugin} type="button" onClick={() => setForm({ ...form, disabledPlugins: checked ? (form.disabledPlugins ?? []).filter((item) => item !== plugin) : [...(form.disabledPlugins ?? []), plugin] })} className={cn('rounded-md border px-1.5 py-0.5 text-[12px]', checked ? 'border-red-200 bg-red-50 text-red-600 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300' : 'border-zinc-200 text-zinc-500 dark:border-zinc-800')}>{plugin}</button>
                  );
                })}
              </div>
            </div>
            <div className="mt-3 flex justify-end gap-2">
              {editing && <button type="button" className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-[12px] text-zinc-500 dark:border-zinc-800" onClick={reset}><X className="size-3" />取消</button>}
              <button type="button" disabled={saving} onClick={() => void save()} className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-[12px] text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950"><Save className="size-3" />{saving ? '保存中…' : '保存规则'}</button>
            </div>
          </div>

          <div className="rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
            <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900 dark:text-zinc-100"><Wand2 className="size-3.5 text-zinc-400" />规则模拟</h3>
            <div className="flex gap-2">
              <input className={inputClass} value={simSession} onChange={(event) => setSimSession(event.target.value)} placeholder="输入对话标识试算命中结果" />
              <Select selectSize="sm" wrapperClassName="w-24 shrink-0" className="text-[12px]" aria-label="试算会话类型" value={simChatType} onValueChange={(next) => setSimChatType(next as 'group' | 'private')}><option value="group">群聊</option><option value="private">私聊</option></Select>
              <button type="button" disabled={simulating || !simSession.trim()} onClick={() => void simulate()} className="shrink-0 rounded-lg border border-zinc-200 px-2.5 text-[12px] text-zinc-600 disabled:opacity-40 dark:border-zinc-800 dark:text-zinc-300">试算</button>
            </div>
            {simResult?.effective && (
              <div className="mt-2 grid gap-1 rounded-lg bg-zinc-50 p-2 text-[12px] text-zinc-600 dark:bg-zinc-900/60 dark:text-zinc-300">
                <div>模式：{simResult.effective.mode} · 唤醒：{simResult.effective.wakeMode} · 限流：{simResult.effective.rateLimitPerMin}/min</div>
                <div>模型：{simResult.effective.modelUid ?? '跟随路由'} · 人格：{simResult.effective.personaId ?? '默认'}</div>
                <div>被禁用工具：{(simResult.effective.blockedTools ?? []).join('、') || '无'}</div>
              </div>
            )}
          </div>
        </section>
      </div>

      <section className="rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
        <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900 dark:text-zinc-100"><Activity className="size-3.5 text-zinc-400" />活跃会话（{active.length}）</h3>
        {active.length === 0 ? (
          <div className="py-6 text-center text-[13px] text-zinc-400">近 24h 暂无活跃会话</div>
        ) : (
          <div className="grid gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
            {active.map((session) => (
              <button key={session.sessionId} type="button" onClick={() => setSimSession(session.sessionId)} className="rounded-xl border border-zinc-200/80 px-2.5 py-2 text-left text-[12px] hover:border-teal-400/50 hover:bg-teal-50/30 dark:border-zinc-800 dark:hover:bg-zinc-900/60">
                <div className="truncate font-medium text-zinc-800 dark:text-zinc-200" title={session.sessionId}>{formatScopeKey(session.sessionId).label}</div>
                <div className="mt-0.5 text-[12px] text-zinc-400">{session.chatType === 'group' ? '群聊' : '私聊'} · {session.messageCount} 条消息{session.matchedRule ? ` · 已命中专属规则` : ' · 走全局默认'}</div>
              </button>
            ))}
          </div>
        )}
      </section>

      <Modal
        open={Boolean(pendingDeleteRule)}
        onClose={() => setPendingDeleteRule(null)}
        size="sm"
        title="删除这条对话规则？"
        description={`删除「${pendingDeleteRule ? formatScopeKey(pendingDeleteRule.sessionId).label : ''}」的专属规则后，该对话将恢复继承全局配置。`}
        footer={
          <>
            <button type="button" className="rounded-xl border border-zinc-200 px-3 py-1.5 text-[13px] text-zinc-600 dark:border-zinc-700 dark:text-zinc-300" onClick={() => setPendingDeleteRule(null)}>取消</button>
            <button
              type="button"
              className="rounded-xl bg-rose-600 px-3 py-1.5 text-[13px] font-medium text-white hover:bg-rose-500"
              onClick={() => {
                const target = pendingDeleteRule;
                setPendingDeleteRule(null);
                if (target) void remove(target);
              }}
            >
              确认删除
            </button>
          </>
        }
      >
        <p className="text-[13px] text-zinc-500 dark:text-zinc-400">可随时再次为该对话创建新的规则覆盖。</p>
      </Modal>
    </div>
  );
}
