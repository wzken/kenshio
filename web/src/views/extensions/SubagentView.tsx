import * as React from 'react';
import { Bot, Clock, FlaskConical, Paperclip, Pencil, Play, Plus, RefreshCw, Square, Trash2, XCircle } from 'lucide-react';
import { Badge, Button, EmptyState, Input, Modal, Select, Switch, Textarea } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { formatScopeKey } from '../../lib/humanize';
import { api, errorCopy } from '../../lib/utils';
import { ExtError, ExtLoading, ExtPageHeader, ExtSection, fmtTime } from './shared';
import { AgentGuide, AgentInput, type TaskControl } from './AgentCollaboration';
import type { ModelsPayload } from '../../types';

interface SubAgent {
  id: string;
  name: string;
  description: string;
  prompt: string;
  model?: { uid?: string };
  allowedTools: string[];
  triggers: string[];
  maxTurns?: number;
  timeoutMs?: number;
  maxToolCalls?: number;
  scope?: 'all' | 'group' | 'private';
  adminOnly?: boolean;
  resident?: boolean;
  enabled: boolean;
}

interface AvailableTool {
  name: string;
  description?: string;
  plugin?: string;
  adminOnly?: boolean;
}

interface AgentsResponse {
  agents?: SubAgent[];
  maxTurns?: number;
  timeoutMs?: number;
  running?: number;
  queued?: number;
  enableDynamicAgent?: boolean;
  maxConcurrentPerSession?: number;
  backgroundTimeoutMs?: number;
  maxBackgroundPerSession?: number;
  availableTools?: AvailableTool[];
}

type BackgroundStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

interface BackgroundTaskItem extends TaskControl {
  jobId: string;
  agentId: string;
  agentName: string;
  label: string;
  taskPreview: string;
  ownerSessionId: string;
  ownerScopeKey: string;
  ownerAdapterId: string;
  requestedBy: string;
  status: BackgroundStatus;
  progress?: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  turnsUsed: number;
  resultPreview?: string;
  error?: string;
  deliverablesCount: number;
  toolLog?: Array<{ name: string; ok: boolean; output: string }>;
}

interface BackgroundResponse {
  ok: boolean;
  items: BackgroundTaskItem[];
  activeCount: number;
  enabled: boolean;
  jobsAvailable: boolean;
}

const BG_STATUS_META: Record<
  BackgroundStatus,
  { label: string; variant: 'info' | 'warning' | 'success' | 'destructive' | 'outline' | 'secondary' }
> = {
  queued: { label: '排队中', variant: 'warning' },
  running: { label: '执行中', variant: 'info' },
  completed: { label: '已完成', variant: 'success' },
  failed: { label: '失败', variant: 'destructive' },
  cancelled: { label: '已取消', variant: 'outline' },
  interrupted: { label: '已中断', variant: 'secondary' },
};

interface HistoryEntry {
  runId: string;
  agentId: string;
  agentName: string;
  kind: string;
  startedAt: number;
  durationMs: number;
  turnsUsed: number;
  ok: boolean;
  text: string;
  error?: string;
  toolLog?: Array<{ name: string; ok: boolean; output: string }>;
}

interface TestResult {
  ok?: boolean;
  runId?: string;
  result?: string;
  error?: string;
  turnsUsed?: number;
  durationMs?: number;
  toolLog?: Array<{ name: string; ok: boolean; output: string }>;
}

interface AgentForm {
  editingId: string;
  id: string;
  name: string;
  description: string;
  prompt: string;
  modelUid: string;
  triggersText: string;
  allowedTools: string[];
  maxTurns: string;
  timeoutSeconds: string;
  maxToolCalls: string;
  scope: 'all' | 'group' | 'private';
  adminOnly: boolean;
  resident: boolean;
  enabled: boolean;
}

const EMPTY_FORM: AgentForm = {
  editingId: '',
  id: '',
  name: '',
  description: '',
  prompt: '',
  modelUid: '',
  triggersText: '',
  allowedTools: [],
  maxTurns: '',
  timeoutSeconds: '', maxToolCalls: '',
  scope: 'all',
  adminOnly: false,
  resident: false,
  enabled: true,
};

