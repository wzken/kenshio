import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type PluginConfigSchema } from '../src/contracts.ts';
import { PluginManagerServiceImpl, type CorePluginMeta } from '../src/plugins/webui/plugin-manager.ts';

const schema: PluginConfigSchema = {
  title: 'Lifecycle',
  fields: {
    value: { type: 'number', label: 'Value', default: 0 },
    port: { type: 'number', label: 'Port', default: 8080, requiresRestart: true },
  },
};

describe('plugin manager async configuration lifecycle', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
    vi.restoreAllMocks();
  });

  function setup(hotReload: CorePluginMeta['hotReload']) {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-config-lifecycle-'));
    fs.mkdirSync(path.join(rootDir, 'plugins'));
    const dataDir = path.join(rootDir, 'data');
    fs.mkdirSync(dataDir);
    const ctx = new Context();
    const manager = new PluginManagerServiceImpl(ctx, {
      rootDir, dataDir, corePlugins: [{ name: 'strategy', schema, hotReload }],
    });
    cleanups.push(() => fs.rmSync(rootDir, { recursive: true, force: true }));
    cleanups.push(() => ctx.root.fiber.dispose());
    return { manager, configsPath: path.join(dataDir, 'plugin-configs.json') };
  }

  it('reports async activation failures for saves, patches, and raw config reload', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const hotReload = vi.fn(async () => { throw new Error('activation failed'); });
    const { manager, configsPath } = setup(hotReload);
    await expect(manager.savePluginConfig('strategy', { value: 1 })).resolves.toEqual({
      reloaded: false, requiresRestart: true,
    });
    await expect(manager.patchConfigFields('strategy', { value: 2 }, { value: 1 })).resolves.toEqual({
      reloaded: false, requiresRestart: true,
    });
    fs.writeFileSync(configsPath, JSON.stringify({ strategy: { config: { value: 3 } } }));
    await expect(manager.reloadSavedConfigs()).resolves.toEqual({ requiresRestart: true });
    expect(hotReload).toHaveBeenCalledTimes(3);
  });

  it('serializes rapid saves and patches until each async activation completes', async () => {
    let releaseFirst!: () => void;
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => { started = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const activated: number[] = [];
    let active = 0;
    const hotReload = vi.fn(async (config: Record<string, unknown>) => {
      active++;
      expect(active).toBe(1);
      if (config.value === 1) {
        started();
        await firstGate;
      }
      activated.push(Number(config.value));
      active--;
    });
    const { manager, configsPath } = setup(hotReload);
    const firstSave = manager.savePluginConfig('strategy', { value: 1 });
    await firstStarted;
    const secondSave = manager.savePluginConfig('strategy', { value: 2 });
    const patch = manager.patchConfigFields('strategy', { value: 3 }, { value: 2 });
    expect(hotReload).toHaveBeenCalledTimes(1);
    releaseFirst();
    const results = await Promise.all([firstSave, secondSave, patch]);
    expect(results.every((result) => result.reloaded && !result.requiresRestart)).toBe(true);
    expect(activated).toEqual([1, 2, 3]);
    expect(JSON.parse(fs.readFileSync(configsPath, 'utf8')).strategy.config.value).toBe(3);
  });

  it('queues raw config reload behind an in-flight save and before the next save', async () => {
    let started!: () => void;
    let release!: () => void;
    const firstStarted = new Promise<void>((resolve) => { started = resolve; });
    const firstGate = new Promise<void>((resolve) => { release = resolve; });
    const activated: unknown[] = [];
    const hotReload = vi.fn(async (config: Record<string, unknown>) => {
      if (config.value === 1) {
        started();
        await firstGate;
      }
      activated.push(config.value);
    });
    const { manager, configsPath } = setup(hotReload);
    const first = manager.savePluginConfig('strategy', { value: 1 });
    await firstStarted;
    fs.writeFileSync(configsPath, JSON.stringify({ strategy: { config: { value: 2 } } }));
    const reload = manager.reloadSavedConfigs();
    const last = manager.savePluginConfig('strategy', { value: 3 });
    expect(hotReload).toHaveBeenCalledTimes(1);
    release();
    await expect(reload).resolves.toEqual({ requiresRestart: false });
    await Promise.all([first, last]);
    expect(activated).toEqual([1, 2, 3]);
    expect(JSON.parse(fs.readFileSync(configsPath, 'utf8')).strategy.config.value).toBe(3);
  });

  it('keeps reporting a pending restart while applying later strategy changes', async () => {
    const hotReload = vi.fn(async (_config: Record<string, unknown>) => {});
    const { manager, configsPath } = setup(hotReload);
    await expect(manager.savePluginConfig('strategy', { port: 8081 })).resolves.toEqual({
      reloaded: false, requiresRestart: true,
    });
    expect(hotReload).not.toHaveBeenCalled();

    await expect(manager.savePluginConfig('strategy', { port: 8081, value: 1 })).resolves.toEqual({
      reloaded: true, requiresRestart: true,
    });
    expect(hotReload).toHaveBeenLastCalledWith({ value: 1 });
    await expect(manager.patchConfigFields('strategy', { value: 2 }, { value: 1 })).resolves.toEqual({
      reloaded: true, requiresRestart: true,
    });
    expect(hotReload).toHaveBeenLastCalledWith({ value: 2 });

    fs.writeFileSync(configsPath, JSON.stringify({ strategy: { config: { port: 8081, value: 3 } } }));
    await expect(manager.reloadSavedConfigs()).resolves.toEqual({ requiresRestart: true });
    expect(hotReload).toHaveBeenLastCalledWith({ value: 3 });
    await expect(manager.reloadSavedConfigs()).resolves.toEqual({ requiresRestart: true });
    expect(hotReload).toHaveBeenCalledTimes(3);

    fs.writeFileSync(configsPath, JSON.stringify({ strategy: { config: { port: 8080, value: 3 } } }));
    await expect(manager.reloadSavedConfigs()).resolves.toEqual({ requiresRestart: false });
    expect(hotReload).toHaveBeenCalledTimes(3);
  });
});
