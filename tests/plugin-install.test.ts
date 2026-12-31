import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, CONTRACT_VERSION } from '../src/contracts.ts';
import { SECRET_PLACEHOLDER } from '../src/plugin-kit.ts';
import * as webui from '../src/plugins/webui/index.ts';
import type { PackagePreview } from '../src/plugins/webui/plugin-install.ts';
import * as manager from '../src/plugins/webui/plugin-manager.ts';
import * as utils from '../src/plugins/webui/plugin-utils.ts';
import * as net from '../src/runtime/net-guard.ts';

const id = 'sample-package';
const manifest = { id, minCoreVersion: CONTRACT_VERSION, version: '1.0', author: 'Test', description: 'Local fixture', permissions: ['messages:read'] };
const schema = {
  count: { type: 'number', integer: true, label: '次数', min: 1, default: 2 },
  token: { type: 'string', label: 'Key', secret: true },
};
function localZip(options: { meta?: Record<string, unknown>; root?: string; config?: unknown; module?: string } = {}) {
  const root = options.root ?? '';
  return zipSync({
    [`${root}plugin.json`]: Buffer.from(JSON.stringify({ ...manifest, ...options.meta })),
    [`${root}index.ts`]: Buffer.from(options.module ?? 'export function apply(ctx, config) { ctx.provide("sampleResult", config.count); }'),
    [`${root}_conf_schema.json`]: Buffer.from(JSON.stringify(options.config ?? { title: id, fields: schema })),
    [`${root}assets/data.txt`]: Buffer.from('sample'),
  });
}
function upload(archive = localZip()) {
  return { source: 'zip', base64: Buffer.from(archive).toString('base64') };
}
function confirmation({ token, permissions, sha256 }: PackagePreview) {
  return { token, permissions, sha256, trustInProcess: true };
}

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

async function setup() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-install-test-'));
  cleanup.push(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const dataDir = path.join(rootDir, 'data');
  const pluginsDir = path.join(rootDir, 'plugins');
  const start = async () => {
    const ctx = new Context();
    cleanup.push(() => ctx.fiber.dispose());
    await ctx.plugin(manager, { dataDir, rootDir });
    return ctx;
  };
  const ctx = await start();
  return { ctx, service: ctx.pluginManager, dataDir, rootDir, pluginsDir, start };
}

