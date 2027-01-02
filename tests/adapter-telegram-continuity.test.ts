import { expect, it, onTestFinished, vi } from 'vitest';
import { normalizeProactiveConfig, type UnifiedMessageEvent } from '../src/contracts.ts';
import { impulseFromEvent } from '../src/engine/scope.ts';
import { groupArrival, noteGroupArrival } from '../src/engine/social-arrival.ts';
import { installSocialControl } from '../src/engine/social-control.ts';
import { createSocialRoom, installGroupParticipation } from '../src/engine/social-room.ts';
import { createProactiveConfigStore } from '../src/ledger/proactive-config.ts';
import { withheldMessage } from '../src/ledger/turn-continuity.ts';
import * as telegram from '../src/plugins/adapter-telegram/index.ts';
import { createTelegramInbox } from '../src/plugins/adapter-telegram/inbox.ts';
import { telegramRouting } from '../src/plugins/adapter-telegram/routing.ts';
import { TelegramTransport } from '../src/plugins/adapter-telegram/transport.ts';
import { atomRows, createLiveHarness, groupEvent, type LiveHarness } from './engine/live-harness.ts';

const api = { botToken: '42:test-only', apiBaseUrl: 'http://127.0.0.1:31991' };
const scope = 'telegram-test:group:-1004321';
const event = (id: number, threadId?: string) => groupEvent({
  platform: 'telegram-test', sessionId: scope, scopeKey: scope, groupId: '-1004321', senderId: '7',
  messageId: String(id), isAtBot: false, threadId, text: '今天很开心',
});

it('bounds chat and instance occupancy, rotates after one item, recovers from failure and drains on shutdown', async () => {
  const transport = new TelegramTransport({ ...api, fetch: vi.fn() });
  const started: string[] = [];
  const release = new Map<string, () => void>();
  const warn = vi.fn();
  const inbox = createTelegramInbox({ transport, warn, downloadMedia: () => false,
    allowReplacement: () => true, refused: vi.fn(),
    async submit({ sessionId, messageId }) {
      const key = `${sessionId}:${messageId}`;
      started.push(key);
      await new Promise<void>(resolve => {
        release.set(key, resolve);
        transport.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      if (key === 'a:1') throw new Error('transport failure');
    },
  });
  const add = (chat: string, id: number) => inbox.enqueue({ event: { ...event(id), sessionId: chat } });
  for (const chat of ['a', 'b', 'c', 'd']) {
    for (let n = 1; n <= 15; n++) expect(add(chat, n)).toBe(true);
  }
  expect(add('a', 16)).toBe(true);
  expect(add('a', 17)).toBe(false);
  expect(inbox.replace({ event: { ...event(2), sessionId: 'a', senderId: '8' } })).toBe(false);
  expect(inbox.replace({ event: { ...event(2, '8'), sessionId: 'a' } })).toBe(false);
  expect(inbox.replace({ event: { ...event(1), sessionId: 'a' } })).toBe(false);
  for (const chat of ['e', 'f', 'g']) expect(add(chat, 1)).toBe(true);
  expect(add('h', 1)).toBe(false);
  expect(started).toEqual(['a:1', 'b:1', 'c:1', 'd:1']);
  for (const [key, next] of [['a:1', 'e:1'], ['e:1', 'f:1'], ['f:1', 'g:1'], ['g:1', 'a:2']]) {
    release.get(key!)!();
    await vi.waitFor(() => expect(started.at(-1)).toBe(next));
  }
  expect(warn).toHaveBeenCalledOnce();
  transport.dispose();
  await inbox.settled();
  expect(started).toHaveLength(8);
});

function msg(id: number, text: string, changes: Record<string, unknown> = {}) {
  return { chat: { type: 'supergroup', id: -1004321, is_forum: true }, from: { id: 7 }, message_id: id,
    message_thread_id: 8, text, ...changes };
}

async function harness() {
  const h = await createLiveHarness();
  onTestFinished(() => h.close());
  return h;
}

async function poll(h: LiveHarness, batches: Array<() => Promise<unknown[]> | unknown[]>) {
  const sent: Array<{ text: string; chat_id: number; message_thread_id?: number; reply_parameters?: unknown }> = [];
  const parked = Promise.withResolvers<void>();
  let updateId = 0;
  let photoSignal: AbortSignal | null | undefined;
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const fetchBot: typeof fetch = async (input, init) => {
    const method = new URL(String(input)).pathname.split('/').pop();
    if (method === 'getMe') return ok({ id: 42, is_bot: true, first_name: 'Test', username: 'test_bot' });
    if (method === 'sendMessage') {
      sent.push(JSON.parse(String(init?.body)));
      return ok({ message_id: 500 + sent.length });
    }
    if (method === 'getUpdates') {
      const batch = batches.shift();
      if (batch) return ok((await batch()).map(update => ({ update_id: ++updateId, ...update as object })));
      parked.resolve();
    } else if (method === 'getFile') photoSignal = init?.signal;
    else throw new Error('unexpected Telegram method');
    return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));
  };
  await h.ctx.plugin(telegram, { ...api, instanceId: 'test', enabled: true, replyWithQuote: true, fetch: fetchBot });
  await parked.promise;
  return { sent, photoSignal };
}

