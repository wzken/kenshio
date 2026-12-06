import type { Database } from 'better-sqlite3';
import { VEC_INDEX_COLD_TABLE, VEC_INDEX_TABLE } from './indexes.ts';

const BATCH = 64;
const INTERVAL_MS = 30_000;
const DORMANT_MS = 14 * 24 * 60 * 60_000;

export interface AccessLifecycleOptions {
  db: Database;
  now?: () => number;
  intervalMs?: number;
  log?: { warn(message: string, error?: unknown): void };
}

export function startAccessLifecycle({ db, now = Date.now, intervalMs = INTERVAL_MS, log }: AccessLifecycleOptions) {
  const pending = new Map<string, { count: number; at: number }>();
  let stopped = false;
  const hasVectors = () => db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)")
    .get(VEC_INDEX_TABLE, VEC_INDEX_COLD_TABLE) as { n: number };

  function moveVector(seq: number, from: string, to: string): boolean {
    const row = db.prepare(`SELECT embedding FROM ${from} WHERE rowid = CAST(? AS INTEGER)`)
      .get(seq) as { embedding: Uint8Array } | undefined;
    if (!row) return false;
    if (!db.prepare(`SELECT rowid FROM ${to} WHERE rowid = CAST(? AS INTEGER)`).get(seq)) {
      db.prepare(`INSERT INTO ${to}(rowid, embedding) VALUES (CAST(? AS INTEGER), ?)`).run(seq, row.embedding);
    }
    db.prepare(`DELETE FROM ${from} WHERE rowid = CAST(? AS INTEGER)`).run(seq);
    return true;
  }

  function flush(): boolean {
    const entries = [...pending.entries()].slice(0, BATCH);
    if (!entries.length) return true;
    try {
      const timestamp = now();
      const vectors = hasVectors().n === 2;
      db.transaction(() => {
        const reinforce = db.prepare(`UPDATE atoms SET access_count = access_count + ?,
          last_access_at = MAX(COALESCE(last_access_at, 0), ?) WHERE id = ? AND kind = 'claim'
          AND is_active = 1 AND (expires_at IS NULL OR expires_at > ?) RETURNING seq`);
        for (const [id, access] of entries) {
          const row = reinforce.get(access.count, access.at, id, timestamp) as { seq: number } | undefined;
          if (row && vectors) moveVector(row.seq, VEC_INDEX_COLD_TABLE, VEC_INDEX_TABLE);
        }
      })();
      for (const [id] of entries) pending.delete(id);
      return true;
    } catch (error) {
      log?.warn('记忆访问批量更新失败', error);
      return false;
    }
  }

  function runOnce(): number {
    if (stopped || !flush()) return 0;
    try {
      if (hasVectors().n !== 2) return 0;
      return db.transaction(() => {
        const rows = db.prepare(`SELECT a.seq FROM atoms a WHERE a.kind = 'claim' AND a.is_active = 1
          AND a.expires_at IS NULL AND COALESCE(a.last_access_at, a.created_at) <= ?
          AND EXISTS (SELECT 1 FROM ${VEC_INDEX_TABLE} v WHERE v.rowid = a.seq)
          ORDER BY COALESCE(a.last_access_at, a.created_at), a.seq LIMIT ?`)
          .all(now() - DORMANT_MS, BATCH) as { seq: number }[];
        let moved = 0;
        for (const { seq } of rows) {
          if (moveVector(seq, VEC_INDEX_TABLE, VEC_INDEX_COLD_TABLE)) moved += 1;
        }
        return moved;
      })();
    } catch (error) {
      log?.warn('记忆冷热分层失败', error);
      return 0;
    }
  }

  const timer = setInterval(runOnce, intervalMs);
  timer.unref();
  return {
    record(atomIds: readonly string[]): void {
      if (stopped) return;
      const timestamp = now();
      for (const id of new Set(atomIds)) {
        if (pending.size >= BATCH && !pending.has(id) && !flush()) return;
        const access = pending.get(id);
        pending.set(id, { count: (access?.count ?? 0) + 1, at: timestamp });
      }
    },
    runOnce,
    stop(): void {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      flush();
      pending.clear();
    },
  };
}
