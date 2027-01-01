import * as React from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '../components/ui/coss';
import { api, cn, errorCopy } from '../lib/utils';
import { Ranking } from './stats/Rankings';
import { MessageTrend, UsageTrend } from './stats/Trends';
import { count, hitRate, label, muted, panel, pct, ranges, time, type Messages, type Range, type Summary, type UsageRow } from './stats/metrics';

function Inspector({ item }: { item: UsageRow }) {
  return (
    <aside className="min-w-0 space-y-4 border-t border-[var(--coss-border)] bg-[var(--coss-surface-subtle)]/50 p-5 xl:border-l xl:border-t-0" aria-live="polite">
      <div>
        <h3 className="break-all text-sm font-semibold">{label(item)}</h3>
        <p className="mt-2 break-words text-2xl font-semibold tracking-tight">{pct(hitRate(item))}</p>
        <p className={muted}>输入缓存命中率 · {count(item.cachedTokens)} / {count(item.promptTokens)}</p>
      </div>
      <dl className="divide-y divide-[var(--coss-border)] text-[13px]">
        {[
          ['输入（含缓存）', count(item.promptTokens)],
          ['缓存命中', `${count(item.cachedTokens)} · ${pct(hitRate(item))}`],
          ['输出', count(item.completionTokens)],
          ['失败 / 尝试', item.attempts ? `${item.failures} / ${item.attempts} · ${pct(item.failureRate)}` : '—'],
          ['平均首字延迟', `${time(item.avgAttemptTtftMs)} · ${item.firstSamples} 次`],
          ['平均耗时', `${time(item.avgAttemptLatencyMs)} · ${item.timedAttempts} 次`],
        ].map(([name, value]) => <div key={name} className="flex flex-wrap justify-between gap-2 py-2">
          <dt className="text-[var(--coss-muted)]">{name}</dt><dd>{value}</dd>
        </div>)}
      </dl>
      {!item.firstSamples && item.ttftCalls > 0 && <p className={muted}>另有 {item.ttftCalls} 条用量上报了首字延迟，平均 {time(item.avgTtftMs)}，不并入尝试样本。</p>}
      <p className={muted}>失败率和耗时只统计对话协议的实际尝试，重试单独计次，不含语音识别和向量化。首字延迟（TTFT）只计收到有效增量的样本。无样本显示“—”。</p>
    </aside>
  );
}

