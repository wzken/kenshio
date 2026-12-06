import * as React from 'react';
import {
  ChevronDown,
  Clock3,
  Database,
  Gauge,
  RefreshCw,
  Timer,
  Zap,
} from 'lucide-react';
import { Button } from '../components/ui/coss';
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
  range: '24h', totalCalls: 0, totalRequests: 0, interceptedRequests: 0,
  zeroTokenRate: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, totalTokens: 0,
  cacheHitRate: 0, avgLatencyMs: 0, degradedRate: 0, degradedRequests: 0, hourly: [],
  byModel: [], bySession: [],
};

const cardClass = 'min-w-0 rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-4 shadow-[var(--coss-shadow-xs)] sm:p-5';
const SUMMARY_RANGES = ['1h', '24h', '7d'] as const;

export function ObservabilityView() {
  const [range, setRange] = React.useState<(typeof SUMMARY_RANGES)[number]>('24h');
  const [summary, setSummary] = React.useState<Summary>(EMPTY_SUMMARY);
  const [summaryError, setSummaryError] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [summaryRefresh, setSummaryRefresh] = React.useState(0);
  const [showAllModels, setShowAllModels] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    setLoading(true);
    setSummaryError('');
    void api<Summary>('GET', `/api/ext/ext-observability/summary?range=${range}`)
      .then((data) => {
        if (active) setSummary(data);
      })
      .catch((err: unknown) => {
        if (active) setSummaryError(errorCopy('读取统计摘要失败', '请刷新统计后重试', err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [range, summaryRefresh]);

  const maxHourly = Math.max(1, ...summary.hourly.map((point) => Math.max(point.calls, point.degraded)));
  const visibleModels = showAllModels ? summary.byModel : summary.byModel.slice(0, 6);
  const awaitingSummary = loading || summary.range !== range;
  const cards = [
    { icon: Zap, label: '总用量', value: compact(summary.totalTokens), hint: `输入 ${compact(summary.promptTokens)} · 输出 ${compact(summary.completionTokens)}` },
    { icon: Database, label: '缓存命中率', value: pct(summary.cacheHitRate), hint: `命中 ${compact(summary.cachedTokens)}` },
    { icon: Gauge, label: '无需模型的请求', value: pct(summary.zeroTokenRate), hint: `${summary.interceptedRequests}/${summary.totalRequests} 请求` },
    { icon: Timer, label: '平均延迟', value: `${summary.avgLatencyMs}ms`, hint: `${summary.totalCalls} 次模型调用` },
  ] as const;


  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--coss-text)]">
            统计与缓存
          </h1>
          <p className="mt-1 text-[13px] text-[var(--coss-muted)]">
            模型用量、缓存命中与调用趋势
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-0.5 rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] p-1 text-[13px]">
            {SUMMARY_RANGES.map((item) => (
              <button
                key={item}
                type="button"
                aria-pressed={range === item}
                onClick={() => setRange(item)}
                className={cn(
                  'min-h-8 min-w-10 cursor-pointer rounded-lg px-2.5 transition-colors focus-visible:outline-2 focus-visible:outline-[var(--coss-ring)]',
                  range === item
                    ? 'bg-[var(--coss-surface)] font-semibold text-[var(--coss-brand-fg)] shadow-[var(--coss-shadow-xs)]'
                    : 'text-[var(--coss-muted)] hover:text-[var(--coss-text)]',
                )}
              >
                {item}
              </button>
            ))}
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => setSummaryRefresh((current) => current + 1)} aria-label="刷新统计" title="刷新统计">
            <RefreshCw className={cn('size-3.5', loading && 'motion-safe:animate-spin')} />
            刷新
          </Button>
        </div>
      </div>

      {summaryError && <p role="alert" className="py-4 text-[13px] text-red-700 dark:text-red-300">{summaryError}</p>}
      {!summaryError && awaitingSummary && (
        <p role="status" className="py-4 text-[13px] text-[var(--coss-muted)]">正在读取用量统计…</p>
      )}
      <div className={cn('space-y-5', (summaryError || awaitingSummary) && 'hidden')}>
        <div className="grid grid-cols-2 gap-3.5 xl:grid-cols-4">
          {cards.map((card) => (
            <div key={card.label} className="kenshio-bento-card flex min-w-0 flex-col justify-between gap-2 rounded-[14px] p-4">
              <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--coss-muted)]"><card.icon className="size-3.5 shrink-0 text-[var(--coss-brand-fg)]" aria-hidden="true" />{card.label}</div>
              <span className="block font-mono text-[24px] font-semibold leading-none tracking-tight tabular-nums text-[var(--coss-text)]">
                {card.value}
              </span>
              <span className="truncate text-[12px] text-[var(--coss-muted)]">{card.hint}</span>
            </div>
          ))}
        </div>

        <section className={cardClass}>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[14px] font-semibold text-[var(--coss-text)]">按模型统计 Token</h2>
            {summary.byModel.length > 0 && <span className="text-xs text-[var(--coss-muted)]">{summary.byModel.length} 个模型</span>}
          </div>
          {summary.byModel.length === 0 ? (
            <div className="py-6 text-center text-[13px] text-[var(--coss-muted)]">还没有模型调用</div>
          ) : (
            <div className="divide-y divide-[var(--coss-border)]">
              {visibleModels.map((row) => {
                const tokenShare = Math.max(0, Math.min(100, (row.totalTokens / Math.max(1, summary.totalTokens)) * 100));
                return (
                  <div key={row.modelUid ?? 'unknown'} className="space-y-1.5 py-3 first:pt-0" title={row.modelUid ?? '未记录'}>
                    <div className="flex items-center justify-between gap-2 text-[13px]">
                      <span className="min-w-0 truncate font-mono text-[var(--coss-text)]">{row.modelUid ?? '未记录'}</span>
                      <span className="flex shrink-0 items-baseline gap-2 tabular-nums"><strong className="text-[var(--coss-text)]" title={row.totalTokens.toLocaleString('zh-CN')}>{compact(row.totalTokens)}</strong><span className="text-xs text-[var(--coss-muted)]">{row.calls} 次</span></span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs text-[var(--coss-muted)]">
                      <span>输入 {compact(row.promptTokens)}（含缓存命中 {compact(row.cachedTokens)}） · 输出 {compact(row.completionTokens)}</span>
                    </div>
                    <div
                      className="h-1.5 overflow-hidden rounded-full bg-[var(--coss-surface-subtle)]"
                      role="img"
                      aria-label={`${row.modelUid ?? '未记录'}占总用量的 ${tokenShare.toFixed(1)}%`}
                    >
                      <div className="h-full rounded-full bg-[var(--coss-brand)]" style={{ width: `${tokenShare}%` }} />
                    </div>
                  </div>
                );
              })}
              {summary.byModel.length > 6 && (
                <button
                  type="button"
                  onClick={() => setShowAllModels((current) => !current)}
                  className="flex min-h-10 w-full cursor-pointer items-center justify-center gap-1 text-[13px] text-[var(--coss-brand-fg)] hover:bg-[var(--coss-brand-soft)] focus-visible:outline-2 focus-visible:outline-[var(--coss-ring)]"
                  aria-expanded={showAllModels}
                >
                  {showAllModels ? <ChevronDown className="size-3.5 rotate-180" /> : <ChevronDown className="size-3.5" />}
                  {showAllModels ? '收起模型' : `查看全部（另有 ${summary.byModel.length - visibleModels.length} 个）`}
                </button>
              )}
            </div>
          )}
        </section>

        <div className="grid items-stretch gap-4 xl:grid-cols-[minmax(0,1.75fr)_minmax(0,1fr)]">
          <section className={cn(cardClass, 'flex flex-col')}>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 className="flex items-center gap-1.5 text-[14px] font-semibold text-[var(--coss-text)]"><Clock3 className="size-3.5 text-[var(--coss-brand-fg)]" />近 24 小时调用趋势</h2>
              <span className="text-xs text-[var(--coss-muted)]">所选时段失败/降级 {summary.degradedRequests} · {pct(summary.degradedRate)}</span>
            </div>
            {!summary.hourly.some((point) => point.calls > 0 || point.degraded > 0) ? (
              <div className="my-auto flex h-32 items-center justify-center text-[13px] text-[var(--coss-muted)]">
                还没有调用数据，聊一轮后这里会出现趋势
              </div>
            ) : (
              <>
                <div className="flex flex-1 gap-2">
                  <div className="flex flex-col justify-between pb-5 text-right font-mono text-[11px] tabular-nums text-[var(--coss-muted)]" aria-hidden="true">
                    <span>{maxHourly}</span>
                    <span>{Math.round(maxHourly / 2)}</span>
                    <span>0</span>
                  </div>
                  <div className="grid h-44 min-w-0 flex-1 grid-cols-[repeat(24,minmax(0,1fr))] gap-0.5 sm:gap-1">
                    {summary.hourly.map((point, index) => (
                      <div key={point.hour} className="grid min-w-0 grid-rows-[minmax(0,1fr)_1.25rem]">
                        <div
                          className="relative flex min-h-0 items-end justify-center gap-px border-b border-[var(--coss-border)]"
                          role="img"
                          aria-label={`${timeLabel(point.hour)} · ${point.calls} 次调用 / ${point.degraded} 失败或降级`}
                          title={`${timeLabel(point.hour)} · ${point.calls} 次调用 / ${point.degraded} 失败或降级`}
                        >
                          <div className="w-full max-w-[14px] rounded-t-sm bg-[var(--coss-brand)]" style={{ height: `${point.calls / maxHourly * 100}%` }} />
                          {point.degraded > 0 && (
                            <div
                              className="absolute bottom-0 right-0 w-[42%] max-w-[7px] rounded-t-sm bg-amber-500 dark:bg-amber-400"
                              style={{ height: `${Math.max(8, (point.degraded / maxHourly) * 100)}%` }}
                            />
                          )}
                        </div>
                        {index % 4 === 0 && <span aria-hidden="true" className="pt-1 text-[11.5px] tabular-nums text-[var(--coss-muted)]">{timeLabel(point.hour)}</span>}
                      </div>
                    ))}
                  </div>
                </div>
                <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--coss-muted)]">
                  <span className="flex items-center gap-1.5"><span className="size-2 rounded-sm bg-[var(--coss-brand)]" />模型调用</span>
                  <span className="flex items-center gap-1.5"><span className="size-2 rounded-sm bg-amber-500 dark:bg-amber-400" />失败或降级</span>
                </div>
              </>
            )}
          </section>

          <section className={cn(cardClass, 'flex flex-col')}>
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="text-[14px] font-semibold text-[var(--coss-text)]">按会话用量</h2>
              {summary.bySession.length > 0 && <span className="text-xs text-[var(--coss-muted)]">前 {Math.min(6, summary.bySession.length)} 活跃</span>}
            </div>
            {summary.bySession.length === 0 ? (
              <div className="my-auto py-6 text-center text-[13px] text-[var(--coss-muted)]">还没有会话用量记录</div>
            ) : (
              <div className="space-y-3">
                {summary.bySession.slice(0, 6).map((row) => (
                  <div key={row.sessionId ?? 'unknown'} className="space-y-1.5">
                    <div className="flex items-baseline justify-between gap-2 text-[12px]">
                      <span className="min-w-0 flex-1 truncate font-mono text-[var(--coss-text)]" title={row.sessionId ?? ''}>{row.sessionId ?? '未归属会话'}</span>
                      <span className="shrink-0 tabular-nums text-[var(--coss-muted)]">{compact(row.totalTokens)} · {row.calls} 次</span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-[var(--coss-surface-subtle)]">
                      <div className="h-full rounded-full bg-[var(--coss-brand)]/75" style={{ width: `${(row.totalTokens / Math.max(1, summary.totalTokens)) * 100}%` }} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
