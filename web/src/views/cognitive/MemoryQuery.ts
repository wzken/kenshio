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

export const memoryKinds = { claim: '长期事实', entity: '核心主题', directive: '约定指令', utterance: '原始对话' } as const;
const categories = new Map([
  ['preference', '偏好习惯'], ['identity', '身份信息'], ['project_fact', '项目事实'],
  ['correction', '更正记录'], ['temporary', '临时事实'], ['episode', '情景摘要'],
]);

export function memoryKindLabel(node: StudioGraphNode, category = node.category): string {
  if (node.memberField) return '成员画像';
  if (node.entityAnchor) return memoryKinds.entity;
  if (node.kind === 'claim') return (category && categories.get(category)) || memoryKinds.claim;
  return memoryKinds[node.kind as keyof typeof memoryKinds] ?? node.kind;
}

export function memoryStatus(node: StudioGraphNode, now: number) {
  if (node.expiresAt !== undefined && node.expiresAt <= now) return '已过期';
  if (!node.isActive) return '已失效';
  if (node.openLoop?.status === 'open') return node.openLoop.dueAt <= now ? '跟进已到期' : '待跟进';
  if (node.openLoop?.status === 'resolved') return '已结案';
  if (node.temporal === 'plan') return '计划 · 未确认完成';
  if (node.temporal === 'past') return '过去的情况';
  if (node.basis === 'reported') return '转述或推断';
  return node.kind === 'utterance' ? '已记录' : '生效中';
}

/** Seven calendar dates including today; like pageOptions, this follows the browser timezone. */
export function recentDates(today: Date) {
  const localDate = (date: Date) => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-');
  const first = new Date(today);
  first.setDate(today.getDate() - 6);
  return { start: localDate(first), end: localDate(today) };
}

/** Explicit projection only: never serialize entire nodes, evidence, or image URLs into a download. */
export function summarizePage(scopeKey: string, page: number, nodes: StudioGraphNode[], now: number) {
  if (!scopeKey || !nodes.length || nodes.some(node => node.scopeKey !== scopeKey)) throw new Error('清单范围已变化，请刷新后重试');
  return {
    scopeKey, page, exportedAt: now,
    summaries: nodes.map(node => ({
      seq: node.seq, type: memoryKindLabel(node), summary: node.label, createdAt: node.createdAt,
      visibility: node.visibility, status: memoryStatus(node, now), expiresAt: node.expiresAt,
      temporal: node.temporal, basis: node.basis, eventWindow: node.eventWindow,
      accessCount: node.accessCount, confidence: node.confidence, sourceTrust: node.sourceTrust,
    })),
  };
}
