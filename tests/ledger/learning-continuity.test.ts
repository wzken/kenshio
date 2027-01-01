import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import { Context, type ChatRequest, type ChatResult } from '../../src/contracts.ts';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { installDreamScheduler } from '../../src/ledger/dream-scheduler.ts';
import { installLearningHolds } from '../../src/ledger/learning-holds.ts';
import { createProfileSynthesizer } from '../../src/ledger/profile-synthesizer.ts';
import { createReconciliation } from '../../src/ledger/reconciliation.ts';
import { assertLedgerLayout, initLedgerSchema } from '../../src/ledger/schema.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { classifyTemporalClaim, isStableProfileClaim } from '../../src/ledger/temporal-claim.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';
import { createFakeLlm } from '../engine/live-harness.ts';

const scopeKey = 'qq:private:lin';
const partition = { scopeKey, visibility: 'private' } as const;
const at = Date.parse('2026-12-31T15:00:00Z');
const day = 86_400_000;
const refusal = (filterStage?: string) => Object.assign(new Error('不能落盘的正文'), { code: 'CONTENT_FILTER', filterStage });

async function setup(install = true) {
  const ctx = new Context();
  await ctx.plugin(storage, { dbPath: ':memory:' });
  onTestFinished(() => ctx.root.fiber.dispose());
  const db = ctx.storage.db;
  initLedgerSchema(db);
  if (install) installLearningHolds(ctx.storage);
  const ledger = createCognitiveLedger(db);
  const chat = vi.fn(async (_request: ChatRequest): Promise<ChatResult> => ({ text: '{}' }));
  let time = at;
  const options = { db, llm: { ...createFakeLlm().service, chat }, now: () => time, timezone: 'Asia/Shanghai',
    budget: () => ({ day: 'test', spent: 0, limit: 1000, remaining: 1000 }), recordUsage: () => 0 };
  const say = (content: string, modelUse?: string, personaId?: string, createdAt = at) => ledger.appendUtterance({
    ...partition, personaId, authorId: 'lin', content, createdAt, meta: { origin: 'inbound', modelUse },
  });
  const holds = () => db.prepare('SELECT * FROM memory_learning_holds ORDER BY atom_seq').all();
  const advance = (ms: number) => { time += ms; };
  return { ctx, db, ledger, chat, options, say, advance, holds };
}

it.each(['table', 'index'])('既有插件缺少 %s 时拒绝装配，不悄悄补建', async object => {
  const { ctx, db } = await setup();
  const name = object === 'table' ? 'memory_learning_holds' : 'idx_learning_holds_partition';
  db.exec(object === 'table' ? 'DROP TABLE memory_learning_holds' : 'DROP INDEX idx_learning_holds_partition');
  expect(() => installLearningHolds(ctx.storage)).toThrow();
  expect(db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name)).toBeUndefined();
});

it('调度报告把已持久搁置的批次单列为暂缓，手动重试不会重送', async () => {
  const { say, options, chat } = await setup();
  say('这批不能反复发送');
  chat.mockRejectedValueOnce(refusal('input'));
  vi.useFakeTimers();
  const worker = installDreamScheduler({ ...options, partitions: 1, scanMs: 1000, maintenanceMs: 5000,
    log: { level: 'info', info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } });
  try {
    const report = () => worker.snapshot(scopeKey);
    expect(worker.command({ action: 'run', scopeKey, confirm: 'shared', revision: report().revision })).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    const run = report().history[0]!;
    expect(run.stages[0]).toMatchObject({ status: 'partial', deferred: 1, errors: 0, written: 0 });
    expect(worker.command({ action: 'retry', runId: run.id, scopeKey, confirm: 'shared', revision: report().revision })).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(report().history[0]?.status).toBe('done');
  } finally {
    await worker.stop();
    vi.useRealTimers();
  }
});

