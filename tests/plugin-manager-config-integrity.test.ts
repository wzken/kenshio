import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '../src/contracts.ts';
import { createKernel } from '../src/kernel.ts';
import { readSavedPluginConfigs } from '../src/runtime/plugin-config-file.ts';
import { PluginManagerServiceImpl } from '../src/plugins/webui/plugin-manager.ts';

describe('plugin configuration integrity', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  function setup() {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-config-integrity-'));
    cleanups.push(() => fs.rmSync(rootDir, { recursive: true, force: true }));
    const dataDir = path.join(rootDir, 'data');
    const pluginsDir = path.join(rootDir, 'plugins');
    fs.mkdirSync(dataDir);
    fs.mkdirSync(pluginsDir);
    fs.writeFileSync(path.join(pluginsDir, 'ext-fixture.ts'), `export const name = 'ext-fixture'; export function apply() {}`);
    return { rootDir, dataDir, file: path.join(dataDir, 'plugin-configs.json') };
  }

  it('fails kernel startup on corrupt config and permits a fresh boot after repair', async () => {
    const { rootDir, file } = setup();
    const malformed = '{"ext-fixture":{"enabled":false}';
    fs.writeFileSync(file, malformed);
    const options = { rootDir, webuiListen: false, registerSignalHandlers: false };
    const apply = vi.fn();
    await expect(createKernel({ ...options, foundationProfile: [{ plugin: { name: 'fixture', apply }, services: [] }] }))
      .rejects.toThrow(`${file} 包含无效 JSON`);
    expect(apply).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe(malformed);

    fs.writeFileSync(file, JSON.stringify({ 'ext-fixture': { enabled: false } }));
    const ctx = await createKernel(options);
    cleanups.push(() => ctx.root.fiber.dispose());
    expect(ctx.pluginManager.listDetailed()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'ext-fixture', enabled: false, status: 'disabled' }),
    ]));
  });

  it('distinguishes an absent config from a read failure and does not echo secret config text in parse errors', () => {
    const { file, dataDir } = setup();
    expect(readSavedPluginConfigs(file)).toBeUndefined();
    expect(() => readSavedPluginConfigs(dataDir)).toThrow(`无法读取 ${dataDir}`);
    fs.writeFileSync(file, 'private-fixture-value');
    expect(() => readSavedPluginConfigs(file)).toThrow(new Error(`${file} 包含无效 JSON`));
  });

  it.each(['', '{"ext-fixture":', '{"ext-fixture":{"enabled":"false"}}', '[]'])(
    'keeps disabled extensions and blocks saves when disk config is corrupt (%j)', async (malformed) => {
      const { rootDir, dataDir, file } = setup();
      const snapshot = { 'ext-fixture': { enabled: false }, other: { enabled: true, config: { saved: 7 } } };
      fs.writeFileSync(file, JSON.stringify(snapshot));
      const ctx = new Context();
      cleanups.push(() => ctx.root.fiber.dispose());
      const manager = new PluginManagerServiceImpl(ctx, { rootDir, dataDir, corePlugins: [{ name: 'sample',
        schema: { title: 'Sample', fields: { saved: { type: 'number', label: 'Saved' } } } }] });
      await manager.loadAllUserPlugins();
      const disabled = expect.objectContaining({ id: 'ext-fixture', enabled: false, status: 'disabled' });
      expect(manager.listDetailed()).toEqual(expect.arrayContaining([disabled]));

      fs.writeFileSync(file, malformed);
      await expect(manager.reloadSavedConfigs()).rejects.toThrow(/plugin-configs\.json/);
      await expect(manager.setEnabled('ext-fixture.ts', true)).rejects.toThrow(/plugin-configs\.json/);
      await expect(manager.savePluginConfig('sample', { saved: 1 })).rejects.toThrow(/plugin-configs\.json/);
      expect(fs.readFileSync(file, 'utf8')).toBe(malformed);
      expect(manager.listDetailed()).toEqual(expect.arrayContaining([disabled]));

      const repaired = { ...snapshot, other: { enabled: true, config: { saved: 8 } } };
      fs.writeFileSync(file, JSON.stringify(repaired));
      await expect(manager.savePluginConfig('sample', { saved: 1 })).rejects.toThrow(/plugin-configs\.json/);
      await manager.reloadSavedConfigs();
      await manager.savePluginConfig('sample', { saved: 1 });
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...repaired, sample: { enabled: true, config: { saved: 1 } } });
    },
  );

  it('retains the loaded config when its file disappears', async () => {
    const { rootDir, dataDir, file } = setup();
    fs.writeFileSync(file, JSON.stringify({ 'ext-fixture': { enabled: false } }));
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    const manager = new PluginManagerServiceImpl(ctx, { rootDir, dataDir });
    await manager.loadAllUserPlugins();

    fs.renameSync(file, `${file}.backup`);
    await expect(manager.reloadSavedConfigs()).rejects.toThrow(/plugin-configs\.json/);
    await expect(manager.setEnabled('ext-fixture.ts', true)).rejects.toThrow(/plugin-configs\.json/);
    expect(fs.existsSync(file)).toBe(false);
    expect(manager.listDetailed()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'ext-fixture', enabled: false, status: 'disabled' }),
    ]));
  });

  it('blocks removed fields on disk, masks them, and rejects edits without changing the original file', async () => {
    const { rootDir, dataDir, file } = setup();
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    const original = JSON.stringify({ 'ext-fixture': { config: { retired: 'hidden-secret' } } });
    fs.writeFileSync(file, original);
    fs.writeFileSync(path.join(dataDir, 'plugin-schemas.json'), JSON.stringify({ version: 1, plugins: { 'ext-fixture': [] } }));
    fs.writeFileSync(path.join(rootDir, 'plugins', 'ext-fixture.ts'), `
      export const schema = { title: 'Fixture', fields: { limit: { type: 'number', label: 'Limit' } } };
      export function apply(ctx) { ctx.provide('fixtureStarted', true); }
    `);
    const manager = new PluginManagerServiceImpl(ctx, { rootDir, dataDir });
    await expect(manager.reload('ext-fixture')).rejects.toThrow(/Schema/);
    expect(ctx.get('fixtureStarted')).toBeUndefined();
    expect(manager.listDetailed()[0]).toMatchObject({ status: 'failed', configHidden: true, config: {} });
    expect(JSON.stringify(manager.listDetailed())).not.toContain('hidden-secret');
    await expect(manager.savePluginConfig('ext-fixture', { limit: 3 })).rejects.toThrow(/Schema/);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });

  it('does not apply a source module with obsolete schema properties', async () => {
    const { rootDir, dataDir } = setup();
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    fs.writeFileSync(path.join(rootDir, 'plugins', 'ext-fixture.ts'), `
      export const schema = { title: 'Fixture', fields: {
        mode: { type: 'select', label: 'Mode', options: ['a', 'b'], default: 'a', legacyDefault: 'b' },
      } };
      export function apply(ctx) { ctx.provide('fixtureStarted', true); }
    `);
    const manager = new PluginManagerServiceImpl(ctx, { rootDir, dataDir });
    await expect(manager.reload('ext-fixture')).rejects.toThrow(/字段无效/);
    expect(ctx.get('fixtureStarted')).toBeUndefined();
  });

  it('rejects whole-file Studio saves after corruption or deletion and accepts a repaired file', async () => {
    const { rootDir, file } = setup();
    const snapshot = { 'ext-fixture': { enabled: false }, other: { enabled: true } };
    fs.writeFileSync(file, JSON.stringify(snapshot));
    const listening = Promise.withResolvers<number>();
    const password = 'local-config-fixture';
    const ctx = await createKernel({ rootDir, webuiListen: true, webuiPort: 0, webuiPassword: password,
      onWebuiListening: listening.resolve, registerSignalHandlers: false });
    cleanups.push(() => ctx.root.fiber.dispose());
    const base = `http://127.0.0.1:${await listening.promise}`;
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
    });
    expect(login.status).toBe(200);
    const { token } = await login.json() as { token: string };
    const save = () => fetch(`${base}/api/configs/plugin-configs.json`, { method: 'PUT',
      headers: { 'X-Kenshio-Token': token, Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { other: { enabled: false } } }) });

    const malformed = '{"ext-fixture":';
    fs.writeFileSync(file, malformed);
    expect((await save()).status).toBe(409);
    expect(fs.readFileSync(file, 'utf8')).toBe(malformed);
    fs.renameSync(file, `${file}.backup`);
    expect((await save()).status).toBe(409);
    expect(fs.existsSync(file)).toBe(false);
    fs.writeFileSync(file, JSON.stringify(snapshot));
    expect((await save()).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...snapshot, other: { enabled: false } });
    expect(ctx.pluginManager.listDetailed()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'ext-fixture', enabled: false, status: 'disabled' }),
    ]));
  });
});
