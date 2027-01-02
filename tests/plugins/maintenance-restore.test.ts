import fs from 'node:fs';
import { createHash } from 'node:crypto';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTRACT_VERSION, Context, type WebuiResponse } from '../../src/contracts.ts';
import type { UpdateBuild } from '../../src/shared/update.ts';
import { initLedgerSchema, LEDGER_DDL, LEDGER_SCHEMA_VERSION } from '../../src/ledger/schema.ts';
import * as lifecyclePlugin from '../../src/plugins/lifecycle.ts';
import * as storagePlugin from '../../src/plugins/storage-sqlite/index.ts';
import type { ApiContext } from '../../src/plugins/webui/api-routes.ts';
import { handleConsoleRoutes } from '../../src/plugins/webui/console-routes.ts';
import { compileRoute } from '../../src/plugins/webui/http-utils.ts';
import * as webuiPlugin from '../../src/plugins/webui/index.ts';
import * as pluginManagerPlugin from '../../src/plugins/webui/plugin-manager.ts';
import { TotpStateStore } from '../../src/plugins/webui/totp-state.ts';
import * as maintenance from '../../plugins/ext-maintenance.ts';

const cleanups: Array<() => void | Promise<void>> = [];
const fixtureBuild: UpdateBuild = { version: '2.4.0', distribution: 'archive', channel: 'stable', revision: 'a'.repeat(40),
  ledgerSchema: LEDGER_SCHEMA_VERSION, pluginContract: CONTRACT_VERSION };

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '2.4.0' }));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return root;
}

function sqliteBytes(root: string, marker: string, version = LEDGER_SCHEMA_VERSION): Buffer {
  const dir = fs.mkdtempSync(path.join(root, 'sqlite-'));
  const file = path.join(dir, 'probe.db');
  const db = new DatabaseSync(file);
  try {
    for (const ddl of LEDGER_DDL) db.exec(ddl);
    db.prepare("INSERT INTO ledger_meta VALUES('schema_version', ?, 1)").run(String(version));
    db.exec('CREATE TABLE probe (value TEXT NOT NULL)');
    db.prepare('INSERT INTO probe (value) VALUES (?)').run(marker);
  } finally {
    db.close();
  }
  return fs.readFileSync(file);
}

function querySqlite(file: string): string {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT value FROM probe').get() as { value?: unknown } | undefined;
    return String(row?.value ?? '');
  } finally {
    db.close();
  }
}

function manifestBytes(
  files: Array<{ name: string; data: Buffer }>,
  version = '2.4.0',
  checksums?: Record<string, string>,
): Buffer {
  const manifest = maintenance.createBackupArchiveManifest(files, version);
  return Buffer.from(JSON.stringify(checksums ? { ...manifest, checksums } : manifest));
}

function signedArchive(
  files: Array<{ name: string; data: Buffer }>,
  version = '2.4.0',
  mutateChecksums?: (checksums: Record<string, string>) => void,
): Buffer {
  const manifest = maintenance.createBackupArchiveManifest(files, version);
  mutateChecksums?.(manifest.checksums);
  return maintenance.createTarGz([
    ...files,
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
  ]);
}

function writeArchive(root: string, archive: Buffer): string {
  const file = path.join(root, `archive-${Date.now()}-${Math.random()}.tar.gz`);
  fs.writeFileSync(file, archive);
  return file;
}

function rawTar(
  entries: Array<{ name: string; data?: Buffer; typeflag?: string; linkname?: string }>,
): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.data ?? Buffer.alloc(0);
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    if (entry.typeflag) header[156] = entry.typeflag.charCodeAt(0);
    if (entry.linkname) header.write(entry.linkname, 157, 100, 'utf8');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (let index = 0; index < header.length; index++) checksum += header[index]!;
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    const padding = (512 - (data.length % 512)) % 512;
    chunks.push(header, data, ...(padding ? [Buffer.alloc(padding)] : []));
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks));
}

