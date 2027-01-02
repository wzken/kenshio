import { expect, it, onTestFinished, vi } from 'vitest';
import type { ChatRequest, ChatResult } from '../src/contracts.ts';
import { transportCanSteer } from '../src/engine/transport-steer.ts';
import { withheldMessage } from '../src/ledger/turn-continuity.ts';
import * as telegram from '../src/plugins/adapter-telegram/index.ts';
import { atomRows, createLiveHarness, type LiveHarnessOptions } from './engine/live-harness.ts';

const chat = { type: 'supergroup', id: -1004321, is_forum: true };
const scope = 'telegram-test:group:-1004321';
const message = (id: number, text: string, changes: Record<string, unknown> = {}) => ({
  message: { chat, from: { id: 7, is_bot: false }, message_id: id, message_thread_id: 8,
    text: `@test_bot ${text}`, entities: [{ type: 'mention', offset: 0, length: 9 }], ...changes },
});

// Resolve each poll only when the test supplies its batch. The following poll
// is the barrier: every update has reached the adapter, not necessarily ingress.
async function fixture(options: LiveHarnessOptions = {}) {
  const h = await createLiveHarness(options);
  onTestFinished(() => h.close());
  const sent: Array<{ text: string; chat_id: number; message_thread_id?: number; reply_parameters?: { message_id: number } }> = [];
  const ok = (result: unknown) => Response.json({ ok: true, result });
  let poll = Promise.withResolvers<(items: object[]) => void>();
  let cursor = 0;
  const fetchBot: typeof fetch = async (url, init) => {
    const method = new URL(String(url)).pathname.split('/').pop();
    if (method === 'getMe') return ok({ id: 42, is_bot: true, first_name: 'Test', username: 'test_bot' });
    if (method === 'sendMessage') {
      sent.push(JSON.parse(String(init?.body)));
      return ok({ message_id: 500 + sent.length });
    }
    if (method !== 'getUpdates') throw new Error('unexpected Telegram method');
    return new Promise((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      poll.resolve(items => resolve(ok(items.map(item => ({ update_id: ++cursor, ...item })))));
    });
  };
  const plugin = await h.ctx.plugin(telegram, { instanceId: 'test', enabled: true, dataDir: h.root,
    botToken: '42:fixture', apiBaseUrl: 'http://127.0.0.1:31991', fetch: fetchBot, downloadMedia: false, replyWithQuote: true });
  async function push(...items: object[]) {
    const send = await poll.promise;
    poll = Promise.withResolvers<(items: object[]) => void>();
    send(items);
    await poll.promise;
  }
  const submit = vi.spyOn(h.ingress, 'submit');
  const ids = () => submit.mock.calls.map(([event]) => event.messageId);
  const llm = vi.spyOn(h.llm.service, 'chat');
  function hold() {
    const started = Promise.withResolvers<ChatRequest>();
    const completion = Promise.withResolvers<ChatResult>();
    llm.mockImplementationOnce(request => { started.resolve(request); return completion.promise; });
    return { request: started.promise, finish: (text: string) => completion.resolve({ text }) };
  }
  return { ...h, plugin, sent, push, submit, ids, hold, chatCalls: llm };
}

it.each(['group', 'private'])('accepts one real %s topic amendment, suppresses stale output and does not pass the pair', async kind => {
  const h = await fixture();
  const first = h.hold(), revised = h.hold();
  const input = (id: number, text: string) => message(id, text, kind === 'private' ? {
    chat: { type: 'private', id: 7 }, text, entities: [], is_topic_message: true,
  } : {});
  await h.push(input(1, '列出十条建议'));
  const old = await first.request;
  expect(transportCanSteer(h.submit.mock.calls[0]![0])).toBe(true);
  await h.push(input(2, '改成三条'));
  const current = await revised.request;
  expect(old.signal?.aborted).toBe(true);
  expect(current.messages.at(-1)).toEqual({ role: 'user', content: '[同用户追问] "改成三条"' });
  expect(h.submit.mock.calls[1]![1]).toBe(h.submit.mock.calls[0]![1]);
  first.finish('过期答案');
  await h.push(input(2, '重复帧'), input(3, '再写一份'), input(4, '最后一句'));
  expect(h.ids()).toEqual(['1', '2']);
  expect(h.sent).toHaveLength(0);
  revised.finish('三条建议');
  await h.waitFor(() => h.sent.length === 3);
  expect(h.ids()).toEqual(['1', '2', '3', '4']);
  expect(h.sent.map(row => row.reply_parameters?.message_id)).toEqual([1, 3, 4]);
  expect(h.sent.map(row => row.message_thread_id)).toEqual([8, 8, 8]);
  expect(h.sent[0]?.text).toBe('三条建议');
  const rows = atomRows(h.db, kind === 'group' ? scope : 'telegram-test:private:7');
  expect(rows.filter(row => row.content === '改成三条')).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toMatch(/过期答案|重复帧/);
});

