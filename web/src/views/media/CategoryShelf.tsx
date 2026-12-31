import * as React from 'react';
import { FolderOpen, Tags } from 'lucide-react';
import type { StudioMediaStats } from '../../lib/studio-api';
import { cn } from '../../lib/utils';

export type Category = { tag: string } | { uncategorized: true } | null;

interface ShelfProps {
  stats: StudioMediaStats;
  category: Category;
  select: (category: Category) => void;
  preview: (sha: string, scopeKey: string) => React.ReactNode;
  drop?: (tag: string) => void;
  dragging: number;
}

export function CategoryShelf({ stats, category, select, preview, drop, dragging }: ShelfProps) {
  const [expanded, setExpanded] = React.useState(false);
  const [search, setSearch] = React.useState('');
  const [hover, setHover] = React.useState('');
  const active = category && 'tag' in category ? category.tag : '';
  const tags = stats.tags.filter(({ tag }) => !expanded || tag.toLowerCase().includes(search.trim().toLowerCase()));
  const visible = expanded ? tags : tags.slice(0, 8);
  return (
    <section aria-label="情绪分类" className="vault-shelf space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--coss-muted)]">
        <strong className="text-[13px] text-zinc-800 dark:text-zinc-100">情绪分类 · {stats.tagCount}</strong>
        <button type="button" className="ml-auto text-[var(--coss-brand-fg)]" aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '查找分类'}</button>
        {dragging ? <span role="status">松开为 {dragging} 张图片添加标签，保留其他标签</span>
          : drop && stats.tags.length > 0 && <span className="w-full">拖动图片到分类即可添加标签</span>}
      </div>
      {expanded && <form className="flex flex-wrap items-center gap-2 text-[12px]" onSubmit={event => {
        event.preventDefault();
        if (search.trim()) select({ tag: search.trim() });
      }}>
        <input className="min-w-0 w-full rounded-lg border border-[var(--coss-border)] bg-transparent px-2 py-1.5" value={search} maxLength={32}
          aria-label="查找情绪分类" placeholder="输入完整标签精确筛选" onChange={event => setSearch(event.target.value)} />
        <button type="submit" disabled={!search.trim()} className="text-[var(--coss-brand-fg)] disabled:opacity-50">精确筛选</button>
        {stats.tagCount > stats.tags.length && <span>预览前 {stats.tags.length} 类，其他分类可输入全名查找</span>}
      </form>}
      <div className="vault-tags">
        <button type="button" className="vault-tag" aria-pressed={!category} onClick={() => select(null)}><Tags />不限分类</button>
        <button type="button" className="vault-tag" aria-pressed={Boolean(category && !active)}
          onClick={() => select({ uncategorized: true })}><FolderOpen />未分类 <span className="tabular-nums">{stats.uncategorized}</span></button>
        {active && !visible.some(item => item.tag === active) && <button type="button" className="vault-tag" aria-pressed onClick={() => select(null)}>
          <span className="truncate">{active}</span> ×</button>}
        {visible.map(({ tag, count, coverSha, scopeKey }) => (
          <button type="button" key={tag} aria-pressed={tag === active} title={tag}
            className={cn('vault-tag', dragging && hover === tag && 'ring-2 ring-inset ring-[var(--coss-brand-fg)]')}
            onClick={() => select(tag === active ? null : { tag })}
            onDragOver={event => {
              if (!dragging || !drop) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
              setHover(tag);
            }}
            onDragLeave={() => setHover('')}
            onDrop={event => {
              if (!dragging || !drop) return;
              event.preventDefault();
              event.stopPropagation();
              setHover('');
              drop(tag);
            }}>
            {coverSha && scopeKey && preview(coverSha, scopeKey)}
            <span className="max-w-32 truncate">{tag}</span><span className="tabular-nums opacity-70">{count}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