it.each(['input', 'output', undefined] as const)('拒绝阶段 %s：默认十条整体搁置，重开后第十一条及独立人格继续', async stage => {
  const { ctx, db, ledger, chat, options, say, holds } = await setup();
  const first = say('第一批原话不复制到回执');
  const separate = say('独立人格不共享游标', undefined, 'one');
  const omitted = say('你好');
  const batch = [first, ...Array.from({ length: 8 }, (_, i) => say(`第一批咖啡偏好 ${i}`))];
  const next = say('第十一条，改喝茶');
  chat.mockRejectedValueOnce(refusal(stage));
  const result = await createDistiller(options).distillPartition(scopeKey, null);
  expect(result).toMatchObject({ ok: false, claims: 0, processed: 10, cursor: batch.at(-1)!.seq });
  expect(result.retryAt).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain('不能落盘的正文');
  expect(chat).toHaveBeenCalledTimes(1);
  expect(db.prepare('SELECT * FROM distill_backoff').all()).toEqual([]);
  expect(holds()).toEqual(batch.map(({ seq }) => ({ batch_id: expect.any(String), scope_key: scopeKey, persona_id: null,
    atom_seq: seq, task: 'distill', filter_stage: stage ?? 'unknown', created_at: at })));
  expect(db.prepare('SELECT count(DISTINCT batch_id) FROM memory_learning_holds').pluck().get()).toBe(1);
  expect(ledger.getAtom(first.id)).toMatchObject({ content: first.content, isActive: true, meta: { origin: 'inbound' } });
  for (const atom of [first, separate, omitted]) expect(ledger.getAtom(atom.id)?.meta.modelUse).toBeUndefined();
  installLearningHolds(ctx.storage);
  const reopened = new Database(db.serialize());
  onTestFinished(() => { reopened.close(); });
  expect(assertLedgerLayout(reopened)).toBe('current');
  const worker = createDistiller({ ...options, db: reopened });
  expect(await worker.distillPartition(scopeKey, null)).toMatchObject({ ok: true, processed: 1, cursor: next.seq });
  expect(await worker.distillPartition(scopeKey, 'one')).toMatchObject({ ok: true, processed: 1, cursor: separate.seq });
  expect(chat.mock.calls[1]![0].messages.at(-1)?.content).toContain(next.content);
  expect(chat.mock.calls[2]![0].messages.at(-1)?.content).toContain(separate.content);
  expect(await worker.pruneWithEpisodes({ now: at + day * 10 })).toBe(3);
  expect(JSON.stringify(chat.mock.calls.slice(1))).not.toContain('第一批');
  expect(chat).toHaveBeenCalledTimes(3);
  expect(reopened.prepare('SELECT seq FROM atoms WHERE is_active=1 ORDER BY seq').pluck().all()).toEqual(batch.map(row => row.seq));
});

it('未结算时只取此前的前缀；不会抢占其他人格的扫描名额，也不重送已阻止或未确定的原话', async () => {
  const { db, say, options, chat } = await setup();
  const first = say('正常的较早原话');
  const barrier = say('待定原话完成后可见', 'pending');
  say('这条不可入模', 'blocked');
  say('那条也不可入模', 'uncertain');
  const nextBarrier = say('后一个待定', 'pending');
  const last = say('最后一条正常发言');
  say('另外人格有积压', undefined, 'two');
  const worker = createDistiller(options);
  expect(worker.pendingPartitions(1)).toEqual([{ scopeKey, personaId: null }]);
  expect(await worker.distillPartition(scopeKey, null)).toMatchObject({ ok: true, cursor: first.seq });
  expect(await worker.distillPartition(scopeKey, null)).toMatchObject({ processed: 0 });
  expect(worker.pendingPartitions(1)).toEqual([{ scopeKey, personaId: 'two' }]);
  db.prepare("UPDATE atoms SET meta=json_remove(meta,'$.modelUse') WHERE id=?").run(barrier.id);
  expect(await worker.distillPartition(scopeKey, null)).toMatchObject({ processed: 1, cursor: barrier.seq });
  expect(chat.mock.calls[1]![0].messages.at(-1)?.content).toContain(barrier.content);
  db.prepare("UPDATE atoms SET meta=json_set(meta,'$.modelUse','blocked') WHERE id=?").run(nextBarrier.id);
  expect(await worker.distillPartition(scopeKey, null)).toMatchObject({ processed: 1, cursor: last.seq });
  expect(JSON.stringify(chat.mock.calls)).not.toMatch(/不可入模|后一个待定|另外人格/u);
});

it('故障消息中仅有拒绝字样仍按故障退避；真正拒绝后清掉本分区旧退避', async () => {
  const { db, say, options, chat, advance, holds } = await setup();
  const first = say('固定周二游泳');
  chat.mockRejectedValueOnce(new Error('CONTENT_FILTER in response text')).mockRejectedValueOnce(refusal('bad'));
  const worker = createDistiller(options);
  expect(await worker.distill(scopeKey)).toMatchObject({ ok: false, retryAt: at + 60_000 });
  expect(await worker.distill(scopeKey)).toMatchObject({ skipped: 'backoff' });
  expect(holds()).toEqual([]);
  advance(60_000);
  expect(await worker.distill(scopeKey)).toMatchObject({ cursor: first.seq, ok: false });
  expect(holds()).toMatchObject([{ filter_stage: 'unknown' }]);
  expect(db.prepare('SELECT * FROM distill_backoff').all()).toEqual([]);
});

