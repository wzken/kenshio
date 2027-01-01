import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import { Context, type PlatformNoticeEvent, type UnifiedMessageEvent } from '../src/contracts.ts';
import { botInstanceRoute, scopeKeyOf, sessionIdOfScope } from '../src/engine/scope.ts';
import * as onebot from '../src/plugins/adapter-onebot/index.ts';
import * as telegram from '../src/plugins/adapter-telegram/index.ts';
import { writeTelegramPhoto } from '../src/plugins/adapter-telegram/normalize.ts';
import { createPlatformManager } from '../src/runtime/platform-manager.ts';

function host() {
  const ctx = new Context();
  onTestFinished(() => ctx.root.fiber.dispose());
  const events: UnifiedMessageEvent[] = [];
  ctx.provide('platform', createPlatformManager());
  ctx.provide('pipeline', { isSlashOnlyCommand: (text: string) => text.startsWith('/') });
  ctx.provide('ingress', { async submit(event: UnifiedMessageEvent) { events.push(event); } });
  return { ctx, events };
}

async function bridge(ctx: Context, instanceId?: string) {
  let port = 0;
  let service: onebot.OneBotAdapterService | undefined;
  const fiber = await ctx.plugin(onebot, {
    mode: 'reverse', reversePort: 0, requireConnection: true, instanceId,
    onReverseListening: (value) => { port = value; },
    onInstanceReady: (value) => { service = value; },
    preAckEmoji: { enable: true, emojis: ['76'] },
  });
  const socket = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws`);
  const actions: { action: string; params: Record<string, unknown>; echo: string }[] = [];
  socket.on('message', (raw) => {
    const action = JSON.parse(raw.toString()) as typeof actions[number];
    actions.push(action);
    if (action.action === 'get_status') return;
    const data = action.action === 'get_login_info' ? { user_id: 900 } : { message_id: 89, group_name: instanceId ?? 'default' };
    socket.send(JSON.stringify({ echo: action.echo, status: 'ok', retcode: 0, data }));
  });
  await once(socket, 'open');
  return { fiber, socket, service, actions };
}

it('isolates OneBot events, notices, sent-message caches, reactions and pending actions on two real sockets', async () => {
  const { ctx, events } = host();
  const notices: PlatformNoticeEvent[] = [];
  ctx.on('bot/platform-event', (notice) => { notices.push(notice); });
  const scopes: string[] = [];
  ctx.platform.onNotice((notice) => { scopes.push(notice.scopeKey); });
  const [base, work] = await Promise.all([bridge(ctx), bridge(ctx, 'work')]);
  await vi.waitFor(() => expect(work.service?.status().state).toBe('connected'));
  expect(work.service).not.toBe(ctx.onebotAdapter);
  expect(ctx.platform.endpointsFor('qq-work:group:42')).toEqual(['onebot-work:group:42']);
  expect(await ctx.platform.deliver({ scopeKey: 'qq-work:group:42', content: { text: 'out' } })).toMatchObject({ ok: true });
  for (const { socket } of [base, work]) {
    socket.send(JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 900, group_id: 42, user_id: 7,
      message_id: 3, message: [{ type: 'reply', data: { id: '89' } }, { type: 'text', data: { text: '/help' } }] }));
  }
  work.socket.send(JSON.stringify({ post_type: 'notice', notice_type: 'group_decrease', group_id: 42, user_id: 7 }));
  await vi.waitFor(() => expect(events).toHaveLength(2));
  expect(events).toContainEqual(expect.objectContaining({ platform: 'onebot', sessionId: 'group:42', groupName: 'default', isReplyToBot: false }));
  const event = events.find((entry) => entry.platform === 'onebot-work')!;
  expect(event).toMatchObject({ sessionId: 'qq-work:group:42', scopeKey: 'qq-work:group:42', groupName: 'work', isReplyToBot: true });
  expect(scopeKeyOf({ ...event, scopeKey: undefined })).toBe('qq-work:group:42');
  expect(notices).toMatchObject([{ platform: 'onebot-work', sessionId: 'qq-work:group:42' }]);
  expect(scopes).toEqual(['qq-work:group:42']);
  ctx.emit('turn/started', { event, platformScopeKey: scopeKeyOf(event), scopeKey: scopeKeyOf(event) });
  await event.reply('reply');
  expect(work.actions.filter(({ action }) => action === 'send_group_msg')).toHaveLength(2);
  expect(work.actions.some(({ action }) => action === 'set_msg_emoji_like')).toBe(true);
  expect(base.actions.some(({ action }) => ['set_msg_emoji_like', 'send_group_msg'].includes(action))).toBe(false);
  const pending = ctx.platform.callRawAction('onebot', 'get_status');
  const cancelled = expect(ctx.platform.callRawAction('onebot-work', 'get_status')).rejects.toMatchObject({ code: 'ADAPTER_DISCONNECTED' });
  await work.fiber.dispose();
  await cancelled;
  await vi.waitFor(() => expect(base.actions.some(({ action }) => action === 'get_status')).toBe(true));
  const echo = base.actions.find(({ action }) => action === 'get_status')!.echo;
  base.socket.send(JSON.stringify({ echo, status: 'ok', retcode: 0, data: 'alive' }));
  expect(await pending).toBe('alive');
  expect(ctx.onebotAdapter.status().state).toBe('connected');
  expect(work.service?.status().state).toBe('disabled');
});

function api(id: number) {
  const offsets: number[] = [];
  const calls: Record<string, unknown>[] = [];
  const signals: AbortSignal[] = [];
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const fetchBot: typeof fetch = async (input, init) => {
    const method = new URL(String(input)).pathname.split('/').pop();
    if (method === 'getMe') return ok({ id, is_bot: true, username: `bot${id}`, first_name: 'test' });
    const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (method === 'getUpdates') {
      offsets.push(Number(payload.offset));
      if (offsets.length === 1) return ok([{ update_id: id, message: {
        chat: { type: 'private', id: 42 }, from: { id: 42 }, text: `/help@bot${id}`, message_id: 7,
      } }]);
      const signal = init!.signal!;
      signals.push(signal);
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    calls.push({ method, ...payload });
    return ok({ message_id: 8 });
  };
  const config = { enabled: true, requireConnection: true, botToken: `${id}:test`, apiBaseUrl: 'http://127.0.0.1', fetch: fetchBot };
  return { offsets, calls, signals, config };
}

it('keeps Telegram commands, replies, reactions, cursors and token ownership per instance', async () => {
  const { ctx, events } = host();
  const base = api(200);
  const work = api(100);
  let service: telegram.TelegramAdapterService | undefined;
  const [, fiber] = await Promise.all([
    ctx.plugin(telegram, base.config),
    ctx.plugin(telegram, { ...work.config, instanceId: 'work', onInstanceReady: (value) => { service = value; } }),
  ]);
  await vi.waitFor(() => expect(work.offsets).toEqual([0, 101]));
  expect(base.offsets).toEqual([0, 201]);
  expect(ctx.telegramAdapter.status().botId).toBe('200');
  expect(service?.status().botId).toBe('100');
  const event = events.find((entry) => entry.platform === 'telegram-work')!;
  expect(event).toMatchObject({ sessionId: 'telegram-work:private:42', scopeKey: 'telegram-work:private:42', text: '/help' });
  service?.updateConfig({ replyWithQuote: true, preAckEmoji: { enable: true, emojis: ['✍️'] } });
  ctx.emit('turn/started', { event, platformScopeKey: scopeKeyOf(event), scopeKey: scopeKeyOf(event) });
  await event.reply('result');
  expect(work.calls).toMatchObject([
    { method: 'setMessageReaction', chat_id: 42, message_id: 7 },
    { method: 'sendMessage', chat_id: 42, reply_parameters: { message_id: 7 }, text: 'result' },
  ]);
  expect(base.calls).toEqual([]);
  const duplicate = { ...work.config, instanceId: 'duplicate', botToken: ` ${work.config.botToken} ` };
  await expect(Promise.resolve(ctx.plugin(telegram, duplicate))).rejects.toThrow(/^Telegram Bot Token 已由其他实例使用$/);
  expect(work.offsets).toEqual([0, 101]);
  await fiber.dispose();
  expect(work.signals[0]?.aborted).toBe(true);
  expect(base.signals[0]?.aborted).toBe(false);
  expect(ctx.telegramAdapter.status().state).toBe('polling');
  await ctx.plugin(telegram, { ...api(100).config, instanceId: 'replacement' });
  expect(ctx.platform.endpointsFor('telegram-replacement:private:42')).toEqual(['telegram-replacement:private:42']);
});

it('stages simultaneous Telegram photos independently and cleans only the owner’s path', async () => {
  const photo = { bytes: new Uint8Array([1]), mimeType: 'image/png', extension: 'png' };
  const first = await writeTelegramPhoto(photo);
  const second = await writeTelegramPhoto(photo);
  try {
    expect(first.image.path).not.toBe(second.image.path);
    await first.cleanup();
    expect(existsSync(first.image.path)).toBe(false);
    expect(existsSync(second.image.path)).toBe(true);
  } finally {
    await second.cleanup();
  }
});

it('rejects invalid instance names and preserves namespaced session ids through scope conversion', () => {
  for (const invalid of ['', 'Work', '1name', '_work', 'a-b', 'a'.repeat(25)]) {
    expect(() => botInstanceRoute('telegram', invalid)).toThrow('instanceId');
  }
  expect(botInstanceRoute('onebot', 'bot_2')).toEqual({ adapterId: 'onebot-bot_2', network: 'qq-bot_2' });
  expect(sessionIdOfScope('qq-bot_2:group:42')).toBe('qq-bot_2:group:42');
  expect(sessionIdOfScope('telegram-work:group:-42')).toBe('telegram-work:group:-42');
  expect(sessionIdOfScope('qq:group:42')).toBe('group:42');
});

it('does not let a stale disposer remove a replacement under the same id', async () => {
  const manager = createPlatformManager();
  const adapter = { id: 'onebot-work', network: 'qq-work', send: async () => {},
    capabilities: { streaming: false, quote: true, segmentedReply: false, richSegments: false, forward: false, actions: [] } };
  const unregister = manager.registerAdapter(adapter);
  const input = { adapterId: adapter.id, chatType: 'group', targetId: '1', senderId: '2', messageId: '3',
    media: [{ data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), mime: 'image/png' }] } as const;
  const pending = manager.ingest(input);
  unregister();
  manager.registerAdapter(adapter);
  unregister();
  expect(await pending).toEqual({ accepted: false, reason: 'adapter-unknown' });
  expect(await manager.ingest(input)).toMatchObject({ accepted: true });
  expect(manager.endpointsFor('qq-work:group:1')).toEqual(['onebot-work:group:1']);
  await manager.close();
});
