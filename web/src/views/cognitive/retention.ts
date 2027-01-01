import { api } from '../../lib/utils.ts';
import { GRAPH_SOURCE_TRUST_LABELS } from '../../lib/studio-api.ts';

export const retentionFilters = {
  all: '全部事实', idle: '闲置满 14 天', expiring: '7 天内到期', manual: '手动调整', protected: '受保护',
};
export const retentionActions = { boost: '提高优先级', lower: '降低优先级', auto: '恢复自动' };
export const retentionModes = { boost: '已强化', lower: '已降低', auto: '自动' };
export type Mode = keyof typeof retentionModes;
export type Filter = keyof typeof retentionFilters;
export interface RetentionItem {
  id: string; seq: number; scopeKey: string; visibility: 'public' | 'private' | 'group_shared'; version: string;
  createdAt: number; accessCount: number; lastAccessAt: number | null; expiresAt: number | null;
  label: string; truncated: boolean; mode: Mode; trust: keyof typeof GRAPH_SOURCE_TRUST_LABELS | null;
  confidence: number | null; age: number; idle: number; expiring: boolean; protectedReason: 'open' | 'trusted' | null;
  automatic: number; factor: number;
}
export interface RetentionPage {
  scopeKey: string; counts: Record<Filter, number>; total: number; page: number; pageSize: number;
  generatedAt: number; items: RetentionItem[];
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const factor = (n: number) => Number.isFinite(n) && n >= .72 && n <= 1.16;
const stamp = (n: number | null) => n === null || Number.isSafeInteger(n);

export async function fetchRetention(scopeKey: string, filter: Filter, q: string, page: number) {
  const params = new URLSearchParams({ scopeKey, filter, page: String(page), q });
  const data = await api<RetentionPage>('GET', `/api/cognitive/retention?${params}`);
  if (data?.scopeKey !== scopeKey || data.page !== page || !data.counts || !count(data.total) || !count(data.pageSize)
    || !data.pageSize || data.pageSize > 100 || data.total !== data.counts[filter] || !Number.isSafeInteger(data.generatedAt)
    || !Object.keys(retentionFilters).every(key => count(data.counts[key as Filter])) || !Array.isArray(data.items)
    || data.items.length > data.pageSize || !data.items.every(item => item && item.scopeKey === scopeKey && typeof item.id === 'string' && item.id.length
      && typeof item.label === 'string' && typeof item.truncated === 'boolean' && /^[0-9a-f]{64}$/.test(item.version)
      && Object.hasOwn(retentionModes, item.mode) && (item.trust === null || Object.hasOwn(GRAPH_SOURCE_TRUST_LABELS, item.trust))
      && ['open', 'trusted', null].includes(item.protectedReason) && typeof item.expiring === 'boolean'
      && (item.confidence === null || (Number.isFinite(item.confidence) && item.confidence >= 0 && item.confidence <= 1))
      && (item.visibility === 'public' || item.visibility === (scopeKey.split(':')[1] === 'group' ? 'group_shared' : 'private'))
      && [item.age, item.idle, item.seq, item.accessCount].every(count)
      && Number.isSafeInteger(item.createdAt) && stamp(item.lastAccessAt) && stamp(item.expiresAt)
      && factor(item.factor) && factor(item.automatic))) throw new Error('留存数据或会话范围不匹配，请刷新。');
  return data;
}

export async function saveRetention(scopeKey: string, item: RetentionItem, mode: Mode) {
  if (item.scopeKey !== scopeKey || mode === item.mode || (mode === 'lower' && item.protectedReason)) throw new Error('该记录不支持此调整。');
  const result = await api<{ ok: boolean; scopeKey: string; atomId: string; mode: Mode }>('PUT', '/api/cognitive/retention', {
    scopeKey, atomId: item.id, version: item.version, mode, confirm: true,
  });
  if (result?.ok !== true || result.scopeKey !== scopeKey || result.atomId !== item.id || result.mode !== mode) {
    throw new Error('未确认留存修改结果，请刷新后核对。');
  }
}

export function retentionReasons(item: RetentionItem): string[] {
  const lines: string[] = [];
  if (item.protectedReason === 'open') lines.push('还有待跟进的承诺，自动策略不降低优先级。');
  else if (item.trust === 'admin_explicit') lines.push('经人工确认，自动策略不降低优先级。');
  else {
    if (item.idle <= 14) lines.push(item.lastAccessAt === null ? '新记录有 14 天保护期，暂不因闲置淡化。' : '近期访问过，暂不因闲置淡化。');
    else lines.push(`已闲置 ${item.idle} 天。超过 14 天后逐渐淡化，访问越频繁、置信度越高，淡化越慢。`);
    if (item.protectedReason) lines.push('高可信信源自动降幅不超过 6%，不允许手动降低。');
    if (item.expiring) lines.push('7 天内到期，自动排序会再适度降低，但不超过降幅上限。');
  }
  if (item.mode !== 'auto') lines.push('手动优先级已取代自动倍率，可随时恢复自动。');
  if (item.expiresAt !== null) lines.push('到期后退出召回，手动强化也不会延期。');
  return lines;
}
