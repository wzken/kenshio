import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cron from '../../plugins/ext-cron/index.ts';
import { scopeOf } from '../../plugins/ext-cron/scheduling.ts';
import { mountPackage } from '../../src/sdk.ts';
import { composeStudioApiRoutes } from '../../src/runtime-profile.ts';
import * as approval from '../../src/plugins/approval/index.ts';
import * as webui from '../../src/plugins/webui/index.ts';
import * as manager from '../../src/plugins/webui/plugin-manager.ts';
import { destinations, targetForScope } from '../../web/src/views/extensions/cron-targets.ts';
import { createLiveHarness, groupEvent } from '../engine/live-harness.ts';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const target = { platform: 'onebot', sessionId: 'group:100' };
const workflow = { trigger: 'time', prompt: '给我一条简报', prefix: '【简报】' };

async function studio() {
  const h = await createLiveHarness({ admins: ['u1'] });
  cleanup.push(() => h.close());
  const { ctx, root } = h;
  const dataDir = path.join(root, 'data');
  let port = 0;
  await ctx.plugin(manager, { rootDir: root, dataDir });
  await ctx.plugin(webui, { rootDir: root, dataDir, host: '127.0.0.1', port: 0, password: 'cron-test-only',
    reservedApiRoutes: composeStudioApiRoutes([approval]),
    onListening: p => { port = p; } });
  expect(cron.packageId).toBe('agent');
  const mount = () => ctx.plugin({ name: 'suite-agent', apply: child => mountPackage(child, [cron], {
    'ext-cron__maxJobsPerSession': 2,
  }) });
  let fiber = await mount();
  const base = `http://127.0.0.1:${port}/api`;
  const route = `${base}/ext/ext-cron/jobs`;
  expect((await fetch(route)).status).toBe(401);
  const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'cron-test-only' }) });
  const { token } = await login.json() as { token: string };
  const api = async (method = 'GET', suffix = '', body?: unknown) => {
    const res = await fetch(route + suffix, { method, headers: { 'Content-Type': 'application/json', 'X-Kenshio-Token': token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    expect(res.status).toBe(200);
    return await res.json() as { ok: boolean; log: cron.CronLog; jobs: cron.CronJob[]; logs: cron.CronLog[] };
  };
  return { ...h, api, reload: async () => { await fiber.dispose(); fiber = await mount(); } };
}

describe('Studio automation', () => {
  it('accepts authenticated external signals only for the named flow and never replays an event id', async () => {
    const { api, delivered, waitFor, db, reload } = await studio();
    for (const id of ['a', 'b']) expect(await api('POST', '', { id, target, workflow: { ...workflow, trigger: 'external' } })).toMatchObject({ ok: true });
    expect(await api('POST', '/a/event', { eventId: 'abc', payload: 'not-allowed' })).toMatchObject({ ok: false });
    expect(await api('POST', '/a/event', { eventId: 'abc' })).toMatchObject({ ok: true, accepted: true });
    await waitFor(() => delivered.length === 1);
    expect((await api()).logs).toMatchObject([{ jobId: 'a', ok: true }]);
    await reload();
    db.prepare('UPDATE ext_cron_events SET ts=ts-61000').run();
    expect(await api('POST', '/a/event', { eventId: 'abc' })).toMatchObject({ accepted: false });
    expect(delivered).toHaveLength(1);
  });
  it('maps real bot identities and refuses ambiguous or unknown scopes without truncation', () => {
    const bots = destinations([{ id: 'webchat', network: 'web' }], [
      { id: 'work', platform: 'onebot', name: '工作', state: 'disabled' },
      { id: 'desk', platform: 'telegram', name: '值班', state: 'polling' },
    ]);
    expect(bots[1]?.label).toContain('停用');
    expect(bots[2]?.label).toContain('轮询在线');
    for (const [network, platform] of [['qq', 'onebot'], ['web', 'webchat'], ['qq-work', 'onebot-work'],
      ['telegram', 'telegram'], ['telegram-desk', 'telegram-desk']]) {
      const key = `${network}:private:a:group:b`;
      const mapped = targetForScope(key, bots, '');
      expect(mapped).toEqual({ platform, sessionId: network === 'web' || network === 'qq' ? 'private:a:group:b' : key });
      expect(scopeOf({ action: 'message', target: mapped!, payload: 'ok', network }).scopeKey).toBe(key);
    }
    expect(targetForScope('unknown:group:123', bots, '')).toBeUndefined();
    expect(targetForScope('qq:group:123', destinations([{ id: 'onebot', network: 'qq' }, { id: 'milky', network: 'qq' }], []), '')).toBeUndefined();
  });

  it('checks adapter-local normalized quotas and preserves offline networks through HTTP edits', async () => {
    const { api } = await studio();
    const post = (id: string, platform: string, sessionId: string) => api('POST', '', { id, delayMinutes: 5, target: { platform, sessionId } });
    expect(await post('a', 'onebot-work', 'group:100')).toMatchObject({ ok: true, job: { network: 'qq-work' } });
    expect(await post('b', 'onebot-work', 'qq-work:group:100')).toMatchObject({ ok: true });
    expect(await post('c', 'onebot-work', 'onebot-work:group:100')).toMatchObject({ ok: false });
    expect(await post('d', 'telegram-desk', 'group:100')).toMatchObject({ ok: true, job: { network: 'telegram-desk' } });
    expect(await api('PUT', '/d', { target: { platform: 'onebot-work' } })).toMatchObject({ ok: false });
    expect(await post('e', 'telegram', 'qq:group:100')).toMatchObject({ ok: false });
    expect(await api('PUT', '/d', { target: { platform: 'telegram', sessionId: 'telegram:private:x:y' }, cron: '0 9 * * *' }))
      .toMatchObject({ ok: true, job: { network: 'telegram', chatType: 'private' } });
    expect(await api('PUT', '/d', { cron: '', delayMinutes: 15 })).toMatchObject({ ok: true, job: { runAt: expect.any(Number) } });
    expect(await api('DELETE', '/d')).toMatchObject({ ok: true });
  });

  it('runs search, model and one decorated reply; retries only the explicit search failure and respects policy', async () => {
    const { ctx, api, delivered, llm, reload } = await studio();
    const search = vi.fn().mockResolvedValueOnce('搜索失败：暂不可用').mockResolvedValue('搜索「航天」的结果：参考资料123');
    await ctx.plugin({ name: 'ext-research', apply(child) {
      child.pipeline.registerTool({ name: 'web_search', description: 'search', scope: 'all', triggers: ['搜索一下'], parameters: {}, execute: search });
    } });
    const action = { ...workflow, search: { query: '航天', retry: true } };
    expect(await api('POST', '', { id: 'news', target, delayMinutes: 10, workflow: action })).toMatchObject({ ok: true });
    await reload();
    expect((await api()).jobs[0]?.workflow).toEqual(action);
    expect(await api('POST', '/news/run', {})).toMatchObject({ ok: false });
    expect(delivered).toHaveLength(0);
    const run = () => api('POST', '/news/run', { confirm: true });
    expect(await run()).toMatchObject({ log: { ok: true, detail: expect.stringContaining('重试 1 次') } });
    expect(search).toHaveBeenCalledTimes(2);
    expect(delivered).toMatchObject([{ scopeKey: 'qq:group:100', content: { text: '【简报】收到啦' } }]);
    const chat = llm.calls.filter(call => call.task === 'chat');
    expect(chat).toHaveLength(1);
    expect(JSON.stringify(chat[0]?.messages)).toContain('参考资料123');
    expect(chat[0]?.tools ?? []).toHaveLength(0);
    search.mockResolvedValueOnce('没有搜到结果');
    expect(await run()).toMatchObject({ log: { ok: false, detail: expect.stringContaining('搜索 1 次') } });
    expect(search).toHaveBeenCalledTimes(3);
    ctx.pipeline.registerTurnRule({ id: 'deny', resolve: () => ({ allowedTools: [] }) });
    expect(await run()).toMatchObject({ log: { ok: false, detail: expect.stringContaining('搜索步骤失败') } });
    expect(search).toHaveBeenCalledTimes(3);
    expect(delivered).toHaveLength(1);
    expect(llm.calls.filter(call => call.task === 'chat')).toHaveLength(1);
  });

  it('preserves the complete private endpoint and never retries an uncertain send or falls back to QQ', async () => {
    const { api, platform, delivered, llm } = await studio();
    const send = vi.fn(async () => { throw new Error('no acknowledgement'); });
    platform.registerAdapter({ id: 'telegram-desk', network: 'telegram-desk', send,
      capabilities: { streaming: false, quote: true, forward: false, segmentedReply: false, richSegments: false, actions: [] } });
    const destination = { platform: 'telegram-desk', sessionId: 'private:client:42' };
    expect(await api('POST', '', { id: 'desk', target: destination, delayMinutes: 5, workflow })).toMatchObject({ ok: true });
    expect(await api('POST', '/desk/run', { confirm: true })).toMatchObject({ log: { ok: false, detail: expect.stringContaining('消息步骤失败') } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ scopeKey: 'telegram-desk:private:client:42', targetId: 'client:42' }), { text: '【简报】收到啦' });
    expect(delivered).toHaveLength(0);
    expect(llm.calls.filter(call => call.task === 'chat')).toHaveLength(1);
  });

  it('only fires on matching committed admin messages and real same-group joins; resists replay and synthetic recursion', async () => {
    const { ctx, api, delivered, send, waitFor, reload, db } = await studio();
    const add = (id: string, extra: object) => api('POST', '', { id, target, workflow: { ...workflow, ...extra } });
    expect(await add('bad', { trigger: 'webhook' })).toMatchObject({ ok: false });
    expect(await add('bad', { trigger: 'join', tool: 'schedule_task' })).toMatchObject({ ok: false });
    expect(await add('bad', { trigger: 'join', search: { query: 'https://example.org', retry: true } })).toMatchObject({ ok: false });
    expect(await add('kw', { trigger: 'keyword', keyword: '日报' })).toMatchObject({ ok: true });
    expect(await add('join', { trigger: 'join' })).toMatchObject({ ok: true });
    const event = groupEvent({ messageId: 'real', text: '日报' });
    const done = (patch: Partial<typeof event>, outcome: 'blocked' | 'committed' = 'committed') =>
      ctx.emit('turn/completed', { event: { ...event, ...patch }, outcome, scopeKey: 'qq:group:100', committedAt: Date.now() });
    done({ synthetic: true }); done({ senderId: 'member', senderRole: 'owner' }); done({}, 'blocked'); done({ sessionId: 'group:101' });
    expect((await api()).logs).toHaveLength(0);
    await send(event);
    await waitFor(() => delivered.length === 2);
    expect((await api()).logs).toMatchObject([{ jobId: 'kw', ok: true }]);
    await reload();
    db.prepare('UPDATE ext_cron_events SET ts=ts-61000').run();
    done({});
    const join = { ...target, groupId: '100', kind: 'group_increase', userId: '200',
      raw: { post_type: 'notice', notice_type: 'group_increase', time: 1234, self_id: 42, group_id: 100, user_id: 200 } };
    ctx.emit('bot/platform-event', { ...join, platform: 'onebot-work' });
    ctx.emit('bot/platform-event', join);
    ctx.emit('bot/platform-event', join);
    await waitFor(() => delivered.length >= 3);
    expect((await api()).logs).toMatchObject([{ jobId: 'join', ok: true }, { jobId: 'kw', ok: true }]);
    expect(delivered).toHaveLength(3);
  });
});
