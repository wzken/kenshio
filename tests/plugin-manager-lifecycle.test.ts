import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type PluginConfigSchema } from '../src/contracts.ts';
import * as pluginManagerPlugin from '../src/plugins/webui/plugin-manager.ts';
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
      rootDir, dataDir, corePlugins: [{ name: 'strategy', schema, hotReload }, { name: 'boot', schema }],
    });
    cleanups.push(() => fs.rmSync(rootDir, { recursive: true, force: true }));
    cleanups.push(() => ctx.root.fiber.dispose());
    return { manager, configsPath: path.join(dataDir, 'plugin-configs.json') };
  }

  it('reports async activation failures for saves, patches, and raw config reload', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const hotReload = vi.fn(async () => { throw new Error('activation failed'); });
    const { manager, configsPath } = setup(hotReload);
    const failed = { activationFailed: true, restored: false, diskRestored: true, requiresRestart: false };
    await expect(manager.savePluginConfig('strategy', { value: 1 })).resolves.toMatchObject(failed);
    expect(JSON.parse(fs.readFileSync(configsPath, 'utf8'))).toEqual({});
    await expect(manager.patchConfigFields('strategy', { value: 2 }, {})).rejects.toThrow('热重载失败');
    expect(JSON.parse(fs.readFileSync(configsPath, 'utf8'))).toEqual({});
    fs.writeFileSync(configsPath, JSON.stringify({ strategy: { config: { value: 3 } }, other: { enabled: true } }));
    await expect(manager.reloadSavedConfigs()).resolves.toMatchObject(failed);
    expect(JSON.parse(fs.readFileSync(configsPath, 'utf8'))).toEqual({ other: { enabled: true } });
    expect(hotReload).toHaveBeenCalledTimes(3);
  });

  it('refuses to overwrite an external change during activation or on a stale checked save', async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { manager, configsPath } = setup(async () => {
      entered.resolve();
      await finish.promise;
      throw new Error('activation failed');
    });
    await expect(manager.savePluginConfig('strategy', { value: 2 }, { value: 1 })).rejects.toThrow('配置已变更');
    const saving = manager.savePluginConfig('strategy', { value: 2 }, {});
    await entered.promise;
    const external = JSON.stringify({ strategy: { config: { value: 4 } } });
    fs.writeFileSync(configsPath, external);
    finish.resolve();
    await expect(saving).resolves.toMatchObject({ activationFailed: true, diskRestored: false });
    expect(fs.readFileSync(configsPath, 'utf8')).toBe(external);
    await expect(manager.savePluginConfig('strategy', { value: 3 })).rejects.toThrow('已变更');
  });

  it('reports a failed atomic rollback and keeps the last good baseline for recovery', async () => {
    const { manager, configsPath } = setup(async () => {
      vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk error'); });
      throw new Error('activation failed');
    });
    await expect(manager.savePluginConfig('strategy', { value: 1 })).resolves.toMatchObject({
      activationFailed: true, diskRestored: false, error: expect.stringContaining('重启前'),
    });
    expect(JSON.parse(fs.readFileSync(configsPath, 'utf8')).strategy.config.value).toBe(1);
    expect(manager.getConfigFields('strategy', ['value'])).toEqual({});
    await expect(manager.savePluginConfig('strategy', { value: 2 })).rejects.toThrow('已变更');
  });

  it('retains concurrent unrelated writes and checks the expected configuration under the same plugin lock', async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { manager, configsPath } = setup(async config => {
      if (config.value !== 2) return;
      entered.resolve();
      await finish.promise;
      throw new Error('activation failed');
    });
    await manager.savePluginConfig('strategy', { value: 1 });
    const failure = manager.savePluginConfig('strategy', { value: 2 });
    await entered.promise;
    const queued = manager.savePluginConfig('strategy', { value: 3 }, { value: 2 });
    expect(() => manager.readSavedConfigsForUpdate()).toThrow('正在更新');
    await manager.savePluginConfig('boot', { port: 9000 });
    finish.resolve();
    await expect(failure).resolves.toMatchObject({ activationFailed: true, diskRestored: true });
    await expect(queued).rejects.toThrow('配置已变更');
    expect(JSON.parse(fs.readFileSync(configsPath, 'utf8'))).toEqual({
      strategy: { enabled: true, config: { value: 1 } }, boot: { enabled: true, config: { port: 9000 } },
    });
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

  it('drains an active configuration save and rejects queued saves on manager disposal', async () => {
    const rootDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kenshio-manager-shutdown-'));
    const dataDir = path.join(rootDir, 'data');
    const ctx = new Context();
    cleanups.push(() => {
      expect(fs.realpathSync(rootDir)).toBe(rootDir);
      fs.rmSync(rootDir, { recursive: true, force: true });
    });
    cleanups.push(() => ctx.root.fiber.dispose());
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const hotReload = vi.fn(async () => {
      entered.resolve();
      await finish.promise;
    });
    const fiber = await ctx.plugin(pluginManagerPlugin, {
      rootDir, dataDir, corePlugins: [{ name: 'strategy', schema, hotReload }],
    });
    const manager = ctx.pluginManager;
    const active = manager.savePluginConfig('strategy', { value: 1 });
    await entered.promise;
    const queued = manager.savePluginConfig('strategy', { value: 2 }).catch((error: unknown) => error);
    const stopped = vi.fn();
    const stopping = fiber.dispose().then(stopped);
    try {
      await setImmediate();
      expect(stopped).not.toHaveBeenCalled();
      await expect(manager.savePluginConfig('strategy', { value: 3 })).rejects.toThrow(/stopping/i);
    } finally {
      finish.resolve();
      await Promise.allSettled([active, queued, stopping]);
    }
    expect(await queued).toEqual(expect.objectContaining({ message: expect.stringMatching(/stopping/i) }));
    expect(hotReload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'plugin-configs.json'), 'utf8'))).toMatchObject({
      strategy: { config: { value: 1 } },
    });
    expect(ctx.get('pluginManager')).toBeUndefined();
  });

  it('waits for extension cleanup and stops a concurrent reload before loading the replacement', async () => {
    const rootDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kenshio-manager-reload-shutdown-'));
    const pluginsDir = path.join(rootDir, 'plugins');
    const ctx = new Context();
    cleanups.push(() => {
      expect(fs.realpathSync(rootDir)).toBe(rootDir);
      fs.rmSync(rootDir, { recursive: true, force: true });
    });
    cleanups.push(() => ctx.root.fiber.dispose());
    fs.mkdirSync(pluginsDir);
    const file = path.join(pluginsDir, 'ext-shutdown-fixture.ts');
    fs.writeFileSync(file, 'export const name = "ext-shutdown-fixture"; export function apply() {}\n');

    const managerFiber = await ctx.plugin(pluginManagerPlugin, { rootDir, dataDir: path.join(rootDir, 'data') });
    const manager = ctx.pluginManager;
    await manager.loadAllUserPlugins();
    const [extension] = [...ctx.registry.values()].find(({ name }) => name === 'ext-shutdown-fixture')!.fibers;
    const cleanupEntered = Promise.withResolvers<void>();
    const finishCleanup = Promise.withResolvers<void>();
    extension!.ctx.effect(() => async () => {
      cleanupEntered.resolve();
      await finishCleanup.promise;
    });
    const replacement = vi.fn();
    ctx.on('internal/plugin', (fiber) => {
      if (fiber.name === 'ext-shutdown-fixture' && fiber.uid !== null) replacement();
    });

    const reloading = expect(manager.reload('ext-shutdown-fixture')).rejects.toThrow(/stopping/i);
    await cleanupEntered.promise;
    const stopped = vi.fn();
    const stopping = managerFiber.dispose().then(stopped);
    try {
      await setImmediate();
      expect(stopped).not.toHaveBeenCalled();
    } finally {
      finishCleanup.resolve();
      await stopping;
    }
    await reloading;
    expect(replacement).not.toHaveBeenCalled();
    expect([...ctx.registry.values()].map(({ name }) => name)).not.toContain('ext-shutdown-fixture');
    expect(fs.readdirSync(pluginsDir)).toEqual(['ext-shutdown-fixture.ts']);
  });
});