it('keeps the third item queued when the window closes between handoff and Actor admission', async () => {
  const h = await fixture();
  const first = h.hold(), second = h.hold();
  await h.push(message(1, '第一问'));
  await first.request;
  const control = h.ctx.pipeline.handleControl.bind(h.ctx.pipeline);
  const release = Promise.withResolvers<void>();
  vi.spyOn(h.ctx.pipeline, 'handleControl').mockImplementationOnce(async (...args) => {
    await release.promise;
    return control(...args);
  });
  await h.push(message(2, '下一问'), message(3, '队尾'));
  expect(h.ids()).toEqual(['1', '2']);
  first.finish('第一份答案');
  await h.submit.mock.results[0]!.value;
  expect(h.ids()).toEqual(['1', '2']);
  release.resolve();
  const request = await second.request;
  expect(JSON.stringify(request.messages)).not.toContain('[同用户追问]');
  expect(h.ids()).toEqual(['1', '2']);
  second.finish('第二份答案');
  await h.waitFor(() => h.sent.length === 3);
  expect(h.ids()).toEqual(['1', '2', '3']);
  expect(h.sent.map(row => row.reply_parameters?.message_id)).toEqual([1, 2, 3]);
});

it('checks a real guard once and leaves the original request running when it rejects the amendment', async () => {
  const h = await fixture();
  const first = h.hold();
  await h.push(message(1, '原请求'));
  const old = await first.request;
  const deny = vi.fn(() => false);
  h.ctx.pipeline.registerGuard('test-veto', deny);
  await h.push(message(2, '不准改写'));
  expect(h.ids()).toEqual(['1', '2']);
  await expect(h.submit.mock.results[1]!.value).resolves.toMatchObject({ kind: 'turn', result: { outcome: 'blocked' } });
  expect(deny).toHaveBeenCalledOnce();
  expect(old.signal?.aborted).toBe(false);
  first.finish('原回答');
  await h.submit.mock.results[0]!.value;
  expect(h.chatCalls).toHaveBeenCalledOnce();
  expect(h.sent.map(item => item.text)).toEqual(['原回答']);
  expect(JSON.stringify(atomRows(h.db, scope))).not.toContain('不准改写');
});

it('keeps a follow-up in FIFO once a preview was presented', async () => {
  const h = await fixture();
  const first = h.hold();
  const progress = vi.fn();
  h.ctx.on('bot/inbound-sanitize', event => { event.onProgress = progress; });
  await h.push(message(1, '第一问'));
  const old = await first.request;
  old.onDelta!({ text: '可见预览' });
  expect(progress).toHaveBeenCalledWith({ kind: 'delta', text: '可见预览' });
  await h.push(message(2, '改成三条'));
  expect(h.ids()).toEqual(['1']);
  first.finish('完整答案');
  await h.waitFor(() => h.sent.length === 2);
  expect(h.sent.map(row => row.reply_parameters?.message_id)).toEqual([1, 2]);
});

