import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync } from 'fflate';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { Context, CONTRACT_VERSION } from '../src/contracts.ts';
import * as storage from '../src/plugins/storage-sqlite/index.ts';
import * as manager from '../src/plugins/webui/plugin-manager.ts';
import * as webui from '../src/plugins/webui/index.ts';
import type { RemovalPreview } from '../src/plugins/webui/plugin-removal.ts';
import type { PackagePreview } from '../src/plugins/webui/plugin-install.ts';
import { SECRET_PLACEHOLDER } from '../src/plugin-kit.ts';

const id = 'local-fixture';
const code = 'export function apply(ctx) { ctx.provide("testOwner", true); }';
const fields = { key: { type: 'string', label: 'Secret', secret: true } };
function archive(module = code, schema = fields) {
  const entries = zipSync({
    'plugin.json': Buffer.from(JSON.stringify({ id, version: '1', minCoreVersion: CONTRACT_VERSION,
      author: 'Test', description: 'Local', permissions: [] })),
    'index.ts': Buffer.from(module),
    '_conf_schema.json': Buffer.from(JSON.stringify({ title: 'Demo', fields: schema })),
  });
  return { source: 'zip', base64: Buffer.from(entries).toString('base64') };
}
function approve({ token, permissions, sha256 }: PackagePreview) {
  return { token, permissions, sha256, trustInProcess: true };
}
function remove({ action, token, id: confirmId }: RemovalPreview, choices: Record<string, unknown> = {}) {
  return { action, token, confirmId, deleteConfig: false, deleteData: false, deleteSnapshots: false, ...choices };
}
async function setup(module = code) {
  const parent = fs.realpathSync(os.tmpdir());
  const rootDir = fs.mkdtempSync(path.join(parent, 'kenshio-uninstall-'));
  const dataDir = path.join(rootDir, 'data');
  const pluginsDir = path.join(rootDir, 'plugins');
  const ctx = new Context();
  onTestFinished(async () => {
    await ctx.fiber.dispose();
    if (path.dirname(rootDir) !== parent || fs.realpathSync(rootDir) !== rootDir) throw new Error('unexpected test root');
    fs.rmSync(rootDir, { recursive: true });
  });
  await ctx.plugin(storage, { dataDir });
  await ctx.plugin(manager, { dataDir, rootDir, corePlugins: [{ name: 'system-test' }] });
  const pm = ctx.pluginManager;
  await pm.installPackage(approve(await pm.inspectPackage(archive(module))));
  await pm.savePluginConfig(id, { key: 'private-fixture' });
  const file = path.join(dataDir, 'plugin-configs.json');
  const config = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const samples = (owner: string) => {
    fs.writeFileSync(path.join(ctx.storage.pluginDataDir(owner), 'sample'), 'keep');
    const cache = ctx.storage.cache(owner);
    cache.set('row', 37);
    cache.writeFile('file', 'keep');
    return cache;
  };
  const cache = samples(id);
  const other = samples('other');
  const history = path.join(dataDir, 'plugin-history', id);
  const codeDir = path.join(pluginsDir, id);
  const privateDir = path.join(dataDir, 'plugin-data', id);
  await pm.snapshot(id);
  return { pm, ctx, dataDir, pluginsDir, rootDir, codeDir, privateDir, history, config, cache, other };
}

afterEach(() => { vi.restoreAllMocks(); });

it('stops and unregisters a running package without removing settings, private files, cache or snapshots by default', async () => {
  const { pm, ctx, config, codeDir, privateDir, cache, history } = await setup();
  await pm.setEnabled(id, true);
  expect(ctx.get('testOwner')).toBe(true);
  const plan = await pm.previewRemoval(id);
  expect(plan).toMatchObject({ action: 'uninstall', enabled: true, canClearData: true });
  expect(JSON.stringify(plan)).not.toContain('private-fixture');
  expect(await pm.removePlugin(id, remove(plan))).toEqual({ ok: true, id, action: 'uninstall' });
  expect(ctx.get('testOwner')).toBeUndefined();
  expect(pm.listDetailed().some(p => p.id === id)).toBe(false);
  expect(fs.existsSync(codeDir)).toBe(false);
  for (const file of [privateDir, history, cache.dir]) expect(fs.existsSync(file)).toBe(true);
  expect(cache.get('row')).toBe(37);
  expect(config()[id]).toEqual({ enabled: false, config: { key: 'private-fixture' } });
  await expect(pm.rollback(`${id}/index.ts`)).rejects.toThrow(/不存在/);
  const review = await pm.inspectPackage(archive());
  expect(review).toMatchObject({ reuseConfig: true, enabled: false, update: false });
  expect(JSON.stringify(review)).not.toContain('private-fixture');
  await expect(pm.installPackage(approve(review))).rejects.toThrow(/保留配置/);
  const exposed = await pm.inspectPackage(archive(code, { key: { type: 'string', label: '公开', secret: false } }));
  await expect(pm.installPackage({ ...approve(exposed), reuseConfig: true })).rejects.toThrow(/密钥/);
  const fresh = await pm.inspectPackage(archive());
  await pm.installPackage({ ...approve(fresh), reuseConfig: true });
  expect(pm.listDetailed().find(p => p.id === id)).toMatchObject({ enabled: false, config: { key: SECRET_PLACEHOLDER }, lifecycle: { source: 'zip' } });
  expect(config()[id].config.key).toBe('private-fixture');
  await expect(pm.removePlugin(id, remove(plan))).rejects.toThrow(/预览/);
});

