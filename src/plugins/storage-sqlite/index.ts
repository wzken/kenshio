import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { assertLedgerLayout } from '../../ledger/schema.ts';
import {
  Context,
  Service,
  type PluginCache,
  type PluginConfigSchema,
  type StorageService,
  type UnifiedMessageEvent,
} from '../../contracts.ts';
import {
  assertValidOwner,
  createPluginCache,
  pruneDirectoriesByMaxMb,
  pruneExpiredPluginCache,
} from './plugin-cache.ts';
import { buildPrivacyClause } from './privacy.ts';
import { buildFtsMatchQuery, rrfFuse, segmentText } from './segmenter.ts';
import { openCompatDatabase } from './sqlite-driver.ts';

export const name = 'storage-sqlite';
export const inject: string[] = [];

export const schema: PluginConfigSchema = {
  title: 'SQLite 统一存储与向量检索',
  fields: {
    dbPath: {
      type: 'string',
      label: '数据库文件路径（留空使用 data/memory.db）',
      default: '',
      requiresRestart: true,
      advanced: true,
    },
    memberAliasTtlDays: {
      type: 'number',
      label: '群成员身份兜底有效期（天）',
      default: 30,
      slider: { min: 0, max: 365, step: 1 },
      requiresRestart: true,
      advanced: true,
      help: '0 表示不启用；退群事件缺失时用于避免永久保留群记忆访问权限。',
    },
  },
};

export interface StorageSqliteConfig {
  dataDir?: string;
  dbPath?: string;
  /**
   * 群成员身份兜底有效期（天，默认 30；0 表示不启用）。
   * 退群事件在 bot 离线时可能永久丢失，超过该时长未再活跃的成员不再获得
   * 该群 group_shared 记忆的私聊召回权限。
   */
  memberAliasTtlDays?: number;
}

const SAFE_TABLE_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const BUSY_TIMEOUT_MS = 15_000;

export type SqliteFailureKind = 'busy' | 'locked' | 'corrupt' | 'notadb' | 'other';

function sqliteErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const record = error as { code?: unknown; errcode?: unknown; errno?: unknown };
  const raw = record.code ?? record.errcode ?? record.errno;
  return raw === undefined || raw === null ? '' : String(raw).toUpperCase();
}

function sqliteErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 把 better-sqlite3 / node:sqlite 的错误归一成可分流类型。 */
export function classifySqliteFailure(error: unknown): SqliteFailureKind {
  const code = sqliteErrorCode(error);
  const message = sqliteErrorMessage(error);
  if (
    code.includes('SQLITE_BUSY') ||
    code === '5' ||
    code.includes('ERR_SQLITE_BUSY') ||
    /database is locked|database is busy/i.test(message)
  ) {
    return 'busy';
  }
  if (
    code.includes('SQLITE_LOCKED') ||
    code === '6' ||
    code.includes('ERR_SQLITE_LOCKED') ||
    /database table is locked/i.test(message)
  ) {
    return 'locked';
  }
  if (
    code.includes('SQLITE_CORRUPT') ||
    code === '11' ||
    /database disk image is malformed|malformed database/i.test(message)
  ) {
    return 'corrupt';
  }
  if (
    code.includes('SQLITE_NOTADB') ||
    code === '26' ||
    /file is not a database|file is encrypted or is not a database/i.test(message)
  ) {
    return 'notadb';
  }
  return 'other';
}

function hasTable(db: Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name);
}

function schemaState(db: Database, owner: string, version: number, tables: readonly string[]): 'new' | 'current' {
  const marker = db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key=?').get(`schema_ver:${owner}`);
  const present = tables.filter(table => hasTable(db, table)).length;
  if (!marker && !present) return 'new';
  if (marker?.value !== String(version) || present !== tables.length) {
    throw new Error(`Unsupported or incomplete schema for ${owner}; expected version ${version} and all ${tables.length} tables`);
  }
  return 'current';
}

function assertColumns(db: Database, table: string, names: string): void {
  const fields = new Set(db.prepare<[string], { name: string }>('SELECT name FROM pragma_table_info(?)').all(table).map(c => c.name));
  const required = names.split(' ');
  if (fields.size !== required.length || required.some(key => !fields.has(key))) throw new Error(`Invalid SQLite schema: ${table}`);
}

