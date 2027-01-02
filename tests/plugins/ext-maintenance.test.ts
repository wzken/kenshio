import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as extMaintenance from '../../plugins/ext-maintenance.ts';
import { CONTRACT_VERSION } from '../../src/contracts.ts';
import { checkBackupMedia } from '../../src/ledger/backup-media.ts';
import { LEDGER_DDL, LEDGER_SCHEMA_VERSION } from '../../src/ledger/schema.ts';
import { SHARING_DDL } from '../../src/runtime/meme-sharing.ts';
import { TotpStateStore } from '../../src/plugins/webui/totp-state.ts';
import { StorageSqliteService } from '../../src/plugins/storage-sqlite/index.ts';

function writeSnapshot(file: string, populate?: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN');
    for (const ddl of LEDGER_DDL) db.exec(ddl);
    db.prepare("INSERT INTO ledger_meta VALUES ('schema_version', ?, 1)").run(String(LEDGER_SCHEMA_VERSION));
    db.exec('COMMIT');
    populate?.(db);
  } finally { db.close(); }
}

function installStorageMeta(db: DatabaseSync) {
  db.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE plugin_cache(owner TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL,
      expires_at INTEGER, PRIMARY KEY(owner, key));
    CREATE INDEX idx_plugin_cache_expires ON plugin_cache(expires_at);`);
}

function parseUstarTar(tarBuf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= tarBuf.length) {
    const hdr = tarBuf.subarray(offset, offset + 512);
    if (hdr.every((b) => b === 0)) break;
    const magic = hdr.subarray(257, 262).toString('ascii');
    expect(magic).toBe('ustar');
    const nameRaw = hdr.subarray(0, 100);
    const nulIdx = nameRaw.indexOf(0);
    const name = nameRaw.subarray(0, nulIdx >= 0 ? nulIdx : 100).toString('utf8');
    const sizeOct = hdr.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeOct || '0', 8);
    const dataStart = offset + 512;
    entries.set(name, Buffer.from(tarBuf.subarray(dataStart, dataStart + size)));
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

describe('ext-maintenance plugin', () => {
  let rootDir: string;
  let dataDir: string;
  let routes: Map<string, (req: any, res: any) => any>;
  let pages: any[];
  let disposers: (() => void)[];
  let pragmaCalls: string[];
  let backupCalls: string[];
  let removedCacheFiles: string[];

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-maint-test-'));
    fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: '2.4.0' }));
    dataDir = path.join(rootDir, 'data');
    fs.mkdirSync(path.join(dataDir, 'plugin-data'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'cache'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'core'), { recursive: true });

    routes = new Map();
    pages = [];
    disposers = [];
    pragmaCalls = [];
    backupCalls = [];
    removedCacheFiles = [];
  });

  afterEach(() => {
    for (const d of disposers) d();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function createMockCtx() {
    const cacheDir = path.join(dataDir, 'cache', 'ext-maintenance');
    const pluginDir = path.join(dataDir, 'plugin-data', 'ext-maintenance');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(pluginDir, { recursive: true });

    const ctx: any = {
      updates: { status: () => ({ current: { version: '2.4.0', revision: 'a'.repeat(40), distribution: 'archive', channel: 'stable',
        ledgerSchema: LEDGER_SCHEMA_VERSION, pluginContract: CONTRACT_VERSION } }) },
      effect(fn: () => () => void) {
        const dispose = fn();
        if (typeof dispose === 'function') disposers.push(dispose);
      },
      storage: {
        pruneTurnTraces: StorageSqliteService.prototype.pruneTurnTraces,
        db: {
          pragma(sql: string) {
            pragmaCalls.push(sql);
          },
          async backup(dest: string) {
            backupCalls.push(dest);
            writeSnapshot(dest);
          },
          prepare(sql: string) {
            if (sql.includes('quick_check')) return { all: () => [{ quick_check: 'ok' }] };
            throw new Error('unexpected prepare: ' + sql);
          },
        },
        pluginDataDir(owner: string) {
          const dir = path.join(dataDir, 'plugin-data', owner);
          fs.mkdirSync(dir, { recursive: true });
          return dir;
        },
        cache(owner: string) {
          const dir = path.join(dataDir, 'cache', owner);
          fs.mkdirSync(dir, { recursive: true });
          return {
            dir,
            get: () => undefined,
            set: () => {},
            del: () => {},
            writeFile(rel: string, data: string | Uint8Array) {
              const full = path.join(dir, rel);
              fs.writeFileSync(full, data);
              return full;
            },
            readFile(rel: string) {
              const full = path.join(dir, rel);
              return fs.existsSync(full) ? fs.readFileSync(full) : undefined;
            },
            removeFile(rel: string) {
              removedCacheFiles.push(rel);
              const full = path.join(dir, rel);
              if (fs.existsSync(full)) fs.rmSync(full, { force: true });
            },
            pruneFiles: () => 0,
            clear: () => {},
          };
        },
      },
      get(key: string) { return ctx[key]; },
      webui: {
        totpState: new TotpStateStore(path.join(pluginDir, 'security-totp.json')),
        registerPage(page: any) {
          pages.push(page);
          return () => {};
        },
        registerRoute(_plugin: string, method: string, subPath: string, handler: (req: any, res: any) => any) {
          routes.set(`${method.toUpperCase()} ${subPath}`, handler);
          return () => {};
        },
        registerAction: () => () => {},
      },
      lifecycle: {
        safeMode: false,
        restartBot: vi.fn(),
      },
      pluginManager: {
        list: () => [
          { file: 'ext-maintenance.ts', enabled: true, status: 'running' as const },
          { file: 'ext-persona.ts', enabled: true, status: 'running' as const },
        ],
      },
    };
    return ctx;
  }

  it.each([undefined, '', '../cache', 'ALL', 1, {}, ['cache']])('rejects invalid cleanup target %j', async (target) => {
    extMaintenance.apply(createMockCtx());
    expect(await routes.get('POST /cleanup')!({ body: { target } }, undefined)).toMatchObject({ ok: false, status: 400 });
  });

  it.each(['cache', 'logs', 'traces', 'all'])('cleans %s with retention and active-file protection', async (target) => {
    const database = new DatabaseSync(':memory:');
    try {
      database.exec('CREATE TABLE turn_traces (id TEXT, started_at INTEGER, finished_at INTEGER, outcome TEXT)');
      const now = Date.now();
      const old = now - 40 * 86_400_000;
      const insert = database.prepare('INSERT INTO turn_traces VALUES (?, ?, ?, ?)');
      insert.run('old', old, old + 1, 'committed');
      insert.run('recent', now, now + 1, 'committed');
      insert.run('running', old, 0, 'running');
      const ctx = createMockCtx();
      ctx.storage.db.prepare = database.prepare.bind(database);
      extMaintenance.apply(ctx);
      const write = (relative: string, expired = true): string => {
        const full = path.join(dataDir, relative);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, '12345');
        if (expired) fs.utimesSync(full, new Date(old), new Date(old));
        return full;
      };
      const cacheFile = write('cache/other/old.bin');
      const recentCache = write('cache/other/new.bin', false);
      const uploads = write('cache/webui-uploads/active.bin');
      const backupScratch = write('cache/ext-maintenance/backup.db');
      const expiredLog = write('logs/kenshio-2020-01-01.log');
      const expiredJsonl = write('logs/kenshio-2020-01-02.jsonl');
      const expiredRotatedJsonl = write('logs/kenshio-2020-01-03.2.jsonl');
      const expiredRotatedLegacy = write('logs/kenshio-2020-01-04.log.1');
      const recentLog = write('logs/recent.log', false);
      const today = new Intl.DateTimeFormat('en-CA').format(new Date());
      const activeLog = write(`logs/kenshio-${today}.log`);
      const activeJsonl = write(`logs/kenshio-${today}.jsonl`);
      const activeRotatedJsonl = write(`logs/kenshio-${today}.1.jsonl`);
      const unrelatedLog = write('logs/application.log');
      const unrelatedJsonl = write('logs/notes.jsonl');
      const unrelated = write('logs/settings.json');
      const result = await routes.get('POST /cleanup')!({ body: { target } }, undefined);
      const cacheRemoved = target === 'cache' || target === 'all';
      const logsRemoved = target === 'logs' || target === 'all';
      const tracesRemoved = target === 'traces' || target === 'all';
      expect(result).toMatchObject({
        ok: true,
        reclaimedBytes: Number(cacheRemoved) * 5 + Number(logsRemoved) * 10,
        details: {
          cache: { removedFiles: Number(cacheRemoved) },
          logs: { removedFiles: Number(logsRemoved) * 2, retentionDays: 14 },
          traces: { removedRows: Number(tracesRemoved), retentionDays: 30, batchLimit: 1000 },
        },
      });
      expect(fs.existsSync(cacheFile)).toBe(!cacheRemoved);
      for (const expired of [expiredJsonl, expiredRotatedJsonl]) {
        expect(fs.existsSync(expired)).toBe(!logsRemoved);
      }
      for (const preserved of [
        recentCache,
        uploads,
        backupScratch,
        expiredLog,
        expiredRotatedLegacy,
        recentLog,
        activeLog,
        activeJsonl,
        activeRotatedJsonl,
        unrelatedLog,
        unrelatedJsonl,
        unrelated,
      ]) {
        expect(fs.existsSync(preserved)).toBe(true);
      }
      expect(database.prepare('SELECT id FROM turn_traces ORDER BY id').all().map((row) => row.id)).toEqual(tracesRemoved ? ['recent', 'running'] : ['old', 'recent', 'running']);
    } finally {
      database.close();
    }
  });

  it('skips junctions that escape the cleanup root', async () => {
    extMaintenance.apply(createMockCtx());
    const outside = path.join(rootDir, 'outside');
    fs.mkdirSync(outside);
    const victim = path.join(outside, 'keep.log');
    fs.writeFileSync(victim, 'preserved');
    fs.utimesSync(victim, new Date(0), new Date(0));
    fs.symlinkSync(outside, path.join(dataDir, 'cache', 'escape'), 'junction');
    fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
    const logVictim = path.join(outside, 'kenshio-2000-01-01.jsonl');
    fs.writeFileSync(logVictim, 'preserved');
    fs.utimesSync(logVictim, new Date(0), new Date(0));
    fs.symlinkSync(outside, path.join(dataDir, 'logs', 'escape'), 'junction');
    expect(await routes.get('POST /cleanup')!({ body: { target: 'cache' } }, undefined)).toMatchObject({
      ok: true,
      reclaimedBytes: 0,
      details: { cache: { removedFiles: 0 } },
    });
    expect(await routes.get('POST /cleanup')!({ body: { target: 'logs' } }, undefined)).toMatchObject({
      ok: true,
      reclaimedBytes: 0,
      details: { logs: { removedFiles: 0 } },
    });
    expect(fs.readFileSync(victim, 'utf8')).toBe('preserved');
    expect(fs.readFileSync(logVictim, 'utf8')).toBe('preserved');
  });

  it('bounds trace pruning per request', async () => {
    const database = new DatabaseSync(':memory:');
    try {
      database.exec("CREATE TABLE turn_traces (started_at INTEGER, finished_at INTEGER, outcome TEXT); WITH RECURSIVE rows(count) AS (SELECT 1 UNION ALL SELECT count + 1 FROM rows WHERE count < 1001) INSERT INTO turn_traces SELECT 1, 2, 'committed' FROM rows");
      const ctx = createMockCtx();
      ctx.storage.db.prepare = database.prepare.bind(database);
      extMaintenance.apply(ctx);
      expect(await routes.get('POST /cleanup')!({ body: { target: 'traces' } }, undefined)).toMatchObject({ ok: true, details: { traces: { removedRows: 1000 } } });
      expect(database.prepare('SELECT count(*) AS remaining FROM turn_traces').get()?.remaining).toBe(1);
    } finally {
      database.close();
    }
  });

  it('encodes/decodes Base32 and computes RFC 6238 TOTP with [-1, 0, +1] window tolerance', () => {
    const raw = Buffer.from('12345678901234567890', 'ascii');
    const b32 = extMaintenance.base32Encode(raw);
    expect(extMaintenance.base32Decode(b32)).toEqual(raw);

    const fixedNow = 1_700_000_000_000;
    const codeNow = extMaintenance.generateTotp(b32, fixedNow);
    const codePrev = extMaintenance.generateTotp(b32, fixedNow - 30_000);
    const codeNext = extMaintenance.generateTotp(b32, fixedNow + 30_000);
    const codeExpired = extMaintenance.generateTotp(b32, fixedNow - 90_000);

    expect(codeNow).toMatch(/^\d{6}$/);
    expect(extMaintenance.verifyTotp(b32, codeNow, fixedNow)).toBe(true);
    expect(extMaintenance.verifyTotp(b32, codePrev, fixedNow)).toBe(true);
    expect(extMaintenance.verifyTotp(b32, codeNext, fixedNow)).toBe(true);
    expect(extMaintenance.verifyTotp(b32, codeExpired, fixedNow)).toBe(false);
    expect(extMaintenance.verifyTotp(b32, 'invalid', fixedNow)).toBe(false);
  });

  it('creates consistent SQLite + data tar.gz backups, skips cache/backups, rotates slots, and blocks path traversal', async () => {
    fs.writeFileSync(path.join(dataDir, 'system.json'), JSON.stringify({ timezone: 'Asia/Shanghai' }));
    fs.writeFileSync(path.join(dataDir, 'endpoints.json'), JSON.stringify({ endpoints: [{ id: 'ep1', apiKey: 'sk-test123456789' }] }));
    fs.mkdirSync(path.join(dataDir, 'plugin-data', 'ext-other'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'plugin-data', 'ext-other', 'notes.json'), JSON.stringify({ hello: 'world' }));
    fs.writeFileSync(path.join(dataDir, 'cache', 'should-skip.bin'), 'CACHE_SHOULD_NOT_BE_PACKED');

    const ctx = createMockCtx();
    const config = { enableTotp: false, autoBackupCron: '', maxBackupKeep: 2 };
    extMaintenance.apply(ctx, config);

    const postBackup = routes.get('POST /backup')!;
    const getBackups = routes.get('GET /backups')!;
    const getBackupFile = routes.get('GET /backups/:file')!;

    // Slot 0 backup
    const res0 = await postBackup({ body: {} }, {});
    expect(res0.ok).toBe(true);
    expect(res0.backup.slot).toBe(0);
    expect(res0.backup.file).toBe('backup-slot-0.tar.gz');
    expect(pragmaCalls).toContain('wal_checkpoint(PASSIVE)');
    expect(backupCalls).toHaveLength(1);
    expect(removedCacheFiles.map(file => path.basename(file))).toContain('memory-snapshot.db');
    expect(fs.readdirSync(path.join(dataDir, 'cache', 'ext-maintenance'))).toEqual([]);

    // Download and verify tar.gz content
    let downloadedHeader: Record<string, string> = {};
    let downloadedStatus = 0;
    let downloadedBody: Buffer | undefined;
    const mockRes = {
      writeHead(status: number, headers: Record<string, string>) {
        downloadedStatus = status;
        downloadedHeader = headers;
      },
      end(buf: Buffer) {
        downloadedBody = buf;
      },
    };
    getBackupFile({ params: { file: 'backup-slot-0.tar.gz' } }, mockRes);
    expect(downloadedStatus).toBe(200);
    expect(downloadedHeader['Content-Type']).toBe('application/gzip');
    expect(downloadedBody).toBeInstanceOf(Buffer);

    const tarBuf = zlib.gunzipSync(downloadedBody!);
    const entries = parseUstarTar(tarBuf);
    expect(entries.get('memory.db')?.subarray(0, 15).toString()).toBe('SQLite format 3');
    expect(JSON.parse(entries.get('system.json')!.toString('utf8'))).toEqual({ timezone: 'Asia/Shanghai' });
    expect(JSON.parse(entries.get('plugin-data/ext-other/notes.json')!.toString('utf8'))).toEqual({ hello: 'world' });
    // Ensure cache and own backups directory are excluded
    for (const key of entries.keys()) {
      expect(key.startsWith('cache/')).toBe(false);
      expect(key.includes('ext-maintenance/backups')).toBe(false);
    }

    // 先写空闲槽再发布，不能在新包核实前覆盖已提交的 0/1。
    const res1 = await postBackup({ body: {} }, {});
    expect(res1.backup.slot).toBe(1);
    expect(res1.backup.file).toBe('backup-slot-1.tar.gz');

    const res2 = await postBackup({ body: { redact: true } }, {});
    expect(res2.backup.slot).toBe(2);
    expect(res2.backup.file).toBe('backup-slot-2.tar.gz');

    const listRes = getBackups({}, {});
    expect(listRes.ok).toBe(true);
    expect(listRes.backups).toHaveLength(2);
    expect(listRes.backups.map((b: { file: string }) => b.file)).toEqual(['backup-slot-2.tar.gz', 'backup-slot-1.tar.gz']);

    // Verify path traversal is blocked
    for (const bad of ['../endpoints.json', '..\\endpoints.json', 'manifest.json', 'backup-slot-99.tar.gz']) {
      let errStatus = 0;
      getBackupFile(
        { params: { file: bad } },
        {
          writeHead(s: number) {
            errStatus = s;
          },
          end() {},
        },
      );
      expect(errStatus).toBe(400);
    }
  });

  it.each(['absent', 'throws', 'docker', 'unknown'])('keeps %s builds usable for integrity checks, not online replacement', async mode => {
    const ctx = createMockCtx();
    const current = ctx.updates.status().current;
    ctx.updates = mode === 'absent' ? undefined : { status: () => {
      if (mode === 'throws') throw new Error('sensitive runtime detail');
      return { current: { ...current, distribution: mode, revision: null } };
    } };
    extMaintenance.apply(ctx);
    const create = routes.get('POST /backup')!;
    const { backup } = await create({ body: { build: current } }, {});
    expect(backup).toMatchObject({ drill: { passed: true }, build: { revision: null, pluginContract: CONTRACT_VERSION } });
    const req = { params: { file: backup.file } };
    expect(routes.get('GET /backups/:file')!(req, {})).toBeInstanceOf(Buffer);
    expect(routes.get('POST /backups/:file/verify')!(req, {})).toMatchObject({ ok: true, compatibility: { state: 'manual' } });
    const list = routes.get('GET /backups')!({}, {});
    expect(list.summary.lastFullAt).toBeUndefined();
    expect(list.backups[0].compatibility).toMatchObject({ state: 'manual', message: expect.stringContaining('人工') });
    expect(JSON.stringify(list)).not.toContain('sensitive runtime detail');
    expect(await create({ body: { baseSha256: backup.sha256 } }, {})).toMatchObject({ status: 409, error: expect.stringContaining('身份') });
    const uploadPath = path.join(dataDir, 'plugin-data/ext-maintenance/backups/2.4.0', backup.file);
    expect(routes.get('POST /restore/precheck')!({ body: { uploadPath, current } }, {})).toMatchObject({ status: 400, error: expect.stringContaining('人工') });
    expect(fs.readdirSync(dataDir).filter(file => file.startsWith('.restore-'))).toEqual([]);
  });

  it.each([1, 2])('protects the last identified full backup when updates disappears with %i slots', async maxBackupKeep => {
    const ctx = createMockCtx();
    extMaintenance.apply(ctx, { maxBackupKeep });
    const create = routes.get('POST /backup')!;
    const { backup } = await create({ body: {} }, {});
    ctx.updates = undefined;
    for (let i = 0; i < 2; i++) expect((await create({ body: {} }, {})).ok).toBe(maxBackupKeep > 1);
    const { backups } = routes.get('GET /backups')!({}, {});
    expect(backups).toHaveLength(maxBackupKeep);
    expect(backups.at(-1).sha256).toBe(backup.sha256);
    expect(routes.get('GET /backups/:file')!({ params: { file: backup.file } }, {})).toBeInstanceOf(Buffer);
  });

  it('rechecks same-number dev builds for cached slots, exported deltas, uploads and final apply before closing storage', async () => {
    const ctx = createMockCtx();
    const current = { ...ctx.updates.status().current, version: '2.7.0-dev', distribution: 'source', channel: 'dev', privateField: 'internal' };
    fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: current.version }));
    ctx.updates = { status: () => ({ current }) };
    ctx.storage.close = vi.fn();
    extMaintenance.apply(ctx);
    const create = routes.get('POST /backup')!;
    const list = routes.get('GET /backups')!;
    const precheck = routes.get('POST /restore/precheck')!;
    const apply = routes.get('POST /restore/apply')!;
    const samples = 'plugin-data/ext-persona-learn/samples.json';
    fs.mkdirSync(path.dirname(path.join(dataDir, samples)));
    fs.writeFileSync(path.join(dataDir, samples), '{"version":2,"samples":[]}');
    fs.writeFileSync(path.join(dataDir, 'plugin-data/ext-persona-learn/other.json'), '{"version":7}');
    const { backup } = await create({ body: { revision: 'b'.repeat(40) } }, {});
    const uploadPath = path.join(dataDir, 'plugin-data/ext-maintenance/backups', current.version, backup.file);
    const { stagingDir, manifest, compatibility } = precheck({ body: { uploadPath } }, {});
    expect(compatibility).toMatchObject({ state: 'matched', message: expect.stringContaining('工作树') });
    expect(manifest.build.revision).toBe(current.revision);
    expect(manifest.build).not.toHaveProperty('privateField');
    expect(manifest.coverage).toMatchObject({ pluginDataVersions: { [samples]: 2 }, pluginFiles: 2, unversionedPluginFiles: 1 });
    expect(list({}, {}).summary.lastFullAt).toBe(backup.createdAt);
    const manifestPath = path.join(stagingDir, 'manifest.json');
    const applyReq = { body: { stagingDir, scope: 'all', current: manifest.build } };
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, coverage: { ...manifest.coverage, pluginDataVersions: { [samples]: 3 } } }));
    expect(apply(applyReq, {})).toMatchObject({ status: 409, error: expect.stringContaining('插件数据版本') });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    current.revision = 'b'.repeat(40);
    expect(list({}, {}).backups[0].compatibility.state).toBe('blocked');
    expect(list({}, {}).summary.lastFullAt).toBeUndefined();
    const refusal = { ok: false, error: expect.stringContaining('提交不同') };
    expect(routes.get('POST /backups/:file/verify')!({ params: { file: backup.file } }, {})).toMatchObject(refusal);
    expect(await create({ body: { baseSha256: backup.sha256 } }, {})).toMatchObject(refusal);
    expect(precheck({ body: { uploadPath, build: manifest.build } }, {})).toMatchObject(refusal);
    expect(apply(applyReq, {})).toMatchObject(refusal);
    ctx.updates = undefined;
    expect(apply(applyReq, {})).toMatchObject({ status: 409, error: expect.stringContaining('人工') });
    expect(ctx.storage.close).not.toHaveBeenCalled();
    expect(ctx.lifecycle.restartBot).not.toHaveBeenCalled();
    expect(fs.readdirSync(dataDir).filter(file => file.startsWith('.pre-restore-'))).toEqual([]);
  });

  it('does not opt in to automatic snapshots; status is local, read-only and reports the actual coverage', async () => {
    vi.useFakeTimers();
    try {
      for (const autoBackupCron of [undefined, '', '25:00', ['00:00']]) {
        extMaintenance.apply(createMockCtx(), { autoBackupCron });
        const { summary } = routes.get('GET /backups')!({}, {});
        expect(summary).toMatchObject({ automatic: false, attention: [] });
        expect(summary.coverage).toContain('不含工作区目录、媒体原件');
        expect(routes.get('GET /diagnostics')!({}, {}).backup).toEqual(summary);
      }
      await vi.advanceTimersByTimeAsync(120_000);
      expect(backupCalls).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('reads only known numeric schema markers from snapshots and rechecks them on changed-base deltas and apply', async () => {
    const ctx = createMockCtx();
    let includeMarker = false;
    ctx.storage.db.backup = async (file: string) => writeSnapshot(file, db => {
      installStorageMeta(db);
      db.exec("INSERT INTO meta VALUES('schema_ver:private-secret','7'), ('schema_ver:other','private-secret')");
      if (includeMarker) db.exec(`${SHARING_DDL}; INSERT INTO meta VALUES('schema_ver:media-runtime','1')`);
    });
    extMaintenance.apply(ctx);
    const create = routes.get('POST /backup')!;
    const { backup } = await create({ body: {} }, {});
    const original = routes.get('GET /backups/:file')!({ params: { file: backup.file } }, {}) as Buffer;
    const entries = parseUstarTar(zlib.gunzipSync(original));
    const base = JSON.parse(entries.get('manifest.json')!.toString());
    expect(base.sqlitePluginVersions).toEqual({});
    expect(JSON.stringify(base)).not.toContain('private-secret');
    includeMarker = true;
    let delta = Buffer.alloc(0);
    await create({ body: { baseSha256: backup.sha256 } }, { end(bytes: Buffer) { delta = Buffer.from(bytes); } });
    const pair = (a: Buffer, b: Buffer) => {
      const size = Buffer.alloc(4);
      size.writeUInt32BE(a.length);
      const archivePath = path.join(rootDir, 'pair');
      fs.writeFileSync(archivePath, Buffer.concat([Buffer.from('KSH-PAIR-1:'), size, a, b]));
      return extMaintenance.preCheckRestore({ ctx, dataDir, archivePath });
    };
    const result = pair(original, delta);
    expect(result.manifest.sqlitePluginVersions).toEqual({ 'media-runtime': 1 });
    expect(JSON.stringify(result.manifest)).not.toContain('private-secret');
    fs.writeFileSync(path.join(result.stagingDir, 'manifest.json'), JSON.stringify({ ...result.manifest, sqlitePluginVersions: {} }));
    const closeDatabase = vi.fn();
    expect(() => extMaintenance.applyRestore({ dataDir, ctx, scope: 'memory', stagingDir: result.stagingDir, closeDatabase })).toThrow(/插件表版本/);
    expect(closeDatabase).not.toHaveBeenCalled();
    const pack = (map: Map<string, Buffer>) => extMaintenance.createTarGz([...map].map(([name, data]) => ({ name, data })));
    entries.set('manifest.json', Buffer.from(JSON.stringify({ ...base, sqlitePluginVersions: { 'media-runtime': 1 } })));
    const changed = pack(entries);
    const index = parseUstarTar(zlib.gunzipSync(delta));
    const metadata = JSON.parse(index.get('incremental-index')!.toString());
    index.set('incremental-index', Buffer.from(JSON.stringify({ ...metadata, base: createHash('sha256').update(changed).digest('hex') })));
    expect(() => pair(changed, pack(index))).toThrow(/插件表版本/);
  });

  it.each([
    "INSERT INTO meta VALUES('schema_ver:ext-knowledge-base','private-invalid')",
    "INSERT INTO meta VALUES('schema_ver:ext-cron','2')",
    'CREATE TABLE ext_research_calls(id INTEGER)',
  ])('refuses incomplete storage during drill, precheck and final apply without revealing metadata: %s', async sql => {
    const ctx = createMockCtx();
    extMaintenance.apply(ctx, { maxBackupKeep: 1 });
    const create = routes.get('POST /backup')!;
    const { backup } = await create({ body: {} }, {});
    const archivePath = path.join(dataDir, 'plugin-data/ext-maintenance/backups/2.4.0', backup.file);
    const { stagingDir, manifest } = extMaintenance.preCheckRestore({ ctx, dataDir, archivePath });
    const invalid = (db: DatabaseSync) => { installStorageMeta(db); db.exec(sql); };
    ctx.storage.db.backup = async (file: string) => writeSnapshot(file, invalid);
    const failed = await create({ body: {} }, {});
    expect(failed).toMatchObject({ ok: false, error: expect.stringContaining('插件表结构') });
    expect(JSON.stringify(failed)).not.toContain('private-invalid');
    expect(routes.get('GET /backups')!({}, {}).backups[0].sha256).toBe(backup.sha256);
    const file = path.join(stagingDir, 'memory.db');
    const db = new DatabaseSync(file);
    try { invalid(db); } finally { db.close(); }
    const data = fs.readFileSync(file);
    const spoof = { ...manifest, checksums: { 'memory.db': createHash('sha256').update(data).digest('hex') },
      sqlitePluginVersions: sql.includes('ext-cron') ? { 'ext-cron': 2 } : {} };
    const bytes = Buffer.from(JSON.stringify(spoof));
    fs.writeFileSync(path.join(stagingDir, 'manifest.json'), bytes);
    const upload = path.join(rootDir, 'broken.tar.gz');
    fs.writeFileSync(upload, extMaintenance.createTarGz([{ name: 'memory.db', data }, { name: 'manifest.json', data: bytes }]));
    expect(() => extMaintenance.preCheckRestore({ ctx, dataDir, archivePath: upload })).toThrow(/插件表结构/);
    const closeDatabase = vi.fn();
    expect(() => extMaintenance.applyRestore({ ctx, dataDir, stagingDir, scope: 'memory', closeDatabase })).toThrow(/插件表结构/);
    expect(closeDatabase).not.toHaveBeenCalled();
  });

  it('drills real WAL snapshots without staging live data, closing the database or leaving sidecars', async () => {
    const ctx = createMockCtx();
    ctx.storage.db.close = vi.fn();
    ctx.storage.db.backup = async (file: string) => writeSnapshot(file, db => db.exec('PRAGMA journal_mode=WAL'));
    const live = path.join(dataDir, 'memory.db');
    fs.writeFileSync(live, 'live');
    extMaintenance.apply(ctx);
    const result = await routes.get('POST /backup')!({ body: {} }, {});
    expect(result).toMatchObject({ ok: true, backup: { drill: { passed: true } } });
    expect(ctx.storage.db.close).not.toHaveBeenCalled();
    expect(ctx.lifecycle.restartBot).not.toHaveBeenCalled();
    expect(fs.readFileSync(live, 'utf8')).toBe('live');
    expect(fs.readdirSync(dataDir).some(file => file.startsWith('.restore-'))).toBe(false);
    expect(fs.readdirSync(path.join(dataDir, 'cache/ext-maintenance'))).toEqual([]);
  });

  it('never rolls a single valid copy on a failed snapshot, ledger check, index commit or redacted replacement', async () => {
    const ctx = createMockCtx();
    extMaintenance.apply(ctx, { maxBackupKeep: 1 });
    const create = routes.get('POST /backup')!;
    const first = await create({ body: {} }, {});
    const dir = path.join(dataDir, 'plugin-data/ext-maintenance/backups/2.4.0');
    const file = path.join(dir, first.backup.file);
    const index = path.join(dir, 'manifest.json');
    const original = fs.readFileSync(file);
    const before = fs.readFileSync(index, 'utf8');
    expect(await create({ body: { redact: true } }, {})).toMatchObject({ ok: false, status: 409 });
    const originalBackup = ctx.storage.db.backup;
    for (const invalid of [
      (dest: string) => { fs.writeFileSync(dest, 'partial'); throw new Error('backup interrupted'); },
      (dest: string) => fs.writeFileSync(dest, 'corrupt'),
      (dest: string) => writeSnapshot(dest, db => db.exec("DELETE FROM ledger_meta WHERE key='schema_version'")),
      (dest: string) => writeSnapshot(dest, db => db.exec("PRAGMA foreign_keys=OFF; INSERT INTO persona_sessions VALUES ('test','missing',1)")),
    ]) {
      ctx.storage.db.backup = invalid;
      expect(await create({ body: {} }, {})).toMatchObject({ ok: false, status: 500 });
      expect(fs.readFileSync(index, 'utf8')).toBe(before);
      expect(fs.readFileSync(file)).toEqual(original);
      expect(fs.readdirSync(path.join(dataDir, 'cache/ext-maintenance'))).toEqual([]);
    }
    ctx.storage.db.backup = originalBackup;
    const rename = fs.renameSync;
    const failPublish = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (target === index) throw new Error('index write failure');
      rename(source, target);
    });
    try {
      expect(await create({ body: {} }, {})).toMatchObject({ ok: false });
      expect(fs.readFileSync(index, 'utf8')).toBe(before);
      expect(fs.readFileSync(file)).toEqual(original);
      expect(fs.readdirSync(dir).sort()).toEqual([first.backup.file, 'manifest.json']);
    } finally { failPublish.mockRestore(); }
    const { summary } = routes.get('GET /backups')!({}, {});
    expect(summary.lastFullAt).toBe(first.backup.createdAt);
    expect(summary.attention.join('')).toContain('未轮换');
    expect(JSON.stringify(summary)).not.toContain(rootDir);
  });

  it('acknowledges a scheduled day only after a valid drill and waits for outstanding work on disposal', async () => {
    vi.useFakeTimers();
    try {
      const ctx = createMockCtx();
      const good = ctx.storage.db.backup;
      ctx.storage.db.backup = async (dest: string) => fs.writeFileSync(dest, 'bad');
      extMaintenance.apply(ctx, { autoBackupCron: '00:00' });
      await vi.advanceTimersByTimeAsync(31_000);
      const list = routes.get('GET /backups')!;
      expect(list({}, {})).toMatchObject({ lastAutoDay: '', backups: [] });
      ctx.storage.db.backup = good;
      await vi.advanceTimersByTimeAsync(31_000);
      expect(list({}, {})).toMatchObject({ backups: [{ state: 'passed' }], summary: { attention: [] } });
      expect(list({}, {}).lastAutoDay).not.toBe('');
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      ctx.storage.db.backup = async (dest: string) => { await gate; await good(dest); };
      const job = routes.get('POST /backup')!({ body: {} }, {});
      const disposed = disposers.pop()!();
      release();
      await disposed;
      expect(await job).toMatchObject({ ok: false });
      expect(list({}, {}).backups).toHaveLength(1);
      expect(fs.readdirSync(path.join(dataDir, 'cache/ext-maintenance'))).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('treats old records as unchecked and rejects changed slots even when a valid tar is substituted', async () => {
    extMaintenance.apply(createMockCtx());
    const { backup } = await routes.get('POST /backup')!({ body: {} }, {});
    const dir = path.join(dataDir, 'plugin-data/ext-maintenance/backups/2.4.0');
    const index = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(index, 'utf8'));
    delete manifest.items[0].drill;
    fs.writeFileSync(index, JSON.stringify(manifest));
    const list = routes.get('GET /backups')!;
    const verify = routes.get('POST /backups/:file/verify')!;
    const req = { params: { file: backup.file } };
    expect(list({}, {}).backups[0].state).toBe('unchecked');
    expect(verify(req, {}).ok).toBe(true);
    expect(list({}, {}).backups[0].state).toBe('passed');
    fs.writeFileSync(path.join(dir, backup.file), extMaintenance.createTarGz([{ name: 'memory.db', data: Buffer.from('bad') }]));
    expect(list({}, {}).backups[0].state).toBe('changed');
    expect(verify(req, {}).ok).toBe(false);
    expect(routes.get('GET /backups/:file')!(req, {})).toMatchObject({ status: 409 });
    expect(await routes.get('POST /backup')!({ body: { baseSha256: backup.sha256 } }, {})).toMatchObject({ ok: false });
    expect(list({}, {}).summary.lastFullAt).toBeUndefined();
  });

  it('retains a verified full baseline ahead of changed and redacted slots without indexing unknown files', async () => {
    extMaintenance.apply(createMockCtx(), { maxBackupKeep: 2 });
    const create = routes.get('POST /backup')!;
    const first = (await create({ body: {} }, {})).backup;
    const newer = (await create({ body: {} }, {})).backup;
    const dir = path.join(dataDir, 'plugin-data/ext-maintenance/backups/2.4.0');
    const orphan = 'backup-slot-98.tar.gz';
    fs.writeFileSync(path.join(dir, orphan), 'not indexed');
    fs.writeFileSync(path.join(dir, newer.file), 'bad');
    expect(routes.get('GET /backups/:file')!({ params: { file: orphan } }, {})).toMatchObject({ status: 400 });
    for (let i = 0; i < 2; i++) {
      const result = await create({ body: { redact: true } }, {});
      expect(result.backups).toMatchObject([{ redacted: true }, { sha256: first.sha256 }]);
      expect(fs.existsSync(path.join(dir, first.file))).toBe(true);
    }
    expect(fs.readFileSync(path.join(dir, orphan), 'utf8')).toBe('not indexed');
    const original = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    fs.writeFileSync(path.join(dataDir, 'system.json'), 'not-json');
    expect(await create({ body: {} }, {})).toMatchObject({ ok: false });
    expect(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).toBe(original);
  });

  it.each(['all', 'plugins', 'timestamp'] as const)('revalidates the only full base before redacted rotation after %s changes', async scope => {
    const ctx = createMockCtx();
    extMaintenance.apply(ctx, { maxBackupKeep: 2 });
    const create = routes.get('POST /backup')!;
    const list = routes.get('GET /backups')!;
    const dir = path.join(dataDir, 'plugin-data/ext-maintenance/backups/2.4.0');
    const plugin = path.join(dataDir, 'plugin-data/ext-demo/settings.json');
    fs.mkdirSync(path.dirname(plugin));
    fs.writeFileSync(plugin, '{"mode":"snapshot"}');
    const full = (await create({ body: {} }, {})).backup;
    const file = path.join(dir, full.file);
    const original = fs.readFileSync(file);
    const first = (await create({ body: { redact: true } }, {})).backup;
    expect(list({}, {}).backups).toMatchObject([{ file: first.file }, { file: full.file, state: 'passed' }]);
    if (scope !== 'timestamp') {
      fs.writeFileSync(plugin, '{"mode":"later"}');
      const { stagingDir } = extMaintenance.preCheckRestore({ ctx, dataDir, archivePath: file });
      const applied = extMaintenance.applyRestore({ ctx, dataDir, stagingDir, scope });
      expect(applied.preservedFiles).toContain('plugin-data/ext-maintenance/backups');
      expect(fs.readFileSync(plugin, 'utf8')).toBe('{"mode":"snapshot"}');
    }
    // 保证低精度文件系统下也能稳定复现复制件时间戳变化。
    if (scope === 'timestamp' || list({}, {}).backups[1].state !== 'changed') fs.utimesSync(file, 1, 1);
    expect(list({}, {}).backups[1].state).toBe('changed');
    const second = await create({ body: { redact: true } }, {});
    expect(second.ok).toBe(true);
    expect(list({}, {}).backups).toMatchObject([
      { file: second.backup.file, redacted: true },
      { file: full.file, sha256: full.sha256, redacted: false, state: 'passed' },
    ]);
    expect(fs.existsSync(path.join(dir, first.file))).toBe(false);
    let delta = Buffer.alloc(0);
    await create({ body: { baseSha256: full.sha256 } }, { end(bytes: Buffer) { delta = Buffer.from(bytes); } });
    const index = parseUstarTar(zlib.gunzipSync(delta)).get('incremental-index')!;
    expect(JSON.parse(index.toString()).base).toBe(full.sha256);
    expect(fs.readFileSync(file)).toEqual(original);
  });

  it('rejects redacted rotation without changing either slot if the last full base cannot be verified', async () => {
    extMaintenance.apply(createMockCtx(), { maxBackupKeep: 2 });
    const create = routes.get('POST /backup')!;
    const dir = path.join(dataDir, 'plugin-data/ext-maintenance/backups/2.4.0');
    const full = (await create({ body: {} }, {})).backup;
    const first = (await create({ body: { redact: true } }, {})).backup;
    const index = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    const bytes = Buffer.alloc(full.size);
    fs.writeFileSync(path.join(dir, full.file), bytes);
    fs.utimesSync(path.join(dir, full.file), 1, 1);
    expect(await create({ body: { redact: true } }, {})).toMatchObject({ ok: false });
    expect(fs.readdirSync(dir).sort()).toEqual([full.file, first.file, 'manifest.json'].sort());
    expect(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).toBe(index);
    expect(fs.readFileSync(path.join(dir, full.file))).toEqual(bytes);
  });

  it('rejects stale list actions before any download, verification, deletion or restore staging', async () => {
    extMaintenance.apply(createMockCtx(), { maxBackupKeep: 1 });
    const create = routes.get('POST /backup')!;
    const dir = path.join(dataDir, 'plugin-data/ext-maintenance/backups/2.4.0');
    const first = (await create({ body: {} }, {})).backup;
    await create({ body: {} }, {});
    fs.writeFileSync(path.join(dataDir, 'system.json'), '{"mode":"C"}');
    const latest = (await create({ body: {} }, {})).backup;
    expect(latest.file).not.toBe(first.file);
    expect(latest.sha256).not.toBe(first.sha256);
    const index = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    const bytes = fs.readFileSync(path.join(dir, latest.file));
    const uploadPath = path.join(rootDir, 'precheck.json');
    for (const file of [first.file, latest.file]) {
      fs.writeFileSync(uploadPath, JSON.stringify({ file }));
      const headers = { 'if-match': `"${first.sha256}"`, 'content-type': 'application/json' };
      for (const route of ['GET /backups/:file', 'POST /backups/:file/verify', 'DELETE /backups/:file', 'POST /restore/precheck']) {
        const result = routes.get(route)!({ params: { file }, headers, body: { uploadPath } }, {});
        expect(result).toMatchObject({ ok: false, status: 409 });
      }
    }
    expect(routes.get('DELETE /backups/:file')!({ params: { file: first.file } }, {})).toMatchObject({ status: 404 });
    expect(fs.readdirSync(dataDir).some(file => file.startsWith('.restore-'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).toBe(index);
    expect(fs.readFileSync(path.join(dir, latest.file))).toEqual(bytes);

    // 新面板持有当前摘要，旧客户端不带条件时仍可按当前文件名读取。
    const params = { file: latest.file };
    const headers = { 'if-match': `"${latest.sha256}"`, 'content-type': 'application/json' };
    const read = routes.get('GET /backups/:file')!;
    expect(read({ params, headers }, {})).toEqual(bytes);
    expect(read({ params }, {})).toEqual(bytes);
    expect(routes.get('POST /backups/:file/verify')!({ params, headers }, {})).toMatchObject({ ok: true });
    expect(routes.get('POST /restore/precheck')!({ headers, body: { uploadPath } }, {})).toMatchObject({ ok: true });
    expect(routes.get('DELETE /backups/:file')!({ params, headers }, {})).toMatchObject({ ok: true });
    expect((await create({ body: {} }, {})).backup.slot).toBeGreaterThan(latest.slot);
  });

  describe('checkBackupMedia on isolated snapshots', () => {
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    const inspect = (populate: (db: DatabaseSync) => void) => {
      const file = path.join(rootDir, 'snapshot.db');
      writeSnapshot(file, db => {
        db.exec(`BEGIN; ${SHARING_DDL};`);
        populate(db);
        db.exec('COMMIT');
      });
      const snapshot = new DatabaseSync(file, { readOnly: true });
      try { return checkBackupMedia(snapshot, dataDir); }
      finally { snapshot.close(); }
    };
    const assets = (db: DatabaseSync) => db.prepare(`INSERT INTO media_assets
      (sha256,ext,mime,bytes,role,scope_key,visibility,review_status,created_at)
      VALUES (?,?,'image/png',?,'meme','global','public','approved',?)`);

    it('does not infer visibility from an absent, incompatible or unreadable sharing table', () => {
      const db = new DatabaseSync(':memory:');
      try {
        expect(checkBackupMedia(db, dataDir)).toBeUndefined();
        db.exec('CREATE TABLE media_meme_shares(public_seq INTEGER)');
        expect(checkBackupMedia(db, dataDir)).toBeUndefined();
      } finally { db.close(); }
      expect(checkBackupMedia(db, dataDir)).toBeUndefined();
    });

    it('caps the newest sample at 100 and skips malformed or over-budget inputs before touching files', () => {
      const report = inspect(db => {
        const insert = assets(db);
        insert.run(sha('oldest'), 'png', 1, 0);
        for (let i = 1; i <= 96; i++) insert.run(sha(String(i)), 'png', 1, i);
        insert.run('../invalid', 'png', 1, 97);
        insert.run(sha('extension'), '../png', 1, 98);
        insert.run(sha('negative'), 'png', -1, 99);
        insert.run(sha('oversized'), 'png', 16 * 1024 * 1024 + 1, 100);
      });
      expect(report).toEqual(fs.constants.O_NOFOLLOW
        ? { matched: 0, mismatch: 0, missing: 96, unchecked: 4, limited: true } : undefined);
      expect(fs.existsSync(path.join(dataDir, 'media'))).toBe(false);
    });

    it('distinguishes size and digest discrepancies from inaccessible originals without repairing them', () => {
      const original = (text: string) => path.join(dataDir, 'media/blobs', sha(text).slice(0, 2), `${sha(text)}.png`);
      const large = 'x'.repeat(65_537);
      const report = inspect(db => {
        const insert = assets(db);
        for (const text of [large, 'wrong', 'size', 'linked']) {
          const file = original(text);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, text === 'wrong' ? 'other' : text);
          if (text === 'linked') fs.linkSync(file, path.join(rootDir, 'other-link'));
          insert.run(sha(text), 'png', text === 'size' ? 3 : text.length, 1);
        }
      });
      expect(report).toEqual(fs.constants.O_NOFOLLOW
        ? { matched: 1, mismatch: 2, missing: 0, unchecked: 1, limited: false } : undefined);
      expect(fs.readFileSync(original('wrong'), 'utf8')).toBe('other');
      expect(fs.readFileSync(original('size'), 'utf8')).toBe('size');
      expect(fs.statSync(original('linked')).nlink).toBe(2);
    });
  });

  it('reports bounded independent public media only, never follows links, exports paths or modifies originals', async () => {
    const ctx = createMockCtx();
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    const original = (text: string) => path.join(dataDir, 'media/blobs', sha(text).slice(0, 2), `${sha(text)}.png`);
    for (const text of ['good', 'wrong', 'link']) fs.mkdirSync(path.dirname(original(text)), { recursive: true });
    fs.writeFileSync(original('good'), 'good');
    fs.writeFileSync(original('wrong'), 'other');
    const outside = path.join(rootDir, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, original('link'), 'junction');
    let shares = false;
    ctx.storage.db.backup = async (dest: string) => writeSnapshot(dest, db => {
      db.exec('BEGIN');
      const insert = db.prepare(`INSERT INTO media_assets (sha256,ext,mime,bytes,role,scope_key,visibility,review_status,created_at,source_atom_id)
        VALUES (?, 'png', 'image/png', ?, 'meme', ?, ?, ?, 1, ?)`);
      for (const text of ['good', 'wrong', 'link', 'missing', 'shared']) insert.run(sha(text), text.length, 'global', 'public', 'approved', null);
      insert.run(sha('private'), 7, 'web:private:secret', 'private', 'approved', null);
      insert.run(sha('group'), 5, 'qq:group:1', 'group_shared', 'approved', null);
      insert.run(sha('pending'), 7, 'global', 'public', 'pending', null);
      insert.run(sha('legacy'), 6, 'global', 'public', 'approved', 'from-persona');
      if (shares) {
        installStorageMeta(db);
        db.exec(`${SHARING_DDL}; INSERT INTO meta VALUES('schema_ver:media-runtime','1')`);
        db.prepare('INSERT INTO media_meme_shares VALUES (7,5,1,?)').run('a'.repeat(64));
      }
      db.exec('COMMIT');
    });
    extMaintenance.apply(ctx);
    const create = routes.get('POST /backup')!;
    expect((await create({ body: {} }, {})).backup.drill.media).toBeUndefined();
    shares = true;
    expect((await create({ body: {} }, {})).ok).toBe(true);
    const { summary } = routes.get('GET /backups')!({}, {});
    if (fs.constants.O_NOFOLLOW) {
      expect(summary.media).toEqual({ matched: 1, mismatch: 1, missing: 1, unchecked: 1, limited: false });
      expect(summary.attention.join('')).toContain('公共素材');
    } else expect(summary.media).toBeUndefined();
    expect(JSON.stringify(summary)).not.toContain(sha('wrong'));
    expect(JSON.stringify(summary)).not.toContain('secret');
    expect(fs.readFileSync(original('wrong'), 'utf8')).toBe('other');
    expect(fs.lstatSync(original('link')).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('exports desensitized diagnostics package with zero plaintext secrets', () => {
    fs.writeFileSync(
      path.join(dataDir, 'endpoints.json'),
      JSON.stringify({
        endpoints: [
          {
            id: 'deepseek',
            apiKey: 'sk-PlaintextDeepSeekSecretKey999',
            headers: { Authorization: 'Bearer SuperSecretBearerToken111' },
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dataDir, 'plugin-configs.json'),
      JSON.stringify({
        'adapter-onebot': { accessToken: 'OneBotSecretToken222', wsUrl: 'ws://127.0.0.1:3001' },
        'ext-github': { githubToken: 'ghp_PlaintextGithubPatToken333333' },
      }),
    );
    fs.writeFileSync(
      path.join(dataDir, 'system.json'),
      JSON.stringify({
        timezone: 'Asia/Shanghai',
        webuiPasswordHash: 'scrypt$PlaintextPasswordHash444',
      }),
    );
    fs.writeFileSync(
      path.join(rootDir, 'core', '.boot-state.json'),
      JSON.stringify({
        currentSlot: 'A',
        webhookSecret: 'BootWebhookSecret555',
      }),
    );

    const ctx = createMockCtx();
    extMaintenance.apply(ctx, { enableTotp: false, maxBackupKeep: 7 });

    const getDiag = routes.get('GET /diagnostics')!;
    const diag = getDiag({}, {});
    expect(diag.ok).toBe(true);
    expect(diag.env.node).toBe(process.version);
    expect(diag.plugins).toHaveLength(2);
    expect(diag.endpoints.endpoints[0].apiKey).toBe('***REDACTED***');
    expect(diag.endpoints.endpoints[0].headers.Authorization).toBe('***REDACTED***');
    expect(diag.pluginConfigs['adapter-onebot'].accessToken).toBe('***REDACTED***');
    expect(diag.pluginConfigs['adapter-onebot'].wsUrl).toBe('ws://127.0.0.1:3001');
    expect(diag.pluginConfigs['ext-github'].githubToken).toBe('***REDACTED***');
    expect(diag.system.webuiPasswordHash).toBe('***REDACTED***');
    expect(diag.bootState.webhookSecret).toBe('***REDACTED***');

    const fullJson = JSON.stringify(diag);
    expect(fullJson).not.toContain('sk-PlaintextDeepSeekSecretKey999');
    expect(fullJson).not.toContain('SuperSecretBearerToken111');
    expect(fullJson).not.toContain('OneBotSecretToken222');
    expect(fullJson).not.toContain('ghp_PlaintextGithubPatToken333333');
    expect(fullJson).not.toContain('PlaintextPasswordHash444');
    expect(fullJson).not.toContain('BootWebhookSecret555');
  });

  it('sets up, verifies, enforces via shared WebUI state, and disables TOTP 2FA', async () => {
    const ctx = createMockCtx();
    const config = { enableTotp: false, autoBackupCron: '', maxBackupKeep: 7 };
    extMaintenance.apply(ctx, config);

    const store: TotpStateStore = ctx.webui.totpState;
    const authenticate = (code?: string) => !store.enabled || store.verifyCodeOrConsumeRecovery(code);
    const setupRoute = routes.get('POST /totp/setup')!;
    const verifyRoute = routes.get('POST /totp/verify')!;

    // Before enabling 2FA, authentication passes freely
    expect(authenticate()).toBe(true);

    // Setup TOTP
    const setupRes = setupRoute({ body: {} }, {});
    expect(setupRes.ok).toBe(true);
    expect(setupRes.secret).toMatch(/^[A-Z2-7]+$/);
    expect(setupRes.otpauthUrl).toBe(`otpauth://totp/Kenshio:admin?secret=${setupRes.secret}&issuer=Kenshio`);

    // Wrong verification code fails to enable
    const badVerify = verifyRoute({ body: { code: '000000' } }, {});
    if (extMaintenance.generateTotp(setupRes.secret) !== '000000') {
      expect(badVerify.ok).toBe(false);
      expect(badVerify.enabled).toBe(false);
    }

    // Valid verification code enables 2FA
    const validCode = extMaintenance.generateTotp(setupRes.secret);
    const okVerify = verifyRoute({ body: { code: validCode } }, {});
    expect(okVerify).toMatchObject({ ok: true, enabled: true });
    expect(okVerify.recoveryCodes).toHaveLength(8);

    // Now authentication blocks missing or invalid TOTP code
    expect(authenticate()).toBe(false);
    expect(authenticate('invalid')).toBe(false);

    // The login check accepts the current step only once, regardless of the input field.
    expect(authenticate(validCode)).toBe(true);
    expect(authenticate(validCode)).toBe(false);

    // Disable 2FA with valid code
    const disableRes = verifyRoute({ body: { code: validCode, action: 'disable' } }, {});
    expect(disableRes).toMatchObject({ ok: true, enabled: false });
    expect(authenticate()).toBe(true);
  });

  it('keeps the process alive when the scheduled auto-backup rejects', async () => {
    const ctx = createMockCtx();
    ctx.storage.db.backup = async () => {
      throw new Error('ENOSPC: no space left on device');
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.on('unhandledRejection', onUnhandled);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 16, 9, 30, 5));
    let errCalls: unknown[][] = [];
    try {
      extMaintenance.apply(ctx, { enableTotp: false, autoBackupCron: '09:30', maxBackupKeep: 2 });
      await vi.advanceTimersByTimeAsync(31_000);
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      // mockRestore() 会清空 mock.calls，断言所需的调用记录必须先快照
      errCalls = [...errSpy.mock.calls];
      process.off('unhandledRejection', onUnhandled);
      errSpy.mockRestore();
      vi.useRealTimers();
    }

    // 定时器里的自动备份失败只应被记录，不能变成未处理拒绝（Node 会因此直接退出进程）
    expect(pragmaCalls).toContain('wal_checkpoint(PASSIVE)');
    expect(unhandled).toHaveLength(0);
    expect(errCalls.some((call) => String(call[0]).includes('ext-maintenance'))).toBe(true);
  });

  describe('ext-maintenance: P2-5/P2-6/P2-7 regression (timezone / TOTP persistence / metadata redaction)', () => {
    it('reads the auto-backup timezone from system.json, persists lastAutoDay and does not re-run after reload', async () => {
      fs.writeFileSync(path.join(dataDir, 'system.json'), JSON.stringify({ timezone: 'UTC' }));
      vi.useFakeTimers();
      try {
        // 2026-03-16 09:30:05 UTC：只有按 system.json 时区算 HH:mm 才会命中 09:30
        vi.setSystemTime(new Date(Date.UTC(2026, 2, 16, 9, 30, 5)));
        extMaintenance.apply(createMockCtx(), { enableTotp: false, autoBackupCron: '09:30', maxBackupKeep: 2 });
        await vi.advanceTimersByTimeAsync(31_000);
        expect(pragmaCalls).toHaveLength(1);
        const statePath = path.join(dataDir, 'plugin-data', 'ext-maintenance', 'backup-state.json');
        expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).lastAutoDay).toBe('2026-03-16');
  
        // 模拟插件重载：lastAutoDay 从磁盘恢复，同一时区日绝不重复备份（旧实现只在内存）
        extMaintenance.apply(createMockCtx(), { enableTotp: false, autoBackupCron: '09:30', maxBackupKeep: 2 });
        await vi.advanceTimersByTimeAsync(31_000);
        expect(pragmaCalls).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });
  
    it('catches up a missed auto-backup window in the same zoned day (previously equality-only check)', async () => {
      fs.writeFileSync(path.join(dataDir, 'system.json'), JSON.stringify({ timezone: 'UTC' }));
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(Date.UTC(2026, 2, 16, 9, 30, 5))); // 配置 09:00，10 分钟后启动 → 必须补跑一次
        extMaintenance.apply(createMockCtx(), { enableTotp: false, autoBackupCron: '09:00', maxBackupKeep: 2 });
        await vi.advanceTimersByTimeAsync(31_000);
        expect(pragmaCalls.length).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });
  
    it('keeps TOTP disabled across reload when security-totp.json says disabled (schema enableTotp=true must not resurrect 2FA)', async () => {
      const config = { enableTotp: true, autoBackupCron: '', maxBackupKeep: 2 };
      extMaintenance.apply(createMockCtx(), config);
      const setup = routes.get('POST /totp/setup')!;
      const verify = routes.get('POST /totp/verify')!;
      const setupRes = setup({ body: {} }, {});
      expect(setupRes.ok).toBe(true);
      const enableCode = extMaintenance.generateTotp(setupRes.secret);
      expect(verify({ body: { code: enableCode } }, {})).toMatchObject({ ok: true, enabled: true });
      const hookEnabled = async (req: any) => {
        return new TotpStateStore(path.join(dataDir, 'plugin-data', 'ext-maintenance', 'security-totp.json'))
          .verifyCodeOrConsumeRecovery(req?.body?.code);
      };
      expect(await hookEnabled({ body: {}, headers: {} })).toBe(false);
  
      const disableCode = extMaintenance.generateTotp(setupRes.secret);
      expect(verify({ body: { code: disableCode, action: 'disable' } }, {})).toMatchObject({ ok: true, enabled: false });
  
      // 模拟重启/重载：security-totp.json 是唯一事实源，schema 默认 enableTotp=true 不得重新打开 2FA
      extMaintenance.apply(createMockCtx(), config);
      const hookAfterReload = async (_req: any) => {
        return !new TotpStateStore(path.join(dataDir, 'plugin-data', 'ext-maintenance', 'security-totp.json')).enabled;
      };
      expect(await hookAfterReload({ body: {}, headers: {} })).toBe(true);
    });
  
    it('redacts schema.secret fields even with custom names (cookie / vapidPrivate) via plugin-schemas.json metadata', () => {
      fs.writeFileSync(
        path.join(dataDir, 'plugin-schemas.json'),
        JSON.stringify({ version: 1, plugins: { 'ext-custom': ['cookie', 'vapidPrivate'] } }),
      );
      fs.writeFileSync(
        path.join(dataDir, 'plugin-configs.json'),
        JSON.stringify({ 'ext-custom': { enabled: true, config: { cookie: 'PlainCookieValue123', vapidPrivate: 'PlainVapidPrivate456', mode: 'normal' } } }),
      );
      extMaintenance.apply(createMockCtx(), { enableTotp: false, maxBackupKeep: 7 });
      const diag = routes.get('GET /diagnostics')!({}, {});
      expect(diag.pluginConfigs['ext-custom'].config.cookie).toBe('***REDACTED***');
      expect(diag.pluginConfigs['ext-custom'].config.vapidPrivate).toBe('***REDACTED***');
      expect(diag.pluginConfigs['ext-custom'].config.mode).toBe('normal');
      expect(JSON.stringify(diag)).not.toContain('PlainCookieValue123');
      expect(JSON.stringify(diag)).not.toContain('PlainVapidPrivate456');
    });
  
    it('excludes TOTP secret and endpoints from default (non-redact) backups', async () => {
      fs.writeFileSync(path.join(dataDir, 'system.json'), JSON.stringify({ timezone: 'Asia/Shanghai' }));
      fs.writeFileSync(path.join(dataDir, 'endpoints.json'), JSON.stringify({ endpoints: [{ apiKey: 'sk-LeakInBackup999999' }] }));
      const pluginDir = path.join(dataDir, 'plugin-data', 'ext-maintenance');
      fs.mkdirSync(pluginDir, { recursive: true });
      const secret = extMaintenance.base32Encode(Buffer.from('fixed test secret'));
      fs.writeFileSync(path.join(pluginDir, 'security-totp.json'), JSON.stringify({ secret, enabled: true }));
      extMaintenance.apply(createMockCtx(), { enableTotp: false, maxBackupKeep: 2 });
  
      await routes.get('POST /backup')!({ body: {} }, {});
      let body: Buffer | undefined;
      routes.get('GET /backups/:file')!(
        { params: { file: 'backup-slot-0.tar.gz' } },
        { writeHead() {}, end(buf: Buffer) { body = buf; } },
      );
      const entries = parseUstarTar(zlib.gunzipSync(body!));
      expect(entries.has('endpoints.json')).toBe(false);
      expect(entries.has('plugin-data/ext-maintenance/security-totp.json')).toBe(false);
      expect(entries.has('system.json')).toBe(true);
      expect(entries.get('system.json')!.toString('utf8')).toContain('Asia/Shanghai');
    });
  });