it.each(['deleteConfig', 'deleteData', 'deleteSnapshots', 'everything'])('honors independent cleanup choice: %s', async choice => {
  const { pm, ctx, config, codeDir, privateDir, history, dataDir, cache, other } = await setup();
  const selected = (key: string) => choice === key || choice === 'everything';
  await pm.setEnabled(id, true);
  const opts = { deleteData: selected('deleteData'), deleteConfig: selected('deleteConfig'), deleteSnapshots: selected('deleteSnapshots') };
  const plan = await pm.previewRemoval(id);
  await pm.removePlugin(id, remove(plan, opts));
  expect(fs.existsSync(codeDir)).toBe(false);
  expect(fs.existsSync(history)).toBe(!opts.deleteSnapshots);
  expect(fs.existsSync(path.join(dataDir, 'plugin-history', '.working', id))).toBe(!opts.deleteSnapshots);
  expect(fs.existsSync(privateDir)).toBe(!opts.deleteData);
  expect(fs.existsSync(cache.dir)).toBe(!opts.deleteData);
  expect(cache.get('row')).toBe(opts.deleteData ? undefined : 37);
  expect(other.get('row')).toBe(37);
  expect(other.readFile('file')?.toString()).toBe('keep');
  expect(fs.existsSync(path.join(dataDir, 'plugin-data', 'other', 'sample'))).toBe(true);
  expect(fs.existsSync(path.join(dataDir, 'memory.db'))).toBe(true);
  expect(ctx.storage.db.open).toBe(true);
  expect(Object.hasOwn(config(), id)).toBe(!opts.deleteConfig);
  await pm.loadAllUserPlugins();
  expect(pm.list().some(p => p.file === `${id}/index.ts`)).toBe(false);
});

it('never treats native code, core, aliases or shared security data as uninstallable packages', async () => {
  const { pm, ctx, pluginsDir, config } = await setup();
  const native = 'ext-maintenance';
  const file = path.join(pluginsDir, `${native}.ts`);
  fs.writeFileSync(file, 'export function apply() {}');
  const protectedFile = path.join(ctx.storage.pluginDataDir(native), 'security-totp.json');
  fs.writeFileSync(protectedFile, 'protected');
  await pm.loadAllUserPlugins();
  for (const target of ['system-test', `${native}.ts`, `${id}/index.ts`, '../other', 'missing']) {
    await expect(pm.previewRemoval(target)).rejects.toThrow();
  }
  for (const opts of [{ action: 'uninstall' }, { deleteData: true }, {}, { deleteConfig: 'true' }, { deleteConfig: true, file: 'other' }]) {
    const preview = await pm.previewRemoval(native);
    expect(preview).toMatchObject({ action: 'reset', canClearData: false });
    await expect(pm.removePlugin(native, remove(preview, opts))).rejects.toThrow();
    await expect(pm.removePlugin(native, remove(preview, { deleteConfig: true }))).rejects.toThrow();
  }
  await pm.removePlugin(native, remove(await pm.previewRemoval(native), { deleteConfig: true }));
  expect(fs.existsSync(file)).toBe(true);
  expect(fs.readFileSync(protectedFile, 'utf8')).toBe('protected');
  expect(config()[native]).toEqual({ enabled: false });
  expect(config()[id].config.key).toBe('private-fixture');
});

it('invalidates a changed, expired, or substituted target and retains both directories', async () => {
  const { pm, privateDir, codeDir } = await setup();
  const stale = await pm.previewRemoval(id);
  await pm.savePluginConfig(id, { key: 'changed' });
  await expect(pm.removePlugin(id, remove(stale))).rejects.toThrow();
  const expired = await pm.previewRemoval(id);
  const time = vi.spyOn(Date, 'now').mockReturnValue(expired.expiresAt);
  await expect(pm.removePlugin(id, remove(expired))).rejects.toThrow(/过期/);
  time.mockRestore();
  const replaced = await pm.previewRemoval(id);
  expect(fs.realpathSync(privateDir)).toBe(privateDir);
  fs.renameSync(privateDir, `${privateDir}-old`);
  fs.mkdirSync(privateDir);
  await expect(pm.removePlugin(id, remove(replaced, { deleteData: true }))).rejects.toThrow(/变化/);
  expect(fs.existsSync(privateDir)).toBe(true);
  expect(fs.existsSync(codeDir)).toBe(true);
});

