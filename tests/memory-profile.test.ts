import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '../src/contracts.ts';
import { createKernel } from '../src/kernel.ts';
import { defaultMemoryProfile, type MemoryProfileEntry } from '../src/memory-profile.ts';
import * as memorySystem from '../src/plugins/memory-system.ts';
import * as conversationCore from '../src/plugins/conversation-core.ts';
import { installConversationLedger } from '../src/plugins/memory-ledger.ts';
import { createCognitiveLedger } from '../src/ledger/service.ts';
import { initLedgerSchema } from '../src/ledger/schema.ts';
import { installMemoryRecent } from '../src/plugins/memory-recent.ts';
import { COGNITIVE_ROUTES } from '../src/studio/cognitive-api.ts';
import { createWorkingMemoryAssembler } from '../src/ledger/working-memory.ts';
import { createRecentHistoryService } from '../src/ledger/recent-history.ts';
import { createFakeLlm, groupEvent } from './engine/live-harness.ts';

const directories: string[] = [];
const contexts: Context[] = [];
function rootDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-memory-profile-'));
  directories.push(root);
  return root;
}
async function boot(profile?: readonly MemoryProfileEntry[], root = rootDir()) {
  return createKernel({ rootDir: root, memoryProfile: profile, safeMode: true, registerSignalHandlers: false, webuiListen: false });
}
async function start(profile?: readonly MemoryProfileEntry[]) {
  const ctx = await boot(profile);
  contexts.push(ctx);
  return ctx;
}

