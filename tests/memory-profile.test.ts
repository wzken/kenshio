import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '../src/contracts.ts';
import { createKernel } from '../src/kernel.ts';
import { defaultMemoryProfile, type MemoryProfileEntry } from '../src/memory-profile.ts';
import { studioRoutes as ledgerRoutes } from '../src/plugins/memory-ledger.ts';
import { studioRoutes as recallRoutes } from '../src/plugins/memory-recall.ts';
import { studioRoutes as distillRoutes } from '../src/plugins/memory-distill.ts';
import * as memoryRecentPlugin from '../src/plugins/memory-recent.ts';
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
  it('assigns each cognitive Studio route to exactly one memory plugin', () => {
    const key = ({ method, path }: (typeof COGNITIVE_ROUTES)[number]) => `${method} ${path}`;
    const declared = [...ledgerRoutes, ...recallRoutes, ...distillRoutes].map(key);
    expect(new Set(declared).size).toBe(declared.length);
    expect(declared.sort()).toEqual(COGNITIVE_ROUTES.map(key).sort());
    expect(ledgerRoutes.map(key)).toContain('GET /api/cognitive/scopes');
    expect(recallRoutes.map(key)).toEqual(['POST /api/cognitive/recall-sandbox']);
    expect(distillRoutes.map(key)).toEqual(['POST /api/cognitive/distill']);
    expect(memoryRecentPlugin).not.toHaveProperty('studioRoutes');
  });

  it('starts the default kernel with all memory services and tools', async () => {
    const ctx = await start();
    for (const service of ['cognitive', 'recentHistory', 'workingMemory', 'recall', 'distiller'] as const) {
      expect(ctx.get(service)).toBeDefined();
    }
    expect(ctx.pipeline.listTools().map((tool) => tool.name)).toEqual(expect.arrayContaining(['memory_save', 'memory_recall', 'memory_supersede']));
    expect(ctx.cognitive.personas.getDefault()).toBeDefined();
    expect(defaultMemoryProfile().some(({ plugin }) => plugin === memoryRecentPlugin)).toBe(true);
    const { llm, send } = scriptChat(ctx);
    await send('我长期喜欢拿铁咖啡');
    llm.controller.reply = JSON.stringify({ claims: [{ ref: 'new:1', content: '用户长期喜欢拿铁咖啡', subjectKey: 'u1:drink', category: 'preference', confidence: 0.95 }] });
    expect((await ctx.distiller.distill('qq:group:100')).claims).toBe(1);
    llm.controller.reply = '收到啦';
    await send('拿铁咖啡');
    expect(JSON.stringify(llm.calls.at(-1)?.messages)).toContain('用户长期喜欢拿铁咖啡');
  });

  it('starts without recall and leaves ledger and recent memory available', async () => {
    const ctx = await start(defaultMemoryProfile().filter(({ plugin }) => plugin.name !== 'memory-recall'));
    expect(ctx.get('recall')).toBeUndefined();
    expect(ctx.get('embeddingBackfill')).toBeUndefined();
    expect(ctx.pipeline.listTools().map((tool) => tool.name)).not.toContain('memory_recall');
    expect(ctx.get('workingMemory')).toBeDefined();
    expect(ctx.get('distiller')).toBeDefined();
    const { llm, send } = scriptChat(ctx);
    ctx.on('bot/prepare-context', (req) => { req.contextSlots.profile_fixture = '独立上下文标记'; });
    await send('第一条上下文');
    await send('第二条上下文');
    expect(JSON.stringify(llm.calls.at(-1)?.messages)).toContain('独立上下文标记');
    expect(JSON.stringify(llm.calls.at(-1)?.messages)).toContain('第一条上下文');
  });

  it('starts without distillation and leaves recall available', async () => {
    const ctx = await start(defaultMemoryProfile().filter(({ plugin }) => plugin.name !== 'memory-distill'));
    expect(ctx.get('distiller')).toBeUndefined();
    expect(ctx.get('recall')).toBeDefined();
    expect(ctx.get('workingMemory')).toBeDefined();
    const { llm, send } = scriptChat(ctx);
    await send('第一轮讨论蓝色书签');
    await send('接着聊蓝色书签');
    expect(JSON.stringify(llm.calls.at(-1)?.messages)).toContain('第一轮讨论蓝色书签');
    expect(llm.calls.every((request) => request.task !== 'distill')).toBe(true);
  });

  it('accepts a third-party recent memory implementation through its services', async () => {
    let providedRecent: Context['recentHistory'] | undefined;
    let providedWorkingMemory: Context['workingMemory'] | undefined;
    const alternative: MemoryProfileEntry = {
      plugin: {
        name: 'alternative-recent',
        inject: ['storage', 'cognitive'],
        apply(ctx: Context) {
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
      services: ['recentHistory', 'workingMemory'],
    };
    const ctx = await start(defaultMemoryProfile().map((entry) => entry.plugin.name === 'memory-recent' ? alternative : entry));
    expect(ctx.recentHistory).toBe(providedRecent);
    expect(ctx.workingMemory).toBe(providedWorkingMemory);
    const { llm, send } = scriptChat(ctx);
    await send('测试自定义历史');
    expect(JSON.stringify(llm.calls.at(-1)?.messages)).toContain('替换窗口标记');
  });

  it.each([
    ['memory-ledger', /cognitive/],
    ['memory-recent', /recentHistory/],
  ] as const)('rejects a profile missing %s and releases storage for the next boot', async (missing, message) => {
    // Retain only declared required capabilities, so the independent required checks are exercised.
    const profile = missing === 'memory-ledger' ? [] : defaultMemoryProfile().filter(({ plugin }) => plugin.name === 'memory-ledger');
    const root = rootDir();
    await expect(boot(profile, root)).rejects.toThrow(message);
    const ctx = await boot(undefined, root);
    contexts.push(ctx);
    expect(ctx.get('workingMemory')).toBeDefined();
  });
});
