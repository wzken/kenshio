import * as React from 'react';
import { Clock3, Pencil, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Badge, Button, EmptyState, Input, Modal, Select, Switch, Textarea } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { api, cn, errorCopy } from '../../lib/utils';
import { ExtError, ExtKpi, ExtLoading, ExtPageHeader, ExtSection, fmtTime } from './shared';

interface CronTarget {
  platform?: string;
  sessionId?: string;
}

interface CronLog {
  ts: number;
  ok: boolean;
  detail?: string;
  jobId?: string;
}

interface CronJob {
  id: string;
  name: string;
  enabled: boolean;
  cron?: string;
  runAt?: number;
  nextRunAt?: number;
  action?: string;
  payload?: string;
  toolArgs?: Record<string, unknown>;
  target?: CronTarget;
  recentLogs?: CronLog[];
}

interface CronResponse {
  jobs?: CronJob[];
  logs?: CronLog[];
  timezone?: string;
  maxJobsPerSession?: number;
}

interface ScopeRow {
  scopeKey: string;
  atoms?: number;
}

interface FormState {
  editId: string;
  name: string;
  platform: string;
  sessionId: string;
  cron: string;
  runAtLocal: string;
  delayMinutes: string;
  action: 'message' | 'tool' | 'agent';
  payload: string;
  toolArgsText: string;
}

const PRESETS = [
  { label: '每 30 分钟', cron: '*/30 * * * *' },
  { label: '每小时', cron: '0 * * * *' },
  { label: '每天 08:00', cron: '0 8 * * *' },
  { label: '工作日 09:00', cron: '0 9 * * 1-5' },
  { label: '每周一 10:00', cron: '0 10 * * 1' },
];

const EMPTY_FORM: FormState = {
  editId: '',
  name: '',
  platform: 'onebot',
  sessionId: '',
  cron: '',
  runAtLocal: '',
  delayMinutes: '',
  action: 'message',
  payload: '',
  toolArgsText: '',
};

const ACTION_LABEL: Record<string, string> = {
  message: '直发消息',
  tool: '调用工具',
  agent: 'AI 执行',
};

