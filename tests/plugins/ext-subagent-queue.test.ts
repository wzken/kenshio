import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  Context,
  type ChatRequest,
  type ChatResult,
  type LlmService,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as authPlugin from '../../src/plugins/auth.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as extSubagent from '../../plugins/ext-subagent/index.ts';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeEvent(sessionId = 'onebot:group:queue-1'): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId,
    senderId: 'member-1',
    senderName: 'Member',
    isAtBot: true,
    isReplyToBot: false,
    text: 'run',
    reply: async () => {},
  };
}

async function createEnv(opts: {
  config?: Record<string, unknown>;
  onChat: (req: ChatRequest) => Promise<ChatResult> | ChatResult;
}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-subagent-queue-'));
  tempDirs.push(base);
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const adminsPath = path.join(base, 'admins.json');
  fs.writeFileSync(adminsPath, JSON.stringify([{ platform: 'onebot', uid: 'admin-1' }]), 'utf8');

  const ctx = new Context();
  const routes = new Map<string, (req: { params?: Record<string, string>; query?: Record<string, string> }) => unknown>();
  const chatCalls: ChatRequest[] = [];
  await ctx.plugin(authPlugin, { adminsPath });
  await ctx.plugin(pipelinePlugin, {});
  const llm: LlmService = {
    async chat(req) {
      chatCalls.push(req);
      return opts.onChat(req);
    },
    resolveModelInfo(_task, model) {
      return {
        uid: model ?? 'fake/chat',
        contextWindow: 128_000,
        maxTokens: 2048,
        capabilities: { vision: true, tools: true, jsonMode: true, reasoning: false, embedding: false },
      };
    },
    async judge() { return {}; },
    async embed() { return { vectors: [], profile: {} as never }; },
    async transcribe() { throw new Error('ASR not configured'); },
    embedProfile() { return undefined; },
  };
  ctx.provide('llm', llm);
  ctx.provide('webui', {
    registerPage() { return () => {}; },
    registerRoute(
      _plugin: string,
      method: string,
      route: string,
      handler: (req: { params?: Record<string, string>; query?: Record<string, string> }) => unknown,
    ) {
      routes.set(`${method} ${route}`, handler);
      return () => {};
    },
    registerAction() { return () => {}; },
    registerAuthHook() { return () => {}; },
  } as never);

  const pluginScope = await ctx.plugin(
    { name: extSubagent.name, inject: extSubagent.inject.required, apply: extSubagent.apply },
    { ...(opts.config ?? {}), __dataDir: dataDir },
  );
  return { ctx, dataDir, routes, chatCalls, pluginScope };
}

