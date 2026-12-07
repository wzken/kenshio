import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '../src/contracts.ts';
import { createKernel } from '../src/kernel.ts';
import { defaultMemoryProfile, type MemoryProfileEntry } from '../src/memory-profile.ts';
import * as memorySystem from '../src/plugins/memory-system.ts';
import { installMemoryLedger } from '../src/plugins/memory-ledger.ts';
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
  it('declares one default memory package and one owner for all its Studio routes', () => {
    const profile = defaultMemoryProfile();
    expect(profile.map(({ plugin }) => plugin.name)).toEqual(['memory-system']);
    expect(profile[0]?.plugin).toBe(memorySystem);
    expect(profile[0]?.services).toEqual(['cognitive', 'recentHistory', 'workingMemory', 'recall', 'distiller', 'embeddingBackfill']);
    expect(memorySystem.studioRoutes).toEqual(COGNITIVE_ROUTES);
    const routeKeys = COGNITIVE_ROUTES.map(({ method, path }) => `${method} ${path}`);
    expect(new Set(routeKeys).size).toBe(routeKeys.length);
  });

  it('loads the saved scan interval from the unified schema and preserves runtime timezone reads', () => {
    const savedConfig = vi.fn(() => ({ distillIntervalMs: 10_000 }));
    const timezone = () => 'Asia/Shanghai';
    const [entry] = defaultMemoryProfile(timezone, savedConfig);
    expect(savedConfig).toHaveBeenCalledExactlyOnceWith('memory-system', memorySystem.schema);
    expect(entry?.config).toMatchObject({ timezone, distillIntervalMs: 10_000 });
    expect(memorySystem.schema.fields.distillIntervalMs).toMatchObject({ requiresRestart: true });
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
          installMemoryLedger(ctx);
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
      services: ['cognitive', 'recentHistory', 'workingMemory'],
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

  it('runs a custom profile with just the three required memory services', async () => {
    const ctx = await start([{
      plugin: { name: 'minimal-memory', inject: ['storage'], apply(child: Context) {
        installMemoryLedger(child);
        installMemoryRecent(child, { observeLimit: 0 });
      } },
      services: ['cognitive', 'recentHistory', 'workingMemory'],
    }]);
    expect(ctx.cognitive.personas.getDefault()).toBeDefined();
    expect(ctx.get('recall')).toBeUndefined();
    expect(ctx.get('embeddingBackfill')).toBeUndefined();
    expect(ctx.get('distiller')).toBeUndefined();
    expect(ctx.pipeline.listTools().filter(({ name, plugin }) => plugin === 'minimal-memory' && name.startsWith('memory_')).map(({ name }) => name).sort())
      .toEqual(['memory_save', 'memory_supersede']);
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
      plugin: { name: 'ledger-only', inject: ['storage'], apply: (ctx: Context) => installMemoryLedger(ctx) },
      services: ['cognitive'],
    }];
    const root = rootDir();
    await expect(boot(profile, root)).rejects.toThrow(message);
    const ctx = await boot(undefined, root);
    contexts.push(ctx);
    expect(ctx.get('workingMemory')).toBeDefined();
  });
});
