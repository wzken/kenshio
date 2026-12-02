import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import type { PluginCache } from '../../contracts.ts';

const SAFE_OWNER_RE = /^[a-z0-9][a-z0-9_-]*$/;

export function assertValidOwner(owner: string): string {
  if (!SAFE_OWNER_RE.test(owner)) {
    throw new Error(
      `Invalid storage owner "${owner}": must match /^[a-z0-9][a-z0-9_-]*$/`,
    );
  }
  return owner;
}

function resolveScopedPath(baseDir: string, relPath: string): string {
  if (!relPath || path.isAbsolute(relPath)) {
    throw new Error(`Path traversal denied: "${relPath}"`);
  }
  const absBase = path.resolve(baseDir);
  const resolved = path.resolve(absBase, relPath);
  if (resolved !== absBase && !resolved.startsWith(absBase + path.sep)) {
    throw new Error(`Path traversal denied: "${relPath}" escapes "${absBase}"`);
  }
  if (resolved === absBase) {
    throw new Error(`Invalid relative file path: "${relPath}"`);
  }
  return resolved;
}

function collectFilesRecursive(dir: string): Array<{ filePath: string; mtimeMs: number; size: number }> {
  if (!fs.existsSync(dir)) return [];
  const results: Array<{ filePath: string; mtimeMs: number; size: number }> = [];
  const stack = [dir];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        try {
          const stat = fs.statSync(full);
          results.push({ filePath: full, mtimeMs: stat.mtimeMs, size: stat.size });
        } catch {
          // ignore race
        }
      }
    }
  }
  return results;
}

export function createPluginCache(
  db: Database,
  dataDir: string,
  ownerRaw: string,
): PluginCache {
  const owner = assertValidOwner(ownerRaw);
  const dir = path.resolve(dataDir, 'cache', owner);
  fs.mkdirSync(dir, { recursive: true });

  const getStmt = db.prepare(
    'SELECT value_json, expires_at FROM plugin_cache WHERE owner = ? AND key = ?',
  );
  const setStmt = db.prepare(
    'INSERT INTO plugin_cache (owner, key, value_json, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(owner, key) DO UPDATE SET value_json = excluded.value_json, expires_at = excluded.expires_at',
  );
  const delStmt = db.prepare('DELETE FROM plugin_cache WHERE owner = ? AND key = ?');
  const clearOwnerStmt = db.prepare('DELETE FROM plugin_cache WHERE owner = ?');

  return {
    get dir(): string {
      return dir;
    },

    get<T = unknown>(key: string): T | undefined {
      const row = getStmt.get(owner, key) as
        | { value_json: string; expires_at: number | null }
        | undefined;
      if (!row) return undefined;
      if (row.expires_at !== null && row.expires_at <= Date.now()) {
        delStmt.run(owner, key);
        return undefined;
      }
      try {
        return JSON.parse(row.value_json) as T;
      } catch {
        return undefined;
      }
    },

    set(key: string, value: unknown, ttlMs?: number): void {
      const expiresAt =
        ttlMs !== undefined && Number.isFinite(ttlMs) ? Date.now() + Math.max(0, ttlMs) : null;
      setStmt.run(owner, key, JSON.stringify(value), expiresAt);
    },

    del(key: string): void {
      delStmt.run(owner, key);
    },

    writeFile(relPath: string, data: string | Uint8Array): string {
      const target = resolveScopedPath(dir, relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      return target;
    },

    readFile(relPath: string): Buffer | undefined {
      const target = resolveScopedPath(dir, relPath);
      if (!fs.existsSync(target)) return undefined;
      return fs.readFileSync(target);
    },

    removeFile(relPath: string): void {
      const target = resolveScopedPath(dir, relPath);
      if (fs.existsSync(target)) {
        fs.unlinkSync(target);
      }
    },

    pruneFiles(maxAgeMs: number): number {
      const cutoff = Date.now() - Math.max(0, maxAgeMs);
      let deleted = 0;
      for (const item of collectFilesRecursive(dir)) {
        if (item.mtimeMs <= cutoff) {
          try {
            fs.unlinkSync(item.filePath);
            deleted++;
          } catch {
            // ignore
          }
        }
      }
      return deleted;
    },

    clear(): void {
      clearOwnerStmt.run(owner);
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      fs.mkdirSync(dir, { recursive: true });
    },
  };
}

export function pruneExpiredPluginCache(db: Database): number {
  const res = db
    .prepare('DELETE FROM plugin_cache WHERE expires_at IS NOT NULL AND expires_at <= ?')
    .run(Date.now());
  return res.changes;
}

/**
 * LRU volume trim across discardable cache directories when total size exceeds maxMb.
 */
export function pruneDirectoriesByMaxMb(dirs: string[], maxMb: number): number {
  const maxBytes = Math.max(1, maxMb) * 1024 * 1024;
  const files: Array<{ filePath: string; mtimeMs: number; size: number }> = [];
  for (const d of dirs) {
    files.push(...collectFilesRecursive(d));
  }
  let totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  if (totalBytes <= maxBytes) return 0;

  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  for (const file of files) {
    if (totalBytes <= maxBytes) break;
    try {
      fs.unlinkSync(file.filePath);
      totalBytes -= file.size;
      removed++;
    } catch {
      // ignore
    }
  }
  return removed;
}
