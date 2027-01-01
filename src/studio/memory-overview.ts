import type { Database } from 'better-sqlite3';
import type { MemorySourceTrust, PrivacyWall, ScopeKey } from '../contracts.ts';
import { memoryDate, memoryDayBounds } from '../ledger/memory-time.ts';
import { parseScopeKey } from '../ledger/privacy.ts';
import { isMemorySourceTrust } from '../ledger/source-trust.ts';
import { error, viewerFor } from './routes.ts';
import type { StudioApiResponse } from './types.ts';

const DAY = 86_400_000;
const META = `CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END`;
const TOPIC = `COALESCE(json_type(${META}, '$.entityAnchor') = 'true', 0)`;
const KIND = `CASE WHEN a.kind = 'claim' AND ${TOPIC} THEN 'entity' ELSE a.kind END`;
const DUE = `CASE WHEN json_extract(${META}, '$.openLoop.status') = 'open'
  AND json_type(${META}, '$.openLoop.dueAt') IN ('real','integer')
  THEN json_extract(${META}, '$.openLoop.dueAt') END`;

type Bucket = 'utterance' | 'claim' | 'entity' | 'directive';
type SummaryRow = {
  bucket: Bucket; active: number; source: unknown; count: number;
  accessed: number; open: number; expiring: number;
};

