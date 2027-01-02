import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ChatRequest, ChatResult } from '../../src/contracts.ts';
import { markTransportInput, transportCanSteer } from '../../src/engine/transport-steer.ts';
import type { ControlledSteerScheduler } from '../../src/engine/actor.ts';
import * as onebot from '../../src/plugins/adapter-onebot/index.ts';
import type { OneBotTransportOptions } from '../../src/plugins/adapter-onebot/transport.ts';
import { createLiveHarness, privateEvent } from './live-harness.ts';

// Exercise the real adapter's frame, login, normalization, recall and send
// paths. Only the socket is replaced; no listening port or remote connection.
const wire = vi.hoisted(() => ({
  frame: (_payload: unknown): void => { throw new Error('transport not ready'); },
  messages: [] as unknown[],
}));
vi.mock('../../src/plugins/adapter-onebot/transport.ts', () => ({
  OneBotWsTransport: class {
    isOpen = true;
    options: OneBotTransportOptions;
    constructor(options: OneBotTransportOptions) { this.options = options; }
    start() {
      wire.messages = [];
      wire.frame = payload => this.options.onFrame(JSON.stringify(payload));
      this.options.onConnected();
    }
    sendJson({ action, echo, params }: { action: string; echo: string; params: unknown }) {
      if (action === 'send_private_msg' || action === 'send_group_msg') wire.messages.push(params);
      const data = action === 'get_login_info' ? { user_id: 900 } : { message_id: 100 + wire.messages.length };
      queueMicrotask(() => wire.frame({ echo, status: 'ok', retcode: 0, data }));
    }
    disconnectChangedAccount() { this.isOpen = false; this.options.onDisconnected('changed'); }
    dispose() { this.isOpen = false; return Promise.resolve(); }
  },
}));

async function setup() {
  const h = await createLiveHarness();
  onTestFinished(() => h.close());
  const started = Promise.withResolvers<ChatRequest>();
  const finish = Promise.withResolvers<ChatResult>();
  const chat = vi.spyOn(h.llm.service, 'chat').mockImplementationOnce(request => {
    request.attemptBudget!.take(); started.resolve(request); return finish.promise;
  });
  const submit = vi.spyOn(h.ingress, 'submit');
  const steer = vi.spyOn(h.ctx.actor as ControlledSteerScheduler, 'steer');
  return { ...h, submit, steer, chat, started, finish };
}

async function adapter(group = false) {
  const h = await setup();
  const plugin = await h.ctx.plugin(onebot, { mode: 'reverse', instanceId: 'steer' });
  const message = (id: number, text: string) => wire.frame({ post_type: 'message', self_id: 900, user_id: 7,
    message_id: id, message_type: group ? 'group' : 'private', sub_type: group ? 'normal' : 'friend',
    ...(group ? { group_id: 42, group_name: '示例群' } : {}),
    message: [...(group ? [{ type: 'at', data: { qq: '900' } }] : []), { type: 'text', data: { text } }],
  });
  message(1, '列十条建议');
  const request = await h.started.promise;
  const [original, signal] = h.submit.mock.calls[0]!;
  expect(signal?.aborted).toBe(false);
  expect(transportCanSteer(original)).toBe(true);
  expect(transportCanSteer({ ...original })).toBe(false);
  const main = h.submit.mock.results[0]!.value;
  return { ...h, plugin, message, request, original, signal, main };
}

