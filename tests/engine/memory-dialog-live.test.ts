import { expect, it, onTestFinished, vi } from 'vitest';
import type { ActorScheduler, PipelineRequest } from '../../src/contracts.ts';
import type { ControlledSteerScheduler } from '../../src/engine/actor.ts';
import { turnInputObserved } from '../../src/engine/contracts.ts';
import { createProactiveFeedback, createProactiveInputObserver } from '../../src/engine/proactive/feedback.ts';
import { createProactiveConfigStore } from '../../src/ledger/proactive-config.ts';
import { isDialogControl } from '../../src/engine/memory-dialog.ts';
import { impulseFromEvent, viewerOf } from '../../src/engine/scope.ts';
import { compileTurnMemory } from '../../src/engine/turn-memory.ts';
import { composeTurnReply } from '../../src/engine/turn-reply.ts';
import { traceImpulse } from '../../src/engine/turn-trace.ts';
import { changeQualityPolicy, qualityConsent } from '../../src/ledger/quality.ts';
import { readMemoryEvidence } from '../../src/ledger/evidence.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import type { QualityReport } from '../../src/shared/memory-quality.ts';
import { createLiveHarness, groupEvent, privateEvent, type LiveHarnessOptions } from './live-harness.ts';

const key = 'qq:private:u1';
const question = '我喜欢哪种手冲咖啡？';
async function setup(opts: LiveHarnessOptions = {}) {
  const h = await createLiveHarness(opts);
  onTestFinished(() => h.close());
  async function speak(text: string) {
    const previous = h.delivered.length;
    await h.send(privateEvent({ text }));
    expect(h.delivered.length).toBe(previous + 1);
    const content = h.delivered.at(-1)!.content;
    return typeof content === 'string' ? content : content.text ?? '';
  }
  async function confirm(text: string) {
    const answer = await speak(text);
    const code = /确认记忆 [0-9A-F]{8}/.exec(answer);
    expect(code, answer).not.toBeNull();
    return speak(code![0]);
  }
  const api = createCognitiveApi({ db: h.db, cognitive: h.ctx.cognitive, recall: h.ctx.recall });
  const path = '/api/cognitive/memory-quality';
  const report = async () => (await api.handle({ method: 'GET', path, query: { scopeKey: key } })).body as QualityReport;
  const post = async (input: Record<string, unknown>) => api.handle({ method: 'POST', path, body: { scopeKey: key, confirm: true, ...input } });
  return { ...h, speak, confirm, api, report, post };
}

it('does not record group codes on ignore, wait, observe or normal delivery, including passive listeners', async () => {
  const { ctx, db, send, llm } = await setup({ runnerConfig: { ignoreAtAll: true, cooldownMs: 60_000 } });
  const input = vi.fn();
  const passive = vi.fn();
  const lifecycle = vi.fn();
  ctx.on(turnInputObserved, input);
  ctx.on('turn/observed', passive);
  ctx.on('bot/message-observe', passive);
  ctx.on('turn/started', lifecycle);
  ctx.on('turn/completed', lifecycle);
  await send(groupEvent({ text: '@Bot 确认关心 731562', mentionsAll: true }));
  await send(groupEvent({ text: '确认记忆 DEADBEEF', isAtBot: false }));
  await send(groupEvent({ text: '@Bot /确认记忆 DEADBEEF', raw: { text: 'DEADBEEF' } }));
  await send(groupEvent({ text: '确认恢复关心731562' }));
  const traces = db.prepare('SELECT outcome,error,impulse_json FROM turn_traces ORDER BY rowid').all();
  expect(traces).toMatchObject([{ error: 'mention_all_ignored' }, { outcome: 'observed' }, { outcome: 'committed' }, { error: 'cooldown' }]);
  expect(input).not.toHaveBeenCalled();
  expect(passive).not.toHaveBeenCalled();
  expect(lifecycle).toHaveBeenCalledTimes(2);
  expect(JSON.stringify([traces, lifecycle.mock.calls])).not.toMatch(/DEADBEEF|731562/);
  expect(db.prepare('SELECT COUNT(*) FROM atoms').pluck().get()).toBe(0);
  expect(db.prepare('SELECT COUNT(*) FROM fts_atoms').pluck().get()).toBe(0);
  expect(llm.calls).toHaveLength(0);
});