function scriptChat(ctx: Context) {
  const llm = createFakeLlm();
  vi.spyOn(ctx.llm, 'chat').mockImplementation(llm.service.chat);
  vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation(llm.service.resolveModelInfo);
  vi.spyOn(ctx.llm, 'embedProfile').mockReturnValue(undefined);
  ctx.platform.registerAdapter({
    id: 'profile-test', network: 'qq',
    capabilities: { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false, actions: [] },
    async send() {},
  });
  const send = (text: string) => ctx.ingress.submit(groupEvent({ platform: 'profile-test', scopeKey: 'qq:group:100', text }));
  return { llm, send };
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const ctx of contexts.splice(0)) await ctx.root.fiber.dispose();
  for (const root of directories.splice(0)) {
    expect(fs.realpathSync(root)).toBe(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('memory capability profiles', () => {
  it('declares separate conversation and long-term owners with disjoint Studio routes', () => {
    const profile = defaultMemoryProfile();
    expect(profile.map(({ plugin }) => plugin.name)).toEqual(['conversation-core', 'memory-system']);
    expect(profile[0]?.plugin).toBe(conversationCore);
    expect(profile[1]?.plugin).toBe(memorySystem);
    expect(profile[0]?.services).toEqual(['cognitive', 'recentHistory', 'workingMemory', 'sessionAccess']);
    expect(profile[1]?.services).toEqual(['longTermMemory', 'recall', 'distiller', 'embeddingBackfill']);
    expect([...conversationCore.studioRoutes, ...memorySystem.studioRoutes]).toEqual(COGNITIVE_ROUTES);
    const routeKeys = COGNITIVE_ROUTES.map(({ method, path }) => `${method} ${path}`);
    expect(new Set(routeKeys).size).toBe(routeKeys.length);
  });

  it('loads the saved scan interval from the unified schema and preserves runtime timezone reads', () => {
    const savedConfig = vi.fn(() => ({ distillIntervalMs: 10_000 }));
    const timezone = () => 'Asia/Shanghai';
    const [core, entry] = defaultMemoryProfile(timezone, savedConfig);
    expect(core?.config).toEqual({ timezone });
    expect(savedConfig).toHaveBeenCalledExactlyOnceWith('memory-system', memorySystem.schema);
    expect(entry?.config).toMatchObject({ timezone, distillIntervalMs: 10_000 });
    expect(memorySystem.schema.fields.distillIntervalMs).toMatchObject({ requiresRestart: true });
  });

  it('uses the unified scan interval across Studio saves and restarts', async () => {
    const root = rootDir();
    const file = path.join(root, 'data', 'plugin-configs.json');
    fs.mkdirSync(path.dirname(file));
    const otherPlugin = { enabled: false, config: { retained: true } };
    fs.writeFileSync(file, JSON.stringify({ 'memory-system': { config: { distillIntervalMs: 12_345 } }, 'other-plugin': otherPlugin }));

    const listener = Promise.withResolvers<number>();
    const schedules = vi.spyOn(globalThis, 'setInterval');
    const password = 'memory-profile-test-password';
    const ctx = await createKernel({ rootDir: root, safeMode: true, registerSignalHandlers: false,
      webuiListen: true, webuiPort: 0, webuiPassword: password, onWebuiListening: listener.resolve });
    contexts.push(ctx);
    expect(schedules.mock.calls.some(([, interval]) => interval === 12_345)).toBe(true);
    const origin = `http://127.0.0.1:${await listener.promise}`;
    const login = await fetch(`${origin}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
    });
    expect(login.status).toBe(200);
    const { token } = await login.json() as { token: string };
    const auth = { 'X-Kenshio-Token': token };
    const url = `${origin}/api/configs/plugin:memory-system`;
    const get = async () => {
      const response = await fetch(url, { headers: auth });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await get()).toMatchObject({ data: { distillIntervalMs: 12_345 } });
    const put = await fetch(url, { method: 'PUT', headers: { ...auth, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { distillIntervalMs: 23_456 } }) });
    expect(put.status).toBe(200);
    expect(await get()).toMatchObject({ data: { distillIntervalMs: 23_456 } });
    const resaved = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(resaved)).toMatchObject({ 'memory-system': { config: { distillIntervalMs: 23_456 } }, 'other-plugin': otherPlugin });
    await ctx.root.fiber.dispose();
    contexts.pop();
    contexts.push(await boot(undefined, root));
    expect(schedules.mock.calls.some(([, interval]) => interval === 23_456)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(resaved);
  });

  it.each(['memory-distill', 'memory-recent', 'memory-ledger', 'memory-recall'])('rejects obsolete %s without rewriting operator configuration', async (id) => {
    const root = rootDir();
    const file = path.join(root, 'data', 'plugin-configs.json');
    fs.mkdirSync(path.dirname(file));
    const raw = JSON.stringify({ [id]: { config: { distillIntervalMs: 12_345 } } }, null, 2);
    fs.writeFileSync(file, raw);
    const schedules = vi.spyOn(globalThis, 'setInterval');
    await expect(boot(undefined, root).then(ctx => ctx.root.fiber.dispose())).rejects.toThrow(id);
    expect(schedules.mock.calls.some(([, interval]) => interval === 12_345)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
  });

  it('rejects malformed plugin configuration at boot and preserves the file', async () => {
    const root = rootDir();
    const file = path.join(root, 'data', 'plugin-configs.json');
    fs.mkdirSync(path.dirname(file));
    const raw = '{"memory-system":{"config":[]}}';
    fs.writeFileSync(file, raw);
    await expect(boot(undefined, root).then(async (ctx) => { await ctx.root.fiber.dispose(); })).rejects.toThrow(/plugin-configs\.json/);
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
  });

  it('starts the default kernel with all memory services and tools', async () => {
    const ctx = await start();
    for (const service of ['cognitive', 'recentHistory', 'workingMemory', 'recall', 'distiller', 'embeddingBackfill'] as const) {
      expect(ctx.get(service)).toBeDefined();
    }
    expect(ctx.pipeline.listTools().filter(({ name }) => name.startsWith('memory_')).map(({ name, plugin }) => [name, plugin]).sort())
      .toEqual(['memory_evidence', 'memory_recall', 'memory_save', 'memory_supersede'].map((name) => [name, 'memory-system']));
    expect(ctx.cognitive.personas.getDefault()).toBeDefined();
    const { llm, send } = scriptChat(ctx);
    await send('我长期喜欢拿铁咖啡');
    llm.controller.reply = JSON.stringify({ claims: [{ ref: 'new:1', content: '用户长期喜欢拿铁咖啡', subjectKey: 'u1:drink', category: 'preference', confidence: 0.95 }] });
    expect((await ctx.distiller.distill('qq:group:100')).claims).toBe(1);
    llm.controller.reply = '收到啦';
    await send('拿铁咖啡');
    expect(JSON.stringify(llm.calls.at(-1)?.messages)).toContain('用户长期喜欢拿铁咖啡');
  });

  it('accepts a third-party recent memory implementation through its services', async () => {
    let providedRecent: Context['recentHistory'] | undefined;
    let providedWorkingMemory: Context['workingMemory'] | undefined;
    const alternative: MemoryProfileEntry = {
      plugin: {
        name: 'alternative-memory',
        inject: ['storage'],
        apply(ctx: Context) {
          installConversationLedger(ctx);
          const base = createRecentHistoryService(ctx.storage.db, { observeLimit: 5 });
          const recentHistory: Context['recentHistory'] = { ...base, buildWindow(input, seq) {
            const frame = base.buildWindow(input, seq);
            const text = frame.text + '\n替换窗口标记';
            return { ...frame, text, chars: text.length };
          } };
          providedRecent = recentHistory;
          providedWorkingMemory = createWorkingMemoryAssembler(ctx.storage.db, { recentHistory });
          ctx.provide('recentHistory', providedRecent);
          ctx.provide('workingMemory', providedWorkingMemory);
        },
      },
      services: ['cognitive', 'recentHistory', 'workingMemory', 'sessionAccess'],
    };
    const ctx = await start([alternative]);
    expect(ctx.recentHistory).toBe(providedRecent);
    expect(ctx.workingMemory).toBe(providedWorkingMemory);
    expect(ctx.get('recall')).toBeUndefined();
    expect(ctx.get('distiller')).toBeUndefined();
    const { llm, send } = scriptChat(ctx);
    await send('测试自定义历史');
    expect(JSON.stringify(llm.calls.at(-1)?.messages)).toContain('替换窗口标记');
  });

  it('boots with only conversation-core and accepts a replacement long-term provider without restarting chat', async () => {
    const [core] = defaultMemoryProfile();
    const ctx = await start([core!]);
    expect(ctx.registry.has(memorySystem)).toBe(false);
    expect(ctx.cognitive.longTermMode).toBe('off');
    const { llm, send } = scriptChat(ctx);
    await send('替换提供者前的原话');
    const ingress = ctx.ingress;
    const alternative = await ctx.plugin({
      name: 'alternative-long-term', inject: ['cognitive'],
      apply(child: Context) {
        child.provide('longTermMemory', {
          mode: 'readonly',
          context: () => ({ blocks: [], experiences: [{ id: 'example', content: '可替换长期经历' }], selfBlocks: [] }),
        });
      },
    });
    expect(ctx.cognitive.longTermMode).toBe('readonly');
    await send('现在可以回想那些经历吗？');
    const request = llm.calls.at(-1)!;
    expect(request.systemPrompt).not.toContain('可替换长期经历');
    expect(JSON.stringify(request.messages)).toContain('可替换长期经历');
    expect(JSON.stringify(request.messages)).toContain('替换提供者前的原话');
    await alternative.dispose();
    expect(ctx.ingress).toBe(ingress);
    expect(ctx.cognitive.longTermMode).toBe('off');
    await send('再聊聊今天的天气');
    expect(JSON.stringify(llm.calls.at(-1)?.messages)).not.toContain('可替换长期经历');
  });

  it('rejects a custom profile without sessionAccess instead of fabricating permissions', async () => {
    await expect(boot([{
      plugin: { name: 'incomplete-memory', inject: ['storage'], apply(child: Context) {
        initLedgerSchema(child.storage.db);
        child.provide('cognitive', createCognitiveLedger(child.storage.db));
        installMemoryRecent(child);
      } },
      services: ['cognitive', 'recentHistory', 'workingMemory'],
    }]).then(ctx => ctx.root.fiber.dispose())).rejects.toThrow(/sessionAccess/);
  });

  it('runs a custom conversation profile without long-term tools or writes', async () => {
    const ctx = await start([{
      plugin: { name: 'minimal-memory', inject: ['storage'], apply(child: Context) {
        installConversationLedger(child);
        installMemoryRecent(child, { observeLimit: 0 });
      } },
      services: ['cognitive', 'recentHistory', 'workingMemory', 'sessionAccess'],
    }]);
    expect(ctx.cognitive.personas.getDefault()).toBeDefined();
    expect(ctx.get('recall')).toBeUndefined();
    expect(ctx.get('embeddingBackfill')).toBeUndefined();
    expect(ctx.get('distiller')).toBeUndefined();
    expect(ctx.sessionAccess.longTermMode).toBe('off');
    expect(ctx.pipeline.listTools().filter(({ name }) => name.startsWith('memory_'))).toEqual([]);
    expect(() => ctx.cognitive.personas.addSelfMemory('kenshio', { content: '拒绝写入' })).toThrow(/写入已关闭/);
    const { llm, send } = scriptChat(ctx);
    await send('第一轮测试帐本');
    await send('接着测试近期窗口');
    expect(llm.calls.at(-1)?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: expect.stringContaining('第一轮测试帐本') }),
    ]));
  });

  it.each([
    ['cognitive', /cognitive/],
    ['recentHistory', /recentHistory/],
  ] as const)('rejects a profile missing %s and releases storage for the next boot', async (missing, message) => {
    const profile: readonly MemoryProfileEntry[] = missing === 'cognitive' ? [] : [{
      plugin: { name: 'ledger-only', inject: ['storage'], apply(ctx: Context) { installConversationLedger(ctx); } },
      services: ['cognitive', 'sessionAccess'],
    }];
    const root = rootDir();
    await expect(boot(profile, root)).rejects.toThrow(message);
    const ctx = await boot(undefined, root);
    contexts.push(ctx);
    expect(ctx.get('workingMemory')).toBeDefined();
  });
});
