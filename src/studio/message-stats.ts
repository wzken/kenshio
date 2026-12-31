import type { Database, Statement } from 'better-sqlite3';
import type { PrivacyWall, ScopeKey } from '../contracts.ts';
import { parseScopeKey } from '../ledger/privacy.ts';
import { conversationColumns } from '../ledger/conversation-index.ts';
import { error, viewerFor } from './routes.ts';
import type { StudioApiResponse } from './types.ts';

const HOUR = 3_600_000;
const windows = new Map([
  ['1h', { hours: 1, step: 300_000 }], ['24h', { hours: 24, step: HOUR }],
  ['3d', { hours: 72, step: 3 * HOUR }], ['7d', { hours: 168, step: 6 * HOUR }],
  ['30d', { hours: 720, step: 24 * HOUR }],
]);
type Partition = { scopeKey: ScopeKey; personaId: string | null };
type Bucket = { bucket: number; adapter: string | null; count: number };

/** Only aggregate persisted inbound speech. Never infer messages from token usage or turns. */
export function messageStats(db: Database, privacy: PrivacyWall, range: string, now = Date.now()): StudioApiResponse {
  const window = windows.get(range);
  if (!window) return error(400, '时间范围无效');
  const { hours, step } = window;
  const start = hours === 1 ? now - HOUR : Math.floor(now / HOUR) * HOUR - (hours - 1) * HOUR;
  const trend = Array.from({ length: hours * HOUR / step }, (_, index) => ({ start: start + index * step, count: 0 }));
  const byPlatform = new Map<string, number>();
  const columns = conversationColumns('a.');
  const read = db.transaction(() => {
    // As in the conversation explorer, discover keys only. Resolve the actual
    // wall for each exact scope/persona before any message contributes to totals.
    const partitions = db.prepare<[], Partition>('SELECT scope_key AS scopeKey, persona_id AS personaId FROM conversation_revisions');
    const statements = new Map<string, Statement<unknown[], Bucket>>();
    for (const { scopeKey, personaId } of partitions.iterate()) {
      const parsed = parseScopeKey(scopeKey);
      if (!parsed || parsed.network === 'persona') continue;
      const wall = privacy.clause(viewerFor(scopeKey), 'a', {
        personaContext: personaId === null ? undefined : { personaId, memoryMode: 'persona' },
      });
      const statement = statements.get(wall.sql) ?? db.prepare<unknown[], Bucket>(`
        SELECT CAST((a.created_at - ?) / ? AS INTEGER) AS bucket, a.adapter_id AS adapter, COUNT(*) AS count
        FROM atoms a INDEXED BY idx_atoms_conversations
        WHERE a.scope_key = CAST(? AS TEXT) AND a.persona_id IS CAST(? AS TEXT) AND ${columns.eligible}
          AND a.created_at BETWEEN ? AND ? AND a.author_id IS NOT NULL AND a.author_id <> ''
          AND CASE WHEN json_valid(a.meta) THEN json_extract(a.meta,'$.origin')='inbound'
            AND json_extract(a.meta,'$.source') IS NULL END
          AND (${wall.sql}) GROUP BY bucket, a.adapter_id`);
      statements.set(wall.sql, statement);
      for (const row of statement.all(start, step, scopeKey, personaId, start, now, ...wall.params)) {
        // The exact right endpoint of a rolling hour belongs to the final bucket.
        trend[Math.min(row.bucket, trend.length - 1)]!.count += row.count;
        const id = row.adapter && /^[\w.:@-]{1,160}$/.test(row.adapter) ? row.adapter : 'unknown';
        byPlatform.set(id, (byPlatform.get(id) ?? 0) + row.count);
      }
    }
  });
  try { read(); } catch { return error(503, '读取消息统计失败，请稍后刷新'); }
  const platforms = [...byPlatform].map(([platform, count]) => ({ platform, count }))
    .sort((a, b) => b.count - a.count || a.platform.localeCompare(b.platform));
  return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: { range, platforms, trend } };
}
