import * as React from 'react';
import { Activity, ArrowRight, RotateCw } from 'lucide-react';
import { api, cn } from '../../lib/utils';

interface Hour {
  hour: number;
  calls: number;
  promptTokens: number;
  completionTokens: number;
}

// 摘要起点向下取整，可能比图表多一个桶。总数和柱高必须使用同一窗口。
export function trendSeries(hourly: Hour[], metric: 'calls' | 'tokens') {
  if (!Array.isArray(hourly) || hourly.length !== 24 || !hourly.every((point, i) =>
    point && Number.isFinite(new Date(point.hour).getTime()) && Number.isInteger(point.hour) &&
    (i === 0 || point.hour - hourly[i - 1]!.hour === 3_600_000) &&
    [point.calls, point.promptTokens, point.completionTokens].every(n => Number.isSafeInteger(n) && n >= 0),
  )) return null;
  const values = hourly.map(p => metric === 'calls' ? p.calls : p.promptTokens + p.completionTokens);
  return { values, total: values.reduce((sum, value) => sum + value, 0), peak: Math.max(...values) };
}

function time(hour: number) {
  return new Date(hour).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function UsageTrend({ available, onDetails, onEnable }: {
  available: boolean;
  onDetails: () => void;
  onEnable: () => void;
}) {
  const [metric, setMetric] = React.useState<'calls' | 'tokens'>('calls');
  const [hours, setHours] = React.useState<Hour[] | null>();
  const [refresh, setRefresh] = React.useState(0);
  const [selected, setSelected] = React.useState<number>();
  React.useEffect(() => {
    if (!available) return;
    let active = true;
    setHours(undefined);
    setSelected(undefined);
    void api<{ hourly: Hour[] }>('GET', '/api/ext/ext-observability/summary?range=24h')
      .then(data => { if (active) setHours(data.hourly ?? null); })
      .catch(() => { if (active) setHours(null); });
    return () => { active = false; };
  }, [available, refresh]);

  const series = hours && trendSeries(hours, metric);
  const focus = selected ?? series?.values.lastIndexOf(series.peak) ?? 0;
  const unit = metric === 'calls' ? '次' : 'Token';
  const loading = available && hours === undefined;
  return (
    <section aria-label="模型用量趋势" aria-busy={loading} className="flex min-w-0 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">模型用量</h2>
        {available && <div className="flex items-center gap-1 rounded-full bg-[var(--coss-surface-subtle)] p-1 text-xs">
          {(['calls', 'tokens'] as const).map(key => (
            <button key={key} type="button" aria-pressed={key === metric} onClick={() => { setMetric(key); setSelected(undefined); }}
              className={cn('cursor-pointer rounded-full px-3 py-1.5', key === metric ? 'bg-[var(--coss-surface)] font-medium shadow-sm' : 'text-[var(--coss-muted)]')}>
              {key === 'calls' ? '调用' : 'Token'}
            </button>
          ))}
        </div>}
      </div>
      {available && series && hours && series.peak > 0 ? (
        <>
          <div className="mt-3 flex flex-wrap items-baseline gap-x-2">
            <strong className="break-all text-[38px] leading-tight tracking-tight" title={series.total.toLocaleString()}>
              {series.total.toLocaleString('zh-CN', { notation: series.total >= 1000000 ? 'compact' : 'standard', maximumFractionDigits: 2 })}
            </strong>
            <span className="text-xs text-[var(--coss-muted)]">{unit} · 近 24 小时</span>
          </div>
          <p className="mt-2 text-xs font-medium text-[var(--coss-info-fg)]" aria-live="polite">
            {selected === undefined ? '峰值 ' : ''}{time(hours[focus]!.hour)} · {series.values[focus]!.toLocaleString()} {unit}
          </p>
          <div className="mt-4 flex min-h-32 flex-1 items-stretch border-b border-[var(--coss-border)]" role="group" aria-label="逐小时用量">
            {series.values.map((value, index) => (
              <button key={index} type="button" aria-label={`${time(hours[index]!.hour)} ${value} ${unit}`}
                aria-pressed={focus === index} onClick={() => setSelected(index)} onFocus={() => setSelected(index)}
                onMouseEnter={() => setSelected(index)} className="relative min-w-0 flex-1 cursor-pointer hover:bg-[var(--coss-brand-soft)]">
                <span className={cn('absolute inset-x-[15%] bottom-0 rounded-t-md', focus === index
                  ? 'bg-gradient-to-t from-[var(--coss-info-fg)] to-[var(--coss-info)]'
                  : 'bg-[repeating-linear-gradient(135deg,var(--coss-border-strong)_0_2px,var(--coss-border)_2px_4px)]')}
                  style={{ height: `${value / series.peak * 100}%` }} />
              </button>
            ))}
          </div>
          <div className="mt-2 flex justify-between text-[11px] text-[var(--coss-muted)]">
            {[0, 6, 12, 18, 23].map(i => <span key={i}>{time(hours[i]!.hour)}</span>)}
          </div>
        </>
      ) : (
        <div role="status" className="flex flex-1 flex-col items-center justify-center gap-3 py-8 text-center text-[13px] text-[var(--coss-muted)]">
          <Activity className="size-8 text-[var(--coss-brand-fg)]" />
          {!available ? '用量统计尚未启用' : loading ? '正在读取用量…' : !series ? '用量统计读取失败' : `近 24 小时暂无${metric === 'calls' ? '模型调用' : '用量记录'}`}
        </div>
      )}
      <div className="mt-4 flex items-center justify-between text-[13px]">
        <button type="button" onClick={available ? onDetails : onEnable} className="inline-flex cursor-pointer items-center gap-1 font-medium text-[var(--coss-brand-fg)]">
          {available ? '查看统计明细' : '管理插件'} <ArrowRight className="size-3.5" />
        </button>
        {available && <button type="button" disabled={loading} onClick={() => setRefresh(n => n + 1)} className="inline-flex cursor-pointer items-center gap-1 py-1 text-[var(--coss-muted)] hover:text-[var(--coss-text)]">
          <RotateCw className="size-3.5" />{!loading && !series ? '重试' : '刷新'}
        </button>}
      </div>
    </section>
  );
}
