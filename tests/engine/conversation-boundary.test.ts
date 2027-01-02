import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { Context, type PersonaContext, type UnifiedMessageEvent } from '../../src/contracts.ts';
import { installConversationBoundary, isBoundaryRequest, readBoundary, recordCheckpoint, runBoundaryRequest } from '../../src/engine/conversation-boundary.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { ingestAndEnrich } from '../../src/engine/graph.ts';
import { impulseFromEvent, viewerOf } from '../../src/engine/scope.ts';
import { changeMemoryTopic } from '../../src/ledger/memory-consent.ts';
import { initLedgerSchema } from '../../src/ledger/schema.ts';
import { settleInputs } from '../../src/ledger/turn-continuity.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';
import { createLiveHarness, groupEvent, privateEvent, webchatEvent, type LiveHarnessOptions } from './live-harness.ts';

const shared: PersonaContext = { personaId: 'main', memoryMode: 'shared' };
const independent: PersonaContext = { personaId: 'main', memoryMode: 'persona' };

async function setup(dbPath = ':memory:', install = true) {
  const ctx = new Context();
  await ctx.plugin(storage, { dbPath });
  const db = ctx.storage.db;
  onTestFinished(() => ctx.root.fiber.dispose());
  initLedgerSchema(db);
  if (install) installConversationBoundary(ctx);
  const effects = createEffectDispatcher({ db, platform: { async deliver({ scopeKey, adapterId }) {
    return { ok: true, adapterId: adapterId!, scopeKey, endpoint: 'onebot:private:u1', latencyMs: 1, degraded: [] };
  } } });
  const control = (text: string, owner = privateEvent(), personaContext = shared, signal = new AbortController().signal) => {
    const event = { ...owner, text };
    return runBoundaryRequest({ db, event, impulse: impulseFromEvent(event), personaContext, signal });
  };
  const view = (event = privateEvent(), persona = shared) => readBoundary(db, impulseFromEvent(event), persona);
  let message = 0;
  const send = async (event = privateEvent(), persona = shared, extra: UnifiedMessageEvent[] = [], copies = 1) => {
    const inputs = [event, ...extra].map(item => impulseFromEvent({ ...item, messageId: `in-${++message}` }));
    const impulse = inputs[0];
    const personaId = persona.memoryMode === 'persona' ? persona.personaId : undefined;
    for (const input of inputs) expect(ingestAndEnrich(db, input, personaId).persisted).toBe(true);
    const outcomes = await effects.dispatch(Array.from({ length: copies }, (_, i) => ({
      type: 'reply.send' as const, content: { text: `已经送达的回复${i}` }, scopeKey: impulse.scopeKey,
      adapterId: impulse.adapterId, threadId: event.threadId, impulseId: impulse.id, personaId,
    })));
    const replyIds = outcomes.flatMap(item => item.atomIds);
    expect(replyIds).toHaveLength(copies);
    const save = () => recordCheckpoint(db, impulse, persona, inputs.map(item => item.id), replyIds);
    save();
    return { impulse, replyIds, save };
  };
  return { db, ctx, control, view, send };
}

it('只识别独立指令和完整短句，不从引用、别名或解释性文字猜意图', () => {
  for (const line of ['/新话题', '/重置', '/上下文状态', '/恢复上下文', '/回退', '/回退 10', '换个话题', '开始新话题',
    '请重置上下文。', '回退上一轮', '回退最近两轮', '恢复上下文', '查看上下文状态']) expect(isBoundaryRequest(line), line).toBe(true);
  for (const line of ['“换个话题”', '他说换个话题', '栞汐，开始新话题', '重置', '/重置全群', '/重置 全群', '回退上一轮吗？',
    '怎么用 /回退 2', '/回退 1\n并清空数据', '/新话题以后别提', '确认恢复记忆', '撤销已执行的操作']) expect(isBoundaryRequest(line), line).toBe(false);
});