it('replaces the queued slot in place, without rearming its arrival, or upgrading edits to controls', async () => {
  const h = await harness();
  const release = Promise.withResolvers<void>();
  const seen: UnifiedMessageEvent[] = [];
  const invalidated = vi.fn(() => false);
  h.ingress.invalidateSource = invalidated;
  vi.spyOn(h.ingress, 'submit').mockImplementation(async (input, signal) => {
    seen.push(input);
    if (input.messageId === '1') {
      signal?.addEventListener('abort', () => release.resolve(), { once: true });
      await release.promise;
    }
    return { kind: 'handled' };
  });
  const { sent } = await poll(h, [() => [
    { message: msg(1, '@test_bot 开始') }, { message: msg(2, '原请求') }, { message: msg(3, '后一句') },
    { edited_message: msg(2, '第一版') }, { edited_message: msg(2, '最终版') },
    { message: msg(4, '旧指令') }, { edited_message: msg(4, '/approve@test_bot secret-code') },
    { message: msg(5, '不应执行') }, { edited_message: msg(5, '@test_bot 确认相处 deadbeef') },
    { message: msg(6, '会被清空') }, { edited_message: msg(6, '') }, { message: msg(7, '结束') },
  ]]);
  expect(seen).toHaveLength(1);
  release.resolve();
  await h.waitFor(() => seen.at(-1)?.messageId === '7' && !!sent.length);
  expect(seen.map(input => input.text)).toEqual(['开始', '最终版', '后一句', '结束']);
  expect(groupArrival(seen[1]!)?.signal.aborted).toBe(true);
  expect(invalidated).not.toHaveBeenCalled();
  expect(sent[0]).toMatchObject({ chat_id: -1004321, message_thread_id: 8, text: expect.stringContaining('另发') });
  expect(JSON.stringify(sent)).not.toMatch(/reply_parameters|deadbeef|secret-code|不应执行/);
});

it('removes pre-edit snapshots from queued and later replies, without reinterpreting them as direct input', async () => {
  const h = await harness();
  const hold = Promise.withResolvers<void>();
  const submit = h.ingress.submit.bind(h.ingress);
  const seen: UnifiedMessageEvent[] = [];
  vi.spyOn(h.ingress, 'submit').mockImplementation(async (input, signal, options) => {
    seen.push(input);
    if (input.messageId === '1') {
      signal?.addEventListener('abort', () => hold.resolve(), { once: true });
      await hold.promise;
      return { kind: 'handled' };
    }
    return submit(input, signal, options);
  });
  const old = msg(2, '@test_bot 原定周一ALPHA');
  const reply = (id: number) => msg(id, '@test_bot 请核对时间', { from: { id: 21 }, reply_to_message: old });
  await poll(h, [() => [
    { message: msg(1, '等待') }, { message: old }, { message: reply(3) },
    { edited_message: msg(2, '@test_bot 更正为周二BETA') }, { message: reply(4) },
    { message: msg(5, '@test_bot 另一条', { reply_to_message: msg(90, '保留的引用') }) },
  ]]);
  expect(seen).toHaveLength(1);
  hold.resolve();
  await h.waitFor(() => h.llm.calls.length === 4);
  expect(seen[1]?.text).toBe('更正为周二BETA');
  for (const item of seen.slice(2, 4)) {
    expect(item.replyToId).toBe('2');
    expect(item.quoted).toEqual({ messageId: '2', senderId: '7' });
  }
  expect(seen[4]?.quoted?.text).toBe('保留的引用');
  const prompts = JSON.stringify(h.llm.calls.map(call => call.messages));
  expect(prompts).not.toContain('原定周一ALPHA');
  expect(prompts).toContain('更正为周二BETA');
  expect(prompts).toContain('保留的引用');
});

