import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, vi, onTestFinished } from 'vitest';
import { Context, type ToolCompletion, type UnifiedMessageEvent } from '../../src/contracts.ts';
import { createKernel } from '../../src/kernel.ts';
import { defaultRuntimeProfile } from '../../src/runtime-profile.ts';
import * as cron from '../../plugins/ext-cron/index.ts';
import * as router from '../../src/plugins/llm-router/index.ts';
import { createTurnRoute, routeObserver } from '../../src/engine/turn-route.ts';
import { controlClassifier, matchesGroupControl, requiresChatWakePrefix } from '../../src/engine/turn-controls.ts';
import { checkReminderText, createReminderCheck } from '../../src/engine/reminder-check.ts';
import { beginActionTurn, runActionCall } from '../../src/engine/action-receipts.ts';
import { impulseFromEvent } from '../../src/engine/scope.ts';
import { snapshotToolEvent } from '../../src/engine/persona-resolve.ts';
import { createLiveHarness, groupEvent, privateEvent, webchatEvent } from './live-harness.ts';

const question = '核对上次提醒';
const owner = (text: string, extra: Partial<UnifiedMessageEvent> = {}) => privateEvent({ botUid: '98765', text, ...extra });
async function boot() {
  const h = await createLiveHarness();
  onTestFinished(() => h.close());
  h.ctx.provide('webui', { registerPage: () => () => {}, registerRoute: () => () => {} } as never);
  const gate = { accountId: '98765', ready: true, signal: new AbortController().signal };
  h.ctx.on('platform/delivery-gate', id => id === 'onebot' ? gate : undefined);
  const plugin = await h.ctx.plugin(cron, { tickIntervalMs: 60000 });
  const last = () => {
    const content = h.delivered.at(-1)?.content;
    return typeof content === 'string' ? content : content?.text;
  };
  const send = async (event = owner(question)) => { await h.send(event); return last(); };
  const create = async (messageId = '123') => {
    h.llm.controller.toolCallsQueue.push([{ id: 'create', name: 'schedule_task', args: { delayMinutes: 60, payload: 'private-note' } }]);
    await send(owner('一小时后提醒我取快递', { messageId }));
    expect(last()).toMatch(/已创建定时任务/);
  };
  return { ...h, gate, plugin, create, send, count: () => h.db.prepare('SELECT count(*) FROM ext_cron_jobs').pluck().get() };
}

