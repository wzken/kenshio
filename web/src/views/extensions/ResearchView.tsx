import * as React from 'react';
import { Download, FlaskConical, RefreshCw, Search, ServerCog, Trash2 } from 'lucide-react';
import { Badge, Button, EmptyState, Input, Select } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { errorCopy } from '../../lib/utils';
import { ExtError, ExtKpi, ExtLoading, ExtPageHeader, ExtSection, fmtTime } from './shared';
import { ResearchReports } from './ResearchReports';

interface ServiceRow {
  id: string;
  label: string;
  enabled: boolean;
  configured: boolean;
  status: string;
  statusText: string;
  statusMessage?: string;
  monthCalls: number;
  monthCost: number;
  cap: number;
  circuitOpen: boolean;
  lastError?: string;
}

interface CallItem {
  id?: string;
  ts: number;
  tool: string;
  service: string;
  ok: boolean;
  status: string;
  query?: string;
  ms?: number;
  cost?: number;
  results?: number;
  error?: string;
  firstResult?: { title?: string; url?: string } | null;
}

interface Overview {
  month?: {
    calls: number;
    successCalls: number;
    cost: number;
    limit: number;
    dailyCost: number;
    dailyLimit: number;
  };
  services?: ServiceRow[];
  lanes?: { general?: string[]; tech?: string[]; fetch?: string[] };
  recent?: CallItem[];
}

interface UsageResponse {
  days?: number;
  byService?: Array<{ id: string; label?: string; calls?: number; cost?: number; ok?: number }>;
  total?: { calls?: number; cost?: number };
}

interface CallsResponse {
  total?: number;
  items?: CallItem[];
}

interface TryHit {
  title?: string;
  url?: string;
  snippet?: string;
  content?: string;
}

interface TryResponse {
  ok?: boolean;
  error?: string;
  query?: string;
  lane?: string;
  via?: string;
  ms?: number;
  hits?: TryHit[];
}

const STATUS_VARIANT: Record<string, 'success' | 'warning' | 'destructive' | 'secondary'> = {
  ok: 'success',
  off: 'secondary',
  nokey: 'warning',
  circuit: 'warning',
  cap: 'warning',
  budget: 'destructive',
};

function money(value: number | undefined): string {
  return `$${Number(value ?? 0).toFixed(4)}`;
}

