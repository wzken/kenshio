import * as React from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clock3,
  Database,
  Gauge,
  RefreshCw,
  Search,
  Timer,
  Zap,
} from 'lucide-react';
import { api, cn, errorCopy } from '../lib/utils';

interface UsageAgg {
  modelUid?: string;
  sessionId?: string;
  calls: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  cacheHitRate?: number;
  avgLatencyMs?: number;
}

interface HourPoint {
  hour: number;
  calls: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  degraded: number;
}

interface Summary {
  range: string;
  enableTrace: boolean;
  totalCalls: number;
  totalRequests: number;
  interceptedRequests: number;
  zeroTokenRate: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  avgLatencyMs: number;
  degradedRate: number;
  degradedRequests: number;
  hourly: HourPoint[];
  byModel: UsageAgg[];
  bySession: UsageAgg[];
}

interface TraceStage {
  name: string;
  ms: number;
  note?: string;
  at?: number;
}

interface TraceRow {
  id: string;
  sessionId: string;
  createdAt?: number;
  route?: string;
  usage?: { modelUid?: string; promptTokens?: number; cachedTokens?: number; completionTokens?: number; totalMs?: number };
  stages: TraceStage[];
  mountedTools?: string[];
  contextSlots?: Record<string, string>;
  outcome?: string;
}

function pct(value: number | undefined): string {
  return `${((value ?? 0) * 100).toFixed(1)}%`;
}