describe('Kenshio package installation (local fixtures only)', () => {
  it('refuses an overlapping first-party suite before running any code', async () => {
    const { service, pluginsDir } = await setup();
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, 'ext-qq-notify.ts'), 'throw new Error("not a loader");');
    await expect(service.inspectPackage(upload(localZip({ meta: { id: 'suite-qq' } })))).rejects.toThrow('重复安装');
  });

  it('connects authenticated Studio preview and confirmation without importing the module', async () => {
    const { ctx, rootDir, dataDir, pluginsDir, start } = await setup();
    const load = vi.spyOn(utils, 'importPluginDirectory');
    let url = '';
    const password = 'installation-test-password';
    await ctx.plugin(webui, { rootDir, dataDir, host: '127.0.0.1', port: 0, password,
      onListening(port) { url = `http://127.0.0.1:${port}`; } });
    const post = async (route: string, body: unknown, session?: string) => {
      const response = await fetch(url + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(session ? { 'X-Kenshio-Token': session } : {}) },
        body: JSON.stringify(body),
      });
      const result: unknown = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(200);
      return result;
    };
    const { token } = await post('/api/auth/login', { password }) as { token: string };
    const preview = await post('/api/plugins/inspect', upload(localZip({ root: 'project-1/' })), token) as PackagePreview;
    expect(preview).toMatchObject({ id, version: '1.0', author: 'Test', description: 'Local fixture', permissions: manifest.permissions,
      source: 'zip', files: 4, update: false, enabled: false, hasConfig: true });
    expect(fs.existsSync(path.join(pluginsDir, id))).toBe(false);
    expect(await post('/api/plugins/install', confirmation(preview), token)).toEqual({ ok: true, id, enabled: false });
    expect(fs.readFileSync(path.join(pluginsDir, id, 'assets/data.txt'), 'utf8')).toBe('sample');
    expect(ctx.pluginManager.listDetailed()[0]).toMatchObject({ status: 'disabled', config: { count: 2 },
      schema: { fields: { count: { type: 'number', label: '次数', integer: true } } } });
    await ctx.pluginManager.savePluginConfig(id, { count: 3, token: 'test-only' });
    await ctx.fiber.dispose();
    const restarted = await start();
    await restarted.pluginManager.loadAllUserPlugins();
    expect(restarted.pluginManager.listDetailed()[0]).toMatchObject({ enabled: false, config: { count: 3, token: SECRET_PLACEHOLDER } });
    expect(load).not.toHaveBeenCalled();
  });

  it('uses the same immutable GitHub archive for inspection and confirmation (network mocked)', async () => {
    const { service } = await setup();
    const commit = 'a'.repeat(40);
    const download = vi.spyOn(net, 'fetchPublicHttp').mockResolvedValue(new Response(localZip({ root: `repo-${commit}/` })));
    const preview = await service.inspectPackage({ source: 'github', repo: 'owner/repo', commit });
    expect(download).toHaveBeenCalledWith(`https://codeload.github.com/owner/repo/zip/${commit}`, expect.objectContaining({ redirect: 'error' }));
    expect(preview.source).toBe(`github:owner/repo@${commit}`);
    await service.installPackage(confirmation(preview));
    expect(download).toHaveBeenCalledTimes(1);
    await expect(service.inspectPackage({ source: 'github', repo: 'owner/repo', commit: 'main' })).rejects.toThrow(/SHA/);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it.each([{ trustInProcess: false }, { permissions: [] }, { sha256: 'not-confirmed' }])('requires an exact, one-time approval: %o', async (change) => {
    const { service, pluginsDir } = await setup();
    const approved = confirmation(await service.inspectPackage(upload()));
    await expect(service.installPackage({ ...approved, ...change })).rejects.toThrow(/确认/);
    await expect(service.installPackage(approved)).rejects.toThrow(/重新预审/);
    expect(fs.existsSync(path.join(pluginsDir, id))).toBe(false);
  });

  it('expires pending reviews and never overwrites a legacy directory', async () => {
    const { pluginsDir, service } = await setup();
    const first = await service.inspectPackage(upload());
    vi.spyOn(Date, 'now').mockReturnValue(first.expiresAt);
    await expect(service.installPackage(confirmation(first))).rejects.toThrow(/重新预审/);
    const legacy = path.join(pluginsDir, id);
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'index.ts'), 'export function apply() {}');
    await expect(service.inspectPackage(upload())).rejects.toThrow(/旧本地目录/);
    expect(fs.readdirSync(legacy)).toEqual(['index.ts']);
  });

  it('rejects incompatible metadata and invalid form definitions before import', async () => {
    const { service } = await setup();
    const load = vi.spyOn(utils, 'importPluginDirectory');
    for (const minCoreVersion of [undefined, null, 0, CONTRACT_VERSION - 1, CONTRACT_VERSION + 1, CONTRACT_VERSION + 0.1, String(CONTRACT_VERSION)]) {
      await expect(service.inspectPackage(upload(localZip({ meta: { minCoreVersion } })))).rejects.toThrow(/契约/);
    }
    await expect(service.inspectPackage(upload(localZip({ meta: { permissions: undefined } })))).rejects.toThrow(/permissions/);
    for (const field of [
      { type: 'number', integer: true, default: 2.5 }, { type: 'int' }, { type: 'boolean', hint: 'old' },
      { type: 'select', options: ['a', 'b'], default: 'a', legacyDefault: 'b' },
    ]) {
      const config = { title: id, fields: { x: { label: 'X', ...field } } };
      await expect(service.inspectPackage(upload(localZip({ config })))).rejects.toThrow(/_conf_schema/);
    }
    expect(load).not.toHaveBeenCalled();
  });

  it('never imports a directory with an old, partial or damaged manifest, even without a form', async () => {
    const { service, pluginsDir } = await setup();
    const load = vi.spyOn(utils, 'importPluginDirectory');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = path.join(pluginsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.ts'), `export const minCoreVersion = ${CONTRACT_VERSION}; export function apply() {}`);
    for (const raw of [
      JSON.stringify({ ...manifest, minCoreVersion: 2 }), JSON.stringify({ ...manifest, minCoreVersion: undefined }),
      JSON.stringify({ version: '1', minCoreVersion: CONTRACT_VERSION }), '{"secret":"not-for-output"',
    ]) {
      fs.writeFileSync(path.join(dir, 'plugin.json'), raw);
      await expect(service.reload(`${id}/index.ts`)).rejects.toThrow(/契约版本|plugin.json/);
      expect(JSON.stringify(service.listDetailed())).not.toContain('not-for-output');
      expect(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')).toBe(raw);
    }
    expect(load).not.toHaveBeenCalled();
  });

  it('preserves native aggregate package forms, model slots and empty secret defaults', async () => {
    const { service } = await setup();
    const fields = {
      'research.apiKeys': { type: 'string[]', label: 'Keys', default: [], secret: true },
      'speech.apiKey': { type: 'string', label: 'Key', default: '', secret: true },
      'speech.mode': { type: 'select', label: 'Mode', options: ['manual', 'auto'], default: 'manual' },
      'research.model': { type: 'model', label: 'Model', default: { uid: '' }, modelFilter: { task: 'chat' } },
      'research.count': { type: 'number', label: 'Count', default: 2, slider: { min: 1, max: 8, step: 1 } },
    };
    const review = await service.inspectPackage(upload(localZip({ config: { title: 'Aggregate', fields } })));
    await service.installPackage(confirmation(review));
    expect(service.listDetailed()[0]).toMatchObject({ schema: { fields }, config: { 'research.model': { uid: '' }, 'speech.mode': 'manual' } });
    await service.savePluginConfig(id, { 'research.apiKeys': ['test-key'], 'speech.apiKey': 'test-value', 'research.model': { uid: 'chat' } });
    expect(service.listDetailed()[0]?.config).toMatchObject({ 'speech.mode': 'manual', 'research.apiKeys': SECRET_PLACEHOLDER, 'speech.apiKey': SECRET_PLACEHOLDER, 'research.model': { uid: 'chat' } });
    await expect(service.savePluginConfig(id, { 'research.model': 3 })).rejects.toThrow(/_conf_schema/);
    expect(() => service.getConfigFields(id, ['research.apiKeys'])).toThrow(/不可访问/);
  });

  it('snapshots disabled package updates and restores declarative forms without loading', async () => {
    const { service } = await setup();
    const load = vi.spyOn(utils, 'importPluginDirectory');
    const first = await service.inspectPackage(upload());
    const stale = await service.inspectPackage(upload());
    await service.installPackage(confirmation(first));
    await expect(service.installPackage(confirmation(stale))).rejects.toThrow(/状态已变化/);
    await service.savePluginConfig(id, { count: 4, token: 'fixture' });
    const second = await service.inspectPackage(upload(localZip({ meta: { version: '2' }, config: { title: 'New', fields: schema } })));
    expect(second).toMatchObject({ enabled: false, update: true });
    await service.installPackage(confirmation(second));
    expect(service.listDetailed()[0]).toMatchObject({ schema: { title: 'New' }, config: { count: 4, token: SECRET_PLACEHOLDER } });
    expect(service.listSnapshots(id)).toHaveLength(1);
    await service.rollback(id);
    expect(service.listDetailed()[0]).toMatchObject({ schema: { title: id }, manifest: { version: '1.0' } });
    expect(load).not.toHaveBeenCalled();
  });

  it('hot-updates an active package only after matching confirmation, keeping saved values', async () => {
    const { service, ctx } = await setup();
    await service.installPackage(confirmation(await service.inspectPackage(upload())));
    await service.savePluginConfig(id, { count: 4 });
    await service.setEnabled(id, true);
    const candidate = await service.inspectPackage(upload(localZip({ meta: { version: '2' },
      module: 'export function apply(ctx, config) { ctx.provide("sampleResult", config.count * 2); }' })));
    expect(ctx.get('sampleResult')).toBe(4);
    expect(await service.installPackage(confirmation(candidate))).toEqual({ ok: true, id, enabled: true });
    expect(ctx.get('sampleResult')).toBe(8);
    await service.rollback(id);
    expect(ctx.get('sampleResult')).toBe(4);
  });

  it('uses the existing hot-reload recovery path for a failed update to an active fixture', async () => {
    const { ctx, service, pluginsDir } = await setup();
    await service.installPackage(confirmation(await service.inspectPackage(upload())));
    await service.setEnabled(id, true);
    expect(ctx.get('sampleResult')).toBe(2);
    const candidate = await service.inspectPackage(upload(localZip({ meta: { version: '2' }, module: 'export function apply() { throw new Error("fixture failed"); }' })));
    expect(candidate).toMatchObject({ enabled: true, update: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(service.installPackage(confirmation(candidate))).rejects.toThrow(/restored.*fixture failed/);
    expect(ctx.get('sampleResult')).toBe(2);
    expect(service.listDetailed()[0]).toMatchObject({ status: 'running', manifest: { version: '1.0' } });
    expect(fs.readFileSync(path.join(pluginsDir, id, 'plugin.json'), 'utf8')).toBe(JSON.stringify(manifest));
  });
});
