import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type PlatformNoticeEvent, type WebuiRequest, type WebuiResponse } from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as notifyPlugin from '../../plugins/ext-qq-notify.ts';
import * as sensePlugin from '../../plugins/ext-qq-sense/index.ts';

describe('v2.1.2 QQ social center', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('lists/handles/clears requests via PlatformManager and proxies bounded sense state', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-qq-social-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    const calls: Array<{ action: string; params?: Record<string, unknown> }> = [];
    ctx.provide('platform', {
      async callRawAction(_adapter: string, action: string, params?: Record<string, unknown>) {
        calls.push({ action, params });
        return { ok: true };
      },
    } as never);
    const routes = new Map<string, (req: WebuiRequest, res?: WebuiResponse) => unknown>();
    const pages: Array<{ title: string; view: string }> = [];
    ctx.provide('webui', {
      registerPage(page: { title: string; view: string }) { pages.push(page); return () => {}; },
      registerRoute(_plugin: string, method: string, sub: string, handler: (req: WebuiRequest, res?: WebuiResponse) => unknown) {
        routes.set(`${method} ${sub}`, handler);
        return () => {};
      },
    } as never);
    await ctx.plugin(notifyPlugin, { __dataDir: dir });
    await ctx.plugin({ name: sensePlugin.name, inject: ['pipeline'], apply: sensePlugin.apply }, { __dataDir: dir });
    cleanups.push(() => { void ctx.root.fiber.dispose(); });
    expect(pages.some((page) => page.view === 'qq-social')).toBe(true);

    const friend: PlatformNoticeEvent = {
      platform: 'onebot', kind: 'friend_request', userId: '30003',
      raw: { comment: '我是小明', flag: 'f1', nickname: '小明' },
    };
    ctx.emit('bot/platform-event', friend);
    const group: PlatformNoticeEvent = {
      platform: 'onebot', kind: 'group_request', userId: '30004', groupId: '777',
      raw: { comment: '想进群学习', flag: 'g1', sub_type: 'add', nickname: '小红' },
    };
    ctx.emit('bot/platform-event', group);
    const listed = await routes.get('GET /requests')!({}, {});
    expect((listed as { requests: Array<{ flag: string; status: string }> }).requests).toHaveLength(2);

    const approved = await routes.get('POST /requests/:id/handle')!(
      { params: { id: 'friend_request:f1' }, body: { action: 'approve' } }, {},
    );
    expect((approved as { ok: boolean }).ok).toBe(true);
    expect(calls[0]).toEqual({ action: 'set_friend_add_request', params: { flag: 'f1', approve: true } });
    const rejected = await routes.get('POST /requests/:id/handle')!(
      { params: { id: 'group_request:g1' }, body: { action: 'reject', reason: '满员' } }, {},
    );
    expect((rejected as { ok: boolean }).ok).toBe(true);
    expect(calls[1]?.action).toBe('set_group_add_request');
    expect(calls[1]?.params).toMatchObject({ flag: 'g1', sub_type: 'add', approve: false, reason: '满员' });

    const after = await routes.get('GET /requests')!({}, {});
    expect((after as { requests: Array<{ status: string }> }).requests.every((item) => item.status !== 'pending')).toBe(true);
    const cleared = await routes.get('POST /requests/clear-handled')!({}, {});
    expect((cleared as { removed: number }).removed).toBe(2);

    for (let i = 0; i < 205; i += 1) {
      ctx.emit('bot/platform-event', {
        platform: 'onebot', kind: 'poke', groupId: '777', userId: `u${i}`,
        raw: { notice_type: 'notify', sub_type: 'poke', target_id: '123' },
      } as PlatformNoticeEvent);
    }
    const state = await routes.get('GET /state')!({}, {});
    expect((state as { events: unknown[] }).events).toHaveLength(200);
    const proxy = await routes.get('GET /sense')!({}, {});
    expect((proxy as { events: unknown[] }).events).toHaveLength(200);

    const configured = await routes.get('PUT /config')!({ body: { config: { pokeOtherMode: 'off' } } }, {});
    expect((configured as { config: { pokeOtherMode: string } }).config.pokeOtherMode).toBe('off');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'plugin-data', 'ext-qq-sense', 'config.json'), 'utf8')) as { pokeOtherMode: string };
    expect(saved.pokeOtherMode).toBe('off');
    const invalid = await routes.get('PUT /config')!({ body: { config: { pokeOtherMode: 'bogus' } } }, {});
    expect((invalid as { ok: boolean }).ok).toBe(false);
  });
});
