import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { createKernel } from '../src/kernel.ts';
import { BOT_ROUTES } from '../src/plugins/bots/fleet.ts';
import { openBotStore, parseBot } from '../src/plugins/bots/store.ts';
import { isStrangerPrivate } from '../src/plugins/governance/policy.ts';
import { groupEvent } from './engine/live-harness.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  while (cleanups.length) await cleanups.pop()!();
});
function temporary() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-fleet-'));
  cleanups.push(() => {
    expect(path.dirname(fs.realpathSync(root))).toBe(fs.realpathSync(os.tmpdir()));
    expect(path.basename(root)).toMatch(/^kenshio-fleet-/);
    fs.rmSync(root, { recursive: true });
  });
  return root;
}
async function port(hold = false) {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address() as net.AddressInfo;
  const close = () => new Promise<void>(resolve => server.close(() => resolve()));
  if (hold) cleanups.push(close);
  else await close();
  return addr.port;
}
interface Row { id: string; name: string; revision: string; platform: string; configured: boolean; state: string; config: Record<string, unknown> }
async function boot(rootDir: string, authDisabled = false) {
  const password = 'fleet-test-only';
  const ready = Promise.withResolvers<number>();
  const ctx = await createKernel({ rootDir, safeMode: true, registerSignalHandlers: false,
    webuiPort: 0, webuiPassword: password, webuiAuthDisabled: authDisabled, onWebuiListening: ready.resolve });
  const close = () => ctx.root.fiber.dispose();
  cleanups.push(close);
  const base = `http://127.0.0.1:${await ready.promise}`;
  const headers: Record<string, string> = { Origin: base, 'Content-Type': 'application/json' };
  const request = (method: string, data?: unknown, url = '/api/bots') => fetch(base + url,
    { method, headers, ...(data ? { body: JSON.stringify(data) } : {}) });
  for (const route of BOT_ROUTES) expect((await request(route.method, undefined, route.path)).status).toBe(authDisabled ? 403 : 401);
  if (!authDisabled) {
    const auth = await request('POST', { password }, '/api/auth/login');
    expect(auth.status).toBe(200);
    headers['X-Kenshio-Token'] = (await auth.json() as { token: string }).token;
  }
  async function list() {
    const res = await request('GET');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    return (await res.json() as { bots: Row[] }).bots;
  }
  return { ctx, close, request, list, base };
}

it('protects all fleet operations in anonymous mode and validates instance ids before any writes', async () => {
  await boot(temporary(), true);
  expect(() => parseBot({ platform: 'onebot', id: 'BadId', name: 'Test', config: {} })).toThrow(/标识/);
  expect(isStrangerPrivate(groupEvent({ platform: 'telegram-extra', chatType: 'private', raw: undefined }))).toBe(true);
});

