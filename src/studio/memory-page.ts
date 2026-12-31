import type { Database } from 'better-sqlite3';
import type { PrivacyClause } from '../contracts.ts';
import { error } from './routes.ts';
import type { StudioApiResponse } from './types.ts';

const sorts = {
  newest: 'a.created_at DESC, a.seq DESC',
  oldest: 'a.created_at ASC, a.seq ASC',
  access: 'a.access_count DESC, a.created_at DESC, a.seq DESC',
};
const kindSql = `CASE WHEN a.kind = 'claim' AND CASE WHEN json_valid(a.meta)
  THEN json_type(a.meta, '$.entityAnchor') = 'true' END THEN 'entity' ELSE a.kind END`;

function integer(raw: string | undefined, fallback: number) {
  if (raw === undefined) return fallback;
  return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : NaN;
}

/** Called in the same read transaction as the scope, visibility and partition checks. */
export function memoryPage(
  db: Database,
  query: Record<string, string | undefined>,
  now: number,
  visible: PrivacyClause,
  hasEdge: PrivacyClause,
  present: (row: Record<string, unknown>) => unknown,
): StudioApiResponse {
  const { kind, status = 'active', sort = 'newest' } = query;
  const page = integer(query.page, 1);
  const pageSize = integer(query.pageSize, 30);
  const from = integer(query.from, 0);
  const to = integer(query.to, Number.MAX_SAFE_INTEGER);
  const q = query.q?.trim() ?? '';
  const counts = { claim: 0, entity: 0, utterance: 0, directive: 0 };
  if (!(page >= 1 && page <= 1_000_000 && pageSize >= 1 && pageSize <= 100 && from < to)
    || (kind !== undefined && !Object.hasOwn(counts, kind)) || !Object.hasOwn(sorts, sort)
    || !['active', 'inactive', 'all'].includes(status) || q.length > 200 || q.includes('\0')) {
    return error(400, '记忆筛选、时间或分页参数无效');
  }
  const conditions = [visible.sql];
  const params = [...visible.params];
  if (status !== 'all') {
    conditions.push(`${status === 'inactive' ? 'NOT ' : ''}(a.is_active=1 AND (a.expires_at IS NULL OR a.expires_at>?))`);
    params.push(now);
  }
  if (query.from !== undefined) { conditions.push('a.created_at>=?'); params.push(from); }
  if (query.to !== undefined) { conditions.push('a.created_at<?'); params.push(to); }
  if (q) {
    // Literal substring search: user text, including '%' and '_', is never a SQL pattern.
    const fields = ['a.content', 'a.subject_key', 'a.author_name', 'a.author_id', 'a.id'];
    conditions.push(`(${fields.map(field => `instr(lower(${field}),lower(?))>0`).join(' OR ')} OR a.seq=?)`);
    params.push(...fields.map(() => q), /^#?\d+$/.test(q) ? q.replace(/^#/, '') : '-1');
  }
  const where = conditions.join(' AND ');
  const groups = db.prepare<unknown[], { bucket: keyof typeof counts; count: number }>(
    `SELECT ${kindSql} AS bucket, COUNT(*) AS count FROM atoms a WHERE ${where} GROUP BY bucket`,
  ).all(...params);
  for (const group of groups) counts[group.bucket] = group.count;
  const total = kind === undefined ? Object.values(counts).reduce((n, count) => n + count, 0) : counts[kind as keyof typeof counts];
  const offset = (page - 1) * pageSize;
  if (offset >= total) return { status: 200, body: { nodes: [], total, counts } };
  const rows = db.prepare<unknown[], Record<string, unknown>>(`
    SELECT a.*, ${hasEdge.sql} AS has_edge FROM atoms a
    WHERE ${where}${kind === undefined ? '' : ` AND ${kindSql}=?`}
    ORDER BY ${sorts[sort as keyof typeof sorts]} LIMIT ? OFFSET ?`)
    .all(...hasEdge.params, ...params, ...(kind === undefined ? [] : [kind]), pageSize, offset);
  return { status: 200, body: { nodes: rows.map(present), total, counts } };
}