it('keeps an edited source local to its chat, topic and author, including control and edited replies', async () => {
  const h = await harness();
  const hold = Promise.withResolvers<void>();
  const seen: UnifiedMessageEvent[] = [];
  vi.spyOn(h.ingress, 'submit').mockImplementation(async (input, signal) => {
    seen.push(input);
    if (input.messageId === '1') {
      signal?.addEventListener('abort', () => hold.resolve(), { once: true });
      await hold.promise;
    }
    return { kind: 'handled' };
  });
  const original = msg(1, '旧快照');
  const quote = { reply_to_message: original };
  await poll(h, [() => [
    { message: original }, { message: msg(2, '排队中', quote) }, { edited_message: msg(1, '已提交后的编辑') },
    { edited_message: msg(2, '排队中的编辑', quote) }, { message: msg(3, '/stop@test_bot', quote) },
    { message: msg(4, '其他群', { ...quote, chat: { type: 'supergroup', id: -10042, is_forum: true } }) },
    { message: msg(5, '其他话题', { ...quote, message_thread_id: 9 }) },
    { message: msg(6, '其他作者', { reply_to_message: { ...original, from: { id: 88 } } }) },
    { message: msg(7, '平台省略作者', { reply_to_message: { message_id: 1, text: '旧快照' } }) },
  ]]);
  hold.resolve();
  await h.waitFor(() => seen.length === 7);
  const at = (id: string) => seen.find(input => input.messageId === id);
  for (const id of ['2', '3', '7']) {
    expect(at(id)?.quoted?.messageId).toBe('1');
    expect(at(id)?.quoted?.text).toBeUndefined();
  }
  for (const id of ['4', '5', '6']) expect(at(id)?.quoted?.text).toBe('旧快照');
});

it('routes private forum turns and edit notices back to the exact private topic', async () => {
  const h = await harness();
  const settled = Promise.withResolvers<void>();
  const submit = h.ingress.submit.bind(h.ingress);
  vi.spyOn(h.ingress, 'submit').mockImplementation(async (...args) => {
    const result = await submit(...args);
    settled.resolve();
    return result;
  });
  const raw = msg(41, '请核对私聊话题', { chat: { type: 'private', id: 7 }, from: { id: 7, is_bot: false },
    is_topic_message: true, message_thread_id: 18 });
  const { sent } = await poll(h, [() => [{ message: raw }], async () => {
    await settled.promise;
    return [{ edited_message: { ...raw, text: '已经更正' } }];
  }]);
  await h.waitFor(() => sent.length === 2);
  expect(sent.map(item => [item.chat_id, item.message_thread_id])).toEqual([[7, 18], [7, 18]]);
  expect(sent[1]?.text).toContain('另发');
  expect(h.llm.calls).toHaveLength(1);
  expect(withheldMessage(h.db, 'telegram-test:private:7', 'telegram-test', '41')).toBe(true);
});

it('discards a photo being downloaded when a real edit replaces it before ingress', async () => {
  const h = await harness();
  const submit = vi.spyOn(h.ingress, 'submit').mockResolvedValue({ kind: 'handled' });
  const { photoSignal } = await poll(h, [() => [
    { message: msg(1, '旧图', { photo: [{ file_id: 'old', width: 8, height: 8 }] }) },
    { edited_message: msg(1, '更正为纯文字') },
  ]]);
  await h.waitFor(() => submit.mock.calls.length === 1);
  expect(photoSignal?.aborted).toBe(true);
  expect(submit.mock.calls[0]![0].text).toBe('更正为纯文字');
  expect(submit.mock.calls[0]![0].images).toBeUndefined();
});