it('一轮多消息与多条已送达回复精确排除，保留群友、其他线程和后续新消息', async () => {
  const { db, control, view, send } = await setup();
  const me = groupEvent({ threadId: 'a', text: '这是一段不应进入检查点的原话' });
  const peer = groupEvent({ threadId: 'a', senderId: 'u2' });
  const other = groupEvent({ threadId: 'b' });
  await send(me);
  const last = await send(me, shared, [peer, me, other], 2);
  last.save();
  expect(control('/回退', me)).toContain('回退 1 轮');
  expect(view(me)).toEqual({ floorSeq: 0, excludedSeqs: [3, 5, 7, 8] });
  expect(view(peer)).toBeUndefined();
  expect(view(other)).toBeUndefined();
  expect(control('/回退 2', me)).toContain('仅有 1 轮');
  await send(me);
  expect(view(me)?.excludedSeqs).toEqual([3, 5, 7, 8]);
  expect(control('回退最近两轮', me)).toContain('回退 2 轮');
  expect(view(me)?.excludedSeqs).toEqual([1, 2, 3, 5, 7, 8, 9, 10]);
  expect(control('/恢复上下文', me)).toContain('已撤销');
  expect(view(me)?.excludedSeqs).toEqual([3, 5, 7, 8]);
  expect(control('/恢复上下文', me)).toContain('没有可撤销');
  expect(db.prepare('SELECT count(*) FROM atoms').pluck().get()).toBe(10);
  expect(JSON.stringify(db.prepare('SELECT * FROM conversation_boundaries').all())).not.toMatch(/原话|已经送达的回复/);
});

it('换话题只推进本人、实例、线程和当前人格的下限；恢复不改授权或被拒、被撤回的状态', async () => {
  const { db, control, view, send } = await setup();
  const event = groupEvent({ platform: 'telegram-red', botUid: '9', sessionId: 'telegram-red:group:100', threadId: '7' });
  await send(event, independent);
  expect(control('开始新话题', event, independent)).toContain('已为你');
  expect(view(event, independent)).toEqual({ floorSeq: 2, excludedSeqs: [] });
  for (const changes of [{ senderId: 'bob' }, { groupId: '101', sessionId: 'group:101' }, { threadId: '8' },
    { platform: 'telegram-blue', sessionId: 'telegram-blue:group:100' }]) expect(view({ ...event, ...changes }, independent)).toBeUndefined();
  expect(view(event, shared)).toBeUndefined();
  expect(view(event, { personaId: 'other', memoryMode: 'persona' })).toBeUndefined();
  expect(control('/回退', event, independent)).toContain('仅有 0 轮');
  await send(event, independent);
  expect(control('/回退', event, independent)).toContain('回退 1 轮');
  expect(view(event, independent)).toEqual({ floorSeq: 2, excludedSeqs: [3, 4] });
  expect(control('恢复上下文', event, independent)).toContain('已撤销');
  expect(view(event, independent)).toEqual({ floorSeq: 2, excludedSeqs: [] });

  await send();
  expect(control('/重置')).toContain('已为你');
  for (const state of ['blocked', 'recalled'] as const) {
    const input = impulseFromEvent(privateEvent());
    ingestAndEnrich(db, { ...input, meta: { ...input.meta, modelUse: 'pending' } });
    settleInputs(db, input.scopeKey, [input.id], state);
  }
  db.transaction(() => changeMemoryTopic(db, 'qq:private:u1', '工作', true, 1))();
  expect(control('/恢复上下文')).toContain('已撤销');
  expect(view()).toBeUndefined();
  expect(db.prepare("SELECT json_extract(meta,'$.modelUse') FROM atoms WHERE seq>6 ORDER BY seq").pluck().all()).toEqual(['blocked', 'recalled']);
  expect(db.prepare('SELECT DISTINCT topic FROM memory_consents').pluck().all()).toEqual(['工作']);
});

