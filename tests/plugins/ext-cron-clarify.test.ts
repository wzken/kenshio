import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, type PersonaRecord, type UnifiedMessageEvent, type WebuiRequest, type WebuiResponse } from '../../src/contracts.ts';
import { actionReceipts, beginActionTurn, runActionCall } from '../../src/engine/action-receipts.ts';
import { turnPersonaContexts } from '../../src/engine/persona-resolve.ts';
import { completeReminder } from '../../src/engine/reminder-control.ts';
import * as pipeline from '../../src/engine/pipeline.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';
import * as cron from '../../plugins/ext-cron/index.ts';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function input(text: string, overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'onebot', botUid: '123', chatType: 'group', groupId: '9', sessionId: 'group:9', scopeKey: 'qq:group:9',
    senderId: '42', senderName: 'member', isAtBot: true, isReplyToBot: false, messageId: 'answer', text,
    reply: async () => { throw new Error('插件不得直接回复'); }, ...overrides,
  };
}

async function fixture(timezone = 'Asia/Shanghai') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-clarify-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctx = new Context();
  cleanup.push(() => ctx.root.fiber.dispose());
  type Route = (req: WebuiRequest, res: WebuiResponse) => unknown;
  const routes = new Map<string, Route>();
  ctx.provide('webui', {
    registerRoute(_owner: string, method: string, route: string, handler: Route) {
      routes.set(`${method} ${route}`, handler);
      return () => routes.delete(`${method} ${route}`);
    },
    registerPage: () => () => {},
  } as never);
  await ctx.plugin(storage, { dataDir: dir, dbPath: path.join(dir, 'memory.db') });
  await ctx.plugin(pipeline, {});
  const plugin = await ctx.plugin(cron, { timezone, tickIntervalMs: 60_000 });
  const service = ctx.get('reminderDialog')!;
  const inspect = (event: UnifiedMessageEvent, now = Date.now()) => service.inspect(event, event.text, now, 'authorized');
  const question = (event = input('明天提醒我开会', { messageId: 'request' }), now = Date.now()) => {
    const result = inspect(event, now);
    if (!result || !('text' in result) || !result.delivered) throw new Error('未追问');
    return result;
  };
  const complete = (event: UnifiedMessageEvent, now = Date.now()) => {
    const result = inspect(event, now);
    if (!result || !('args' in result)) throw new Error('未补全');
    return result.args;
  };
  const jobs = () => ctx.storage.db.prepare('SELECT * FROM ext_cron_jobs').all();
  const persona: PersonaRecord = {
    id: 'default', name: 'default', body: '', isDefault: true, memoryMode: 'shared', beginDialogs: [],
    toolMode: 'all', selectedTools: [], errorReply: '', revision: 1, createdAt: 0, updatedAt: 0,
  };
  const control = (event: UnifiedMessageEvent, allowedTools?: string[], toolMode = persona.toolMode) =>
    completeReminder(ctx, event, event.text, 'turn', { decidedBy: {}, allowedTools }, { ...persona, toolMode },
      Date.now(), new AbortController().signal);
  return { ctx, plugin, service, inspect, question, complete, jobs, routes, control };
}

async function execute(ctx: Context, event: UnifiedMessageEvent, args: Record<string, unknown>, name = 'schedule_task') {
  const close = beginActionTurn(event, 'turn');
  try {
    await runActionCall(event, name, 'local', () => ctx.pipeline.runTool(name, args, event));
    return actionReceipts(event);
  } finally { close(); }
}

