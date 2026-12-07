import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  Context,
  type OutboundMessage,
  type PlatformAdapter,
  type PlatformNoticeEvent,
  type WebuiRequest,
} from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import { createPlatformManager } from '../../src/runtime/platform-manager.ts';
import * as notifyPlugin from '../../plugins/ext-qq-notify.ts';

describe('ext-qq-notify: friend/group request notifications', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('preserves concurrent arrivals, decisions and clears while a platform decision is pending', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-qq-notify-race-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const ctx = new Context();
    cleanups.push(() => { void ctx.root.fiber.dispose(); });
    await ctx.plugin(pipelinePlugin, {});
    const platform = createPlatformManager();
    ctx.provide('platform', platform);
    const started = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<void>();
    const slowDecisions: unknown[] = [];
    cleanups.push(platform.registerAdapter({
      id: 'onebot', network: 'qq',
      capabilities: { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false,
        actions: ['set_friend_add_request'] },
      async send() {},
      async callRawAction(_action, params) {
        if (params?.flag === 'slow') {
          slowDecisions.push(params.approve);
          started.resolve();
          await complete.promise;
        }
        return { ok: true };
      },
    }));
    const routes = new Map<string, (req: WebuiRequest) => unknown>();
    ctx.provide('webui', {
      registerPage() { return () => {}; },
      registerRoute(_plugin: string, method: string, sub: string, handler: (req: WebuiRequest) => unknown) {
        routes.set(`${method} ${sub}`, handler);
        return () => {};
      },
    } as never);
    await ctx.plugin(notifyPlugin, { __dataDir: dataDir });
    const notice = (flag: string) => ctx.emit('bot/platform-event', {
      platform: 'onebot', kind: 'friend_request', userId: '30003', raw: { flag },
    });
    const handle = (flag: string, action = 'approve') => routes.get('POST /requests/:id/handle')!({
      params: { id: `friend_request:${flag}` }, body: { action },
    });
    notice('cleared');
    expect(await handle('cleared')).toMatchObject({ ok: true });
    notice('slow');
    notice('concurrent');
    const slow = handle('slow');
    await started.promise;
    expect(await handle('slow', 'reject')).toMatchObject({ ok: false, error: expect.stringContaining('正在处理中') });
    expect(await routes.get('POST /requests/clear-handled')!({})).toMatchObject({ removed: 1 });
    expect(await handle('concurrent', 'reject')).toMatchObject({ ok: true });
    notice('new');
    complete.resolve();
    expect(await slow).toMatchObject({ ok: true });
    expect(slowDecisions).toEqual([true]);
    const result = routes.get('GET /requests')!({});
    expect(await result).toMatchObject({ requests: expect.arrayContaining([
      expect.objectContaining({ flag: 'slow', status: 'approved' }),
      expect.objectContaining({ flag: 'concurrent', status: 'rejected' }),
      expect.objectContaining({ flag: 'new', status: 'pending' }),
    ]) });
    expect(await result).toMatchObject({ requests: expect.not.arrayContaining([expect.objectContaining({ flag: 'cleared' })]) });
  });

  it('notifies only admins on the source adapter, once per request, and ignores unconfigured kinds', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-qq-notify-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dataDir, 'admins.json'), JSON.stringify([
      { platform: 'onebot', uid: '9001' },
      { platform: 'onebot', uid: '9001' },
      { platform: 'telegram', uid: '9002' },
      { platform: 'milky', uid: '9003' },
      { uid: '9004' },
    ]), 'utf8');
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    // v2：出站统一走 ctx.platform（deliverToSession），不再有 pipeline.registerAdapter。
    const platform = createPlatformManager();
    ctx.provide('platform', platform);
    const sent: Array<{ sessionId: string; content: OutboundMessage }> = [];
    const adapter: PlatformAdapter = {
      id: 'onebot',
      network: 'qq',
      capabilities: {
        streaming: false,
        quote: true,
        forward: true,
        segmentedReply: true,
        richSegments: true,
        actions: ['set_friend_add_request', 'set_group_add_request'],
      },
      async send(target, content) {
        sent.push({ sessionId: `${target.chatType}:${target.targetId}`, content });
      },
      async callRawAction(action) { return { ok: true, action }; },
    };
    cleanups.push(platform.registerAdapter(adapter));
    await ctx.plugin(notifyPlugin, { __dataDir: dataDir });
    cleanups.push(() => { void ctx.root.fiber.dispose(); });

    const event: PlatformNoticeEvent = {
      platform: 'onebot', kind: 'friend_request', userId: '30003', groupId: undefined,
      raw: { comment: '我是小明', flag: 'f1' },
    };
    ctx.emit('bot/platform-event', event);
    ctx.emit('bot/platform-event', event);
    await new Promise((r) => setTimeout(r, 15));
    expect(sent).toHaveLength(1);
    expect(sent[0].sessionId).toBe('private:9001');
    // deliverToSession 把字符串归一化为 { text }，断言投递文案。
    expect(sent[0].content.text).toContain('我是小明');
    const spec = ctx.pipeline.listTools().find((t) => t.name === 'qq_requests')!.spec;
    expect(spec.resident).toBe(false);
    expect(spec.triggers).toEqual(expect.arrayContaining(['申请', '加群', '好友申请']));
    const listed = String(await spec.execute({ input: 'list' }, { event: undefined, signal: new AbortController().signal }));
    expect(listed).toContain('我是小明');
    expect(listed).toContain('request_id=1');
    expect(listed).not.toContain('flag=f1');

    ctx.emit('bot/platform-event', { ...event, kind: 'poke', raw: {} });
    await new Promise((r) => setTimeout(r, 15));
    expect(sent).toHaveLength(1);
  });
});