it('换话题按入站原话及其回复定界，别的话题和主聊天不能占用撤销位置', async () => {
  const { db, control, view, send } = await setup();
  const main = groupEvent({ platform: 'telegram', botUid: '9', sessionId: 'telegram:group:100' });
  const topic = { ...main, threadId: '7' };
  const other = { ...main, threadId: '8' };
  const peer = { ...topic, senderId: 'bob' };
  await send(peer, shared, [], 2);
  for (const empty of [main, other]) {
    expect(control('/重置', empty)).toContain('已经是新话题');
    expect(view(empty)).toBeUndefined();
  }
  expect(db.prepare('SELECT count(*) FROM conversation_boundaries').pluck().get()).toBe(1);
  await send(main);
  await send(other);
  expect(control('/重置', topic)).toContain('已为你');
  expect(view(topic)).toEqual({ floorSeq: 3, excludedSeqs: [] });
  expect(view(peer)).toBeUndefined();
  expect(control('/重置', main)).toContain('已为你');
  expect(view(main)?.floorSeq).toBe(5);
  await send(other);
  expect(control('/新话题', topic)).toContain('已经是新话题');
  expect(control('/恢复上下文', topic)).toContain('已撤销');
  expect(view(topic)).toBeUndefined();
  expect(view(main)?.floorSeq).toBe(5);
});

it('换话题不计其他适配器、可见性、人格或未授权的原话及其回复', async () => {
  const { db, control, view, send } = await setup();
  await send();
  await send(privateEvent(), independent);
  const held = await send();
  db.prepare("UPDATE atoms SET meta=json_set(meta,'$.modelUse','recalled') WHERE id=?").run(held.impulse.id);
  const input = impulseFromEvent(privateEvent());
  ingestAndEnrich(db, { ...input, adapterId: 'other' });
  const inFlight = impulseFromEvent(privateEvent());
  ingestAndEnrich(db, { ...inFlight, meta: { origin: 'inbound', modelUse: 'pending' } });
  db.prepare(`INSERT INTO atoms (id,kind,scope_key,visibility,adapter_id,content,author_id,meta,created_at)
    VALUES ('public','utterance','qq:private:u1','public','onebot','公开原话','u1','{"origin":"inbound"}',1)`).run();
  db.transaction(() => changeMemoryTopic(db, input.scopeKey, '工作', true, 1))();
  ingestAndEnrich(db, impulseFromEvent(privateEvent({ text: '工作情况' })));
  expect(control('/重置')).toContain('已为你');
  expect(view()).toEqual({ floorSeq: 2, excludedSeqs: [8] });
  settleInputs(db, inFlight.scopeKey, [inFlight.id]);
  expect(control('/新话题')).toContain('已经是新话题');
  expect(control('/恢复上下文')).toContain('已撤销');
  expect(view()).toBeUndefined();
});

it('只允许原地址本人直发，群聊要求真实艾特；旁听、转发、引用、别名地址与合成输入没有写权限', async () => {
  const { control, view, send } = await setup();
  await send();
  await send(groupEvent());
  for (const changes of [
    { forwarded: true }, { forwardIds: ['forward'] }, { segments: [{ type: 'node', data: {} }] }, { observeOnly: true },
    { quoted: {} }, { replyToId: 'm' }, { isReplyToBot: true }, { mentionsAll: true }, { synthetic: true }, { humanInput: true },
    { senderId: 'u2' }, { scopeKey: 'qq:private:u1', sessionId: 'private:u2' }, { callerId: 'job' }, { images: [{}] }, { botUid: 'u1' },
  ] satisfies Partial<UnifiedMessageEvent>[]) expect(control('/重置', privateEvent(changes))).toContain('请本人');
  for (const changes of [
    { isAtBot: false, senderRole: 'owner' }, { segments: [{ type: 'text', data: { text: '/重置' } }] },
    { botUid: '9', segments: [{ type: 'at', data: { qq: '8' } }] }, { groupId: '101' }, { scopeKey: 'qq:group:100:u1' },
    { platform: 'telegram', sessionId: 'telegram:group:100' }, { forwarded: true }, { synthetic: true, humanInput: true },
  ] satisfies Partial<UnifiedMessageEvent>[]) expect(control('/重置', groupEvent(changes))).toContain('请本人');
  expect(control('/重置', privateEvent(), shared, AbortSignal.abort())).toContain('请本人');
  expect(view()).toBeUndefined();
  expect(view(groupEvent())).toBeUndefined();
  const mention = groupEvent({ botUid: '9', segments: [{ type: 'at', data: { qq: '9' } }, { type: 'text', data: { text: '/重置' } }] });
  expect(control('/重置', mention)).toContain('已为你');
});

