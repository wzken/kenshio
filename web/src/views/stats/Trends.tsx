import * as React from 'react';
import { cn } from '../../lib/utils';
import { count, hitRate, muted, pair, panel, pct, time, type Messages, type Summary } from './metrics';

interface Bar { start: number; value: number | null; detail: string; failures?: number }

function stamp(start: number, date: boolean) {
  const d = new Date(start);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date ? `${d.getMonth() + 1}/${d.getDate()} ` : ''}${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function MessageArea({ bars, peak }: { bars: Bar[]; peak: number }) {
  const x = (i: number) => (i + 0.5) * 800 / bars.length;
  const y = (i: number) => 144 - 138 * (bars[i].value ?? 0) / peak;
  let line = `M ${x(0)} ${y(0)}`;
  for (let i = 1; i < bars.length; i++) {
    const mid = (x(i - 1) + x(i)) / 2;
    line += ` C ${mid} ${y(i - 1)} ${mid} ${y(i)} ${x(i)} ${y(i)}`;
  }
  return <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full text-[var(--coss-brand-fg)]" viewBox="0 0 800 144" preserveAspectRatio="none">
    <path d={`${line} V144 H${x(0)} Z`} fill="currentColor" fillOpacity="0.10" />
    <path d={line} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" />
  </svg>;
}

function Chart({ bars, rate = false, area = false }: { bars: Bar[]; rate?: boolean; area?: boolean }) {
  const [focus, setFocus] = React.useState<number>();
  const peak = Math.max(...bars.map((bar) => bar.value ?? 0));
  const ceiling = rate ? Math.max(1, peak) : peak;
  const index = focus ?? bars.findIndex((bar) => bar.value === peak);
  const active = bars[index];
  if (bars.length < 2 || !active || (!rate && !peak)) return <p className={cn(muted, 'grid min-h-44 place-items-center')}>所选时段暂无记录</p>;
  const step = bars[1].start - bars[0].start;
  const date = step >= 3_600_000;
  const interval = step < 3_600_000 ? '5 分钟' : `${step / 3_600_000} 小时`;
  const text = (bar: Bar) => `${stamp(bar.start, date)} 起 · ${bar.detail}`;
  return <div className="mt-4">
    <div className={cn(muted, 'mb-3 flex flex-wrap items-center justify-between gap-1')}>
      <span className="font-medium text-[var(--coss-brand-fg)]">{text(active)}</span>
      <span>每 {interval} · 上限 {rate ? pct(ceiling) : count(ceiling)}</span>
    </div>
    <div className="relative flex h-36 border-y border-[var(--coss-border)]" onMouseLeave={() => setFocus(undefined)}>
      <div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-[var(--coss-border)]" />
      {area && <MessageArea bars={bars} peak={peak} />}
      {bars.map((bar, i) => <button key={bar.start} type="button" aria-label={text(bar)} aria-pressed={i === index}
        onMouseEnter={() => setFocus(i)} onFocus={() => setFocus(i)} onClick={() => setFocus(i)}
        className="relative flex min-w-0 flex-1 cursor-pointer items-end justify-center focus-visible:outline-offset-[-1px]">
        {area ? i === index && <span aria-hidden className="absolute left-1/2 size-2.5 -translate-x-1/2 translate-y-1/2 rounded-full border-2 border-[var(--coss-surface)] bg-[var(--coss-brand-fg)]"
          style={{ bottom: `${(bar.value ?? 0) / peak * 138 / 144 * 100}%` }} />
          : bar.value === null ? <span aria-hidden className={muted}>·</span> : bar.value > 0 || rate ?
          <span className={cn('flex min-h-0.5 w-3/4 items-end overflow-hidden rounded-t-[4px] border-t border-white/40', i === index
            ? 'bg-gradient-to-t from-[var(--coss-brand)] to-[var(--coss-brand-fg)]'
            : 'bg-[var(--coss-muted)]/35 bg-[repeating-linear-gradient(45deg,transparent_0_3px,var(--coss-border)_3px_4px)]')}
            style={{ height: `${100 * bar.value / ceiling}%` }}>
            {!!bar.failures && <span className="w-full bg-amber-500" style={{ height: `${100 * bar.failures / bar.value}%` }} />}
          </span> : null}
      </button>)}
    </div>
    <div className={cn(muted, 'mt-2 flex justify-between gap-1')}>
      {[0, Math.floor(bars.length / 2), bars.length - 1].map((i) => <span key={i}>{stamp(bars[i].start, date)}</span>)}
    </div>
  </div>;
}

export function MessageTrend({ messages }: { messages: Messages }) {
  const platforms = [...messages.platforms].sort((a, b) => b.count - a.count);
  return <div className={pair}>
    <section className={cn(panel, 'p-5')}>
      <h2 className="font-semibold">消息趋势</h2>
      <Chart area bars={messages.trend.map(({ start, count: value }) => ({ start, value, detail: `${count(value)} 条` }))} />
      <p className={cn(muted, 'mt-4')}>仅统计已入账的真人入站消息，不含机器人回复和合成消息。</p>
    </section>
    <section className={cn(panel, 'p-5')}>
      <h2 className="font-semibold">平台排行 <span className={cn(muted, 'font-normal')}>按适配器实例</span></h2>
      <ol className="mt-4 max-h-56 space-y-4 overflow-auto">
        {platforms.map(({ platform, count: n }, i) => <li key={platform} className="space-y-1.5 text-[13px]">
          <div className="flex items-center gap-3"><span className={muted}>{i + 1}</span><span className="flex-1 truncate" title={platform}>{platform === 'unknown' ? '来源不明' : platform}</span><strong>{count(n)} 条</strong></div>
          <div className="h-1 rounded-full bg-[var(--coss-border)]"><div className={cn('h-full rounded-full bg-[var(--coss-brand)]', i && 'opacity-40')} style={{ width: `${100 * n / (platforms[0].count || 1)}%` }} /></div>
        </li>)}
      </ol>
      {!platforms.length && <p className={muted}>暂无已入账消息</p>}
    </section>
  </div>;
}

const modes = { totalTokens: '总用量', cache: '缓存命中率', attempts: '尝试与失败', calls: '用量上报' };
type Mode = keyof typeof modes;

export function UsageTrend({ summary: s }: { summary: Summary }) {
  const [mode, setMode] = React.useState<Mode>('totalTokens');
  const bars = s.trend.map((row) => {
    const value = mode === 'cache' ? hitRate(row) : row[mode];
    const detail = mode === 'cache' ? `${pct(value)}（${count(row.cachedTokens)} / ${count(row.promptTokens)}）`
      : mode === 'attempts' ? `尝试 ${count(row.attempts)} 次，失败 ${count(row.failures)} 次`
      : mode === 'calls' ? `${count(row.calls)} 条用量` : `${count(row.totalTokens)} token`;
    return { start: row.start, value, detail, failures: mode === 'attempts' ? row.failures : 0 };
  });
  return <div className={pair}>
    <section className={cn(panel, 'p-5')}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">AI 用量趋势</h2>
        <div className="flex flex-wrap gap-1">
          {(Object.keys(modes) as Mode[]).map((key) => <button key={key} type="button" aria-pressed={mode === key}
            className={cn('cursor-pointer rounded-full px-2.5 py-2 text-xs', mode === key ? 'bg-[var(--coss-brand-soft)] font-medium text-[var(--coss-brand-fg)]' : muted)}
            onClick={() => setMode(key)}>{modes[key]}</button>)}
        </div>
      </div>
      <Chart key={mode} bars={bars} rate={mode === 'cache'} />
      <p className={cn(muted, 'mt-4')}>{mode === 'cache' ? '缓存命中 token 数 ÷ 输入 token 数。圆点表示无输入，短线表示命中率为零。'
        : mode === 'attempts' ? '橙色部分为失败尝试，重试单独计次。' : mode === 'calls' ? '仅统计驱动上报的用量条数。' : '输入与输出 token 数之和，缓存命中不重复计入。'}</p>
    </section>
    <section className={cn(panel, 'p-5')}>
      <h2 className="font-semibold">AI 用量统计</h2>
      <dl className="mt-3 divide-y divide-[var(--coss-border)] text-[13px]">
        {[
          ['输入 / 输出', `${count(s.promptTokens)} / ${count(s.completionTokens)}`],
          ['缓存命中', `${count(s.cachedTokens)} · ${pct(hitRate(s))}`],
          ['平均首字延迟（TTFT）', time(s.avgAttemptTtftMs)],
          ['平均耗时', time(s.avgAttemptLatencyMs)],
          ['尝试成功率', pct(s.attempts ? (s.attempts - s.failures) / s.attempts : null)],
        ].map(([name, value]) => <div key={name} className="flex flex-wrap justify-between gap-2 py-2.5"><dt className="text-[var(--coss-muted)]">{name}</dt><dd className="font-medium">{value}</dd></div>)}
      </dl>
      <p className={cn(muted, 'mt-2')}>首字 {count(s.firstSamples)} 次样本 · 耗时 {count(s.timedAttempts)} 次样本</p>
    </section>
  </div>;
}