it.each(['缺表', '事务失败'])('搁置存储%s不能假装成功或跳过证据', async condition => {
  const { db, say, options, chat, holds } = await setup(condition !== '缺表');
  say('应当保留的第一条');
  if (condition === '事务失败') db.exec(`CREATE TRIGGER forbid_cursor BEFORE INSERT ON distill_cursor
    BEGIN SELECT RAISE(ABORT, 'cursor blocked'); END`);
  chat.mockRejectedValueOnce(refusal());
  const result = await createDistiller(options).distill(scopeKey);
  expect(result).toMatchObject({ ok: false, processed: 0, error: '无法保存整理搁置记录', retryAt: at + 60_000 });
  expect(db.prepare('SELECT * FROM distill_cursor').all()).toEqual([]);
  if (condition !== '缺表') expect(holds()).toEqual([]);
  expect(JSON.stringify(db.prepare('SELECT * FROM distill_backoff').all())).not.toContain('不能落盘的正文');
});

it('拒绝的情景不再进扫描或相邻窗口，不剪原话；另一个时间窗仍可完成', async () => {
  const { db, say, options, chat, holds } = await setup();
  const early = Array.from({ length: 4 }, (_, i) => say(`早场活动 ${i}`, undefined, undefined, at - 5 * 3_600_000));
  const later = Array.from({ length: 4 }, (_, i) => say(`晚场活动 ${i}`));
  db.prepare('INSERT INTO distill_cursor VALUES(?,?,?)').run(scopeKey, later.at(-1)!.seq, at);
  chat.mockRejectedValueOnce(refusal('output')).mockResolvedValueOnce({ text: '晚场活动结束' });
  const worker = createDistiller(options);
  expect(await worker.pruneWithEpisodes({ now: at + 10 * day })).toBe(4);
  expect(holds()).toMatchObject(early.map(({ seq }) => ({ task: 'episodes', filter_stage: 'output', atom_seq: seq })));
  expect(await worker.pruneWithEpisodes({ sharedScope: scopeKey, now: at + 11 * day })).toBe(0);
  expect(chat).toHaveBeenCalledTimes(2);
  expect(chat.mock.calls[1]![0].messages.at(-1)?.content).not.toContain('早场');
  expect(db.prepare('SELECT seq FROM atoms WHERE is_active=1 AND kind=\'utterance\' ORDER BY seq').pluck().all()).toEqual(early.map(row => row.seq));
});

it('被拒绝的协调对在全局回绕和手动整理时都不会换配对试探；后续主题不受影响', async () => {
  const { db, ledger, say, options, chat, holds } = await setup();
  const pair = (name: string) => Array.from({ length: 2 }, () => ledger.appendClaim({ ...partition, subjectKey: name,
    content: `喜欢${name}`, sourceAtomIds: [say(`我喜欢${name}`).id] }));
  const coffee = pair('咖啡');
  pair('柠檬水');
  chat.mockRejectedValueOnce(refusal('input')).mockResolvedValue({ text: '{"decision":"keep"}' });
  await createReconciliation(options)();
  await createReconciliation({ ...options, sharedScope: scopeKey })();
  expect(holds()).toMatchObject(coffee.map(({ seq }) => ({ task: 'reconciliation', atom_seq: seq })));
  expect(chat).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(chat.mock.calls.slice(1))).not.toContain('咖啡');
  expect(db.prepare("SELECT * FROM links WHERE relation='SUPERSEDES'").all()).toEqual([]);
});

it('搁置画像只记录实际输入，不创建审批；同分区下批不等重试间隔', async () => {
  const { db, ledger, chat, options, holds } = await setup();
  const add = (key: string) => Array.from({ length: 5 }, (_, i) => ledger.appendClaim({ ...partition, subjectKey: `${key}:${i}`,
    content: `${key}偏好 ${i}`, meta: { sourceTrust: 'admin_explicit', confidence: 1 } }));
  const rejected = add('前一批');
  chat.mockRejectedValueOnce(refusal());
  expect(await createProfileSynthesizer(options)()).toBe(0);
  const next = add('后一批');
  chat.mockResolvedValueOnce({ text: JSON.stringify({ 'profile:summary': { content: '有效偏好', claimIds: [next[0]!.id] } }) });
  expect(await createProfileSynthesizer(options)()).toBe(1);
  expect(chat.mock.calls[1]![0].messages.at(-1)?.content).not.toContain('前一批');
  expect(holds()).toMatchObject(rejected.map(({ seq }) => ({ task: 'profiles', atom_seq: seq })));
  expect(db.prepare('SELECT count(*) FROM memory_review_queue').pluck().get()).toBe(1);
});