it('网页默认跳过记忆不落检查点；仅明确开记忆、受信网页本人能操作原会话', async () => {
  const { control, view, send } = await setup();
  const owner = webchatEvent({ humanInput: true, sessionId: 'private:client-1' });
  await send(owner);
  expect(control('/重置', { ...owner, skipMemory: true })).toContain('不保存');
  expect(control('/重置', { ...owner, humanInput: undefined })).toContain('请本人');
  expect(view(owner)).toBeUndefined();
  expect(control('/回退', owner)).toContain('回退 1 轮');
  expect(view(owner)?.excludedSeqs).toEqual([1, 2]);
  expect(view({ ...owner, skipMemory: true })).toEqual(view(owner));
  expect(view({ ...owner, sessionId: 'private:client-2' })).toBeUndefined();
});

it('越界参数不写入；未送达、关联不符和旁听的消息没有检查点', async () => {
  const { db, control, view, send } = await setup();
  const { replyIds } = await send(privateEvent({ observeOnly: true }));
  const input = impulseFromEvent(privateEvent());
  ingestAndEnrich(db, input);
  recordCheckpoint(db, input, shared, [input.id], []);
  recordCheckpoint(db, input, shared, [input.id], replyIds);
  expect(control('/回退')).toContain('仅有 0 轮');
  for (let i = 0; i < 10; i++) await send();
  for (const line of ['/回退 0', '/回退 -1', '/回退 11']) {
    expect(isBoundaryRequest(line)).toBe(true);
    expect(control(line)).toContain('1 到 10');
  }
  expect(view()).toBeUndefined();
  expect(control('/回退 10')).toContain('回退 10 轮');
  expect(view()?.excludedSeqs).toHaveLength(20);
});

it('回执不明和仍在处理的输入不能补造检查点，结算后重复记账不重复计轮', async () => {
  const { db, ctx, send, control } = await setup(':memory:', false);
  const first = await send();
  const second = await send();
  installConversationBoundary(ctx);
  db.prepare("UPDATE effect_outbox SET status='delivery_unknown' WHERE atom_id=?").run(first.replyIds[0]);
  db.prepare("UPDATE atoms SET meta=json_set(meta,'$.modelUse','pending') WHERE id=?").run(second.impulse.id);
  first.save();
  second.save();
  expect(control('/回退')).toContain('仅有 0 轮');
  settleInputs(db, second.impulse.scopeKey, [second.impulse.id]);
  second.save();
  second.save();
  expect(control('/回退 2')).toContain('仅有 1 轮');
  expect(control('/回退')).toContain('回退 1 轮');
});

it('重新打开同一账本后仍可查询与撤销，期间新对话不受影响', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kenshio-boundary-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.db');
  const first = await setup(path);
  await first.send();
  expect(first.control('/新话题')).toContain('新话题');
  await first.send();
  await first.ctx.root.fiber.dispose();
  const reopened = await setup(path);
  expect(reopened.view()).toEqual({ floorSeq: 2, excludedSeqs: [] });
  expect(reopened.control('/上下文状态')).toContain('/恢复上下文');
  expect(reopened.control('/恢复上下文')).toContain('已撤销');
  expect(reopened.view()).toBeUndefined();
  expect(reopened.control('/回退')).toContain('回退 1 轮');
  expect(reopened.view()?.excludedSeqs).toEqual([3, 4]);
});