it('honors both bare and prefixed private controls without opening ordinary chat or allowing guard rewrites', async () => {
  const { ctx, confirm, speak, send, db, llm } = await setup({ runnerConfig: {
    privateWakePrefixRequired: true, wakePrefixes: ['!'], chatWakePrefix: 'chat',
  } });
  await send(privateEvent({ text: '普通问候' }));
  await send(privateEvent({ text: '好的，晚上七点吧' }));
  expect(await confirm('!chat 记住，我喜欢红茶。')).toContain('已记住');
  expect(await speak('你还记得我什么？')).toContain('红茶');
  const proposal = await speak('明天晚上七点关心我的面试');
  const code = proposal.match(/确认关心 \d{6}/)![0];
  const remove = ctx.pipeline.registerGuard('rewrite', async event => { event.text = '另一个请求'; });
  expect(await speak(`!chat ${code}`)).toContain('单独发送');
  expect(db.prepare('SELECT COUNT(*) FROM companion_consents').pluck().get()).toBe(0);
  remove();
  expect(await speak(`!chat ${code}`)).toContain('一次性授权');
  expect(await speak('最近不要主动找我')).toContain('已暂停');
  expect(llm.calls).toHaveLength(0);
  await speak('!chat 普通问候');
  expect(llm.calls).toHaveLength(1);
  expect(JSON.stringify(llm.calls)).not.toContain(code);
});

it('isolates addressed codes during debounce and while an actor is generating', async () => {
  const { ctx, send, llm, db } = await setup({ actorDebounceMs: 30 });
  const actor = ctx.actor as ActorScheduler & ControlledSteerScheduler;
  const steer = vi.spyOn(actor, 'steer');
  await Promise.all([send(groupEvent({ text: '今天怎么样' })), send(groupEvent({ text: '@Bot 确认记忆 DEADBEEF' }))]);
  expect(llm.calls).toHaveLength(1);
  const chat = llm.service.chat;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  vi.spyOn(llm.service, 'chat').mockImplementationOnce(async req => { started(); await gate; return chat(req); });
  const running = send(groupEvent({ text: '下一条消息' }));
  await ready;
  const queued = ctx.ingress.submit(groupEvent({ botUid: '867', text: '@867 确认关心 731562' }));
  try {
    await expect.poll(() => steer.mock.calls.length > 0 || actor.pending('qq:group:100') > 0).toBe(true);
  } finally { release(); }
  await Promise.all([running, queued]);
  expect(steer).not.toHaveBeenCalled();
  expect(llm.calls).toHaveLength(2);
  expect(JSON.stringify([llm.calls, db.prepare('SELECT content FROM atoms').all(),
    db.prepare('SELECT impulse_json FROM turn_traces').all()])).not.toMatch(/DEADBEEF|731562/);
});

it('never treats opt-outs as positive feedback or reads a broken system clock for untimed controls', async () => {
  const timezone = vi.fn(() => { throw new Error('system settings unavailable'); });
  const { ctx, db, speak, confirm, llm } = await setup({ timezone });
  expect(changeQualityPolicy(db, key, 0, 'arm')).toBe(true);
  expect(await confirm('开启质量评测')).toContain('已同意');
  const feedback = createProactiveFeedback({ db });
  const config = createProactiveConfigStore(db);
  ctx.on(turnInputObserved, createProactiveInputObserver(db, config, feedback));
  feedback.recordDelivery({ scopeKey: key, impulseId: 'example', actionTier: 'text' });
  expect(await speak('以后不要记我的工作情况')).toContain('已限制');
  expect(await speak('关闭质量评测')).toContain('撤回');
  expect(await speak('最近不要主动找我')).toContain('已暂停');
  expect(timezone).not.toHaveBeenCalled();
  expect(db.prepare('SELECT status,value_multiplier FROM proactive_feedback').get()).toEqual({ status: 'sent', value_multiplier: 1 });
  expect(llm.calls).toHaveLength(0);
  await speak('谢谢你的来信');
  expect(db.prepare('SELECT status FROM proactive_feedback').pluck().get()).toBe('replied');
});

