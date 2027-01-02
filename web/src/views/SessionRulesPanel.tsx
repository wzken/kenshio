import * as React from 'react';
import { Activity, Plus, RefreshCw, Save, Search, Trash2, Wand2, X } from 'lucide-react';
import { Modal, Select } from '../components/ui/coss';
import { formatScopeKey } from '../lib/humanize';
import { api, cn, errorCopy } from '../lib/utils';
import type { DraftControls } from './config-drafts';

interface Rule {
  id?: string;
  sessionId: string;
  enabled: boolean;
  mode: 'allow' | 'deny';
  wakeMode: string;
  inheritPolicy?: boolean;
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
  inheritPolicy?: boolean;
}

interface RuleSimulation {
  sessionId: string;
  chatType: ActiveSession['chatType'];
  sources?: Record<'mode' | 'wakeMode' | 'rateLimitPerMin' | 'disabledPlugins' | 'personaId' | 'modelOverride' | 'variables', string | null>;
  effective: {
    mode: Rule['mode'];
    wakeMode: string;
    rateLimitPerMin: number;
    blockedTools: string[];
    disabledPlugins: string[];
    modelUid: string | null;
    personaId: string | null;
    variableCount?: number;
  };
}

const EMPTY_FORM: Rule = { sessionId: '', enabled: true, mode: 'allow', wakeMode: 'inherit' };
const GLOBAL_SESSION_ID = '*';

const WAKE_MODES = [
  { id: 'inherit', label: '跟随唤醒设置' },
  { id: 'always', label: '常醒' },
  { id: 'at_only', label: '仅 @ / 引用' },
  { id: 'command_only', label: '仅指令' },
];

type RuleScopeMode = 'all' | 'single';

interface ScenarioPreset {
  id: string;
  label: string;
  description: string;
  mode: Rule['mode'];
  wakeMode: Rule['wakeMode'];
  rateLimitPerMin?: number;
}

const SCENARIO_PRESETS: ScenarioPreset[] = [
  {
    id: 'quiet',
    label: '安静助手',
    description: '仅 @ 或指令唤醒，适合正式群',
    mode: 'allow',
    wakeMode: 'at_only',
    rateLimitPerMin: 12,
  },
  {
    id: 'active',
    label: '活跃群友',
    description: '高频互动，适合朋友群 / 水群',
    mode: 'allow',
    wakeMode: 'always',
    rateLimitPerMin: 20,
  },
  {
    id: 'commands',
    label: '仅限指令',
    description: '只响应 / 指令，不触发闲聊',
    mode: 'allow',
    wakeMode: 'command_only',
    rateLimitPerMin: 15,
  },
  {
    id: 'silent',
    label: '静默免打扰',
    description: '暂停该空间自动回复',
    mode: 'deny',
    wakeMode: 'inherit',
  },
];

function scopeLabel(sessionId: string): string {
  if (sessionId === GLOBAL_SESSION_ID) return '全部对话空间（全局默认）';
  if (sessionId === 'group:*' || sessionId === 'private:*') return ruleLabel(sessionId, sessionId);
  return formatScopeKey(sessionId).label;
}

function ruleLabel(key: string | null | undefined, sessionId: string): string {
  if (key === null) return '治理默认';
  if (key === GLOBAL_SESSION_ID) return '全局通配（*）';
  if (key === 'group:*') return '群聊通配（group:*）';
  if (key === 'private:*') return '私聊通配（private:*）';
  return key === sessionId ? '会话专属' : '来源未知';
}

export function ActiveRuleLabel({ session }: { session: ActiveSession }) {
  return <>{ruleLabel(session.matchedRule, session.sessionId)}{session.inheritPolicy && ' · 继承治理策略'}</>;
}

