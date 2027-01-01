import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type PluginConfigSchema } from '../src/contracts.ts';
import { defaultFoundationProfile } from '../src/foundation-profile.ts';
import { createKernel, type KernelOptions } from '../src/kernel.ts';
import type { WebuiPluginConfig } from '../src/plugins/webui/index.ts';
import { PluginManagerServiceImpl } from '../src/plugins/webui/plugin-manager.ts';
import { defaultRuntimeProfile, type RuntimeProfileEntry } from '../src/runtime-profile.ts';
import * as maintenanceRuntime from '../src/plugins/maintenance-runtime.ts';
import * as proactiveRuntime from '../src/plugins/proactive-runtime.ts';
import * as turnRuntime from '../src/plugins/turn-runtime.ts';
import * as jobsRuntime from '../src/plugins/jobs/index.ts';
import * as approvalRuntime from '../src/plugins/approval/index.ts';
import * as memorySystem from '../src/plugins/memory-system.ts';
import * as userPluginLoader from '../src/plugins/user-plugin-loader.ts';
import { createFakeLlm, groupEvent } from './engine/live-harness.ts';
import { mountPluginProfile } from '../src/plugin-profile.ts';

const cleanups: (() => void | Promise<void>)[] = [];
const STUDIO_PASSWORD = 'runtime-profile-test';

async function studioHeaders(base: string): Promise<HeadersInit> {
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: STUDIO_PASSWORD }),
  });
  expect(login.status).toBe(200);
  const { token } = await login.json() as { token: string };
  return { 'X-Kenshio-Token': token };
}