it('observes a time reply exactly once on chat fallback and lets a pending waiter consume it', async () => {
  const { ctx, db, send, llm, delivered } = await setup();
  const input = vi.fn();
  const observe = vi.fn();
  ctx.on(turnInputObserved, input);
  ctx.on('bot/message-observe', observe);
  const feedback = createProactiveFeedback({ db });
  ctx.on(turnInputObserved, createProactiveInputObserver(db, createProactiveConfigStore(db), feedback));
  feedback.recordDelivery({ scopeKey: key, impulseId: 'time-check', actionTier: 'text' });
  const filter = vi.fn(() => true);
  const waiting = ctx.pipeline.waitNextReply({ sessionId: 'private:u1', senderId: 'u1', filter, timeoutMs: 2000 });
  const text = '好的，晚上七点吧';
  await send(privateEvent({ text }));
  expect(input).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledOnce();
  expect(filter).toHaveBeenCalledOnce();
  expect((await waiting)?.text).toBe(text);
  expect(db.prepare('SELECT status FROM proactive_feedback').pluck().get()).toBe('replied');
  expect(db.prepare('SELECT error FROM turn_traces').pluck().get()).toBe('wait_next_reply');
  expect(db.prepare('SELECT content FROM atoms').pluck().all()).toEqual([text]);
  expect(llm.calls).toHaveLength(0);
  expect(delivered).toHaveLength(0);
  await send(privateEvent({ text: '可以，明天下午三点' }));
  expect(input).toHaveBeenCalledTimes(2);
  expect(observe).toHaveBeenCalledTimes(2);
  expect(llm.calls).toHaveLength(1);
});

it('does not let a waiter or reply observers see an actual indirect proposal or confirmation', async () => {
  const { ctx, send, speak, llm } = await setup();
  await speak('明天我要去面试，有点紧张');
  const seen = vi.fn();
  ctx.on(turnInputObserved, seen);
  ctx.on('bot/message-observe', seen);
  const filter = vi.fn(() => true);
  const waiting = ctx.pipeline.waitNextReply({ sessionId: 'private:u1', filter, timeoutMs: 2000 });
  const proposal = await speak('好的，晚上七点吧');
  expect(proposal).toContain('确认关心');
  expect(await speak(proposal.match(/确认关心 \d{6}/)![0])).toContain('一次性授权');
  expect(seen).not.toHaveBeenCalled();
  expect(filter).not.toHaveBeenCalled();
  await send(privateEvent({ text: '普通答复' }));
  expect((await waiting)?.text).toBe('普通答复');
  expect(llm.calls).toHaveLength(1);
});

it('routes optional recognition to the selected bot and model, while an indirect message with a file is chat', async () => {
  const { ctx, send, speak, llm } = await setup();
  ctx.pipeline.registerTurnRule({ id: 'model-choice', resolve: () => ({ model: { uid: 'demo/owner' } }) });
  await speak('允许模型识别关心：我明天要参加面试');
  expect(llm.calls[0]).toMatchObject({ botId: 'onebot', callerId: 'companion-classify', model: { uid: 'demo/owner' }, tools: [] });
  await send(privateEvent({ text: '好的，晚上七点吧', files: [{ name: 'note.txt', data: Buffer.from('demo'), mime: 'text/plain' }] }));
  expect(llm.calls).toHaveLength(2);
  expect(JSON.stringify(llm.calls[1]?.messages)).toContain('晚上七点');
});