function compact(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

function timeLabel(hour: number): string {
  const date = new Date(hour);
  return `${String(date.getHours()).padStart(2, '0')}:00`;
}

const EMPTY_SUMMARY: Summary = {
  range: '24h', enableTrace: false, totalCalls: 0, totalRequests: 0, interceptedRequests: 0,
  zeroTokenRate: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, totalTokens: 0,
  cacheHitRate: 0, avgLatencyMs: 0, degradedRate: 0, degradedRequests: 0, hourly: [],
  byModel: [], bySession: [],
};

export interface ObservabilityViewProps {
  subTab: string;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}

export function ObservabilityView({ subTab, showToast }: ObservabilityViewProps) {
  const [range, setRange] = React.useState<'1h' | '24h' | '7d'>('24h');
  const [summary, setSummary] = React.useState<Summary>(EMPTY_SUMMARY);
  const [loading, setLoading] = React.useState(true);
  const [traces, setTraces] = React.useState<TraceRow[]>([]);
  const [traceLoading, setTraceLoading] = React.useState(false);
  const [traceQuery, setTraceQuery] = React.useState('');
  const [expanded, setExpanded] = React.useState<string | null>(null);
  const [toggleBusy, setToggleBusy] = React.useState(false);
  const traceFocusRef = React.useRef<HTMLDivElement | null>(null);

  const loadSummary = React.useCallback(async () => {
    setLoading(true);
    try {
      const data = await api<Summary>('GET', `/api/ext/ext-observability/summary?range=${range}`);
      setSummary({ ...EMPTY_SUMMARY, ...data });
    } catch (err) {
      showToast(errorCopy('读取统计摘要失败', '请刷新页面后重试', err), 'error');
    } finally {
      setLoading(false);
    }
  }, [range, showToast]);

  const loadTraces = React.useCallback(async () => {
    setTraceLoading(true);
    try {
      const params = new URLSearchParams({ limit: '50' });
      if (traceQuery.trim()) params.set('q', traceQuery.trim());
      const data = await api<{ traces?: TraceRow[] }>('GET', `/api/ext/ext-observability/traces?${params.toString()}`);
      setTraces(Array.isArray(data.traces) ? data.traces : []);
    } catch (err) {
      showToast(errorCopy('读取链路失败', '请刷新页面后重试', err), 'error');
    } finally {
      setTraceLoading(false);
    }
  }, [traceQuery, showToast]);

  React.useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  React.useEffect(() => {
    void loadTraces();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  React.useEffect(() => {
    if (subTab === 'trace') traceFocusRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [subTab]);

  const toggleTrace = async () => {
    setToggleBusy(true);
    try {
      await api('POST', '/api/ext/ext-observability/trace-toggle', { enabled: !summary.enableTrace });
      await loadSummary();
      showToast(summary.enableTrace ? '已关闭链路采样' : '已开启链路采样', 'success');
    } catch (err) {
      showToast(errorCopy('切换链路采样失败', '请刷新页面后重试', err), 'error');
    } finally {
      setToggleBusy(false);
    }
  };

  const maxHourly = Math.max(1, ...summary.hourly.map((point) => point.calls + point.degraded));
  const cards = [
    { icon: Zap, label: '总用量', value: compact(summary.totalTokens), hint: `输入 ${compact(summary.promptTokens)} · 缓存 ${compact(summary.cachedTokens)} · 输出 ${compact(summary.completionTokens)}`, tone: 'sky' },
    { icon: Database, label: '缓存命中率', value: pct(summary.cacheHitRate), hint: `命中 ${compact(summary.cachedTokens)}`, tone: 'emerald' },
    { icon: Gauge, label: '零模型拦截率', value: pct(summary.zeroTokenRate), hint: `${summary.interceptedRequests}/${summary.totalRequests} 请求`, tone: 'violet' },
    { icon: Timer, label: '平均延迟', value: `${summary.avgLatencyMs}ms`, hint: `${summary.totalCalls} 次模型调用`, tone: 'amber' },
  ] as const;


  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-[19px] font-semibold tracking-[-0.02em] text-zinc-950 dark:text-zinc-50">
            数据与日志
          </h1>
          <p className="mt-1 text-[13px] text-zinc-500 dark:text-zinc-400">
            模型用量、缓存命中与链路耗时
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 text-[12.5px]">
            {(['1h', '24h', '7d'] as const).map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => setRange(item)}
                className={cn(
                  'cursor-pointer px-1.5 py-1 transition-colors',
                  range === item
                    ? 'font-medium text-zinc-950 underline decoration-[#0f766e] decoration-2 underline-offset-4 dark:text-zinc-50 dark:decoration-[#38b2ac]'
                    : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100',
                )}
              >
                {item}
              </button>
            ))}
          </div>
          <button type="button" onClick={() => void loadSummary()} className="rounded-xl border border-zinc-200 p-2 text-zinc-500 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900" title="刷新统计">
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          </button>
          <button type="button" disabled={toggleBusy} onClick={() => void toggleTrace()} className={cn('rounded-xl border px-3 py-1.5 text-[12px] font-medium transition-colors disabled:opacity-50', summary.enableTrace ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300' : 'border-zinc-200 text-zinc-600 dark:border-zinc-800 dark:text-zinc-300')}>
            {summary.enableTrace ? '链路采样已开启' : '开启链路采样'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 border-y border-black/[0.08] sm:grid-cols-2 sm:divide-x sm:divide-black/[0.08] xl:grid-cols-4 dark:border-white/[0.08] dark:sm:divide-white/[0.08]">
        {cards.map((card) => (
          <div key={card.label} className="flex flex-col gap-1 border-b border-black/[0.08] py-3.5 last:border-b-0 dark:border-white/[0.08] sm:border-b-0 sm:px-5 sm:first:pl-0 sm:last:pr-0">
            <span className="text-[12px] text-zinc-500 dark:text-zinc-400">{card.label}</span>
            <span className="font-mono text-[20px] font-semibold leading-none tracking-tight text-zinc-950 dark:text-zinc-50">
              {card.value}
            </span>
            <span className="text-[12px] text-zinc-400">{card.hint}</span>
          </div>
        ))}
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)] xl:divide-x xl:divide-black/[0.07] xl:gap-0 dark:xl:divide-white/[0.07]">
        <section className="border-t border-black/[0.07] pt-4 dark:border-white/[0.07] xl:pr-6">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900 dark:text-zinc-100"><Clock3 className="size-3.5 text-zinc-400" />调用趋势</h2>
            <span className="text-[12px] text-zinc-400">失败/降级 {summary.degradedRequests} · {pct(summary.degradedRate)}</span>
          </div>
          {summary.hourly.length === 0 ? (
            <div className="flex h-32 items-center justify-center text-[12.5px] text-zinc-400">
              还没有调用数据，聊一轮后这里会出现趋势
            </div>
          ) : (
            <div className="flex h-44 items-end gap-1">
              {summary.hourly.map((point) => (
                <div key={point.hour} className="group flex min-w-0 flex-1 flex-col items-center justify-end gap-1" title={`${timeLabel(point.hour)} · ${point.calls} 次调用 / ${point.degraded} 降级`}>
                  <div className="flex w-full flex-col justify-end overflow-hidden rounded-t-sm" style={{ height: `${Math.max(3, ((point.calls + point.degraded) / maxHourly) * 100)}%` }}>
                    {point.degraded > 0 && <div className="w-full bg-amber-400/80" style={{ height: `${(point.degraded / Math.max(1, point.calls + point.degraded)) * 100}%` }} />}
                    <div className="w-full flex-1 bg-teal-600/80 transition-colors group-hover:bg-teal-500 dark:bg-teal-400/80" />
                  </div>
                  <span className="text-[12px] text-zinc-400">{timeLabel(point.hour).slice(0, 2)}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="border-t border-black/[0.07] pt-4 dark:border-white/[0.07] xl:border-t-0 xl:px-6 xl:pt-0">
          <h2 className="mb-3 text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">按模型</h2>
          {summary.byModel.length === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-zinc-400">还没有模型调用</div>
          ) : (
            <div className="space-y-2">
              {summary.byModel.slice(0, 6).map((row) => (
                <div key={row.modelUid ?? 'unknown'} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-[12px]">
                    <span className="min-w-0 truncate font-mono text-zinc-700 dark:text-zinc-300">{row.modelUid ?? '未记录'}</span>
                    <span className="shrink-0 tabular-nums text-zinc-400">{compact(row.totalTokens)} tok · {row.calls} 次</span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                    <div className="h-full rounded-full bg-teal-600/80 dark:bg-teal-400/80" style={{ width: `${Math.max(4, (row.totalTokens / Math.max(1, summary.totalTokens)) * 100)}%` }} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="border-t border-black/[0.07] pt-4 dark:border-white/[0.07] xl:border-t-0 xl:pl-6 xl:pt-0">
          <h2 className="mb-3 text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">按会话用量</h2>
          {summary.bySession.length === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-zinc-400">还没有会话用量记录</div>
          ) : (
            <div className="space-y-2">
              {summary.bySession.slice(0, 6).map((row) => (
                <div key={row.sessionId ?? 'unknown'} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-[12px]">
                    <span className="min-w-0 truncate font-mono text-zinc-700 dark:text-zinc-300" title={row.sessionId ?? ''}>{row.sessionId ?? '未归属会话'}</span>
                    <span className="shrink-0 tabular-nums text-zinc-400">{compact(row.totalTokens)} tok · {row.calls} 次</span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                    <div className="h-full rounded-full bg-teal-600/65 dark:bg-teal-400/65" style={{ width: `${Math.max(4, (row.totalTokens / Math.max(1, summary.totalTokens)) * 100)}%` }} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <section ref={traceFocusRef} className="border-t border-black/[0.07] pt-4 dark:border-white/[0.07]">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">链路明细</h2>
          <div className="flex items-center gap-1.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3 -translate-y-1/2 text-zinc-400" />
              <input
                value={traceQuery}
                onChange={(event) => setTraceQuery(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') void loadTraces(); }}
                placeholder="搜索会话 / 模型 / 阶段"
                className="w-56 rounded-lg border border-zinc-200 bg-white py-1.5 pl-7 pr-2 text-[12px] outline-none focus:border-sky-400 dark:border-zinc-800 dark:bg-zinc-900"
              />
            </div>
            <button type="button" onClick={() => void loadTraces()} className="rounded-lg border border-zinc-200 p-1.5 text-zinc-500 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900" title="刷新链路">
              <RefreshCw className={cn('size-3.5', traceLoading && 'animate-spin')} />
            </button>
          </div>
        </div>
        {traces.length === 0 ? (
          <p className="py-4 text-[12.5px] text-zinc-400">
            {summary.enableTrace ? '还没有链路样本，发起一次对话后即可看到阶段耗时' : '链路采样未开启，点右上角「开启链路采样」后产生新样本'}
          </p>
        ) : (
          <div className="space-y-2">
            {traces.map((trace) => {
              const open = expanded === trace.id;
              const totalMs = trace.usage?.totalMs ?? trace.stages.reduce((sum, stage) => sum + (stage.ms || 0), 0);
              return (
                <div key={trace.id} className="overflow-hidden rounded-xl border border-zinc-200/80 dark:border-zinc-800/80">
                  <button type="button" onClick={() => setExpanded(open ? null : trace.id)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] hover:bg-zinc-50 dark:hover:bg-zinc-900/60">
                    {open ? <ChevronDown className="size-3.5 text-zinc-400" /> : <ChevronRight className="size-3.5 text-zinc-400" />}
                    <span className="min-w-0 flex-1 truncate font-mono text-zinc-700 dark:text-zinc-300">{trace.sessionId || trace.id}</span>
                    <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[12px] text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">{trace.route ?? 'chat'}</span>
                    <span className="shrink-0 text-zinc-400">{totalMs}ms</span>
                    <span className="shrink-0 text-zinc-400">{compact((trace.usage?.promptTokens ?? 0) + (trace.usage?.completionTokens ?? 0))} tok</span>
                  </button>
                  {open && (
                    <div className="grid gap-3 border-t border-zinc-100 bg-zinc-50/50 px-3 py-3 text-[12px] dark:border-zinc-800 dark:bg-zinc-950/40 md:grid-cols-[1.2fr_1fr]">
                      <div className="space-y-1.5">
                        <div className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">阶段时间线</div>
                        {trace.stages.map((stage, index) => (
                          <div key={`${stage.name}-${index}`} className="flex items-center gap-2">
                            <span className="w-28 shrink-0 truncate font-mono text-zinc-600 dark:text-zinc-300">{stage.name}</span>
                            <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-zinc-200/70 dark:bg-zinc-800">
                              <div className="h-full rounded-full bg-teal-600/75 dark:bg-teal-400/75" style={{ width: `${Math.max(2, (stage.ms / Math.max(1, totalMs)) * 100)}%` }} />
                            </div>
                            <span className="w-12 shrink-0 text-right text-zinc-400">{stage.ms}ms</span>
                          </div>
                        ))}
                      </div>
                      <div className="space-y-1 text-[12px] text-zinc-500 dark:text-zinc-400">
                        <div>模型：<span className="font-mono">{trace.usage?.modelUid ?? '—'}</span></div>
                        <div>缓存：{compact(trace.usage?.cachedTokens ?? 0)} / 输入 {compact(trace.usage?.promptTokens ?? 0)}</div>
                        <div>工具：{(trace.mountedTools ?? []).join('、') || '—'}</div>
                        {trace.contextSlots && Object.keys(trace.contextSlots).length > 0 && (
                          <div className="max-h-28 space-y-0.5 overflow-y-auto rounded-lg bg-white/70 p-2 dark:bg-zinc-900/60">
                            {Object.entries(trace.contextSlots).map(([slot, value]) => (
                              <div key={slot}><span className="font-mono text-zinc-400">{slot}:</span> {String(value).slice(0, 160)}</div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