describe('ext-subagent dynamic agent and per-session queue', () => {
  it('registers spawn_subagent only when enabled and reports bounded queue config', async () => {
    const closed = await createEnv({ onChat: () => ({ text: 'ok' }) });
    expect(closed.ctx.pipeline.listTools().some((tool) => tool.name === 'spawn_subagent')).toBe(false);
    expect(closed.routes.get('GET /agents')!({})).toMatchObject({
      enableDynamicAgent: false,
      maxConcurrentPerSession: 3,
      queued: 0,
      timeoutMs: 45_000,
    });
    await closed.pluginScope.dispose();

    const opened = await createEnv({
      config: { enableDynamicAgent: true, maxConcurrentPerSession: 99, timeoutMs: 900_000 },
      onChat: () => ({ text: 'ok' }),
    });
    const dynamic = opened.ctx.pipeline.listTools().find((tool) => tool.name === 'spawn_subagent');
    expect(dynamic).toBeDefined();
    expect(dynamic!.spec.resident).toBe(false);
    expect(dynamic!.spec.triggers).toEqual(['子代理', '并行研究', '拆分任务', 'subagent']);
    expect(dynamic!.spec.timeoutMs).toBe(600_000);
    expect(opened.routes.get('GET /agents')!({})).toMatchObject({
      enableDynamicAgent: true,
      maxConcurrentPerSession: 8,
      timeoutMs: 600_000,
    });
    await opened.pluginScope.dispose();

    const clamped = await createEnv({
      config: { maxConcurrentPerSession: 0, timeoutMs: 0 },
      onChat: () => ({ text: 'ok' }),
    });
    expect(clamped.routes.get('GET /agents')!({})).toMatchObject({
      maxConcurrentPerSession: 1,
      timeoutMs: 1000,
    });
    await clamped.pluginScope.dispose();
  });

  it('intersects dynamic tool requests with parent rules, auth and recursive-tool deny-list', async () => {
    const env = await createEnv({
      config: { enableDynamicAgent: true },
      onChat: (req) => {
        expect(req.tools?.map((tool) => tool.name)).toEqual(['public_tool']);
        return { text: 'dynamic-done' };
      },
    });
    env.ctx.pipeline.registerTool({
      name: 'public_tool',
      description: 'public',
      parameters: { type: 'object', properties: {} },
      async execute() { return 'public'; },
    });
    env.ctx.pipeline.registerTool({
      name: 'admin_tool',
      description: 'admin only',
      adminOnly: true,
      parameters: { type: 'object', properties: {} },
      async execute() { return 'admin'; },
    });
    env.ctx.pipeline.registerTool({
      name: 'rule_blocked_tool',
      description: 'blocked by parent turn rule',
      parameters: { type: 'object', properties: {} },
      async execute() { return 'blocked'; },
    });
    env.ctx.pipeline.registerTurnRule({
      id: 'parent-tool-intersection',
      resolve: () => ({ allowedTools: ['public_tool'] }),
    });

    const result = await env.ctx.pipeline.invokeTool(
      'spawn_subagent',
      {
        task: 'inspect',
        allowedTools: ['public_tool', 'rule_blocked_tool', 'admin_tool', 'delegate_other', 'spawn_subagent'],
      },
      makeEvent(),
    );
    expect(result).toBe('dynamic-done');
    await env.pluginScope.dispose();
  });

  it('keeps FIFO per session and exposes queued while the first run occupies the slot', async () => {
    const pending: Array<(result: ChatResult) => void> = [];
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => { started = resolve; });
    const env = await createEnv({
      config: { maxConcurrentPerSession: 1 },
      onChat: () => new Promise<ChatResult>((resolve) => {
        pending.push(resolve);
        if (pending.length === 1) started();
      }),
    });
    const post = env.routes.get('POST /agents') as unknown as (req: {
      body: Record<string, unknown>;
      params?: Record<string, string>;
      query?: Record<string, string>;
    }, res: unknown) => { ok?: boolean };
    post({ body: { id: 'queue', name: 'Queue', description: 'Queue agent', prompt: 'queue', allowedTools: [], triggers: [], maxTurns: 1 } }, {});

    const event = makeEvent();
    const first = env.ctx.pipeline.runTool('delegate_queue', { task: 'first' }, event);
    await firstStarted;
    const second = env.ctx.pipeline.runTool('delegate_queue', { task: 'second' }, event);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(env.chatCalls).toHaveLength(1);
    expect(env.routes.get('GET /agents')!({})).toMatchObject({ running: 1, queued: 1 });

    pending.shift()!({ text: 'first-done' });
    await expect(first).resolves.toBe('first-done');
    await vi.waitFor(() => expect(env.chatCalls).toHaveLength(2));
    pending.shift()!({ text: 'second-done' });
    await expect(second).resolves.toBe('second-done');
    expect(env.routes.get('GET /agents')!({})).toMatchObject({ running: 0, queued: 0 });
    await env.pluginScope.dispose();
  });

  it('cancels a queued run immediately when its parent signal aborts', async () => {
    let release!: (result: ChatResult) => void;
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => { started = resolve; });
    const env = await createEnv({
      config: { maxConcurrentPerSession: 1 },
      onChat: (req) => new Promise<ChatResult>((resolve, reject) => {
        release = resolve;
        started();
        req.signal?.addEventListener('abort', () => reject(req.signal?.reason), { once: true });
      }),
    });
    const post = env.routes.get('POST /agents') as unknown as (req: {
      body: Record<string, unknown>;
      params?: Record<string, string>;
      query?: Record<string, string>;
    }, res: unknown) => { ok?: boolean };
    post({ body: { id: 'cancel', name: 'Cancel', description: 'Cancel', prompt: 'cancel', allowedTools: [], triggers: [], maxTurns: 1 } }, {});

    const event = makeEvent('onebot:group:cancel');
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = env.ctx.pipeline.runTool('delegate_cancel', { task: 'first' }, event, firstController.signal);
    await firstStarted;
    const second = env.ctx.pipeline.runTool('delegate_cancel', { task: 'second' }, event, secondController.signal);
    await vi.waitFor(() => expect(env.routes.get('GET /agents')!({})).toMatchObject({ queued: 1 }));
    secondController.abort(new Error('cancel queued'));
    await expect(second).rejects.toThrow(/取消|cancel queued/);
    expect(env.routes.get('GET /agents')!({})).toMatchObject({ queued: 0 });

    firstController.abort(new Error('cancel running'));
    await expect(first).rejects.toThrow();
    release({ text: 'late' });
    await env.pluginScope.dispose();
  });

  it('cancels both queued and running runs on plugin dispose', async () => {
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => { started = resolve; });
    const env = await createEnv({
      config: { maxConcurrentPerSession: 1 },
      onChat: (req) => new Promise<ChatResult>((_resolve, reject) => {
        started();
        req.signal?.addEventListener('abort', () => reject(req.signal?.reason), { once: true });
      }),
    });
    const post = env.routes.get('POST /agents') as unknown as (req: {
      body: Record<string, unknown>;
      params?: Record<string, string>;
      query?: Record<string, string>;
    }, res: unknown) => { ok?: boolean };
    post({ body: { id: 'dispose', name: 'Dispose', description: 'Dispose', prompt: 'dispose', allowedTools: [], triggers: [], maxTurns: 1 } }, {});

    const event = makeEvent('onebot:group:dispose');
    const first = env.ctx.pipeline.runTool('delegate_dispose', { task: 'first' }, event);
    await firstStarted;
    const second = env.ctx.pipeline.runTool('delegate_dispose', { task: 'second' }, event);
    await vi.waitFor(() => expect(env.routes.get('GET /agents')!({})).toMatchObject({ queued: 1 }));

    await env.pluginScope.dispose();
    await expect(second).rejects.toThrow();
    await expect(first).rejects.toThrow();
  });

  it('counts queue wait inside the total timeout budget', async () => {
    let runCount = 0;
    let secondStarted!: () => void;
    let secondStartedAt = 0;
    const secondSeen = new Promise<void>((resolve) => { secondStarted = resolve; });
    const env = await createEnv({
      config: { maxConcurrentPerSession: 1, timeoutMs: 1000 },
      onChat: async (req) => {
        runCount += 1;
        if (runCount === 1) {
          await new Promise((resolve) => setTimeout(resolve, 700));
          return { text: 'first' };
        }
        secondStartedAt = Date.now();
        secondStarted();
        return await new Promise<ChatResult>((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('second ran too long')), 800);
          req.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(req.signal?.reason);
          }, { once: true });
        });
      },
    });
    const post = env.routes.get('POST /agents') as unknown as (req: {
      body: Record<string, unknown>;
      params?: Record<string, string>;
      query?: Record<string, string>;
    }, res: unknown) => { ok?: boolean };
    post({ body: { id: 'timeout', name: 'Timeout', description: 'Timeout', prompt: 'timeout', allowedTools: [], triggers: [], maxTurns: 1 } }, {});

    const event = makeEvent('onebot:group:timeout');
    const first = env.ctx.pipeline.runTool('delegate_timeout', { task: 'first' }, event);
    const startedAt = Date.now();
    const second = env.ctx.pipeline.runTool('delegate_timeout', { task: 'second' }, event);
    await secondSeen;
    await expect(second).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(Date.now() - secondStartedAt).toBeLessThan(600);
    await expect(first).resolves.toBe('first');
    await env.pluginScope.dispose();
  });
});
