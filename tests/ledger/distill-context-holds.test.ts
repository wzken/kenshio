import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import { Context, type ChatRequest } from '../../src/contracts.ts';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { availableLearningClaimSql, installLearningHolds } from '../../src/ledger/learning-holds.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { initLedgerSchema } from '../../src/ledger/schema.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';
import { createFakeLlm } from '../engine/live-harness.ts';

const scopeKey = 'qq:private:lin';
const scope = { scopeKey, visibility: 'private' } as const;

async function setup() {
  const ctx = new Context();
  await ctx.plugin(storage, { dbPath: ':memory:' });
  onTestFinished(() => ctx.root.fiber.dispose());
  const db = ctx.storage.db;
  initLedgerSchema(db);
  installLearningHolds(ctx.storage);
  const ledger = createCognitiveLedger(db);
  const say = (content: string, personaId?: string) => ledger.appendUtterance({ ...scope, personaId,
    content, authorId: 'lin', meta: { origin: 'inbound' } });
  const chat = vi.fn(async (_req: ChatRequest) => ({ text: '{}' }));
  const llm = { ...createFakeLlm().service, chat };
  const worker = createDistiller({ db, llm });
  const original = say('这周六要游泳');
  await worker.distill(scopeKey);
  chat.mockClear();
  const dueAt = Date.now() + 3600_000;
  const loop = ledger.appendClaim({ ...scope, content: '旧承诺 swimmarker', subjectKey: 'swim', sourceAtomIds: [original.id],
    meta: { openLoop: { status: 'open', dueAt } }, expiresAt: dueAt + 86_400_000 });
  return { db, chat, worker, ledger, say, llm, loop };
}

it.each(['input', 'unknown'])('拒绝阶段 %s：只暂停实际附带的蒸馏旧上下文，重开后同人新批不受牵连', async filterStage => {
  const { db, chat, worker, ledger, say, llm, loop } = await setup();
  const related = ledger.appendClaim({ ...scope, content: '旧事实 bookmarker', subjectKey: 'reading' });
  const other = ledger.appendClaim({ ...scope, content: '新相关 teafact', subjectKey: 'tea' });
  const separate = ledger.appendClaim({ ...scope, personaId: 'two', content: '独立事实 bookmarker', subjectKey: 'reading' });
  const first = say('swimmarker bookmarker 阅读计划');
  for (let i = 0; i < 9; i++) say(`我还喜欢编程 ${i}`);
  const next = say('bookmarker teafact 我也喜欢喝茶');
  say('bookmarker 独立人格的偏好', 'two');
  chat.mockImplementation(async req => {
    if (String(req.messages.at(-1)?.content).includes(loop.id)) {
      throw Object.assign(new Error('refused'), { code: 'CONTENT_FILTER', filterStage });
    }
    return { text: '{}' };
  });
  expect(await worker.distillPartition(scopeKey, null)).toMatchObject({ ok: false, processed: 10, cursor: next.seq - 1 });
  const prompt = (i: number) => String(chat.mock.calls[i]![0].messages.at(-1)?.content);
  expect(prompt(0).split(loop.id)).toHaveLength(3); // Both a matching fact and an open loop.
  expect(prompt(0)).toContain(related.id);
  expect(prompt(0)).not.toContain(other.id);
  expect(prompt(0)).not.toContain('"seq"');
  const reopened = new Database(db.serialize());
  onTestFinished(() => { reopened.close(); });
  const resumed = createDistiller({ db: reopened, llm });
  expect(await resumed.distillPartition(scopeKey, null)).toMatchObject({ ok: true, processed: 1, cursor: next.seq });
  expect(prompt(1)).not.toContain(loop.id);
  expect(prompt(1)).not.toContain(related.id);
  expect(prompt(1)).toContain(other.id);
  expect(await resumed.distillPartition(scopeKey, 'two')).toMatchObject({ ok: true, processed: 1 });
  expect(prompt(2)).toContain(separate.id);
  expect(chat).toHaveBeenCalledTimes(3);
  expect(reopened.prepare('SELECT atom_seq FROM memory_learning_holds ORDER BY atom_seq').pluck().all())
    .toEqual([loop.seq, related.seq, ...Array.from({ length: 10 }, (_, i) => first.seq + i)]);
  expect(reopened.prepare('SELECT count(DISTINCT batch_id) FROM memory_learning_holds').pluck().get()).toBe(1);
  expect(reopened.prepare(`SELECT a.seq FROM atoms a WHERE a.kind='claim' AND ${availableLearningClaimSql(reopened)} ORDER BY a.seq`)
    .pluck().all()).toEqual([loop.seq, related.seq, other.seq, separate.seq]);
  const result = createRecallService(reopened).recall({ scopeKey, viewer: { scopeKey, network: 'qq', chatType: 'private' }, text: 'bookmarker' });
  expect(result.hits.map(hit => hit.atomId)).toContain(related.id);
});

it('仅输出被拒时不暂停旧承诺，下一批仍可结案', async () => {
  const { db, chat, worker, say, loop } = await setup();
  const first = say('我喜欢看电影');
  chat.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'CONTENT_FILTER', filterStage: 'output' }));
  expect(await worker.distill(scopeKey)).toMatchObject({ ok: false, processed: 1 });
  say('我已经游完泳了');
  expect(await worker.distill(scopeKey)).toMatchObject({ ok: true, processed: 1 });
  expect(chat.mock.calls[1]![0].messages.at(-1)?.content).toContain(loop.id);
  expect(db.prepare('SELECT atom_seq FROM memory_learning_holds').pluck().all()).toEqual([first.seq]);
});

it('可选上下文搁置保存失败时，原话搁置与游标一起回滚', async () => {
  const { db, chat, worker, say, loop } = await setup();
  const cursor = () => db.prepare('SELECT last_seq FROM distill_cursor WHERE scope_key=?').pluck().get(scopeKey);
  const before = cursor();
  say('我喜欢看电影');
  db.exec(`CREATE TRIGGER fail_context_hold BEFORE INSERT ON memory_learning_holds WHEN NEW.atom_seq=${loop.seq}
    BEGIN SELECT RAISE(ABORT, 'context hold failed'); END`);
  chat.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'CONTENT_FILTER', filterStage: 'input' }));
  expect(await worker.distill(scopeKey)).toMatchObject({ ok: false, processed: 0, retryAt: expect.any(Number) });
  expect(cursor()).toBe(before);
  expect(db.prepare('SELECT * FROM memory_learning_holds').all()).toEqual([]);
});
