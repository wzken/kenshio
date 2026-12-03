import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type UnifiedMessageEvent } from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import { createLiveHarness, groupEvent, type LiveHarness } from './live-harness.ts';

const disposers: Array<() => Promise<void>> = [];
const harnesses: LiveHarness[] = [];

async function setup(): Promise<Context> {
  const ctx = new Context();
  await ctx.plugin(pipelinePlugin, {});
  disposers.push(() => ctx.root.fiber.dispose());
  return ctx;
}

function makeEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'webchat',
    chatType: 'private',
    sessionId: 's1',
    senderId: 'u1',
    senderName: 'Tester',
    isAtBot: true,
    isReplyToBot: false,
    text: 'next',
    reply: async () => {},
    ...overrides,
  };
}

afterEach(async () => {
  vi.useRealTimers();
  while (harnesses.length) await harnesses.pop()!.close();
  while (disposers.length) await disposers.pop()!();
});

describe('PipelineService.waitNextReply', () => {
  it('consumes a matching message and resolves with the exact event', async () => {
    const ctx = await setup();
    const pending = ctx.pipeline.waitNextReply({
      sessionId: 's1',
      senderId: 'u1',
      timeoutMs: 5000,
    });
    const event = makeEvent();
    expect(ctx.pipeline.consumePendingWaiter?.(event)).toBe(true);
    await expect(pending).resolves.toBe(event);
    expect(ctx.pipeline.consumePendingWaiter?.(makeEvent())).toBe(false);
  });

  it('supports wildcard sender waiters, filters and default cancel words', async () => {
    const ctx = await setup();
    const filtered = ctx.pipeline.waitNextReply({
      sessionId: 's1',
      timeoutMs: 5000,
      filter: (event) => event.text === 'yes',
    });
    expect(ctx.pipeline.consumePendingWaiter?.(makeEvent({ text: 'no', senderId: 'other' }))).toBe(false);
    const accepted = makeEvent({ text: 'yes', senderId: 'other' });
    expect(ctx.pipeline.consumePendingWaiter?.(accepted)).toBe(true);
    await expect(filtered).resolves.toBe(accepted);

    const cancelled = ctx.pipeline.waitNextReply({
      sessionId: 's1',
      timeoutMs: 5000,
    });
    expect(ctx.pipeline.consumePendingWaiter?.(makeEvent({ text: '取消' }))).toBe(true);
    await expect(cancelled).resolves.toBeNull();
  });

  it('settles an older waiter with null when the same session/sender registers again', async () => {
    const ctx = await setup();
    const first = ctx.pipeline.waitNextReply({ sessionId: 's1', senderId: 'u1', timeoutMs: 5000 });
    const second = ctx.pipeline.waitNextReply({ sessionId: 's1', senderId: 'u1', timeoutMs: 5000 });
    await expect(first).resolves.toBeNull();
    const event = makeEvent();
    expect(ctx.pipeline.consumePendingWaiter?.(event)).toBe(true);
    await expect(second).resolves.toBe(event);
  });

  it('cleans timers on signal abort, session reset and plugin unload', async () => {
    const ctx = await setup();

    const controller = new AbortController();
    const aborted = ctx.pipeline.waitNextReply({
      sessionId: 'abort',
      signal: controller.signal,
      timeoutMs: 5000,
    });
    controller.abort();
    await expect(aborted).resolves.toBeNull();

    const reset = ctx.pipeline.waitNextReply({ sessionId: 'reset', timeoutMs: 5000 });
    ctx.pipeline.newConversation('reset');
    await expect(reset).resolves.toBeNull();

    const unloadCtx = new Context();
    const scope = await unloadCtx.plugin(pipelinePlugin, {});
    disposers.push(() => unloadCtx.root.fiber.dispose());
    const unloaded = unloadCtx.pipeline.waitNextReply({ sessionId: 'unload', timeoutMs: 5000 });
    await scope.dispose();
    await expect(unloaded).resolves.toBeNull();
  });

  it('clamps timeout values below the minimum to one second', async () => {
    vi.useFakeTimers();
    const ctx = await setup();
    const pending = ctx.pipeline.waitNextReply({ sessionId: 's1', timeoutMs: 1 });
    let settled: UnifiedMessageEvent | null | undefined;
    void pending.then((value) => {
      settled = value;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBeNull();
  });

  it('consumes after SafetyGate and prevents the LLM turn from running', async () => {
    const harness = await createLiveHarness({ registerWebchatAdapter: false });
    harnesses.push(harness);
    const pending = harness.ctx.pipeline.waitNextReply({
      sessionId: 'group:100',
      senderId: 'u1',
      timeoutMs: 5000,
    });
    await harness.send(groupEvent({ text: '2', isAtBot: true }));
    const received = await pending;
    expect(received?.text).toBe('2');
    expect(harness.llm.calls).toHaveLength(0);
  });

  it('never consumes a message blocked by SafetyGate', async () => {
    const harness = await createLiveHarness({
      blockedWords: ['badword'],
      registerWebchatAdapter: false,
    });
    harnesses.push(harness);
    const controller = new AbortController();
    const pending = harness.ctx.pipeline.waitNextReply({
      sessionId: 'group:100',
      senderId: 'u1',
      signal: controller.signal,
      timeoutMs: 5000,
    });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await harness.send(groupEvent({ text: 'badword', isAtBot: true }));
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(harness.llm.calls).toHaveLength(0);
    controller.abort();
    await expect(pending).resolves.toBeNull();
  });
});