function parseTar(archive: Buffer): Map<string, Buffer> {
  const tar = zlib.gunzipSync(archive);
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const nameRaw = header.subarray(0, 100);
    const nameNul = nameRaw.indexOf(0);
    const leaf = nameRaw.subarray(0, nameNul >= 0 ? nameNul : 100).toString('utf8');
    const prefixRaw = header.subarray(345, 500);
    const prefixNul = prefixRaw.indexOf(0);
    const prefix = prefixRaw.subarray(0, prefixNul >= 0 ? prefixNul : 155).toString('utf8');
    const name = prefix ? `${prefix}/${leaf}` : leaf;
    const size = Number.parseInt(
      header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0',
      8,
    );
    const start = offset + 512;
    entries.set(name, Buffer.from(tar.subarray(start, start + size)));
    offset = start + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function createBackupContext(root: string, dbBytes: Buffer) {
  const dataDir = path.join(root, 'data');
  const build = { ...fixtureBuild };
  const ctx = {
    get(key: string) {
      if (key === 'updates') return { status: () => ({ current: build }) };
      if (key === 'lifecycle') return ctx.lifecycle;
    },
    effect(fn: () => () => void) {
      const dispose = fn();
      return () => dispose();
    },
    storage: {
      db: {
        pragma() {},
        async backup(destination: string) {
          fs.writeFileSync(destination, dbBytes);
        },
        prepare() {
          return { all: () => [{ quick_check: 'ok' }] };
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
          writeFile(relPath: string, data: string | Uint8Array) {
            const full = path.join(dir, relPath);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, data);
            return full;
          },
          readFile(relPath: string) {
            const full = path.join(dir, relPath);
            return fs.existsSync(full) ? fs.readFileSync(full) : undefined;
          },
          removeFile(relPath: string) {
            const full = path.join(dir, relPath);
            if (fs.existsSync(full)) fs.rmSync(full, { force: true });
          },
          pruneFiles: () => 0,
          clear: () => {},
        };
      },
    },
    webui: {
      totpState: new TotpStateStore(path.join(dataDir, 'plugin-data/ext-maintenance/security-totp.json')),
      registerRoute() {
        return () => {};
      },
    },
    lifecycle: { safeMode: false, restartBot: vi.fn() },
    pluginManager: { list: () => [] },
  };
  return { ctx: ctx as unknown as Context, dataDir, build };
}

async function startWebui(root: string, authDisabled: boolean, mountMaintenance = false): Promise<string> {
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(root, 'public'), { recursive: true });
  fs.mkdirSync(path.join(root, 'plugins', 'ui'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'index.html'), '<html><body>UI</body></html>');
  const ctx = new Context();
  await ctx.plugin(lifecyclePlugin, {
    dataDir,
    safeMode: false,
    registerSignalHandlers: false,
  });
  let port = 0;
  cleanups.push(async () => { await ctx.root.fiber.dispose(); });
  await ctx.plugin(pluginManagerPlugin, { rootDir: root, dataDir });
  await ctx.plugin(webuiPlugin, {
    rootDir: root,
    dataDir,
    host: '127.0.0.1',
    port: 0,
    ...(authDisabled ? { authDisabled: true } : { password: 'test-pass-123' }),
    onListening: (value) => {
      port = value;
    },
  });
  if (mountMaintenance) {
    ctx.provide('updates', { status: () => ({ current: fixtureBuild }) });
    vi.spyOn(ctx.lifecycle, 'restartBot').mockImplementation(() => new Promise<never>(() => {}));
    await ctx.plugin(storagePlugin, { dataDir, dbPath: path.join(dataDir, 'memory.db') });
    initLedgerSchema(ctx.storage.db);
    await ctx.plugin({
      name: maintenance.name,
      inject: [...maintenance.inject.required, 'lifecycle'],
      apply: maintenance.apply,
    }, {});
  }
  return `http://127.0.0.1:${port}`;
}