// The list's date filters are local civil days, including the 23/25-hour days at DST transitions.
function calendar(days: number, timezone: string, now: number) {
  const today = Date.parse(`${memoryDate(now, timezone)}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => {
    const date = new Date(today - DAY * (days - i - 1)).toISOString().slice(0, 10);
    return { date, start: memoryDayBounds(date, timezone)[0], claim: 0, utterance: 0 };
  });
}

/** Read-only summary of the exact same shared partition and active records as the list. */
export function memoryOverview(
  db: Database, privacy: PrivacyWall, query: Record<string, string | undefined>, now: number,
): StudioApiResponse {
  const { scopeKey, days = '7', timezone = 'Asia/Shanghai' } = query;
  const scope = parseScopeKey(scopeKey);
  if (!scope || scope.network === 'persona' || query.personaId !== undefined) return error(400, '请选择有效的共享对话空间');
  if (days !== '7' && days !== '30') return error(400, '仅支持最近 7 天或 30 天');
  if (!timezone || timezone.length > 100) return error(400, '时区无效');
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { return error(400, '时区无效'); }

  const viewer = viewerFor(scopeKey as ScopeKey);
  const trend = calendar(Number(days), timezone, now);
  const cutoff = now + 7 * DAY;
  const read = db.transaction(() => {
    const wall = privacy.clause(viewer, 'a');
    const visible = `a.scope_key = ? AND a.persona_id IS NULL AND (${wall.sql})`;
    const params = [scopeKey, ...wall.params];
    const active = `a.is_active = 1 AND (a.expires_at IS NULL OR a.expires_at > ?)`;
    const grouping = db.prepare<unknown[], SummaryRow>(`
      SELECT ${KIND} AS bucket, (${active}) AS active,
        CASE WHEN a.kind = 'claim' THEN json_extract(${META}, '$.sourceTrust') END AS source,
        COUNT(*) AS count, SUM(a.access_count > 0) AS accessed,
        SUM(CASE WHEN a.kind = 'claim' THEN (${DUE}) IS NOT NULL ELSE 0 END) AS open,
        SUM(a.expires_at IS NOT NULL AND a.expires_at <= ?) AS expiring
      FROM atoms a WHERE ${visible} GROUP BY bucket, active, source
    `).all(now, cutoff, ...params);
    const counts = { claim: 0, entity: 0, utterance: 0, directive: 0 };
    const sources = new Map<MemorySourceTrust | null, number>();
    let inactive = 0, accessed = 0, open = 0, expiring = 0;
    for (const row of grouping) {
      if (!row.active) { inactive += row.count; continue; }
      counts[row.bucket] += row.count;
      if (row.bucket !== 'claim') continue;
      const key = isMemorySourceTrust(row.source) ? row.source : null;
      sources.set(key, (sources.get(key) ?? 0) + row.count);
      accessed += row.accessed;
      open += row.open;
      expiring += row.expiring;
    }

    // One bounded range scan. No date conversion or JavaScript callback per utterance.
    const boundaries = trend.slice(1).map((_, index) => `WHEN a.created_at < ? THEN ${index}`).join(' ');
    const daily = db.prepare<unknown[], { day: number; claim: number; utterance: number }>(`
      SELECT CASE ${boundaries} ELSE ${trend.length - 1} END AS day,
        SUM(a.kind = 'claim') AS claim, SUM(a.kind = 'utterance') AS utterance
      FROM atoms a WHERE ${visible} AND ${active} AND a.created_at BETWEEN ? AND ?
        AND (a.kind = 'utterance' OR (a.kind = 'claim' AND NOT ${TOPIC})) GROUP BY day
    `).all(...trend.slice(1).map(d => d.start), ...params, now, trend[0]!.start, now);
    for (const row of daily) {
      trend[row.day]!.claim = row.claim;
      trend[row.day]!.utterance = row.utterance;
    }

    const link = privacy.clause(viewer, 'l', { visibilityOnly: true });
    const other = privacy.clause(viewer, 'o');
    const edges = db.prepare<unknown[], { evidence: number; related: number }>(`
      SELECT COUNT(*) FILTER (WHERE l.relation = 'DERIVED_FROM') AS evidence,
             COUNT(*) FILTER (WHERE l.relation = 'RELATES') AS related
      FROM links l JOIN atoms a ON a.id = l.src_id JOIN atoms o ON o.id = l.dst_id
      WHERE l.scope_key = ? AND l.scope_key = a.scope_key AND l.scope_key = o.scope_key
        AND (${link.sql}) AND (${wall.sql}) AND (${other.sql})
        AND a.persona_id IS NULL AND o.persona_id IS NULL AND ${active}
        AND o.is_active = 1 AND (o.expires_at IS NULL OR o.expires_at > ?)
    `).get(scopeKey, ...link.params, ...wall.params, ...other.params, now, now);

    // Only expose short previews of active facts, never raw metadata, author IDs or utterances.
    const facts = `SELECT a.id, a.scope_key AS scopeKey, a.seq, substr(a.content, 1, 120) AS label,
      a.created_at AS createdAt, a.access_count AS accessCount, a.expires_at AS expiresAt, ${DUE} AS dueAt
      FROM atoms a WHERE ${visible} AND ${active} AND a.kind = 'claim' AND NOT ${TOPIC}`;
    const latest = db.prepare(`${facts} ORDER BY a.created_at DESC, a.seq DESC LIMIT 5`).all(...params, now);
    const popular = accessed ? db.prepare(`${facts} AND a.access_count > 0
      ORDER BY a.access_count DESC, a.created_at DESC, a.seq DESC LIMIT 5`).all(...params, now) : [];
    const upcoming = open || expiring ? db.prepare(`SELECT * FROM (${facts})
      WHERE dueAt IS NOT NULL OR expiresAt <= ?
      ORDER BY CASE WHEN dueAt IS NULL OR expiresAt < dueAt THEN expiresAt ELSE dueAt END, seq DESC LIMIT 5
    `).all(...params, now, cutoff) : [];
    return {
      scopeKey, days: Number(days), generatedAt: now, counts, inactive, trend, edges,
      accessed, open, expiring, latest, popular, upcoming,
      sources: Array.from(sources, ([source, count]) => ({ source, count })).sort((a, b) => b.count - a.count),
    };
  });
  try {
    return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: read() };
  } catch {
    return error(503, '读取记忆概览失败，请稍后刷新');
  }
}
