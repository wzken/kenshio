import * as React from 'react';
import { Copy } from 'lucide-react';
import { cn } from '../../lib/utils';
import { count, hitRate, label, muted, panel, pct, type UsageRow } from './metrics';

function CopyButton({ value, name }: { value: string; name: string }) {
  const [result, setResult] = React.useState('');
  React.useEffect(() => {
    if (result !== '已复制') return;
    const timer = window.setTimeout(() => setResult(''), 1800);
    return () => window.clearTimeout(timer);
  }, [result]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setResult('已复制');
    } catch {
      setResult('请手动复制');
    }
  };
  return <div className="min-w-0 text-right">
    <button type="button" onClick={copy} aria-label={`复制${name}`} className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-1.5 text-xs text-[var(--coss-brand-fg)] hover:bg-[var(--coss-brand-soft)]">
      <Copy className="size-3.5" /><span aria-live="polite">{result || '复制'}</span>
    </button>
    {result === '请手动复制' && <textarea readOnly value={value} onFocus={(e) => e.currentTarget.select()} aria-label={`手动复制${name}`} className="block w-32 max-w-full rounded-md bg-[var(--coss-surface-subtle)] p-2 text-xs" />}
  </div>;
}

export function Ranking({ title, rows }: { title: string; rows: UsageRow[] }) {
  // 摘要已按总用量、尝试数降序，排除只有尝试而无用量的条目。
  const top = rows.filter((row) => row.calls > 0).slice(0, 10);
  const report = top.map((row, index) => `${index + 1}. ${label(row)} · ${row.totalTokens} token · 缓存命中率 ${pct(hitRate(row))}`);
  return <section className={cn(panel, 'p-5')}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold">{title} <span className={muted}>Top 10</span></h2>
      {!!top.length && <CopyButton name={title.endsWith('排行') ? title : `${title}排行`} value={[title, ...report].join('\n')} />}
    </div>
    <ol className="mt-3 divide-y divide-[var(--coss-border)]">
      {top.map((row, i) => <li key={label(row)} className="flex items-center gap-3 py-3 text-[13px]">
        <span className={cn('w-4 shrink-0 text-center font-semibold', i ? muted : 'text-[var(--coss-brand-fg)]')}>{i + 1}</span>
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium" title={label(row)}>{label(row)}</div>
          <p className={cn(muted, 'mt-1 break-words')}>{count(row.totalTokens)} token · 缓存命中率 {pct(hitRate(row))}</p>
        </div>
        <CopyButton value={label(row)} name={label(row)} />
      </li>)}
    </ol>
    {!top.length && <p className={muted}>所选时段暂无用量记录</p>}
  </section>;
}
