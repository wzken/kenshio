import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { Context, type UnifiedMessageEvent, type WebuiRequest } from '../../src/contracts.ts';
import * as auth from '../../src/plugins/auth.ts';
import * as onebot from '../../src/plugins/adapter-onebot/index.ts';
import * as pipeline from '../../src/engine/pipeline.ts';
import { createPlatformManager } from '../../src/runtime/platform-manager.ts';
import * as actions from '../../plugins/ext-qq-actions/index.ts';
import * as sense from '../../plugins/ext-qq-sense/index.ts';
import * as notify from '../../plugins/ext-qq-notify.ts';

async function setup() {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, 'kenshio-qq-instances-'));
  const ctx = new Context();
  onTestFinished(async () => {
    await ctx.root.fiber.dispose();
    if (path.dirname(dir) === root && fs.realpathSync(dir) === dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  const adminsPath = path.join(dir, 'admins.json');
  fs.writeFileSync(adminsPath, JSON.stringify([{ platform: 'onebot', uid: '10' }, { platform: 'onebot-work', uid: '20' }]));
  await ctx.plugin(auth, { adminsPath });
  await ctx.plugin(pipeline, {});
  const platform = createPlatformManager();
  ctx.provide('platform', platform);
  const calls: Array<{ id: string; action: string; params?: Record<string, unknown> }> = [];
  const sent: string[] = [];
  for (const [id, network] of [['onebot', 'qq'], ['onebot-work', 'qq-work']] as const) {
    platform.registerAdapter({ id, network,
      capabilities: { streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true,
        actions: ['get_status', 'get_version_info', 'get_group_msg_history', 'set_friend_add_request', 'set_group_ban'] },
      async send(target) { sent.push(target.endpoint); },
      async callRawAction(action, params) {
        calls.push({ id, action, params });
        return action === 'get_version_info' ? { app_name: id === 'onebot' ? 'NapCat' : 'SnowLuma' } : { ok: true };
      },
    });
  }
  const inbound: UnifiedMessageEvent[] = [];
  ctx.provide('ingress', { async submit(event: UnifiedMessageEvent) { inbound.push(event); } });
  const routes = new Map<string, (req: WebuiRequest) => unknown>();
  ctx.provide('webui', {
    registerPage() {},
    registerRoute(_plugin: string, method: string, route: string, handler: (req: WebuiRequest) => unknown) {
      routes.set(`${method} ${route}`, handler);
    },
  });
  const config = { __dataDir: dir };
  await ctx.plugin(actions, config);
  await ctx.plugin(notify, config);
  await ctx.plugin(sense, config);
  return { ctx, calls, sent, inbound, routes };
}

function group(work: boolean): UnifiedMessageEvent {
  return {
    platform: work ? 'onebot-work' : 'onebot', chatType: 'group', groupId: '123',
    sessionId: work ? 'qq-work:group:123' : 'group:123', scopeKey: work ? 'qq-work:group:123' : 'qq:group:123',
    senderId: '10', senderName: 'Alice', senderRole: 'owner', isAtBot: true, isReplyToBot: false,
    text: work ? 'work only' : 'default only', messageId: '42', raw: { self_id: work ? 91 : 90 }, reply: async () => {},
  };
}

it('binds QQ actions and dialect detection to the source account and rejects legacy admin authority', async () => {
  const { ctx, calls } = await setup();
  const args = { action: 'get_group_msg_history', anchor: 123 };
  await ctx.pipeline.invokeTool('qq_message', args, group(false));
  const work = group(true);
  await ctx.pipeline.invokeTool('qq_message', args, work);
  expect(calls).toMatchObject([
    { id: 'onebot', action: 'get_version_info' }, { id: 'onebot', params: { message_seq: 123 } },
    { id: 'onebot-work', action: 'get_version_info' }, { id: 'onebot-work', params: { message_id: 123 } },
  ]);
  expect(ctx.auth.isAdmin(work)).toBe(false);
  expect(await ctx.pipeline.invokeTool('qq_group', { action: 'set_group_ban', user_id: '123' }, work)).toContain('拒绝');
  expect(await ctx.pipeline.invokeTool('qq_admin', { input: 'pending' }, { ...work, senderId: '20' })).toContain('拒绝');
  for (const event of [{ ...work, platform: 'telegram-work' }, { ...work, scopeKey: 'qq:group:123' } as const]) {
    expect(await ctx.pipeline.invokeTool('qq_status', { action: 'get_status' }, event)).toContain('拒绝');
  }
  await ctx.platform.removeAdapter('onebot-work');
  expect(await ctx.pipeline.invokeTool('qq_status', { action: 'get_status' }, work)).toContain('拒绝');
  expect(calls).toHaveLength(4);
});

it('isolates QQ recall, bot identity, poke cooldown and synthetic replies despite identical chat ids', async () => {
  const { ctx, inbound, sent } = await setup();
  for (const work of [false, true]) ctx.emit('bot/message-observe', group(work));
  for (const work of [false, true]) {
    const { platform, sessionId, groupId, senderId, messageId } = group(work);
    await ctx.parallel('bot/platform-event', { platform, kind: 'recall', sessionId, groupId, userId: senderId, messageId });
    await ctx.parallel('bot/platform-event', { platform, kind: 'poke', sessionId, groupId, userId: senderId, targetId: work ? '91' : '90' });
  }
  expect(inbound).toMatchObject([
    { text: expect.stringContaining('撤回'), scopeKey: 'qq:group:123' }, { isAtBot: true, sessionId: 'group:123' },
    { text: expect.stringContaining('撤回'), scopeKey: 'qq-work:group:123' }, { isAtBot: true, sessionId: 'qq-work:group:123', scopeKey: 'qq-work:group:123' },
  ]);
  expect(JSON.stringify(inbound)).not.toMatch(/default only|work only/);
  await inbound[3]!.reply('pong');
  expect(sent).toEqual(['onebot-work:group:123']);
  await ctx.platform.removeAdapter('onebot-work');
  await expect(inbound[3]!.reply('stale')).rejects.toThrow('未注册');
  expect(sent).toHaveLength(1);
});

it('separates identical QQ request flags in notifications, the chat list and WebUI decisions', async () => {
  const { ctx, calls, sent, routes } = await setup();
  for (const platform of ['onebot', 'onebot-work', 'onebot-work']) {
    await ctx.parallel('bot/platform-event', { platform, kind: 'friend_request', userId: '44', raw: { flag: 'same', comment: `from-${platform}!` } });
  }
  expect(sent).toEqual(['onebot:private:10', 'onebot-work:private:20']);
  const listed = await ctx.pipeline.invokeTool('qq_requests', {}, { ...group(true), senderId: '20' });
  expect(listed).toContain('from-onebot-work!');
  expect(listed).not.toContain('from-onebot!');
  const handle = routes.get('POST /requests/:id/handle')!;
  expect(await handle({ params: { id: 'onebot-work:friend_request:same' }, body: { action: 'approve' } })).toMatchObject({ ok: true });
  expect(calls).toMatchObject([{ id: 'onebot-work', action: 'set_friend_add_request' }]);
  expect(await handle({ params: { id: 'friend_request:same' }, body: { action: 'reject' } })).toMatchObject({ ok: true });
  expect(calls[1]?.id).toBe('onebot');
});

it('uses only five fixed reads per connected OneBot and separates reported support from local registrations', async () => {
  const { ctx, calls, sent, routes } = await setup();
  const reads = ['get_version_info', 'get_login_info', 'get_status', 'can_send_image', 'can_send_record'];
  ctx.provide('adapterLifecycle', { connections: () => [
    { adapter: 'onebot', name: '主号', state: 'connected' },
    { adapter: 'onebot-work', name: '工作', state: 'retrying' },
    { adapter: 'onebot-stopped', name: '停用', state: 'disabled' },
    { adapter: 'telegram', name: 'TG', state: 'connected' },
  ] } as never);
  await ctx.platform.removeAdapter('onebot');
  for (const [id, network] of [['onebot', 'qq'], ['onebot-alt', 'qq-alt'], ['onebot-fake', 'qq']] as const) {
    ctx.platform.registerAdapter({ id, network,
      capabilities: { streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true,
        actions: [...reads, 'send_msg', 'set_group_ban', 'get_credentials'] },
      async send() { sent.push(id); },
      async callRawAction(action, params) {
        calls.push({ id, action, params });
        if (action === 'get_version_info') return { app_name: 'NeroNet', app_version: '2.3.3', token: 'private-data' };
        if (action === 'get_status') return { online: true, good: true };
        if (action === 'get_login_info') return { user_id: id === 'onebot' ? 123 : '456' };
        if (action === 'can_send_image') return { yes: id === 'onebot' || 'false' };
        if (id !== 'onebot') throw new Error('private-data');
        return { yes: false };
      },
    });
  }
  const check = routes.get('GET /diagnostics')!;
  const [result, duplicate] = await Promise.all([check({ query: { action: 'send_msg' } }), check({})]);
  expect(duplicate).toEqual(result);
  expect(result).toMatchObject({ instances: [
    { id: 'onebot', state: 'connected', userId: '123', appName: 'NeroNet', appVersion: '2.3.3', protocol: null, image: true, voice: false },
    { id: 'onebot-work', state: 'retrying', accessible: false, image: null },
    { id: 'onebot-stopped', registered: false, accessible: false },
    { id: 'onebot-alt', state: 'unknown', userId: '456', image: null, voice: null, issues: [{ action: 'can_send_record', reason: 'failed' }] },
  ] });
  expect((result as { tools: number }).tools).toBeGreaterThan(0);
  expect((result as { actions: number }).actions).toBeGreaterThan(0);
  expect(JSON.stringify(result)).not.toContain('private-data');
  expect(calls).toEqual(['onebot', 'onebot-alt'].flatMap(id => reads.map(action => ({ id, action, params: {} }))));
  expect(sent).toEqual([]);
});

it('distinguishes unavailable query permissions from unsupported queries without claiming a send failed', async () => {
  const { ctx, routes } = await setup();
  await ctx.platform.removeAdapter('onebot-work');
  await ctx.platform.removeAdapter('onebot');
  ctx.platform.registerAdapter({ id: 'onebot', network: 'qq',
    capabilities: { streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true, actions: ['can_send_image', 'can_send_record'] },
    async send() { throw new Error('unexpected send'); },
    async callRawAction(action) { throw Object.assign(new Error('private bridge payload'), {
      code: action === 'can_send_image' ? 'ACTION_DISABLED' : 'ACTION_UNSUPPORTED',
    }); },
  });
  const result = await routes.get('GET /diagnostics')!({});
  expect(result).toMatchObject({ instances: [{ image: null, voice: null, issues: expect.arrayContaining([
    { action: 'can_send_image', reason: 'disabled' }, { action: 'can_send_record', reason: 'unsupported' },
  ]) }] });
  expect(JSON.stringify(result)).not.toContain('private bridge payload');
});

it('recognizes a disconnected native adapter without a lifecycle service or a live socket', async () => {
  const { ctx, routes } = await setup();
  await ctx.platform.removeAdapter('onebot');
  await ctx.platform.removeAdapter('onebot-work');
  await ctx.plugin(onebot, { mode: 'disabled' });
  expect(await routes.get('GET /diagnostics')!({})).toMatchObject({ instances: [
    { id: 'onebot', state: 'disconnected', accessible: false, userId: null, image: null, voice: null },
  ] });
});

it('bounds stalled reads, discards late answers, and rechecks the live registry on refresh', async () => {
  const { ctx, routes } = await setup();
  await ctx.platform.removeAdapter('onebot-work');
  await ctx.platform.removeAdapter('onebot');
  const check = routes.get('GET /diagnostics')!;
  expect(await check({})).toMatchObject({ instances: [] });
  ctx.platform.registerAdapter({ id: 'onebot', network: 'qq',
    capabilities: { streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true, actions: ['get_version_info'] },
    async send() { throw new Error('unexpected send'); },
    callRawAction: () => new Promise(resolve => setTimeout(() => resolve({ app_name: 'late' }), 3000)),
  });
  vi.useFakeTimers();
  try {
    const first = check({});
    await vi.advanceTimersByTimeAsync(2500);
    const result = await first;
    await vi.advanceTimersByTimeAsync(500);
    expect(result).toMatchObject({ instances: [{ appName: null, accessible: false,
      issues: expect.arrayContaining([{ action: 'get_version_info', reason: 'timeout' }]) }] });
    const second = check({});
    await ctx.platform.removeAdapter('onebot');
    expect(await second).toMatchObject({ instances: [{ state: 'disconnected', accessible: false }] });
    expect(await check({})).toMatchObject({ instances: [] });
  } finally { vi.useRealTimers(); }
});
