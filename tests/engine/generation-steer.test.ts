import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ChatRequest, ChatResult, UnifiedMessageEvent } from '../../src/contracts.ts';
import { createActorScheduler, type ControlledSteerScheduler } from '../../src/engine/actor.ts';
import { GenerationSteer } from '../../src/engine/generation-steer.ts';
import { createTurnSteering } from '../../src/engine/turn-steer.ts';
import { impulseFromEvent } from '../../src/engine/scope.ts';
import { classifyLlmError } from '../../src/plugins/llm-router/routing.ts';
import { createLiveHarness, groupEvent, type DeliveredMessage, type LiveHarnessOptions } from './live-harness.ts';

const scopeKey = 'qq:group:100';
const textOf = ({ content }: DeliveredMessage) => typeof content === 'string' ? content : content.text;
const amend = (extra: Partial<UnifiedMessageEvent> = {}) => groupEvent({
  text: '改成三条', messageId: 'refine', threadId: 'topic', ...extra,
});

async function start(options: LiveHarnessOptions = {}, original: Partial<UnifiedMessageEvent> = {}) {
  const h = await createLiveHarness(options);
  onTestFinished(() => h.close());
  const started = Promise.withResolvers<ChatRequest>();
  const old = Promise.withResolvers<ChatResult>();
  const chat = vi.spyOn(h.llm.service, 'chat').mockImplementationOnce(request => {
    request.attemptBudget!.take();
    started.resolve(request);
    return old.promise; // Does not cooperate with abort, including late frames.
  });
  const steer = vi.spyOn(h.ctx.actor as ControlledSteerScheduler, 'steer');
  const progress = vi.fn();
  const main = h.runner.submit(groupEvent({ messageId: 'first', threadId: 'topic', text: '列十条建议',
    onProgress: progress, ...original }));
  const request = await started.promise;
  return { ...h, chat, steer, progress, main, request, old };
}