it('未装配不能声称成功；已装配的边界损坏时关窗，表结构不兼容拒绝启动', async () => {
  const { db, ctx, control, view, send } = await setup(':memory:', false);
  await send();
  expect(view()).toBeUndefined();
  expect(control('/重置')).toContain('无法使用');
  installConversationBoundary(ctx);
  expect(control('/重置')).toContain('已为你');
  db.exec(`UPDATE conversation_boundaries SET current_view='{"floorSeq":-1,"excludedSeqs":[]}'`);
  expect(view()?.floorSeq).toBe(Number.MAX_SAFE_INTEGER);
  expect(control('/恢复上下文')).toContain('未确认变更');
  db.exec('ALTER TABLE conversation_boundaries ADD COLUMN invalid TEXT');
  expect(() => installConversationBoundary(ctx)).toThrow(/表结构/);
});

async function live(options: LiveHarnessOptions = {}) {
  const h = await createLiveHarness(options);
  onTestFinished(() => h.close());
  const prompt = () => JSON.stringify(h.llm.calls.at(-1)?.messages);
  const local = async (event: UnifiedMessageEvent) => {
    const sent = h.delivered.length;
    const calls = h.llm.calls.length;
    await h.send(event);
    expect(h.llm.calls, event.text).toHaveLength(calls);
    expect(h.delivered, event.text).toHaveLength(sent + 1);
    const content = h.delivered.at(-1)!.content;
    return typeof content === 'string' ? content : content.text ?? '';
  };
  return { ...h, prompt, local };
}

it('真实回合：换话题不重放旧窗或自动召回旧原文，明确检索和普通讨论仍可用', async () => {
  const { ctx, db, send, local, llm, prompt } = await live();
  llm.controller.reply = '旧答编号Q71';
  await send(privateEvent({ text: '蓝莓号的代号是夏日风铃' }));
  expect(await local(privateEvent({ text: '/新话题' }))).toContain('已为你');
  expect(await local(privateEvent({ text: '/上下文状态' }))).toContain('已换话题');
  llm.controller.reply = '新答编号Y86';
  await send(privateEvent({ text: '蓝莓号' }));
  expect(prompt()).not.toMatch(/夏日风铃|旧答编号Q71|\/新话题|\/上下文状态/);
  const viewer = viewerOf(privateEvent());
  const hits = ctx.recall.recall({ viewer, scopeKey: viewer.scopeKey, text: '蓝莓号' }).hits;
  expect(hits.some(hit => hit.content.includes('夏日风铃'))).toBe(true);
  await send(privateEvent({ text: '有人说换个话题，应该怎么回应？' }));
  expect(llm.calls).toHaveLength(3);
  expect(prompt()).toContain('新答编号Y86');
  expect(await local(privateEvent({ text: '/恢复上下文' }))).toContain('已撤销');
  await send(privateEvent({ text: '接下来聊别的' }));
  expect(prompt()).toContain('夏日风铃');
  expect(prompt()).toContain('旧答编号Q71');
  expect(JSON.stringify(db.prepare('SELECT content FROM atoms').all())).not.toMatch(/\/新话题|\/恢复上下文|\/上下文状态/);
});