it('旧事实混有已禁用的依据，其他引用不能让它重新进入整理请求', async () => {
  const { db, ledger, chat, say, options } = await setup();
  const clean = say('我喜欢绿茶');
  const denied = say('绿茶有不可再发的背景');
  const claim = (extra: string[]) => ledger.appendClaim({ ...partition, subjectKey: 'tea', anchors: ['绿茶'],
    content: extra.length ? '绿茶偏好：受限内容' : '绿茶偏好：少糖', sourceAtomIds: [clean.id, ...extra],
    meta: { sourceTrust: 'inbound_private', confidence: 1 } });
  claim([denied.id]);
  claim([]);
  db.prepare("UPDATE atoms SET meta=json_set(meta,'$.modelUse','blocked') WHERE id=?").run(denied.id);
  await createReconciliation(options)();
  expect(chat).not.toHaveBeenCalled();
  await createDistiller(options).distill(scopeKey);
  expect(chat).toHaveBeenCalledTimes(1);
  expect(chat.mock.calls[0]![0].messages.at(-1)?.content).toContain('少糖');
  expect(chat.mock.calls[0]![0].messages.at(-1)?.content).not.toMatch(/受限内容|不可再发/u);
});

it('旧画像事实即使表面是现状，也要回查原话中的假设、计划和角色设定', async () => {
  const { ledger, chat, say, options } = await setup();
  for (const [i, line] of ['我想买相机', '假如有相机', '角色设定是摄影师', '我准备买镜头', '朋友说我有相机'].entries()) {
    ledger.appendClaim({ ...partition, subjectKey: `camera:${i}`, content: '我有相机', sourceAtomIds: [say(line).id],
      meta: { sourceTrust: 'inbound_private', confidence: 1 } });
  }
  expect(await createProfileSynthesizer(options)()).toBe(0);
  expect(chat).not.toHaveBeenCalled();
});

it('选择画像输入后、调用模型前变为不确定，整批不发且不虚构拒绝记录', async () => {
  const { db, ledger, chat, say, options, holds } = await setup();
  const source = say('我偏好绿茶');
  for (let i = 0; i < 5; i++) {
    ledger.appendClaim({ ...partition, subjectKey: `tea:${i}`, content: '绿茶偏好', sourceAtomIds: [source.id],
      meta: { sourceTrust: 'inbound_private', confidence: 1 } });
  }
  const pending = createProfileSynthesizer(options)();
  db.prepare("UPDATE atoms SET meta=json_set(meta,'$.modelUse','uncertain') WHERE id=?").run(source.id);
  expect(await pending).toBe(0);
  expect(chat).not.toHaveBeenCalled();
  expect(holds()).toEqual([]);
});

it('想买、准备买、假如有、昨天买了、转述和角色扮演不能被模型改写成本人已持有', async () => {
  const { ledger, say, options, chat } = await setup();
  const sources = ['我想买相机', '我准备买相机', '假如有相机我就拍星空', '我昨天买了相机', '我朋友说他买了相机',
    '角色扮演：我的人设是摄影师', '我现在用的是相机'].map(content => say(content));
  sources.push(ledger.appendUtterance({ ...partition, createdAt: at, content: '我是摄影师，拥有一台相机。' }));
  chat.mockResolvedValueOnce({ text: JSON.stringify({ claims: sources.map((source, i) => ({
    ref: `new:${i + 1}`, content: '我有一台相机', subjectKey: `camera:${i}`, category: 'identity',
    temporal: 'current', reported: false, confidence: 1, sourceSeqs: [source.seq],
  })) }) });
  expect(await createDistiller(options).distill(scopeKey)).toMatchObject({ ok: true, claims: 5 });
  const saved = ledger.recentAtoms(scopeKey, { kinds: ['claim'] });
  const get = (i: number) => saved.find(item => item.subjectKey === `camera:${i}`);
  expect(get(0)?.meta.temporal).toBe('plan');
  expect(get(1)?.meta.temporal).toBe('plan');
  expect(get(3)?.meta).toMatchObject({ temporal: 'past', validFrom: Date.parse('2026-12-29T16:00:00Z') });
  expect(get(4)?.meta.sourceTrust).toBe('model_or_third_party');
  for (const index of [2, 5, 7]) expect(get(index)).toBeUndefined();
  expect(saved.filter(row => isStableProfileClaim(row.content, row.meta)).map(row => row.subjectKey)).toEqual(['camera:6']);
  expect(classifyTemporalClaim('假如有相机', { sourceTrust: 'inbound_private' }).basis).toBe('reported');
  expect(chat.mock.calls[0]![0].messages.at(-1)?.content).not.toMatch(/假如|人设/u);
});