it('keeps personal confirmations separate from generation, memory search and replay, then recalls only the confirmed fact', async () => {
  const { speak, ctx, db, llm } = await setup();
  const request = '记住，我喜欢浅烘的手冲咖啡。';
  const reply = await speak(request);
  expect(ctx.cognitive.recentAtoms(key)).toHaveLength(0);
  const code = /确认记忆 [0-9A-F]{8}/.exec(reply)![0];
  const saved = await speak(code);
  const seq = saved.match(/#\d+/)![0];
  expect(await speak(code)).toContain('已失效');
  expect(await speak('你还记得我什么？')).toContain('浅烘');
  expect(await speak(`为什么知道 ${seq}？`)).toContain('我喜欢浅烘');
  expect(llm.calls).toHaveLength(0);
  const traces = db.prepare('SELECT impulse_json FROM turn_traces').pluck().all();
  expect(JSON.stringify(traces)).not.toMatch(/手冲|确认记忆|为什么知道/);
  expect(db.prepare('SELECT count(*) FROM effect_outbox WHERE reply_snapshot IS NOT NULL').pluck().get()).toBe(0);
  await speak(question);
  const prompt = JSON.stringify(llm.calls[0]!.messages);
  expect(prompt).toContain('浅烘');
  expect(prompt).not.toMatch(/记住，我|确认记忆|为什么知道/);
  expect(ctx.cognitive.recentAtoms(key, { kinds: ['claim'] })).toHaveLength(1);
  // The confirmed preference alone is not proof of an unrelated attribute.
  await speak('手冲咖啡的保质期限是多少？');
  expect(JSON.stringify(llm.calls.at(-1)?.messages).split('### 自动工作记忆').at(-1)).not.toContain('浅烘');
});

it('routes first-person requests to confirmation, never to the automatic save tool or a simulated WebChat identity', async () => {
  const { speak, send, db, llm, delivered } = await setup();
  const text = '记住我周六有空';
  await send(privateEvent({ platform: 'webchat', sessionId: 'private:u01', senderId: 'u01', text }));
  expect(JSON.stringify(delivered)).not.toContain('确认记忆');
  expect(await speak(text)).toMatch(/确认记忆 [A-F0-9]{8}/);
  expect(await speak('取消记忆')).toContain('已取消');
  expect(llm.calls).toHaveLength(0);
  expect(db.prepare('SELECT COUNT(*) FROM atoms').pluck().get()).toBe(0);
});

it('uses a confirmed nickname only in the private dynamic segment and honors corrections and removal', async () => {
  const { confirm, speak, llm } = await setup();
  const first = await confirm('记住，我不喜欢别人叫我全名，以后叫我小林就好。');
  const seq = first.match(/#\d+/)![0];
  await speak('给我推荐一本新书');
  expect(JSON.stringify(llm.calls[0]!.messages)).toContain('本人确认的称呼：\\"小林\\"');
  const second = await confirm(`把 ${seq} 改为 叫我小舟`);
  await speak('明天读点什么？');
  expect(llm.calls[1]!.systemPrompt).toEqual(llm.calls[0]!.systemPrompt);
  expect(JSON.stringify(llm.calls[1]!.messages)).toContain('小舟');
  expect(JSON.stringify(llm.calls[1]!.messages)).not.toContain('小林');
  await confirm(`忘记 ${second.match(/#\d+/g)!.at(-1)}`);
  await speak('帮我列一个清单');
  expect(JSON.stringify(llm.calls[2]!.messages)).not.toContain('本人确认的称呼');
});

it('applies the owner veto to the prompt, authorized cross-group results, tools, FTS and embedding backfill', async () => {
  const { speak, db, ctx, llm, backfill, api } = await setup({ vector: true });
  const viewer = viewerOf(privateEvent());
  const scope = { scopeKey: key, visibility: 'private' } as const;
  ctx.cognitive.coreBlocks.upsert({ ...scope, key: 'profile:summary', label: '简介', content: '旧公司代号蓝莓号' });
  const old = ctx.cognitive.appendClaim({ ...scope, content: '公司代号蓝莓号', subjectKey: 'project' });
  const group = 'qq:group:203';
  ctx.cognitive.privacy.grantMembership({ scopeKey: group, uid: 'u1', alias: 'Alice', lastSeen: Date.now() });
  const other = ctx.cognitive.appendClaim({ scopeKey: group, visibility: 'group_shared', content: '工作代号蓝莓号', subjectKey: 'project' });
  const recall = () => ctx.recall.recall({ viewer, scopeKey: key, text: '蓝莓号' }).hits.map(hit => hit.atomId);
  expect(recall()).toEqual(expect.arrayContaining([old.id, other.id]));
  expect(await speak('以后不要记我的工作情况')).toContain('已限制');
  expect(recall()).toEqual([]);
  expect(readMemoryEvidence(db, ctx.cognitive.privacy, { viewer, atomId: other.id })).toBe('not_found');
  const embed = vi.spyOn(llm.service, 'embed');
  await backfill!.runOnce();
  expect(embed.mock.calls.flatMap(([req]) => req.texts)).not.toContain(old.content);
  expect((await api.handle({ path: '/api/cognitive/recall-lab', method: 'POST',
    body: { scopeKey: key, text: '公司', useEmbedding: true } })).status).toBe(403);
  llm.controller.toolCallsQueue.push([{ id: 'veto', name: 'memory_save', args: { content: '公司提供班车' } }]);
  await speak('我在新公司上班了');
  expect(ctx.cognitive.recentAtoms(key).some(row => row.content === '公司提供班车')).toBe(false);
  expect(ctx.cognitive.recentAtoms(key).find(row => row.content === '我在新公司上班了')?.meta.sessionOnly).toBe(true);
  await speak('还记得蓝莓号吗？');
  expect(JSON.stringify(llm.calls.at(-1))).not.toMatch(/公司|工作代号|班车/);
});

it('collects only future successful private turns after double consent, rechecks evidence and clears on withdrawal', async () => {
  const { speak, report, post, confirm, send, db, llm } = await setup();
  await speak('授权之前的记录');
  expect((await report()).summary.total).toBe(0);
  expect((await post({ action: 'arm', revision: 0 })).status).toBe(200);
  await speak('管理端仅开放入口');
  expect((await report()).summary.total).toBe(0);
  expect(await confirm('开启质量评测')).toContain('已同意');
  expect(await confirm('记住，我喜欢浅烘的手冲咖啡。')).toContain('已记住');
  await send(privateEvent({ text: '不要记录本条', skipMemory: true }));
  llm.controller.failNext = true;
  await speak('模型失败的回合');
  await speak(question);
  const before = await report();
  expect(before.summary).toMatchObject({ total: 1, chat: 1, matched: 1, annotated: 0 });
  const { id, revision: sampleRevision, estimatedTokens } = before.items[0]!;
  expect(estimatedTokens).toBeGreaterThan(0);
  const revision = before.consent.revision;
  const review = await post({ action: 'review', revision, sampleRevision, id });
  expect(review).toMatchObject({ status: 200, body: { question, reply: '收到啦', evidence: [expect.stringContaining('浅烘')] } });
  const rating = { action: 'rate', revision, sampleRevision, id, labels: { correct: true, confused: false } };
  expect((await post(rating)).status).toBe(200);
  expect((await post(rating)).status).toBe(409);
  const summary = await post({ action: 'export', revision });
  expect(summary.body).toMatchObject({ summary: { annotated: 1, metrics: { correct: { yes: 1, rated: 1 }, confused: { yes: 0, rated: 1 } } } });
  expect(JSON.stringify(summary.body)).not.toMatch(/浅烘|咖啡|收到啦|qq:private|trace-/);
  expect(JSON.stringify(db.prepare('SELECT * FROM quality_samples').all())).not.toMatch(/浅烘|咖啡|收到啦|qq:private/);
  expect(await speak('关闭质量评测')).toContain('已撤回');
  expect((await report()).summary.total).toBe(0);
  expect((await post({ action: 'review', revision, sampleRevision: 1, id })).status).not.toBe(200);
});

it('does not sample a completed response after authorization is revoked and re-granted during inference', async () => {
  const { confirm, speak, db, llm, report } = await setup();
  expect(changeQualityPolicy(db, key, 0, 'arm')).toBe(true);
  await confirm('开启质量评测');
  const chat = llm.service.chat;
  vi.spyOn(llm.service, 'chat').mockImplementationOnce(async req => {
    const { revision } = qualityConsent(db, key);
    expect(changeQualityPolicy(db, key, revision, 'pause')).toBe(true);
    expect(changeQualityPolicy(db, key, revision + 1, 'resume')).toBe(true);
    return chat(req);
  });
  expect(await speak(question)).toContain('收到啦');
  expect((await report()).summary.total).toBe(0);
});

it('separates appointment consent from proactive settings and does not send a follow-up during setup', async () => {
  const { speak, db, llm } = await setup();
  const proposal = await speak('明天晚上七点关心我的面试');
  const code = proposal.match(/确认关心 \d{6}/)![0];
  expect(db.prepare('SELECT COUNT(*) FROM care_appointments').pluck().get()).toBe(0);
  expect(await speak(code)).toContain('一次性授权');
  expect(db.prepare('SELECT COUNT(*) FROM companion_consents').pluck().get()).toBe(1);
  expect(db.prepare('SELECT COUNT(*) FROM care_policies').pluck().get()).toBe(0);
  expect(db.prepare('SELECT COUNT(*) FROM proactive_config').pluck().get()).toBe(0);
  expect(await speak('最近不要主动找我')).toContain('已暂停');
  expect(db.prepare('SELECT COUNT(*) FROM companion_consents').pluck().get()).toBe(0);
  expect(llm.calls).toHaveLength(0);
});

it('keeps command codes out of traces, handles empty model replies and aborts before memory assembly', async () => {
  const { db, ctx } = await setup();
  const event = privateEvent({ text: '确认记忆 DEADBEEF' });
  const impulse = impulseFromEvent(event);
  expect(isDialogControl(impulse)).toBe(true);
  expect(JSON.stringify(traceImpulse(impulse, true))).not.toContain('DEADBEEF');
  expect(composeTurnReply({ text: '', aborted: false, toolTurns: 0, outboundImages: [], outboundFiles: [], deliverables: [] }, impulse, {})).toBeUndefined();
  const signal = AbortSignal.abort();
  const req: PipelineRequest = { event, signal, platformScopeKey: key, contextSlots: {}, decision: { decidedBy: {} }, tools: [], history: [] };
  const compiled = await compileTurnMemory({ db, ctx, pipeline: ctx.pipeline, workingMemory: ctx.workingMemory, req, impulse,
    scopeKey: key, viewer: viewerOf(event), personaContext: { personaId: 'kenshio', memoryMode: 'shared' }, entries: [],
    getRecall: () => undefined, signal, log: { warn: vi.fn(), info: vi.fn() }, now: Date.now, scheduled: false, turnConfig: {} });
  expect(compiled).toBeUndefined();
});
