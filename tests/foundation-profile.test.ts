import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '../src/contracts.ts';
import { defaultFoundationProfile, type FoundationProfileEntry } from '../src/foundation-profile.ts';
import { createKernel, type KernelOptions } from '../src/kernel.ts';
import type { PluginManagerServiceImpl } from '../src/plugins/webui/plugin-manager.ts';
import { groupEvent } from './engine/live-harness.ts';

const cleanups: (() => void | Promise<void>)[] = [];
const foundationPlugins = [
  'lifecycle', 'logging', 'approval', 'auth', 'storage-sqlite', 'llm-router', 'embed-builtin', 'pipeline',
];

function createRoot(): string {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kenshio-foundation-profile-'));
  cleanups.push(() => {
    expect(fs.realpathSync(root)).toBe(root);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function profileFor(rootDir: string): readonly FoundationProfileEntry[] {
  return defaultFoundationProfile({
    dataDir: path.join(rootDir, 'data'),
    safeMode: true,
    registerSignalHandlers: false,
  });
}

async function boot(rootDir: string, foundationProfile?: KernelOptions['foundationProfile']): Promise<Context> {
  const ctx = await createKernel({
    rootDir, foundationProfile, safeMode: true, webuiListen: false, webuiAuthDisabled: true, registerSignalHandlers: false,
  });
  cleanups.push(() => ctx.root.fiber.dispose());
  return ctx;
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('foundation capability profiles', () => {
  it('mounts the ordered default and lists each foundation plugin once in Studio', async () => {
    const root = createRoot();
    expect(profileFor(root).map(({ plugin }) => plugin.name)).toEqual(foundationPlugins);

    const ctx = await boot(root);
    for (const service of ['lifecycle', 'logs', 'approval', 'auth', 'storage', 'llm', 'pipeline'] as const) {
      expect(ctx.get(service), service).toBeDefined();
    }
    expect(ctx.lifecycle.safeMode).toBe(true);
    expect(ctx.llm.embedProfile()?.id).toBe('builtin-bge-m3');
    const plugins = (ctx.pluginManager as PluginManagerServiceImpl).listDetailed();
    for (const id of [...foundationPlugins, 'webui']) {
      expect(plugins.filter((plugin) => plugin.id === id)).toEqual([
        expect.objectContaining({ isCore: true, enabled: true, status: 'running' }),
      ]);
    }
  });

  it('loads the persisted logging level and hot-reloads edits from Studio', async () => {
    const root = createRoot();
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(dataDir, 'plugin-configs.json'), JSON.stringify({
      logging: { enabled: true, config: { defaultLevel: 'warn' } },
    }));

    const ctx = await boot(root);
    expect(ctx.logs.defaultLevel).toBe('warn');
    const manager = ctx.pluginManager as PluginManagerServiceImpl;
    await expect(manager.savePluginConfig('logging', { defaultLevel: 'debug' })).resolves.toMatchObject({
      reloaded: true,
      requiresRestart: false,
    });
    expect(ctx.logs.defaultLevel).toBe('debug');
  });

  it('accepts an auth replacement and starts without built-in embedding', async () => {
    const root = createRoot();
    const customAuth: FoundationProfileEntry = {
      plugin: {
        name: 'profile-test-auth',
        apply(ctx: Context, config: { adminId: string }) {
          ctx.provide('auth', { isAdmin: (event) => event.senderId === config.adminId });
        },
      },
      config: { adminId: 'profile-member' },
      services: ['auth'],
    };
    const profile = profileFor(root)
      .filter(({ plugin }) => plugin.name !== 'embed-builtin')
      .map((entry) => entry.plugin.name === 'auth' ? customAuth : entry);

    const ctx = await boot(root, profile);
    expect(ctx.auth.isAdmin(groupEvent({ senderId: 'profile-member' }))).toBe(true);
    expect(ctx.auth.isAdmin(groupEvent({ senderId: 'other-member' }))).toBe(false);
    expect(ctx.llm.embedProfile()).toBeUndefined();
    expect(ctx.get('ingress')).toBeDefined();
    const plugins = (ctx.pluginManager as PluginManagerServiceImpl).listDetailed();
    expect(plugins.filter(({ id }) => id === 'profile-test-auth')).toEqual([
      expect.objectContaining({ isCore: true, status: 'running' }),
    ]);
    expect(plugins.map(({ id }) => id)).not.toContain('auth');
    expect(plugins.map(({ id }) => id)).not.toContain('embed-builtin');
  });

  it('rejects a profile missing required auth', async () => {
    const root = createRoot();
    const profile = profileFor(root).filter(({ plugin }) => plugin.name !== 'auth');
    await expect(boot(root, profile)).rejects.toThrow(/foundation.*required service.*auth/i);
  });

  it('rejects a pending optional plugin before later entries start', async () => {
    const root = createRoot();
    const applyPending = vi.fn();
    const applyLater = vi.fn();
    await expect(boot(root, [
      ...profileFor(root),
      { plugin: { name: 'pending-probe', inject: ['missingTestDependency'], apply: applyPending }, services: [] },
      { plugin: { name: 'later-probe', apply: applyLater }, services: [] },
    ])).rejects.toThrow(/pending-probe.*did not activate/);
    expect(applyPending).not.toHaveBeenCalled();
    expect(applyLater).not.toHaveBeenCalled();
  });

  it('rejects a false service declaration and awaits reverse-order cleanup', async () => {
    const root = createRoot();
    const signalListeners = process.listeners('SIGTERM');
    const profile = defaultFoundationProfile({
      dataDir: path.join(root, 'data'),
      safeMode: true,
      registerSignalHandlers: true,
    });
    const disposed: string[] = [];
    let capturedDb: Context['storage']['db'] | undefined;
    const probe = (name: string, services: readonly string[]): FoundationProfileEntry => ({
      plugin: {
        name,
        inject: ['storage'],
        apply(ctx: Context) {
          capturedDb = ctx.storage.db;
          expect(process.listenerCount('SIGTERM')).toBe(signalListeners.length + 1);
          ctx.effect(() => async () => {
            await Promise.resolve();
            disposed.push(name);
          });
        },
      },
      services,
    });

    await expect(boot(root, [
      ...profile,
      probe('first-probe', []),
      probe('false-provider', ['auth']),
    ])).rejects.toThrow(/false-provider.*auth/);
    expect(disposed).toEqual(['false-provider', 'first-probe']);
    expect(process.listeners('SIGTERM')).toEqual(signalListeners);
    expect(capturedDb?.open).toBe(false);
    expect((await boot(root)).storage.db.open).toBe(true);
  });
});
