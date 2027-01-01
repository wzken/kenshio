import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type BetterSqlite3 from 'better-sqlite3';

/** better-sqlite3 允许的绑定参数（标量 / 大整数 / 二进制 / null）。 */
type SqlBindValue = string | number | bigint | Buffer | Uint8Array | null;

export type CompatDatabase = BetterSqlite3.Database;

function normalizeRow<T>(row: T): T {
  if (row && typeof row === 'object' && Object.getPrototypeOf(row) === null) {
    return Object.assign({}, row) as T;
  }
  return row;
}

function wrapNodeSqlite(raw: DatabaseSync, dbPath: string): CompatDatabase {
  let txDepth = 0;

  const wrapper: Record<string, unknown> = {
    get open() {
      return raw.isOpen;
    },
    get inTransaction() {
      return txDepth > 0 || raw.isTransaction;
    },
    exec(sql: string) {
      raw.exec(sql);
      return wrapper;
    },
    prepare(sql: string) {
      const stmt = raw.prepare(sql);
      let scalar = false;
      const project = (row: ReturnType<typeof stmt.get>) => scalar && row ? Object.values(row)[0] : normalizeRow(row);
      return {
        pluck(enabled = true) { scalar = enabled; return this; },
        run(...params: unknown[]) {
          const res = stmt.run(...(params as SqlBindValue[]));
          return {
            changes: Number(res.changes),
            lastInsertRowid:
              typeof res.lastInsertRowid === 'bigint'
                ? Number(res.lastInsertRowid)
                : Number(res.lastInsertRowid),
          };
        },
        get(...params: unknown[]) {
          return project(stmt.get(...(params as SqlBindValue[])));
        },
        all(...params: unknown[]) {
          return stmt.all(...(params as SqlBindValue[])).map(project);
        },
        iterate(...params: unknown[]) {
          const rows = stmt.all(...(params as SqlBindValue[])).map(project);
          return rows[Symbol.iterator]();
        },
      };
    },
    pragma(source: string, opts?: { simple?: boolean }) {
      const stmt = raw.prepare(`PRAGMA ${source}`);
      const rows = stmt.all().map((row) => normalizeRow(row)) as Record<string, unknown>[];
      if (opts?.simple) {
        const first = rows[0];
        if (!first) return undefined;
        const keys = Object.keys(first);
        return keys.length > 0 ? first[keys[0]] : undefined;
      }
      return rows;
    },
    transaction<T>(fn: (...args: SqlBindValue[]) => T) {
      const makeRunner = (
        beginSql: 'BEGIN' | 'BEGIN DEFERRED' | 'BEGIN IMMEDIATE' | 'BEGIN EXCLUSIVE',
      ) =>
        ((...args: SqlBindValue[]) => {
          const savepoint = txDepth > 0 || raw.isTransaction ? `sp_${txDepth}` : null;
          if (savepoint) raw.exec(`SAVEPOINT ${savepoint}`);
          else raw.exec(beginSql);
          txDepth++;
          try {
            const res = fn(...args);
            if (savepoint) raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
            else raw.exec('COMMIT');
            return res;
          } catch (err) {
            try {
              if (savepoint) {
                raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
                raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
              } else {
                raw.exec('ROLLBACK');
              }
            } catch {
              // ignore rollback errors
            }
            throw err;
          } finally {
            txDepth--;
          }
        }) as (...args: SqlBindValue[]) => T;

      type Runner = ((...args: SqlBindValue[]) => T) & {
        default: (...args: SqlBindValue[]) => T;
        deferred: (...args: SqlBindValue[]) => T;
        immediate: (...args: SqlBindValue[]) => T;
        exclusive: (...args: SqlBindValue[]) => T;
      };
      const defaultRunner = makeRunner('BEGIN') as Runner;
      defaultRunner.default = defaultRunner;
      defaultRunner.deferred = makeRunner('BEGIN DEFERRED');
      defaultRunner.immediate = makeRunner('BEGIN IMMEDIATE');
      defaultRunner.exclusive = makeRunner('BEGIN EXCLUSIVE');
      return defaultRunner;
    },
    loadExtension(extPath: string) {
      raw.loadExtension(extPath);
      return wrapper;
    },
    async backup(destinationFile: string) {
      const resolvedDest = path.resolve(destinationFile);
      if (dbPath !== ':memory:' && resolvedDest === path.resolve(dbPath)) {
        throw new Error('Cannot backup SQLite database onto itself');
      }
      fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
      if (fs.existsSync(resolvedDest)) {
        fs.rmSync(resolvedDest, { force: true });
      }
      fs.rmSync(`${resolvedDest}-wal`, { force: true });
      fs.rmSync(`${resolvedDest}-shm`, { force: true });
      const escaped = resolvedDest.replace(/'/g, "''");
      raw.exec(`VACUUM INTO '${escaped}'`);
      return { totalPages: 0, remainingPages: 0 };
    },
    close() {
      if (raw.isOpen) raw.close();
      return wrapper;
    },
  };

  return wrapper as unknown as CompatDatabase;
}

let loggedFallbackDebug = false;

/**
 * Open a SQLite database compatible with better-sqlite3's synchronous Database API.
 * Uses better-sqlite3 when its native addon is built for the active Node ABI, and
 * seamlessly falls back to Node's built-in `node:sqlite` DatabaseSync (Node 22.18+/26+).
 */
function wrapBetterSqliteBackup(db: CompatDatabase): CompatDatabase {
  const nativeBackup = db.backup.bind(db);
  db.backup = async (destinationFile: string) => {
    const resolved = path.resolve(destinationFile);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    return nativeBackup(resolved);
  };
  return db;
}

export function openCompatDatabase(dbPath: string): {
  db: CompatDatabase;
  driver: 'better-sqlite3' | 'node:sqlite';
  extensionsAllowed: boolean;
  fallbackReason?: string;
} {
  try {
    const req = createRequire(import.meta.url);
    const BetterDb = req('better-sqlite3') as typeof BetterSqlite3;
    const db = wrapBetterSqliteBackup(new BetterDb(dbPath));
    return { db, driver: 'better-sqlite3', extensionsAllowed: true };
  } catch (betterErr) {
    const fallbackReason =
      betterErr instanceof Error
        ? betterErr.message.split('\n')[0].trim() || betterErr.message
        : String(betterErr);
    try {
      const raw = new DatabaseSync(dbPath, { allowExtension: true });
      if (!loggedFallbackDebug && dbPath !== ':memory:') {
        loggedFallbackDebug = true;
        console.debug(
          `[storage-sqlite] better-sqlite3 unavailable (${fallbackReason}); using node:sqlite fallback.`,
        );
      }
      return {
        db: wrapNodeSqlite(raw, dbPath),
        driver: 'node:sqlite',
        extensionsAllowed: true,
        fallbackReason,
      };
    } catch (err) {
      if ((err as { code?: string })?.code === 'ERR_LOAD_SQLITE_EXTENSION') {
        const raw = new DatabaseSync(dbPath);
        return {
          db: wrapNodeSqlite(raw, dbPath),
          driver: 'node:sqlite',
          extensionsAllowed: false,
          fallbackReason,
        };
      }
      throw err;
    }
  }
}
