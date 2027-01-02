import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { Context, type WebuiService, type WebuiResponse, type UnifiedMessageEvent } from '../../src/contracts.ts';
import * as pipeline from '../../src/engine/pipeline.ts';
import { beginActionTurn, runActionCall } from '../../src/engine/action-receipts.ts';
import * as webchat from '../../plugins/ext-webchat/index.ts';
import type { ChatMessage, Receipt } from '../../web/src/views/webchat/receipts.ts';

const contexts: Context[] = [];
const dirs: string[] = [];
afterEach(async () => {
  while (contexts.length) await contexts.pop()!.root.fiber.dispose();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const id = 'private:fixture';
const requestId = 'r1';
const body = { sessionId: id, requestId, text: '核对一下' };
type Handler = Parameters<WebuiService['registerRoute']>[3];
type Adapter = { send(target: { chatType: string; targetId: string; replyToMessageId?: string }, content: { text: string }): Promise<void> };

async function fixture(dir?: string, showToolUseStatus = true) {
  if (!dir) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-details-'));
    dirs.push(dir);
  }
  const ctx = new Context();
  contexts.push(ctx);
  const routes = new Map<string, Handler>();
  const submit = vi.fn<Context['ingress']['submit']>(async () => ({ kind: 'handled' as const }));
  let adapter: Adapter;
  await ctx.plugin(pipeline, { showToolUseStatus });
  ctx.provide('webui', {
    isAuthDisabled: () => false,
    registerRoute(_name: string, method: string, url: string, handler: Handler) {
      routes.set(`${method} ${url}`, handler);
      return () => routes.delete(`${method} ${url}`);
    },
  } as never);
  ctx.provide('platform', { registerAdapter(a: Adapter) { adapter = a; return () => {}; } } as never);
  ctx.provide('ingress', { submit, deliver: async () => {} });
  await ctx.plugin({ name: webchat.name, inject: webchat.inject.required, apply: webchat.apply }, { __dataDir: dir });
  const send = async (request = body) => await routes.get('POST /send')!({ body: request }, {}) as Receipt;
  const history = (session = id) => (routes.get('GET /sessions/:id/messages')!({ params: { id: session } }, {}) as { messages: ChatMessage[] }).messages;
  const raw = () => fs.readFileSync(path.join(dir, 'plugin-data/ext-webchat/messages', `${Buffer.from(id).toString('base64url')}.jsonl`), 'utf8');
  function stream() {
    let close = () => {};
    const frames: string[] = [];
    const res: WebuiResponse = { write: row => frames.push(String(row)), once: (event, cb) => { if (event === 'close') close = cb; } };
    const done = routes.get('GET /stream/:sessionId')!({ params: { sessionId: id } }, res);
    return { frames, close: async () => { close(); await done; } };
  }
  const deliver = (content: { text: string }, replyToMessageId?: string) => adapter.send({ chatType: 'private', targetId: 'fixture', replyToMessageId }, { ...content });
  return { dir, ctx, routes, submit, send, history, raw, stream, deliver };
}

async function render(message: ChatMessage) {
  const source = '../../web/src/views/webchat/RunDetails.tsx';
  const { RunDetails } = await import(source);
  return renderToStaticMarkup(createElement(RunDetails, { message }));
}

it('实际流水线 → 关联适配器 → SSE/历史：区分未执行、返回和业务回执，不借用挂载、进度或主动消息', async () => {
  const h = await fixture();
  const api = h.ctx.pipeline;
  const execute = vi.fn(async () => 'private-output');
  api.registerTool({ name: 'lookup', parameters: {}, description: '', execute });
  api.registerTool({ name: 'protected', adminOnly: true, parameters: {}, description: '', execute });
  api.registerTool({ name: 'change', parameters: {}, description: '', action: { kind: 'configure' },
    async execute(_, { reportAction }) {
      reportAction?.({ status: 'confirmed', summary: 'private-summary', resourceId: 'private-id' });
      return 'private-output';
    } });
  h.submit.mockImplementation(async event => {
    const source = { ...event };
    source.onProgress?.({ kind: 'reasoning', text: 'private-thought' });
    source.onProgress?.({ kind: 'tool_start', tool: 'only_progress' });
    source.onProgress?.({ kind: 'tool_end', tool: 'only_progress', text: 'private-output' });
    await expect(api.runTool('protected', {}, source)).rejects.toThrow();
    await api.runTool('lookup', { value: 'private-argument' }, source);
    await api.runTool('lookup', {}, source);
    const end = beginActionTurn(source, 'turn');
    try { await runActionCall(source, 'change', 'call', () => api.runTool('change', {}, source)); }
    finally { end(); }
    const req = { event: source, decision: { decidedBy: {} }, contextSlots: {}, tools: [{ name: 'sandbox_exec' }], history: [] };
    const meta = { timings: { compileMs: 1, reasonMs: 2, totalMs: 3 } };
    const reply = { text: '答复' };
    const [attach] = h.ctx.events.dispatch('serial', ['bot/after-llm', req, reply, meta]);
    const enriched = await attach!(req, reply, meta) as typeof reply;
    await h.deliver({ text: '无关消息' });
    await h.deliver(enriched);
    await h.deliver({ ...enriched, text: '第二段' });
    return { kind: 'handled' };
  });
  const sse = h.stream();
  const post = await h.send();
  await sse.close();
  expect(post.ok).toBe(true);
  expect(execute).toHaveBeenCalledTimes(2);
  const [, other, reply, segment] = h.history();
  expect(other.run).toBeUndefined();
  expect(segment.run).toBeUndefined();
  expect(reply.run?.tools).toEqual([
    { toolName: 'protected', outcome: 'denied', durationMs: 0, executed: false },
    ...[1, 2].map(() => ({ toolName: 'lookup', outcome: 'success', durationMs: expect.any(Number), executed: true })),
    { toolName: 'change', outcome: 'success', durationMs: expect.any(Number), executed: true, actionStatus: 'confirmed' },
  ]);
  expect(post.replies).toEqual([reply, segment]);
  expect(sse.frames.join('')).toContain(JSON.stringify(reply.run));
  expect(JSON.stringify([sse.frames, h.raw(), post])).not.toMatch(/private-|finishedAt/);
  const html = await render(reply);
  expect(html).toMatch(/^<details [^>]*><summary/);
  expect(html).toContain('回复已投递至本会话');
  expect(html).toContain('未执行 · 被拒绝');
  expect(html).toContain('业务已确认');
  expect(html).toContain('工具已返回不代表业务成功');
  expect(html).not.toMatch(/open=|sandbox_exec|only_progress|<button/);
  expect(await render(segment)).toBe('');
  expect(await render({ ...reply, snapshot: true })).toBe('');
  await h.ctx.root.fiber.dispose();
  const next = await fixture(h.dir);
  expect(next.history()[2]).toEqual(reply);
  next.ctx.pipeline.updateConfig?.({ showToolUseStatus: false });
  expect(next.history()[2].run).toBeUndefined();
  expect(next.history()[2].telemetry?.tools).toEqual([]);
});

it('断开后失败：重连按原用户锚点核对，重复提交不再执行；不写失败行、不跨会话、不猜重启状态', async () => {
  const h = await fixture();
  h.ctx.pipeline.registerTool({ name: 'probe', parameters: {}, description: '', async execute() { throw new Error('private-failure'); } });
  const old = h.stream();
  h.submit.mockImplementation(async event => {
    await old.close();
    await h.ctx.pipeline.runTool('probe', { key: 'private-argument' }, event);
    return { kind: 'handled' };
  });
  const result = await h.send();
  expect(result).toMatchObject({ ok: false, received: true });
  const initial = JSON.parse(old.frames.find(f => f.startsWith('event: message_saved'))!.split('data: ')[1]).message as ChatMessage;
  expect(initial.run).toBeUndefined();
  const reconnect = h.stream();
  const page = h.history();
  await reconnect.close();
  expect(page).toHaveLength(1);
  expect(page[0].run).toMatchObject({ issue: 'failed', tools: [{ toolName: 'probe', executed: true, outcome: 'error' }] });
  expect(page[0]).toEqual(result.message);
  const history = '../../web/src/views/webchat/history.ts';
  const { mergeSavedMessages } = await import(history);
  expect(mergeSavedMessages([initial], page, true)).toEqual(page);
  expect(mergeSavedMessages(page, [initial])).toEqual(page);
  expect(mergeSavedMessages([initial], [{ ...page[0], cursor: initial.cursor + 1 }])).toEqual([initial]);
  const html = await render(page[0]);
  expect(html).toContain('消息已接收 · 回复投递未确认');
  expect(html).toContain('本轮处理失败');
  expect(html).toContain('执行出错');
  expect(html).not.toMatch(/重试|<button/);
  expect(h.raw()).not.toMatch(/probe|failed|"run"/);
  expect(JSON.stringify([page, result, reconnect.frames, old.frames, h.raw()])).not.toContain('private-');
  expect(await h.send()).toMatchObject({ duplicate: true, received: true });
  expect(h.submit).toHaveBeenCalledTimes(1);
  h.submit.mockResolvedValue({ kind: 'handled' });
  await h.send({ ...body, sessionId: 'private:other' });
  expect(h.history('private:other')[0].run).toBeUndefined();
  await h.ctx.root.fiber.dispose();
  const fresh = await fixture(h.dir);
  expect(fresh.history()).toEqual([initial]);
  expect(await fresh.send()).toMatchObject({ duplicate: true });
  expect(fresh.submit).not.toHaveBeenCalled();
});

it('仅保留受限摘要；过量截断，关闭开关后不写工具，同号删会话重建不串回执', async () => {
  const h = await fixture();
  h.submit.mockImplementation(async event => {
    const fact = { toolName: 'sk-private-token', executed: true, outcome: 'timeout', actionStatus: 'unknown', durationMs: 12.3,
      finishedAt: 1, args: 'private-arg', error: 'private-error', output: 'private-output' } as const;
    event.onToolSettled?.({ ...fact, durationMs: Infinity });
    for (let i = 0; i < 30; i++) event.onToolSettled?.(fact);
    await event.reply('不确定');
    return { kind: 'handled' };
  });
  await h.send();
  const reply = h.history()[1];
  expect(reply.run?.omitted).toBe(true);
  expect(reply.run?.tools).toHaveLength(24);
  expect(reply.run?.tools[0]).toEqual({ toolName: '工具', executed: true, outcome: 'timeout', durationMs: 12, actionStatus: 'unknown' });
  expect(h.raw()).not.toContain('private-');
  expect(await render(reply)).toMatch(/执行超时.*12 ms.*业务结果未知.*不要重复提交/);
  h.ctx.pipeline.updateConfig?.({ showToolUseStatus: false });
  await h.send({ ...body, requestId: 'r2' });
  h.ctx.pipeline.updateConfig?.({ showToolUseStatus: true });
  expect(h.history().at(-1)?.run).toBeUndefined();
  h.submit.mockResolvedValueOnce({ kind: 'rejected', reason: 'private-reason' });
  await h.send({ ...body, requestId: 'r3' });
  expect(h.history().at(-1)?.run?.issue).toBe('rejected');
  expect(h.routes.get('DELETE /sessions/:id')!({ params: { id } }, {})).toEqual({ ok: true });
  h.submit.mockResolvedValueOnce({ kind: 'handled' });
  await h.send({ ...body, requestId: 'r3' });
  expect(h.history()[0].run).toBeUndefined();
});

it('取消保留已知事实，不接纳下一回合到达的旧回调，不将进度写成执行', async () => {
  const h = await fixture();
  let previous: UnifiedMessageEvent | undefined;
  h.submit.mockImplementationOnce(async event => {
    previous = event;
    event.onProgress?.({ kind: 'tool_start', tool: 'proposed' });
    return { kind: 'turn', result: { status: 'aborted', ids: [], startedAt: 1, finishedAt: 2 } };
  });
  await h.send();
  h.submit.mockImplementationOnce(async event => {
    previous?.onToolSettled?.({ toolName: 'late', executed: true, outcome: 'success', durationMs: 1, finishedAt: 2 });
    await event.reply('下一轮');
    return { kind: 'handled' };
  });
  await h.send({ ...body, requestId: 'second' });
  expect(h.history()[0].run).toEqual({ issue: 'aborted', tools: [] });
  expect(h.history()[2].run).toBeUndefined();
  expect(h.raw()).not.toMatch(/proposed|late/);
});

it('模型失败提示只凭同会话、明确引用原用户行的已保存投递确认，不能靠相邻回复', async () => {
  const h = await fixture();
  h.submit.mockImplementation(async event => {
    await h.deliver({ text: '请核对状态' }, event.text === '本轮' ? event.messageId : '另一轮');
    return { kind: 'turn', result: { status: 'completed', outcome: 'failed', ids: [], startedAt: 1, finishedAt: 2 } };
  });
  expect((await h.send()).message?.run?.delivered).toBeUndefined();
  const second = await h.send({ ...body, text: '本轮', requestId: 'r2' });
  expect(second.message?.run).toEqual({ issue: 'failed', tools: [], delivered: true });
  expect(second.error).not.toContain('重试');
  expect(await render(h.history()[2])).toContain('消息已接收 · 回复已投递至本会话');
});
