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
    const answer = (action: string, data: unknown) => frame({ status: 'ok', retcode: 0, echo: actions.find(a => a.action === action)!.echo, data });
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
  expect((await deliver()).ok).toBe(true);
  await frame({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'disable' });
  expect(service.status().state).not.toBe('connected');
  await frame({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'enable' });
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
  expect(signal.aborted).toBe(selfId !== 900);
  const [outcome] = await effects.dispatch([{ type: 'reply.send', adapterId: event.platform, scopeKey: 'qq-work:private:7',
    content: { text: '原账号回复' }, idempotencyKey: 'reply-8' }], { signal });
  expect(outcome?.ok).toBe(selfId === 900);
  expect(next.actions.filter(a => a.action === 'send_private_msg')).toHaveLength(selfId === 900 ? 1 : 0);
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