it('rolls code and directories back when the cache transaction fails and keeps the package disabled', async () => {
  const { pm, ctx, privateDir, history, codeDir, cache, config } = await setup();
  await pm.setEnabled(id, true);
  const prepare = ctx.storage.db.prepare.bind(ctx.storage.db);
  const spy = vi.spyOn(ctx.storage.db, 'prepare').mockImplementation(sql => {
    if (sql.includes('DELETE FROM plugin_cache')) throw new Error('cache failure');
    return prepare(sql);
  });
  await expect(pm.removePlugin(id, remove(await pm.previewRemoval(id), {
    deleteConfig: true, deleteData: true, deleteSnapshots: true,
  }))).rejects.toThrow(/cache failure/);
  spy.mockRestore();
  for (const dir of [privateDir, history, codeDir, cache.dir]) expect(fs.existsSync(dir)).toBe(true);
  expect(config()[id]).toEqual({ enabled: false, config: { key: 'private-fixture' } });
  expect(cache.get('row')).toBe(37);
  await pm.setEnabled(id, true);
  expect(ctx.get('testOwner')).toBe(true);
});

it('refuses removal if disposal cannot confirm cleanup, without touching code or private files', async () => {
  const { pm, privateDir, codeDir, config } = await setup('export function apply(ctx) { ctx.effect(() => () => { throw new Error("cleanup failed"); }); }');
  await pm.setEnabled(id, true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await expect(pm.removePlugin(id, remove(await pm.previewRemoval(id), { deleteConfig: true, deleteData: true }))).rejects.toThrow(/Cannot confirm/);
  expect(fs.existsSync(privateDir)).toBe(true);
  expect(fs.existsSync(codeDir)).toBe(true);
  expect(config()[id].config.key).toBe('private-fixture');
  await expect(pm.previewRemoval(id)).rejects.toThrow();
});

it('serializes duplicate confirmations, reload and rollback, then keeps a retained config disabled on cold start', async () => {
  const { pm, ctx, rootDir, dataDir, codeDir, privateDir } = await setup();
  await pm.setEnabled(id, true);
  const first = await pm.previewRemoval(id);
  const second = await pm.previewRemoval(id);
  const results = await Promise.allSettled([
    pm.removePlugin(id, remove(first)), pm.removePlugin(id, remove(second, { deleteData: true })),
    pm.reload(id), pm.rollback(id), pm.setEnabled(id, true), pm.savePluginConfig(id, {}),
  ]);
  expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'rejected', 'rejected', 'rejected', 'rejected']);
  expect(fs.existsSync(codeDir)).toBe(false);
  expect(fs.existsSync(privateDir)).toBe(true);
  await ctx.fiber.dispose();
  const next = new Context();
  try {
    await next.plugin(manager, { rootDir, dataDir });
    const service = next.pluginManager;
    await service.loadAllUserPlugins();
    expect(service.list()).toEqual([]);
    const review = await service.inspectPackage(archive());
    expect(review.reuseConfig).toBe(true);
    await service.installPackage({ ...approve(review), reuseConfig: true });
    expect(service.listDetailed()[0]).toMatchObject({ enabled: false, config: { key: SECRET_PLACEHOLDER } });
    expect(next.get('testOwner')).toBeUndefined();
  } finally { await next.fiber.dispose(); }
});

it('serves the two-step operation only to Studio, including a failed extension', async () => {
  const { pm, ctx, rootDir, dataDir, codeDir } = await setup('export function apply() { throw new Error("broken"); }');
  let base = '';
  await ctx.plugin(webui, { rootDir, dataDir, host: '127.0.0.1', port: 0, password: 'test-only', onListening(port) { base = `http://127.0.0.1:${port}`; } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await expect(pm.setEnabled(id, true)).rejects.toThrow();
  expect(pm.listDetailed().find(item => item.id === id)).toMatchObject({ status: 'failed', lifecycle: { kind: 'package' } });
  const post = async (route: string, body: object, headers: Record<string, string> = {}) => fetch(base + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const preview = `/api/plugins/${id}/removal-preview`;
  const uninstall = `/api/plugins/${id}/uninstall`;
  const { token } = await (await post('/api/auth/login', { password: 'test-only' })).json() as { token: string };
  const auth = { 'X-Kenshio-Token': token };
  for (const route of [preview, uninstall]) {
    expect((await post(route, {})).status).toBe(401);
    expect((await post(route, {}, { ...auth, 'X-Kenshio-Ext-Plugin': id })).status).toBe(403);
  }
  expect((await post(uninstall, {}, auth)).status).toBe(400);
  const result = await post(preview, {}, auth);
  expect(result.headers.get('cache-control')).toBe('no-store');
  const plan = await result.json() as RemovalPreview;
  expect((await post(uninstall, remove(plan), auth)).status).toBe(200);
  expect(fs.existsSync(codeDir)).toBe(false);
});
