import { once } from 'node:events';
import { WebSocket } from 'ws';
import { expect, it, onTestFinished, vi } from 'vitest';
import { Context, type PlatformNoticeEvent, type UnifiedMessageEvent } from '../src/contracts.ts';
import { createEffectDispatcher } from '../src/engine/effects.ts';
import * as onebot from '../src/plugins/adapter-onebot/index.ts';
import * as jobs from '../src/plugins/jobs/index.ts';
import { createPlatformManager } from '../src/runtime/platform-manager.ts';
import { openLedgerDb } from './ledger/ledger-test-utils.ts';

async function setup() {
  const ctx = new Context();
  const db = openLedgerDb();
  const platform = createPlatformManager();
  const effects = createEffectDispatcher({ db, platform });
  const invalidateSource = vi.fn(() => true);
  const submit = vi.fn(async (_event: UnifiedMessageEvent, _signal: AbortSignal) => {});
  ctx.provide('ingress', { invalidateSource, submit });
  ctx.provide('platform', platform);
  ctx.provide('pipeline', {});
  ctx.provide('storage', { db });
  ctx.provide('effects', effects);
  onTestFinished(async () => { await ctx.root.fiber.dispose(); db.close(); });
  await ctx.plugin(jobs);
  let port = 0;
  let service!: onebot.OneBotAdapterService;
  await ctx.plugin(onebot, {
    instanceId: 'work', mode: 'reverse', reversePort: 0, requireConnection: true,
    onReverseListening(value) { port = value; }, onInstanceReady(value) { service = value; },
  });
  async function connect(acknowledge = true) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws`);
    const actions: { action: string; echo: string }[] = [];
    socket.on('message', raw => {
      const request = JSON.parse(raw.toString());
      actions.push(request);
      if (acknowledge && ['send_group_msg', 'send_private_msg'].includes(request.action)) socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data: { message_id: 3 } }));
    });
    await once(socket, 'open');
    await vi.waitFor(() => expect(actions.some(a => a.action === 'get_login_info')).toBe(true));
    const frame = async (data: unknown) => {
      socket.send(JSON.stringify(data));
      socket.ping();
      await once(socket, 'pong');
    };
    const answer = (action: string, data: unknown) => frame({ status: 'ok', retcode: 0, echo: actions.filter(a => a.action === action).at(-1)!.echo, data });
    return { socket, actions, frame, answer };
  }
  return { ctx, platform, connect, service, invalidateSource, submit, effects };
}

it('does not equate a WebSocket or version response with readiness; a verified login works without heartbeats', async () => {
  const { service, platform, connect } = await setup();
  const { answer, frame, actions } = await connect();
  const deliver = () => platform.deliver({ adapterId: 'onebot-work', scopeKey: 'qq-work:group:42', content: { text: '消息' } });
  await answer('get_version_info', { app_name: 'test bridge' });
  await frame({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: 900 });
  expect(service.status().state).toBe('connecting');
  const notSent = await deliver();
  expect(notSent.ok).toBe(false);
  expect(notSent.deliveryUnknown).toBeUndefined();
  await expect(platform.callRawAction('onebot-work', 'send_group_msg', { group_id: 42 })).rejects.toThrow('not ready');
  expect(actions.filter(a => a.action === 'send_group_msg')).toHaveLength(0);
  await answer('get_login_info', { user_id: 900 });
  expect(service.status().state).toBe('connected');
  expect((await deliver()).ok).toBe(true);
  await frame({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: false, good: true } });
  expect((await deliver()).ok).toBe(false);
  await frame({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: true, good: true } });
  expect((await deliver()).ok).toBe(false);
  await frame({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 900, status: { online: true } });
  expect((await deliver()).ok).toBe(true);
  await frame({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'disable' });
  expect(service.status().state).not.toBe('connected');
  await frame({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'enable' });
  expect(service.status().state).not.toBe('connected');
  await frame({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'enable', self_id: 900 });
  expect(service.status().state).toBe('connected');
});

it('accepts a healthy status from a bridge with neither login info nor heartbeats', async () => {
  const { service, connect } = await setup();
  const { answer, actions } = await connect();
  await answer('get_login_info', {});
  await vi.waitFor(() => expect(actions.some(a => a.action === 'get_status')).toBe(true));
  expect(service.status().state).toBe('connecting');
  await answer('get_status', { online: true });
  expect(service.status().state).toBe('connected');
});

it('retires a socket that changes QQ identities instead of keeping the previous account ready', async () => {
  const { service, connect } = await setup();
  const { socket, answer } = await connect();
  await answer('get_login_info', { user_id: 900 });
  const closed = once(socket, 'close');
  socket.send(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 901, status: { online: true } }));
  expect((await closed)[0]).toBe(4001);
  expect(service.status().state).not.toBe('connected');
});

it.each([900, 901, undefined])('binds a normal reply to its ingress account, reconnect self_id=%s', async selfId => {
  const { connect, submit, effects } = await setup();
  const first = await connect();
  await first.frame({ post_type: 'message', message_type: 'private', self_id: 900, user_id: 7, message_id: 8, message: '原账号' });
  const [event, signal] = submit.mock.calls[0]!;
  expect(event.botUid).toBe('900');
  const next = await connect();
  await next.frame({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: selfId, status: { online: true } });
  expect(signal.aborted).toBe(selfId === 901);
  const [outcome] = await effects.dispatch([{ type: 'reply.send', adapterId: event.platform, scopeKey: 'qq-work:private:7',
    content: { text: '原账号回复' }, idempotencyKey: 'reply-8' }], { signal });
  expect(outcome?.ok).toBe(selfId === 900);
  expect(next.actions.filter(a => a.action === 'send_private_msg')).toHaveLength(selfId === 900 ? 1 : 0);
});

function useProbeTimers() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
}

const heartbeat = (online: boolean) => ({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online } });

it.each(['invalid', 'rejected', 'timeout'])('checks a known login on the first online edge only, then backs off after %s', async failure => {
  useProbeTimers();
  const { ctx, connect, platform, submit } = await setup();
  const { socket, frame, actions, answer } = await connect();
  const logins = () => actions.filter(a => a.action === 'get_login_info');
  const gate = ctx.bail('platform/delivery-gate', 'onebot-work')!;
  await answer('get_login_info', { user_id: 900 });
  const ready = vi.fn();
  ctx.on('platform/delivery-ready', ready);
  await frame(heartbeat(false));
  await vi.advanceTimersByTimeAsync(9000);
  for (let i = 0; i < 9; i++) socket.send(JSON.stringify(heartbeat(true)));
  await frame(heartbeat(true));
  expect(logins()).toHaveLength(2);
  expect(gate.ready).toBe(false);
  await vi.advanceTimersByTimeAsync(1000); // The cancelled offline timer would fire here.
  if (failure === 'timeout') {
    await vi.advanceTimersByTimeAsync(4000);
    await answer('get_login_info', { user_id: 901 });
  } else if (failure === 'rejected') {
    await frame({ status: 'failed', retcode: 1404, echo: logins()[1]!.echo });
  } else {
    await answer('get_login_info', { user_id: ' ' });
  }
  await frame(heartbeat(true));
  await frame({ post_type: 'message', message_type: 'private', user_id: 7, message_id: 9, message: '未核实' });
  expect(submit).not.toHaveBeenCalled();
  await expect(platform.callRawAction('onebot-work', 'send_group_msg', { group_id: 42 })).rejects.toThrow('not ready');
  await vi.advanceTimersByTimeAsync(9999);
  await frame(heartbeat(true));
  expect(ready).not.toHaveBeenCalled();
  expect(logins()).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  await frame(heartbeat(true));
  expect(logins()).toHaveLength(3);
  await answer('get_login_info', { user_id: 900 });
  await vi.advanceTimersByTimeAsync(10_000);
  await frame(heartbeat(true));
  expect(gate.ready).toBe(true);
  expect(ready).toHaveBeenCalledOnce();
  expect(logins()).toHaveLength(3);
  expect(actions.some(a => a.action === 'get_status')).toBe(false);
});

it.each([900, 901])('requires fresh identity after going offline on the same socket, user_id=%s', async userId => {
  useProbeTimers();
  const { ctx, connect, submit } = await setup();
  const { socket, frame, actions, answer } = await connect();
  await answer('get_login_info', { user_id: 900 });
  await frame({ post_type: 'message', message_type: 'private', self_id: 900, user_id: 7, message_id: 8, message: '原账号' });
  const [, signal] = submit.mock.calls[0]!;
  const gate = ctx.bail('platform/delivery-gate', 'onebot-work')!;
  await frame({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 900, status: { online: false } });
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(actions.some(a => a.action === 'get_status')).toBe(true));
  await answer('get_status', { online: true });
  expect(gate.ready).toBe(false);
  await vi.waitFor(() => expect(actions.filter(a => a.action === 'get_login_info')).toHaveLength(2));
  await frame({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: true } });
  expect(actions.filter(a => a.action === 'get_login_info')).toHaveLength(2);
  expect(gate.ready).toBe(false);
  expect(signal.aborted).toBe(false);
  if (userId === 901) {
    const closed = once(socket, 'close');
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: actions.at(-1)!.echo, data: { user_id: userId } }));
    expect((await closed)[0]).toBe(4001);
  } else {
    await answer('get_login_info', { user_id: userId });
  }
  expect(gate.ready).toBe(userId === 900);
  expect(signal.aborted).toBe(userId !== 900);
});

async function reconnectOffline() {
  useProbeTimers();
  const env = await setup();
  const first = await env.connect();
  await first.frame({ post_type: 'message', message_type: 'private', self_id: 900, user_id: 7, message_id: 8, message: '原账号' });
  const [, signal] = env.submit.mock.calls[0]!;
  const next = await env.connect();
  const probes = (action: string) => next.actions.filter(a => a.action === action);
  await next.answer('get_login_info', {});
  await vi.waitFor(() => expect(probes('get_status')).toHaveLength(1));
  await next.answer('get_status', { online: false });
  expect(env.service.status().state).toBe('unavailable');
  const recover = async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(probes('get_status')).toHaveLength(2));
    await next.answer('get_status', { online: true });
    await vi.waitFor(() => expect(probes('get_login_info')).toHaveLength(2));
  };
  const gate = env.ctx.bail('platform/delivery-gate', 'onebot-work')!;
  const ready = vi.fn(() => gate.accountId);
  env.ctx.on('platform/delivery-ready', ready);
  return { ...env, signal, next, probes, recover, gate, ready };
}

it('supersedes a pending status query and ignores stale status and login echoes across offline edges', async () => {
  const { next, gate, ready, signal, probes } = await reconnectOffline();
  await vi.advanceTimersByTimeAsync(10_000);
  await next.frame({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'enable' });
  expect(probes('get_status')).toHaveLength(2);
  expect(probes('get_login_info')).toHaveLength(2);
  const oldEcho = probes('get_login_info')[1]!.echo;
  await next.answer('get_status', { online: false });
  await next.frame(heartbeat(true));
  expect(probes('get_login_info')).toHaveLength(2);
  next.socket.send(JSON.stringify(heartbeat(false)));
  await next.frame({ post_type: 'notice', notice_type: 'bot_status', user_id: 900, online: true });
  expect(probes('get_login_info')).toHaveLength(3);
  await next.frame({ status: 'ok', retcode: 0, echo: oldEcho, data: { user_id: 901 } });
  await next.frame(heartbeat(true));
  expect(signal.aborted).toBe(false);
  expect(gate.ready).toBe(false);
  expect(ready).not.toHaveBeenCalled();
  await next.answer('get_login_info', { user_id: 900 });
  expect(ready).toHaveBeenCalledOnce();
  expect(ready).toHaveReturnedWith('900');
  expect(probes('get_login_info')).toHaveLength(3);
});

it('keeps the replacement probe and its retry deadline when the old socket settles', async () => {
  const { connect, next, gate, ready, signal, probes } = await reconnectOffline();
  await next.frame(heartbeat(true));
  const oldEcho = probes('get_login_info')[1]!.echo;
  const replacement = await connect();
  const count = (action: string) => replacement.actions.filter(a => a.action === action).length;
  await replacement.frame({ status: 'ok', retcode: 0, echo: oldEcho, data: { user_id: 901 } });
  await replacement.frame(heartbeat(true));
  expect(count('get_login_info')).toBe(1);
  await vi.advanceTimersByTimeAsync(3000);
  await replacement.answer('get_login_info', {});
  await vi.waitFor(() => expect(count('get_status')).toBe(1));
  await replacement.answer('get_status', { online: false });
  await vi.advanceTimersByTimeAsync(9999);
  await replacement.frame({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect' });
  expect(count('get_status')).toBe(1);
  expect(gate.ready).toBe(false);
  expect(signal.aborted).toBe(false);
  expect(ready).not.toHaveBeenCalled();
  await replacement.frame(heartbeat(true));
  expect(count('get_login_info')).toBe(2);
  await replacement.answer('get_login_info', { user_id: 900 });
  expect(ready).toHaveReturnedWith('900');
});

it.each([900, 901])('verifies the recovered login before resuming a turn or waking a job, user_id=%s', async userId => {
  const { ctx, effects, next, gate, ready, recover, signal, probes } = await reconnectOffline();
  const onDelivery = vi.fn();
  const run = vi.fn(async () => '结果');
  const dispatched = vi.spyOn(effects, 'dispatch');
  ctx.jobs.start({ kind: 'async', label: '任务', ownerScopeKey: 'qq-work:group:42', ownerAdapterId: 'onebot-work',
    run, deliver: () => '结果', onDelivery });
  await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
  await recover();
  expect(gate.ready).toBe(false);
  expect(ready).not.toHaveBeenCalled();
  expect(signal.aborted).toBe(false);
  expect(onDelivery).not.toHaveBeenCalled();
  await next.answer('get_login_info', { user_id: userId });
  const same = userId === 900;
  expect(ready).toHaveReturnedWith(String(userId));
  expect(signal.aborted).toBe(!same);
  await vi.waitFor(() => expect(onDelivery).toHaveBeenCalledWith(same ? 'delivered' : 'skipped'));
  expect(probes('send_group_msg')).toHaveLength(same ? 1 : 0);
  expect(run).toHaveBeenCalledOnce();
  const [outcome] = await effects.dispatch([{ type: 'reply.send', adapterId: 'onebot-work', scopeKey: 'qq-work:private:7',
    content: { text: '原账号回复' }, idempotencyKey: 'reply-8' }], { signal });
  expect(outcome?.ok).toBe(same);
  expect(probes('send_private_msg')).toHaveLength(same ? 1 : 0);
});

it('keeps an unverified reconnect closed without looping and accepts a later identified heartbeat', async () => {
  const { next, platform, submit, gate, ready, recover, signal, probes } = await reconnectOffline();
  await recover();
  await next.answer('get_login_info', { user_id: ' ' });
  await next.frame({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: true } });
  await next.frame({ post_type: 'message', message_type: 'private', user_id: 7, message_id: 9, message: '未核实' });
  expect(submit).toHaveBeenCalledOnce();
  expect(probes('get_status')).toHaveLength(2);
  expect(probes('get_login_info')).toHaveLength(2);
  expect(signal.aborted).toBe(false);
  expect(gate.ready).toBe(false);
  expect(ready).not.toHaveBeenCalled();
  await expect(platform.callRawAction('onebot-work', 'send_group_msg', { group_id: 42 })).rejects.toThrow('not ready');
  await next.frame({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 900, status: { online: true } });
  expect(gate.ready).toBe(true);
  expect(signal.aborted).toBe(false);
  expect(ready).toHaveReturnedWith('900');
});

it('ignores a late recovery login after a newer offline heartbeat and a replaced socket', async () => {
  const { connect, next, gate, ready, recover, signal, probes } = await reconnectOffline();
  await recover();
  await next.frame({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: false } });
  await next.answer('get_login_info', { user_id: 901 });
  expect(signal.aborted).toBe(false);
  expect(gate.ready).toBe(false);
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(probes('get_status')).toHaveLength(3));
  await next.answer('get_status', { online: true });
  await vi.waitFor(() => expect(probes('get_login_info')).toHaveLength(3));
  const oldEcho = probes('get_login_info')[2]!.echo;
  const replacement = await connect();
  await replacement.frame({ status: 'ok', retcode: 0, echo: oldEcho, data: { user_id: 901 } });
  expect(ready).not.toHaveBeenCalled();
  expect(signal.aborted).toBe(false);
  await replacement.answer('get_login_info', { user_id: 900 });
  expect(ready).toHaveReturnedWith('900');
});

it('keeps a timed-out recovery closed and retries identity on the next probe, not on a stale echo', async () => {
  const { next, gate, ready, recover, signal, probes } = await reconnectOffline();
  await recover();
  await vi.advanceTimersByTimeAsync(5000);
  await next.answer('get_login_info', { user_id: 901 });
  expect(gate.ready).toBe(false);
  expect(signal.aborted).toBe(false);
  expect(ready).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(probes('get_login_info')).toHaveLength(3));
  await next.answer('get_login_info', { user_id: 900 });
  expect(ready).toHaveReturnedWith('900');
  expect(signal.aborted).toBe(false);
});

it('keeps a send already handed to the old account unknown after a socket replacement', async () => {
  const { connect, submit, effects } = await setup();
  const first = await connect(false);
  await first.frame({ post_type: 'message', message_type: 'private', self_id: 900, user_id: 7, message_id: 8, message: '原账号' });
  const [event, signal] = submit.mock.calls[0]!;
  const pending = effects.dispatch([{ type: 'reply.send', adapterId: event.platform, scopeKey: 'qq-work:private:7',
    content: { text: '已经交给平台' }, idempotencyKey: 'reply-8' }], { signal });
  await vi.waitFor(() => expect(first.actions.some(a => a.action === 'send_private_msg')).toBe(true));
  const next = await connect();
  await next.answer('get_login_info', { user_id: 901 });
  expect(await pending).toMatchObject([{ ok: false, error: 'effect_delivery_unknown' }]);
  expect(next.actions.some(a => a.action === 'send_private_msg')).toBe(false);
});

it('retries only the original job effect after the same account reconnects; stale echoes and other instances cannot wake it', async () => {
  const { ctx, connect, service, effects } = await setup();
  const first = await connect();
  await first.frame({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 900, status: { online: false } });
  await first.answer('get_login_info', { user_id: 900 });
  expect(service.status().state).toBe('unavailable');
  const dispatched = vi.spyOn(effects, 'dispatch');
  const run = vi.fn(async () => '结果');
  const onDelivery = vi.fn();
  const id = ctx.jobs.start({ kind: 'async', label: '任务', ownerScopeKey: 'qq-work:group:42', ownerAdapterId: 'onebot-work',
    ownerThreadId: '88', run, deliver: () => '结果', onDelivery });
  await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
  expect(ctx.jobs.get(id)?.status).toBe('completed');
  const second = await connect();
  ctx.emit('platform/delivery-ready', 'onebot');
  await second.frame({ status: 'ok', retcode: 0, echo: first.actions[0]!.echo, data: { user_id: 900 } });
  await new Promise(resolve => setTimeout(resolve, 350));
  expect(dispatched).toHaveBeenCalledOnce();
  expect(service.status().state).toBe('connecting');
  await second.answer('get_login_info', { user_id: 900 });
  await vi.waitFor(() => expect(onDelivery).toHaveBeenCalledWith('delivered'));
  expect(dispatched).toHaveBeenCalledTimes(2);
  expect(dispatched.mock.calls[1]![0]).toEqual(dispatched.mock.calls[0]![0]);
  expect(dispatched.mock.calls[1]![0][0]).toMatchObject({ threadId: '88', adapterId: 'onebot-work' });
  expect(second.actions.filter(a => a.action === 'send_group_msg')).toHaveLength(1);
  expect(run).toHaveBeenCalledOnce();
});

it('invalidates only real, scoped recalls by the original author, without broadcasting bridge content', async () => {
  const { ctx, connect, submit, platform, invalidateSource } = await setup();
  const { frame } = await connect();
  const events: PlatformNoticeEvent[] = [];
  const notices: unknown[] = [];
  platform.onNotice(notice => { notices.push(notice); });
  ctx.on('bot/platform-event', event => { events.push(event); });
  const raw = { post_type: 'notice', notice_type: 'group_recall', group_id: 42, message_id: -3, operator_id: 8, user_id: 7,
    raw_message: '原文', message: [{ type: 'text', data: { text: '秘密' } }], extra: { content: '隐私' } };
  await frame({ post_type: 'message', message_type: 'private', user_id: 7, message_id: 8, message: JSON.stringify(raw) });
  expect(submit).toHaveBeenCalledOnce();
  await frame({ ...raw, user_id: undefined });
  await frame({ ...raw, group_id: undefined });
  expect(invalidateSource).not.toHaveBeenCalled();
  await frame(raw);
  await frame({ ...raw, notice_type: 'friend_recall', operator_id: undefined, group_id: undefined });
  expect(invalidateSource.mock.calls).toEqual([
    [{ platform: 'onebot-work', scopeKey: 'qq-work:group:42', senderId: '7', messageId: '-3', kind: 'recall' }],
    [{ platform: 'onebot-work', scopeKey: 'qq-work:private:7', senderId: '7', messageId: '-3', kind: 'recall' }],
  ]);
  expect(notices[0]).toMatchObject({ actorId: '8', userId: '7' });
  expect(events[0]).toMatchObject({ kind: 'recall', userId: '7', raw: { operator_id: '8' } });
  expect(JSON.stringify({ events, notices })).not.toMatch(/原文|秘密|隐私/);
});

it('drops a recalled group input even while group metadata is still being resolved', async () => {
  const { connect, submit, invalidateSource } = await setup();
  const { frame, answer } = await connect();
  invalidateSource.mockReturnValue(false);
  await frame({ post_type: 'message', message_type: 'group', group_id: 42, user_id: 7, message_id: 3, message: '秘密' });
  await frame({ post_type: 'notice', notice_type: 'group_recall', group_id: 42, message_id: 3, operator_id: 8, user_id: 7 });
  await answer('get_group_info', { group_name: '群名' });
  await frame({ post_type: 'message', message_type: 'group', group_id: 42, user_id: 8, message_id: 3, message: '另一个人' });
  expect(invalidateSource).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]![0].text).toBe('另一个人');
});