describe('ext-maintenance v2.1.4: single-flight / verify / delete / integrity / recovery', () => {
  it('MAINT-V214-01: concurrent backups return 409 and leave no temp archive', async () => {
    const ctx = createMockCtx();
    const pluginDir = path.join(dataDir, 'plugin-data', 'ext-maintenance');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    ctx.storage.db.backup = async (dest: string) => {
      await gate;
      backupCalls.push(dest);
      writeSnapshot(dest);
    };
    extMaintenance.apply(ctx, { enableTotp: false, maxBackupKeep: 2 });
    const first = routes.get('POST /backup')!({ body: {} }, {});
    let status = 0;
    let body = '';
    const second = routes.get('POST /backup')!({ body: {} }, {
      writeHead(s: number) { status = s; },
      end(chunk: string) { body = chunk; },
    });
    expect(await second).toBeUndefined();
    expect(status).toBe(409);
    expect(body).toContain('已有备份任务');
    release();
    const done = await first;
    expect(done.ok).toBe(true);
    const files = fs.readdirSync(path.join(pluginDir, 'backups', '2.4.0'));
    expect(files.filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('keeps old archives and their index untouched across slot rotation', async () => {
    extMaintenance.apply(createMockCtx(), { maxBackupKeep: 1 });
    const dir = path.join(dataDir, 'plugin-data', 'ext-maintenance', 'backups');
    const old = ['manifest.json', 'backup-slot-0.tar.gz', 'backup-slot-99.tar.gz'];
    for (const file of old) fs.writeFileSync(path.join(dir, file), 'untouched');
    const backup = routes.get('POST /backup')!;
    expect(await backup({ body: {} }, {})).toMatchObject({ ok: true });
    expect(await backup({ body: {} }, {})).toMatchObject({ ok: true });
    for (const file of old) expect(fs.readFileSync(path.join(dir, file), 'utf8')).toBe('untouched');
    const index = path.join(dir, '2.4.0', 'manifest.json');
    fs.writeFileSync(index, '{"items":[{}]}');
    expect(await backup({ body: {} }, {})).toMatchObject({ ok: false });
    expect(fs.readFileSync(index, 'utf8')).toBe('{"items":[{}]}');
  });

  it('MAINT-V214-02: verifies, deletes, and cleans stale slot files', async () => {
    const ctx = createMockCtx();
    const config = { enableTotp: false, maxBackupKeep: 2 };
    fs.writeFileSync(path.join(dataDir, 'memory.db'), 'SQLITE_MEMORY');
    extMaintenance.apply(ctx, config);
    const postBackup = routes.get('POST /backup')!;
    const getBackups = routes.get('GET /backups')!;
    await postBackup({ body: {} }, {});
    await postBackup({ body: {} }, {});
    const verify = routes.get('POST /backups/:file/verify')!;
    const verified = verify({ params: { file: 'backup-slot-0.tar.gz' } }, {});
    expect(verified.ok).toBe(true);
    expect(verified.entries).toBeGreaterThan(0);
    expect(verified.matchesManifest).toBe(true);

    const integrity = routes.get('POST /integrity-check')!({}, {});
    expect(integrity.ok).toBe(true);
    expect(integrity.quickCheck).toEqual({ ok: true, result: 'ok' });
    expect(integrity.sizes.memory.bytes).toBeGreaterThan(0);
    expect(integrity.sizes.note).toContain('data/media/blobs');

    // 调小 maxKeep 后，下一次备份应清掉不再被引用的 slot 文件。
    config.maxBackupKeep = 1;
    await postBackup({ body: {} }, {});
    expect(fs.existsSync(path.join(dataDir, 'plugin-data', 'ext-maintenance', 'backups', '2.4.0', 'backup-slot-1.tar.gz'))).toBe(false);
    const list = getBackups({}, {});
    expect(list.backups).toHaveLength(1);

    const del = routes.get('DELETE /backups/:file')!;
    const removed = del({ params: { file: list.backups[0].file } }, {});
    expect(removed.ok).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'plugin-data', 'ext-maintenance', 'backups', '2.4.0', list.backups[0].file))).toBe(false);
    expect(getBackups({}, {}).backups).toHaveLength(0);
  });

  it('MAINT-V214-03: TOTP rotation requires current code/recovery code and recovery codes are one-time hashes', async () => {
    const ctx = createMockCtx();
    extMaintenance.apply(ctx, { enableTotp: false, maxBackupKeep: 2 });
    const setup = routes.get('POST /totp/setup')!;
    const verify = routes.get('POST /totp/verify')!;
    const initial = setup({ body: {} }, {});
    const enabled = verify({ body: { code: extMaintenance.generateTotp(initial.secret) } }, {});
    expect(enabled.ok).toBe(true);
    const recoveryCodes: string[] = enabled.recoveryCodes;
    expect(recoveryCodes).toHaveLength(8);

    const totpFile = path.join(dataDir, 'plugin-data', 'ext-maintenance', 'security-totp.json');
    const stored = fs.readFileSync(totpFile, 'utf8');
    for (const code of recoveryCodes) expect(stored).not.toContain(code);
    expect(JSON.parse(stored).recoveryHashes).toHaveLength(8);

    const blocked = setup({ body: {} }, {});
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('当前 6 位动态码');

    const rotated = setup({ body: { recoveryCode: recoveryCodes[0] } }, {});
    expect(rotated.ok).toBe(true);
    expect(rotated.recoveryCodesRemaining).toBe(7);
    const reused = setup({ body: { recoveryCode: recoveryCodes[0] } }, {});
    expect(reused.ok).toBe(false);

    const next = verify({ body: { code: extMaintenance.generateTotp(rotated.secret) } }, {});
    expect(next.ok).toBe(true);
    expect(next.recoveryCodes).toHaveLength(8);
    expect(next.recoveryCodes[0]).not.toBe(recoveryCodes[1]);
  });
});
});
