import type { Database } from 'better-sqlite3';
import { memoryStages, validCostModel, type MemoryCostDay, type MemoryUsage } from '../shared/memory-cost.ts';

const dayMs = 86_400_000;
const maxRows = 128;
const dayKey = (instant: number) => new Date(instant).toISOString().slice(0, 10);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000_000;
type Bucket = Omit<MemoryCostDay, 'budgetTokens'>;
type Event = { success: boolean } | Pick<MemoryUsage, 'model' | 'stage' | 'input' | 'cached' | 'output'>;

function readers(db: Database) {
  return {
    daily: db.prepare<[string], Pick<Bucket, 'attempts' | 'failures' | 'invalid'>>(
      'SELECT attempts, failures, invalid FROM memory_usage_daily WHERE day=?'),
    // An empty model identifier denotes unmapped usage, never a missing or free price.
    stages: db.prepare<unknown[], MemoryUsage>(`SELECT stage, NULLIF(model_uid,'') AS model, reports,
      input_tokens AS input, cached_tokens AS cached, output_tokens AS output FROM memory_usage_stages
      WHERE day=? ORDER BY stage, model_uid LIMIT ?`),
  };
}
const lookups = new WeakMap<Database, ReturnType<typeof readers>>();

function readBucket(db: Database, day: string): Bucket | undefined {
  let read = lookups.get(db);
  if (!read) { read = readers(db); lookups.set(db, read); }
  const counters = read.daily.get(day);
  const usage = read.stages.all(day, maxRows + 1);
  if (!counters && !usage.length) return;
  if (!counters || !Object.values(counters).every(count) || counters.failures > counters.attempts || usage.length > maxRows) {
    throw new Error('Invalid memory usage bucket');
  }
  for (const row of usage) {
    if (!memoryStages.includes(row.stage) || (row.model !== null && !validCostModel(row.model))
      || ![row.reports, row.input, row.cached, row.output].every(count) || !row.reports || row.cached > row.input) {
      throw new Error('Invalid memory usage row');
    }
  }
  return { day, usage, ...counters };
}

export function readMemoryUsage(db: Database, day: string): Bucket {
  const current = db.inTransaction ? readBucket(db, day) : db.transaction(() => readBucket(db, day))();
  return current ?? { day, usage: [], attempts: 0, failures: 0, invalid: 0 };
}

/** One counter row and at most one stage row change per event. No prompt, session or actor identifiers. */
export function recordMemoryUsage(db: Database, event: Event, now: number) {
  const day = dayKey(now);
  db.transaction(() => {
    const current = readBucket(db, day);
    const { usage, attempts, failures, invalid } = current ?? { usage: [], attempts: 0, failures: 0, invalid: 0 };
    let write: MemoryUsage | undefined;
    if (!('success' in event) && [event.input, event.cached, event.output].every(count) && event.cached <= event.input) {
      const model = validCostModel(event.model) ? event.model : null;
      const row = usage.find(r => r.model === model && r.stage === event.stage);
      if (row || usage.length < maxRows) {
        const reports = (row?.reports ?? 0) + 1, input = (row?.input ?? 0) + event.input;
        const cached = (row?.cached ?? 0) + event.cached, output = (row?.output ?? 0) + event.output;
        if ([reports, input, cached, output].every(count)) write = { stage: event.stage, model, reports, input, cached, output };
      }
    }
    const totals = [attempts + Number('success' in event), failures + Number('success' in event && !event.success),
      invalid + Number(!('success' in event) && !write)];
    if (!totals.every(count)) throw new Error('Invalid memory usage totals');
    db.prepare(`INSERT INTO memory_usage_daily(day, attempts, failures, invalid) VALUES (?,?,?,?)
      ON CONFLICT(day) DO UPDATE SET attempts=excluded.attempts,failures=excluded.failures,invalid=excluded.invalid`)
      .run(day, ...totals);
    if (write) db.prepare(`INSERT INTO memory_usage_stages(day,stage,model_uid,reports,input_tokens,cached_tokens,output_tokens)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(day,stage,model_uid) DO UPDATE SET reports=excluded.reports,
        input_tokens=excluded.input_tokens,cached_tokens=excluded.cached_tokens,output_tokens=excluded.output_tokens`)
      .run(day, write.stage, write.model ?? '', write.reports, write.input, write.cached, write.output);
    if (!current) {
      const floor = dayKey(now - 29 * dayMs);
      db.prepare('DELETE FROM memory_usage_stages WHERE day < ?').run(floor);
      db.prepare('DELETE FROM memory_usage_daily WHERE day < ?').run(floor);
    }
  }).immediate();
}