describe('local reminder reconciliation', () => {
  it('keeps reminder inquiries local but preserves wake-prefix and group control checks', () => {
    const ctx = new Context();
    const classify = controlClassifier(ctx, Date.now);
    const event = owner(question);
    expect(checkReminderText(question)).toBe(true);
    expect(classify(event, impulseFromEvent(event), {})).toEqual({ text: question, reminder: false });
    const group = groupEvent({ text: '/chat 新话题' });
    const cfg = { chatWakePrefix: 'chat' };
    expect(requiresChatWakePrefix('group', cfg)).toBe(true);
    expect(matchesGroupControl(impulseFromEvent(group), cfg, undefined, '新话题')).toBe(true);
    expect(matchesGroupControl(impulseFromEvent(groupEvent({ text: '新话题' })), cfg, undefined, '新话题')).toBe(false);
  });

  it('checks the actual resource after a fresh reader and plugin reload, without resubmitting the write', async () => {
    const h = await boot();
    await h.create();
    const calls = h.llm.calls.length;
    const cached = h.db.prepare("SELECT key,value_json FROM plugin_cache WHERE owner='reminder-check'").all();
    expect(cached).toHaveLength(1);
    expect(JSON.stringify(cached)).not.toMatch(/private-note|快递|private:u1|98765/);
    await h.plugin.dispose();
    expect(await h.send()).toContain('无法确认');
    await h.ctx.plugin(cron, { tickIntervalMs: 60000 });
    const event = owner(question);
    const input = { event, impulse: impulseFromEvent(event), signal: new AbortController().signal,
      personaContext: { personaId: h.ctx.cognitive.personas.getDefault()!.id, memoryMode: 'shared' as const } };
    const reader = createReminderCheck(h.ctx, h.db, Date.now);
    expect(await reader.answer(input, { decidedBy: {} })).toContain('已启用');
    expect(await h.send()).toContain('不代表提醒已送达');
    expect(await h.send()).not.toMatch(/cron_|private-note|取快递/);
    h.db.prepare('UPDATE ext_cron_jobs SET enabled=0').run();
    expect(await h.send()).toContain('当前未启用');
    expect(h.llm.calls.length).toBe(calls);
    expect(h.count()).toBe(1);
    expect(JSON.stringify(h.db.prepare('SELECT impulse_json FROM turn_traces').all())).not.toContain(question);
  });

  it('does not share across accounts, actors, or permissions; revocation and boundary changes override a receipt', async () => {
    const h = await boot();
    await h.create();
    expect(await h.send(owner(question, { senderId: 'u2', sessionId: 'private:u2' }))).toContain('无法确认');
    h.gate.ready = false;
    expect(await h.send()).toContain('无法确认');
    h.gate.ready = true;
    h.gate.accountId = '777';
    expect(await h.send(owner(question, { botUid: '777' }))).toContain('无法确认');
    h.gate.accountId = '98765';
    const off = h.ctx.on('tools/pre-execute', tool => tool.toolName === 'list_tasks' ? { kind: 'deny', reason: 'blocked' } : undefined);
    expect(await h.send()).toContain('无法确认');
    off();
    expect(await h.send()).toContain('已启用');
    await h.send(owner('/新话题'));
    expect(await h.send()).toContain('无法确认');
    await h.send(owner('/恢复上下文'));
    expect(await h.send()).toContain('已启用');
    expect(h.ingress.invalidateSource!({ scopeKey: 'qq:private:u1', platform: 'onebot', kind: 'recall', messageId: '123', senderId: 'u1' })).toBe(true);
    expect(await h.send()).toContain('无法确认');
    expect(h.count()).toBe(1);
  });

  it('leaves no confirmed pointer for interrupted or post-blocked writes and never reuses an older success', async () => {
    const h = await boot();
    await h.create();
    let seen = false;
    h.ctx.on('tools/post-execute', tool => {
      if (tool.toolName === 'schedule_task') {
        const mark = h.db.prepare("SELECT value_json FROM plugin_cache WHERE owner='reminder-check'").pluck().get();
        seen = Boolean(mark) && !String(mark).includes('jobId');
        return { kind: 'block' as const, feedback: '结果受限' };
      }
    });
    h.llm.controller.toolCallsQueue.push([{ id: 'b', name: 'schedule_task', args: { payload: 'b', delayMinutes: 10 } }]);
    await h.send(owner('十分钟后提醒我读书'));
    expect(seen).toBe(true);
    expect(await h.send()).toContain('无法确认');
    expect(h.count()).toBe(2);
  });

  it('supersedes old evidence even if the new reminder came from an unrecorded clarification', async () => {
    const h = await boot();
    await h.create();
    expect(await h.send()).toContain('已启用');
    await h.send(owner('明天提醒我开会'));
    expect(await h.send(owner('早上八点'))).toContain('已创建');
    expect(h.count()).toBe(2);
    expect(await h.send()).toContain('无法确认');
  });

  it.each(['block', 'throw', 'guard'] as const)('does not trust status text after a %s policy restriction', async mode => {
    const h = await boot();
    await h.create();
    let blocked = false;
    h.ctx.on('tools/guard', exec => {
      if (blocked && exec.toolName === 'list_tasks') return { deny: 'revoked' };
    });
    h.ctx.on('tools/pre-execute', exec => {
      if (mode === 'guard' && exec.toolName === 'list_tasks') blocked = true;
      return undefined;
    });
    h.ctx.on('tools/post-execute', exec => {
      if (exec.toolName !== 'list_tasks') return;
      if (mode === 'throw') throw new Error('denied');
      if (mode === 'block') return { kind: 'block', feedback: 'enabled' };
    });
    expect(await h.send()).toContain('无法确认');
    expect(h.count()).toBe(1);
  });

  it('cancels an in-flight check when the owning scheduler disappears', async () => {
    const h = await boot();
    await h.create();
    const entered = Promise.withResolvers<AbortSignal>();
    h.ctx.on('tools/pre-execute', async exec => {
      if (exec.toolName !== 'list_tasks') return;
      entered.resolve(exec.signal!);
      await new Promise<void>(resolve => exec.signal!.addEventListener('abort', () => resolve(), { once: true }));
      return undefined;
    });
    const reading = h.send();
    const signal = await entered.promise;
    await h.plugin.dispose();
    expect(signal.aborted).toBe(true);
    expect(await reading).toContain('无法确认');
  });

  it('does not disclose a resource after the exact 15 minute deadline', async () => {
    const h = await boot();
    await h.create();
    const mark = JSON.parse(String(h.db.prepare("SELECT value_json FROM plugin_cache WHERE owner='reminder-check'").pluck().get()));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(mark.at + 900_000);
    try { expect(await h.send()).toContain('无法确认'); }
    finally { clock.mockRestore(); }
  });

  it('checks a prior create after reopening SQLite with a new kernel and rejects a reused task ID', async () => {
    const h = await boot();
    await h.create();
    await h.runner.shutdown();
    h.access.stop();
    await h.ctx.root.fiber.dispose();
    expect(h.db.open).toBe(false);
    const dataDir = `${h.root}/data`;
    const runtimeProfile = defaultRuntimeProfile({ dataDir, enableProactive: false, cacheMaxMb: () => 0,
      webuiConfig: { rootDir: h.root, dataDir, listen: false, password: 'isolated-kernel-check' } })
      .filter(entry => entry.plugin.name !== 'adapter-lifecycle');
    const ctx = await createKernel({ rootDir: h.root, runtimeProfile, registerSignalHandlers: false, loadUserPlugins: false });
    try {
      const replies: string[] = [];
      ctx.on('platform/delivery-gate', id => id === 'onebot' ? h.gate : undefined);
      ctx.platform.registerAdapter({ id: 'onebot', network: 'qq', selfId: h.gate.accountId,
        capabilities: { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false, actions: [] },
        async send(_target, content) { replies.push(typeof content === 'string' ? content : content.text ?? ''); } });
      await ctx.plugin(cron, { tickIntervalMs: 60000 });
      const chat = vi.spyOn(ctx.llm, 'chat').mockRejectedValue(new Error('unexpected model'));
      await ctx.ingress.submit(owner(question));
      expect(replies.at(-1)).toContain('已启用');
      ctx.storage.db.prepare('UPDATE ext_cron_jobs SET created_at=created_at-1000').run();
      await ctx.ingress.submit(owner(question));
      expect(replies.at(-1)).toContain('无法确认');
      expect(chat).not.toHaveBeenCalled();
      expect(ctx.storage.db.prepare('SELECT count(*) FROM ext_cron_jobs').pluck().get()).toBe(1);
    } finally { await ctx.root.fiber.dispose(); }
  });
});