describe('trusted native input generation', () => {
  it.each([false, true])('reaches real OneBot ingress and delivers one revised reply (group=%s)', async group => {
    const h = await adapter(group);
    h.llm.controller.reply = '三条建议';
    h.message(2, '改成三条');
    await h.waitFor(() => h.submit.mock.calls.length === 2);
    expect(h.submit.mock.calls[1]![1]).not.toBe(h.signal);
    await h.waitFor(() => h.request.signal!.aborted);
    h.finish.resolve({ text: '旧回答' });
    await Promise.all([h.main, h.submit.mock.results[1]!.value]);
    expect(h.signal!.aborted).toBe(false);
    expect(h.chat).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(h.chat.mock.calls[1]![0].messages.at(-1))).toMatch(/同用户追问.*改成三条/);
    expect(wire.messages).toHaveLength(1);
    expect(JSON.stringify(wire.messages)).toContain('三条建议');
    expect(transportCanSteer(h.original)).toBe(false);
    expect(h.db.prepare('SELECT count(*) FROM turn_traces').pluck().get()).toBe(1);
  });

  it.each(['recall', 'unload', 'switch', 'stop'] as const)('preserves cancellation while checking an offer: %s', async mode => {
    const h = await adapter();
    const entered = Promise.withResolvers<void>();
    const guard = Promise.withResolvers<void>();
    h.ctx.pipeline.registerGuard('pause', async () => { entered.resolve(); await guard.promise; });
    h.message(2, '改成三条');
    await entered.promise;
    if (mode === 'recall') wire.frame({ post_type: 'notice', notice_type: 'friend_recall', self_id: 900, user_id: 7, message_id: 2 });
    if (mode === 'switch') wire.frame({ post_type: 'message', message_type: 'private', self_id: 901, user_id: 7, message_id: 3, message: '切号' });
    if (mode === 'unload') await h.plugin.dispose();
    if (mode === 'stop') h.ctx.actor!.stop('qq-steer:private:7');
    guard.resolve();
    h.finish.resolve({ text: '原始答案' });
    await Promise.all([h.main, h.submit.mock.results[1]!.value]);
    expect(await h.steer.mock.results[0]!.value.consumed).toBe(false);
    expect(h.request.signal!.aborted).toBe(mode !== 'recall');
    expect(h.chat).toHaveBeenCalledTimes(1);
    expect(wire.messages).toHaveLength(mode === 'recall' ? 1 : 0);
    expect(h.db.prepare("SELECT count(*) FROM atoms WHERE message_id='2'").pluck().get()).toBe(0);
  });

  it.each(['unmarked', 'wrong signal', 'other account', 'visible'] as const)('keeps the independently cancellable fallback queue: %s', async mode => {
    const h = await setup();
    const account = new AbortController();
    const local = new AbortController();
    const original = privateEvent({ botUid: '900' });
    const offer = privateEvent({ botUid: '900', text: '改成三条' });
    markTransportInput(original, account.signal);
    original.onProgress = vi.fn();
    const main = h.runner.submit(original, undefined, account.signal);
    const request = await h.started.promise;
    if (mode === 'visible') request.onDelta!({ text: '已显示' });
    if (mode !== 'unmarked') markTransportInput(offer, mode === 'other account' ? new AbortController().signal : account.signal,
      mode === 'wrong signal' ? account.signal : local.signal);
    const second = h.runner.submit(offer, undefined, local.signal);
    expect(h.ctx.actor!.pending('qq:private:u1')).toBe(1);
    local.abort();
    expect((await second).status).toBe('aborted');
    h.finish.resolve({ text: '原始答案' });
    expect((await main).outcome).toBe('committed');
    expect(request.signal!.aborted).toBe(false);
    expect(h.chat).toHaveBeenCalledTimes(1);
  });

  it.each(['both', 'only first', 'only second', 'copied', 'callback'] as const)(
    'never infers trust from a shared upstream signal: %s', async mode => {
      const h = await setup();
      const { signal } = new AbortController();
      const original = privateEvent({ botUid: '900' });
      const offer = privateEvent({ botUid: '900', text: '改成三条' });
      if (mode !== 'only second') markTransportInput(original, signal);
      if (mode !== 'only first') markTransportInput(offer, signal);
      const first = h.runner.submit(original, undefined, signal);
      const request = await h.started.promise;
      const callback = vi.fn();
      const second = h.runner.submit(mode === 'copied' ? { ...offer } : offer, undefined, signal,
        mode === 'callback' ? callback : undefined);
      if (mode !== 'both') {
        expect(h.ctx.actor!.pending('qq:private:u1')).toBe(1);
        h.finish.resolve({ text: '原始答案' });
      }
      await Promise.all([first, second]);
      expect(request.signal!.aborted).toBe(mode === 'both');
      expect(callback).toHaveBeenCalledTimes(mode === 'callback' ? 1 : 0);
      expect(h.delivered).toHaveLength(mode === 'both' ? 1 : 2);
    });

  it('retains the individual signal after incorporation until the containing turn exits', async () => {
    const h = await setup();
    const account = new AbortController();
    const local = new AbortController();
    const original = privateEvent({ botUid: '900' });
    const offer = privateEvent({ botUid: '900', text: '改成三条' });
    markTransportInput(original, account.signal);
    markTransportInput(offer, account.signal, local.signal);
    const main = h.runner.submit(original, undefined, account.signal);
    await h.started.promise;
    const replacement = Promise.withResolvers<ChatRequest>();
    h.chat.mockImplementationOnce(request => { replacement.resolve(request); return h.finish.promise; });
    await h.runner.submit(offer, undefined, local.signal);
    const next = await replacement.promise;
    local.abort();
    h.finish.resolve({ text: '晚到回答' });
    expect((await main).outcome).toBe('aborted');
    expect(next.signal!.aborted).toBe(true);
    expect(h.delivered).toHaveLength(0);
  });
});