describe('本轮追问、下一轮续接，不等待 Actor', () => {
  it('无权首问不预占 256 个槽位，仍可追问并续接有权用户', async () => {
    const h = await fixture();
    for (let i = 0; i < 256; i++) {
      const event = input('明天提醒我开会', { senderId: `denied-${i}`, messageId: `q-${i}` });
      expect(await h.control(event, [])).toEqual({ text: expect.stringContaining('权限') });
    }
    const ask = await h.control(input('明天提醒我开会', { messageId: 'request' }));
    expect(ask.text).toContain('明天几点');
    ask.delivered!();
    expect(await h.control(input('早上八点'))).toMatchObject({ status: 'confirmed' });
    expect(h.jobs()).toMatchObject([{ payload: '开会' }]);
  });

  it('人格拒绝的新请求不能替换已送达的旧草稿', async () => {
    const h = await fixture();
    h.question().delivered!();
    expect(await h.control(input('明天提醒我吃药'), undefined, 'none')).toEqual({ text: expect.stringContaining('权限') });
    expect(await h.control(input('早上八点'))).toMatchObject({ status: 'confirmed' });
    expect(h.jobs()).toMatchObject([{ payload: '开会' }]);
  });

  it.each(['早上八点', '八点', '取消'])('失权后的「%s」只消费匹配的草稿，不留占位或可复用的补时', async text => {
    const h = await fixture();
    h.question().delivered!();
    h.ctx.pipeline.setToolPolicy('schedule_task', { enabled: false });
    expect(await h.control(input(text))).toEqual({ text: expect.stringContaining('权限') });
    h.ctx.pipeline.setToolPolicy('schedule_task', null);
    expect(await h.control(input('早上八点', { messageId: 'retry' }))).toEqual({ text: expect.stringContaining('失效') });
    expect(h.service.invalidate!({ platform: 'onebot', scopeKey: 'qq:group:9', senderId: '42', messageId: 'request' })).toBe(false);
    expect(h.jobs()).toEqual([]);
  });

  it('鉴权异常按失权处理，错误引用与不同人格仍不能消费草稿', async () => {
    const h = await fixture();
    h.question().delivered!('q');
    h.ctx.provide('auth', { isAdmin: () => { throw new Error('unavailable'); } } as never);
    h.ctx.pipeline.setToolPolicy('schedule_task', { adminOnly: true });
    const other = input('取消');
    turnPersonaContexts.set(other, { personaId: 'other', memoryMode: 'shared' });
    await h.control(other);
    await h.control(input('取消', { isReplyToBot: true, replyToId: 'wrong' }));
    const reply = input('早上八点', { isReplyToBot: true, replyToId: 'q' });
    expect(h.service.candidate(reply, reply.text, Date.now())).toBe(true);
    expect(await h.control(reply)).toEqual({ text: expect.stringContaining('权限') });
    h.ctx.pipeline.setToolPolicy('schedule_task', null);
    expect(h.service.candidate(reply, reply.text, Date.now())).toBe(false);
    expect(h.jobs()).toEqual([]);
  });

  it('送达才启用，入队候选只读，同一请求换补时消息 ID 仍只写一次', async () => {
    const h = await fixture();
    const ask = h.question();
    expect(ask.text).toMatch(/^明天几点？.*Asia\/Shanghai/u);
    const event = input('早上八点', { isAtBot: false, isReplyToBot: true, replyToId: 'bot-question',
      quoted: { senderId: '123', messageId: 'bot-question', text: ask.text } });
    expect(h.inspect(event)).toBeUndefined();
    ask.delivered!('bot-question');
    expect(h.inspect({ ...event, replyToId: 'another-bot-message' })).toBeUndefined();
    expect(h.inspect({ ...event, segments: [{ type: 'reply', data: { id: 'other' } }] })).toBeUndefined();
    expect(h.inspect({ ...event, quoted: { senderId: 'other', messageId: 'bot-question' } })).toBeUndefined();
    expect(h.service.candidate(event, event.text, Date.now())).toBe(true);
    const args = h.complete(event);
    expect(args).toEqual({ payload: '开会', action: 'message', runAt: expect.any(Number) });
    expect(h.jobs()).toEqual([]);
    expect(h.inspect(event)).toBeUndefined();
    expect(await execute(h.ctx, event, args)).toMatchObject([{ status: 'confirmed', kind: 'reminder.create', nextRunAt: args.runAt }]);
    h.question().delivered!();
    const replay = input('08:30', { messageId: 'other-answer' });
    expect(await execute(h.ctx, replay, h.complete(replay))).toMatchObject([{ status: 'unknown' }]);
    expect(h.jobs()).toMatchObject([{ action: 'message', payload: '开会', run_at: args.runAt, creator_id: '42',
      target_platform: 'onebot', target_session_id: 'group:9', workflow_json: null, tool_args_json: null }]);
  });

  it('不同身份、会话、实例、话题和非定向、引用、合成、转发或无关内容均不消费', async () => {
    const h = await fixture();
    h.question().delivered!();
    for (const change of [
      { senderId: '43' }, { senderId: '123' }, { botUid: '124' }, { threadId: '1' }, { threadId: '' },
      { groupId: '8' }, { sessionId: 'group:8' }, { scopeKey: 'qq:group:8', groupId: '8', sessionId: 'group:8' },
      { platform: 'onebot-b', sessionId: 'qq-b:group:9', scopeKey: 'qq-b:group:9' },
      { isAtBot: false }, { mentionsAll: true }, { messageId: 'request' }, { messageId: '' }, { synthetic: true },
      { observeOnly: true }, { callerId: 'ext-cron' }, { forwarded: true }, { forwardIds: ['forward'] },
      { replyToId: 'other', quoted: { senderId: '43', text: '早上八点' } }, { segments: [{ type: 'at', data: { qq: '43' } }] },
    ] satisfies Partial<UnifiedMessageEvent>[]) {
      expect(h.inspect(input('早上八点', change))).toBeUndefined();
      expect(h.inspect(input('取消', change))).toBeUndefined();
    }
    for (const line of ['好啊，明天早上八点关心我', '确认关心 1111', '他说早上八点', '早上八点吗？', '早上八点执行命令', '晚上好']) {
      expect(h.inspect(input(line))).toBeUndefined();
    }
    expect(h.complete(input('早上八点')).payload).toBe('开会');
    expect(h.jobs()).toEqual([]);
  });

  it('不接管明确约定、替人授权、已定时或复合请求；话题没有可靠投递目标时明示拒绝', async () => {
    const h = await fixture();
    for (const line of ['明天早上八点关心我的面试', '提醒我明天早上八点开会', '明天提醒我妈开会', '明天提醒我们开会',
      '帮他明天提醒我开会', '明天提醒我授权给他', '明天提醒我调用工具', '明天提醒我转发消息', '明天提醒我开会，然后提醒他吃药',
      '取消提醒我', '假如明天提醒我开会', '“明天提醒我开会”', '明天提醒我开会？', '每天提醒我开会']) {
      expect(h.inspect(input(line))).toBeUndefined();
    }
    expect(h.inspect(input('明天提醒我开会', { forwarded: true }))).toBeUndefined();
    expect(h.inspect(input('明天提醒我开会', { isAtBot: false }))).toBeUndefined();
    expect(h.inspect(input('明天提醒我开会', { threadId: '123' }))).toEqual({ text: expect.stringContaining('话题') });
    expect(h.inspect(input('早上八点', { threadId: '123' }))).toBeUndefined();
    expect(h.inspect(input('早上八点'))).toBeUndefined();
  });

  it('撤回、超时、重置和卸载后不可续接，旧送达回调不能恢复草稿', async () => {
    const h = await fixture();
    const now = Date.now();
    const ask = h.question(undefined, now);
    ask.delivered!();
    expect(h.inspect(input('算了'), now)).toMatchObject({ text: expect.stringContaining('不设') });
    ask.delivered!();
    expect(h.inspect(input('早上八点'), now)).toBeUndefined();
    h.question(undefined, now).delivered!();
    expect(h.inspect(input('早上八点'), now + 180_000)).toBeUndefined();
    const old = h.question();
    h.ctx.emit('bot/session-reset', 'group:9');
    old.delivered!();
    expect(h.inspect(input('早上八点'))).toBeUndefined();
    h.question().delivered!();
    await h.plugin.dispose();
    expect(h.inspect(input('早上八点'))).toBeUndefined();
    expect(h.ctx.get('reminderDialog')).toBeUndefined();
  });

  it('Telegram 只接本人对本次追问的原生回复，不能用同 Bot 的另一条消息续接', async () => {
    const h = await fixture();
    const tg = { platform: 'telegram-desk', sessionId: 'telegram-desk:group:9', scopeKey: 'telegram-desk:group:9' } as const;
    h.question(input('明天提醒我开会', { ...tg, messageId: '1' })).delivered!('2');
    const reply = input('早上八点', { ...tg, messageId: '3', isAtBot: false, isReplyToBot: true, botUid: undefined,
      quoted: { messageId: '2', senderId: '123' }, replyToId: '2' });
    expect(h.inspect({ ...reply, replyToId: '4', quoted: { messageId: '4', senderId: '123' } })).toBeUndefined();
    expect(h.inspect({ ...reply, forwarded: true })).toBeUndefined();
    expect(h.complete(reply).payload).toBe('开会');
  });

  it('话题内即使管理员、完整时间、指定已有任务或启用斜杠别名也无法读写主群任务', async () => {
    const h = await fixture();
    h.ctx.provide('auth', { isAdmin: () => true } as never);
    const tg = { platform: 'telegram', sessionId: 'telegram:group:9', scopeKey: 'telegram:group:9' } as const;
    const main = input('15 分钟后提醒我开会', tg);
    const create = { delayMinutes: 15, payload: '主群任务内容' };
    const [job] = await execute(h.ctx, main, create);
    const id = job.resourceId!;
    expect(job.status).toBe('confirmed');
    expect(await h.ctx.pipeline.runTool('list_tasks', {}, main)).toContain(id);
    for (const threadId of ['20', '']) {
      const topic = { ...main, threadId, messageId: 'in-topic' };
      for (const [name, args] of [['schedule_task', create], ['edit_task', { id, payload: '更改' }], ['cancel_task', { id }]] as const) {
        expect(await execute(h.ctx, topic, args, name)).toMatchObject([{ status: 'rejected', summary: expect.stringContaining('私聊') }]);
      }
      const listing = await h.ctx.pipeline.runTool('list_tasks', {}, topic);
      expect(listing).toContain('私聊');
      expect(listing).not.toContain(id);
      expect(listing).not.toContain(create.payload);
      const replies: string[] = [];
      h.ctx.pipeline.setToolPolicy('list_tasks', { slashAlias: 'tasks' });
      expect(await h.ctx.pipeline.handleControl({ ...topic, text: '/tasks', reply: async result => { replies.push(String(result)); } })).toBe(true);
      expect(replies).toEqual([expect.stringContaining('话题')]);
    }
    expect(h.jobs()).toMatchObject([{ id, payload: create.payload }]);
    expect(await execute(h.ctx, main, { id, payload: '新内容' }, 'edit_task')).toMatchObject([{ status: 'confirmed' }]);
    expect(await execute(h.ctx, main, { id }, 'cancel_task')).toMatchObject([{ status: 'confirmed' }]);
    expect(h.jobs()).toEqual([]);
  });

  it('手工任务请求显式携带话题时不降级为主群，拒绝查询、编辑、删除和立即运行', async () => {
    const h = await fixture();
    const target = { platform: 'telegram', sessionId: 'telegram:group:9' };
    const body = { id: 'main', target, delayMinutes: 15, payload: '只发给主群' };
    const add = h.routes.get('POST /jobs')!;
    expect(add({ body: { ...body, target: { ...target, threadId: '2' } } }, {})).toMatchObject({ ok: false });
    expect(add({ body }, {})).toMatchObject({ ok: true });
    for (const route of ['GET /jobs', 'PUT /jobs/:id', 'DELETE /jobs/:id', 'POST /jobs/:id/run', 'POST /jobs/:id/toggle']) {
      const req = { params: { id: 'main' }, query: { threadId: '2' } };
      expect(await h.routes.get(route)!(req, {})).toEqual({ ok: false, error: expect.stringContaining('话题') });
    }
    expect(h.jobs()).toMatchObject([{ id: 'main', payload: body.payload, enabled: 1 }]);
  });

  it('Studio 创建与编辑也拒绝超出 Date 范围的实际时间，包括停用的任务', async () => {
    const h = await fixture();
    const target = { platform: 'onebot', sessionId: 'group:9' };
    const add = h.routes.get('POST /jobs')!;
    const edit = h.routes.get('PUT /jobs/:id')!;
    const id = 'studio';
    expect(add({ body: { id, target, runAt: 8.64e15, enabled: false } }, {})).toMatchObject({ ok: true });
    for (const timing of [{ runAt: -8.64e15 - 1 }, { delayMinutes: Number.MAX_VALUE }]) {
      expect(add({ body: { target, ...timing } }, {})).toMatchObject({ ok: false });
      expect(edit({ params: { id }, body: timing }, {})).toMatchObject({ ok: false });
    }
    expect(h.jobs()).toMatchObject([{ id, run_at: 8.64e15, next_run_at: 8.64e15, enabled: 0 }]);
  });

  it('新话题只清本人、同账号、同端点的草稿，不取消已建立的任务', async () => {
    const h = await fixture();
    const dm = { chatType: 'private', groupId: undefined, sessionId: 'private:42', scopeKey: 'qq:private:42', isAtBot: false } as const;
    const boundary = input('/新话题', dm);
    await execute(h.ctx, boundary, { delayMinutes: 15, payload: '此前已建' });
    h.question(input('明天提醒我开会', { ...dm, messageId: 'dm' })).delivered!();
    h.question().delivered!();
    h.question(input('明天提醒我吃药', { senderId: '43', messageId: 'other' })).delivered!();
    for (const change of [{ botUid: '456' }, { threadId: '2' }, { platform: 'onebot-b' }, { senderId: '43' }]) {
      h.service.clearDraft!({ ...boundary, ...change });
    }
    const answer = input('早上八点', dm);
    expect(h.service.candidate(answer, answer.text, Date.now())).toBe(true);
    h.service.clearDraft!(boundary);
    expect(h.inspect(answer)).toBeUndefined();
    h.service.clearDraft!(input('/新话题'));
    expect(h.inspect(input('早上八点'))).toBeUndefined();
    expect(h.complete(input('早上八点', { senderId: '43' })).payload).toBe('吃药');
    expect(h.jobs()).toMatchObject([{ payload: '此前已建' }]);
  });

  it('首轮人格和记忆模式必须匹配，缺失不通配，审批后再核对', async () => {
    const h = await fixture();
    const original = { personaId: 'first', memoryMode: 'shared' } as const;
    const question = input('明天提醒我开会', { messageId: 'request' });
    const answer = input('早上八点');
    turnPersonaContexts.set(question, original);
    h.question(question).delivered!();
    expect(h.service.candidate(answer, answer.text, Date.now())).toBe(true);
    expect(h.inspect(answer)).toBeUndefined();
    turnPersonaContexts.set(answer, { ...original, personaId: 'other' });
    expect(h.inspect(answer)).toBeUndefined();
    turnPersonaContexts.set(answer, { ...original, memoryMode: 'persona' });
    expect(h.inspect(answer)).toBeUndefined();
    turnPersonaContexts.set(answer, original);
    const args = h.complete(answer);
    const off = h.ctx.on('tools/pre-execute', () => { turnPersonaContexts.delete(answer); return undefined; });
    expect(await execute(h.ctx, answer, args)).toMatchObject([{ status: 'rejected' }]);
    off();
    h.question().delivered!();
    turnPersonaContexts.set(answer, original);
    expect(h.inspect(answer)).toBeUndefined();
    h.question(question).delivered!();
    expect(await execute(h.ctx, answer, h.complete(answer))).toMatchObject([{ status: 'confirmed' }]);
    expect(h.jobs()).toHaveLength(1);
  });

  it('原消息编辑或撤回使待送达或已进入审批的草稿失效；不波及其他账号或话题', async () => {
    const h = await fixture();
    const notice = { platform: 'onebot', scopeKey: 'qq:group:9', senderId: '42', messageId: 'request' };
    const first = h.question();
    expect(h.service.invalidate!(notice)).toBe(true);
    first.delivered!();
    expect(h.inspect(input('早上八点'))).toBeUndefined();
    for (const messageId of ['request', 'answer']) {
      h.question().delivered!();
      for (const change of [{ senderId: '43' }, { platform: 'onebot-b' }, { threadId: '1' }, { scopeKey: 'qq:group:8' }]) {
        expect(h.service.invalidate!({ ...notice, ...change })).toBe(false);
      }
      const event = input('早上八点');
      const args = h.complete(event);
      const off = h.ctx.on('tools/pre-execute', async () => {
        expect(h.service.invalidate!({ ...notice, messageId })).toBe(true);
        return undefined;
      });
      expect(await execute(h.ctx, event, args)).toMatchObject([{ status: 'rejected' }]);
      off();
    }
    expect(h.jobs()).toEqual([]);
  });

  it('私聊按首轮当地日期跨午夜，不猜上下午或日期，不顺延过去时间', async () => {
    const h = await fixture();
    const first = Date.parse('2030-01-31T23:59:30+08:00');
    const next = first + 60_000;
    const dm = (text: string, messageId = 'next') => input(text, { messageId, chatType: 'private', groupId: undefined,
      sessionId: 'private:42', scopeKey: 'qq:private:42', isAtBot: false });
    h.question(dm('明天提醒我开会', 'q'), first).delivered!();
    for (const text of ['八点', '中午三点', '晚上十二点', '25:00', '00:00']) {
      const clarify = h.question(dm(text), next);
      expect(clarify.text).toContain('未创建');
      clarify.delivered!();
    }
    expect(h.complete(dm('好，下午三点半'), next).runAt).toBe(Date.parse('2030-02-01T15:30:00+08:00'));
    h.question(dm('明天提醒我开会', 'conflict'), first).delivered!();
    expect(h.inspect(dm('明天早上八点'), next)).toMatchObject({ text: expect.stringContaining('不同') });
    expect(h.inspect(dm('下午三点半'), next)).toBeUndefined();
    h.question(dm('提醒我买菜', 'q2'), first).delivered!();
    const clarify = h.question(dm('早上八点'), next);
    expect(clarify.text).toContain('哪天');
    clarify.delivered!();
    expect(h.complete(dm('后天08：15'), next)).toEqual({ action: 'message', payload: '买菜', runAt: Date.parse('2030-02-03T08:15:00+08:00') });
  });

  it('无效时区、夏令时跳空及重叠分钟不得创建', async () => {
    const bad = await fixture('Invalid/Zone');
    expect(bad.inspect(input('明天提醒我开会'))).toEqual({ text: expect.stringContaining('时区') });
    const h = await fixture('America/New_York');
    for (const [date, clock] of [['2026-03-07', '02:30'], ['2026-10-31', '01:30']]) {
      const at = Date.parse(`${date}T16:00:00Z`);
      h.question(undefined, at).delivered!();
      const clarify = h.question(input(clock), at);
      expect(clarify.text).toContain('未创建');
      clarify.delivered!();
      expect(h.complete(input('早上八点'), at).runAt).toBeGreaterThan(at);
    }
  });

  it('即便管理员也只能提交绑定的 message；工具禁用、审批拒绝和后置拦截仍生效', async () => {
    const h = await fixture();
    h.ctx.provide('auth', { isAdmin: () => true } as never);
    h.question().delivered!();
    const event = input('早上八点');
    const args = h.complete(event);
    for (const change of [{ action: 'agent' }, { action: 'tool' }, { cron: '* * * * *' }, { payload: '换正文' }]) {
      expect(await execute(h.ctx, event, { ...args, ...change })).toMatchObject([{ status: 'rejected' }]);
    }
    h.ctx.pipeline.setToolPolicy('schedule_task', { enabled: false });
    await expect(execute(h.ctx, event, args)).rejects.toThrow();
    h.ctx.pipeline.setToolPolicy('schedule_task', null);
    const off = h.ctx.on('tools/pre-execute', () => ({ kind: 'deny', reason: 'blocked' }));
    await expect(execute(h.ctx, event, args)).rejects.toThrow('blocked');
    off();
    expect(h.jobs()).toEqual([]);
    h.ctx.on('tools/post-execute', () => ({ kind: 'block', feedback: 'hidden' }));
    expect(await execute(h.ctx, event, args)).toEqual([]);
    expect(h.jobs()).toHaveLength(1);
    expect(h.inspect(input('早上八点'))).toBeUndefined();
  });
});