it('notifies the original mention when a queued or downloading request is edited into a control without @', async () => {
  const h = await harness();
  const submit = vi.spyOn(h.ingress, 'submit').mockResolvedValue({ kind: 'handled' });
  const { sent, photoSignal } = await poll(h, [() => [
    { message: msg(1, '@test_bot 旧图', { photo: [{ file_id: 'old', width: 8, height: 8 }] }) },
    { message: msg(2, '@test_bot 排队', { message_thread_id: 9 }) },
    { edited_message: msg(2, '回退上一轮', { message_thread_id: 9 }) },
    { edited_message: msg(1, '提醒我明天开会') },
    { message: msg(3, '队尾') },
  ]]);
  await h.waitFor(() => sent.length === 2 && submit.mock.calls.some(([input]) => input.messageId === '3'));
  expect(photoSignal?.aborted).toBe(true);
  expect(submit).toHaveBeenCalledOnce();
  expect(sent.map(item => item.message_thread_id).sort()).toEqual([8, 9]);
  for (const item of sent) expect(item).toMatchObject({ chat_id: -1004321, text: expect.stringContaining('另发') });
  expect(JSON.stringify(sent)).not.toMatch(/reply_parameters|旧图|排队|回退上一轮|开会/);
});

it('does not reuse a queued mention for a different sender or topic, or bypass notice guards', async () => {
  const h = await harness();
  const guards = vi.spyOn(h.ctx.pipeline, 'runGuards').mockResolvedValue('deny');
  const submit = vi.spyOn(h.ingress, 'submit').mockResolvedValue({ kind: 'handled' });
  const { sent } = await poll(h, [() => [
    { message: msg(1, '@test_bot 旧图', { photo: [{ file_id: 'old', width: 8, height: 8 }] }) },
    { edited_message: msg(1, '回退上一轮', { from: { id: 11 } }) },
    { edited_message: msg(1, '回退上一轮', { message_thread_id: 9 }) },
    { edited_message: msg(1, '回退上一轮') },
  ]]);
  expect(guards).toHaveBeenCalledOnce();
  expect(guards.mock.calls[0]?.[0]).toMatchObject({ senderId: '7', threadId: '8', text: '', isAtBot: false });
  expect(sent).toHaveLength(0);
  expect(submit).not.toHaveBeenCalled();
});

it('invalidates only exact Telegram sources, never replaying completed tools or accepting edited confirmations', async () => {
  const h = await harness();
  const execute = vi.fn(async () => '正常执行一次');
  h.ctx.pipeline.registerTool({ name: 'run_once', description: 'test', slashCommand: 'once', parameters: { type: 'object' }, execute });
  const submitted = Promise.withResolvers<void>();
  const submit = h.ingress.submit.bind(h.ingress);
  const spy = vi.spyOn(h.ingress, 'submit').mockImplementation(async (...args) => {
    const result = await submit(...args);
    submitted.resolve();
    return result;
  });
  const invalidated = vi.fn(() => true);
  h.ingress.invalidateSource = invalidated;
  const { sent } = await poll(h, [() => [{ message: msg(33, '/once@test_bot') }], async () => {
    await submitted.promise;
    return [
      { edited_message: msg(33, '/once@test_bot again') }, { edited_message: msg(34, '/approve@test_bot code') },
      { edited_message: msg(35, '/stop@test_bot', { message_thread_id: 9 }) },
      { edited_message: msg(36, 'ignored', { from: { id: 42 } }) },
      { edited_message: msg(37, 'ignored', { via_bot: { id: 99 } }) },
      { edited_message: msg(38, 'ignored', { message_thread_id: -1 }) },
    ];
  }]);
  await h.waitFor(() => sent.some(item => item.text.includes('另发')));
  expect(execute).toHaveBeenCalledOnce();
  expect(spy).toHaveBeenCalledOnce();
  expect(h.llm.calls).toHaveLength(0);
  expect(invalidated.mock.calls).toEqual(['33', '34', '35'].map(messageId => [{
    platform: 'telegram-test', scopeKey: scope, messageId, senderId: '7', threadId: messageId === '35' ? '9' : '8', kind: 'edit',
  }]));
  expect(JSON.stringify(sent)).not.toMatch(/again|code/);
});