function Breakdown({ summary }: { summary: Summary }) {
  const [mode, setMode] = React.useState<'byBot' | 'byModel'>('byBot');
  const [selected, select] = React.useState<string | null>();
  const rows = summary[mode];
  const keyOf = (row: UsageRow) => mode === 'byBot' ? row.botId : row.modelUid;
  const current = rows.find((row) => keyOf(row) === selected) ?? rows[0];
  return (
    <section className={cn(panel, 'overflow-hidden')}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--coss-border)] px-5 py-4">
        <div className="flex flex-wrap gap-1">
          {(['byBot', 'byModel'] as const).map((key) => <button key={key} type="button" aria-pressed={mode === key}
            onClick={() => { setMode(key); select(undefined); }}
            className={cn('cursor-pointer rounded-full px-3 py-2 text-[13px] font-medium', mode === key
              ? 'bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)]' : 'text-[var(--coss-muted)] hover:text-[var(--coss-text)]')}>
            {key === 'byBot' ? '按机器人实例' : '按模型统计 token'}
          </button>)}
        </div>
        <span className={muted}>按总用量排序 · 选择条目查看详情</span>
      </div>
      {!current ? <p className={cn(muted, 'p-8 text-center')}>所选时段还没有用量或尝试记录</p> : (
        <div className="grid xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="max-h-[30rem] min-w-0 divide-y divide-[var(--coss-border)] overflow-y-auto">
            {rows.map((item) => {
              const active = current === item;
              const share = summary.totalTokens ? item.totalTokens / summary.totalTokens : 0;
              return (
                <button key={keyOf(item) ?? ''} type="button" aria-pressed={active} onClick={() => select(keyOf(item))}
                  className={cn('block w-full cursor-pointer space-y-2 border-l-[3px] px-4 py-3 text-left text-[13px] focus-visible:outline-offset-[-3px]',
                    active ? 'border-l-[var(--coss-brand)] bg-[var(--coss-brand-soft)]' : 'border-l-transparent hover:bg-[var(--coss-surface-subtle)]')}>
                  <span className="flex items-baseline justify-between gap-2"><strong className="truncate font-medium" title={label(item)}>{label(item)}</strong>
                    <span className="shrink-0 font-semibold">{count(item.totalTokens)} <small className={muted}>{pct(summary.totalTokens ? share : null)}</small></span>
                  </span>
                  <span className={cn(muted, 'flex flex-wrap gap-x-4 gap-y-1')}>
                    <span>缓存命中率 {pct(hitRate(item))}</span>
                    <span>{count(item.calls)} 条用量</span><span>失败率 {pct(item.failureRate)}</span><span>耗时 {time(item.avgAttemptLatencyMs)}</span>
                  </span>
                  <span className="block h-1 overflow-hidden rounded-full bg-[var(--coss-border)]">
                    <span className={cn('block h-full rounded-full bg-[var(--coss-brand)]', !active && 'opacity-40')} style={{ width: `${share * 100}%` }} />
                  </span>
                </button>
              );
            })}
          </div>
          <Inspector item={current} />
        </div>
      )}
      <p className={cn(muted, 'border-t border-[var(--coss-border)] px-5 py-3')}>旧记录和未标明机器人的调用归入“未归属”。</p>
    </section>
  );
}

function Metric({ name, value, hint, values }: { name: string; value: string; hint: string; values: (number | null)[] }) {
  const peak = Math.max(0, ...values.map((n) => n ?? 0));
  return <div className="relative min-w-0 space-y-1 p-3.5 md:space-y-2 md:p-5 md:[&:nth-child(even)]:before:block xl:[&:not(:first-child)]:before:block before:absolute before:inset-y-3 before:left-0 before:hidden before:w-px before:bg-gradient-to-b before:from-transparent before:via-[var(--coss-border)] before:to-transparent">
    <div className="flex items-center justify-between gap-2">
      <h2 className={muted}>{name}</h2>
      {peak > 0 && <div aria-hidden className="hidden h-5 w-16 items-end gap-px sm:flex">
        {values.map((n, i) => <span key={i} className={cn('flex-1 rounded-sm bg-[var(--coss-brand)]', n !== peak && 'opacity-30')} style={{ height: `${100 * (n ?? 0) / peak}%` }} />)}
      </div>}
    </div>
    <div className="break-words text-[clamp(1.3rem,2.5vw,2.25rem)] font-bold leading-tight tracking-tight" title={value}>{value}</div>
    <p className={muted}>{hint}</p>
  </div>;
}