describe('pre-tool steering', () => {
  it('keeps the newer registration when an older subturn exits and fences visible requests', async () => {
    const h = await createLiveHarness();
    onTestFinished(() => h.close());
    const actor = createActorScheduler();
    onTestFinished(() => actor.shutdown());
    const steering = createTurnSteering({ actor, ctx: h.ctx, db: h.db, pipeline: h.ctx.pipeline, governance: h.ctx.governance,
      now: Date.now, pending: new Map(), isAdmin: () => false, managed: () => false, candidate: () => false,
      counters: () => undefined, allowed: () => false, enqueue: () => { throw new Error('unexpected enqueue'); } });
    const old = new AbortController();
    const current = new AbortController();
    const generation = new GenerationSteer(() => {});
    const event = amend();
    const lead = { id: 'primary', actorUid: event.senderId, scopeKey, impulse: impulseFromEvent(event) } as const;
    const turn = { lead, event, platformScopeKey: scopeKey, threadId: 'topic', managed: false,
      enabled: true, generation, stillCurrent: () => true, owner: { personaId: 'main', memoryMode: 'shared' } } as const;
    steering.enter(scopeKey, { ...turn, ids: [], interrupt: old });
    steering.enter(scopeKey, { ...turn, ids: [], interrupt: current });
    steering.leave(scopeKey, old);
    steering.invalidate(scopeKey, 'other');
    expect(current.signal.aborted).toBe(false);
    const request = generation.chat(h.llm.service, { task: 'chat', sessionId: 'group:100', messages: [], signal: current.signal },
      Infinity, () => true, vi.fn());
    expect(generation.canCommit()).toBe(true);
    generation.presented();
    expect(generation.canCommit()).toBe(false);
    steering.invalidate(scopeKey, 'topic');
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    expect(old.signal.aborted).toBe(false);
  });

  it.each([['100', '200'], ['100', undefined], [undefined, '100']] as const)(
    'never steers across bot identities %s → %s', async (original, next) => {
      const h = await start({}, { botUid: original });
      const second = h.runner.submit(amend({ botUid: next }));
      h.old.resolve({ text: '原始答案' });
      await Promise.all([h.main, second]);
      expect(h.steer).not.toHaveBeenCalled();
      expect(h.request.signal!.aborted).toBe(false);
      expect(h.delivered.map(textOf)).toEqual(['原始答案', h.llm.controller.reply]);
    });

  it.each(['unknown', 'throw', 'deny-then-allow', 'revoked'] as const)('fails closed on %s admission without charging twice', async mode => {
    const h = await start({ governance: {} }, { botUid: '100' });
    const guards = vi.spyOn(h.ctx.pipeline, 'runGuards');
    const permission = vi.spyOn(h.ctx.governance as Required<typeof h.ctx.governance>, 'permitsPendingAction').mockReturnValue(true);
    if (mode === 'unknown') Object.defineProperty(h.ctx.governance, 'permitsPendingAction', { value: undefined, configurable: true });
    if (mode === 'throw') permission.mockImplementationOnce(() => { throw new Error('unknown'); });
    if (mode === 'deny-then-allow') permission.mockReturnValueOnce(false);
    if (mode === 'revoked') permission.mockReturnValueOnce(true).mockReturnValue(false);
    const second = h.runner.submit(amend({ botUid: '100' }));
    h.old.resolve({ text: '原始答案' });
    const [main, extra] = await Promise.all([h.main, second]);
    expect(main.outcome).toBe('committed');
    expect(extra.outcome).toBe('blocked');
    expect(await h.steer.mock.results[0]!.value.consumed).toBe(false);
    expect(guards).toHaveBeenCalledTimes(mode === 'revoked' ? 1 : 0);
    expect(h.ctx.governance.counters({ sessionId: 'group:100', scopeKey, now: Date.now() }).sentThisMinute)
      .toBe(mode === 'revoked' ? 2 : 1);
    expect(h.delivered.map(textOf)).toEqual(['原始答案']);
  });

  it('interrupts only the hidden generation, keeps the prefix and budget, and associates both sources once', async () => {
    const h = await start({ runnerConfig: { displayReasoningText: true }, governance: { defaultRateLimitPerMin: 2 } });
    const run = vi.spyOn(h.ctx.pipeline, 'runTool').mockResolvedValue('not allowed');
    h.request.onDelta!({ reasoning: '旧推理' }); // held by runner review, not visible
    const guards = vi.spyOn(h.ctx.pipeline, 'runGuards');
    h.chat.mockImplementationOnce(async request => {
      request.attemptBudget!.take();
      h.request.onDelta!({ reasoning: '过期推理', text: '过期正文' });
      h.old.resolve({ text: '旧答案', toolCalls: [{ name: h.request.tools![0]!.name, id: 'old', args: {} }] });
      request.onDelta!({ reasoning: '新推理' });
      return { text: '三条建议' };
    });
    const [main, second] = await Promise.all([h.main, h.runner.submit(amend())]);
    expect(main.outcome).toBe('committed');
    expect(second.status).toBe('completed');
    expect(await h.steer.mock.results[0]!.value.consumed).toBe(true);
    expect(h.chat).toHaveBeenCalledTimes(2);
    const next = h.chat.mock.calls[1]![0];
    expect(h.request.signal!.aborted).toBe(true);
    expect(classifyLlmError(h.request.signal!.reason, { signal: h.request.signal })).toMatchObject({ code: 'ABORTED', disposition: 'stop' });
    expect(next.signal!.aborted).toBe(false);
    expect(next.attemptBudget).toBe(h.request.attemptBudget);
    expect(next.systemPrompt).toBe(h.request.systemPrompt);
    expect(next.tools).toEqual(h.request.tools);
    expect(next.messages).toEqual([...h.request.messages, { role: 'user', content: '[同用户追问] "改成三条"' }]);
    expect(JSON.stringify(h.request.messages)).not.toContain('改成三条');
    expect(h.progress.mock.calls).toEqual([[{ kind: 'reasoning', text: '新推理' }]]);
    expect(run).not.toHaveBeenCalled();
    expect(guards).toHaveBeenCalledTimes(1);
    expect(h.ctx.governance.counters({ sessionId: 'group:100', scopeKey, now: Date.now() }).sentThisMinute).toBe(2);
    expect(h.delivered.map(textOf)).toEqual(['三条建议']);
    expect(h.db.prepare('SELECT count(*) FROM turn_traces').pluck().get()).toBe(1);
    expect(h.db.prepare(`SELECT json_extract(meta,'$.sourceImpulseIds') FROM atoms WHERE author_id IS NULL`).pluck().get())
      .toBe(JSON.stringify([...main.ids, ...second.ids]));
  });

  it('limits held previews, expires a stuck guard and ignores its late success', async () => {
    const h = await start();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<undefined>();
    vi.spyOn(h.ctx.pipeline, 'runGuards').mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const second = h.runner.submit(amend());
      await entered.promise;
      for (let i = 0; i < 257; i++) h.request.onDelta!({ text: '等候中的帧' });
      h.old.resolve({ text: '原始答案' });
      await vi.advanceTimersByTimeAsync(4_000);
      expect((await second).outcome).toBe('blocked');
      release.resolve(undefined);
      expect((await h.main).outcome).toBe('committed');
      expect(h.request.signal!.aborted).toBe(false);
      expect(h.progress).not.toHaveBeenCalled();
      expect(h.delivered.map(textOf)).toEqual(['原始答案']);
      expect(h.db.prepare("SELECT count(*) FROM atoms WHERE message_id='refine'").pluck().get()).toBe(0);
    } finally { release.resolve(undefined); vi.useRealTimers(); }
  });

  it('revokes already-injected evidence without replaying the original question', async () => {
    const h = await start();
    const next = Promise.withResolvers<ChatRequest>();
    const finish = Promise.withResolvers<ChatResult>();
    h.chat.mockImplementationOnce(request => { next.resolve(request); return finish.promise; });
    await h.runner.submit(amend());
    const request = await next.promise;
    expect(h.runner.invalidateSource!({ kind: 'recall', scopeKey, platform: 'onebot', threadId: 'topic',
      senderId: 'u1', messageId: 'refine' })).toBe(true);
    expect(request.signal!.aborted).toBe(true);
    request.onDelta!({ text: '不应发送' });
    finish.resolve({ text: '不应发送' });
    expect((await h.main).outcome).toBe('aborted');
    expect(h.delivered).toHaveLength(0);
    expect(h.progress).not.toHaveBeenCalled();
    expect(h.chat).toHaveBeenCalledTimes(2);
    expect(h.db.prepare("SELECT json_extract(meta,'$.modelUse') FROM atoms WHERE message_id='refine'").pluck().get()).toBe('recalled');
  });

  it.each(['deny', 'recall', 'policy', 'identity', 'allow'] as const)('arbitrates a completion and pending guard: %s', async phase => {
    const h = await start({ governance: {} });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const guard = vi.fn(async (event: UnifiedMessageEvent) => {
      entered.resolve();
      await release.promise;
      if (phase === 'identity') event.senderId = 'other';
      if (phase === 'deny') return false;
    });
    h.ctx.pipeline.registerGuard('check-refinement', guard);
    const second = h.runner.submit(amend());
    await entered.promise;
    h.request.onDelta!({ text: '原始答案' });
    h.old.resolve({ text: '原始答案' });
    if (phase === 'policy') h.ctx.governance.upsertRule({ sessionId: 'group:100', mode: 'deny', enabled: true });
    if (phase === 'recall') expect(h.runner.invalidateSource!({ kind: 'recall', scopeKey, platform: 'onebot',
      threadId: 'topic', senderId: 'u1', messageId: 'refine' })).toBe(true);
    expect(h.progress).not.toHaveBeenCalled();
    expect(h.request.signal!.aborted).toBe(false);
    release.resolve();
    const [main, extra] = await Promise.all([h.main, second]);
    expect(main.outcome).toBe('committed');
    expect(guard).toHaveBeenCalledTimes(1);
    expect(h.ctx.governance.counters({ sessionId: 'group:100', scopeKey, now: Date.now() }).sentThisMinute).toBe(2);
    expect(await h.steer.mock.results[0]!.value.consumed).toBe(phase === 'allow');
    expect(h.request.signal!.aborted).toBe(phase === 'allow');
    if (phase === 'allow') {
      expect(h.progress).not.toHaveBeenCalled();
      expect(h.delivered.map(textOf)).toEqual([h.llm.controller.reply]);
    } else {
      expect(extra.outcome).toBe(phase === 'recall' ? 'aborted' : 'blocked');
      expect(h.chat).toHaveBeenCalledTimes(1);
      expect(h.delivered.map(textOf)).toEqual(['原始答案']);
      expect(h.db.prepare("SELECT count(*) FROM atoms WHERE message_id='refine'").pluck().get()).toBe(0);
    }
  });

  it.each(['visible', 'thread', 'admin', 'scheduled', 'control'] as const)('keeps a separate turn for %s', async phase => {
    const h = await start({ admins: ['200'] }, phase === 'scheduled'
      ? { synthetic: true, skipMemory: true, callerId: 'ext-cron' } : {});
    if (phase === 'visible') h.request.onDelta!({ text: '已对外展示' });
    const second = h.runner.submit(amend(phase === 'admin' ? { senderId: '200' }
      : phase === 'thread' ? { threadId: 'another' } : phase === 'control' ? { text: '查看本群相处方式' } : {}));
    h.old.resolve({ text: '原始答案' });
    const [main, extra] = await Promise.all([h.main, second]);
    expect(main.outcome).toBe('committed');
    expect(extra.outcome).toBeDefined();
    expect(h.request.signal!.aborted).toBe(false);
    expect(h.delivered.map(textOf)[0]).toBe('原始答案');
    expect(h.chat).toHaveBeenCalledTimes(phase === 'control' ? 1 : 2);
    expect(h.db.prepare('SELECT count(*) FROM turn_traces').pluck().get()).toBe(2);
  });

  it('coalesces a burst in order with five accepted offers, returning overflow to the actor', async () => {
    const h = await start();
    const burst = Array.from({ length: 6 }, (_, i) => h.runner.submit(amend({ text: `改成${i + 1}条`, messageId: `s${i}` })));
    await Promise.all([h.main, ...burst]);
    expect(h.chat).toHaveBeenCalledTimes(3);
    expect(h.chat.mock.calls[1]![0].messages.slice(-5).map(m => m.content)).toEqual(
      [1, 2, 3, 4, 5].map(i => `[同用户追问] "改成${i}条"`));
    expect(h.steer.mock.results[5]!.value).toMatchObject({ accepted: false, reason: 'steer_limit' });
    expect(h.delivered).toHaveLength(2);
  });

  it('does not replace the last actual attempt and does not reset the budget after a restart', async () => {
    const h = await start({ runnerConfig: { maxToolTurns: 0 } });
    for (let i = 0; i < 3; i++) h.request.attemptBudget!.take();
    const last = Promise.withResolvers<ChatRequest>();
    const finish = Promise.withResolvers<ChatResult>();
    h.chat.mockImplementationOnce(request => {
      request.attemptBudget!.take();
      last.resolve(request);
      return finish.promise;
    });
    const accepted = h.runner.submit(amend());
    const request = await last.promise;
    expect(request.attemptBudget).toBe(h.request.attemptBudget);
    const next = h.runner.submit(amend({ text: '改成一条', messageId: 'third' }));
    expect(() => request.attemptBudget!.take()).toThrow('本轮模型请求已达上限');
    finish.resolve({ text: '最后一次' });
    await Promise.all([h.main, accepted, next]);
    expect(request.signal!.aborted).toBe(false);
    expect(h.delivered.map(textOf)).toEqual(['最后一次', h.llm.controller.reply]);
  });

  it('does not give the replacement another model timeout', async () => {
    let at = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => at);
    onTestFinished(() => { clock.mockRestore(); });
    const h = await start({ runnerConfig: { llmTimeoutMs: 5_000 } });
    h.request.signal!.addEventListener('abort', () => { at += 5_001; });
    const [main] = await Promise.all([h.main, h.runner.submit(amend())]);
    expect(main.outcome).toBe('failed');
    expect(h.chat).toHaveBeenCalledTimes(1);
    expect(h.db.prepare('SELECT error FROM turn_traces').pluck().get()).toBe('timeout:5000ms');
  });

  it('does not replay a tool or replace its final generation', async () => {
    const h = await start();
    const run = vi.fn(async () => '已执行');
    const active = h.ctx.pipeline.listTools().find(tool => h.request.tools?.some(t => t.name === tool.name))!;
    vi.spyOn(h.ctx.pipeline, 'runTool').mockImplementation(run);
    const final = Promise.withResolvers<ChatRequest>();
    const finish = Promise.withResolvers<ChatResult>();
    h.chat.mockImplementationOnce(request => { final.resolve(request); return finish.promise; });
    h.old.resolve({ text: '', toolCalls: [{ id: 'local', geminiCallId: 'wire', name: active.name, args: {} }] });
    const reply = await final.promise;
    expect(reply.messages.find(m => m.role === 'assistant')?.toolCalls?.[0]).toMatchObject({ geminiCallId: 'wire' });
    const second = h.runner.submit(amend());
    finish.resolve({ text: '任务完成' });
    await Promise.all([h.main, second]);
    expect(reply.signal!.aborted).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(h.delivered).toHaveLength(2);
  });
});
