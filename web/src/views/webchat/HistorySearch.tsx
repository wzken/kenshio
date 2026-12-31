import * as React from 'react';
import { Search, X } from 'lucide-react';
import { api, formatTimeShort } from '../../lib/utils';
import type { Hit } from './history';

export function HistorySearch({ id, locate }: { id: string; locate: (hit: Hit) => void }) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [results, setResults] = React.useState<{ hits: Hit[]; before?: number }>();
  const [busy, setBusy] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const request = React.useRef(0);

  async function search(before?: number) {
    if (!query.trim() || busy) return;
    const token = ++request.current;
    setBusy(true);
    setFailed(false);
    try {
      const data = await api<{ ok: boolean; hits: Hit[]; before?: number }>(
        'POST', `/api/ext/ext-webchat/sessions/${encodeURIComponent(id)}/search`, { q: query, before },
      );
      if (!data.ok) throw new Error();
      if (token === request.current) setResults(data);
    } catch {
      if (token === request.current) setFailed(true);
    } finally {
      if (token === request.current) setBusy(false);
    }
  }

  return (
    <div className="relative text-xs text-[var(--coss-muted)]">
      <button type="button" aria-expanded={open} title="搜索本对话正文" aria-label="搜索本对话正文" onClick={() => setOpen(!open)}
        className="flex items-center gap-1 rounded-lg p-2 hover:bg-[var(--coss-surface-subtle)]">
        <Search className="size-4" /><span className="hidden sm:inline">查找消息</span>
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-2 w-[min(21rem,70vw)] rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface)] p-2 shadow-lg"
          onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false); }}>
          <form className="flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); void search(); }}>
            <input autoFocus maxLength={100} value={query} placeholder="搜索本对话全部正文" className="min-w-0 flex-1 rounded-lg bg-[var(--coss-surface-subtle)] p-2 text-[var(--coss-text)]"
              onChange={(event) => { request.current++; setBusy(false); setFailed(false); setQuery(event.target.value); setResults(undefined); }} />
            <button disabled={busy || !query.trim()} className="text-[var(--coss-brand-fg)] disabled:opacity-50">{busy ? '查找中' : '查找'}</button>
            <button type="button" aria-label="关闭搜索" onClick={() => setOpen(false)}><X className="size-4" /></button>
          </form>
          <div className="max-h-[40dvh] overflow-auto" aria-live="polite" key={results?.hits[0]?.cursor}>
            {failed && <p className="p-2">搜索失败，请重试。</p>}
            {!busy && results?.hits.length === 0 && <p className="p-2">没有找到匹配的消息。</p>}
            {results?.hits.map((hit) => (
              <button type="button" key={hit.cursor} className="block w-full rounded-lg p-2 text-left hover:bg-[var(--coss-surface-subtle)]"
                onClick={() => { setOpen(false); locate(hit); }}>
                {hit.role === 'user' ? '我' : '栞汐'} · {formatTimeShort(hit.ts)}
                <span className="mt-1 block break-all text-[var(--coss-text)]">{hit.excerpt}</span>
              </button>
            ))}
            {results?.before && <button type="button" disabled={busy} className="w-full p-2 text-[var(--coss-brand-fg)]" onClick={() => void search(results.before)}>更早的匹配</button>}
          </div>
        </div>
      )}
    </div>
  );
}