export function Statistics({ summary: s, messages }: { summary?: Summary; messages?: Messages }) {
  const msgCount = messages?.trend.reduce((total, bar) => total + bar.count, 0);
  return <>
    <section aria-label="核心指标" className={cn(panel, 'grid grid-cols-2 xl:grid-cols-4')}>
      <Metric name="已入账消息" value={msgCount == null ? '—' : count(msgCount)} hint="真人入站消息" values={messages?.trend.map((bar) => bar.count) ?? []} />
      <Metric name="总用量（token）" value={s ? count(s.totalTokens) : '—'} hint={s ? `输入 ${count(s.promptTokens)} · 输出 ${count(s.completionTokens)}` : '输入与输出之和'} values={s?.trend.map((bar) => bar.totalTokens) ?? []} />
      <Metric name="输入缓存命中率" value={pct(s ? hitRate(s) : null)} hint={s ? `命中 ${count(s.cachedTokens)} / 输入 ${count(s.promptTokens)}` : '命中 token 数 ÷ 输入 token 数'} values={s?.trend.map(hitRate) ?? []} />
      <Metric name="模型尝试" value={s ? count(s.attempts) : '—'} hint={s ? `失败 ${count(s.failures)} 次 · 失败率 ${pct(s.failureRate)}` : '重试单独计次'} values={s?.trend.map((bar) => bar.attempts) ?? []} />
      {s && <p className={cn(muted, 'col-span-full flex flex-wrap gap-x-5 gap-y-1 border-t border-[var(--coss-border)] px-5 py-3')}>
        <span>{s.range === '1h' ? '最近 60 分钟' : '含当前未结束的小时 · 最后一段仍在统计'}</span>
        <span>用量最多保留 {s.retentionDays} 天</span>
        <span>无需模型的请求 {pct(s.totalRequests ? s.zeroTokenRate : null)}（{s.interceptedRequests}/{s.totalRequests}）</span>
      </p>}
    </section>
    {messages && <MessageTrend messages={messages} />}
    {s && <>
      <UsageTrend summary={s} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Ranking title="模型排行" rows={s.byModel} />
        <Ranking title="会话模型用量" rows={s.bySession} />
      </div>
      <Breakdown summary={s} />
    </>}
  </>;
}

function Report({ range }: { range: Range }) {
  const [summary, setSummary] = React.useState<Summary>();
  const [messages, setMessages] = React.useState<Messages>();
  const [usageError, setUsageError] = React.useState('');
  const [messageError, setMessageError] = React.useState('');
  React.useEffect(() => {
    let active = true;
    void api<Summary>('GET', `/api/ext/ext-observability/summary?range=${range}`)
      .then((data) => {
        if (data.range !== range || !Array.isArray(data.byBot) || !Array.isArray(data.trend) || !data.trend.length) throw new Error('请更新用量统计插件');
        if (active) setSummary(data);
      })
      .catch((err: unknown) => { if (active) setUsageError(errorCopy('读取统计摘要失败', '请刷新统计后重试', err)); });
    void api<Messages>('GET', `/api/cognitive/message-stats?range=${range}`)
      .then((data) => {
        if (data.range !== range || !Array.isArray(data.platforms) || !Array.isArray(data.trend) || !data.trend.length) throw new Error('消息统计格式不匹配');
        if (active) setMessages(data);
      })
      .catch((err: unknown) => { if (active) setMessageError(errorCopy('读取消息统计失败', '请刷新统计后重试', err)); });
    return () => { active = false; };
  }, [range]);
  return <>
    {(!summary && !usageError || !messages && !messageError) && <p role="status" className={muted}>正在读取统计…</p>}
    {[usageError, messageError].filter(Boolean).map((error) => <p key={error} role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>)}
    {(summary || messages) && <Statistics summary={summary} messages={messages} />}
  </>;
}

export function ObservabilityView() {
  const [range, setRange] = React.useState<Range>('24h');
  const [refresh, setRefresh] = React.useState(0);
  return (
    <div className="mx-auto max-w-[1440px] space-y-5 tabular-nums text-[var(--coss-text)]">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold tracking-tight">统计与缓存</h1>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap rounded-full border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] p-1 text-[13px]">
            {(Object.keys(ranges) as Range[]).map((item) => <button key={item} type="button" aria-pressed={item === range} onClick={() => setRange(item)}
              className={cn('min-h-8 cursor-pointer rounded-full px-2.5', item === range ? 'bg-[var(--coss-surface)] font-semibold text-[var(--coss-brand-fg)] shadow-sm' : 'text-[var(--coss-muted)]')}>{ranges[item]}</button>)}
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => setRefresh((value) => value + 1)} aria-label="刷新统计">
            <RefreshCw className="size-3.5" />刷新
          </Button>
        </div>
      </header>
      <Report key={`${range}-${refresh}`} range={range} />
    </div>
  );
}