describe('per-request diagnostics', () => {
  it('separates proposal, denial, execution and an audited business result without leaking into global stats', async () => {
    const h = await boot();
    const stats: ToolCompletion[] = [];
    const settled = vi.fn();
    h.ctx.on('tools/settled', value => { stats.push(value); });
    const event = webchatEvent({ humanInput: true, onToolSettled: settled });
    h.ctx.pipeline.registerTool({ name: 'guarded', adminOnly: true, description: 'guarded', parameters: {}, execute: async () => 'x' });
    await expect(h.ctx.pipeline.invokeTool('guarded', {}, event)).rejects.toThrow();
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'denied', executed: false }));
    h.ctx.pipeline.registerTool({ name: 'receipt', description: 'receipt', action: { kind: 'test' }, parameters: {},
      execute: async (_args, call) => { call.reportAction?.({ status: 'rejected', summary: 'not-for-display' }); return 'sensitive'; } });
    const finish = beginActionTurn(event, 'x');
    try { await runActionCall(event, 'receipt', 'real', () => h.ctx.pipeline.invokeTool('receipt', { private: 10 }, event)); }
    finally { finish(); }
    expect(settled).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'success', executed: true, actionStatus: 'rejected' }));
    expect(JSON.stringify(settled.mock.calls)).not.toMatch(/private|not-for-display|sensitive/);
    expect(stats).toHaveLength(2);
    expect(JSON.stringify(stats)).not.toMatch(/executed|actionStatus|webchat/);
    await h.ctx.pipeline.invokeTool('receipt', {}, snapshotToolEvent(event).event);
    expect(settled).toHaveBeenCalledTimes(2);
  });

  it('records the real provider fallback even without usage, and never sends observer data on the wire', async () => {
    const ctx = new Context();
    onTestFinished(() => ctx.root.fiber.dispose());
    const bodies: string[] = [];
    await ctx.plugin(router, { retryCount: 0, retryBaseDelayMs: 0, fetchImpl: async (_input, init) => {
      bodies.push(String(init?.body));
      return bodies.length === 1 ? new Response('private-upstream-content', { status: 503 })
        : Response.json({ choices: [{ message: { role: 'assistant', content: 'yes' }, finish_reason: 'stop' }] });
    }, endpointsConfig: { endpoints: [{ id: 'fixture', protocol: 'openai', baseUrl: 'https://example.invalid' }],
      roles: { chat: { primary: 'fixture/first', fallback: 'fixture/second' } } } });
    const route = createTurnRoute();
    route.persona('session');
    const request = { task: 'chat' as const, sessionId: 's', messages: [{ role: 'user' as const, content: 'hi' }] };
    const result = await route.chat(ctx.llm, request, { decidedBy: {} }, false);
    expect(result.text).toBe('yes');
    expect(routeObserver(request)).toBeUndefined();
    expect(bodies.join('')).not.toMatch(/planned|personaSource|observer/);
    const value = route.snapshot();
    expect(value).toMatchObject({ personaSource: 'session', planned: 'fixture/first', actual: 'fixture/second', attempts: 2,
      failures: [{ model: 'fixture/first', cause: 'SERVER' }] });
    const component = '../../web/src/views/cognitive/ModelRoute.tsx';
    const { ModelRoute } = await import(component);
    const text = renderToStaticMarkup(createElement(ModelRoute, { value }));
    expect(text).toContain('改用：fixture/second');
    expect(text).toContain('上游异常');
    expect(text).not.toContain('private-upstream-content');
    expect(renderToStaticMarkup(createElement(ModelRoute, {}))).toBe('');
  });

  it('persists only a safe per-turn summary and leaves local controls without a model route', async () => {
    const h = await boot();
    h.ctx.pipeline.registerTurnRule({ id: 'provider-secret', resolve: () => ({ model: { uid: 'ep/sk-not-for-storage' } }) });
    await h.send(owner('随便聊几句'));
    const last = () => JSON.parse(String(h.db.prepare('SELECT parameters_json FROM turn_traces ORDER BY rowid DESC LIMIT 1').pluck().get()));
    expect(last().modelRoute).toMatchObject({ actual: 'fake/chat', modelSource: 'rule', requested: expect.stringMatching(/^model#/) });
    expect(JSON.stringify(last().modelRoute)).not.toMatch(/sk-not-for-storage|provider-secret/);
    await h.send();
    expect(last().modelRoute).toBeUndefined();
  });
});
