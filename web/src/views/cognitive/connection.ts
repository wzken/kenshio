import { api } from '../../lib/utils.ts';

export interface Moment {
  id: string; seq: number; at: number; content: string; name: string; uid: string; truncated: number;
  state?: string; topic?: string; stop?: string; savedAt?: number; closedAt?: number; until?: number;
  referenceUntil?: number; allowed: boolean; expired: boolean; careUsed: boolean;
  reply?: { id: string; seq: number; content: string; at: number };
  care?: { dueAt: number; expiresAt: number; confirmed: boolean; status: 'scheduled' | 'ended' | 'cancelled' | 'sent' | 'unknown' };
}

export interface ConnectionData {
  scopeKey: string; uid?: string; version: string; generatedAt: number;
  page: number; pageSize: number; total: number;
  summary: { firstAt: number | null; lastAt: number | null; speakers: number; messages: number; activity: number[] };
  items: Moment[]; saved: Moment[]; states: Moment[];
}

export type Operation = 'bookmark' | 'remove' | 'state' | 'allow' | 'deny' | 'schedule' | 'cancel' | 'close';
export function checkConnection(data: ConnectionData, scopeKey: string, uid?: string) {
  if (!data || data.scopeKey !== scopeKey || data.uid !== uid || !/^[a-f0-9]{64}$/.test(data.version)
    || !Number.isFinite(data.generatedAt) || !Number.isSafeInteger(data.total) || data.total < 0
    || !Array.isArray(data.summary?.activity) || data.summary.activity.length !== 14
    || !data.summary.activity.every(n => Number.isSafeInteger(n) && n >= 0)
    || !(data.pageSize > 0) || ![data.items, data.saved, data.states].every(rows => Array.isArray(rows)
      && rows.length <= 100 && rows.every(row => row && typeof row.content === 'string' && typeof row.id === 'string'
        && Number.isFinite(row.at) && typeof row.careUsed === 'boolean' && typeof row.uid === 'string' && (!uid || row.uid === uid)
        && (!row.care || typeof row.care.confirmed === 'boolean')))) {
    throw new Error('当前会话记录已变化，请刷新后核对');
  }
  return data;
}

export async function readConnection(scopeKey: string, uid: string | undefined, q: string, page: number) {
  const params = new URLSearchParams({ scopeKey, ...(uid ? { uid } : {}), q, page: String(page) });
  const data = await api<ConnectionData>('GET', `/api/cognitive/connection?${params}`);
  return checkConnection(data, scopeKey, uid);
}

export async function saveConnection(base: ConnectionData, sourceId: string, action: Operation, dueAt: number, hours: number) {
  const { scopeKey, uid, version } = base;
  const data = await api<ConnectionData>('POST', '/api/cognitive/connection', {
    scopeKey, uid, version, sourceId, action, confirm: true,
    ...(action === 'state' ? { hours } : action === 'schedule' ? { dueAt } : {}),
  });
  const checked = checkConnection(data, scopeKey, uid);
  if (checked.version === version) throw new Error('没有确认到最新状态，请刷新后核对');
  return checked;
}
