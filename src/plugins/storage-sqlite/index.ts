import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { LEDGER_SCHEMA_VERSION } from '../../ledger/schema.ts';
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

function readStoredSchemaVersion(db: Database): number | undefined {
  const versions: number[] = [];
  const tables = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('meta', 'ledger_meta')")
        .all() as Array<{ name: string }>
    ).map((row) => row.name),
  );
  if (tables.has('meta')) {
    const row = db
      .prepare("SELECT value FROM meta WHERE key = 'ledger_schema_version'")
      .get() as { value: string } | undefined;
    const parsed = Number(row?.value);
    if (Number.isFinite(parsed)) versions.push(parsed);
  }
  if (tables.has('ledger_meta')) {
    const row = db
      .prepare("SELECT value FROM ledger_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    const parsed = Number(row?.value);
    if (Number.isFinite(parsed)) versions.push(parsed);
  }
  return versions.length > 0 ? Math.max(...versions) : undefined;
}

function inspectOpenedDatabase(db: Database): void {
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  // 读取 sqlite_master 会真正触碰文件头：损坏/非数据库在此立刻暴露；
  // 高版本结构则必须在任何写入 PRAGMA（尤其 WAL 切换）之前拒绝。
  db.prepare('SELECT name FROM sqlite_master LIMIT 1').all();
  const version = readStoredSchemaVersion(db);
  if (version !== undefined && version > LEDGER_SCHEMA_VERSION) {
    throw new Error(
      `SQLite schema version ${version} is newer than supported version ${LEDGER_SCHEMA_VERSION}; refusing to open to avoid overwriting a newer database`,
    );
  }
}

function quarantineUnreadableDatabase(dbPath: string): string {
  const stamp = Date.now();
  let target = `${dbPath}.unreadable-${stamp}`;
  let counter = 0;
  while (fs.existsSync(target)) {
    counter += 1;
    target = `${dbPath}.unreadable-${stamp}-${counter}`;
  }
  for (const suffix of ['', '-wal', '-shm']) {
    const source = `${dbPath}${suffix}`;
    if (!fs.existsSync(source)) continue;
    fs.renameSync(source, `${target}${suffix}`);
  }
  return target;
}

interface OpenedCompat {
  opened: ReturnType<typeof openCompatDatabase>;
  recoveredFrom?: string;
}

function openHealthyDatabase(dbPath: string): OpenedCompat {
  if (dbPath === ':memory:') {
    const opened = openCompatDatabase(dbPath);
    inspectOpenedDatabase(opened.db);
    return { opened };
  }

  let opened: ReturnType<typeof openCompatDatabase> | undefined;
  try {
    opened = openCompatDatabase(dbPath);
    inspectOpenedDatabase(opened.db);
    return { opened };
  } catch (error) {
    const kind = classifySqliteFailure(error);
    if (kind === 'busy' || kind === 'locked') {
      try {
        opened?.db.close();
      } catch {
        // 保留原始 busy/locked 错误，绝不隔离可恢复的锁占用。
      }
      throw new Error(
        `SQLite database is ${kind === 'busy' ? 'busy' : 'locked'}; refusing to quarantine a healthy database: ${sqliteErrorMessage(error)}`,
      );
    }
    if (kind !== 'corrupt' && kind !== 'notadb') {
      try {
        opened?.db.close();
      } catch {
        // 保留原始错误（例如高版本 schema），不要被 close 失败掩盖。
      }
      throw error;
    }
    try {
      opened?.db.close();
    } catch {
      // 损坏库可能无法正常 close；后续 rename 前已无活跃句柄。
    }
    const recoveredFrom = quarantineUnreadableDatabase(dbPath);
    console.warn(
      `[storage-sqlite] ${kind === 'corrupt' ? '数据库损坏' : '文件不是 SQLite 数据库'}，已隔离到 ${path.basename(recoveredFrom)} 并重建空库`,
    );
    const fresh = openCompatDatabase(dbPath);
    inspectOpenedDatabase(fresh.db);
    return { opened: fresh, recoveredFrom };
  }
}

export class StorageSqliteService extends Service implements StorageService {
  readonly db: Database;
  readonly driver: 'better-sqlite3' | 'node:sqlite';
  readonly driverFallbackReason?: string;
  readonly dataDir: string;
  readonly vecAvailable: boolean;
  readonly recoveredFrom?: string;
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

    const healthy = openHealthyDatabase(dbPath);
    const opened = healthy.opened;
    this.db = opened.db;
    this.driver = opened.driver;
    this.driverFallbackReason = opened.fallbackReason;
    if (healthy.recoveredFrom) this.recoveredFrom = healthy.recoveredFrom;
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

    this.initCoreTables();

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
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plugin_cache (
        owner TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        expires_at INTEGER,
        PRIMARY KEY (owner, key)
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_cache_expires ON plugin_cache (expires_at);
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

  migrate(owner: string, version: number, ddl: string[]): void {
    assertValidOwner(owner);
    const metaKey = `schema_ver:${owner}`;
    const current = Number(this.getMeta(metaKey) ?? '0');
    if (current >= version) return;

    const runMigration = this.db.transaction(() => {
      for (const stmt of ddl) {
        if (stmt.trim()) {
          this.db.exec(stmt);
        }
      }
      this.setMeta(metaKey, String(version));
    });
    runMigration();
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