export function RuleSimulationResult({ result }: { result: RuleSimulation }) {
  const { effective, sources } = result;
  const rows: [string, string, keyof NonNullable<RuleSimulation['sources']>][] = [
    ['模式', effective.mode === 'deny' ? '拒绝' : '放行', 'mode'],
    ['唤醒', WAKE_MODES.find(item => item.id === effective.wakeMode)?.label ?? effective.wakeMode, 'wakeMode'],
    ['限流', effective.rateLimitPerMin === 0 ? '不限流' : `${effective.rateLimitPerMin} 次/分`, 'rateLimitPerMin'],
    ['模型覆盖', effective.modelUid || '未指定', 'modelOverride'],
    ['人格覆盖', effective.personaId || '未指定', 'personaId'],
    ['会话变量', effective.variableCount === undefined ? '未知' : `${effective.variableCount} 项`, 'variables'],
    ['禁用插件', effective.disabledPlugins.join('、') || '无', 'disabledPlugins'],
  ];
  return (
    <div className="mt-2 space-y-2 rounded-lg bg-zinc-50 p-2 text-[12px] text-zinc-600 dark:bg-zinc-900/60 dark:text-zinc-300">
      <p>按已保存规则试算，不代表历史回合实际使用的模型或人格。</p>
      <dl className="space-y-1">
        {rows.map(([label, value, field]) => (
          <div key={field} className="grid grid-cols-[3.5rem_minmax(0,1fr)] items-baseline gap-x-2 sm:grid-cols-[3.5rem_minmax(0,1fr)_auto]">
            <dt>{label}</dt>
            <dd className="break-all font-medium">{value}</dd>
            <dd className="col-start-2 text-zinc-500 sm:col-auto dark:text-zinc-400">
              {sources?.[field] === null && ['modelOverride', 'personaId', 'variables'].includes(field)
                ? '无规则覆盖' : ruleLabel(sources?.[field], result.sessionId)}
            </dd>
          </div>
        ))}
      </dl>
      <p className="break-all">按禁用插件筛出的工具：{effective.blockedTools.join('、') || '无'}</p>
    </div>
  );
}

