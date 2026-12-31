import type { StorageService } from '#kenshio/sdk';
import type { ServiceId } from './budget.ts';
import { callsSince, costSince, successCallsSince, summarizeUsage, type UsageSummary } from './budget.ts';
import type { SearchAttempt } from './router.ts';

/** 搜索/抓取调用日志（SQLite）。用于面板用量、花费估算、失败排查与上限判断。 */
export interface ResearchCallRow {
  id: number;
  ts: number;
  tool: string;
  service: string;
  ok: boolean;
  status: string;
  query: string;
  ms: number;
  cost: number;
  results: number;
  error: string;
  firstTitle: string;
  firstUrl: string;
  attempts: SearchAttempt[];
}

export interface RecordCallInput {
  tool: string;
  service: ServiceId | string;
  status: string;
  query?: string;
  ms: number;
  cost: number;
  results?: number;
  error?: string;
  firstTitle?: string;
  firstUrl?: string;
  attempts?: SearchAttempt[];
}

export interface CallQuery {
  limit?: number;
  offset?: number;
  service?: string;
  tool?: string;
  status?: string;
  q?: string;
  okOnly?: boolean;
}

const MAX_ROWS = 50_000;

export class CallLedger {
  private readonly db: StorageService['db'];
  private readonly retentionDays: number;

  constructor(db: StorageService['db'], retentionDays = 14) {
    this.db = db;
    this.retentionDays = Math.max(1, Math.min(90, Number(retentionDays) || 14));
    this.db.exec(`CREATE TABLE IF NOT EXISTS ext_research_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      tool TEXT NOT NULL,
      service TEXT NOT NULL,
      ok INTEGER NOT NULL,
      status TEXT NOT NULL,
      query TEXT,
      ms INTEGER NOT NULL DEFAULT 0,
      cost REAL NOT NULL DEFAULT 0,
      results INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      first_title TEXT,
      first_url TEXT,
      attempts TEXT
    )`);
    // 无版本标记：先只读校验当前日志列，结构不符时不得补列或创建索引。
    this.db.prepare(`SELECT id, ts, tool, service, ok, status, query, ms, cost, results,
      error, first_title, first_url, attempts FROM ext_research_calls LIMIT 0`).all();
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_ext_research_calls_ts ON ext_research_calls(ts)');
  }

  record(input: RecordCallInput): void {
    try {
      this.db
        .prepare(`INSERT INTO ext_research_calls (ts, tool, service, ok, status, query, ms, cost, results, error, first_title, first_url, attempts)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          Date.now(),
          String(input.tool).slice(0, 40),
          String(input.service).slice(0, 40),
          String(input.status) === 'ok' ? 1 : 0,
          String(input.status).slice(0, 20),
          String(input.query ?? '').slice(0, 300),
          Math.max(0, Math.round(input.ms)),
          Math.max(0, Number(input.cost) || 0),
          Math.max(0, Math.round(Number(input.results) || 0)),
          String(input.error ?? '').slice(0, 500),
          String(input.firstTitle ?? '').slice(0, 200),
          String(input.firstUrl ?? '').slice(0, 500),
          serializeAttempts(input.attempts),
        );
    } catch {
      /* 日志写失败不影响搜索主链路 */
    }
  }

  private readonly where = (query: CallQuery, since = 0): { sql: string; params: unknown[] } => {
    const parts: string[] = [];
    const params: unknown[] = [];
    if (since > 0) { parts.push('ts >= ?'); params.push(since); }
    if (query.service) { parts.push('service = ?'); params.push(query.service); }
    if (query.tool) { parts.push('tool = ?'); params.push(query.tool); }
    if (query.status) { parts.push('status = ?'); params.push(query.status); }
    if (query.okOnly) parts.push('ok = 1');
    if (query.q) {
      const escaped = query.q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      parts.push("(query LIKE ? ESCAPE '\\' OR error LIKE ? ESCAPE '\\')");
      params.push(`%${escaped}%`, `%${escaped}%`);
    }
    return { sql: parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : '', params };
  };

  list(query: CallQuery = {}): { total: number; items: ResearchCallRow[] } {
    const limit = Math.max(1, Math.min(200, Number(query.limit) || 20));
    const offset = Math.max(0, Number(query.offset) || 0);
    const { sql: clause, params } = this.where(query);
    try {
      const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM ext_research_calls ${clause}`).get(...params) as { c: number }).c;
      const rows = this.db
        .prepare(`SELECT * FROM ext_research_calls ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`)
        .all(...params, limit, offset) as Array<Record<string, unknown>>;
      return { total, items: rows.map(rowShape) };
    } catch {
      return { total: 0, items: [] };
    }
  }

  recent(limit = 5): ResearchCallRow[] {
    return this.list({ limit }).items;
  }

  listForExport(limit = 5_000): ResearchCallRow[] {
    const safeLimit = Math.max(1, Math.min(5_000, Number(limit) || 5_000));
    try {
      const rows = this.db
        .prepare('SELECT * FROM ext_research_calls ORDER BY id DESC LIMIT ?')
        .all(safeLimit) as Array<Record<string, unknown>>;
      return rows.map(rowShape);
    } catch {
      return [];
    }
  }

  summary(days = 30): UsageSummary {
    return summarizeUsage(this.db, days);
  }

  costSince(since: number, service?: ServiceId | string): number {
    return costSince(this.db, since, service);
  }

  callsSince(since: number, service?: ServiceId | string): number {
    return callsSince(this.db, since, service);
  }

  successCallsSince(since: number): number {
    return successCallsSince(this.db, since);
  }

  prune(now = Date.now()): number {
    try {
      const cutoff = now - this.retentionDays * 24 * 60 * 60_000;
      const deleted = this.db.prepare('DELETE FROM ext_research_calls WHERE ts < ?').run(cutoff).changes;
      this.db.prepare(`DELETE FROM ext_research_calls WHERE id NOT IN (SELECT id FROM ext_research_calls ORDER BY id DESC LIMIT ${MAX_ROWS})`).run();
      return deleted;
    } catch {
      return 0;
    }
  }

  clear(): number {
    try {
      return this.db.prepare('DELETE FROM ext_research_calls').run().changes;
    } catch {
      return 0;
    }
  }
}

function rowShape(row: Record<string, unknown>): ResearchCallRow {
  return {
    id: Number(row.id),
    ts: Number(row.ts),
    tool: String(row.tool ?? ''),
    service: String(row.service ?? ''),
    ok: Number(row.ok) === 1,
    status: String(row.status ?? ''),
    query: String(row.query ?? ''),
    ms: Number(row.ms) || 0,
    cost: Number(row.cost) || 0,
    results: Number(row.results) || 0,
    error: String(row.error ?? ''),
    firstTitle: String(row.first_title ?? ''),
    firstUrl: String(row.first_url ?? ''),
    attempts: parseAttempts(row.attempts),
  };
}

function serializeAttempts(attempts: SearchAttempt[] | undefined): string {
  if (!Array.isArray(attempts) || attempts.length === 0) return '';
  return JSON.stringify(attempts.slice(0, 20).map((item) => ({
    service: String(item.service).slice(0, 40),
    status: String(item.status).slice(0, 20),
    ...(item.message ? { message: String(item.message).slice(0, 300) } : {}),
  })));
}

function parseAttempts(raw: unknown): SearchAttempt[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is SearchAttempt => Boolean(item) && typeof item === 'object'
      && typeof (item as SearchAttempt).service === 'string'
      && typeof (item as SearchAttempt).status === 'string');
  } catch {
    return [];
  }
}