export function CronView({ pluginName }: { pluginName: string }) {
  const [jobs, setJobs] = React.useState<CronJob[]>([]);
  const [logs, setLogs] = React.useState<CronLog[]>([]);
  const [timezone, setTimezone] = React.useState('Asia/Shanghai');
  const [maxJobs, setMaxJobs] = React.useState(10);
  const [scopes, setScopes] = React.useState<ScopeRow[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');
  const [busyId, setBusyId] = React.useState('');
  const [showForm, setShowForm] = React.useState(false);
  const [form, setForm] = React.useState<FormState>(EMPTY_FORM);
  const [cronHint, setCronHint] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [deleting, setDeleting] = React.useState<CronJob | null>(null);
  const [logJobFilter, setLogJobFilter] = React.useState('');
  const [logStatusFilter, setLogStatusFilter] = React.useState('');

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const data = await extApi<CronResponse>(pluginName, 'GET', 'jobs');
      setJobs(Array.isArray(data.jobs) ? data.jobs : []);
      setLogs(Array.isArray(data.logs) ? data.logs : []);
      if (data.timezone) setTimezone(data.timezone);
      if (typeof data.maxJobsPerSession === 'number') setMaxJobs(data.maxJobsPerSession);
      setError('');
    } catch (err) {
      setError(errorCopy('任务加载失败', '请刷新后重试', err));
    } finally {
      setLoading(false);
    }
  }, [pluginName]);

  React.useEffect(() => {
    void load();
    void api<{ scopes?: ScopeRow[] }>('GET', '/api/cognitive/scopes')
      .then((data) => setScopes(Array.isArray(data.scopes) ? data.scopes : []))
      .catch(() => setScopes([]));
  }, [load]);

  React.useEffect(() => {
    const expression = form.cron.trim();
    if (!expression) {
      setCronHint('');
      return;
    }
    const timer = window.setTimeout(() => {
      void extApi<{ ok?: boolean; summary?: string; nextRunAt?: number; error?: string }>(
        pluginName,
        'GET',
        `preview?cron=${encodeURIComponent(expression)}&timezone=${encodeURIComponent(timezone)}`,
      )
        .then((data) => {
          setCronHint(
            data.ok
              ? `${data.summary ?? ''}${data.nextRunAt ? ` · 下次 ${fmtTime(data.nextRunAt)}` : ''}`
              : data.error || 'Cron 表达式无效',
          );
        })
        .catch(() => setCronHint('Cron 预览失败，保存后仍会按服务端时间计算'));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [form.cron, pluginName, timezone]);

  const kpi = React.useMemo(() => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const failures = logs.filter((entry) => !entry.ok).length;
    return {
      enabled: jobs.filter((job) => job.enabled).length,
      failures,
      within24h: logs.filter((entry) => entry.ts >= cutoff).length,
      rate: logs.length ? ((logs.length - failures) / logs.length) * 100 : 100,
    };
  }, [jobs, logs]);

  const visibleLogs = React.useMemo(
    () => logs.filter((entry) => {
      if (logJobFilter && entry.jobId !== logJobFilter) return false;
      if (logStatusFilter === 'ok' && !entry.ok) return false;
      if (logStatusFilter === 'fail' && entry.ok) return false;
      return true;
    }).slice(0, 100),
    [logJobFilter, logStatusFilter, logs],
  );

  const openCreate = () => {
    setForm(EMPTY_FORM);
    setCronHint('');
    setShowForm(true);
  };

  const openEdit = (job: CronJob) => {
    setForm({
      editId: job.id,
      name: job.name,
      platform: job.target?.platform ?? 'onebot',
      sessionId: job.target?.sessionId ?? '',
      cron: job.cron ?? '',
      runAtLocal: job.runAt ? new Date(job.runAt).toISOString().slice(0, 16) : '',
      delayMinutes: '',
      action: job.action === 'tool' || job.action === 'agent' ? job.action : 'message',
      payload: job.payload ?? '',
      toolArgsText: job.toolArgs ? JSON.stringify(job.toolArgs, null, 2) : '',
    });
    setCronHint('');
    setShowForm(true);
  };

  const save = async () => {
    let toolArgs: Record<string, unknown> | undefined;
    if (form.action === 'tool' && form.toolArgsText.trim()) {
      try {
        const parsed: unknown = JSON.parse(form.toolArgsText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          setError('toolArgs 必须是 JSON 对象');
          return;
        }
        toolArgs = parsed as Record<string, unknown>;
      } catch {
        setError('toolArgs JSON 语法有误');
        return;
      }
    }
    const runAt = form.runAtLocal ? new Date(form.runAtLocal).getTime() : undefined;
    const delayMinutes = form.delayMinutes ? Number(form.delayMinutes) : undefined;
    if (!form.cron && !runAt && !delayMinutes) {
      setError('请填写 Cron、精确时间或延迟分钟数。');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload = {
        name: form.name.trim(),
        ...(form.cron ? { cron: form.cron.trim() } : {}),
        ...(!form.cron && runAt ? { runAt } : {}),
        ...(!form.cron && !runAt && delayMinutes ? { delayMinutes } : {}),
        action: form.action,
        payload: form.payload,
        ...(toolArgs ? { toolArgs } : {}),
        target: { platform: form.platform.trim(), sessionId: form.sessionId.trim() },
      };
      const result = form.editId
        ? await extApi<{ ok?: boolean; error?: string }>(pluginName, 'PUT', `jobs/${encodeURIComponent(form.editId)}`, payload)
        : await extApi<{ ok?: boolean; error?: string }>(pluginName, 'POST', 'jobs', payload);
      if (result.ok === false) {
        setError(result.error || '保存失败，请检查名称与时间格式');
        return;
      }
      setShowForm(false);
      setForm(EMPTY_FORM);
      await load();
    } catch (err) {
      setError(errorCopy('保存失败', '请检查名称与时间格式后重试', err));
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (job: CronJob) => {
    setBusyId(job.id);
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(
        pluginName,
        'POST',
        `jobs/${encodeURIComponent(job.id)}/toggle`,
        { enabled: !job.enabled },
      );
      if (result.ok === false) setError(result.error || '切换失败');
      await load();
    } catch (err) {
      setError(errorCopy('切换失败', '请稍后重试', err));
    } finally {
      setBusyId('');
    }
  };

  const runNow = async (job: CronJob) => {
    setBusyId(job.id);
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(
        pluginName,
        'POST',
        `jobs/${encodeURIComponent(job.id)}/run`,
        {},
      );
      if (result.ok === false) setError(result.error || '试跑失败');
      await load();
    } catch (err) {
      setError(errorCopy('试跑失败', '请稍后重试或查看实时日志', err));
    } finally {
      setBusyId('');
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setBusyId(deleting.id);
    try {
      await extApi(pluginName, 'DELETE', `jobs/${encodeURIComponent(deleting.id)}`);
      setDeleting(null);
      await load();
    } catch (err) {
      setError(errorCopy('删除失败', '请稍后重试', err));
    } finally {
      setBusyId('');
    }
  };

  const applyScope = (scopeKey: string) => {
    if (!scopeKey) return;
    const parts = scopeKey.split(':');
    const network = parts.shift();
    setForm((current) => ({
      ...current,
      platform: network === 'web' ? 'webchat' : 'onebot',
      sessionId: parts.join(':'),
    }));
  };

  return (
    <>
      <ExtPageHeader
        icon={<Clock3 className="size-4.5" />}
        title="定时任务"
        description={`时区 ${timezone} · 单会话上限 ${maxJobs} 个任务 · Cron 或一次性延迟二选一`}
        actions={
          <>
            <Button variant="outline" size="sm" loading={loading} onClick={() => void load()}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
            <Button variant="brand" size="sm" onClick={openCreate}>
              <Plus className="size-3.5" />
              新建任务
            </Button>
          </>
        }
      />

      <ExtError message={error} onRetry={() => void load()} />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <ExtKpi label="启用任务数" value={kpi.enabled} detail={`共 ${jobs.length} 个任务`} tone="success" />
        <ExtKpi label="近 100 条成功率" value={`${kpi.rate.toFixed(1)}%`} detail={`24h 内 ${kpi.within24h} 条`} tone="info" />
        <ExtKpi label="最近失败数" value={kpi.failures} detail="点任务可查看最近 10 次状态" tone={kpi.failures ? 'danger' : 'success'} />
      </div>

      <ExtSection
        title="任务列表"
        description="切换启停、立即试跑或编辑规则；删除后不再触发。"
        actions={<Badge variant="outline">{jobs.length} 个</Badge>}
      >
        {loading && jobs.length === 0 ? (
          <ExtLoading />
        ) : jobs.length === 0 ? (
          <EmptyState
            icon={<Clock3 className="size-4.5" />}
            title="还没有定时任务"
            description="创建一个 Cron 表达式或一次性延迟任务，让 Bot 在未来主动执行。"
            action={<Button variant="brand" size="sm" onClick={openCreate}><Plus className="size-3.5" />新建任务</Button>}
          />
        ) : (
          <div className="space-y-2">
            {jobs.map((job) => (
              <article
                key={job.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-black/[0.07] bg-white px-3.5 py-2.5 dark:border-white/[0.08] dark:bg-white/[0.02]"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">{job.name || job.id}</span>
                    <Badge variant={job.enabled ? 'success' : 'outline'}>{job.enabled ? '已启用' : '已停用'}</Badge>
                    <Badge variant="secondary">{ACTION_LABEL[job.action ?? 'message'] ?? job.action}</Badge>
                  </div>
                  <div className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                    {job.cron || (job.runAt ? fmtTime(job.runAt) : '一次性')} · {job.target?.platform ?? '-'}:{job.target?.sessionId ?? '-'}
                  </div>
                  <div className="text-[11.5px] text-zinc-500 dark:text-zinc-400">
                    下次触发：{job.nextRunAt ? fmtTime(job.nextRunAt) : '—'}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Switch
                    checked={job.enabled}
                    disabled={busyId === job.id}
                    onCheckedChange={() => void toggle(job)}
                    aria-label={`${job.name} 启停`}
                  />
                  <Button variant="outline" size="xs" loading={busyId === job.id} onClick={() => void runNow(job)}>
                    <Play className="size-3.5" />
                    试跑
                  </Button>
                  <Button variant="ghost" size="xs" onClick={() => openEdit(job)}>
                    <Pencil className="size-3.5" />
                    编辑
                  </Button>
                  <Button variant="ghost" size="xs" onClick={() => setDeleting(job)}>
                    <Trash2 className="size-3.5 text-red-500" />
                  </Button>
                </div>
              </article>
            ))}
          </div>
        )}
      </ExtSection>

      <ExtSection
        title="最近运行日志"
        description="近 100 条执行记录；筛选后最多展示 100 条。"
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <Select value={logJobFilter} onChange={(event) => setLogJobFilter(event.target.value)} selectSize="sm" wrapperClassName="w-40">
              <option value="">全部任务</option>
              {jobs.map((job) => <option key={job.id} value={job.id}>{job.name || job.id}</option>)}
            </Select>
            <Select value={logStatusFilter} onChange={(event) => setLogStatusFilter(event.target.value)} selectSize="sm" wrapperClassName="w-32">
              <option value="">全部状态</option>
              <option value="ok">成功</option>
              <option value="fail">失败</option>
            </Select>
          </div>
        }
      >
        {visibleLogs.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-zinc-500 dark:text-zinc-400">暂无匹配的运行记录。</p>
        ) : (
          <div className="divide-y divide-black/[0.06] dark:divide-white/[0.07]">
            {visibleLogs.map((entry, index) => (
              <div key={`${entry.ts}-${index}`} className="flex flex-wrap items-center gap-2 py-2 text-[12px]">
                <span className="text-zinc-500 dark:text-zinc-400">{fmtTime(entry.ts, true)}</span>
                <Badge variant={entry.ok ? 'success' : 'destructive'}>{entry.ok ? '成功' : '失败'}</Badge>
                <span className="min-w-0 flex-1 break-words text-zinc-600 dark:text-zinc-300">{entry.detail || '—'}</span>
              </div>
            ))}
          </div>
        )}
      </ExtSection>

      <Modal
        open={showForm}
        onOpenChange={setShowForm}
        title={form.editId ? '编辑定时任务' : '新建定时任务'}
        description="Cron 或一次性时间至少填写其一；tool/agent 类型仅管理员可创建。"
        size="lg"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setShowForm(false)}>取消</Button>
            <Button variant="brand" size="sm" loading={saving} onClick={() => void save()}>保存</Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="space-y-1.5 text-[12px] font-medium">
              <span>任务名称</span>
              <Input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="早报提醒" />
            </label>
            <label className="space-y-1.5 text-[12px] font-medium">
              <span>目标平台</span>
              <Input className="font-mono" value={form.platform} onChange={(event) => setForm({ ...form, platform: event.target.value })} placeholder="onebot" />
            </label>
            <label className="space-y-1.5 text-[12px] font-medium">
              <span>会话 ID</span>
              <Input className="font-mono" value={form.sessionId} onChange={(event) => setForm({ ...form, sessionId: event.target.value })} placeholder="group:123456" />
            </label>
          </div>
          {scopes.length > 0 && (
            <label className="space-y-1.5 text-[12px] font-medium">
              <span>从已授权作用域填入</span>
              <Select value="" onChange={(event) => applyScope(event.target.value)}>
                <option value="">选择作用域（可选）</option>
                {scopes.map((scope) => (
                  <option key={scope.scopeKey} value={scope.scopeKey}>
                    {scope.scopeKey}（{scope.atoms ?? 0}）
                  </option>
                ))}
              </Select>
            </label>
          )}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {PRESETS.map((preset) => (
                <Button
                  key={preset.cron}
                  variant="outline"
                  size="xs"
                  onClick={() => setForm({ ...form, cron: preset.cron, runAtLocal: '', delayMinutes: '' })}
                >
                  {preset.label}
                </Button>
              ))}
            </div>
            <Input
              className="font-mono"
              value={form.cron}
              onChange={(event) => setForm({ ...form, cron: event.target.value, runAtLocal: '', delayMinutes: '' })}
              placeholder="0 8 * * *"
            />
            <p className="text-[12px] text-zinc-500 dark:text-zinc-400">{cronHint || '选择预设或输入 5 段 Cron 表达式'}</p>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="space-y-1.5 text-[12px] font-medium">
              <span>一次性执行时间</span>
              <Input
                type="datetime-local"
                value={form.runAtLocal}
                disabled={Boolean(form.cron)}
                onChange={(event) => setForm({ ...form, runAtLocal: event.target.value, delayMinutes: '' })}
              />
            </label>
            <label className="space-y-1.5 text-[12px] font-medium">
              <span>延迟分钟数</span>
              <Input
                type="number"
                min={1}
                value={form.delayMinutes}
                disabled={Boolean(form.cron) || Boolean(form.runAtLocal)}
                onChange={(event) => setForm({ ...form, delayMinutes: event.target.value, runAtLocal: '' })}
                placeholder="例如 30"
              />
            </label>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="space-y-1.5 text-[12px] font-medium">
              <span>执行动作</span>
              <Select
                value={form.action}
                onChange={(event) => setForm({ ...form, action: event.target.value as FormState['action'] })}
              >
                <option value="message">直发消息</option>
                <option value="tool">调用工具</option>
                <option value="agent">AI 执行</option>
              </Select>
            </label>
            <label className="space-y-1.5 text-[12px] font-medium">
              <span>消息 / 任务提示</span>
              <Textarea rows={2} value={form.payload} onChange={(event) => setForm({ ...form, payload: event.target.value })} />
            </label>
          </div>
          {form.action === 'tool' && (
            <label className="space-y-1.5 text-[12px] font-medium">
              <span>工具参数（JSON 对象）</span>
              <Textarea
                rows={5}
                className={cn('font-mono text-[12px]')}
                value={form.toolArgsText}
                onChange={(event) => setForm({ ...form, toolArgsText: event.target.value })}
                placeholder={'{"input":"..."}'}
              />
            </label>
          )}
        </div>
      </Modal>

      <Modal
        open={Boolean(deleting)}
        onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title="删除定时任务？"
        description={deleting ? `「${deleting.name || deleting.id}」删除后不会再触发。` : undefined}
        size="sm"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setDeleting(null)}>取消</Button>
            <Button variant="destructive" size="sm" loading={Boolean(deleting && busyId === deleting.id)} onClick={() => void confirmDelete()}>
              删除
            </Button>
          </>
        }
      >
        <p className="text-[13px] text-zinc-600 dark:text-zinc-300">此操作不可撤销。</p>
      </Modal>
    </>
  );
}
