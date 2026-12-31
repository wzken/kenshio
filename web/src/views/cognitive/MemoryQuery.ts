import type { MemoryPageQuery, StudioGraphNode } from '../../lib/studio-api.ts';

export type MemoryQuery = Omit<MemoryPageQuery, 'from' | 'to'> & { start: string; end: string };
export const initialQuery: MemoryQuery = {
  start: '', end: '', q: '', kind: 'claim', status: 'active', sort: 'newest', page: 1, pageSize: 20,
};

// 日期按浏览器所在时区的自然日解释，不能用 UTC 日期或固定 24 小时跨越夏令时。
export function pageOptions({ start, end, ...query }: MemoryQuery): MemoryPageQuery | null {
  const from = start ? new Date(`${start}T00:00:00`).getTime() : undefined;
  const until = end ? new Date(`${end}T00:00:00`) : undefined;
  const to = until?.setDate(until.getDate() + 1);
  if ((from !== undefined && !Number.isFinite(from)) || (to !== undefined && !Number.isFinite(to))
    || (from !== undefined && to !== undefined && from >= to)) return null;
  return { ...query, q: query.q?.trim() || undefined, from, to };
}

export function changeQuery(query: MemoryQuery, change: Partial<MemoryQuery>): MemoryQuery {
  const next = { ...query, ...change, page: change.page ?? 1 };
  if (change.category || change.sourceTrust || change.access) next.kind = 'claim';
  if ('kind' in change && change.kind !== 'claim') {
    delete next.category;
    delete next.sourceTrust;
    delete next.access;
  }
  return next;
}

export function activeClaim(node: StudioGraphNode, now: number): boolean {
  return node.kind === 'claim' && node.isActive === true && (node.expiresAt === undefined || node.expiresAt > now);
}