it('allows only a registered stop alias through a blocked chat and leaves ownership checks to the pipeline', async () => {
  const h = await harness();
  h.ctx.pipeline.setToolPolicy('stop_generation', { slashAlias: 'halt' });
  const routing = telegramRouting(h.ctx);
  expect(routing.control({ ...event(1), text: '/stop' })).toBe(false);
  expect(routing.control({ ...event(1), text: '/halt' })).toBe(true);
  const started = Promise.withResolvers<void>();
  let cancelled = false;
  vi.spyOn(h.llm.service, 'chat').mockImplementationOnce(async request => new Promise((_resolve, reject) => {
    started.resolve();
    request.signal?.addEventListener('abort', () => { cancelled = true; reject(request.signal?.reason); }, { once: true });
  }));
  const { sent } = await poll(h, [() => [{ message: msg(1, '@test_bot 你好') }], async () => {
    await started.promise;
    return [{ message: msg(2, '/halt@test_bot', { from: { id: 11 } }) },
      { message: msg(3, '/halt@test_bot', { message_thread_id: 9 }) }];
  }]);
  expect(cancelled).toBe(true);
  expect(sent.map(item => item.text)).toEqual([expect.stringContaining('管理员'), expect.stringContaining('已停止')]);
});

it('withdraws the exact completed forum source even if the edit removes its mention, without replacing history', async () => {
  const h = await harness();
  const completed = Promise.withResolvers<void>();
  const submit = h.ingress.submit.bind(h.ingress);
  const spy = vi.spyOn(h.ingress, 'submit').mockImplementation(async (...args) => {
    const result = await submit(...args);
    completed.resolve();
    return result;
  });
  const { sent } = await poll(h, [() => [{ message: msg(1, '@test_bot 旧内容') }], async () => {
    await completed.promise;
    return [{ edited_message: msg(1, '新内容') }];
  }]);
  await h.waitFor(() => sent.some(item => item.text.includes('另发')));
  expect(spy).toHaveBeenCalledOnce();
  expect(h.llm.calls).toHaveLength(1);
  expect(withheldMessage(h.db, scope, 'telegram-test', '1')).toBe(true);
  expect(atomRows(h.db, scope).map(row => row.content)).toContain('旧内容');
  expect(JSON.stringify(atomRows(h.db, scope))).not.toContain('新内容');
  expect(sent.at(-1)?.reply_parameters).toBeUndefined();
});

it('keeps forum and main-thread arrivals and tickets independent while policy is group-wide', async () => {
  const h = await harness();
  installSocialControl(h.ctx, true);
  installGroupParticipation(h.ctx, new AbortController().signal);
  const store = createProactiveConfigStore(h.db);
  const settings = normalizeProactiveConfig({ enabled: true, participation: 'natural', allowedScopes: [scope], timezone: 'UTC' });
  store.set(scope, settings);
  const room = createSocialRoom(h.db);
  const arrive = (input: UnifiedMessageEvent) => {
    noteGroupArrival(h.platform, input);
    const impulse = impulseFromEvent(input);
    room.arrive(input, impulse);
    return impulse;
  };
  const left = event(1, '8');
  const first = arrive(left);
  const ticket = room.ticket(first);
  expect(ticket).toBeDefined();
  const second = arrive(event(2, '9'));
  const main = arrive(event(3));
  expect(groupArrival(left)?.signal.aborted).toBe(false);
  expect(room.ticket(first)).toBe(ticket);
  arrive(event(4, '8'));
  expect(groupArrival(left)?.signal.aborted).toBe(true);
  expect(ticket?.controller.signal.aborted).toBe(true);
  expect(room.ticket(second)).toBeDefined();
  expect(room.ticket(main)).toBeDefined();
  store.set(scope, normalizeProactiveConfig({ ...settings, enabled: false }));
  expect(room.ticket(second)).toBeUndefined();
  expect(room.ticket(main)).toBeUndefined();
  room.close();
});