// Validate existing bundled tables before WAL or any plugin writes. Optional
// plugins with neither tables nor a schema marker need not be installed.
const usageColumns = 'model_uid session_id caller_id prompt_tokens cached_tokens completion_tokens latency_ms ttft_ms ttft_calls bot_id calls attempts failures attempt_ms timed_attempts first_ms first_samples';
const bundledLayouts: readonly [string, number, Record<string, string>][] = [
  ['ext-knowledge-base', 4, {
    kb_bases: 'id name scope_key visibility created_at description chunk_size chunk_overlap top_k bot_id persona_id',
    kb_docs: 'id base_id title source created_at content_hash revision updated_at',
    kb_chunks: 'id base_id doc_id scope_key visibility content vec_status created_at chunk_index page_number',
    fts_kb: 'content_seg',
  }],
  ['ext-observability', 7, {
    usage_metrics: `hour_bucket ${usageColumns}`, obs_recent_usage: `ts ${usageColumns}`,
    obs_trace_metrics: 'hour_bucket intercepted llm_traces', obs_traces: 'seq ts payload',
    obs_tool_stats: 'tool_name mount_count uncached_tokens', obs_error_metrics: 'hour_bucket errors total',
    obs_recent_requests: 'ts intercepted degraded',
  }],
  ['ext-cron', 2, {
    ext_cron_jobs: 'id name cron run_at next_run_at action payload tool_args_json target_platform target_session_id chat_type network model_json enabled created_at last_run_at last_minute_key creator_id creator_is_admin origin claiming updated_at workflow_json',
    ext_cron_runs: 'id job_id job_name ts ok detail', ext_cron_events: 'job_id fingerprint ts',
  }],
];

export function inspectOpenedDatabase(db: Database): 'new' | 'current' {
  if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()) return 'new';
  assertLedgerLayout(db);
  assertColumns(db, 'meta', 'key value');
  assertColumns(db, 'plugin_cache', 'owner key value_json expires_at');
  if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='index' AND tbl_name='plugin_cache' AND name='idx_plugin_cache_expires'").get()) {
    throw new Error('Incomplete SQLite schema: plugin_cache');
  }
  for (const [owner, version, columns] of bundledLayouts) {
    if (schemaState(db, owner, version, Object.keys(columns)) === 'current') {
      for (const [table, names] of Object.entries(columns)) assertColumns(db, table, names);
    }
  }
  if (hasTable(db, 'ext_research_calls')) assertColumns(db, 'ext_research_calls', 'id ts tool service ok status query ms cost results error first_title first_url attempts');
  return 'current';
}

function openHealthyDatabase(dbPath: string) {
  let opened: ReturnType<typeof openCompatDatabase> | undefined;
  try {
    opened = openCompatDatabase(dbPath);
    opened.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    return { ...opened, layout: inspectOpenedDatabase(opened.db) };
  } catch (error) {
    try { opened?.db.close(); } catch { /* preserve the original failure */ }
    const kind = classifySqliteFailure(error);
    if (kind === 'busy' || kind === 'locked') throw new Error(`SQLite database is ${kind}`, { cause: error });
    throw error;
  }
}

export class StorageSqliteService extends Service implements StorageService {
  readonly db: Database;
  readonly driver: 'better-sqlite3' | 'node:sqlite';
  readonly driverFallbackReason?: string;
  readonly dataDir: string;
  readonly vecAvailable: boolean;
  private readonly caches = new Map<string, PluginCache>();
  private readonly memberAliasTtlMs: number;
  private closed = false;

  constructor(ctx: Context, config: StorageSqliteConfig) {
    super(ctx, 'storage');
    this.dataDir = config.dataDir ?? path.resolve('data');
    const ttlDays = Number(config.memberAliasTtlDays ?? 30);
    this.memberAliasTtlMs = Number.isFinite(ttlDays) && ttlDays > 0 ? Math.floor(ttlDays * 86_400_000) : 0;
    const dbPath = config.dbPath ?? path.join(this.dataDir, 'memory.db');

    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    const opened = openHealthyDatabase(dbPath);
    this.db = opened.db;
    this.driver = opened.driver;
    this.driverFallbackReason = opened.fallbackReason;
    if (dbPath !== ':memory:') {
      this.db.pragma('journal_mode = WAL');
    }
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    // 外部工具（备份脚本、并行的维护任务）同时写库时避免瞬时 SQLITE_BUSY
    this.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    // 2GB 容器优先控 RSS：页缓存约 8MiB、禁用 mmap，临时表只在内存中存在。
    this.db.pragma('cache_size = -8000');
    this.db.pragma('mmap_size = 0');
    this.db.pragma('temp_store = MEMORY');

    let vecOk = false;
    if (opened.extensionsAllowed) {
      try {
        sqliteVec.load(this.db);
        vecOk = true;
      } catch (err) {
        console.warn('[storage-sqlite] sqlite-vec load failed, falling back to FTS5 only:', err);
      }
    } else {
      console.warn(
        `[storage-sqlite] node:sqlite disables extension loading under --permission; using FTS5 fallback (better-sqlite3 unavailable: ${opened.fallbackReason ?? 'unknown'}).`,
      );
    }
    this.vecAvailable = vecOk;

    if (opened.layout === 'new') this.db.transaction(() => this.initCoreTables()).immediate();

    ctx.on('bot/before-shutdown', async () => {
      if (!this.closed) {
        try {
          this.db.pragma('wal_checkpoint(TRUNCATE)');
          this.db.pragma('optimize');
        } catch {
          // ignore on :memory:
        }
      }
    });

    ctx.effect(() => () => {
      this.close();
    });
  }