export function SubagentView({ pluginName }: { pluginName: string }) {
  const [agents, setAgents] = React.useState<SubAgent[]>([]);
  const [tools, setTools] = React.useState<AvailableTool[]>([]);
  const [modelUids, setModelUids] = React.useState<string[]>([]);
  const [history, setHistory] = React.useState<HistoryEntry[]>([]);
  const [running, setRunning] = React.useState(0);
  const [queued, setQueued] = React.useState(0);
  const [enableDynamicAgent, setEnableDynamicAgent] = React.useState(false);
  const [maxConcurrentPerSession, setMaxConcurrentPerSession] = React.useState(3);
  const [timeoutMs, setTimeoutMs] = React.useState(45_000);
  const [bgEnabled, setBgEnabled] = React.useState(false);
  const [bgJobsAvailable, setBgJobsAvailable] = React.useState(false);
  const [bgError, setBgError] = React.useState('');
  const [bgTimeoutMs, setBgTimeoutMs] = React.useState(180_000);
  const [bgMaxPerSession, setBgMaxPerSession] = React.useState(2);
  const [bgActiveCount, setBgActiveCount] = React.useState(0);
  const [bgTasks, setBgTasks] = React.useState<BackgroundTaskItem[]>([]);
  const [bgStatusFilter, setBgStatusFilter] = React.useState<string>('');
  const [selectedId, setSelectedId] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const [formOpen, setFormOpen] = React.useState(false);
  const [confirmSwitch, setConfirmSwitch] = React.useState(false);
  const [form, setForm] = React.useState<AgentForm>(EMPTY_FORM);
  const [deleting, setDeleting] = React.useState<SubAgent | null>(null);
  const [testAgent, setTestAgent] = React.useState<SubAgent | null>(null);
  const [testTask, setTestTask] = React.useState('');
  const [testChatType, setTestChatType] = React.useState<'private' | 'group'>('private');
  const [testResult, setTestResult] = React.useState<TestResult | null>(null);
  const [testing, setTesting] = React.useState(false);
  const [activeRunId, setActiveRunId] = React.useState('');

  const selected = agents.find((agent) => agent.id === selectedId) ?? agents[0];

  const loadBackground = React.useCallback(async () => {
    try {
      const qs = bgStatusFilter ? `background?status=${encodeURIComponent(bgStatusFilter)}&limit=50` : 'background?limit=50';
      const data = await extApi<BackgroundResponse>(pluginName, 'GET', qs);
      if (!data?.ok || !Array.isArray(data.items) || !Number.isInteger(data.activeCount)
        || typeof data.enabled !== 'boolean' || typeof data.jobsAvailable !== 'boolean') {
        throw new Error('后台委托响应格式无效');
      }
      setBgTasks(data.items);
      setBgActiveCount(data.activeCount);
      setBgEnabled(data.enabled);
      setBgJobsAvailable(data.jobsAvailable);
      setBgError('');
    } catch (err) {
      setBgError(errorCopy('后台委托加载失败', '请刷新状态后重试', err));
    }
  }, [bgStatusFilter, pluginName]);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const [agentData, historyData, modelsData] = await Promise.all([
        extApi<AgentsResponse>(pluginName, 'GET', 'agents'),
        extApi<{ history: HistoryEntry[] }>(pluginName, 'GET', 'history?limit=100'),
        api<ModelsPayload>('GET', '/api/models'),
        loadBackground(),
      ]);
      if (!Array.isArray(agentData?.agents) || !Array.isArray(agentData.availableTools) || !Array.isArray(historyData?.history)) {
        throw new Error('子代理列表或运行历史响应格式无效');
      }
      const nextAgents = agentData.agents;
      setAgents(nextAgents);
      setTools(agentData.availableTools);
      setModelUids(Object.keys(modelsData.catalog).filter(uid => modelsData.overrides?.[uid]?.enabled !== false &&
        modelsData.endpoints.endpoints.some(e => e.id === modelsData.catalog[uid]?.endpointId && e.enabled !== false)));
      setRunning(Number(agentData.running) || 0);
      setQueued(Number(agentData.queued) || 0);
      setEnableDynamicAgent(agentData.enableDynamicAgent === true);
      if (typeof agentData.maxConcurrentPerSession === 'number') setMaxConcurrentPerSession(agentData.maxConcurrentPerSession);
      if (typeof agentData.timeoutMs === 'number') setTimeoutMs(agentData.timeoutMs);
      if (typeof agentData.backgroundTimeoutMs === 'number') setBgTimeoutMs(agentData.backgroundTimeoutMs);
      if (typeof agentData.maxBackgroundPerSession === 'number') setBgMaxPerSession(agentData.maxBackgroundPerSession);
      setHistory(historyData.history);
      setSelectedId((current) => (nextAgents.some((agent) => agent.id === current) ? current : nextAgents[0]?.id ?? ''));
      setError('');
    } catch (err) {
      setError(errorCopy('子代理加载失败', '请刷新后重试', err));
    } finally {
      setLoading(false);
    }
  }, [loadBackground, pluginName]);

  React.useEffect(() => {
    void load();
  }, [load]);

  React.useEffect(() => {
    if (!bgEnabled && bgActiveCount <= 0) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadBackground();
    }, bgActiveCount > 0 ? 2000 : 6000);
    return () => window.clearInterval(timer);
  }, [bgEnabled, bgActiveCount, loadBackground]);

  const cancelBackgroundTask = async (jobId: string) => {
    setBusy(`bg-cancel-${jobId}`);
    try {
      const res = await extApi<{ ok?: boolean; error?: string }>(
        pluginName,
        'POST',
        `background/${encodeURIComponent(jobId)}/cancel`,
        {},
      );
      if (res.ok === false) {
        setError(res.error || '取消后台任务失败，请刷新状态后重试');
      }
      await loadBackground();
    } catch (err) {
      setError(errorCopy('取消后台任务失败', '请刷新状态后重试', err));
    } finally {
      setBusy('');
    }
  };

  const openCreate = () => {
    setForm(EMPTY_FORM);
    setFormOpen(true);
  };

  const openEdit = (agent: SubAgent) => {
    setForm({
      editingId: agent.id,
      id: agent.id,
      name: agent.name,
      description: agent.description,
      prompt: agent.prompt,
      modelUid: agent.model?.uid ?? '',
      triggersText: (agent.triggers ?? []).join(', '),
      allowedTools: Array.isArray(agent.allowedTools) ? [...agent.allowedTools] : [],
      maxTurns: agent.maxTurns ? String(agent.maxTurns) : '',
      timeoutSeconds: agent.timeoutMs ? String(agent.timeoutMs / 1000) : '',
      maxToolCalls: agent.maxToolCalls === undefined ? '' : String(agent.maxToolCalls),
      scope: agent.scope ?? 'all',
      adminOnly: Boolean(agent.adminOnly),
      resident: Boolean(agent.resident),
      enabled: agent.enabled !== false,
    });
    setFormOpen(true);
  };

  const save = async () => {
    if (!form.name.trim() || !form.prompt.trim()) {
      setError('子代理名称与系统提示词不能为空');
      return;
    }
    setBusy('save');
    try {
      const trimmedId = (form.editingId || form.id).trim();
      const payload = {
        mode: form.editingId ? 'upsert' : 'create',
        ...(trimmedId ? { id: trimmedId } : {}),
        name: form.name.trim(),
        description: form.description.trim(),
        prompt: form.prompt,
        ...(form.modelUid.trim() ? { model: { uid: form.modelUid.trim() } } : {}),
        triggers: form.triggersText.split(/[,，\n]+/).map((item) => item.trim()).filter(Boolean),
        allowedTools: form.allowedTools,
        ...(form.maxTurns ? { maxTurns: Number(form.maxTurns) } : {}),
        ...(form.timeoutSeconds ? { timeoutMs: Number(form.timeoutSeconds) * 1000 } : {}),
        ...(form.maxToolCalls ? { maxToolCalls: Number(form.maxToolCalls) } : {}),
        scope: form.scope,
        adminOnly: form.adminOnly,
        resident: form.resident,
        enabled: form.enabled,
      };
      const result = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'POST', 'agents', payload);
      if (result.ok === false) {
        setError(result.error || '保存子代理失败');
        return;
      }
      setFormOpen(false);
      await load();
    } catch (err) {
      setError(errorCopy('保存子代理失败', '请检查 ID 与提示词长度', err));
    } finally {
      setBusy('');
    }
  };

  const toggle = async (agent: SubAgent) => {
    setBusy(`toggle-${agent.id}`);
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'POST', 'agents', {
        id: agent.id,
        mode: 'upsert',
        name: agent.name,
        description: agent.description,
        prompt: agent.prompt,
        triggers: agent.triggers,
        allowedTools: agent.allowedTools,
        scope: agent.scope ?? 'all',
        adminOnly: Boolean(agent.adminOnly),
        resident: Boolean(agent.resident),
        enabled: !agent.enabled,
        ...(agent.maxTurns ? { maxTurns: agent.maxTurns } : {}),
        timeoutMs: agent.timeoutMs, maxToolCalls: agent.maxToolCalls,
        ...(agent.model?.uid ? { model: agent.model } : {}),
      });
      if (result.ok === false) setError(result.error || '切换失败');
      await load();
    } catch (err) {
      setError(errorCopy('切换子代理失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setBusy('delete');
    try {
      await extApi(pluginName, 'DELETE', `agents/${encodeURIComponent(deleting.id)}`);
      setDeleting(null);
      await load();
    } catch (err) {
      setError(errorCopy('删除子代理失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const runTest = async () => {
    if (!testAgent || !testTask.trim()) {
      setError('测试任务不能为空');
      return;
    }
    const runId = crypto.randomUUID();
    setActiveRunId(runId);
    setTesting(true);
    setTestResult(null);
    try {
      const result = await extApi<TestResult>(pluginName, 'POST', `agents/${encodeURIComponent(testAgent.id)}/test`, {
        task: testTask.trim(),
        chatType: testChatType,
        runId,
      });
      setTestResult(result);
      if (result.ok === false) setError(result.error || '试跑失败');
      await load();
    } catch (err) {
      setError(errorCopy('试跑失败', '请稍后重试或查看运行历史', err));
    } finally {
      setTesting(false);
      setActiveRunId('');
    }
  };

  const abortTest = async () => {
    if (!activeRunId) return;
    setBusy('abort');
    try {
      await extApi(pluginName, 'POST', `test/${encodeURIComponent(activeRunId)}/abort`, {});
    } catch (err) {
      setError(errorCopy('停止试跑失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const historySuccess = history.length
    ? Math.round((history.filter((entry) => entry.ok).length / history.length) * 100)
    : 0;

  return (
    <>
      <ExtPageHeader
        icon={<Bot className="size-4.5" />}
        title="子代理编排"
        description={`按触发词委派给专职角色 · 每会话并发上限 ${maxConcurrentPerSession} · 单次超时 ${Math.round(timeoutMs / 1000)} 秒`}
        actions={
          <>
            <Button variant="outline" size="sm" loading={loading} onClick={() => void load()}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
            <Button variant="outline" size="sm" disabled={loading || !!busy || !!bgError || !bgJobsAvailable || bgActiveCount > 0} onClick={() => setConfirmSwitch(true)}>
              {bgEnabled ? '关闭后台委托' : '开启后台委托'}
            </Button>
            <Button variant="brand" size="sm" onClick={openCreate}>
              <Plus className="size-3.5" />
              新建子代理
            </Button>
          </>
        }
      />

      <ExtError message={error} onRetry={() => void load()} />
      <AgentGuide enabled={bgEnabled && bgJobsAvailable} ids={agents.map(a => a.id)} onPick={preset => {
        setForm({ ...EMPTY_FORM, id: preset.id, name: preset.name, prompt: preset.prompt, description: preset.description,
          triggersText: preset.triggersText, allowedTools: preset.tools.filter(id => tools.some(t => t.name === id && !t.adminOnly)) });
        setFormOpen(true);
      }} />

      <dl className="grid grid-cols-2 gap-y-3 rounded-2xl border border-[var(--coss-border)] bg-[var(--coss-surface)] py-4 sm:grid-cols-4">
        {[
          ['已启用角色', `${agents.filter(agent => agent.enabled).length} / ${agents.length}`, enableDynamicAgent ? '允许临时角色' : '仅预设角色'],
          ['前台运行 / 总排队', `${running} / ${queued}`, `每会话并发 ${maxConcurrentPerSession}`],
          ['后台进行中', bgActiveCount, bgEnabled && bgJobsAvailable ? `每会话 ${bgMaxPerSession} 个 · ${Math.round(bgTimeoutMs / 1000)} 秒上限` : bgJobsAvailable ? '未启用' : '任务服务未运行'],
          ['前台成功率', history.length ? `${historySuccess}%` : '—', `${history.length} 条记录 · ${tools.length} 个工具`],
        ].map(([title, value, detail]) => <div key={title} className="min-w-0 px-4 text-xs text-[var(--coss-muted)] even:border-l sm:[&:not(:first-child)]:border-l border-[var(--coss-border)]">
          <dt>{title}</dt><dd className="my-1 text-xl font-semibold tabular-nums text-[var(--coss-text)]">{value}</dd><dd>{detail}</dd>
        </div>)}
      </dl>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
        <ExtSection title="代理列表" description="选择后可编辑、启停、试跑或删除。">
          {loading && agents.length === 0 ? (
            <ExtLoading />
          ) : agents.length === 0 ? (
            <EmptyState icon={<Bot className="size-4.5" />} title="还没有子代理" description="从上方模板开始，或新建一个专职角色。" />
          ) : (
            <div className="space-y-1.5">
              {agents.map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  onClick={() => setSelectedId(agent.id)}
                  className={`w-full rounded-xl border px-3 py-2.5 text-left transition-colors ${
                    selected?.id === agent.id
                      ? 'border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)]'
                      : 'border-black/[0.06] hover:bg-black/[0.025] dark:border-white/[0.07] dark:hover:bg-white/[0.03]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[13px] font-medium text-zinc-900 dark:text-zinc-100">{agent.name}</span>
                    <Badge variant={agent.enabled ? 'success' : 'outline'} size="xs">{agent.enabled ? '启用' : '停用'}</Badge>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">delegate_{agent.id}</div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {(agent.triggers ?? []).slice(0, 3).map((trigger) => <Badge key={trigger} variant="secondary" size="xs">{trigger}</Badge>)}
                  </div>
                </button>
              ))}
            </div>
          )}
        </ExtSection>

        <div className="flex min-w-0 flex-col gap-4">
          {selected ? (
            <ExtSection
              title={selected.name}
              description={selected.description || `delegate_${selected.id}`}
              actions={
                <>
                  <Switch checked={selected.enabled} disabled={busy === `toggle-${selected.id}`} onCheckedChange={() => void toggle(selected)} aria-label="启停子代理" />
                  <Button variant="outline" size="xs" onClick={() => openEdit(selected)}>
                    <Pencil className="size-3.5" />
                    编辑
                  </Button>
                  <Button variant="ghost" size="icon" onClick={() => setDeleting(selected)} aria-label="删除子代理">
                    <Trash2 className="size-3.5 text-red-500" />
                  </Button>
                </>
              }
            >
              <div className="grid grid-cols-1 gap-2 text-[12px] sm:grid-cols-3">
                <div className="rounded-lg border border-black/[0.06] px-3 py-2 dark:border-white/[0.07]">
                  <div className="text-zinc-500">作用域</div>
                  <div>{{ all: '全部会话', group: '群聊', private: '私聊' }[selected.scope ?? 'all']}</div>
                </div>
                <div className="rounded-lg border border-black/[0.06] px-3 py-2 dark:border-white/[0.07]">
                  <div className="text-zinc-500">最大轮数</div>
                  <div className="font-mono">{selected.maxTurns ?? '默认'}</div>
                </div>
                <div className="rounded-lg border border-black/[0.06] px-3 py-2 dark:border-white/[0.07]">
                  <div className="text-zinc-500">权限</div>
                  <div>{selected.adminOnly ? '仅管理员' : '所有用户'}{selected.resident ? ' · 常驻' : ''}</div>
                </div>
              </div>
              <div>
                <div className="mb-1 text-[12px] font-medium text-zinc-600 dark:text-zinc-300">允许工具</div>
                <div className="flex flex-wrap gap-1">
                  {selected.maxToolCalls !== 0 && (selected.allowedTools ?? []).length ? selected.allowedTools.map((tool) => <Badge key={tool} variant="outline" size="xs">{tool}</Badge>) : <span className="text-[12px] text-zinc-500">不调用工具</span>}
                </div>
              </div>
              <div>
                <div className="mb-1 text-[12px] font-medium text-zinc-600 dark:text-zinc-300">触发词</div>
                <div className="flex flex-wrap gap-1">
                  {(selected.triggers ?? []).length ? selected.triggers.map((trigger) => <Badge key={trigger} variant="secondary" size="xs">{trigger}</Badge>) : <span className="text-[12px] text-zinc-500">仅手动 / delegate 工具</span>}
                </div>
              </div>
              <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-zinc-50 p-3 font-mono text-[11.5px] text-zinc-700 dark:bg-white/[0.03] dark:text-zinc-300">
                {selected.prompt}
              </pre>
              <Button
                variant="brand"
                size="sm"
                onClick={() => {
                  setTestAgent(selected);
                  setTestTask('');
                  setTestResult(null);
                }}
              >
                <FlaskConical className="size-3.5" />
                试跑子代理
              </Button>
            </ExtSection>
          ) : (
            <ExtSection title="代理详情">
              <p className="py-6 text-center text-[13px] text-zinc-500 dark:text-zinc-400">选择左侧子代理查看详情。</p>
            </ExtSection>
          )}

          <ExtSection
            className={bgTasks.length ? 'order-first min-w-0' : 'min-w-0'}
            title="后台委托任务"
            description={
              bgEnabled && bgJobsAvailable
                ? `执行与送达状态分别显示 · 原会话可用 /bg-tasks 查看或 /bg-cancel 取消。`
                : '开启后台委托后，可在此查看进度和送达状态。'
            }
            actions={
              <div className="flex items-center gap-2">
                <Select
                  selectSize="sm"
                  wrapperClassName="w-28"
                  className="h-8 text-[12px]"
                  aria-label="按后台任务状态筛选"
                  value={bgStatusFilter}
                  onValueChange={setBgStatusFilter}
                >
                  <option value="">全部状态</option>
                  <option value="running">执行中</option>
                  <option value="queued">排队中</option>
                  <option value="completed">已完成</option>
                  <option value="failed">失败</option>
                  <option value="cancelled">已取消</option>
                  <option value="interrupted">已中断</option>
                </Select>
                <Badge variant="outline">{bgTasks.length} 条</Badge>
              </div>
            }
          >
            {bgError ? <ExtError message={bgError} onRetry={() => void loadBackground()} /> : bgTasks.length === 0 ? (
              <p className="py-6 text-center text-[13px] text-zinc-500 dark:text-zinc-400">
                {bgStatusFilter ? '当前筛选状态下没有后台委托任务。' : '还没有后台委托任务记录。'}
              </p>
            ) : (
              <div className="max-h-[420px] space-y-2 overflow-y-auto pr-1">
                {bgTasks.map((task) => {
                  const meta = BG_STATUS_META[task.status] ?? { label: task.status, variant: 'outline' as const };
                  const active = task.status === 'queued' || task.status === 'running';
                  const scopeLabel = formatScopeKey(task.ownerScopeKey).label;
                  return (
                    <article
                      key={task.jobId}
                      className="rounded-xl border border-black/[0.06] px-3 py-2.5 dark:border-white/[0.07]"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={meta.variant} size="xs">{meta.label}</Badge>
                        <span className="min-w-0 truncate text-[12.5px] font-medium text-zinc-900 dark:text-zinc-100">
                          {task.label}
                        </span>
                        <span className="text-[11px] text-zinc-500">
                          {task.agentName} · {scopeLabel}
                        </span>
                        {task.deliverablesCount > 0 && (
                          <span className="inline-flex items-center gap-0.5 text-[11px] text-teal-700 dark:text-teal-400">
                            <Paperclip className="size-3" />
                            {task.deliverablesCount} 产物
                          </span>
                        )}
                        <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-zinc-500">
                          <Clock className="size-3" />
                          {fmtTime(task.startedAt)}
                          {task.durationMs !== undefined && ` · ${(task.durationMs / 1000).toFixed(1)}s`}
                        </span>
                      </div>

                      <AgentInput task={task} active={active} plugin={pluginName} reload={loadBackground} />
                      {task.progress && active && (
                        <p className="mt-1 text-[12px] text-teal-700 dark:text-teal-300">{task.progress}</p>
                      )}
                      <p className="mt-1 line-clamp-2 whitespace-pre-wrap break-words text-[12px] text-zinc-600 dark:text-zinc-300">
                        {task.error || task.resultPreview || task.taskPreview || '—'}
                      </p>

                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono text-[11px] text-zinc-400">
                          {task.jobId} · {task.turnsUsed} 轮
                        </span>
                        {active && (
                          <Button
                            variant="outline"
                            size="xs"
                            loading={busy === `bg-cancel-${task.jobId}`}
                            onClick={() => void cancelBackgroundTask(task.jobId)}
                          >
                            <XCircle className="size-3" />
                            取消任务
                          </Button>
                        )}
                      </div>

                      {task.toolLog && task.toolLog.length > 0 && (
                        <details className="mt-2 border-t border-black/[0.05] pt-1.5 dark:border-white/[0.06]">
                          <summary className="cursor-pointer select-none text-[11.5px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200">
                            工具调用轨迹（{task.toolLog.length} 次）
                          </summary>
                          <div className="mt-1.5 space-y-1">
                            {task.toolLog.map((entry, idx) => (
                              <div key={`${entry.name}-${idx}`} className="flex items-start gap-1.5 text-[11.5px]">
                                <span className={entry.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500'}>
                                  {entry.ok ? '✓' : '✕'}
                                </span>
                                <span className="shrink-0 font-mono text-zinc-700 dark:text-zinc-200">{entry.name}</span>
                                <span className="min-w-0 truncate text-zinc-500">{entry.output}</span>
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </ExtSection>

          <ExtSection
            title="运行历史"
            description="旁路记录最近 100 次触发与试跑。"
            actions={<Badge variant="outline">{history.length} 条</Badge>}
          >
            {history.length === 0 ? (
              <p className="py-6 text-center text-[13px] text-zinc-500 dark:text-zinc-400">还没有运行记录。</p>
            ) : (
              <div className="max-h-[420px] space-y-2 overflow-y-auto pr-1">
                {history.map((entry) => (
                  <article key={entry.runId} className="rounded-xl border border-black/[0.06] px-3 py-2.5 dark:border-white/[0.07]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={entry.ok ? 'success' : 'destructive'} size="xs">{entry.ok ? '成功' : '失败'}</Badge>
                      <span className="text-[12.5px] font-medium text-zinc-800 dark:text-zinc-100">{entry.agentName}</span>
                      <span className="text-[11px] text-zinc-500">{entry.kind} · {entry.turnsUsed} 轮 · {entry.durationMs}ms</span>
                      <span className="ml-auto text-[11px] text-zinc-500">{fmtTime(entry.startedAt)}</span>
                    </div>
                    <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-[12px] text-zinc-600 dark:text-zinc-300">{entry.error || entry.text || '—'}</p>
                  </article>
                ))}
              </div>
            )}
          </ExtSection>
        </div>
      </div>

      <Modal open={confirmSwitch} onOpenChange={setConfirmSwitch} preventClose={busy === 'switch'} size="sm"
        title={bgEnabled ? '关闭后台委托？' : '开启后台委托？'}
        footer={<><Button variant="outline" size="sm" disabled={!!busy} onClick={() => setConfirmSwitch(false)}>取消</Button>
          <Button size="sm" loading={busy === 'switch'} onClick={async () => {
            setBusy('switch');
            try {
              await extApi(pluginName, 'POST', 'collaboration', { enabled: !bgEnabled });
              await load();
            } catch (err) { setError(errorCopy('切换失败', '请刷新并检查插件', err)); }
            finally { setBusy(''); setConfirmSwitch(false); }
          }}>确认切换</Button></>}>
        <p className="text-sm leading-relaxed">此设置对所有会话生效，保存时会重新加载所属插件包。开启后，允许使用这些工具的对话可并行调用已启用的角色，可能增加模型用量。临时代理和特权工具不会自动开启。</p>
      </Modal>
      <Modal
        open={formOpen}
        onOpenChange={setFormOpen}
        title={form.editingId ? '编辑子代理' : '新建子代理'}
        description="保存后，主模型就能按触发词委派任务。请只勾选角色确实需要的工具。"
        size="lg"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setFormOpen(false)}>取消</Button>
            <Button variant="brand" size="sm" loading={busy === 'save'} onClick={() => void save()}>保存</Button>
          </>
        }
      >
        <div className="space-y-3" data-config-dirty={formOpen}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-[12px] font-medium">
              <span>ID（新建可留空自动生成）</span>
              <Input className="font-mono" value={form.id} disabled={Boolean(form.editingId)} onChange={(event) => setForm({ ...form, id: event.target.value })} />
            </label>
            <label className="space-y-1 text-[12px] font-medium">
              <span>名称</span>
              <Input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
            </label>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-[12px] font-medium">
              <span>描述</span>
              <Input value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} />
            </label>
            <label className="space-y-1 text-[12px] font-medium">
              <span>专属模型（可选）</span>
              <Select value={form.modelUid} onChange={(event) => setForm({ ...form, modelUid: event.target.value })} selectSize="sm">
                <option value="">跟随默认对话模型</option>
                {form.modelUid && !modelUids.includes(form.modelUid) && (
                  <option value={form.modelUid}>{form.modelUid}（当前配置）</option>
                )}
                {modelUids.map((uid) => (
                  <option key={uid} value={uid}>{uid}</option>
                ))}
              </Select>
            </label>
          </div>
          <label className="space-y-1 text-[12px] font-medium">
            <span>系统提示词</span>
            <Textarea rows={5} className="font-mono text-[12px]" value={form.prompt} onChange={(event) => setForm({ ...form, prompt: event.target.value })} />
          </label>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <label>工具调用预算（次）<Input type="number" min={0} max={40} value={form.maxToolCalls} placeholder="默认 40，0 为禁用" onChange={e => setForm({ ...form, maxToolCalls: e.target.value })} /></label>
            <label>任务超时（秒）<Input type="number" min={1} max={600} value={form.timeoutSeconds} placeholder="不超过全局上限" onChange={e => setForm({ ...form, timeoutSeconds: e.target.value })} /></label>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="space-y-1 text-[12px] font-medium">
              <span>触发词（逗号分隔）</span>
              <Input value={form.triggersText} onChange={(event) => setForm({ ...form, triggersText: event.target.value })} />
            </label>
            <label className="space-y-1 text-[12px] font-medium">
              <span>最大轮数</span>
              <Input type="number" min={1} max={12} value={form.maxTurns} onChange={(event) => setForm({ ...form, maxTurns: event.target.value })} placeholder="默认" />
            </label>
            <label className="space-y-1 text-[12px] font-medium">
              <span>作用域</span>
              <Select value={form.scope} onChange={(event) => setForm({ ...form, scope: event.target.value as AgentForm['scope'] })} selectSize="sm">
                <option value="all">all</option>
                <option value="group">group</option>
                <option value="private">private</option>
              </Select>
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-4 rounded-xl border border-black/[0.06] px-3 py-2.5 text-[12px] dark:border-white/[0.07]">
            <label className="flex items-center gap-2"><Switch checked={form.enabled} onCheckedChange={(checked) => setForm({ ...form, enabled: checked })} aria-label="启用" />启用</label>
            <label className="flex items-center gap-2"><Switch checked={form.adminOnly} onCheckedChange={(checked) => setForm({ ...form, adminOnly: checked })} aria-label="仅管理员" />仅管理员</label>
            <label className="flex items-center gap-2"><Switch checked={form.resident} onCheckedChange={(checked) => setForm({ ...form, resident: checked })} aria-label="常驻" />常驻工具</label>
          </div>
          <div>
            <div className="mb-1.5 text-[12px] font-medium text-zinc-600 dark:text-zinc-300">允许工具（不选则只做文本分析）</div>
            <div className="grid max-h-52 grid-cols-1 gap-1 overflow-y-auto rounded-xl border border-black/[0.06] p-2 sm:grid-cols-2 dark:border-white/[0.07]">
              {tools.map((tool) => {
                const checked = form.allowedTools.includes(tool.name);
                return (
                  <label key={tool.name} className="flex items-start gap-2 rounded-lg px-2 py-1.5 text-[12px] hover:bg-black/[0.03] dark:hover:bg-white/[0.04]">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={checked}
                      onChange={(event) => setForm({
                        ...form,
                        allowedTools: event.target.checked
                          ? [...form.allowedTools, tool.name]
                          : form.allowedTools.filter((item) => item !== tool.name),
                      })}
                    />
                    <span className="min-w-0">
                      <span className="block font-mono text-[11.5px] text-zinc-800 dark:text-zinc-200">{tool.name}</span>
                      <span className="block truncate text-[11px] text-zinc-500">{tool.description || tool.plugin || ''}</span>
                    </span>
                  </label>
                );
              })}
              {tools.length === 0 && <span className="p-2 text-[12px] text-zinc-500">没有可用工具。</span>}
            </div>
          </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(testAgent)}
        onOpenChange={(open) => { if (!open && !testing) setTestAgent(null); }}
        title={testAgent ? `试跑：${testAgent.name}` : '试跑'}
        description={testAgent ? `delegate_${testAgent.id}` : undefined}
        size="lg"
        preventClose={testing}
        footer={
          <>
            <Button variant="outline" size="sm" disabled={testing} onClick={() => setTestAgent(null)}>关闭</Button>
            {testing ? (
              <Button variant="destructive" size="sm" loading={busy === 'abort'} onClick={() => void abortTest()}>
                <Square className="size-3.5" />
                停止试跑
              </Button>
            ) : (
              <Button variant="brand" size="sm" onClick={() => void runTest()}>
                <Play className="size-3.5" />
                开始试跑
              </Button>
            )}
          </>
        }
      >
        <div className="space-y-3">
          <label className="space-y-1 text-[12px] font-medium">
            <span>测试任务</span>
            <Textarea rows={4} value={testTask} onChange={(event) => setTestTask(event.target.value)} placeholder="给子代理一个具体任务" />
          </label>
          <label className="w-40 space-y-1 text-[12px] font-medium">
            <span>会话类型</span>
            <Select value={testChatType} onChange={(event) => setTestChatType(event.target.value === 'group' ? 'group' : 'private')} selectSize="sm">
              <option value="private">private</option>
              <option value="group">group</option>
            </Select>
          </label>
          {testing && <p className="text-[12px] text-zinc-500 dark:text-zinc-400">正在运行… 最多 {Math.round(timeoutMs / 1000)} 秒，可随时停止。</p>}
          {testResult && (
            <div className="space-y-2 rounded-xl border border-black/[0.07] p-3 dark:border-white/[0.08]">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={testResult.ok ? 'success' : 'destructive'}>{testResult.ok ? '成功' : '失败'}</Badge>
                <span className="text-[11px] text-zinc-500">{testResult.turnsUsed ?? 0} 轮 · {testResult.durationMs ?? 0}ms</span>
              </div>
              <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[12px] text-zinc-700 dark:text-zinc-300">
                {testResult.error || testResult.result || '（无输出）'}
              </pre>
              {testResult.toolLog && testResult.toolLog.length > 0 && (
                <div className="space-y-1">
                  {testResult.toolLog.map((entry, index) => (
                    <div key={`${entry.name}-${index}`} className="text-[11.5px] text-zinc-500">
                      <Badge variant={entry.ok ? 'success' : 'destructive'} size="xs">{entry.name}</Badge> {entry.output.slice(0, 160)}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </Modal>

      <Modal
        open={Boolean(deleting)}
        onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title="删除子代理？"
        description={deleting ? `delegate_${deleting.id} 工具会被注销。` : undefined}
        size="sm"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setDeleting(null)}>取消</Button>
            <Button variant="destructive" size="sm" loading={busy === 'delete'} onClick={() => void remove()}>删除</Button>
          </>
        }
      >
        <p className="text-[13px] text-zinc-600 dark:text-zinc-300">历史运行记录会保留。</p>
      </Modal>
    </>
  );
}