function createRoot(): string {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kenshio-runtime-profile-'));
  cleanups.push(() => {
    expect(fs.realpathSync(root)).toBe(root);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

async function boot(rootDir: string, options: KernelOptions = {}): Promise<Context> {
  const ctx = await createKernel({ rootDir, safeMode: true, registerSignalHandlers: false, webuiListen: false, webuiPassword: STUDIO_PASSWORD, ...options });
  cleanups.push(() => ctx.root.fiber.dispose());
  return ctx;
}

function profileFor(rootDir: string, webuiConfig: WebuiPluginConfig = {}): readonly RuntimeProfileEntry[] {
  const dataDir = path.join(rootDir, 'data');
  return defaultRuntimeProfile({
    dataDir,
    enableProactive: false,
    cacheMaxMb: () => 512,
    webuiConfig: { rootDir, dataDir, listen: false, password: STUDIO_PASSWORD, ...webuiConfig },
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (cleanups.length) await cleanups.pop()!();
});

describe('runtime capability profiles', () => {
  it('rolls back core fibers when a final loader fails, even when cleanup fails', async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.root.fiber.dispose());
    const disposed: string[] = [];
    const mounted = new Map();
    const first = { name: 'first', apply(child: Context) {
      child.effect(() => () => { disposed.push('first'); });
    } };
    const second = { name: 'second', apply(child: Context) {
      child.effect(() => () => { disposed.push('second'); throw new Error('cleanup failed'); });
    } };
    const loader = { name: 'loader', apply() { throw new Error('cannot load extensions'); } };
    await expect(mountPluginProfile(ctx, 'Test', [first, second].map((plugin) => ({ plugin, services: [] })),
      [], mounted, [{ plugin: loader, services: [] }])).rejects.toThrow(/loader.*did not activate|cannot load extensions/);
    expect(disposed).toEqual(['second', 'first']);
    expect(mounted.size).toBe(0);
  });

  it.each([
    { safeMode: false, loadUserPlugins: undefined, selected: true, loads: true },
    { safeMode: true, loadUserPlugins: undefined, selected: true, loads: false },
    { safeMode: false, loadUserPlugins: false, selected: true, loads: false },
    { safeMode: true, loadUserPlugins: true, selected: true, loads: true },
    { safeMode: false, loadUserPlugins: true, selected: false, loads: false },
  ])('loads user extensions according to Profile and startup options %#', async ({ safeMode, loadUserPlugins, selected, loads }) => {
    const root = createRoot();
    const pluginsDir = path.join(root, 'plugins');
    fs.mkdirSync(pluginsDir);
    fs.writeFileSync(path.join(pluginsDir, 'ext-profile-fixture.ts'), 'export const name = "ext-profile-fixture"; export function apply() {}\n');

    const ctx = await boot(root, {
      safeMode,
      loadUserPlugins,
      runtimeProfile: selected ? undefined : profileFor(root).filter(({ plugin }) => plugin !== userPluginLoader),
    });

    expect(ctx.registry.has(userPluginLoader)).toBe(loads);
    expect(ctx.pluginManager.list().find(({ file }) => file === 'ext-profile-fixture.ts')?.status === 'running').toBe(loads);
  });

  it('declares maintenance and proactive runtimes as independent profile plugins', () => {
    const rootDir = createRoot();
    const profile = profileFor(rootDir);
    expect(profile.map(({ plugin }) => plugin)).toContain(maintenanceRuntime);
    expect(profile.map(({ plugin }) => plugin)).toContain(proactiveRuntime);
  });

  it('starts default runtime services and registers the media Studio routes', async () => {
    const listening = Promise.withResolvers<number>();
    const ctx = await boot(createRoot(), {
      webuiListen: true, webuiPort: 0, onWebuiListening: listening.resolve,
    });
    for (const service of ['webui', 'pluginManager', 'platform', 'media', 'governance', 'graph', 'actor', 'effects', 'ingress', 'jobs', 'feedback', 'proactive', 'adapterLifecycle'] as const) {
      expect(ctx.get(service), service).toBeDefined();
    }
    expect((ctx.pluginManager as PluginManagerServiceImpl).listDetailed().find(({ id }) => id === 'chat-config')).toMatchObject({
      enabled: true,
      status: 'running',
    });
    const baseUrl = `http://127.0.0.1:${await listening.promise}`;
    const headers = await studioHeaders(baseUrl);
    const response = await fetch(`${baseUrl}/api/media/assets`, { headers });
    expect(response.status, await response.text()).toBe(200);
    const status = await fetch(`${baseUrl}/api/status`, { headers });
    expect(await status.json()).toMatchObject({
      pages: expect.not.arrayContaining([expect.objectContaining({ pluginName: 'media-studio' })]),
      routeOwners: expect.arrayContaining(['media-studio']),
    });
  });

  it('serves Studio APIs only for live runtime owners and applies the carrier permission checks', async () => {
    const listening = Promise.withResolvers<number>();
    const ctx = await boot(createRoot(), {
      webuiListen: true, webuiPort: 0, webuiPassword: 'runtime-profile-test', onWebuiListening: listening.resolve,
    });
    const base = `http://127.0.0.1:${await listening.promise}`;
    const request = (route: string, init?: RequestInit) => fetch(`${base}/api/cognitive/${route}`, init);
    expect((await request('topology')).status).toBe(401);
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'runtime-profile-test' }),
    });
    expect(login.status).toBe(200);
    const { token } = await login.json() as { token: string };
    const headers = { 'X-Kenshio-Token': token };
    const jobId = ctx.jobs.start({
      kind: 'fixture', label: 'WebUI lifecycle test', owner: 'profile-test',
      async run({ signal }) {
        if (!signal.aborted) await once(signal, 'abort');
      },
    });
    const jobs = `${base}/api/jobs`;
    const approvals = `${base}/api/approvals`;
    const jobsResponse = await fetch(`${jobs}?owner=profile-test&status=running`, { headers });
    expect(await jobsResponse.json()).toMatchObject({ jobs: [{ id: jobId, status: 'running' }] });
    const cancelResponse = await fetch(`${jobs}/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', headers });
    expect(await cancelResponse.json()).toEqual({ ok: true });
    expect((await fetch(approvals, { headers })).status).toBe(200);
    const [jobsFiber] = ctx.registry.get(jobsRuntime)!.fibers;
    await jobsFiber!.dispose();
    expect((await fetch(jobs, { headers })).status).toBe(404);

    const scope = 'scopeKey=qq%3Agroup%3A100';
    const proactivePaths = [`proactive?${scope}`, `followups?${scope}`];
    const flowPaths = ['topology', 'traces'];
    for (const route of [...flowPaths, ...proactivePaths]) {
      expect((await request(route, { headers })).status, route).toBe(200);
    }
    expect((await request('proactive', {
      method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json', Origin: 'https://example.invalid' },
      body: JSON.stringify({ scopeKey: 'qq:group:100', config: { enabled: true } }),
    })).status).toBe(403);
    expect((await request('topology', { headers: { ...headers, 'X-Kenshio-Ext-Plugin': 'ext-test' } })).status).toBe(403);

    const [proactive] = ctx.registry.get(proactiveRuntime)!.fibers;
    await proactive!.dispose();
    for (const route of proactivePaths) expect((await request(route, { headers })).status, route).toBe(404);
    expect((await request('topology', { headers })).status).toBe(200);

    const [turn] = ctx.registry.get(turnRuntime)!.fibers;
    await turn!.dispose();
    for (const route of flowPaths) expect((await request(route, { headers })).status, route).toBe(404);
    expect((await request('scopes', { headers })).status).toBe(200);
    const [approvalFiber] = ctx.registry.get(approvalRuntime)!.fibers;
    await approvalFiber!.dispose();
    expect((await fetch(approvals, { headers })).status).toBe(404);
  });

  it.each([true, false])('uses the selected llm-router route declarations (%s)', async (declaresRoute) => {
    const root = createRoot();
    const route = { method: 'GET', path: '/api/models' };
    const plugin = {
      name: 'llm-router',
      ...(declaresRoute ? { studioRoutes: [route] } : {}),
      apply(ctx: Context) {
        ctx.provide('llm', createFakeLlm().service);
        if (declaresRoute) {
          void ctx.inject(['webui'], (child) => {
            child.webui.registerRoute(plugin.name, route.method, route.path, (_req, res) => {
              res.writeHead?.(200, { 'Content-Type': 'application/json' });
              res.end?.(JSON.stringify({ replacement: true }));
            });
          });
        }
      },
    };
    const foundationProfile = defaultFoundationProfile({
      dataDir: path.join(root, 'data'), safeMode: true, registerSignalHandlers: false,
    }).map((entry) => entry.plugin.name === plugin.name ? { plugin, services: ['llm'] } : entry);
    const listening = Promise.withResolvers<number>();
    const ctx = await boot(root, {
      foundationProfile,
      webuiListen: true, webuiPort: 0, onWebuiListening: listening.resolve,
    });
    const base = `http://127.0.0.1:${await listening.promise}`;
    const endpoint = `${base}${route.path}`;
    const headers = await studioHeaders(base);
    const response = await fetch(endpoint, { headers });
    expect(response.status).toBe(declaresRoute ? 200 : 404);
    if (declaresRoute) expect(await response.json()).toEqual({ replacement: true });
    const [fiber] = ctx.registry.get(plugin)!.fibers;
    await fiber!.dispose();
    expect((await fetch(endpoint, { headers })).status).toBe(404);
  });

  it('rejects duplicate Studio route declarations before Runtime starts', async () => {
    const root = createRoot();
    const onListening = vi.fn();
    const plugin = {
      name: 'second-model-route-owner',
      studioRoutes: [{ method: 'get', path: '/api/models' }],
      apply: vi.fn(),
    };
    const runtimeProfile = [
      ...profileFor(root, { listen: true, port: 0, onListening }),
      { plugin, services: [] },
    ];
    await expect(boot(root, { runtimeProfile })).rejects.toThrow(/Duplicate Studio API route: GET \/api\/models/);
    expect(onListening).not.toHaveBeenCalled();
    expect(plugin.apply).not.toHaveBeenCalled();
  });

  it('keeps Jobs routes unavailable when the provider is mounted outside the selected Profile', async () => {
    const root = createRoot();
    const listening = Promise.withResolvers<number>();
    const runtimeProfile = profileFor(root, { listen: true, port: 0, onListening: listening.resolve })
      .filter(({ plugin }) => plugin !== jobsRuntime);
    const ctx = await boot(root, { runtimeProfile });
    const base = `http://127.0.0.1:${await listening.promise}`;
    const headers = await studioHeaders(base);
    const endpoint = `${base}/api/jobs`;
    expect((await fetch(endpoint, { headers })).status).toBe(404);

    const errors: unknown[] = [];
    const removeExporter = ctx.logger.exporter({ export(message) {
      if (message.type === 'error') errors.push(...message.args);
    } });
    try {
      await ctx.plugin(jobsRuntime, {});
      await vi.waitFor(() => expect(errors.some((error) => String(error).includes('Only the reserved owner'))).toBe(true));
      expect((await fetch(endpoint, { headers })).status).toBe(404);
      const status = await fetch(`${base}/api/status`, { headers });
      expect((await status.json()).routeOwners).not.toContain('jobs');
    } finally {
      removeExporter();
    }
  });

  it('mounts and disposes the unified memory package through Runtime', async () => {
    const listening = Promise.withResolvers<number>();
    const root = createRoot();
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'plugin-configs.json'), JSON.stringify({
      'memory-system': { config: { distillIntervalMs: 20_000 } },
      'memory-distill': { config: { distillIntervalMs: 1000 } },
    }));
    await expect(boot(root)).rejects.toThrow(/memory-distill/);
    fs.writeFileSync(path.join(root, 'data', 'plugin-configs.json'), JSON.stringify({
      'memory-system': { config: { distillIntervalMs: 20_000 } },
    }));
    const ctx = await boot(root, { webuiListen: true, webuiPort: 0, onWebuiListening: listening.resolve });
    const base = `http://127.0.0.1:${await listening.promise}`;
    const headers = await studioHeaders(base);
    const ledger = () => fetch(`${base}/api/cognitive/scopes`, { headers });
    const post = (route: string) => fetch(`${base}/api/cognitive/${route}`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}',
    });
    const status = async () => (await (await fetch(`${base}/api/status`, { headers })).json()) as {
      routeOwners: string[];
      pages: Array<{ pluginName: string }>;
    };
    const plugins = (await (await fetch(`${base}/api/plugins`, { headers })).json()) as {
      plugins: Array<{ id: string; isCore: boolean }>;
    };
    expect(plugins.plugins.filter(({ id, isCore }) => isCore && id.startsWith('memory-'))).toMatchObject([
      { id: 'memory-system', config: { distillIntervalMs: 20_000 }, schema: memorySystem.schema },
    ]);
    expect((await ledger()).status).toBe(200);
    expect((await post('recall-lab')).status).toBe(400);
    expect((await post('distill')).status).toBe(400);
    const active = await status();
    expect(active.routeOwners.filter((owner) => owner.startsWith('memory-'))).toEqual(['memory-system']);
    expect(active.pages.some(({ pluginName }) => pluginName.startsWith('memory-'))).toBe(false);
    const [fiber] = ctx.registry.get(memorySystem)!.fibers;
    await fiber!.dispose();
    for (const service of ['longTermMemory', 'recall', 'distiller', 'embeddingBackfill'] as const) {
      expect(ctx.get(service)).toBeUndefined();
    }
    for (const service of ['cognitive', 'sessionAccess', 'recentHistory', 'workingMemory', 'ingress', 'media'] as const) {
      expect(ctx.get(service)).toBeDefined();
    }
    expect(ctx.pipeline.listTools().some(({ plugin }) => plugin === 'memory-system')).toBe(false);
    expect((await ledger()).status).toBe(200);
    expect((await status()).routeOwners).toContain('conversation-core');
    expect((await fetch(`${base}/api/cognitive/reviews`, { headers })).status).toBe(404);
    expect((await post('recall-lab')).status).toBe(404);
    for (const name of ['memory-eval', 'memory-cost', 'connection', 'care', 'retention', 'dream-center']) {
      expect((await fetch(`${base}/api/cognitive/${name}`, { headers })).status).toBe(404);
    }
    expect((await post('distill')).status).toBe(404);
    expect((await status()).routeOwners).not.toContain('memory-system');
  });

  it('uses a custom runtime plugin’s schema and hot reload callback in Studio', async () => {
    const root = createRoot();
    const name = 'custom-runtime-config';
    const schema: PluginConfigSchema = {
      title: 'Custom runtime configuration',
      fields: { threshold: { type: 'number', label: 'Threshold' } },
    };
    const apply = vi.fn();
    const hotReload = vi.fn<(ctx: Context, config: Record<string, unknown>) => void>();
    const listening = Promise.withResolvers<number>();
    const runtimeProfile: readonly RuntimeProfileEntry[] = [
      ...profileFor(root, {
        listen: true, host: '127.0.0.1', port: 0, onListening: listening.resolve,
      }),
      { plugin: { name, schema, apply }, config: { threshold: 1 }, services: [], hotReload },
    ];
    const ctx = await boot(root, { runtimeProfile });
    const base = `http://127.0.0.1:${await listening.promise}`;
    const response = await fetch(`${base}/api/plugins`, { headers: await studioHeaders(base) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      plugins: expect.arrayContaining([expect.objectContaining({ id: name, isCore: true, schema })]),
    });

    const manager = ctx.pluginManager as PluginManagerServiceImpl;
    await expect(manager.savePluginConfig(name, { threshold: 2, unknownField: true })).rejects.toThrow(/Schema/);
    expect(hotReload).not.toHaveBeenCalled();
    await expect(manager.savePluginConfig(name, { threshold: 2 })).resolves.toMatchObject({
      reloaded: true, requiresRestart: false,
    });
    expect(hotReload).toHaveBeenCalledExactlyOnceWith(ctx, { threshold: 2 });
    expect(apply).toHaveBeenCalledOnce();
    expect(manager.getConfigFields(name, ['threshold'])).toEqual({ threshold: 2 });
  });

  it.each(['storage-sqlite', 'memory-system', 'jobs'])('rejects a duplicate core plugin name %s before starting Runtime', async (name) => {
    const root = createRoot();
    const apply = vi.fn();
    const runtimeProfile: readonly RuntimeProfileEntry[] = [
      { plugin: { name, apply }, services: [] },
      ...profileFor(root),
    ];
    await expect(boot(root, { runtimeProfile })).rejects.toThrow(new RegExp(`duplicate core plugin name.*${name}`, 'i'));
    expect(apply).not.toHaveBeenCalled();
  });

  it('reports an unloaded Profile plugin as disabled and persists config without hot-reloading it', async () => {
    const root = createRoot();
    const plugin = {
      name: 'unloadable-runtime',
      schema: {
        title: 'Unloadable runtime',
        fields: { threshold: { type: 'number', label: 'Threshold' } },
      } satisfies PluginConfigSchema,
      apply: vi.fn(),
    };
    const hotReload = vi.fn();
    const ctx = await boot(root, {
      runtimeProfile: [...profileFor(root), { plugin, services: [], hotReload }],
    });
    const manager = ctx.pluginManager as PluginManagerServiceImpl;
    const item = () => manager.listDetailed().find(({ id }) => id === plugin.name);
    expect(item()).toMatchObject({ enabled: true, status: 'running' });
    const [fiber] = ctx.registry.get(plugin)!.fibers;
    await fiber!.dispose();

    expect(item()).toMatchObject({ enabled: false, status: 'disabled' });
    await expect(manager.savePluginConfig(plugin.name, { threshold: 3 })).resolves.toMatchObject({
      reloaded: false, requiresRestart: true,
    });
    expect(hotReload).not.toHaveBeenCalled();
    expect(manager.getConfigFields(plugin.name, ['threshold'])).toEqual({ threshold: 3 });
  });

  it('does not report successful hot reload if the Profile plugin unloads during the callback', async () => {
    const root = createRoot();
    const plugin = {
      name: 'runtime-unload-during-config-save',
      schema: {
        title: 'Runtime config',
        fields: { threshold: { type: 'number', label: 'Threshold' } },
      } satisfies PluginConfigSchema,
      apply() {},
    };
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const hotReload = async () => {
      entered.resolve();
      await finish.promise;
    };
    const ctx = await boot(root, {
      runtimeProfile: [...profileFor(root), { plugin, services: [], hotReload }],
    });
    const manager = ctx.pluginManager as PluginManagerServiceImpl;
    const saving = manager.savePluginConfig(plugin.name, { threshold: 3 });
    try {
      await Promise.race([entered.promise, saving.then(() => { throw new Error('Hot reload did not start'); })]);
      const [fiber] = ctx.registry.get(plugin)!.fibers;
      await fiber!.dispose();
    } finally {
      finish.resolve();
    }
    await expect(saving).resolves.toMatchObject({ reloaded: false, requiresRestart: true });
    expect(manager.getConfigFields(plugin.name, ['threshold'])).toEqual({ threshold: 3 });
  });

  it('reports platform adapters as disabled when their lifecycle plugin is omitted', async () => {
    const root = createRoot();
    const runtimeProfile = profileFor(root).filter(({ services }) => !services.includes('adapterLifecycle'));
    const ctx = await boot(root, { runtimeProfile });
    const plugins = (ctx.pluginManager as PluginManagerServiceImpl).listDetailed();
    expect(plugins.find(({ id }) => id === 'adapter-onebot')).toMatchObject({ enabled: false, status: 'disabled' });
    expect(plugins.find(({ id }) => id === 'adapter-telegram')).toMatchObject({ enabled: false, status: 'disabled' });
  });

  it('processes and delivers a turn with optional runtime plugins omitted', async () => {
    const root = createRoot();
    const omitted = ['proactive-runtime', 'maintenance-runtime', 'adapter-lifecycle', 'media-studio'];
    const listening = Promise.withResolvers<number>();
    const runtimeProfile = profileFor(root, {
      listen: true, host: '127.0.0.1', port: 0, onListening: listening.resolve,
    }).filter(({ plugin }) => !omitted.includes(plugin.name));
    const ctx = await boot(root, { runtimeProfile });
    expect([...ctx.registry.values()].map(({ name }) => name).filter((name) => name && omitted.includes(name))).toEqual([]);
    for (const service of ['feedback', 'proactive', 'adapterLifecycle', 'onebotAdapter', 'telegramAdapter'] as const) {
      expect(ctx.get(service), service).toBeUndefined();
    }
    const base = `http://127.0.0.1:${await listening.promise}`;
    const headers = await studioHeaders(base);
    for (const route of ['cognitive/proactive', 'cognitive/followups', 'media/assets']) {
      expect((await fetch(`${base}/api/${route}?scopeKey=qq%3Agroup%3A100`, { headers })).status, route).toBe(404);
    }
    expect((await fetch(`${base}/api/cognitive/topology`, { headers })).status).toBe(200);
    const llm = createFakeLlm();
    llm.controller.reply = 'runtime profile fixture reply';
    vi.spyOn(ctx.llm, 'chat').mockImplementation(llm.service.chat);
    vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation(llm.service.resolveModelInfo);
    vi.spyOn(ctx.llm, 'embedProfile').mockReturnValue(undefined);
    const send = vi.fn(async () => {});
    const unregister = ctx.platform.registerAdapter({
      id: 'profile-test', network: 'qq', send,
      capabilities: { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false, actions: [] },
    });
    try {
      const result = await ctx.ingress.submit(groupEvent({ platform: 'profile-test', scopeKey: 'qq:group:100', text: 'runtime profile fixture input' }));
      expect(llm.calls).toHaveLength(1);
      expect(send, JSON.stringify(result)).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });

  it('omits chat configuration tools when its optional Profile plugin is removed', async () => {
    const root = createRoot();
    const runtimeProfile = profileFor(root).filter(({ plugin }) => plugin.name !== 'chat-config');
    const ctx = await boot(root, { runtimeProfile });
    expect(ctx.pipeline.listTools().map(({ name }) => name)).not.toContain('config_inspect');
    expect(ctx.pipeline.listTools().map(({ name }) => name)).not.toContain('config_propose_change');
    expect((ctx.pluginManager as PluginManagerServiceImpl).listDetailed().find(({ id }) => id === 'chat-config')).toMatchObject({
      enabled: false,
      status: 'disabled',
    });
  });

  it('rejects a profile that omits required runtime services', async () => {
    const root = createRoot();
    const load = vi.spyOn(PluginManagerServiceImpl.prototype, 'loadAllUserPlugins');
    const runtimeProfile = profileFor(root).filter(({ plugin, services }) => services.includes('pluginManager') || plugin === userPluginLoader);
    await expect(boot(root, { runtimeProfile, loadUserPlugins: true })).rejects.toThrow(/missing required service: platform/);
    expect(load).not.toHaveBeenCalled();
  });

  it('loads extensions and delivers a turn with WebUI omitted from the Profile', async () => {
    const root = createRoot();
    const pluginsDir = path.join(root, 'plugins');
    fs.mkdirSync(pluginsDir);
    fs.writeFileSync(path.join(pluginsDir, 'ext-headless.ts'), `
      export const name = 'ext-headless';
      export const inject = ['pipeline'];
      export function apply(ctx) {
        ctx.pipeline.registerTool({
          name: 'headless_fixture', description: 'Headless test',
          parameters: { type: 'object', properties: {} },
          async execute() { return 'headless'; },
        });
      }
    `);
    const omitted = new Set(['webui', 'media-studio', 'adapter-lifecycle']);
    const runtimeProfile = profileFor(root).filter(({ plugin }) => !omitted.has(plugin.name));
    const ctx = await boot(root, { runtimeProfile, loadUserPlugins: true });
    expect(ctx.get('webui')).toBeUndefined();
    expect(ctx.pluginManager.list()).toContainEqual({ file: 'ext-headless.ts', enabled: true, status: 'running' });
    await expect(ctx.pipeline.invokeTool('headless_fixture', {})).resolves.toBe('headless');

    const llm = createFakeLlm();
    llm.controller.reply = 'headless reply';
    vi.spyOn(ctx.llm, 'chat').mockImplementation(llm.service.chat);
    vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation(llm.service.resolveModelInfo);
    vi.spyOn(ctx.llm, 'embedProfile').mockReturnValue(undefined);
    const send = vi.fn(async () => {});
    const unregister = ctx.platform.registerAdapter({
      id: 'headless', network: 'qq', send,
      capabilities: { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false, actions: [] },
    });
    try {
      const result = await ctx.ingress.submit(groupEvent({ platform: 'headless', scopeKey: 'qq:group:100', text: 'headless input' }));
      expect(llm.calls).toHaveLength(1);
      expect(result).toMatchObject({ kind: 'turn', result: { outcome: 'committed' } });
      expect(send).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });

  it('keeps running extensions and the plugin manager when the WebUI fiber is disposed', async () => {
    const root = createRoot();
    const pluginsDir = path.join(root, 'plugins');
    fs.mkdirSync(pluginsDir);
    const file = 'ext-webui-detach.ts';
    fs.writeFileSync(path.join(pluginsDir, file), 'export const name = "ext-webui-detach"; export function apply() {}\n');
    const dependent = 'ext-webui-dependent.ts';
    fs.writeFileSync(path.join(pluginsDir, dependent), `
      export const name = 'ext-webui-dependent';
      export const inject = ['webui'];
      export function apply() {}
    `);

    const runtimeProfile = profileFor(root);
    const ctx = await boot(root, { runtimeProfile, loadUserPlugins: true });
    expect(ctx.pluginManager.list()).toContainEqual({ file: dependent, enabled: true, status: 'running' });
    const webui = runtimeProfile.find(({ services }) => services.includes('webui'))!.plugin;
    const [fiber] = ctx.registry.get(webui)!.fibers;
    await fiber!.dispose();

    expect(ctx.get('webui')).toBeUndefined();
    expect(ctx.pluginManager.list()).toContainEqual({ file, enabled: true, status: 'running' });
    expect(ctx.pluginManager.list()).toContainEqual({ file: dependent, enabled: true, status: 'disabled' });
    await ctx.pluginManager.reload(file);
    expect(ctx.pluginManager.list()).toContainEqual({ file, enabled: true, status: 'running' });
  });

  it('rejects startup when the configured WebUI port is already bound', async () => {
    const root = createRoot();
    const host = '127.0.0.1';
    vi.stubEnv('KENSHIO_WEBUI_HOST', host);
    const server = createServer();
    await once(server.listen(0, host), 'listening');
    cleanups.push(() => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected an allocated TCP port');
    const listening = vi.fn();
    await expect(boot(root, { webuiListen: true, webuiPort: address.port, onWebuiListening: listening }))
      .rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(listening).not.toHaveBeenCalled();
  });

  it('disposes mounted plugins and closes WebUI and storage after a provider fails to register a service', async () => {
    const root = createRoot();
    vi.stubEnv('KENSHIO_WEBUI_HOST', '127.0.0.1');
    let boundPort: number | undefined;
    let capturedDb: Context['storage']['db'] | undefined;
    const disposed: string[] = [];
    const probe = (name: string): RuntimeProfileEntry => ({
      plugin: {
        name,
        inject: ['storage'],
        apply(ctx: Context) {
          capturedDb = ctx.storage.db;
          ctx.effect(() => async () => {
            await Promise.resolve();
            disposed.push(name);
          });
        },
      },
      config: {},
      services: [],
    });
    const webuiEntries = profileFor(root, { listen: true, port: 0, onListening: (port) => { boundPort = port; } })
      .filter(({ services }) => services.includes('pluginManager') || services.includes('webui'));
    const runtimeProfile = [
      ...webuiEntries,
      probe('first'),
      { ...probe('incomplete'), services: ['platform'] },
    ];
    await expect(boot(root, { runtimeProfile })).rejects.toThrow(/incomplete.*platform/);
    expect(disposed).toEqual(['incomplete', 'first']);
    expect(capturedDb?.open).toBe(false);
    expect(boundPort).toBeGreaterThan(0);
    await expect(fetch(`http://127.0.0.1:${boundPort}/api/status`, { signal: AbortSignal.timeout(1000) }))
      .rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });
    const ctx = await boot(root);
    expect(ctx.get('ingress')).toBeDefined();
  });
});
