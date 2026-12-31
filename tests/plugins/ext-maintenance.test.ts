import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as extMaintenance from '../../plugins/ext-maintenance.ts';
import { TotpStateStore } from '../../src/plugins/webui/totp-state.ts';
import { StorageSqliteService } from '../../src/plugins/storage-sqlite/index.ts';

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
            fs.writeFileSync(dest, 'SQLITE3_SNAPSHOT_CONTENT_V1');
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
    expect(removedCacheFiles).toContain('memory-snapshot.db');
    expect(fs.existsSync(path.join(dataDir, 'cache', 'ext-maintenance', 'memory-snapshot.db'))).toBe(false);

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
    expect(entries.get('memory.db')?.toString('utf8')).toBe('SQLITE3_SNAPSHOT_CONTENT_V1');
    expect(JSON.parse(entries.get('system.json')!.toString('utf8'))).toEqual({ timezone: 'Asia/Shanghai' });
    expect(JSON.parse(entries.get('plugin-data/ext-other/notes.json')!.toString('utf8'))).toEqual({ hello: 'world' });
    // Ensure cache and own backups directory are excluded
    for (const key of entries.keys()) {
      expect(key.startsWith('cache/')).toBe(false);
      expect(key.includes('ext-maintenance/backups')).toBe(false);
    }

    // Slot 1 backup & Slot 0 rotation overwrite (maxBackupKeep = 2)
    const res1 = await postBackup({ body: {} }, {});
    expect(res1.backup.slot).toBe(1);
    expect(res1.backup.file).toBe('backup-slot-1.tar.gz');

    const res2 = await postBackup({ body: { redact: true } }, {});
    expect(res2.backup.slot).toBe(0);
    expect(res2.backup.file).toBe('backup-slot-0.tar.gz');

    const listRes = getBackups({}, {});
    expect(listRes.ok).toBe(true);
    expect(listRes.backups).toHaveLength(2);
    expect(listRes.backups.map((b: any) => b.file)).toEqual(['backup-slot-0.tar.gz', 'backup-slot-1.tar.gz']);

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
      fs.writeFileSync(dest, 'SQLITE3_SNAPSHOT_CONTENT_V1');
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
    const removed = del({ params: { file: 'backup-slot-0.tar.gz' } }, {});
    expect(removed.ok).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'plugin-data', 'ext-maintenance', 'backups', '2.4.0', 'backup-slot-0.tar.gz'))).toBe(false);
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
