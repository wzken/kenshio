import * as React from 'react';
import { Clock3, Pencil, Play, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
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

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

function toLocalDateTimeInput(ts: number): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function describeCron(expression?: string): string {
  const raw = String(expression ?? '').trim();
  if (!raw) return '';
  const parts = raw.split(/\s+/);
  if (parts.length !== 5) return raw;
  const [min, hour, dom, mon, dow] = parts;
  if (min?.startsWith('*/') && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `每 ${min.slice(2)} 分钟`;
  }
  if (min === '0' && hour?.startsWith('*/') && dom === '*' && mon === '*' && dow === '*') {
    return `每 ${hour.slice(2)} 小时`;
  }
  if (min === '0' && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return '每小时整点';
  }
  if (/^\d+$/.test(min ?? '') && /^\d+$/.test(hour ?? '') && mon === '*') {
    const time = `${hour!.padStart(2, '0')}:${min!.padStart(2, '0')}`;
    if (dom === '*' && dow === '*') return `每天 ${time}`;
    if (dom === '*' && dow === '1-5') return `工作日 ${time}`;
    if (dom === '*' && /^[0-7]$/.test(dow ?? '')) {
      const idx = Number(dow) % 7;
      return `每${WEEKDAY_LABELS[idx]} ${time}`;
    }
    if (/^\d+$/.test(dom ?? '') && dow === '*') return `每月 ${dom} 日 ${time}`;
  }
  return raw;
}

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
  const [builderMode, setBuilderMode] = React.useState<'custom' | 'interval' | 'daily' | 'weekly' | 'monthly'>('custom');
  const [builderEvery, setBuilderEvery] = React.useState('30');
  const [builderTime, setBuilderTime] = React.useState('09:00');
  const [builderWeekday, setBuilderWeekday] = React.useState('1');
  const [builderMonthday, setBuilderMonthday] = React.useState('1');
  const [cronHint, setCronHint] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [deleting, setDeleting] = React.useState<CronJob | null>(null);
  const [jobQuery, setJobQuery] = React.useState('');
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

  const visibleJobs = React.useMemo(() => {
    const keyword = jobQuery.trim().toLowerCase();
    return [...jobs]
      .filter((job) => {
        if (!keyword) return true;
        return `${job.name} ${job.id} ${job.payload ?? ''} ${job.target?.sessionId ?? ''} ${job.cron ?? ''}`
          .toLowerCase()
          .includes(keyword);
      })
      .sort((a, b) => {
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
        return (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER);
      });
  }, [jobQuery, jobs]);

  const applyBuilder = (
    mode: 'interval' | 'daily' | 'weekly' | 'monthly',
    every = builderEvery,
    time = builderTime,
    weekday = builderWeekday,
    monthday = builderMonthday,
  ) => {
    const [hhRaw, mmRaw] = time.split(':');
    const hh = Math.min(23, Math.max(0, Number(hhRaw) || 0));
    const mm = Math.min(59, Math.max(0, Number(mmRaw) || 0));
    let nextCron = '';
    if (mode === 'interval') {
      const mins = Math.min(59, Math.max(1, Number(every) || 30));
      nextCron = `*/${mins} * * * *`;
    } else if (mode === 'daily') {
      nextCron = `${mm} ${hh} * * *`;
    } else if (mode === 'weekly') {
      const wd = Math.min(6, Math.max(0, Number(weekday) || 1));
      nextCron = `${mm} ${hh} * * ${wd}`;
    } else {
      const md = Math.min(31, Math.max(1, Number(monthday) || 1));
      nextCron = `${mm} ${hh} ${md} * *`;
    }
    setBuilderMode(mode);
    setForm((prev) => ({ ...prev, cron: nextCron, runAtLocal: '', delayMinutes: '' }));
  };

  const openCreate = () => {
    setForm(EMPTY_FORM);
    setBuilderMode('custom');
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
      runAtLocal: job.runAt ? toLocalDateTimeInput(job.runAt) : '',
      delayMinutes: '',
      action: job.action === 'tool' || job.action === 'agent' ? job.action : 'message',
      payload: job.payload ?? '',
      toolArgsText: job.toolArgs ? JSON.stringify(job.toolArgs, null, 2) : '',
    });
    setBuilderMode('custom');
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
          <div className="space-y-3">
            <div className="relative max-w-xs">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
              <Input
                inputSize="sm"
                value={jobQuery}
                onChange={(event) => setJobQuery(event.target.value)}
                placeholder="搜索任务名、内容或会话…"
                aria-label="搜索定时任务"
                className="pl-8"
              />
            </div>
            {visibleJobs.length === 0 ? (
              <p className="py-6 text-center text-[13px] text-zinc-500 dark:text-zinc-400">没有匹配的定时任务。</p>
            ) : (
              <div className="divide-y divide-black/[0.06] dark:divide-white/[0.07]">
                {visibleJobs.map((job) => (
                  <article
                    key={job.id}
                    className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">{job.name || job.id}</span>
                        <Badge variant={job.enabled ? 'success' : 'outline'} size="xs">{job.enabled ? '已启用' : '已停用'}</Badge>
                        <span className="text-[12px] text-zinc-500 dark:text-zinc-400">{ACTION_LABEL[job.action ?? 'message'] ?? job.action}</span>
                        {job.cron && <span className="text-[12px] font-medium text-teal-700 dark:text-teal-400">{describeCron(job.cron)}</span>}
                      </div>
                      {job.payload && (
                        <p className="line-clamp-1 text-[12px] text-zinc-600 dark:text-zinc-300">{job.payload}</p>
                      )}
                      <div className="font-mono text-[12px] text-zinc-500 dark:text-zinc-400">
                        {job.cron || (job.runAt ? fmtTime(job.runAt) : '一次性')} · {job.target?.platform ?? '-'}:{job.target?.sessionId ?? '-'} · 下次 {job.nextRunAt ? fmtTime(job.nextRunAt) : '—'}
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
          </div>
        )}
      </ExtSection>

      <ExtSection
        title="最近运行日志"
        description="近 100 条执行记录；筛选后最多展示 100 条。"
        actions={
          <div className="grid w-full grid-cols-2 gap-1.5 sm:flex sm:w-auto sm:flex-wrap sm:items-center">
            <Select value={logJobFilter} onChange={(event) => setLogJobFilter(event.target.value)} selectSize="sm" wrapperClassName="w-full sm:w-40">
              <option value="">全部任务</option>
              {jobs.map((job) => <option key={job.id} value={job.id}>{job.name || job.id}</option>)}
            </Select>
            <Select value={logStatusFilter} onChange={(event) => setLogStatusFilter(event.target.value)} selectSize="sm" wrapperClassName="w-full sm:w-32">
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
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {([
                ['interval', '每隔 N 分钟'],
                ['daily', '每天'],
                ['weekly', '每周'],
                ['monthly', '每月'],
                ['custom', '自定义 Cron'],
              ] as const).map(([mode, label]) => (
                <Button
                  key={mode}
                  variant={builderMode === mode ? 'default' : 'outline'}
                  size="xs"
                  onClick={() => {
                    if (mode === 'custom') setBuilderMode('custom');
                    else applyBuilder(mode);
                  }}
                >
                  {label}
                </Button>
              ))}
            </div>
            {builderMode === 'interval' && (
              <div className="flex items-center gap-2 text-[12px]">
                <span className="text-zinc-500">每隔</span>
                <Input
                  type="number"
                  inputSize="sm"
                  min={1}
                  max={59}
                  value={builderEvery}
                  onChange={(event) => {
                    setBuilderEvery(event.target.value);
                    applyBuilder('interval', event.target.value);
                  }}
                  className="w-24 font-mono"
                />
                <span className="text-zinc-500">分钟执行一次</span>
              </div>
            )}
            {(builderMode === 'daily' || builderMode === 'weekly' || builderMode === 'monthly') && (
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                {builderMode === 'weekly' && (
                  <Select
                    value={builderWeekday}
                    selectSize="sm"
                    wrapperClassName="w-28"
                    onChange={(event) => {
                      setBuilderWeekday(event.target.value);
                      applyBuilder('weekly', builderEvery, builderTime, event.target.value);
                    }}
                  >
                    {WEEKDAY_LABELS.map((label, idx) => (
                      <option key={label} value={String(idx)}>每{label}</option>
                    ))}
                  </Select>
                )}
                {builderMode === 'monthly' && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-zinc-500">每月</span>
                    <Input
                      type="number"
                      inputSize="sm"
                      min={1}
                      max={31}
                      value={builderMonthday}
                      onChange={(event) => {
                        setBuilderMonthday(event.target.value);
                        applyBuilder('monthly', builderEvery, builderTime, builderWeekday, event.target.value);
                      }}
                      className="w-20 font-mono"
                    />
                    <span className="text-zinc-500">日</span>
                  </div>
                )}
                <Input
                  type="time"
                  inputSize="sm"
                  value={builderTime}
                  onChange={(event) => {
                    setBuilderTime(event.target.value);
                    applyBuilder(builderMode, builderEvery, event.target.value);
                  }}
                  className="w-32 font-mono"
                />
              </div>
            )}
            {builderMode === 'custom' && (
              <div className="flex flex-wrap items-center gap-1.5">
                {PRESETS.map((preset) => (
                  <Button
                    key={preset.cron}
                    variant="ghost"
                    size="xs"
                    onClick={() => setForm({ ...form, cron: preset.cron, runAtLocal: '', delayMinutes: '' })}
                  >
                    {preset.label}
                  </Button>
                ))}
              </div>
            )}
            <Input
              className="font-mono"
              value={form.cron}
              onChange={(event) => {
                setBuilderMode('custom');
                setForm({ ...form, cron: event.target.value, runAtLocal: '', delayMinutes: '' });
              }}
              placeholder="0 8 * * *"
            />
            <p className="text-[12px] text-zinc-500 dark:text-zinc-400">{cronHint || '选择上方周期或输入 5 段 Cron 表达式'}</p>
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