describe('P5.3 maintenance signed atomic restore', () => {
  it('rejects a different ledger format even at the same product version, before replacing live data', () => {
    const root = tempRoot('kenshio-ledger-format-');
    const dataDir = path.join(root, 'data');
    const live = path.join(dataDir, 'memory.db');
    const original = sqliteBytes(root, 'current');
    fs.writeFileSync(live, original);
    const files = [{ name: 'memory.db', data: sqliteBytes(root, 'previous', 9) }];
    const archivePath = writeArchive(root, signedArchive(files));
    expect(() => maintenance.preCheckRestore({ dataDir, archivePath })).toThrow(/ledger schema version 9/);
    const stagingDir = fs.mkdtempSync(path.join(dataDir, '.restore-staging-'));
    fs.writeFileSync(path.join(stagingDir, 'memory.db'), files[0]!.data);
    fs.writeFileSync(path.join(stagingDir, 'manifest.json'), manifestBytes(files));
    const closeDatabase = vi.fn();
    expect(() => maintenance.applyRestore({ dataDir, scope: 'memory', stagingDir, closeDatabase })).toThrow(/ledger schema version 9/);
    expect(closeDatabase).not.toHaveBeenCalled();
    expect(fs.readFileSync(live).equals(original)).toBe(true);
  });

  it('allows offline v1 review with manual status but refuses a downgrade on either online restore step', () => {
    const root = tempRoot('kenshio-legacy-');
    const bytes = sqliteBytes(root, 'legacy');
    const { ctx, dataDir } = createBackupContext(root, bytes);
    const archivePath = writeArchive(root, signedArchive([{ name: 'memory.db', data: bytes }]));
    expect(() => maintenance.preCheckRestore({ ctx, dataDir, archivePath })).toThrow(/人工/);
    const stage = maintenance.preCheckRestore({ dataDir, archivePath });
    expect(stage.compatibility.state).toBe('manual');
    const closeDatabase = vi.fn();
    expect(() => maintenance.applyRestore({ ctx, dataDir, scope: 'memory', stagingDir: stage.stagingDir, closeDatabase })).toThrow(/人工/);
    expect(closeDatabase).not.toHaveBeenCalled();
    expect(maintenance.applyRestore({ dataDir, scope: 'memory', stagingDir: stage.stagingDir }).compatibility.state).toBe('manual');
  });

  it('exports a file delta without rotating its base; requires an exact pair and verifies the reconstructed inventory', async () => {
    const root = tempRoot('kenshio-delta-');
    const { ctx, dataDir } = createBackupContext(root, sqliteBytes(root, 'snapshot'));
    const routes = new Map<string, Parameters<typeof ctx.webui.registerRoute>[3]>();
    ctx.webui.registerRoute = (_owner, method, route, handler) => {
      routes.set(`${method} ${route}`, handler);
      return () => {};
    };
    const bots = path.join(dataDir, 'bot-instances.json');
    fs.writeFileSync(bots, '{"botToken":"first"}');
    fs.writeFileSync(path.join(dataDir, 'old.json'), '{}');
    maintenance.apply(ctx, { maxBackupKeep: 2 });
    const backup = routes.get('POST /backup')!;
    const { backup: base } = await backup({ body: {} }, {}) as { backup: { file: string; sha256: string } };
    const basePath = path.join(dataDir, 'plugin-data/ext-maintenance/backups/2.4.0', base.file);
    const original = fs.readFileSync(basePath);
    fs.renameSync(path.join(dataDir, 'old.json'), path.join(dataDir, 'new.json'));
    fs.writeFileSync(bots, '{"botToken":"second"}');
    let delta: Buffer = Buffer.alloc(0);
    await backup({ body: { baseSha256: base.sha256 } }, { end(chunk) { delta = Buffer.from(chunk!); } });
    expect(fs.readFileSync(basePath)).toEqual(original);
    expect([...parseTar(delta).keys()].sort()).toEqual(['bot-instances.json', 'incremental-index', 'new.json']);
    const check = (archive: Buffer) => maintenance.preCheckRestore({ ctx, dataDir, archivePath: writeArchive(root, archive) });
    expect(() => check(delta)).toThrow(/增量/);
    const pair = (first: Buffer, second: Buffer) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(first.length);
      return Buffer.concat([Buffer.from('KSH-PAIR-1:'), length, first, second]);
    };
    expect(() => check(pair(delta, signedArchive([{ name: 'memory.db', data: sqliteBytes(root, 'different') }])))).toThrow(/不匹配/);
    const rewrite = (archive: Buffer, name: string, replace: Record<string, unknown>) => {
      const entries = parseTar(archive);
      const json = JSON.parse(entries.get(name)!.toString());
      entries.set(name, Buffer.from(JSON.stringify({ ...json, ...replace })));
      return maintenance.createTarGz([...entries].map(([name, data]) => ({ name, data })));
    };
    const target = JSON.parse(parseTar(delta).get('incremental-index')!.toString()).target;
    const other = { ...target.build, revision: 'b'.repeat(40) };
    const changedBase = rewrite(original, 'manifest.json', { build: other });
    const rebound = rewrite(delta, 'incremental-index', { base: createHash('sha256').update(changedBase).digest('hex') });
    expect(() => check(pair(changedBase, rebound))).toThrow(/提交不同/);
    expect(() => check(pair(original, rewrite(delta, 'incremental-index', { target: { ...target, build: other } })))).toThrow(/提交不同/);
    expect(() => check(rewrite(original, 'manifest.json', { build: { ...target.build, pluginContract: CONTRACT_VERSION + 1 } }))).toThrow(/SDK/);
    expect(() => check(rewrite(original, 'manifest.json', { build: { ...target.build, ledgerSchema: LEDGER_SCHEMA_VERSION - 1 } }))).toThrow(/账本格式/);
    expect(() => check(rewrite(original, 'manifest.json', { build: { ...target.build, revision: 'short' } }))).toThrow(/构建标识/);
    expect(() => check(rewrite(original, 'manifest.json', { build: { ...target.build, distribution: 'unknown' } }))).toThrow(/人工/);
    expect(() => check(rewrite(original, 'manifest.json', { coverage: { ...target.coverage, rootJson: 999 } }))).toThrow(/覆盖范围/);
    const broken = parseTar(delta);
    broken.delete('new.json');
    expect(() => check(pair(original, maintenance.createTarGz([...broken].map(([name, data]) => ({ name, data })))))).toThrow(/清单声明/);
    fs.writeFileSync(bots, '{"botToken":"third"}');
    const result = check(pair(delta, original));
    expect(result.incremental).toBe(true);
    expect(result.files.sort()).toEqual(['bot-instances.json', 'memory.db', 'new.json']);
    expect(result.diff.totals.changed).toBe(1);
    expect(JSON.stringify(result.diff)).not.toContain('botToken');
    expect(fs.readFileSync(path.join(result.stagingDir, 'bot-instances.json'), 'utf8')).toContain('second');
    const redaction = await backup({ body: { redact: true } }, {}) as { backup: { file: string } };
    const redactedBytes = fs.readFileSync(path.join(path.dirname(basePath), redaction.backup.file));
    expect(fs.readFileSync(basePath)).toEqual(original);
    expect(parseTar(redactedBytes).get('bot-instances.json')!.toString()).not.toContain('third');
    const redacted = check(redactedBytes);
    expect(() => maintenance.applyRestore({ ctx, dataDir, stagingDir: redacted.stagingDir, scope: 'all' })).toThrow(/脱敏/);
    expect(fs.readFileSync(bots, 'utf8')).toContain('third');
  });

  it.each(['memory', 'config', 'plugins'] as const)('restores only %s and revokes sessions while preserving local credentials', scope => {
    const root = tempRoot('kenshio-scope-');
    const dataDir = path.join(root, 'data');
    const plugin = 'plugin-data/ext-demo/settings.json';
    fs.mkdirSync(path.dirname(path.join(dataDir, plugin)), { recursive: true });
    for (const file of ['endpoints.json', 'webui-sessions.json', 'bot-instances.json', 'other.json', plugin]) fs.writeFileSync(path.join(dataDir, file), 'live');
    fs.writeFileSync(path.join(dataDir, 'memory.db'), sqliteBytes(root, 'live'));
    const archivePath = writeArchive(root, signedArchive([
      { name: 'memory.db', data: sqliteBytes(root, 'snapshot') },
      ...['endpoints.json', 'bot-instances.json', plugin].map(name => ({ name, data: Buffer.from('snapshot') })),
    ]));
    const stage = maintenance.preCheckRestore({ dataDir, archivePath });
    expect(stage.skippedFiles).toContain('endpoints.json');
    expect(stage.diff.totals.removed).toBe(1);
    expect(() => maintenance.applyRestore({ dataDir, stagingDir: stage.stagingDir, scope: 'bogus' as typeof scope })).toThrow(/范围/);
    const applied = maintenance.applyRestore({ dataDir, stagingDir: stage.stagingDir, scope });
    expect(applied.appliedFiles).toBe(1);
    expect(applied.clearedCredentials).toContain('webui-sessions.json');
    expect(querySqlite(path.join(dataDir, 'memory.db'))).toBe(scope === 'memory' ? 'snapshot' : 'live');
    for (const file of ['endpoints.json', 'other.json']) expect(fs.readFileSync(path.join(dataDir, file), 'utf8')).toBe('live');
    expect(fs.readFileSync(path.join(dataDir, 'bot-instances.json'), 'utf8')).toBe(scope === 'config' ? 'snapshot' : 'live');
    expect(fs.readFileSync(path.join(dataDir, plugin), 'utf8')).toBe(scope === 'plugins' ? 'snapshot' : 'live');
  });

  it('adds a complete SHA-256 manifest to rotated backups and restores a clean staging copy', async () => {
    const root = tempRoot('kenshio-maintenance-manifest-');
    const dataDir = path.join(root, 'data');
    const dbBytes = sqliteBytes(root, 'backup-db');
    fs.writeFileSync(path.join(dataDir, 'system.json'), JSON.stringify({ timezone: 'UTC' }));
    fs.writeFileSync(path.join(dataDir, 'webui-sessions.json'), JSON.stringify({ version: 1, sessions: [] }));
    const longPath = path.join(
      dataDir,
      'plugin-data',
      'ext-long',
      ...Array.from({ length: 8 }, (_, index) => `segment-${index}-0123456789`),
      'notes.json',
    );
    fs.mkdirSync(path.dirname(longPath), { recursive: true });
    fs.writeFileSync(longPath, JSON.stringify({ hello: 'world' }));

    const routes = new Map<string, (req: { body?: Record<string, unknown> }, res: WebuiResponse) => unknown>();
    const { ctx, dataDir: ctxDataDir } = createBackupContext(root, dbBytes);
    const webui = (ctx as unknown as {
      webui: {
        registerRoute(
          plugin: string,
          method: string,
          route: string,
          handler: (req: { body?: Record<string, unknown> }, res: WebuiResponse) => unknown,
        ): () => void;
      };
    }).webui;
    webui.registerRoute = (_plugin, method, route, handler) => {
      routes.set(`${method} ${route}`, handler);
      return () => {};
    };
    maintenance.apply(ctx, { enableTotp: false, maxBackupKeep: 2 });
    expect(ctxDataDir).toBe(dataDir);

    const backup = await routes.get('POST /backup')!({ body: {} }, {}) as {
      ok: boolean;
      backup: { file: string; filesCount: number };
    };
    expect(backup.ok).toBe(true);
    const archivePath = path.join(
      dataDir,
      'plugin-data',
      'ext-maintenance',
      'backups',
      '2.4.0',
      backup.backup.file,
    );
    const entries = parseTar(archivePath.endsWith('.tar.gz') ? fs.readFileSync(archivePath) : Buffer.alloc(0));
    expect(entries.has('manifest.json')).toBe(true);
    const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8')) as maintenance.BackupArchiveManifest;
    expect(manifest).toMatchObject({ formatVersion: 2, kenshioVersion: '2.4.0', redacted: false,
      build: { revision: fixtureBuild.revision, pluginContract: CONTRACT_VERSION, ledgerSchema: LEDGER_SCHEMA_VERSION },
      coverage: { memory: true, rootJson: 1, pluginFiles: 1, unversionedPluginFiles: 1 } });
    expect(Object.keys(manifest.checksums)).toContain('memory.db');
    expect(Object.keys(manifest.checksums)).toContain('system.json');
    expect(Object.keys(manifest.checksums)).toContain(
      path.relative(dataDir, longPath).replace(/\\/g, '/'),
    );
    expect(manifest.checksums['webui-sessions.json']).toBeUndefined();
    expect(backup.backup.filesCount).toBe(entries.size);

    const precheck = maintenance.preCheckRestore({
      ctx,
      dataDir,
      archivePath,
    });
    expect(precheck.ok).toBe(true);
    expect(precheck.files).toContain(
      path.relative(dataDir, longPath).replace(/\\/g, '/'),
    );
    expect(fs.readFileSync(path.join(precheck.stagingDir, path.relative(dataDir, longPath)))).toEqual(
      fs.readFileSync(longPath),
    );
  });

  it('rejects Tar Slip, absolute paths, symlinks, checksum mismatches, incompatible semver and corrupt SQLite', () => {
    const root = tempRoot('kenshio-maintenance-reject-');
    const dataDir = path.join(root, 'data');
    const emptyManifest = manifestBytes([], '2.4.0');
    const pathAttacks = [
      rawTar([
        { name: 'manifest.json', data: emptyManifest },
        { name: '../escape.json', data: Buffer.from('{}') },
      ]),
      rawTar([
        { name: 'manifest.json', data: emptyManifest },
        { name: '/etc/passwd', data: Buffer.from('x') },
      ]),
      rawTar([
        { name: 'manifest.json', data: emptyManifest },
        { name: 'escape', typeflag: '2', linkname: '../outside' },
      ]),
    ];
    for (const archive of pathAttacks) {
      expect(() =>
        maintenance.preCheckRestore({
          dataDir,
          archivePath: writeArchive(root, archive),
        }),
      ).toThrow(/归档|路径|普通文件|符号链接/);
    }

    const db = sqliteBytes(root, 'ok');
    const files = [
      { name: 'memory.db', data: db },
      { name: 'system.json', data: Buffer.from('{"source":"backup"}') },
    ];
    const mismatch = signedArchive(files, '2.4.0', (checksums) => {
      checksums['system.json'] = '0'.repeat(64);
    });
    expect(() =>
      maintenance.preCheckRestore({
        dataDir,
        archivePath: writeArchive(root, mismatch),
      }),
    ).toThrow(/SHA-256/);

    const major = signedArchive(files, '3.0.0');
    expect(() =>
      maintenance.preCheckRestore({
        dataDir,
        archivePath: writeArchive(root, major),
      }),
    ).toThrow(/版本/);

    const corrupt = signedArchive([
      { name: 'memory.db', data: Buffer.from('not a sqlite database') },
    ]);
    expect(() =>
      maintenance.preCheckRestore({
        dataDir,
        archivePath: writeArchive(root, corrupt),
      }),
    ).toThrow(/integrity_check/);
  });

  it.each(['2.3.0', '2.4.1', '2.4.0-rc.1', '2.4.0+other'])('rejects %s without staging or deleting the archive', version => {
    const root = tempRoot('kenshio-maintenance-version-');
    const dataDir = path.join(root, 'data');
    const archive = signedArchive([{ name: 'memory.db', data: sqliteBytes(root, 'old') }], version);
    const archivePath = writeArchive(root, archive);
    expect(() => maintenance.preCheckRestore({ dataDir, archivePath })).toThrow(/版本/);
    expect(fs.readFileSync(archivePath)).toEqual(archive);
    expect(fs.readdirSync(dataDir)).toEqual([]);
  });

  it('requires an explicit redaction flag and never guesses it from a placeholder', () => {
    const root = tempRoot('kenshio-maintenance-flags-');
    const dataDir = path.join(root, 'data');
    const files = [{ name: 'memory.db', data: sqliteBytes(root, 'sample') },
      { name: 'system.json', data: Buffer.from('{"password":"***REDACTED***"}') }];
    for (const redacted of [undefined, false, 'false']) {
      const manifest = { ...maintenance.createBackupArchiveManifest(files, '2.4.0'), redacted };
      const archivePath = writeArchive(root, maintenance.createTarGz([...files,
        { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }]));
      expect(() => maintenance.preCheckRestore({ dataDir, archivePath })).toThrow(/脱敏/);
    }
    expect(fs.readdirSync(dataDir)).toEqual([]);
  });

  it('refuses an invalid installation version instead of inventing a version', () => {
    const root = tempRoot('kenshio-no-version-');
    const dataDir = path.join(root, 'data');
    const archivePath = writeArchive(root, signedArchive([{ name: 'memory.db', data: sqliteBytes(root, 'sample') }], '0.0.0'));
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    expect(() => maintenance.preCheckRestore({ dataDir, archivePath })).toThrow(/版本/);
    expect(fs.readdirSync(dataDir)).toEqual([]);
  });

  it('rechecks the running version before closing the database or moving any files', () => {
    const root = tempRoot('kenshio-stage-version-');
    const dataDir = path.join(root, 'data');
    const archivePath = writeArchive(root, signedArchive([{ name: 'memory.db', data: sqliteBytes(root, 'sample') }]));
    const { stagingDir } = maintenance.preCheckRestore({ dataDir, archivePath });
    const closeDatabase = vi.fn();
    fs.writeFileSync(path.join(root, 'package.json'), '{"version":"2.4.1"}');
    expect(() => maintenance.applyRestore({ dataDir, stagingDir, scope: 'all', closeDatabase })).toThrow(/版本/);
    expect(closeDatabase).not.toHaveBeenCalled();
    expect(fs.readdirSync(dataDir)).toEqual([path.basename(stagingDir)]);
  });

  it('switches data atomically, clears credentials and preserves maintenance-owned state', () => {
    const root = tempRoot('kenshio-maintenance-apply-');
    const dataDir = path.join(root, 'data');
    const liveDb = sqliteBytes(root, 'live-db');
    const backupDb = sqliteBytes(root, 'backup-db');
    fs.writeFileSync(path.join(dataDir, 'memory.db'), liveDb);
    fs.writeFileSync(path.join(dataDir, 'system.json'), '{"source":"live"}');
    fs.writeFileSync(path.join(dataDir, 'endpoints.json'), '{"source":"live-endpoints"}');
    fs.writeFileSync(path.join(dataDir, 'webui-sessions.json'), '{"live":true}');
    fs.writeFileSync(path.join(dataDir, 'trusted-devices.json'), '{"live":true}');
    const pluginDir = path.join(dataDir, 'plugin-data');
    fs.mkdirSync(path.join(pluginDir, 'ext-other'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'ext-other', 'old.json'), '{"old":true}');
    const maintenanceDir = path.join(pluginDir, 'ext-maintenance');
    fs.mkdirSync(path.join(maintenanceDir, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(maintenanceDir, 'security-totp.json'), '{"current":true}');
    fs.writeFileSync(path.join(maintenanceDir, 'backup-state.json'), '{"lastAutoDay":"current"}');
    fs.writeFileSync(path.join(maintenanceDir, 'backups', 'backup-slot-0.tar.gz'), 'current-backup');

    const archive = signedArchive([
      { name: 'memory.db', data: backupDb },
      { name: 'system.json', data: Buffer.from('{"source":"backup"}') },
      { name: 'webui-sessions.json', data: Buffer.from('{"backup":true}') },
      { name: 'trusted-devices.json', data: Buffer.from('{"backup":true}') },
      { name: 'plugin-data/ext-other/new.json', data: Buffer.from('{"new":true}') },
      { name: 'plugin-data/ext-maintenance/security-totp.json', data: Buffer.from('{"evil":true}') },
    ]);
    const precheck = maintenance.preCheckRestore({
      dataDir,
      archivePath: writeArchive(root, archive),
    });
    expect(precheck.skippedFiles).toEqual(
      expect.arrayContaining(['webui-sessions.json', 'trusted-devices.json']),
    );

    const closeDatabase = vi.fn();
    const scheduleRestart = vi.fn();
    const result = maintenance.applyRestore({
      dataDir,
      stagingDir: precheck.stagingDir,
      scope: 'all',
      closeDatabase,
      scheduleRestart,
    });
    expect(closeDatabase).toHaveBeenCalledTimes(1);
    expect(scheduleRestart).toHaveBeenCalledWith('restore-applied');
    expect(querySqlite(path.join(dataDir, 'memory.db'))).toBe('backup-db');
    expect(fs.readFileSync(path.join(dataDir, 'system.json'), 'utf8')).toBe('{"source":"backup"}');
    expect(fs.readFileSync(path.join(dataDir, 'endpoints.json'), 'utf8')).toBe('{"source":"live-endpoints"}');
    expect(fs.existsSync(path.join(dataDir, 'webui-sessions.json'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'trusted-devices.json'))).toBe(false);
    expect(fs.existsSync(path.join(pluginDir, 'ext-other', 'old.json'))).toBe(false);
    expect(fs.readFileSync(path.join(pluginDir, 'ext-other', 'new.json'), 'utf8')).toBe('{"new":true}');
    expect(fs.readFileSync(path.join(maintenanceDir, 'security-totp.json'), 'utf8')).toBe('{"current":true}');
    expect(fs.readFileSync(path.join(maintenanceDir, 'backup-state.json'), 'utf8')).toBe(
      '{"lastAutoDay":"current"}',
    );
    expect(fs.readFileSync(path.join(maintenanceDir, 'backups', 'backup-slot-0.tar.gz'), 'utf8')).toBe(
      'current-backup',
    );
    expect(result.clearedCredentials).toEqual(
      expect.arrayContaining(['webui-sessions.json', 'trusted-devices.json']),
    );
    expect(result.preservedFiles).toEqual(
      expect.arrayContaining([
        'plugin-data/ext-maintenance/security-totp.json',
        'plugin-data/ext-maintenance/backup-state.json',
        'plugin-data/ext-maintenance/backups',
      ]),
    );
    expect(fs.existsSync(path.join(result.rollbackDir, 'database', 'memory.db'))).toBe(true);
    expect(fs.existsSync(path.join(result.rollbackDir, 'data-root', 'webui-sessions.json'))).toBe(true);
    expect(fs.readFileSync(path.join(result.rollbackDir, 'data-root', 'system.json'), 'utf8')).toBe(
      '{"source":"live"}',
    );
    expect(
      fs.readFileSync(path.join(result.rollbackDir, 'plugin-data', 'ext-other', 'old.json'), 'utf8'),
    ).toBe('{"old":true}');
  });

  it('automatically restores the live snapshot when the switch fails midway', () => {
    const root = tempRoot('kenshio-maintenance-rollback-');
    const dataDir = path.join(root, 'data');
    const liveDb = sqliteBytes(root, 'live-db');
    const backupDb = sqliteBytes(root, 'backup-db');
    fs.writeFileSync(path.join(dataDir, 'memory.db'), liveDb);
    fs.writeFileSync(path.join(dataDir, 'system.json'), '{"source":"live"}');
    fs.writeFileSync(path.join(dataDir, 'webui-sessions.json'), '{"live":true}');
    fs.mkdirSync(path.join(dataDir, 'plugin-data', 'ext-other'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'plugin-data', 'ext-other', 'old.json'), '{"old":true}');

    const precheck = maintenance.preCheckRestore({
      dataDir,
      archivePath: writeArchive(
        root,
        signedArchive([
          { name: 'memory.db', data: backupDb },
          { name: 'system.json', data: Buffer.from('{"source":"backup"}') },
          { name: 'plugin-data/ext-other/new.json', data: Buffer.from('{"new":true}') },
        ]),
      ),
    });

    const originalRename = fs.renameSync.bind(fs);
    let injected = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (!injected && String(destination).endsWith(`${path.sep}system.json`)) {
        injected = true;
        throw new Error('EIO: injected switch failure');
      }
      return originalRename(source, destination);
    });
    const scheduleRestart = vi.fn();
    expect(() =>
      maintenance.applyRestore({
        dataDir,
        stagingDir: precheck.stagingDir,
        scope: 'all',
        closeDatabase: () => {},
        scheduleRestart,
      }),
    ).toThrow(/恢复失败，已自动回滚/);
    expect(injected).toBe(true);
    expect(scheduleRestart).toHaveBeenCalledWith('restore-rollback');
    expect(querySqlite(path.join(dataDir, 'memory.db'))).toBe('live-db');
    expect(fs.readFileSync(path.join(dataDir, 'system.json'), 'utf8')).toBe('{"source":"live"}');
    expect(fs.readFileSync(path.join(dataDir, 'webui-sessions.json'), 'utf8')).toBe('{"live":true}');
    expect(fs.readFileSync(path.join(dataDir, 'plugin-data', 'ext-other', 'old.json'), 'utf8')).toBe(
      '{"old":true}',
    );
  });

  it('exposes the two canonical console paths through the plugin route dispatcher', async () => {
    const root = tempRoot('kenshio-maintenance-console-');
    const dataDir = path.join(root, 'data');
    const seen: Array<{ route: string; body: unknown }> = [];
    const routes = [
      compileRoute(1, 'ext-maintenance', 'POST', '/restore/precheck', (req) => {
        seen.push({ route: 'precheck', body: req.body });
        return { ok: true, stage: 'precheck' };
      }),
      compileRoute(2, 'ext-maintenance', 'POST', '/restore/apply', (req) => {
        seen.push({ route: 'apply', body: req.body });
        return { ok: true, stage: 'apply' };
      }),
    ];
    const api = { dataDir, routes } as unknown as ApiContext;

    for (const pathname of [
      '/api/maintenance/restore/precheck',
      '/api/maintenance/restore/apply',
    ]) {
      const req = Readable.from([Buffer.from('{"probe":true}')]) as unknown as http.IncomingMessage;
      Object.assign(req, {
        method: 'POST',
        url: pathname,
        headers: { 'content-type': 'application/json' },
      });
      let body = '';
      const res = {
        writeHead() {},
        end(chunk?: string | Uint8Array) {
          body += chunk ? Buffer.from(chunk).toString('utf8') : '';
        },
        writableEnded: false,
        headersSent: false,
      } as unknown as http.ServerResponse;
      expect(await handleConsoleRoutes(api, req, res, pathname, 'POST')).toBe(true);
      expect(JSON.parse(body)).toEqual({ ok: true, stage: pathname.endsWith('precheck') ? 'precheck' : 'apply' });
    }
    expect(seen).toEqual([
      { route: 'precheck', body: { probe: true } },
      { route: 'apply', body: { probe: true } },
    ]);
  });

  it('authenticates a streamed base + delta through the registered upload route before staging', async () => {
    const root = tempRoot('kenshio-delta-upload-');
    const base = await startWebui(root, false, true);
    const url = `${base}/api/ext/ext-maintenance`;
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-pass-123' }),
    });
    const { token } = await login.json() as { token: string };
    const headers = { Authorization: `Bearer ${token}`, Origin: base, 'Content-Type': 'application/json' };
    const created = await fetch(`${url}/backup`, { method: 'POST', headers, body: '{}' });
    expect(created.status).toBe(200);
    const { backup } = await created.json() as { backup: { file: string; sha256: string } };
    const full = await fetch(`${url}/backups/${backup.file}`, { headers });
    const original = await full.arrayBuffer();
    const exported = await fetch(`${url}/backup`, { method: 'POST', headers, body: JSON.stringify({ baseSha256: backup.sha256 }) });
    expect(exported.headers.get('Content-Type')).toBe('application/gzip');
    const size = new DataView(new ArrayBuffer(4));
    size.setUint32(0, original.byteLength);
    const payload = new Blob(['KSH-PAIR-1:', size.buffer, original, await exported.arrayBuffer()]);
    const upload = await fetch(`${url}/restore/precheck`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: payload,
    });
    expect(await upload.json()).toMatchObject({ ok: true, incremental: true });
    expect(upload.status).toBe(200);
  });

  it('revokes the live WebUI session after a successful restore clears the session file', async () => {
    const root = tempRoot('kenshio-restore-login-');
    const dataDir = path.join(root, 'data');
    const base = await startWebui(root, false, true);
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-pass-123' }),
    });
    expect(login.status).toBe(200);
    const { token } = await login.json() as { token: string };
    const headers = { Authorization: `Bearer ${token}`, Origin: base, 'Content-Type': 'application/json' };
    const status = () => fetch(`${base}/api/status`, { headers });
    expect((await status()).status).toBe(200);
    const sessionFile = path.join(dataDir, 'webui-sessions.json');
    expect(fs.existsSync(sessionFile)).toBe(true);

    const files = [
      { name: 'memory.db', data: sqliteBytes(root, 'backup-db') },
      { name: 'plugin-data/example/data.json', data: Buffer.from('{}') },
    ];
    const { ctx } = createBackupContext(root, files[0]!.data);
    const manifest = maintenance.createBackupArchiveManifest(files, fixtureBuild.version, undefined, ctx);
    const archive = maintenance.createTarGz([...files, { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }]);
    const checked = await fetch(`${base}/api/ext/ext-maintenance/restore/precheck`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(archive),
    });
    expect(checked.status).toBe(200);
    const { stagingDir } = await checked.json() as { stagingDir: string };
    const rejected = await fetch(`${base}/api/maintenance/restore/apply`, {
      method: 'POST', headers, body: JSON.stringify({ stagingDir }),
    });
    expect(rejected.status).toBe(400);
    expect((await status()).status).toBe(200);
    const restored = await fetch(`${base}/api/maintenance/restore/apply`, {
      method: 'POST', headers, body: JSON.stringify({ stagingDir, scope: 'all' }),
    });
    expect(await restored.json()).toMatchObject({ ok: true, clearedCredentials: ['webui-sessions.json'] });
    expect(restored.status).toBe(200);
    expect(fs.existsSync(sessionFile)).toBe(false);
    expect((await status()).status).toBe(401);
  });

  it('keeps canonical restore routes behind the carrier session and authDisabled write gate', async () => {
    const protectedRoot = tempRoot('kenshio-maintenance-auth-');
    const protectedBase = await startWebui(protectedRoot, false);
    const unauthenticated = await fetch(`${protectedBase}/api/maintenance/restore/precheck`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(unauthenticated.status).toBe(401);

    const disabledRoot = tempRoot('kenshio-maintenance-auth-disabled-');
    const disabledBase = await startWebui(disabledRoot, true);
    const disabledWrite = await fetch(`${disabledBase}/api/maintenance/restore/apply`, {
      method: 'POST',
      headers: { Origin: disabledBase, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(disabledWrite.status).toBe(403);
    expect((await disabledWrite.json()) as { error: string }).toEqual({
      error: '当前处于无鉴权模式，仅允许查询状态',
    });
  });
});
