import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type ChatRequest, type ChatResult, type EffectDispatcher, type KernelEffect, type StorageService, type UnifiedMessageEvent, type WebuiRequest, type WebuiResponse, type WebuiService } from '../../src/contracts.ts';
import * as auth from '../../src/plugins/auth.ts';
import * as pipeline from '../../src/engine/pipeline.ts';
import * as jobs from '../../src/plugins/jobs/index.ts';
import * as governance from '../../src/plugins/governance/index.ts';
import * as subagent from '../../plugins/ext-subagent/index.ts';
import { createPlatformManager } from '../../src/runtime/platform-manager.ts';
import type { DeliveryTarget, OutboundMessage } from '../../src/runtime/platform-contracts.ts';
import { turnPersonaContexts } from '../../src/engine/persona-resolve.ts';
import { createFakeLlm } from '../engine/live-harness.ts';

type Route = (req: WebuiRequest, res: WebuiResponse) => unknown;
interface BackgroundRecord {
  delivery?: string; parentJobId?: string;
  ownerAccountId?: string; ownerBotUid?: string;
  jobId: string; label: string; ownerSessionId: string; ownerScopeKey: string;
  status: string; progress?: string; turnsUsed: number; deliverablesCount: number;
  resultPreview?: string; error?: string;
}
interface BackgroundResponse { ok: boolean; items: BackgroundRecord[]; activeCount: number; enabled: boolean; jobsAvailable: boolean }
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function event(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'onebot', chatType: 'group', sessionId: 'group:100', scopeKey: 'qq:group:100',
    groupId: '100', senderId: 'alice', senderName: 'Alice', text: '请后台处理',
    isAtBot: true, isReplyToBot: false, reply: async () => {}, ...overrides,
  };
}
function pendingChat(req: ChatRequest): Promise<ChatResult> {
  return new Promise((_resolve, reject) => {
    if (req.signal?.aborted) reject(req.signal.reason);
    else req.signal?.addEventListener('abort', () => reject(req.signal?.reason), { once: true });
  });
}
async function setup(options: {
  config?: Record<string, unknown>; withoutJobs?: boolean; withGovernance?: boolean;
  chat?: (req: ChatRequest) => ChatResult | Promise<ChatResult>;
  seed?: Record<string, unknown>[];
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-bg-test-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const adminsPath = path.join(dir, 'admins.json');
  fs.writeFileSync(adminsPath, JSON.stringify([{ platform: 'onebot', uid: 'root' }]));
  if (options.seed) fs.writeFileSync(path.join(dir, 'background-tasks.json'), JSON.stringify(options.seed));
  const ctx = new Context();
  ctx.provide('storage', { pluginDataDir: () => dir } as unknown as StorageService);
  await ctx.plugin(auth, { adminsPath });
  await ctx.plugin(pipeline, {});
  if (options.withGovernance) await ctx.plugin(governance, { dataDir: dir });
  const platform = createPlatformManager();
  const delivered: Array<{ target: DeliveryTarget; content: OutboundMessage }> = [];
  platform.registerAdapter({
    id: 'onebot', network: 'qq',
    capabilities: { streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true, actions: [] },
    async send() {},
  });
  platform.registerAdapter({
    id: 'webchat', network: 'web',
    capabilities: { streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true, actions: [] },
    async send(target, content) { delivered.push({ target, content }); },
  });
  ctx.provide('platform', platform);
  const effects: KernelEffect[] = [];
  const dispatcher: EffectDispatcher = {
    async dispatch(batch) {
      effects.push(...batch);
      return Promise.all(batch.map(async (effect) => {
        if (effect.type !== 'message.deliver') return { effect, ok: true, atomIds: [] };
        const receipt = await platform.deliver({ scopeKey: effect.scopeKey, adapterId: effect.adapterId, content: effect.content });
        return { effect, ok: receipt.ok, atomIds: [], receipt };
      }));
    },
  };
  ctx.provide('effects', dispatcher);
  if (!options.withoutJobs) await ctx.plugin(jobs, { maxJobsPerOwner: 10 });
  const calls: ChatRequest[] = [];
  const fake = createFakeLlm();
  fake.service.chat = async (req) => {
    calls.push({ ...req, messages: structuredClone(req.messages), tools: structuredClone(req.tools) });
    return options.chat?.(req) ?? { text: '已完成，可以继续啦。' };
  };
  ctx.provide('llm', fake.service);
  const routes = new Map<string, Route>();
  const webui: WebuiService = {
    registerPage: () => () => {}, isAuthDisabled: () => false,
    registerRoute(_plugin, method, route, handler) { routes.set(`${method} ${route}`, handler); return () => {}; },
    registerAction: () => () => {}, registerAuthHook: () => () => {}, invalidateSessions() {},
  };
  ctx.provide('webui', webui);
  const scope = await ctx.plugin({ name: subagent.name, inject: subagent.inject.required, apply: subagent.apply }, {
    enableBackgroundDelegation: true, __dataDir: dir, ...options.config,
  });
  cleanups.push(() => ctx.root.fiber.dispose());
  const route = async (key: string, req: WebuiRequest = {}) => {
    const handler = routes.get(key);
    expect(handler, `missing route ${key}`).toBeDefined();
    return await handler!(req, {});
  };
  const records = async (query?: WebuiRequest['query']) => await route('GET /background', { query }) as BackgroundResponse;
  const addAgent = async (overrides: Record<string, unknown> = {}) => {
    await route('POST /agents', { body: { id: 'helper', name: '温和助手', prompt: '友善简洁地完成任务', enabled: true, maxTurns: 3, allowedTools: [], ...overrides } });
  };
  const dispatch = (args: Record<string, unknown> = {}, parent: UnifiedMessageEvent | undefined = event()) =>
    ctx.pipeline.invokeTool('dispatch_background_task', { task: '请整理核心结论', agentId: 'helper', ...args }, parent);
  const start = async (args: Record<string, unknown> = {}, parent = event()) => {
    const before = new Set((await records()).items.map((item) => item.jobId));
    const response = await dispatch(args, parent);
    const item = (await records()).items.find((entry) => !before.has(entry.jobId));
    expect(item, String(response)).toBeDefined();
    expect(String(response)).toContain(item!.jobId);
    expect(String(response)).toContain('/bg-cancel');
    return item!.jobId;
  };
  return { ctx, dir, scope, routes, calls, effects, delivered, route, records, addAgent, dispatch, start };
}

describe('ext-subagent background delegation', () => {
  it('starts two workers in parallel, steers one and collects results without duplicating a chat reply', async () => {
    const gate = deferred<ChatResult>();
    const env = await setup({ chat: req => req.messages.length === 1 ? gate.promise : { text: '收到补充' } });
    await env.addAgent();
    const parent = event({ text: '并行启动子代理' });
    const invoke = async (name: string, args: Record<string, unknown>, from = parent) =>
      JSON.parse(String(await env.ctx.pipeline.invokeTool(name, args, from)));
    const selected = env.ctx.pipeline.selectTools(parent, { decidedBy: {} }, false);
    expect(selected.tools.map(t => t.name)).toEqual(expect.arrayContaining(['spawn_agent','list_agents','wait_agent','send_input','resume_agent','close_agent']));
    expect(await invoke('list_agents', {})).toMatchObject({ agents: ['helper'], jobs: [] });
    const { jobs } = await invoke('spawn_agent', { tasks: ['资料', '复核'].map(task => ({ task, agentId: 'helper' })) });
    const jobIds = jobs.map((j: { jobId: string }) => j.jobId);
    expect(new Set(jobIds).size).toBe(2);
    await vi.waitFor(() => expect(env.calls).toHaveLength(2));
    expect(await invoke('wait_agent', { jobIds, timeoutMs: 0 })).toMatchObject({ pending: true });
    expect(await invoke('send_input', { jobId: jobIds[0], message: '侧重中文资料' })).toEqual({ accepted: true });
    for (const wrong of [event({ senderId: 'bob' }), event({ threadId: 'other' }), event({ platform: 'other' })]) {
      expect((await invoke('list_agents', {}, wrong)).jobs).toEqual([]);
      await expect(invoke('wait_agent', { jobIds }, wrong)).rejects.toThrow();
    }
    const waiting = invoke('wait_agent', { jobIds, timeoutMs: 2000 });
    gate.resolve({ text: '第一稿' });
    expect(await waiting).toMatchObject({ pending: false, jobs: [
      { status: 'completed', result: '收到补充', delivery: 'collect' }, { status: 'completed', result: '第一稿' },
    ] });
    expect(env.calls.at(-1)?.messages.at(-1)).toEqual({ role: 'user', content: '侧重中文资料' });
    expect(env.effects).toHaveLength(0);
    const resumed = await invoke('resume_agent', { jobId: jobIds[0], message: '继续总结', push: true });
    expect(resumed.jobId).not.toBe(jobIds[0]);
    await vi.waitFor(async () => expect((await env.records()).items.find(r => r.jobId === resumed.jobId))
      .toMatchObject({ parentJobId: jobIds[0], delivery: 'delivered', status: 'completed' }));
    expect(env.calls.at(-1)?.tools).toBeUndefined();
    expect(JSON.stringify(env.calls.at(-1)?.messages)).toContain('收到补充');
    expect(env.effects).toHaveLength(1);
  });

  it('continues only the initiator’s interrupted checkpoint without replaying side effects', async () => {
    const prior = { jobId: 'prior', agentId: 'helper', agentName: '助手', label: '原任务', taskPreview: '操作已交接',
      ownerSessionId: 'group:100', ownerScopeKey: 'qq:group:100', ownerAdapterId: 'onebot', requestedBy: 'alice',
      startedAt: 1, status: 'running', turnsUsed: 1, toolLog: [{ name: 'send', ok: true, output: 'private tool output' }] };
    const env = await setup({ seed: [prior] });
    await env.addAgent({ allowedTools: ['send'] });
    const args = { jobId: 'prior', message: '只解释当前状态' };
    await expect(env.ctx.pipeline.invokeTool('resume_agent', args, event({ senderId: 'bob' }))).rejects.toThrow();
    expect(env.calls).toHaveLength(0);
    const next = JSON.parse(String(await env.ctx.pipeline.invokeTool('resume_agent', args, event())));
    await vi.waitFor(() => expect(env.calls).toHaveLength(1));
    expect(env.calls[0]?.tools).toBeUndefined();
    const prompt = JSON.stringify(env.calls[0]?.messages);
    expect(prompt).toContain('interrupted');
    expect(prompt).not.toContain('private tool output');
    expect((await env.records()).items.find(row => row.jobId === next.jobId)?.parentJobId).toBe('prior');
    expect(env.effects).toHaveLength(0);
  });

  it('reports an uncertain receipt separately from successful work and never sends twice', async () => {
    const env = await setup();
    await env.addAgent();
    const send = vi.spyOn(env.ctx.platform, 'deliver').mockImplementation(async req => ({ ok: false, deliveryUnknown: true,
      adapterId: 'onebot', endpoint: 'onebot:group:100', scopeKey: req.scopeKey, degraded: [], latencyMs: 1 }));
    const jobId = await env.start();
    await vi.waitFor(async () => expect((await env.records()).items[0]).toMatchObject({ status: 'completed', delivery: 'unknown' }));
    const claim = (from = event()) => env.ctx.pipeline.invokeTool('bg_tasks_list', { _raw: jobId }, from);
    expect(await claim()).toContain('已完成，可以继续啦。');
    expect(await claim(event({ senderId: 'bob' }))).toContain('无权领取');
    expect(await claim(event({ threadId: 'other' }))).toContain('无权领取');
    expect(env.calls).toHaveLength(1);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(['cancel', 'unload', 'revoke', 'expiry', 'account', 'remount', 'shutdown'] as const)(
    'does not replay the worker or push a completed result after %s during reconnection', async reason => {
      vi.useFakeTimers();
      const env = await setup();
      await env.addAgent();
      const lifetime = new AbortController();
      const gate = { accountId: '900', ready: true, signal: lifetime.signal };
      env.ctx.on('platform/delivery-gate', id => id === 'onebot' ? gate : undefined);
      const send = vi.spyOn(env.ctx.platform, 'deliver').mockImplementation(async req => {
        gate.ready = false;
        return { ok: false, adapterId: 'onebot', endpoint: 'onebot:group:100', scopeKey: req.scopeKey, degraded: [], latencyMs: 1 };
      });
      const jobId = await env.start();
      await vi.advanceTimersByTimeAsync(2000);
      expect((await env.records()).items[0]).toMatchObject({ status: 'completed', delivery: 'pending' });
      await expect(env.ctx.pipeline.invokeTool('wait_agent', { jobIds: [jobId] }, event())).rejects.toThrow();
      gate.ready = true;
      expect(await env.ctx.pipeline.invokeTool('wait_agent', { jobIds: [jobId] }, event())).toContain('已完成，可以继续啦。');
      if (reason === 'cancel') expect(await env.ctx.pipeline.invokeTool('bg_task_cancel', { jobId }, event())).toContain('停止后续回推');
      if (reason === 'unload') await env.scope.dispose();
      if (reason === 'revoke') await env.route('DELETE /agents/:id', { params: { id: 'helper' } });
      if (reason === 'expiry') await vi.advanceTimersByTimeAsync(60_001);
      if (reason === 'account') gate.accountId = '901';
      if (reason === 'remount') lifetime.abort();
      if (reason === 'shutdown') await env.ctx.parallel('bot/before-shutdown');
      env.ctx.emit('platform/delivery-ready', 'onebot');
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledOnce();
      expect(env.calls).toHaveLength(1);
      expect(env.ctx.events.dispatch('parallel', ['platform/delivery-ready'])).toHaveLength(0);
      if (reason !== 'unload') expect((await env.records()).items[0]).toMatchObject({ status: 'completed', delivery: reason === 'expiry' ? 'failed' : 'skipped' });
    },
  );

  it('keeps the Telegram recipient separate from private summary eligibility and rejects stale or substituted bots', async () => {
    const env = await setup();
    await env.addAgent();
    const connect = (selfId: string) => env.ctx.platform.registerAdapter({
      id: 'telegram', network: 'telegram', selfId, capabilities: env.ctx.platform.listAdapters()[0]!.capabilities, async send() {},
    });
    const disconnect = connect('900');
    const from = (botUid?: string) => event({ platform: 'telegram', sessionId: 'telegram:private:7', scopeKey: 'telegram:private:7',
      groupId: undefined, senderId: '7', chatType: 'private', messageId: '88', botUid });
    await env.dispatch({}, from('901')).catch(() => undefined);
    expect(env.ctx.jobs.list()).toHaveLength(0);
    const jobId = await env.start({}, from('900'));
    const otherId = await env.start({}, from());
    await vi.waitFor(() => expect(env.effects).toHaveLength(2));
    const rows = (await env.records()).items;
    expect(rows.find(row => row.jobId === jobId)).toMatchObject({ ownerAccountId: '900', ownerBotUid: '900' });
    expect(rows.find(row => row.jobId === otherId)?.ownerAccountId).toBe('900');
    expect(rows.find(row => row.jobId === otherId)?.ownerBotUid).toBeUndefined();
    const claim = (botUid: string) => env.ctx.pipeline.invokeTool('bg_tasks_list', { jobId }, from(botUid));
    expect(await claim('900')).toContain('已完成，可以继续啦。');
    disconnect();
    const remove = connect('901');
    for (const bot of ['900', '901']) {
      expect(await claim(bot)).not.toContain('已完成，可以继续啦。');
      await expect(env.ctx.pipeline.invokeTool('wait_agent', { jobIds: [jobId] }, from(bot))).rejects.toThrow();
    }
    remove();
    connect('900');
    expect(await claim('900')).toContain('已完成，可以继续啦。');
    expect(env.calls).toHaveLength(2);
  });

  it('only records a QQ report identity for a canonical friend message matching the live gate and raw sender', async () => {
    const env = await setup();
    await env.addAgent();
    const gate = { accountId: '900', ready: true, signal: new AbortController().signal };
    env.ctx.on('platform/delivery-gate', id => id === 'onebot' ? gate : undefined);
    const from = (sub_type: string, self_id: number) => event({ chatType: 'private', sessionId: 'private:7', scopeKey: 'qq:private:7',
      groupId: undefined, senderId: '7', messageId: '-8', botUid: '900', segments: [{ type: 'text', data: { text: '后台任务' } }],
      raw: { post_type: 'message', message_type: 'private', sub_type, self_id, user_id: 7, message_id: -8 } });
    const jobId = await env.start({}, from('friend', 900));
    await vi.waitFor(() => expect(env.effects).toHaveLength(1));
    await env.start({}, from('group_temp', 900));
    await env.start({}, from('friend', 901));
    await vi.waitFor(() => expect(env.effects).toHaveLength(3));
    const rows = (await env.records()).items;
    expect(rows.filter(row => row.ownerBotUid).map(row => row.jobId)).toEqual([jobId]);
    gate.accountId = '901';
    const claim = await env.ctx.pipeline.invokeTool('bg_tasks_list', { jobId }, from('friend', 900));
    expect(claim).not.toContain('已完成，可以继续啦。');
  });

  it.each(['persona', 'tools', 'blacklist'] as const)('rechecks %s before a pending push and collection, not just the original event', async reason => {
    vi.useFakeTimers();
    const env = await setup({ withGovernance: true });
    await env.addAgent();
    const gate = { accountId: '900', ready: true, signal: new AbortController().signal };
    env.ctx.on('platform/delivery-gate', id => id === 'onebot' ? gate : undefined);
    const parent = event({ botUid: '900', senderId: '77' });
    const bound = { id: 'researcher', memoryMode: 'persona', toolMode: 'all', selectedTools: [] };
    env.ctx.provide('cognitive', { personas: { get: () => bound, personaForSession: () => bound } });
    turnPersonaContexts.set(parent, { personaId: bound.id, memoryMode: 'persona' });
    const send = vi.spyOn(env.ctx.platform, 'deliver').mockImplementation(async req => {
      gate.ready = false;
      return { ok: false, adapterId: 'onebot', endpoint: 'onebot:group:100', scopeKey: req.scopeKey, degraded: [], latencyMs: 1 };
    });
    const jobId = await env.start({}, parent);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await env.records()).items[0]).toMatchObject({ status: 'completed', delivery: 'pending' });
    if (reason === 'persona') bound.id = 'other';
    if (reason === 'tools') bound.toolMode = 'selected';
    if (reason === 'blacklist') env.ctx.governance.updateConfig({ idBlacklist: ['77'] });
    gate.ready = true;
    env.ctx.emit('platform/delivery-ready', 'onebot');
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
    expect((await env.records()).items[0]).toMatchObject({ status: 'completed', delivery: 'skipped' });
    expect(await env.ctx.pipeline.invokeTool('bg_tasks_list', { jobId }, parent)).not.toContain('已完成，可以继续啦。');
    await expect(env.ctx.pipeline.invokeTool('wait_agent', { jobIds: [jobId] }, parent)).rejects.toThrow();
  });

  it('prevents recursive workers and wakes a pending waiter on explicit cancellation', async () => {
    const env = await setup({ chat: pendingChat });
    await env.addAgent({ allowedTools: ['spawn_agent', 'send_input', 'wait_agent', 'resume_agent', 'close_agent', 'list_agents'] });
    const id = await env.start();
    await vi.waitFor(() => expect(env.calls).toHaveLength(1));
    expect(env.calls[0]?.tools).toBeUndefined();
    const waiting = env.ctx.pipeline.invokeTool('wait_agent', { jobIds: [id] }, event());
    expect(String(await env.ctx.pipeline.invokeTool('close_agent', { jobId: id }, event()))).toContain('"cancelled":true');
    expect(JSON.parse(String(await waiting))).toMatchObject({ pending: false, jobs: [{ status: 'cancelled' }] });
    expect(env.effects).toHaveLength(0);
  });
  it('loads through the native cache-busted entry URL used by the plugin manager', () => {
    const entry = new URL('../../plugins/ext-subagent/index.ts?test=cache-bust', import.meta.url);
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1])', entry.href], { encoding: 'utf8' });
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  });

  it('publishes conservative defaults and optional jobs injection', () => {
    expect(subagent.inject).toEqual({ required: ['pipeline', 'llm', 'webui'], optional: ['jobs'] });
    expect(subagent.schema.fields.enableBackgroundDelegation?.default).toBe(false);
    expect(subagent.schema.fields.backgroundTimeoutMs?.default).toBe(180_000);
    expect(subagent.schema.fields.maxBackgroundPerSession?.default).toBe(2);
  });

  it.each([{ enableBackgroundDelegation: false }, { withoutJobs: true }])('keeps background tools and slash commands disabled with %j', async (condition) => {
    const env = await setup({ withoutJobs: 'withoutJobs' in condition, config: condition });
    const names = env.ctx.pipeline.listTools().map((tool) => tool.name);
    expect(names).not.toContain('dispatch_background_task');
    expect(names).not.toContain('bg_tasks_list');
    expect(names).not.toContain('bg_task_cancel');
    const settings = await env.route('GET /agents');
    expect(settings).toMatchObject({ jobsAvailable: !('withoutJobs' in condition), enableBackgroundDelegation: !('enableBackgroundDelegation' in condition) });
  });

  it('returns immediately and delivers text, images and files through real jobs to the original scope', async () => {
    const gate = deferred<ChatResult>();
    const env = await setup({ chat: (req) => req.messages.some((message) => message.role === 'tool') ? gate.promise : { text: '', toolCalls: [{ id: 'media', name: 'workspace_report', args: {} }] } });
    await env.addAgent({ allowedTools: ['workspace_report'] });
    const seen: UnifiedMessageEvent[] = [];
    env.ctx.pipeline.registerTool({ name: 'workspace_report', description: '制作报告', parameters: { type: 'object' }, async execute(_args, call) {
      seen.push(call.event!);
      expect(call.signal).toBeInstanceOf(AbortSignal);
      return { text: '产物已生成', images: ['https://example.com/plot.png'], files: [{ file: '/sandbox/report.pdf', name: '报告.pdf' }] };
    } });
    const parent = event();
    turnPersonaContexts.set(parent, { personaId: 'researcher', memoryMode: 'persona' });
    const began = performance.now();
    const id = await env.start({ label: '研究报告' }, parent);
    expect(performance.now() - began).toBeLessThan(200);
    expect(env.ctx.jobs.get(id)?.status).toBe('running');
    expect(env.effects).toHaveLength(0);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    turnPersonaContexts.delete(parent);
    expect(seen[0]).toMatchObject({ scopeKey: 'qq:group:100', senderId: 'alice', platform: 'onebot', sessionId: 'group:100' });
    expect(turnPersonaContexts.get(seen[0]!)).toEqual({ personaId: 'researcher', memoryMode: 'persona' });
    gate.resolve({ text: '研究完成，结论很清楚。' });
    await vi.waitFor(() => expect(env.effects).toHaveLength(1));
    expect(env.effects[0]).toMatchObject({ type: 'message.deliver', scopeKey: 'qq:group:100', adapterId: 'onebot', content: {
      text: expect.stringContaining('研究完成，结论很清楚。'), images: ['https://example.com/plot.png'], files: [{ file: '/sandbox/report.pdf', name: '报告.pdf' }],
    } });
    expect((await env.records()).items[0]).toMatchObject({ jobId: id, status: 'completed', deliverablesCount: 2, turnsUsed: 2 });
    expect(env.ctx.pipeline.listTools().find((tool) => tool.name === 'dispatch_background_task')?.spec.resident).toBe(false);
  });

  it('intersects parent, agent and requested tools and rejects recursive and privileged hard calls', async () => {
    const executed: string[] = [];
    const names = ['memory_recall', 'other_safe', 'parent_blocked', 'private_only', 'admin_only', 'ops_restart', 'dispatch_background_task', 'spawn_subagent', 'delegate_helper'];
    const env = await setup({ config: { enableDynamicAgent: true }, chat: (req) => req.messages.some((message) => message.role === 'tool') ? { text: '检查完成' } : {
      text: '', toolCalls: names.map((name, index) => ({ id: String(index), name, args: {} })),
    } });
    for (const name of names.filter((name) => !name.startsWith('delegate_') && !['dispatch_background_task', 'spawn_subagent'].includes(name))) {
      env.ctx.pipeline.registerTool({ name, description: name, scope: name === 'private_only' ? 'private' : 'all', adminOnly: name === 'admin_only', parameters: { type: 'object' }, async execute() { executed.push(name); return 'x'.repeat(12_000); } });
    }
    env.ctx.pipeline.registerTurnRule({ id: 'parent-boundary', resolve: () => ({ allowedTools: names.filter((name) => name !== 'parent_blocked') }) });
    await env.addAgent({ allowedTools: names });
    await env.start({ allowedTools: names.filter((name) => name !== 'other_safe') });
    await vi.waitFor(() => expect(env.effects).toHaveLength(1));
    expect(env.calls[0]?.tools?.map((tool) => tool.name)).toEqual(['memory_recall']);
    expect(executed).toEqual(['memory_recall']);
    const toolOutput = env.calls[1]?.messages.find((message) => message.name === 'memory_recall');
    expect(String(toolOutput?.content).length).toBeLessThanOrEqual(8_010);
    expect(JSON.stringify(env.calls[1]?.messages)).toContain('禁止子代理递归');
  });

  it.each([{ adminOnly: true }, { scope: 'private' }, { enabled: false }])('refuses unavailable configured agents %j', async (restriction) => {
    const env = await setup();
    await env.addAgent(restriction);
    await env.dispatch({}, event({ senderRole: 'owner' })).catch(() => undefined);
    expect((await env.records()).items).toHaveLength(0);
    expect(env.calls).toHaveLength(0);
  });

  it('fails closed for missing identity, unknown agents and disabled dynamic agents', async () => {
    const env = await setup();
    await env.addAgent();
    await env.ctx.pipeline.invokeTool('dispatch_background_task', { task: 'missing identity', agentId: 'helper' }).catch(() => undefined);
    await env.dispatch({}, event({ sessionId: '' })).catch(() => undefined);
    await env.dispatch({ agentId: 'unknown' }).catch(() => undefined);
    await env.dispatch({ agentId: undefined, rolePrompt: '临时助手' }).catch(() => undefined);
    expect((await env.records()).items).toHaveLength(0);
    expect(env.calls).toHaveLength(0);
  });

  it('rejects invalid background arguments before creating jobs', async () => {
    const env = await setup({ config: { enableDynamicAgent: true } });
    await env.addAgent();
    for (const invalid of [
      { task: '' }, { task: 'x'.repeat(4001) }, { label: '' }, { label: 'x'.repeat(81) },
      { rolePrompt: 'x'.repeat(4001) }, { maxTurns: 0 }, { maxTurns: 13 }, { maxTurns: 1.5 },
    ]) await env.dispatch(invalid).catch(() => undefined);
    expect((await env.records()).items).toHaveLength(0);
    expect(env.ctx.jobs.list()).toHaveLength(0);
  });

  it('derives the original platform scope when the parent event omits scopeKey', async () => {
    const env = await setup();
    await env.addAgent();
    await env.start({}, event({ scopeKey: undefined }));
    await vi.waitFor(() => expect(env.effects).toHaveLength(1));
    expect(env.effects[0]).toMatchObject({ type: 'message.deliver', scopeKey: 'qq:group:100', adapterId: 'onebot' });
  });

  it('delivers to the original WebChat session when the session target differs from the sender', async () => {
    const env = await setup();
    await env.addAgent();
    const webchat = {
      platform: 'webchat', chatType: 'private', sessionId: 'private:research-session',
      scopeKey: undefined, groupId: undefined, senderId: 'web-guest', synthetic: true,
    } as const;
    await env.dispatch({}, event({ ...webchat, senderId: 'ext-cron', raw: { __cronJobId: 'scheduled' } })).catch(() => undefined);
    expect((await env.records()).items).toHaveLength(0);
    const id = await env.start({}, event({ ...webchat, messageId: 'stored-user-message' }));
    await vi.waitFor(() => expect(env.delivered).toHaveLength(1));
    expect(env.delivered[0]).toMatchObject({
      target: { adapterId: 'webchat', scopeKey: 'web:private:research-session', targetId: 'research-session' },
      content: { text: expect.stringContaining('已完成，可以继续啦。') },
    });
    expect((await env.records()).items.find((record) => record.jobId === id)).toMatchObject({
      ownerSessionId: 'private:research-session', ownerScopeKey: 'web:private:research-session', status: 'completed',
    });
  });

  it('allows scoped administrators and explicitly enabled dynamic agents', async () => {
    const env = await setup({ config: { enableDynamicAgent: true } });
    await env.addAgent({ adminOnly: true });
    await env.start({}, event({ senderId: 'root' }));
    await env.start({ agentId: undefined, rolePrompt: '你是友善的临时研究助手', maxTurns: 2 });
    await vi.waitFor(() => expect(env.effects).toHaveLength(2));
    expect(env.calls.some((call) => call.systemPrompt === '你是友善的临时研究助手')).toBe(true);
  });

  it('shares FIFO with synchronous delegates and counts queued work toward background quota', async () => {
    const first = deferred<ChatResult>();
    const env = await setup({ config: { maxConcurrentPerSession: 1, maxBackgroundPerSession: 1 }, chat: (req) => String(req.messages[0]?.content) === 'foreground' ? first.promise : { text: '后台完成' } });
    await env.addAgent();
    const foreground = env.ctx.pipeline.invokeTool('delegate_helper', { task: 'foreground' }, event());
    await vi.waitFor(() => expect(env.calls).toHaveLength(1));
    const id = await env.start({ task: 'queued background' });
    expect((await env.records()).items.find((item) => item.jobId === id)?.status).toBe('queued');
    await env.dispatch({ task: 'quota overflow' }).catch(() => undefined);
    expect((await env.records()).items).toHaveLength(1);
    expect(env.calls).toHaveLength(1);
    first.resolve({ text: '前台完成' });
    await foreground;
    await vi.waitFor(() => expect(env.effects).toHaveLength(1));
    expect(env.calls.map((call) => call.messages[0]?.content)).toEqual(['foreground', 'queued background']);
  });

  it('retains the nested-jobs guard when a foreground delegate releases a queued background job', async () => {
    const first = deferred<ChatResult>();
    const attempt = vi.fn();
    const env = await setup({ config: { maxConcurrentPerSession: 1 }, chat: (req) => {
      if (req.messages[0]?.content === 'foreground') return first.promise;
      if (req.messages.some((message) => message.role === 'tool')) return { text: '后台完成' };
      return { text: '', toolCalls: [{ id: 'nested', name: 'background_job_probe', args: {} }] };
    } });
    env.ctx.pipeline.registerTool({
      name: 'background_job_probe', description: '验证后台任务的嵌套限制', parameters: { type: 'object' },
      async execute() {
        attempt();
        return env.ctx.jobs.start({ kind: 'nested', label: '嵌套验证', async run() {} });
      },
    });
    await env.addAgent({ allowedTools: ['background_job_probe'] });
    const foreground = env.ctx.pipeline.invokeTool('delegate_helper', { task: 'foreground' }, event());
    await vi.waitFor(() => expect(env.calls).toHaveLength(1));
    const id = await env.start();
    expect((await env.records()).items.find((record) => record.jobId === id)?.status).toBe('queued');
    first.resolve({ text: '前台完成' });
    await foreground;
    await vi.waitFor(() => expect(env.effects).toHaveLength(1));
    expect(attempt).toHaveBeenCalledOnce();
    const toolOutput = env.calls.at(-1)?.messages.find((message) => message.name === 'background_job_probe');
    expect(toolOutput?.content).toContain('禁止在后台任务内再启动后台任务');
    expect(env.ctx.jobs.list().map((job) => job.id)).toEqual([id]);
  });

  it.each([
    { change: 'gains', senderId: 'alice', replacementAdmins: [{ platform: 'onebot', uid: 'alice' }] },
    { change: 'loses', senderId: 'root', replacementAdmins: [] },
  ])('fails closed when the sender $change administrator permissions while queued', async ({ senderId, replacementAdmins }) => {
    const first = deferred<ChatResult>();
    const env = await setup({ config: { maxConcurrentPerSession: 1 }, chat: (req) =>
      req.messages[0]?.content === 'foreground' ? first.promise : { text: '不得执行' },
    });
    await env.addAgent();
    const foreground = env.ctx.pipeline.invokeTool('delegate_helper', { task: 'foreground' }, event());
    await vi.waitFor(() => expect(env.calls).toHaveLength(1));
    const id = await env.start({}, event({ senderId }));
    expect((await env.records()).items.find((record) => record.jobId === id)?.status).toBe('queued');
    fs.writeFileSync(path.join(env.dir, 'admins.json'), JSON.stringify(replacementAdmins));
    first.resolve({ text: '前台完成' });
    await foreground;
    await vi.waitFor(async () => expect((await env.records()).items.find((record) => record.jobId === id)?.status).toBe('failed'));
    expect(env.calls).toHaveLength(1);
    expect(env.effects).toHaveLength(0);
  });

  it('blocks queued execution when the dispatcher tool policy is disabled', async () => {
    const first = deferred<ChatResult>();
    const env = await setup({ config: { maxConcurrentPerSession: 1 }, chat: (req) =>
      req.messages[0]?.content === 'foreground' ? first.promise : { text: '不得执行' },
    });
    await env.addAgent();
    const foreground = env.ctx.pipeline.invokeTool('delegate_helper', { task: 'foreground' }, event());
    await vi.waitFor(() => expect(env.calls).toHaveLength(1));
    const id = await env.start();
    env.ctx.pipeline.setToolPolicy('dispatch_background_task', { enabled: false });
    first.resolve({ text: '前台完成' });
    await foreground;
    await vi.waitFor(async () => expect((await env.records()).items.find((record) => record.jobId === id)?.status).toBe('failed'));
    expect(env.calls).toHaveLength(1);
  });

  it('blocks queued execution when the original persona can no longer be checked', async () => {
    const first = deferred<ChatResult>();
    const env = await setup({ config: { maxConcurrentPerSession: 1 }, chat: (req) =>
      req.messages[0]?.content === 'foreground' ? first.promise : { text: '不得执行' },
    });
    const persona = { id: 'researcher', memoryMode: 'persona' } as const;
    const removeCognitive = env.ctx.provide('cognitive', { personas: { get: () => persona, personaForSession: () => persona } });
    await env.addAgent();
    const foreground = env.ctx.pipeline.invokeTool('delegate_helper', { task: 'foreground' }, event());
    await vi.waitFor(() => expect(env.calls).toHaveLength(1));
    const parent = event();
    turnPersonaContexts.set(parent, { personaId: persona.id, memoryMode: persona.memoryMode });
    const id = await env.start({}, parent);
    await removeCognitive();
    first.resolve({ text: '前台完成' });
    await foreground;
    await vi.waitFor(async () => expect((await env.records()).items.find((record) => record.jobId === id)?.status).toBe('failed'));
    expect(env.calls).toHaveLength(1);
  });

  it('keeps originally disabled tools out and removes newly forbidden tools from queued work', async () => {
    const first = deferred<ChatResult>();
    const execute = vi.fn(async () => '不得执行');
    const env = await setup({ withGovernance: true, config: { maxConcurrentPerSession: 1 }, chat: (req) => {
      if (req.messages[0]?.content === 'foreground') return first.promise;
      if (req.messages.some((message) => message.role === 'tool')) return { text: '已总结' };
      return { text: '已总结', toolCalls: [{ name: 'queued_originally_disabled', id: 'widen', args: {} }, { name: 'queued_governance_revoked', id: 'revoke', args: {} }] };
    } });
    env.ctx.pipeline.registerTool({ name: 'queued_originally_disabled', description: '原先被禁用', parameters: { type: 'object' }, execute });
    await env.ctx.plugin({ name: 'background-policy-test', inject: ['pipeline'], apply(ctx: Context) {
      ctx.pipeline.registerTool({ name: 'queued_governance_revoked', description: '唤醒前被禁用', parameters: { type: 'object' }, execute });
    } });
    env.ctx.pipeline.setToolPolicy('queued_originally_disabled', { enabled: false });
    await env.addAgent({ allowedTools: ['queued_originally_disabled', 'queued_governance_revoked'] });
    const foreground = env.ctx.pipeline.invokeTool('delegate_helper', { task: 'foreground' }, event());
    await vi.waitFor(() => expect(env.calls).toHaveLength(1));
    const id = await env.start();
    env.ctx.pipeline.setToolPolicy('queued_originally_disabled', null);
    env.ctx.governance.upsertRule({ sessionId: 'group:100', disabledPlugins: ['background-policy-test'] });
    first.resolve({ text: '前台完成' });
    await foreground;
    await vi.waitFor(async () => expect((await env.records()).items.find((record) => record.jobId === id)?.status).toBe('completed'));
    expect(env.calls[1]?.tools).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });

  it('isolates task lists and enforces initiator or administrator cancellation within the same scope', async () => {
    const env = await setup({ chat: pendingChat, config: { maxBackgroundPerSession: 5 } });
    await env.addAgent();
    const id = await env.start({ label: '只有原会话可见的任务' });
    const list = (parent: UnifiedMessageEvent) => env.ctx.pipeline.invokeTool('bg_tasks_list', {}, parent);
    expect(String(await list(event()))).toContain(id);
    const alien = event({ scopeKey: 'qq:group:200', sessionId: 'group:200', groupId: '200', senderId: 'root' });
    expect(String(await list(alien))).not.toContain(id);
    const cancel = (parent: UnifiedMessageEvent) => env.ctx.pipeline.invokeTool('bg_task_cancel', { jobId: id }, parent).catch(() => undefined);
    await cancel(alien);
    await cancel(event({ scopeKey: 'qq:group:200', senderId: 'root' }));
    await cancel(event({ senderId: 'bob', senderRole: 'owner' }));
    expect(env.ctx.jobs.get(id)?.status).toBe('running');
    await cancel(event());
    expect((await env.records()).items.find((item) => item.jobId === id)?.status).toBe('cancelled');
    const adminId = await env.start();
    await env.ctx.pipeline.invokeTool('bg_task_cancel', { jobId: adminId }, event({ senderId: 'root' }));
    expect((await env.records()).items.find((item) => item.jobId === adminId)?.status).toBe('cancelled');
    expect(env.effects).toHaveLength(0);
    expect(env.ctx.pipeline.listTools().find((tool) => tool.name === 'bg_tasks_list')?.spec.slashCommand).toBe('bg-tasks');
    expect(env.ctx.pipeline.listTools().find((tool) => tool.name === 'bg_task_cancel')?.spec.slashCommand).toBe('bg-cancel');
  });

  it('offers filtered control-plane listing and 200, 404, 409 cancellation outcomes', async () => {
    const env = await setup({ chat: pendingChat });
    await env.addAgent();
    const id = await env.start();
    const settings = await env.route('GET /agents');
    expect(settings).toMatchObject({ enableBackgroundDelegation: true, backgroundTimeoutMs: 180_000, maxBackgroundPerSession: 2, jobsAvailable: true, activeBackgroundCount: 1 });
    expect((await env.records({ status: 'running', limit: '1' })).items).toHaveLength(1);
    expect((await env.records({ status: 'completed' })).items).toHaveLength(0);
    const cancel = (jobId: string) => env.route('POST /background/:jobId/cancel', { params: { jobId } });
    expect(await cancel('missing')).toMatchObject({ ok: false, status: 404 });
    expect(await cancel(id)).toEqual({ ok: true, jobId: id, status: 'cancelled' });
    expect(await cancel(id)).toMatchObject({ ok: false, status: 409 });
    expect((await env.records()).activeCount).toBe(0);
    expect(env.effects).toHaveLength(0);
  });

  it('reports model failures without leaking upstream diagnostics in proactive messages', async () => {
    const env = await setup({ chat: () => { throw new Error('upstream secret=sk-test-private\n at internal.stack.ts:123'); } });
    await env.addAgent();
    await env.start();
    await vi.waitFor(() => expect(env.effects).toHaveLength(1));
    expect((await env.records()).items[0]?.status).toBe('failed');
    expect(JSON.stringify(env.effects)).not.toContain('sk-test-private');
    expect(JSON.stringify(env.effects)).not.toContain('internal.stack');
  });

  it('times out with the jobs signal and reports a bounded failure', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const env = await setup({ config: { backgroundTimeoutMs: 15_000 }, chat: (req) => { signal = req.signal; return pendingChat(req); } });
    await env.addAgent();
    const id = await env.start();
    await vi.advanceTimersByTimeAsync(15_001);
    expect(signal?.aborted).toBe(true);
    expect(env.ctx.jobs.get(id)?.status).toBe('killed');
    expect(env.effects).toHaveLength(1);
    expect(JSON.stringify(env.effects)).toMatch(/超时/);
    expect(['failed', 'interrupted']).toContain((await env.records()).items[0]?.status);
  });

  it('includes FIFO wait time in the background deadline and removes expired queued work', async () => {
    vi.useFakeTimers();
    const first = deferred<ChatResult>();
    const env = await setup({ config: { maxConcurrentPerSession: 1, timeoutMs: 60_000, backgroundTimeoutMs: 15_000 }, chat: (req) =>
      String(req.messages[0]?.content) === 'foreground' ? first.promise : { text: '不应启动' },
    });
    await env.addAgent();
    const foreground = env.ctx.pipeline.invokeTool('delegate_helper', { task: 'foreground' }, event());
    await vi.advanceTimersByTimeAsync(0);
    expect(env.calls).toHaveLength(1);
    const id = await env.start({ task: 'expired while queued' });
    await vi.advanceTimersByTimeAsync(15_001);
    expect(env.ctx.jobs.get(id)?.status).toBe('killed');
    expect(env.calls).toHaveLength(1);
    first.resolve({ text: '前台完成' });
    await foreground;
    await vi.advanceTimersByTimeAsync(0);
    expect(env.calls).toHaveLength(1);
    expect(env.effects).toHaveLength(1);
  });

  it('aborts running and queued work and unregisters tools on unload', async () => {
    const seen: AbortSignal[] = [];
    const env = await setup({ config: { maxConcurrentPerSession: 1 }, chat: (req) => { seen.push(req.signal!); return pendingChat(req); } });
    await env.addAgent();
    await env.start();
    await env.start({ task: 'waiting' });
    expect(seen).toHaveLength(1);
    await env.scope.dispose();
    expect(seen[0]?.aborted).toBe(true);
    expect(env.ctx.jobs.list().every((job) => job.status !== 'running')).toBe(true);
    expect(env.ctx.pipeline.listTools().some((tool) => ['dispatch_background_task', 'bg_tasks_list', 'bg_task_cancel'].includes(tool.name))).toBe(false);
    expect(env.effects).toHaveLength(0);
  });

  it('recovers queued and running persisted records as interrupted and retains completed records', async () => {
    const seed = ['queued', 'running', 'completed'].map((status, index) => ({
      jobId: `old-${status}`, agentId: 'helper', agentName: '助手', label: status, taskPreview: '旧任务',
      ownerSessionId: 'group:100', ownerScopeKey: 'qq:group:100', ownerAdapterId: 'onebot', requestedBy: 'alice',
      status, startedAt: 1000 + index, turnsUsed: 0, deliverablesCount: 0, toolLog: [],
    }));
    const env = await setup({ seed });
    const items = (await env.records()).items;
    expect(items.find((item) => item.jobId === 'old-queued')?.status).toBe('interrupted');
    expect(items.find((item) => item.jobId === 'old-running')?.status).toBe('interrupted');
    expect(items.find((item) => item.jobId === 'old-completed')?.status).toBe('completed');
    const persisted = JSON.parse(fs.readFileSync(path.join(env.dir, 'background-tasks.json'), 'utf8')) as BackgroundRecord[];
    expect(persisted.filter((item) => item.status === 'interrupted')).toHaveLength(2);
    expect(env.effects).toHaveLength(0);
  });
});