it('keeps independently bound listeners across reload, rejects stale edits and restores failed updates on disk', async () => {
  const root = temporary();
  const first = await boot(root);
  const [qq] = await first.list();
  expect(qq).toMatchObject({ platform: 'onebot', configured: false, id: 'default' });
  const a = await port();
  expect((await first.request('POST', { ...qq, config: { mode: 'reverse', reversePort: a } })).status).toBe(200);
  const b = await port();
  const other = { platform: 'onebot', id: 'work', name: '工作助手', revision: '', config: { mode: 'reverse', reversePort: b } };
  const writes = await Promise.all([first.request('POST', other), first.request('POST', other)]);
  expect(writes.map(r => r.status).sort()).toEqual([200, 409]);
  const bots = await first.list();
  expect(bots.map(bot => bot.state)).toEqual(['listening', 'disabled', 'listening']);
  const summary = async () => (await first.request('GET', undefined, '/api/status')).json();
  expect(await summary()).toMatchObject({ replied: false, connections: [
    { adapter: 'onebot', state: 'listening' }, { adapter: 'telegram', state: 'disabled' },
    { adapter: 'onebot-work', name: '工作助手', state: 'listening' },
  ] });
  const turn = { event: groupEvent(), scopeKey: 'qq:group:321', content: '临时测试', committedAt: Date.now() } as const;
  first.ctx.emit('turn/completed', { ...turn, outcome: 'failed' });
  expect(await summary()).toMatchObject({ replied: false });
  first.ctx.emit('turn/completed', { ...turn, outcome: 'committed' });
  expect(await summary()).toMatchObject({ replied: true });
  expect(JSON.stringify(await summary())).not.toContain(turn.content);
  expect(first.ctx.platform.endpointsFor('qq-work:group:123')).toEqual(['onebot-work:group:123']);
  const blocked = await port(true);
  for (const row of [bots[0]!, bots[2]!]) {
    const failed = await first.request('POST', { ...row, config: { ...row.config, reversePort: blocked } });
    expect(failed.status).toBe(409);
    expect(await failed.json()).toMatchObject({ error: expect.stringContaining('恢复') });
  }
  expect(await first.list()).toEqual(bots);
  expect((await first.request('DELETE', bots[0])).status).toBe(400);
  await first.close();
  const next = await boot(root);
  await vi.waitFor(async () => expect((await next.list()).map(bot => bot.state)).toEqual(['listening', 'disabled', 'listening']));
  const after = await next.list();
  expect(after[0]?.config.reversePort).toBe(a);
  expect(after[2]?.config.reversePort).toBe(b);
  expect((await next.request('DELETE', after[2])).status).toBe(200);
  expect(next.ctx.platform.endpointsFor('qq-work:group:123')).toEqual([]);
  expect((await next.list())[0]?.state).toBe('listening');
  expect((await next.request('POST', other)).status).toBe(409);
  expect(openBotStore(path.join(root, 'data')).snapshot).toMatchObject({ instances: [], retired: ['onebot:work'] });
});

it('keeps per-bot credentials private, rejects duplicate active tokens, and refuses to overwrite external changes', async () => {
  const root = temporary();
  const { request, list, base } = await boot(root);
  const local = fetch;
  const calls: string[] = [];
  const remote: typeof fetch = async (input, init) => {
    if (String(input).startsWith(`${base}/`)) return local(input, init);
    const route = new URL(String(input)).pathname;
    calls.push(route);
    if (route.endsWith('/getMe')) return Response.json({ ok: true, result: { is_bot: true, id: 23, username: 'test_bot', first_name: 'Test' } });
    if (JSON.parse(String(init?.body)).timeout === 0) return Response.json({ ok: true, result: [] });
    return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('closed')), { once: true }));
  };
  vi.stubGlobal('fetch', remote);
  const config = { enabled: true, botToken: '23:fixture', apiBaseUrl: 'http://127.0.0.1:39005' };
  const item = { platform: 'telegram', id: 'work', name: 'B', config, revision: '' };
  expect((await request('POST', item)).status).toBe(200);
  const row = (await list())[2]!;
  expect(row).toMatchObject({ state: 'polling', config: { botToken: '__KENSHIO_KEEP__' } });
  expect(JSON.stringify(row)).not.toContain(config.botToken);
  expect((await request('POST', { ...item, id: 'other' })).status).toBe(409);
  const count = calls.length;
  const invalid = await request('POST', { ...row, config: { ...row.config, apiBaseUrl: 'http://127.0.0.1:39006' } }, '/api/bots/test');
  expect(await invalid.json()).toMatchObject({ ok: false });
  const retarget = await request('POST', { ...row, config: { ...row.config, apiBaseUrl: 'http://127.0.0.1:39006' } });
  expect(retarget.status).toBe(400);
  expect(calls).toHaveLength(count);
  expect(await (await request('POST', row, '/api/bots/test')).json()).toMatchObject({ ok: true, botId: '23' });
  expect((await request('POST', { ...row, name: '改名', config: { ...row.config, enabled: false } })).status).toBe(200);
  expect((await list())[2]).toMatchObject({ state: 'disabled', name: '改名', config: { botToken: '__KENSHIO_KEEP__' } });
  const file = path.join(root, 'data/bot-instances.json');
  expect(fs.readFileSync(file, 'utf8')).toContain(config.botToken);
  fs.writeFileSync(file, '{');
  expect((await request('DELETE', (await list())[2])).status).toBe(503);
  expect(fs.readFileSync(file, 'utf8')).toBe('{');
});
