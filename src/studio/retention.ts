import { createHash } from 'node:crypto';
import type { ScopeKey } from '../contracts.ts';
import { parseScopeKey } from '../ledger/privacy.ts';
import {
  dayMs, preferenceJoin, retentionClause, retentionColumns, retentionMode, retentionScore, setRetentionPreference,
  type RetentionRow,
} from '../ledger/retention.ts';
import { error } from './routes.ts';
import type { CognitiveApiOptions, StudioApiRequest, StudioApiResponse } from './types.ts';

const headers = { 'Cache-Control': 'no-store' };
const pageSize = 20;
const filters = ['all', 'idle', 'expiring', 'manual', 'protected'] as const;
type Filter = typeof filters[number];
type Counts = Record<Filter, number>;
type Row = RetentionRow & { label: string; truncated: number };
const columns = `${retentionColumns}, substr(a.content,1,640) AS label, length(a.content)>640 AS truncated`;
const from = `FROM atoms a ${preferenceJoin}`;

function present(scopeKey: ScopeKey, row: Row, now: number) {
  const { meta, preference, truncated, ...fields } = row;
  const { revision, ...score } = retentionScore(scopeKey, row, now);
  const version = createHash('sha256').update(JSON.stringify([scopeKey, fields, meta, preference, revision])).digest('hex');
  return { scopeKey, ...fields, truncated: !!truncated, ...score, version };
}

function list(options: CognitiveApiOptions, scopeKey: ScopeKey, query: NonNullable<StudioApiRequest['query']>): StudioApiResponse {
  const { page = '1', filter = 'all', q = '' } = query;
  if (Object.keys(query).some(key => !['scopeKey', 'page', 'filter', 'q'].includes(key))
    || typeof page !== 'string' || !/^[1-9]\d{0,5}$/.test(page) || !filters.some(k => k === filter)
    || typeof q !== 'string' || q.length > 160 || q.includes('\0')) return error(400, '留存筛选或分页无效');
  const { db, cognitive } = options;
  if (!cognitive) return error(503, '记忆服务不可用');
  const term = q.trim();
  return db.transaction(() => {
    const now = Date.now();
    const clause = retentionClause(cognitive.privacy, scopeKey, now);
    const exactSeq = /^#\d+$/.test(term);
    const where = `${from} WHERE ${clause.sql}${exactSeq ? ' AND a.seq = ?' : term ? ' AND instr(lower(a.content),lower(?)) > 0' : ''}`;
    const params = [...clause.params, ...(term ? [exactSeq ? term.slice(1) : term] : [])];
    const conditions = {
      all: '1', idle: 'MAX(a.created_at, COALESCE(a.last_access_at, a.created_at)) <= ?',
      expiring: 'a.expires_at IS NOT NULL AND a.expires_at <= ?',
      manual: "json_extract(p.value, '$.mode') IN ('boost', 'lower')",
      protected: `json_extract(a.meta,'$.sourceTrust') IN ('admin_explicit','inbound_group','inbound_private')
        OR json_extract(a.meta,'$.openLoop.status')='open'
        OR (json_type(a.meta,'$.sourceTrust') IS NULL AND json_type(a.meta,'$.manual')='true' AND json_extract(a.meta,'$.source')='studio')`,
    };
    const idleBefore = now - 14 * dayMs;
    const expiryBy = now + 7 * dayMs;
    const counts = db.prepare<unknown[], Counts>(`SELECT ${filters.map(key =>
      `COUNT(*) FILTER (WHERE ${conditions[key]}) AS "${key}"`).join(', ')} ${where}`)
      .get(idleBefore, expiryBy, ...params)!;
    const selected = filter as Filter;
    const total = counts[selected];
    const order = selected === 'expiring' ? 'a.expires_at ASC, ' : selected === 'idle'
      ? 'MAX(a.created_at, COALESCE(a.last_access_at, a.created_at)) ASC, ' : selected === 'manual' ? 'p.updated_at DESC, ' : '';
    const rows = db.prepare<unknown[], Row>(`SELECT ${columns} ${where} AND (${conditions[selected]})
      ORDER BY ${order} a.seq DESC LIMIT ? OFFSET ?`)
      .all(...params, ...(selected === 'idle' ? [idleBefore] : selected === 'expiring' ? [expiryBy] : []), pageSize, (Number(page) - 1) * pageSize);
    return { status: 200, headers, body: { scopeKey, counts, total, page: Number(page), pageSize, generatedAt: now,
      items: rows.map(row => present(scopeKey, row, now)) } };
  })();
}

/** Changes affect only the ranking of this exact eligible atom. No core text, evidence, expiry,
 * activity counters, authorization or vector index changes are made by this control. */
export function retention(options: CognitiveApiOptions, request: StudioApiRequest): StudioApiResponse {
  const { db, cognitive } = options;
  if (!cognitive) return error(503, '记忆服务不可用');
  if (request.method !== 'GET' && request.method !== 'PUT') return error(405, '不支持的留存操作');
  const writing = request.method === 'PUT';
  const raw = writing ? request.body?.scopeKey : request.query?.scopeKey;
  const scope = parseScopeKey(raw);
  if (!scope || scope.network === 'persona' || typeof raw !== 'string' || raw.length > 512) return error(400, '请选择具体的共享对话空间');
  const scopeKey = raw as ScopeKey;
  try {
    if (!writing) return list(options, scopeKey, request.query ?? {});
    const body = request.body ?? {};
    const { atomId, mode, version } = body;
    if (Object.keys(request.query ?? {}).length || Object.keys(body).some(key => !['scopeKey', 'atomId', 'mode', 'version', 'confirm'].includes(key))
      || typeof atomId !== 'string' || !atomId.trim() || atomId.length > 512 || atomId.includes('\0')
      || typeof version !== 'string' || !/^[a-f\d]{64}$/.test(version) || !retentionMode(mode) || body.confirm !== true) {
      return error(400, '请先核对留存记录与操作');
    }
    return db.transaction(() => {
      if (cognitive.longTermMode !== 'full') return error(403, '仅在读写与学习模式下可调整留存');
      const now = Date.now();
      const clause = retentionClause(cognitive.privacy, scopeKey, now);
      const row = db.prepare<unknown[], Row>(`SELECT ${columns} ${from} WHERE a.id = ? AND ${clause.sql}`)
        .get(atomId, ...clause.params);
      if (!row) return error(404, '该事实已不可用，请刷新留存清单');
      const current = present(scopeKey, row, now);
      if (current.version !== version || current.mode === mode) return error(409, '记录已变化，请重新核对');
      if (mode === 'lower' && current.protectedReason) return error(403, '高可信或待跟进记录不能手动降低优先级');
      setRetentionPreference(db, scopeKey, row, mode, now);
      return { status: 200, headers, body: { ok: true, scopeKey, atomId, mode } };
    }).immediate();
  } catch {
    return error(503, '无法校验留存状态，请核对账本后重试');
  }
}