it('never pulls an already queued follow-up into a later generation window', async () => {
  const h = await fixture();
  const first = h.hold();
  const preparing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  h.ctx.on('bot/prepare-context', async () => { preparing.resolve(); await resume.promise; });
  await h.push(message(1, '第一问'));
  await preparing.promise;
  await h.push(message(2, '尚在组装上下文'));
  resume.resolve();
  await first.request;
  await h.push(message(3, '改成三条'));
  expect(h.ids()).toEqual(['1']);
  first.finish('原回答');
  await h.waitFor(() => h.sent.length === 3);
  expect(h.sent.map(row => row.reply_parameters?.message_id)).toEqual([1, 2, 3]);
});

it('withdraws an already injected amendment on edit rather than executing the replacement', async () => {
  const h = await fixture();
  const first = h.hold(), revised = h.hold();
  await h.push(message(1, '第一问'));
  await first.request;
  await h.push(message(2, '改成三条'));
  const current = await revised.request;
  await h.push({ edited_message: message(2, '不应自动重做').message });
  await h.waitFor(() => h.sent.length === 1);
  expect(h.sent[0]?.text).toContain('另发');
  expect(current.signal?.aborted).toBe(true);
  expect(withheldMessage(h.db, scope, 'telegram-test', '2')).toBe(true);
  expect(h.ids()).toEqual(['1', '2']);
  expect(h.chatCalls).toHaveBeenCalledTimes(2);
});

it.each([
  ['different author', { from: { id: 9, is_bot: false } }], ['different topic', { message_thread_id: 9 }],
  ['missing human evidence', { from: { id: 7 } }], ['bot', { from: { id: 7, is_bot: true } }],
  ['forward', { forward_origin: {} }], ['media', { document: { file_id: 'd' } }],
  ['photo', { photo: [{ file_id: 'p', width: 3, height: 2 }] }], ['quote', { reply_to_message: { message_id: 90 } }],
  ['command', { text: '/unknown@test_bot' }], ['not addressed', { text: '旁听' }],
  ['safety gate', { text: '@test_bot 拦截词' }],
] as const)('keeps %s and everything behind it in FIFO', async (_kind, changes) => {
  const h = await fixture({ blockedWords: ['拦截词'] });
  const first = h.hold();
  await h.push(message(1, '第一问'));
  const old = await first.request;
  await h.push(message(2, '不要合并', changes), message(3, '同人也不越过前一条'));
  expect(h.ids()).toEqual(['1']);
  expect(h.sent).toHaveLength(0);
  first.finish('原回答');
  await h.waitFor(() => h.ids().length === 3);
  expect(h.ids()).toEqual(['1', '2', '3']);
  expect(old.signal?.aborted).toBe(false);
  expect(h.sent[0]?.text).toBe('原回答');
});

it('charges both slot limits for the amendment and aborts the pair and tails on unload', async () => {
  const h = await fixture();
  const first = h.hold(), revised = h.hold();
  await h.push(message(1, '第一问'));
  await first.request;
  await h.push(message(2, '改口'));
  const current = await revised.request;
  await h.push(...Array.from({ length: 14 }, (_, i) => message(i + 3, `排队 ${i}`)));
  expect(h.sent).toHaveLength(0);
  await h.push(message(17, '超量'));
  await h.waitFor(() => h.sent.length === 1);
  const workers = [h.hold(), h.hold(), h.hold()];
  await h.push(...workers.flatMap((_, i) => Array.from({ length: 16 }, (_, j) =>
    message(100 + i * 16 + j, `另一群 ${i}`, { chat: { ...chat, id: -1005000 - i } }))));
  await Promise.all(workers.map(worker => worker.request));
  await h.push(message(200, '第六十五条', { chat: { ...chat, id: -1006000 } }));
  await h.waitFor(() => h.sent.length === 2);
  expect(h.sent.every(item => item.text.includes('队列已满'))).toBe(true);
  expect(h.sent.map(row => row.chat_id)).toEqual([chat.id, -1006000]);
  await h.plugin.dispose();
  expect(current.signal?.aborted).toBe(true);
  expect(h.submit.mock.calls.every(([, signal]) => signal?.aborted)).toBe(true);
  first.finish('迟到');
  revised.finish('停机后');
  expect(h.ids()).toEqual(['1', '2', '100', '116', '132']);
  expect(h.sent).toHaveLength(2);
});
