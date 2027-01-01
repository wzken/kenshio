import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '../src/contracts.ts';
import * as storageSqlitePlugin from '../src/plugins/storage-sqlite/index.ts';
import {
  buildFtsMatchQuery,
  classifySqliteFailure,
  rrfFuse,
  segmentText,
  type StorageSqliteService,
} from '../src/plugins/storage-sqlite/index.ts';

describe('storage-sqlite (Chinese segmenter, FTS5, RRF, dual-track cache & path traversal guard)', () => {
  it('runs the memory probe and consent reads with built-in SQLite when native addons are unavailable', () => {
    const script = `
      import { openCompatDatabase } from './src/plugins/storage-sqlite/sqlite-driver.ts';
      import { initLedgerSchema } from './src/ledger/schema.ts';
      import { createCognitiveLedger } from './src/ledger/service.ts';
      import { qualityConsent, changeQualityPolicy, setQualityConsent } from './src/ledger/quality.ts';
      import { memoryGuide } from './src/studio/memory-guide.ts';
      const { db, driver } = openCompatDatabase(':memory:');
      try {
        initLedgerSchema(db);
        const key = 'qq:private:100';
        changeQualityPolicy(db, key, 0, 'arm');
        setQualityConsent(db, key, 1, true);
        const probe = await memoryGuide({ db, cognitive:createCognitiveLedger(db) },
          { method:'POST', path:'/api/cognitive/memory-guide', body:{ action:'test' } });
        console.log(JSON.stringify({ driver, enabled:qualityConsent(db,key).enabled, result:probe.body }));
      } finally { db.close(); }
    `;
    const output = execFileSync(process.execPath, ['--no-addons', '--input-type=module', '-e', script], {
      encoding: 'utf8', cwd: path.resolve(import.meta.dirname, '..'), timeout: 15_000,
    });
    expect(JSON.parse(output)).toMatchObject({ driver: 'node:sqlite', enabled: true, result: { matched: true, isolated: true } });
  }, 20_000);

  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setupStorage() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-storage-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const ctx = new Context();
    await ctx.plugin(storageSqlitePlugin, { dataDir, dbPath: path.join(dataDir, 'memory.db') });
    cleanups.push(() => ctx.root.fiber.dispose());
    return { ctx, dataDir, storage: ctx.storage as StorageSqliteService };
  }

  it('applies durability/concurrency pragmas and runs PRAGMA optimize on close', async () => {
    const { storage } = await setupStorage();
    expect(String(storage.db.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');
    expect(Number(storage.db.pragma('busy_timeout', { simple: true }))).toBe(15000);
    expect(Number(storage.db.pragma('cache_size', { simple: true }))).toBe(-8000);
    expect(Number(storage.db.pragma('mmap_size', { simple: true }))).toBe(0);
    expect(Number(storage.db.pragma('temp_store', { simple: true }))).toBe(2);

    const pragmaSpy = vi.spyOn(storage.db, 'pragma');
    storage.close();
    expect(pragmaSpy.mock.calls.some((call) => String(call[0]).includes('optimize'))).toBe(true);
    pragmaSpy.mockRestore();
  });

  it('classifies busy/locked separately from corrupt/notadb failures', () => {
    expect(classifySqliteFailure(Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }))).toBe('busy');
    expect(classifySqliteFailure(Object.assign(new Error('table locked'), { errcode: 6 }))).toBe('locked');
    expect(classifySqliteFailure(Object.assign(new Error('bad image'), { code: 'SQLITE_CORRUPT' }))).toBe('corrupt');
    expect(classifySqliteFailure(new Error('file is not a database'))).toBe('notadb');
  });

  it('rejects an unreadable database without moving it or creating a fresh store', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-storage-corrupt-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const dbPath = path.join(dataDir, 'memory.db');
    fs.writeFileSync(dbPath, 'this is definitely not a sqlite database');
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await expect(ctx.plugin(storageSqlitePlugin, { dataDir, dbPath })).rejects.toThrow(/not a database/);
    expect(fs.readdirSync(dataDir)).toEqual(['memory.db']);
    expect(fs.readFileSync(dbPath, 'utf8')).toBe('this is definitely not a sqlite database');
  });

  it.each([8, 9, 999])('refuses ledger schema %i before changing journaling or creating tables', async version => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-storage-newer-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const dbPath = path.join(dataDir, 'memory.db');
    const db = new Database(dbPath);
    db.exec("CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    db.prepare("INSERT INTO ledger_meta (key, value, updated_at) VALUES ('schema_version', ?, 1)").run(String(version));
    db.close();
    const before = fs.readFileSync(dbPath);

    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await expect(ctx.plugin(storageSqlitePlugin, { dataDir, dbPath })).rejects.toThrow(/Unsupported ledger schema version/);
    expect(fs.readFileSync(dbPath)).toEqual(before);
    expect(fs.readdirSync(dataDir).some((name) => name.includes('.unreadable-'))).toBe(false);
    expect(fs.existsSync(dbPath)).toBe(true);
  });

  it('segments Chinese text, strips single-char stopwords, and matches accurately via FTS5', async () => {
    const { storage } = await setupStorage();

    const seg = segmentText('我们周末一起去东京吃拉面吧！');
    expect(seg).toContain('周末');
    expect(seg).toContain('东京');
    expect(seg).toContain('拉面');
    expect(seg.split(' ')).not.toContain('吧');

    storage.db.exec("CREATE VIRTUAL TABLE fts_test USING fts5(content_seg, tokenize='unicode61')");
    storage.db
      .prepare('INSERT INTO fts_test(rowid, content_seg) VALUES (CAST(? AS INTEGER), ?)')
      .run(1, storage.segment('周末去东京秋叶原买手办'));
    storage.db
      .prepare('INSERT INTO fts_test(rowid, content_seg) VALUES (CAST(? AS INTEGER), ?)')
      .run(2, storage.segment('今天学习TypeScript和SQLite性能优化'));

    const matchQuery = buildFtsMatchQuery('秋叶原手办');
    const hits = storage.db
      .prepare('SELECT rowid FROM fts_test WHERE content_seg MATCH ?')
      .all(matchQuery) as Array<{ rowid: number }>;

    expect(hits.map((h) => Number(h.rowid))).toEqual([1]);
  });

  it('fuses multi-source rankings with RRF accurately', () => {
    const fused = rrfFuse(
      [
        { weight: 1.0, items: [{ id: 10 }, { id: 20 }, { id: 30 }] },
        { weight: 1.2, items: [{ id: 20 }, { id: 40 }, { id: 10 }] },
      ],
      60,
    );
    // id=20 is rank 2 in src1 + rank 1 in src2 => highest combined score
    expect(fused[0].id).toBe(20);
    expect(fused[1].id).toBe(10);
    expect(fused[0].score).toBeCloseTo(1.0 / 62 + 1.2 / 61, 6);
  });

  it('supports plugin cache KV TTL expiration, scoped files, path traversal defense, and pluginDataDir validation', async () => {
    const { storage, dataDir } = await setupStorage();

    // Invalid owner rejected
    expect(() => storage.cache('../escape')).toThrow(/Invalid storage owner/);
    expect(() => storage.cache('UpperCase')).toThrow(/Invalid storage owner/);
    expect(() => storage.pluginDataDir('bad/owner')).toThrow(/Invalid storage owner/);

    // Valid pluginDataDir auto-created under data/plugin-data/<owner>
    const pDir = storage.pluginDataDir('ext-demo');
    expect(pDir).toBe(path.resolve(dataDir, 'plugin-data', 'ext-demo'));
    expect(fs.existsSync(pDir)).toBe(true);

    // KV set / get / TTL expiration
    const cache = storage.cache('ext-demo');
    expect(cache.dir).toBe(path.resolve(dataDir, 'cache', 'ext-demo'));
    cache.set('perm', { a: 1 });
    cache.set('short', 'bye', 35);
    expect(cache.get('perm')).toEqual({ a: 1 });
    expect(cache.get('short')).toBe('bye');

    await new Promise((r) => setTimeout(r, 60));
    expect(cache.get('short')).toBeUndefined();
    expect(cache.get('perm')).toEqual({ a: 1 });

    // Scoped file operations & path traversal defense
    const written = cache.writeFile('sub/hello.txt', 'cached-bytes');
    expect(written).toBe(path.resolve(cache.dir, 'sub/hello.txt'));
    expect(cache.readFile('sub/hello.txt')?.toString('utf8')).toBe('cached-bytes');

    expect(() => cache.writeFile('../escape.txt', 'evil')).toThrow(/Path traversal denied/);
    expect(() => cache.readFile('../../etc/passwd')).toThrow(/Path traversal denied/);
    expect(() => cache.removeFile('/tmp/abs.txt')).toThrow(/Path traversal denied/);

    // removeFile & clear performed safely by core
    cache.removeFile('sub/hello.txt');
    expect(cache.readFile('sub/hello.txt')).toBeUndefined();

    cache.writeFile('a.bin', Buffer.alloc(1024));
    cache.clear();
    expect(cache.get('perm')).toBeUndefined();
    expect(cache.readFile('a.bin')).toBeUndefined();
  });

  it('creates float and int8 vec0 virtual tables and initializes only absent plugin layouts', async () => {
    const { storage } = await setupStorage();
    expect(storage.vecAvailable).toBe(true);

    storage.createVectorTable('vec_test_hot', 4, 'float');
    storage.createVectorTable('vec_test_cold', 4, 'int8');

    expect(() => storage.createVectorTable('bad-name; DROP TABLE meta', 4, 'float')).toThrow(
      /Invalid vector table name/,
    );

    storage.ensureSchema('demo-mod', 1, ['demo_tbl'], ['CREATE TABLE demo_tbl (id INTEGER PRIMARY KEY, val TEXT)']);
    storage.ensureSchema('demo-mod', 1, ['demo_tbl'], ['INVALID SQL SHOULD NOT RUN']);
    for (const [owner, version, tables] of [
      ['demo-mod', 2, ['demo_tbl']], ['demo-mod', 1, ['demo_tbl', 'missing']], ['other', 1, ['demo_tbl']],
    ] as const) expect(() => storage.ensureSchema(owner, version, tables, ['CREATE TABLE missing (id INTEGER)'])).toThrow(/schema/);
    expect(storage.getMeta('schema_ver:demo-mod')).toBe('1');
    expect(() => storage.ensureSchema('other', 1, ['missing'], ['CREATE TABLE missing (id INTEGER)', 'DROP TABLE demo_tbl'])).toThrow(/CREATE/);
    expect(storage.getMeta('schema_ver:other')).toBeUndefined();
    expect(storage.db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('demo_tbl','missing')").all()).toEqual([{ name: 'demo_tbl' }]);
  });

  it('refuses incomplete or unversioned bundled storage before startup writes', async () => {
    const { storage, dataDir } = await setupStorage();
    const dbPath = path.join(dataDir, 'memory.db');
    storage.db.exec('CREATE TABLE kb_bases(id TEXT)');
    storage.close();
    const before = fs.readFileSync(dbPath);
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    await expect(ctx.plugin(storageSqlitePlugin, { dataDir, dbPath })).rejects.toThrow(/ext-knowledge-base/);
    expect(fs.readFileSync(dbPath)).toEqual(before);
  });

  it('supports transaction.immediate/deferred/exclusive, nested savepoint rollback, backup overwrite, and fallback reason', async () => {
    const { storage, dataDir } = await setupStorage();
    storage.db.exec('CREATE TABLE tx_items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');

    const insertItem = (id: number, label: string) => {
      storage.db.prepare('INSERT INTO tx_items (id, label) VALUES (?, ?)').run(id, label);
    };

    // transaction.immediate / deferred / exclusive compatibility
    const tx = storage.db.transaction(insertItem);
    tx.immediate(1, 'immediate-row');
    tx.deferred(2, 'deferred-row');
    tx.exclusive(3, 'exclusive-row');
    expect(storage.db.inTransaction).toBe(false);

    // Nested savepoint rollback preserves outer transaction rows
    const nestedOuter = storage.db.transaction(() => {
      insertItem(4, 'outer-kept');
      const innerFail = storage.db.transaction(() => {
        insertItem(5, 'inner-rolled-back');
        throw new Error('force-inner-rollback');
      });
      expect(() => innerFail.immediate()).toThrow('force-inner-rollback');
    });
    nestedOuter.immediate();
    expect(storage.db.inTransaction).toBe(false);

    const rows = storage.db
      .prepare('SELECT id, label FROM tx_items ORDER BY id ASC')
      .all() as Array<{ id: number; label: string }>;
    expect(rows).toEqual([
      { id: 1, label: 'immediate-row' },
      { id: 2, label: 'deferred-row' },
      { id: 3, label: 'exclusive-row' },
      { id: 4, label: 'outer-kept' },
    ]);

    // backup() overwrites an existing target file cleanly without failing VACUUM INTO
    const backupFile = path.join(dataDir, 'backups', 'memory-copy.db');
    await storage.db.backup(backupFile);
    expect(fs.existsSync(backupFile)).toBe(true);
    await storage.db.backup(backupFile);
    expect(fs.statSync(backupFile).size).toBeGreaterThan(0);

    if (storage.driver === 'node:sqlite') {
      expect(typeof storage.driverFallbackReason).toBe('string');
      expect(storage.driverFallbackReason!.length).toBeGreaterThan(0);
    }
  });

  it('工作区 GC 只删除 7 天未访问的文件并清理空目录', async () => {
    const { storage, dataDir } = await setupStorage();
    const root = path.join(dataDir, 'workspaces', 'abc123');
    fs.mkdirSync(path.join(root, 'inbox'), { recursive: true });
    fs.mkdirSync(path.join(root, 'empty'), { recursive: true });
    const oldFile = path.join(root, 'inbox', 'old.csv');
    const freshFile = path.join(root, 'inbox', 'fresh.csv');
    fs.writeFileSync(oldFile, 'old');
    fs.writeFileSync(freshFile, 'fresh');
    const old = Date.now() - 8 * 24 * 60 * 60_000;
    fs.utimesSync(oldFile, old / 1000, old / 1000);

    const removed = storage.pruneWorkspaces(7 * 24 * 60 * 60_000);
    expect(removed).toBe(1);
    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.existsSync(freshFile)).toBe(true);
    expect(fs.existsSync(path.join(root, 'empty'))).toBe(false);
  });
});
