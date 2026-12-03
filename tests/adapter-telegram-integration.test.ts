import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as telegram from '../src/plugins/adapter-telegram/index.ts';
import { createKernel } from '../src/kernel.ts';
import { atomRows, createLiveHarness } from './engine/live-harness.ts';

const TOKEN = '123456:private_test_token';
const TEMP_TOKEN = '789012:temporary_test_token';
const API = 'http://127.0.0.1:31991/bot-api';
const identity = { id: 123456, is_bot: true, username: 'wave_test_bot', first_name: 'Wave Bot' };
const ok = (result: unknown) => Response.json({ ok: true, result });
const cleanups: Array<() => Promise<unknown> | void> = [];

async function startWebui(authDisabled: boolean) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-telegram-webui-'));
  cleanups.push(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const dataDir = path.join(rootDir, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'plugin-configs.json'), JSON.stringify({
    'adapter-telegram': { config: { enabled: false, botToken: TOKEN, apiBaseUrl: API } },
  }));
  let onWebuiListening!: (port: number) => void;
  const listening = new Promise<number>((resolve) => { onWebuiListening = resolve; });
  const ctx = await createKernel({ rootDir, safeMode: true, registerSignalHandlers: false,
    webuiPort: 0, webuiPassword: 'wave-test-pass', webuiAuthDisabled: authDisabled, onWebuiListening });
  cleanups.push(() => ctx.root.fiber.dispose());
  return `http://127.0.0.1:${await listening}`;
}

afterEach(async () => {
  try {
    while (cleanups.length) await cleanups.pop()!();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('runs a real Telegram turn and replies to the original forum topic', async () => {
  const harness = await createLiveHarness();
  cleanups.push(() => harness.close());
  const messages: unknown[] = [];
  let pollSignal: AbortSignal | null | undefined;
  let firstPoll = true;
  const fetchBot: typeof fetch = async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith('/getMe')) return ok(identity);
    if (pathname.endsWith('/getUpdates')) {
      if (firstPoll) {
        firstPoll = false;
        return ok([{ update_id: 10, message: {
          message_id: 71, from: { id: 2, first_name: 'Alice' },
          chat: { id: -1001234567890, type: 'supergroup' },
          is_topic_message: true, message_thread_id: 42, text: `你好 @wave_test_bot ${TOKEN}`,
        } }]);
      }
      pollSignal = init?.signal;
      return new Promise((_resolve, reject) => pollSignal?.addEventListener('abort', () => reject(pollSignal?.reason), { once: true }));
    }
    if (pathname.endsWith('/sendMessage')) {
      messages.push(JSON.parse(String(init?.body)));
      return ok({ message_id: 72 });
    }
    throw new Error('unexpected Telegram method');
  };
  await harness.ctx.plugin(telegram, { enabled: true, botToken: TOKEN, apiBaseUrl: API, replyWithQuote: true, fetch: fetchBot });
  await vi.waitFor(() => expect(pollSignal).toBeDefined());
  expect(messages).toEqual([expect.objectContaining({ chat_id: -1001234567890, message_thread_id: 42, reply_parameters: { message_id: 71 } })]);
  expect(atomRows(harness.db, 'telegram:group:-1001234567890')).toEqual(expect.arrayContaining([
    expect.objectContaining({ content: '你好 @wave_test_bot [redacted]' }),
  ]));
  expect(harness.ctx.telegramAdapter.status()).toMatchObject({ state: 'polling', lastPollAt: expect.any(Number), lastError: null });
  await harness.ctx.parallel('bot/before-shutdown');
  expect(pollSignal?.aborted).toBe(true);
  expect(harness.ctx.telegramAdapter.status().state).toBe('stopped');
  expect(harness.platform.listAdapters().map((adapter) => adapter.id)).not.toContain('telegram');
});

it('publishes a sanitized fatal status and unregisters after an unauthorized poll', async () => {
  const harness = await createLiveHarness();
  cleanups.push(() => harness.close());
  const fetchBot = vi.fn<typeof fetch>().mockResolvedValueOnce(ok(identity))
    .mockResolvedValueOnce(Response.json({ ok: false, description: `Unauthorized bot${TOKEN}` }, { status: 401 }));
  await harness.ctx.plugin(telegram, { enabled: true, botToken: TOKEN, apiBaseUrl: API, fetch: fetchBot });
  await vi.waitFor(() => expect(harness.ctx.telegramAdapter.status().state).toBe('error'));
  expect(fetchBot).toHaveBeenCalledTimes(2);
  const snapshot = JSON.stringify(harness.ctx.telegramAdapter.status());
  expect(snapshot).toContain('401 Unauthorized');
  expect(snapshot).not.toContain(TOKEN);
  expect(harness.platform.listAdapters().map((adapter) => adapter.id)).not.toContain('telegram');
});

it('authenticates status and probes saved or temporary settings with sanitized results', async () => {
  const base = await startWebui(false);
  const fetchLocal = globalThis.fetch;
  const botCalls: string[] = [];
  const fetchBot: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith(`${base}/`)) return fetchLocal(input, init);
    botCalls.push(url);
    if (url.includes(TEMP_TOKEN)) return Response.json({ ok: false, error_code: 401, description: `bot${TEMP_TOKEN}` });
    return ok({ ...identity, first_name: `Wave ${TOKEN}` });
  };
  vi.stubGlobal('fetch', fetchBot);
  const root = `${base}/api/adapters/telegram`;
  expect((await fetch(`${root}/status`)).status).toBe(401);
  expect((await fetch(`${root}/test`, { method: 'POST' })).status).toBe(401);
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wave-test-pass' }) });
  expect(login.status).toBe(200);
  const { token } = await login.json() as { token: string };
  const headers = { 'X-Kenshio-Token': token, Origin: base, 'Content-Type': 'application/json' };
  const status = await fetch(`${root}/status`, { headers });
  expect(status.status).toBe(200);
  expect(await status.json()).toEqual({ enabled: false, configured: true, state: 'disabled',
    botUsername: null, botId: null, lastPollAt: null, lastError: null });
  const probe = (body: Record<string, unknown>) => fetch(`${root}/test`, { method: 'POST', headers, body: JSON.stringify(body) });
  expect(await (await probe({})).json()).toEqual({ ok: true, botUsername: 'wave_test_bot', botId: '123456', firstName: 'Wave [redacted]' });
  const bad = await (await probe({ apiBaseUrl: API, botToken: TEMP_TOKEN })).text();
  expect(bad).toContain('401 Unauthorized');
  expect(bad).not.toContain(TEMP_TOKEN);
  expect(await (await probe({ apiBaseUrl: `${API}/other` })).json()).toMatchObject({ ok: false });
  const malformed = await fetch(`${root}/test`, { method: 'POST', headers, body: `{"botToken":"${TOKEN}"` });
  expect(malformed.status).toBe(400);
  expect(await malformed.text()).not.toContain(TOKEN);
  expect(botCalls).toHaveLength(2);
});

it('blocks both Telegram routes when WebUI authentication is disabled', async () => {
  const base = await startWebui(true);
  expect((await fetch(`${base}/api/adapters/telegram/status`)).status).toBe(403);
  expect((await fetch(`${base}/api/adapters/telegram/test`, { method: 'POST' })).status).toBe(403);
});