export function ResearchView({ pluginName }: { pluginName: string }) {
  const [overview, setOverview] = React.useState<Overview>({});
  const [usage, setUsage] = React.useState<UsageResponse>({});
  const [calls, setCalls] = React.useState<CallItem[]>([]);
  const [callsTotal, setCallsTotal] = React.useState(0);
  const [serviceFilter, setServiceFilter] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [count, setCount] = React.useState('5');
  const [lane, setLane] = React.useState('');
  const [tryResult, setTryResult] = React.useState<TryResponse | null>(null);

  const loadCalls = React.useCallback(async () => {
    const params = new URLSearchParams({ limit: '30', offset: '0' });
    if (serviceFilter) params.set('service', serviceFilter);
    const data = await extApi<CallsResponse>(pluginName, 'GET', `calls?${params.toString()}`);
    setCalls(Array.isArray(data.items) ? data.items : []);
    setCallsTotal(Number(data.total) || 0);
  }, [pluginName, serviceFilter]);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const [overviewData, usageData] = await Promise.all([
        extApi<Overview>(pluginName, 'GET', 'overview'),
        extApi<UsageResponse>(pluginName, 'GET', 'usage?days=30').catch(() => ({ days: 30, byService: [], total: {} })),
      ]);
      setOverview(overviewData);
      setUsage(usageData);
      await loadCalls();
      setError('');
    } catch (err) {
      setError(errorCopy('搜索服务数据加载失败', '请刷新后重试', err));
    } finally {
      setLoading(false);
    }
  }, [loadCalls, pluginName]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const runTry = async () => {
    if (!query.trim()) {
      setError('搜索关键词不能为空');
      return;
    }
    setBusy('try');
    try {
      const result = await extApi<TryResponse>(pluginName, 'POST', 'try', {
        query: query.trim(),
        count: Number(count) || 5,
        ...(lane ? { lane } : {}),
      });
      setTryResult(result);
      if (result.ok === false) setError(result.error || '搜索失败');
      else setError('');
      await loadCalls();
    } catch (err) {
      setError(errorCopy('搜索失败', '请检查搜索服务配置或稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const testService = async (service: ServiceRow) => {
    setBusy(`test-${service.id}`);
    try {
      const result = await extApi<{ ok?: boolean; ms?: number; results?: number; error?: string }>(
        pluginName,
        'POST',
        'test',
        { service: service.id },
      );
      if (result.ok === false) setError(`${service.label} 连通性测试失败：${result.error || '未知错误'}`);
      else setError('');
      await Promise.all([load(), loadCalls()]);
    } catch (err) {
      setError(errorCopy(`${service.label} 测试失败`, '请检查 Key 与网络', err));
    } finally {
      setBusy('');
    }
  };

  const resetCircuit = async (serviceId: string) => {
    setBusy(`reset-${serviceId}`);
    try {
      await extApi(pluginName, 'POST', 'circuit/reset', { service: serviceId });
      await load();
    } catch (err) {
      setError(errorCopy('熔断重置失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const clearCalls = async () => {
    setBusy('clear');
    try {
      await extApi(pluginName, 'POST', 'calls/clear', {});
      await Promise.all([load(), loadCalls()]);
    } catch (err) {
      setError(errorCopy('清空调用日志失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const exportCalls = async () => {
    setBusy('export');
    try {
      const result = await extApi<{ ok?: boolean; content?: string; total?: number }>(
        pluginName,
        'GET',
        'calls/export?limit=5000',
      );
      const blob = new Blob([result.content ?? ''], { type: 'application/x-ndjson;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `research-calls-${Date.now()}.jsonl`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(errorCopy('导出调用日志失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const services = overview.services ?? [];
  const successRate = overview.month?.calls
    ? ((overview.month.successCalls / overview.month.calls) * 100).toFixed(1)
    : '100.0';

  return (
    <>
      <ExtPageHeader
        icon={<FlaskConical className="size-4.5" />}
        title="搜索与研究"
        description="跨站比对资料、保存研究报告，查看搜索服务与用量。"
        actions={
          <>
            <Button variant="outline" size="sm" loading={loading} onClick={() => void load()}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
            <Button variant="outline" size="sm" loading={busy === 'export'} onClick={() => void exportCalls()}>
              <Download className="size-3.5" />
              导出日志
            </Button>
            <Button variant="ghost" size="sm" loading={busy === 'clear'} onClick={() => void clearCalls()}>
              <Trash2 className="size-3.5" />
              清空
            </Button>
          </>
        }
      />

      <ExtError message={error} onRetry={() => void load()} />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        <ExtKpi label="本月调用" value={overview.month?.calls ?? 0} detail={`成功 ${overview.month?.successCalls ?? 0} 次`} tone="info" />
        <ExtKpi label="成功率" value={`${successRate}%`} detail="本月全部搜索工具" tone="success" />
        <ExtKpi label="本月花费" value={money(overview.month?.cost)} detail={`上限 ${money(overview.month?.limit)}`} />
        <ExtKpi label="今日花费" value={money(overview.month?.dailyCost)} detail={`上限 ${money(overview.month?.dailyLimit)}`} tone="warning" />
      </div>

      <ResearchReports pluginName={pluginName} onFinish={load} />

      <ExtSection
        title="搜索服务"
        description="每项可单独测连通性；熔断中的服务可手动重置。"
        actions={<Badge variant="outline">{services.length} 个服务</Badge>}
      >
        {loading && services.length === 0 ? (
          <ExtLoading />
        ) : services.length === 0 ? (
          <EmptyState icon={<ServerCog className="size-4.5" />} title="没有配置搜索服务" description="请到插件配置中填写 API Key 与地址。" />
        ) : (
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
            {services.map((service) => (
              <article key={service.id} className="rounded-xl border border-black/[0.07] px-3.5 py-3 dark:border-white/[0.08]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">{service.label}</span>
                  <Badge variant={STATUS_VARIANT[service.status] ?? 'secondary'}>{service.statusText}</Badge>
                  {service.circuitOpen && <Badge variant="destructive">熔断</Badge>}
                </div>
                <div className="mt-1 text-[11.5px] text-zinc-500 dark:text-zinc-400">
                  本月 {service.monthCalls} 次 · {money(service.monthCost)}{service.cap > 0 ? ` / ${service.cap} 次上限` : ''}
                </div>
                {service.lastError && <p className="mt-1 line-clamp-2 text-[11.5px] text-red-600 dark:text-red-400">{service.lastError}</p>}
                <div className="mt-2 flex gap-1.5">
                  <Button variant="outline" size="xs" loading={busy === `test-${service.id}`} disabled={!service.enabled} onClick={() => void testService(service)}>
                    测试
                  </Button>
                  {service.circuitOpen && (
                    <Button variant="ghost" size="xs" loading={busy === `reset-${service.id}`} onClick={() => void resetCircuit(service.id)}>
                      重置熔断
                    </Button>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {(['general', 'tech', 'fetch'] as const).map((laneId) => (
            <div key={laneId} className="rounded-xl border border-dashed border-black/[0.08] px-3 py-2 dark:border-white/[0.1]">
              <div className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">{laneId}</div>
              <div className="mt-1 flex flex-wrap gap-1">
                {(overview.lanes?.[laneId] ?? []).map((item) => <Badge key={item} variant="secondary" size="xs">{item}</Badge>)}
                {!(overview.lanes?.[laneId] ?? []).length && <span className="text-[12px] text-zinc-400">未配置</span>}
              </div>
            </div>
          ))}
        </div>
      </ExtSection>

      <ExtSection title="实时搜索测试" description="直接走路由与预算门禁，结果同时写入调用日志。">
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-[240px] flex-1 space-y-1 text-[12px] font-medium">
            <span>关键词</span>
            <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Kenshio 最新版本" />
          </label>
          <label className="w-28 space-y-1 text-[12px] font-medium">
            <span>数量</span>
            <Input type="number" min={1} max={20} value={count} onChange={(event) => setCount(event.target.value)} />
          </label>
          <label className="w-32 space-y-1 text-[12px] font-medium">
            <span>通道</span>
            <Select value={lane} onChange={(event) => setLane(event.target.value)} selectSize="sm">
              <option value="">自动</option>
              <option value="general">general</option>
              <option value="tech">tech</option>
            </Select>
          </label>
          <Button variant="brand" size="sm" loading={busy === 'try'} onClick={() => void runTry()}>
            <Search className="size-3.5" />
            搜索
          </Button>
        </div>
        {tryResult && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-zinc-500 dark:text-zinc-400">
              <Badge variant={tryResult.ok === false ? 'destructive' : 'success'}>{tryResult.ok === false ? '失败' : '成功'}</Badge>
              {tryResult.via && <span>via {tryResult.via}</span>}
              {tryResult.lane && <span>lane {tryResult.lane}</span>}
              {typeof tryResult.ms === 'number' && <span>{tryResult.ms}ms</span>}
            </div>
            {tryResult.ok === false && <p className="text-[13px] text-red-600 dark:text-red-400">{tryResult.error}</p>}
            {(tryResult.hits ?? []).map((hit, index) => (
              <article key={`${hit.url ?? index}`} className="rounded-xl border border-black/[0.06] px-3.5 py-2.5 dark:border-white/[0.07]">
                <a className="text-[13px] font-medium text-teal-700 hover:underline dark:text-teal-300" href={hit.url} target="_blank" rel="noreferrer">
                  {hit.title || hit.url || `结果 ${index + 1}`}
                </a>
                <p className="mt-1 text-[12.5px] leading-relaxed text-zinc-600 dark:text-zinc-300">{hit.snippet || hit.content || ''}</p>
              </article>
            ))}
          </div>
        )}
      </ExtSection>

      <ExtSection
        title="调用日志"
        description={`近 30 天按服务汇总：${(usage.byService ?? []).map((row) => `${row.label ?? row.id} ${row.calls ?? 0}`).join(' · ') || '暂无数据'}`}
        actions={
          <>
            <Select value={serviceFilter} onChange={(event) => setServiceFilter(event.target.value)} selectSize="sm" wrapperClassName="w-36">
              <option value="">全部服务</option>
              {services.map((service) => <option key={service.id} value={service.id}>{service.label}</option>)}
            </Select>
            <Badge variant="outline">{callsTotal} 条</Badge>
          </>
        }
      >
        {calls.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-zinc-500 dark:text-zinc-400">暂无调用记录。</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-[12px]">
              <thead className="text-[12px] text-zinc-500 dark:text-zinc-400">
                <tr>
                  <th className="py-1.5 pr-3 font-medium">时间</th>
                  <th className="py-1.5 pr-3 font-medium">工具 / 服务</th>
                  <th className="py-1.5 pr-3 font-medium">查询</th>
                  <th className="py-1.5 pr-3 font-medium">耗时</th>
                  <th className="py-1.5 pr-3 font-medium">结果</th>
                  <th className="py-1.5 font-medium">状态</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-black/[0.06] dark:divide-white/[0.07]">
                {calls.map((call, index) => (
                  <tr key={`${call.id ?? call.ts}-${index}`}>
                    <td className="py-1.5 pr-3 text-zinc-500">{fmtTime(call.ts)}</td>
                    <td className="py-1.5 pr-3 font-mono">{call.tool} / {call.service}</td>
                    <td className="max-w-[280px] truncate py-1.5 pr-3" title={call.query}>{call.query || '—'}</td>
                    <td className="py-1.5 pr-3 tabular-nums">{call.ms ?? 0}ms</td>
                    <td className="py-1.5 pr-3 tabular-nums">{call.results ?? 0}</td>
                    <td className="py-1.5">
                      <Badge variant={call.ok ? 'success' : 'destructive'} size="xs">{call.ok ? '成功' : (call.error || '失败')}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ExtSection>
    </>
  );
}