export function SessionRulesPanel({ showToast, onDirtyChange, onSave, editorRef, saving: batchSaving }: DraftControls & {
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}) {
  const [data, setData] = React.useState<RulePayload>({ rules: [], defaultRateLimitPerMin: 12, plugins: [], models: [], personas: [], personaLabels: {} });
  const [active, setActive] = React.useState<ActiveSession[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [deleting, setSaving] = React.useState(false);
  const saving = deleting || batchSaving;
  const [baseline, setBaseline] = React.useState<Rule>(EMPTY_FORM);
  const [form, setForm] = React.useState<Rule>(EMPTY_FORM);
  const [editing, setEditing] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState('');
  const [simSession, setSimSession] = React.useState('');
  const [simChatType, setSimChatType] = React.useState<'group' | 'private'>('group');
  const [simResult, setSimResult] = React.useState<RuleSimulation | null>(null);
  const simulationId = React.useRef(0);
  const [simulating, setSimulating] = React.useState(false);
  const [pendingDeleteRule, setPendingDeleteRule] = React.useState<Rule | null>(null);
  const [scopeMode, setScopeMode] = React.useState<RuleScopeMode>('single');
  const [selectedPresetId, setSelectedPresetId] = React.useState('');
  const [lastSingleSessionId, setLastSingleSessionId] = React.useState('');

  const dirty = JSON.stringify(form) !== JSON.stringify(baseline);
  React.useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  const replaceForm = (next: Rule) => {
    setBaseline(next);
    setForm(next);
  };
  const allowReplace = () => !saving && (!dirty || window.confirm('放弃当前会话规则的未保存修改？'));

  const load = React.useCallback(async (silent = false) => {
    simulationId.current++;
    setSimResult(null);
    setSimulating(false);
    setLoading(true);
    try {
      const [rulesData, activeData] = await Promise.all([
        api<RulePayload>('GET', '/api/ext/ext-session-rules/rules'),
        api<{ sessions: ActiveSession[] }>('GET', '/api/ext/ext-session-rules/active'),
      ]);
      setData({ ...rulesData, rules: Array.isArray(rulesData.rules) ? rulesData.rules : [] });
      setActive(Array.isArray(activeData.sessions) ? activeData.sessions : []);
    } catch (err) {
      if (silent) return false;
      showToast(errorCopy('读取会话规则失败', '请刷新页面后重试', err), 'error');
    } finally {
      setLoading(false);
    }
    return true;
  }, [showToast]);

  React.useEffect(() => { void load(); }, [load]);

  const startEdit = (rule: Rule) => {
    if (!allowReplace()) return;
    const nextScope: RuleScopeMode = rule.sessionId === GLOBAL_SESSION_ID ? 'all' : 'single';
    setScopeMode(nextScope);
    if (nextScope === 'single') setLastSingleSessionId(rule.sessionId);
    setSelectedPresetId('');
    setEditing(rule.sessionId);
    replaceForm({ ...rule, disabledPlugins: [...(rule.disabledPlugins ?? [])], variables: { ...(rule.variables ?? {}) } });
  };

  const reset = () => {
    if (!allowReplace()) return;
    setEditing(null);
    setSelectedPresetId('');
    replaceForm(scopeMode === 'all' ? { ...EMPTY_FORM, sessionId: GLOBAL_SESSION_ID } : EMPTY_FORM);
  };

  const switchScope = (next: RuleScopeMode) => {
    if (next === scopeMode || !allowReplace()) return;
    setSelectedPresetId('');
    if (next === 'all') {
      if (form.sessionId && form.sessionId !== GLOBAL_SESSION_ID) setLastSingleSessionId(form.sessionId);
      const globalRule = data.rules.find((rule) => rule.sessionId === GLOBAL_SESSION_ID);
      setEditing(globalRule ? GLOBAL_SESSION_ID : null);
      replaceForm({
        ...(globalRule ?? EMPTY_FORM),
        sessionId: GLOBAL_SESSION_ID,
        disabledPlugins: [...(globalRule?.disabledPlugins ?? [])],
        variables: { ...(globalRule?.variables ?? {}) },
      });
    } else {
      const target = lastSingleSessionId || simSession.trim();
      const existing = data.rules.find((rule) => rule.sessionId === target);
      setEditing(existing?.sessionId ?? null);
      replaceForm({
        ...(existing ?? EMPTY_FORM),
        sessionId: target,
        disabledPlugins: [...(existing?.disabledPlugins ?? [])],
        variables: { ...(existing?.variables ?? {}) },
      });
    }
    setScopeMode(next);
  };

  React.useImperativeHandle(editorRef, () => ({
    discard: () => {
      setForm(baseline);
      setSelectedPresetId('');
    },
    save: async () => {
      if (deleting) throw new Error('正在删除规则，请稍后再试');
      const draft = form;
      const sessionId = scopeMode === 'all' ? GLOBAL_SESSION_ID : draft.sessionId.trim();
      if (!sessionId) throw new Error('请填写目标对话标识（如 group:123456 或 private:u01）后再保存');
      await api('POST', '/api/ext/ext-session-rules/rules', {
        ...draft,
        sessionId,
        ...(draft.rateLimitPerMin !== undefined ? { rateLimitPerMin: Number(draft.rateLimitPerMin) } : {}),
        ...(draft.personaId ? { personaId: draft.personaId } : {}),
        ...(draft.modelOverride?.uid ? { modelOverride: draft.modelOverride } : {}),
      });
      setEditing(sessionId);
      replaceForm({ ...draft, sessionId, disabledPlugins: [...(draft.disabledPlugins ?? [])], variables: { ...(draft.variables ?? {}) } });
      if (scopeMode === 'single') setLastSingleSessionId(sessionId);
      return await load(true) ? {} : { warning: '会话规则已保存，但刷新失败，请重新加载。' };
    },
  }));

  const applyPreset = (preset: ScenarioPreset) => {
    const next: Rule = {
      ...form,
      sessionId: scopeMode === 'all' ? GLOBAL_SESSION_ID : form.sessionId,
      enabled: true,
      inheritPolicy: false,
      mode: preset.mode,
      wakeMode: preset.wakeMode,
      rateLimitPerMin: preset.rateLimitPerMin,
    };
    setSelectedPresetId(preset.id);
    setForm(next);
  };

  const restoreInherit = async () => {
    if (!allowReplace()) return;
    const sessionId = form.sessionId.trim();
    if (!sessionId || sessionId === GLOBAL_SESSION_ID) {
      showToast('请先选择单个对话空间，再恢复继承全局', 'error');
      return;
    }
    setSaving(true);
    try {
      await api('DELETE', `/api/ext/ext-session-rules/rules/${encodeURIComponent(sessionId)}`);
      await load();
      setEditing(null);
      setSelectedPresetId('');
      replaceForm({ ...EMPTY_FORM, sessionId });
      setLastSingleSessionId(sessionId);
      showToast(`已删除「${scopeLabel(sessionId)}」的独立规则，请重新试算当前来源`, 'success');
    } catch (err) {
      showToast(errorCopy('恢复继承失败', '请刷新页面后重试', err), 'error');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (rule: Rule) => {
    if (saving || (editing === rule.sessionId && !allowReplace())) return;
    setSaving(true);
    try {
      await api('DELETE', `/api/ext/ext-session-rules/rules/${encodeURIComponent(rule.sessionId)}`);
      if (editing === rule.sessionId) {
        setEditing(null);
        setSelectedPresetId('');
        replaceForm(scopeMode === 'all' ? { ...EMPTY_FORM, sessionId: GLOBAL_SESSION_ID } : EMPTY_FORM);
      }
      await load();
      showToast(rule.sessionId === GLOBAL_SESSION_ID ? '全局默认规则已删除' : '独立会话规则已删除', 'success');
    } catch (err) {
      showToast(errorCopy('删除规则失败', '请刷新页面后重试', err), 'error');
    } finally {
      setSaving(false);
    }
  };

  const simulate = async () => {
    if (!simSession.trim()) return;
    const id = ++simulationId.current;
    setSimulating(true);
    setSimResult(null);
    try {
      const result = await api<({ ok: true } & RuleSimulation) | { ok: false; error?: string }>(
        'POST',
        '/api/ext/ext-session-rules/simulate',
        { sessionId: simSession.trim(), chatType: simChatType },
      );
      if (id !== simulationId.current) return;
      if (!result.ok) throw new Error(result.error || '模拟失败');
      setSimResult(result);
    } catch (err) {
      if (id !== simulationId.current) return;
      showToast(errorCopy('模拟失败', '请刷新页面后重试', err), 'error');
    } finally {
      if (id === simulationId.current) setSimulating(false);
    }
  };

  const selectActiveSession = (session: ActiveSession) => {
    if (!allowReplace()) return;
    const existing = data.rules.find((rule) => rule.sessionId === session.sessionId);
    setSimSession(session.sessionId);
    setSimChatType(session.chatType);
    setScopeMode('single');
    setSelectedPresetId('');
    setLastSingleSessionId(session.sessionId);
    setEditing(existing?.sessionId ?? null);
    replaceForm({
      ...(existing ?? EMPTY_FORM),
      sessionId: session.sessionId,
      disabledPlugins: [...(existing?.disabledPlugins ?? [])],
      variables: { ...(existing?.variables ?? {}) },
    });
  };

  const filtered = data.rules.filter((rule) => !query.trim() || `${rule.sessionId} ${rule.personaId ?? ''} ${(rule.disabledPlugins ?? []).join(' ')}`.toLowerCase().includes(query.trim().toLowerCase()));
  const inputClass = 'w-full rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-[13px] outline-none focus:border-teal-500/60 focus:ring-2 focus:ring-teal-500/15 dark:border-zinc-800 dark:bg-zinc-900';
  const activePreset = SCENARIO_PRESETS.find((preset) => preset.id === selectedPresetId);
  const previewTarget = scopeMode === 'all' ? '全部对话空间（全局默认）' : form.sessionId.trim() ? scopeLabel(form.sessionId.trim()) : '请选择或填写单个对话空间';
  const previewWake = WAKE_MODES.find((item) => item.id === form.wakeMode)?.label ?? form.wakeMode;
  const previewRate = form.rateLimitPerMin ?? data.defaultRateLimitPerMin;

  return (
    <fieldset disabled={saving} data-config-dirty={dirty || saving} className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">对话专属规则</h2>
          <p className="text-[13px] text-zinc-500 dark:text-zinc-400">用场景预设快速配置全部对话空间或单个群聊/私聊，也可继续微调唤醒方式、限流、模型/人格与禁用插件</p>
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

      <section className="rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900 dark:text-zinc-100"><Wand2 className="size-3.5 text-zinc-400" />场景预设</h3>
            <p className="mt-0.5 text-[12px] text-zinc-500 dark:text-zinc-400">点击先回填参数预览，可直接应用热生效，也可微调后再保存；全部场景写入现有全局通配规则。</p>
          </div>
          <div className="inline-flex rounded-xl border border-zinc-200 bg-zinc-50 p-0.5 dark:border-zinc-800 dark:bg-zinc-900" role="group" aria-label="预设作用范围">
            <button
              type="button"
              aria-pressed={scopeMode === 'all'}
              onClick={() => switchScope('all')}
              className={cn('rounded-lg px-2.5 py-1 text-[12px] font-medium transition-colors', scopeMode === 'all' ? 'bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100' : 'text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200')}
            >
              全部对话空间
            </button>
            <button
              type="button"
              aria-pressed={scopeMode === 'single'}
              onClick={() => switchScope('single')}
              className={cn('rounded-lg px-2.5 py-1 text-[12px] font-medium transition-colors', scopeMode === 'single' ? 'bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100' : 'text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200')}
            >
              单个对话空间
            </button>
          </div>
        </div>
        <div className="mt-2 grid gap-1.5 sm:grid-cols-2 xl:grid-cols-4">
          {SCENARIO_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              aria-pressed={selectedPresetId === preset.id}
              onClick={() => applyPreset(preset)}
              className={cn(
                'rounded-xl border px-2.5 py-2 text-left transition-colors',
                selectedPresetId === preset.id
                  ? 'border-teal-400 bg-teal-50/70 dark:border-teal-700 dark:bg-teal-950/30'
                  : 'border-zinc-200 hover:border-teal-300 hover:bg-teal-50/30 dark:border-zinc-800 dark:hover:border-teal-800 dark:hover:bg-teal-950/20',
              )}
            >
              <span className="block text-[13px] font-medium text-zinc-800 dark:text-zinc-200">{preset.label}</span>
              <span className="mt-0.5 block text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">{preset.description}</span>
            </button>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/70 px-2.5 py-2 dark:border-zinc-800 dark:bg-zinc-900/50">
          <div className="min-w-0 text-[12px] text-zinc-600 dark:text-zinc-300">
            <span className="font-medium text-zinc-800 dark:text-zinc-200">生效预览：</span>
            {previewTarget} · {form.inheritPolicy ? '继承治理策略' : form.mode === 'deny' ? '暂停自动回复' : `${previewWake} · 限流 ${previewRate} 次/分`}
            {activePreset ? <span className="ml-1 text-zinc-400">（基于「{activePreset.label}」）</span> : null}
          </div>
          {activePreset ? (
            <button
              type="button"
              disabled={saving || (scopeMode === 'single' && !form.sessionId.trim())}
              onClick={onSave}
              className="inline-flex items-center gap-1 rounded-lg bg-teal-700 px-2.5 py-1.5 text-[12px] font-medium text-white disabled:opacity-40 dark:bg-teal-500 dark:text-teal-950"
            >
              <Wand2 className="size-3" />{saving ? '应用中…' : '一键应用并热生效'}
            </button>
          ) : null}
        </div>
      </section>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1.3fr_1fr]">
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
                    <span className="block truncate font-medium text-zinc-800 dark:text-zinc-200" title={rule.sessionId}>{scopeLabel(rule.sessionId)}</span>
                    <span className="mt-0.5 block truncate text-[12px] text-zinc-400">{rule.inheritPolicy ? '继承治理策略' : `${rule.mode === 'deny' ? '拦截' : '放行'} · ${WAKE_MODES.find((item) => item.id === rule.wakeMode)?.label ?? rule.wakeMode} · 限流 ${rule.rateLimitPerMin ?? data.defaultRateLimitPerMin} 次/分`}</span>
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
            <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
              <Save className="size-3.5 text-zinc-400" />
              {scopeMode === 'all'
                ? editing === GLOBAL_SESSION_ID ? '编辑全部对话空间（全局默认）' : '新增全局默认规则'
                : editing ? `编辑 ${scopeLabel(editing)}` : '新增单空间规则'}
            </h3>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {scopeMode === 'all' ? (
                <div className="rounded-xl border border-teal-200/70 bg-teal-50/50 px-2.5 py-2 text-[12px] text-teal-800 dark:border-teal-900/60 dark:bg-teal-950/30 dark:text-teal-200 sm:col-span-2">
                  当前作用范围：<b>全部对话空间（全局默认）</b>，保存后写入通配规则 <code className="rounded bg-white/70 px-1 font-mono dark:bg-zinc-950/70">*</code>。同类通配规则优先于全局通配。
                </div>
              ) : (
                <label className="space-y-1 sm:col-span-2"><span className="text-[12px] text-zinc-500">目标对话标识（群号或私聊 ID）</span><input className={inputClass} value={form.sessionId} onChange={(event) => setForm({ ...form, sessionId: event.target.value })} placeholder="例如 group:123456 或 private:u01" /></label>
              )}
              {scopeMode === 'single' && <label className="flex items-center gap-2 text-[12px] text-zinc-600 sm:col-span-2 dark:text-zinc-300"><input type="checkbox" checked={form.inheritPolicy === true} onChange={(event) => setForm({ ...form, inheritPolicy: event.target.checked })} />继承治理策略（放行、唤醒、限流、插件限制）</label>}
              {!form.inheritPolicy && <>
              <div className="space-y-1"><span className="text-[12px] text-zinc-500">模式</span><Select selectSize="sm" aria-label="规则模式" value={form.mode} onValueChange={(next) => setForm({ ...form, mode: next as 'allow' | 'deny' })}><option value="allow">放行</option><option value="deny">拒绝</option></Select></div>
              <div className="space-y-1"><span className="text-[12px] text-zinc-500">唤醒模式</span><Select selectSize="sm" aria-label="唤醒模式" value={form.wakeMode} onValueChange={(next) => setForm({ ...form, wakeMode: next })}>{WAKE_MODES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</Select></div>
              <label className="space-y-1"><span className="text-[12px] text-zinc-500">每分钟限流</span><input type="number" min={0} className={inputClass} value={form.rateLimitPerMin ?? ''} onChange={(event) => setForm({ ...form, rateLimitPerMin: event.target.value ? Number(event.target.value) : undefined })} placeholder={String(data.defaultRateLimitPerMin)} /></label>
              </>}
              <div className="space-y-1"><span className="text-[12px] text-zinc-500">人格覆盖</span><Select selectSize="sm" searchable searchPlaceholder="搜索人格…" aria-label="人格覆盖" value={form.personaId ?? ''} onValueChange={(next) => setForm({ ...form, personaId: next || undefined })}><option value="">跟随默认</option>{data.personas.map((id) => <option key={id} value={id}>{data.personaLabels[id] ?? id}</option>)}</Select></div>
              <div className="space-y-1"><span className="text-[12px] text-zinc-500">模型覆盖</span><Select selectSize="sm" searchable searchPlaceholder="搜索模型…" aria-label="模型覆盖" value={form.modelOverride?.uid ?? ''} onValueChange={(next) => setForm({ ...form, modelOverride: next ? { uid: next } : undefined })}><option value="">跟随任务路由</option>{data.models.map((uid) => <option key={uid} value={uid}>{uid}</option>)}</Select></div>
              <label className="flex items-center gap-2 text-[12px] text-zinc-600 dark:text-zinc-300"><input type="checkbox" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} />启用此规则</label>
            </div>
            {!form.inheritPolicy && <div className="mt-2 space-y-1">
              <span className="text-[12px] text-zinc-500">禁用插件</span>
              <div className="flex flex-wrap gap-1">
                {data.plugins.map((plugin) => {
                  const checked = (form.disabledPlugins ?? []).includes(plugin);
                  return (
                    <button key={plugin} type="button" onClick={() => setForm({ ...form, disabledPlugins: checked ? (form.disabledPlugins ?? []).filter((item) => item !== plugin) : [...(form.disabledPlugins ?? []), plugin] })} className={cn('rounded-md border px-1.5 py-0.5 text-[12px]', checked ? 'border-red-200 bg-red-50 text-red-600 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300' : 'border-zinc-200 text-zinc-500 dark:border-zinc-800')}>{plugin}</button>
                  );
                })}
              </div>
            </div>}
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              {scopeMode === 'single' && form.sessionId.trim() ? (
                <button
                  type="button"
                  disabled={saving}
                  className="mr-auto inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-[12px] text-zinc-500 disabled:opacity-40 dark:border-zinc-800 dark:text-zinc-300"
                  title="恢复继承全局或同类通配规则，同类通配优先"
                  onClick={() => void restoreInherit()}
                >
                  <RefreshCw className="size-3" />恢复继承
                </button>
              ) : null}
              {editing && <button type="button" className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-[12px] text-zinc-500 dark:border-zinc-800" onClick={reset}><X className="size-3" />取消</button>}
              <button type="button" disabled={saving} onClick={onSave} className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-[12px] text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950"><Save className="size-3" />{saving ? '保存中…' : '保存规则'}</button>
            </div>
          </div>

          <div className="rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
            <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900 dark:text-zinc-100"><Wand2 className="size-3.5 text-zinc-400" />规则模拟</h3>
            <div className="flex gap-2 max-[380px]:flex-wrap">
              <input className={cn(inputClass, 'min-w-0')} value={simSession} onChange={(event) => setSimSession(event.target.value)} placeholder="输入对话标识试算命中结果" />
              <Select selectSize="sm" wrapperClassName="w-24 shrink-0" className="text-[12px]" aria-label="试算会话类型" value={simChatType} onValueChange={(next) => setSimChatType(next as 'group' | 'private')}><option value="group">群聊</option><option value="private">私聊</option></Select>
              <button type="button" disabled={simulating || !simSession.trim()} onClick={() => void simulate()} className="shrink-0 rounded-lg border border-zinc-200 px-2.5 text-[12px] text-zinc-600 disabled:opacity-40 dark:border-zinc-800 dark:text-zinc-300">试算</button>
            </div>
            {simResult?.sessionId === simSession.trim() && simResult.chatType === simChatType && <RuleSimulationResult result={simResult} />}
          </div>
        </section>
      </div>

      <section className="rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm dark:border-zinc-800/90 dark:bg-zinc-950/70">
        <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900 dark:text-zinc-100"><Activity className="size-3.5 text-zinc-400" />活跃会话（{active.length}）<span className="font-normal text-zinc-400">· 点击载入单空间规则与试算</span></h3>
        {active.length === 0 ? (
          <div className="py-6 text-center text-[13px] text-zinc-400">近 24h 暂无活跃会话</div>
        ) : (
          <div className="grid gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
            {active.map((session) => (
              <button key={session.sessionId} type="button" onClick={() => selectActiveSession(session)} className="rounded-xl border border-zinc-200/80 px-2.5 py-2 text-left text-[12px] hover:border-teal-400/50 hover:bg-teal-50/30 dark:border-zinc-800 dark:hover:bg-zinc-900/60">
                <div className="truncate font-medium text-zinc-800 dark:text-zinc-200" title={session.sessionId}>{scopeLabel(session.sessionId)}</div>
                <div className="mt-0.5 text-[12px] text-zinc-500 dark:text-zinc-400">{session.chatType === 'group' ? '群聊' : '私聊'} · {session.messageCount} 条消息 · <ActiveRuleLabel session={session} /></div>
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
        description={pendingDeleteRule?.sessionId === GLOBAL_SESSION_ID
          ? '删除全局通配后，未命中专属或同类通配的对话将使用治理默认值。'
          : `删除「${pendingDeleteRule ? scopeLabel(pendingDeleteRule.sessionId) : ''}」后，受影响的对话将按其余启用规则重新匹配。`}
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
        <p className="text-[13px] text-zinc-500 dark:text-zinc-400">
          {pendingDeleteRule?.sessionId === GLOBAL_SESSION_ID ? '单独配置的对话仍会保留自己的规则。' : '可随时再次为该对话创建新的规则覆盖。'}
        </p>
      </Modal>
    </fieldset>
  );
}