it('真实回合：合并消息只算一轮，回退后保留前一轮和新消息，不能借普通短词重置', async () => {
  const { send, llm, prompt, local } = await live({ actorDebounceMs: 30 });
  await send(privateEvent({ text: '前一轮保留标记' }));
  llm.controller.reply = '合并回合答复';
  await Promise.all([send(privateEvent({ text: '合并原话一' })), send(privateEvent({ text: '合并原话二' }))]);
  expect(llm.calls).toHaveLength(2);
  expect(await local(privateEvent({ text: '/回退 1' }))).toContain('回退 1 轮');
  llm.controller.reply = '回退后的新答复';
  await send(privateEvent({ text: '重置' }));
  expect(llm.calls).toHaveLength(3);
  expect(prompt()).toContain('前一轮保留标记');
  expect(prompt()).not.toMatch(/合并原话|合并回合答复/);
  await send(privateEvent({ text: '新的对话' }));
  expect(prompt()).toContain('回退后的新答复');
  expect(prompt()).not.toMatch(/合并原话|合并回合答复/);
  expect(await local(privateEvent({ text: '/重置' }))).toContain('已为你');
  await send(privateEvent({ text: '最近如何' }));
  expect(prompt()).not.toMatch(/前一轮保留标记|回退后的新答复/);
});

it('真实群聊：未艾特的旁听、引用和昵称不能重置；真艾特也只改变本人后续请求', async () => {
  const { send, llm, local, prompt, delivered } = await live({ runnerConfig: { wakeWords: ['小灯'] } });
  await send(groupEvent({ text: '换个话题', isAtBot: false }));
  expect(delivered).toHaveLength(0);
  expect(llm.calls).toHaveLength(0);
  await send(groupEvent({ text: '共享群的旧现场标记' }));
  await send(groupEvent({ text: '小灯，换个话题', isAtBot: false }));
  await send(groupEvent({ text: '/重置', quoted: { text: '引用' }, replyToId: 'quoted' }));
  expect(await local(groupEvent({ text: '/上下文状态' }))).toContain('默认窗口');
  expect(await local(groupEvent({ text: '@Bot 换个话题' }))).toContain('已为你');
  await send(groupEvent({ text: '本人的新问题' }));
  expect(prompt()).not.toContain('共享群的旧现场标记');
  await send(groupEvent({ text: '其他人的新问题', senderId: 'u2' }));
  expect(prompt()).toContain('共享群的旧现场标记');
});

it('真实群聊：强制唤醒前缀和治理规则不被控制绕过，前缀与艾特齐全才执行', async () => {
  const { ctx, send, llm, local, prompt } = await live({ runnerConfig: { wakePrefixes: ['!'], chatWakePrefix: 'chat' } });
  const status = () => local(groupEvent({ text: '@Bot !chat /上下文状态' }));
  await send(groupEvent({ text: '@Bot !chat 群内旧话题' }));
  await send(groupEvent({ text: '@Bot 换个话题' }));
  expect(await status()).toContain('默认窗口');
  const remove = ctx.pipeline.registerTurnRule({ id: 'block-reset', resolve: () => ({ halt: 'deny' }) });
  await send(groupEvent({ text: '@Bot !chat /重置' }));
  remove();
  expect(await status()).toContain('默认窗口');
  expect(await local(groupEvent({ text: '@Bot !chat /重置' }))).toContain('已为你');
  expect(llm.calls).toHaveLength(1);
  await send(groupEvent({ text: '@Bot !chat 新消息' }));
  expect(prompt()).not.toContain('群内旧话题');
});

it('真实私聊：强制唤醒时不能裸重置，重复换话题不吞掉撤销位置', async () => {
  const { send, local, llm, prompt } = await live({ runnerConfig: {
    privateWakePrefixRequired: true, wakePrefixes: ['!'], chatWakePrefix: 'chat',
  } });
  const command = (text: string) => local(privateEvent({ text: `!chat ${text}` }));
  await send(privateEvent({ text: '!chat 只在旧窗口里' }));
  await send(privateEvent({ text: '/重置' }));
  expect(await command('/上下文状态')).toContain('默认窗口');
  expect(await command('换个话题')).toContain('已为你');
  expect(await command('/重置')).toContain('已经是新话题');
  expect(await command('/恢复上下文')).toContain('已撤销');
  expect(llm.calls).toHaveLength(1);
  await send(privateEvent({ text: '!chat 接着说' }));
  expect(prompt()).toContain('只在旧窗口里');
});