  private initCoreTables(): void {
    this.db.exec(`
      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE plugin_cache (
        owner TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        expires_at INTEGER,
        PRIMARY KEY (owner, key)
      );
      CREATE INDEX idx_plugin_cache_expires ON plugin_cache (expires_at);
    `);
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }

  ensureSchema(owner: string, version: number, tables: readonly string[], ddl: readonly string[]): void {
    assertValidOwner(owner);
    if (!Number.isSafeInteger(version) || version < 1 || !tables.length || new Set(tables).size !== tables.length
      || tables.some(table => !SAFE_TABLE_RE.test(table))) throw new Error(`Invalid schema declaration: ${owner}`);
    this.db.transaction(() => {
      if (schemaState(this.db, owner, version, tables) === 'current') return;
      for (const statement of ddl) {
        if (!/^\s*CREATE\s+(?:(?:VIRTUAL\s+)?TABLE|(?:UNIQUE\s+)?INDEX)\s+[^;]+;?\s*$/i.test(statement)) {
          throw new Error(`Expected one CREATE statement for ${owner}`);
        }
        this.db.exec(statement);
      }
      if (!tables.every(table => hasTable(this.db, table))) throw new Error(`Incomplete schema for ${owner}`);
      this.setMeta(`schema_ver:${owner}`, String(version));
    }).immediate();
  }

  cache(owner: string): PluginCache {
    const valid = assertValidOwner(owner);
    let existing = this.caches.get(valid);
    if (!existing) {
      existing = createPluginCache(this.db, this.dataDir, valid);
      this.caches.set(valid, existing);
    }
    return existing;
  }

  pluginDataDir(owner: string): string {
    const valid = assertValidOwner(owner);
    const dir = path.resolve(this.dataDir, 'plugin-data', valid);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  segment(text: string): string {
    return segmentText(text);
  }

  privacyClause(event: UnifiedMessageEvent, alias?: string): { sql: string; params: unknown[] } {
    return buildPrivacyClause(this.db, event, alias, { memberAliasTtlMs: this.memberAliasTtlMs });
  }

  createVectorTable(tableName: string, dim: number, type: 'float' | 'int8'): void {
    if (!SAFE_TABLE_RE.test(tableName)) {
      throw new Error(`Invalid vector table name "${tableName}"`);
    }
    const safeDim = Math.floor(dim);
    if (!Number.isFinite(safeDim) || safeDim <= 0) {
      throw new Error(`Invalid vector dimension: ${dim}`);
    }
    if (!this.vecAvailable) {
      throw new Error('sqlite-vec extension is not available');
    }
    const colType = type === 'int8' ? `int8[${safeDim}]` : `float[${safeDim}]`;
    this.db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${tableName} USING vec0(embedding ${colType} distance_metric=cosine)`,
    );
  }

  pruneExpiredCache(): number {
    return pruneExpiredPluginCache(this.db);
  }

  pruneTurnTraces(cutoffMs: number, batchLimit: number): number {
    if (!Number.isFinite(cutoffMs) || !Number.isSafeInteger(batchLimit) || batchLimit < 1 || batchLimit > 1000) {
      throw new Error('Invalid turn trace pruning bounds');
    }
    return this.db.prepare(`
      DELETE FROM turn_traces WHERE rowid IN (
        SELECT rowid FROM turn_traces WHERE started_at < ? AND finished_at > 0 AND outcome != 'running'
        ORDER BY started_at LIMIT ?
      )
    `).run(cutoffMs, batchLimit).changes;
  }

  pruneCacheStorage(maxMb: number): number {
    return pruneDirectoriesByMaxMb(
      [path.join(this.dataDir, 'cache'), path.join(this.dataDir, 'media-cache')],
      maxMb,
    );
  }

  /**
   * 工作区 GC：只删除 `data/workspaces/<scopeHash>/` 内超过 maxAgeMs 未修改/未访问的普通文件，
   * 再自底向上移除空目录。符号链接一律跳过，永远不会越出 workspaces 根目录。
   */
  pruneWorkspaces(maxAgeMs: number): number {
    const root = path.resolve(this.dataDir, 'workspaces');
    const cutoff = Date.now() - Math.max(0, Math.floor(maxAgeMs));
    let removed = 0;
    const walk = (dir: string, depth: number): void => {
      if (depth > 8) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          walk(abs, depth + 1);
          try {
            if (fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
          } catch {
            /* 非空或并发：保留 */
          }
          continue;
        }
        if (!entry.isFile()) continue;
        try {
          const stat = fs.statSync(abs);
          const last = Math.max(stat.mtimeMs, stat.atimeMs);
          if (last < cutoff) {
            fs.rmSync(abs, { force: true });
            removed += 1;
          }
        } catch {
          /* 并发删除：忽略 */
        }
      }
    };
    walk(root, 0);
    return removed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.caches.clear();
    try {
      this.db.pragma('optimize');
    } catch {
      // ignore: 已关闭或内存库
    }
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}

export { buildFtsMatchQuery, rrfFuse, segmentText };

export function apply(ctx: Context, config: StorageSqliteConfig = {}): void {
  new StorageSqliteService(ctx, config);
}
