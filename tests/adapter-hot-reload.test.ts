import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { createKernel } from '../src/kernel.ts';
import * as onebotPlugin from '../src/plugins/adapter-onebot/index.ts';
import type { PluginManagerServiceImpl } from '../src/plugins/webui/plugin-manager.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const hotReloaded = { reloaded: true, requiresRestart: false };
const restoredAfterFailure = { reloaded: false, requiresRestart: false, activationFailed: true, restored: true, diskRestored: true, error: expect.any(String) };

afterEach(async () => {
  try {
    while (cleanups.length) await cleanups.pop()!();
  } finally {
    vi.unstubAllGlobals();
  }
});

async function startKernel() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-adapter-reload-'));
  cleanups.push(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const ctx = await createKernel({ rootDir, safeMode: true, webuiListen: false, registerSignalHandlers: false });
  cleanups.push(() => ctx.root.fiber.dispose());
  const disk = () => JSON.parse(fs.readFileSync(path.join(rootDir, 'data', 'plugin-configs.json'), 'utf8'));
  return { ctx, pm: ctx.get('pluginManager') as PluginManagerServiceImpl, rootDir, disk };
}

async function listenTestPort(port = 0) {
  const server = net.createServer().listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function connectOneBot(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws`);
  cleanups.push(() => ws.terminate());
  const messages: unknown[] = [];
  ws.on('message', (raw) => {
    const action = JSON.parse(raw.toString()) as { action: string; params: unknown; echo: string };
    if (action.action === 'send_private_msg') messages.push(action.params);
    const data = action.action === 'get_login_info' ? { user_id: 900 } : { message_id: 8 };
    ws.send(JSON.stringify({ echo: action.echo, status: 'ok', retcode: 0, data }));
  });
  await once(ws, 'open');
  ws.send(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'enable', self_id: 900 }));
  // 用协议屏障等服务端处理本连接的 enable，不把 Upgrade 当作就绪。
  ws.ping();
  await once(ws, 'pong');
  return { ws, messages };
}

it('hot-updates OneBot quotes on the same socket and releases the old port before reopening', async () => {
  const { ctx, pm, rootDir, disk } = await startKernel();
  const first = await listenTestPort();
  const second = await listenTestPort();
  const blocked = await listenTestPort();
  cleanups.push(blocked.close);
  await Promise.all([first.close(), second.close()]);

  const config = { mode: 'reverse', reversePort: first.port };
  expect(ctx.onebotAdapter.status()).toEqual({ mode: 'disabled', state: 'disabled' });
  expect(await pm.savePluginConfig('adapter-onebot', config)).toEqual(hotReloaded);
  expect(ctx.onebotAdapter.status()).toEqual({ mode: 'reverse', state: 'listening' });
  const listenerCounts = () => ['turn/started', 'turn/completed'].map((event) =>
    ctx.events.dispatch('parallel', [event]).length,
  );
  const initialListenerCounts = listenerCounts();
  const { ws, messages } = await connectOneBot(first.port);
  expect(ctx.onebotAdapter.status()).toEqual({ mode: 'reverse', state: 'connected' });
  const deliver = async () => {
    const receipt = await ctx.platform.deliver({
      adapterId: 'onebot', scopeKey: 'qq:private:42', replyToMessageId: '7', content: { text: 'hello' },
    });
    expect(receipt.ok).toBe(true);
  };
  await deliver();
  expect(await pm.savePluginConfig('adapter-onebot', { ...config, replyWithQuote: true })).toEqual(hotReloaded);
  expect(ws.readyState).toBe(WebSocket.OPEN);
  await deliver();
  expect(messages).toEqual([
    { user_id: 42, message: [{ type: 'text', data: { text: 'hello' } }] },
    { user_id: 42, message: [{ type: 'reply', data: { id: '7' } }, { type: 'text', data: { text: 'hello' } }] },
  ]);

  const oldSocketClosed = once(ws, 'close');
  expect(await pm.savePluginConfig('adapter-onebot', { ...config, reversePort: second.port })).toEqual(hotReloaded);
  await oldSocketClosed;
  await (await listenTestPort(first.port)).close();
  await connectOneBot(second.port);

  expect(await pm.savePluginConfig('adapter-onebot', { ...config, reversePort: blocked.port })).toEqual(restoredAfterFailure);
  expect(disk()['adapter-onebot'].config).toEqual({ ...config, reversePort: second.port });
  const restored = await connectOneBot(second.port);
  await deliver();
  expect(restored.messages).toHaveLength(1);
  expect(listenerCounts()).toEqual(initialListenerCounts);
  expect(ctx.platform.listAdapters().filter((adapter) => adapter.id === 'onebot')).toHaveLength(1);
  expect(pm.listDetailed().find((plugin) => plugin.id === 'adapter-onebot')).toMatchObject({ status: 'running' });

  // The rejected port remains occupied: only the last good configuration can boot.
  await ctx.root.fiber.dispose();
  const restarted = await createKernel({ rootDir, safeMode: true, webuiListen: false, registerSignalHandlers: false });
  cleanups.push(() => restarted.root.fiber.dispose());
  await connectOneBot(second.port);
  expect(restarted.onebotAdapter.status()).toEqual({ mode: 'reverse', state: 'connected' });
});

it('hot-updates Telegram quote policy without polling again and restores a working poller on failure', async () => {
  const token = '123456:test-token';
  const badToken = '987654:invalid-token';
  const polls: AbortSignal[] = [];
  const sent: Array<Record<string, unknown>> = [];
  const getMe: string[] = [];
  const response = (result: unknown) => Response.json({ ok: true, result });
  const fetchBot: typeof fetch = async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith('/getMe')) {
      getMe.push(pathname);
      return response({ id: 123456, is_bot: true, username: 'test_bot', first_name: 'Test Bot' });
    }
    if (pathname.endsWith('/getUpdates')) {
      if (pathname.includes(badToken)) return new Response(null, { status: 401 });
      const payload = JSON.parse(String(init?.body)) as { timeout?: number };
      if (payload.timeout === 0) return response([]);
      const signal = init!.signal!;
      polls.push(signal);
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    if (pathname.endsWith('/sendMessage')) {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return response({ message_id: 8 });
    }
    throw new Error('unexpected Bot API method');
  };
  vi.stubGlobal('fetch', fetchBot);

  const { ctx, pm, disk } = await startKernel();
  const config = { enabled: true, botToken: token, apiBaseUrl: 'http://127.0.0.1:31991' };
  expect(await pm.savePluginConfig('adapter-telegram', config)).toEqual(hotReloaded);
  await vi.waitFor(() => expect(polls).toHaveLength(1));
  const deliver = async () => {
    const receipt = await ctx.platform.deliver({
      adapterId: 'telegram', scopeKey: 'telegram:private:42', replyToMessageId: '7', content: { text: 'hello' },
    });
    expect(receipt.ok).toBe(true);
  };
  await deliver();
  expect(await pm.savePluginConfig('adapter-telegram', { ...config, replyWithQuote: true })).toEqual(hotReloaded);
  await deliver();
  expect(polls).toHaveLength(1);
  expect(polls[0]?.aborted).toBe(false);
  expect(getMe).toHaveLength(1);
  expect(sent).toEqual([
    { chat_id: 42, text: 'hello' },
    { chat_id: 42, text: 'hello', reply_parameters: { message_id: 7 } },
  ]);

  expect(await pm.savePluginConfig('adapter-telegram', { ...config, botToken: badToken })).toEqual(restoredAfterFailure);
  expect(disk()['adapter-telegram'].config).toEqual({ ...config, replyWithQuote: true });
  await vi.waitFor(() => expect(polls).toHaveLength(2));
  expect(polls[0]?.aborted).toBe(true);
  expect(ctx.telegramAdapter.status().state).toBe('polling');
  expect(ctx.platform.listAdapters().filter((adapter) => adapter.id === 'telegram')).toHaveLength(1);
  await deliver();
  expect(sent.at(-1)).toMatchObject({ reply_parameters: { message_id: 7 } });
});

it('blocks replacement when Cordis skips later cleanup after a disposer throws', async () => {
  const { ctx, pm } = await startKernel();
  const available = await listenTestPort();
  await available.close();
  const config = { mode: 'reverse', reversePort: available.port };
  expect(await pm.savePluginConfig('adapter-onebot', config)).toEqual(hotReloaded);
  const { ws } = await connectOneBot(available.port);
  const socketClosed = once(ws, 'close');
  const runtime = ctx.registry.get(onebotPlugin)!;
  const [fiber] = runtime.fibers;
  const laterCleanup = vi.fn();
  fiber.ctx.effect(function* () {
    yield laterCleanup;
    yield async () => { throw new Error('adapter cleanup fault'); };
  });

  const candidate = { ...config, mode: 'disabled' };
  const result = await pm.savePluginConfig('adapter-onebot', candidate);
  expect(result).toMatchObject({ reloaded: false, requiresRestart: false, activationFailed: true, restored: false,
    error: expect.stringContaining('adapter cleanup fault') });
  expect(laterCleanup).not.toHaveBeenCalled();
  expect(pm.listDetailed().find((plugin) => plugin.id === 'adapter-onebot')).toMatchObject({
    status: 'failed', error: expect.stringContaining('adapter cleanup fault'), config: expect.objectContaining(config),
  });
  expect(await pm.savePluginConfig('adapter-onebot', config)).toEqual(result);
  expect(ctx.registry.get(onebotPlugin)).toBeUndefined();
  await socketClosed;
  await (await listenTestPort(available.port)).close();
});

it('exposes a failed adapter when Telegram reconnection and restoration both fail', async () => {
  const originalToken = '123456:previous-secret';
  const candidateToken = '654321:candidate-secret';
  const polls: AbortSignal[] = [];
  let failPolling = false;
  vi.stubGlobal('fetch', (async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith('/getMe')) {
      return Response.json({ ok: true, result: { id: 123456, is_bot: true, username: 'test_bot', first_name: 'Test' } });
    }
    if (pathname.endsWith('/getUpdates')) {
      if (failPolling) return new Response(null, { status: 401 });
      const payload = JSON.parse(String(init?.body)) as { timeout?: number };
      if (payload.timeout === 0) return Response.json({ ok: true, result: [] });
      const signal = init!.signal!;
      polls.push(signal);
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    throw new Error('unexpected Bot API method');
  }) satisfies typeof fetch);
  const { ctx, pm, disk } = await startKernel();
  const config = { enabled: true, botToken: originalToken, apiBaseUrl: 'http://127.0.0.1:31991' };
  expect(await pm.savePluginConfig('adapter-telegram', config)).toEqual(hotReloaded);
  await vi.waitFor(() => expect(polls).toHaveLength(1));
  failPolling = true;
  const result = await pm.savePluginConfig('adapter-telegram', { ...config, botToken: candidateToken });
  expect(result).toMatchObject({ reloaded: false, requiresRestart: false, restored: false, diskRestored: true, error: expect.any(String) });
  expect(disk()['adapter-telegram'].config).toEqual(config);
  const listed = pm.listDetailed().find((plugin) => plugin.id === 'adapter-telegram');
  expect(listed).toMatchObject({ status: 'failed', error: expect.stringContaining('恢复上一连接配置失败') });
  expect(listed?.error).not.toContain(originalToken);
  expect(listed?.error).not.toContain(candidateToken);
  expect(JSON.stringify(result)).not.toContain(originalToken);
  expect(JSON.stringify(result)).not.toContain(candidateToken);
  expect(polls[0]?.aborted).toBe(true);
  expect(ctx.platform.listAdapters().filter((adapter) => adapter.id === 'telegram')).toHaveLength(0);
  failPolling = false;
  expect(await pm.savePluginConfig('adapter-telegram', config)).toEqual(hotReloaded);
  await vi.waitFor(() => expect(polls).toHaveLength(2));
  expect(pm.listDetailed().find((plugin) => plugin.id === 'adapter-telegram')).toMatchObject({ status: 'running' });
  expect(ctx.platform.listAdapters().filter((adapter) => adapter.id === 'telegram')).toHaveLength(1);
});
