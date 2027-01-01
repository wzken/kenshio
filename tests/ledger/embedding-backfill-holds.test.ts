import { expect, it, onTestFinished, vi } from 'vitest';
import { startEmbeddingBackfill } from '../../src/ledger/embedding-backfill.ts';
import { ensureVectorIndex, indexAtomFts } from '../../src/ledger/indexes.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { openVectorLedgerDb, seedAtom, vectorSeqs } from './ledger-test-utils.ts';

const scopeKey = 'qq:group:100';
const refusal = (filterStage?: string) => Object.assign(new Error('供应商回显了绝密内容'), { code: 'CONTENT_FILTER', filterStage });

function setup(batch?: number) {
  const db = openVectorLedgerDb();
  const warn = vi.fn();
  const info = vi.fn();
  const embed = vi.fn(async (texts: string[]) => texts.map(() => new Float32Array([1, 0, 0, 0])));
  let at = 1_800_000_000_000;
  const worker = startEmbeddingBackfill({ db, embed, batch, intervalMs: 60_000, log: { warn, info }, now: () => at });
  onTestFinished(async () => { await worker.stop(); db.close(); });
  const claim = (id: string, content: string, modelUse?: string) => seedAtom(db, {
    scopeKey, id, kind: 'claim', subjectKey: id, content, meta: { modelUse }, createdAt: at,
  });
  return { db, warn, info, embed, worker, claim, advance: (ms: number) => { at += ms; } };
}

it.each(['input', 'output', undefined] as const)('回填拒绝 %s：第 33 条继续，回扫跳过原批而不误伤夹在中间的记录', async stage => {
  const { db, warn, info, embed, worker, claim } = setup();
  const first = claim('first', '绝密内容，喜欢绿茶');
  indexAtomFts(db, { seq: first, content: '绝密内容，喜欢绿茶' });
  const pending = claim('pending', '稍后获准回填', 'pending');
  for (let i = 1; i < 32; i++) claim(`claim:${i}`, `原批 ${i}`);
  const next = claim('next', '第 33 条');
  embed.mockRejectedValueOnce(refusal(stage));
  expect(await worker.runOnce()).toBe(0);
  expect(embed.mock.calls[0]![0]).toHaveLength(32);
  expect(embed.mock.calls[0]![0]).not.toContain('稍后获准回填');
  expect(vectorSeqs(db, 'vec_atoms_hot')).toEqual([]);
  expect(await worker.runOnce()).toBe(1);
  db.prepare("UPDATE atoms SET meta=json_remove(meta,'$.modelUse') WHERE seq=?").run(pending);
  expect(await worker.runOnce()).toBe(1);
  expect(await worker.runOnce()).toBe(0);
  expect(embed.mock.calls.slice(1).map(([texts]) => texts)).toEqual([['第 33 条'], ['稍后获准回填']]);
  expect(vectorSeqs(db, 'vec_atoms_hot')).toEqual([pending, next]);
  expect(warn.mock.calls).toEqual([[expect.stringContaining('暂缓'), { stage: stage ?? 'unknown', batchSize: 32 }]]);
  expect(info).not.toHaveBeenCalled();
  expect(createRecallService(db).recall({ scopeKey, viewer: { scopeKey, network: 'qq', chatType: 'group' }, text: '绿茶' })
    .hits.map(hit => hit.atomId)).toContain('first');
});

it('普通异常即使含拒绝字样仍退避，且不泄漏模型回显；拒绝不累加服务故障次数', async () => {
  const { warn, embed, worker, claim, advance } = setup(1);
  claim('a', '第一条');
  claim('b', '第二条');
  embed.mockRejectedValueOnce(new Error('CONTENT_FILTER 绝密内容')).mockRejectedValueOnce(refusal())
    .mockRejectedValueOnce({ message: '绝密内容' });
  expect(await worker.runOnce()).toBe(0);
  advance(4_999);
  expect(await worker.runOnce()).toBe(0);
  expect(embed).toHaveBeenCalledTimes(1);
  advance(1);
  expect(await worker.runOnce()).toBe(0);
  expect(await worker.runOnce()).toBe(0);
  advance(5_000);
  expect(await worker.runOnce()).toBe(1);
  expect(embed.mock.calls.map(([texts]) => texts)).toEqual([['第一条'], ['第一条'], ['第二条'], ['第二条']]);
  expect(warn.mock.calls.map(([, detail]) => detail)).toEqual([undefined, { stage: 'unknown', batchSize: 1 }, undefined]);
  expect(JSON.stringify(warn.mock.calls)).not.toContain('绝密内容');
});

it('回填暂缓只在本代有效，同模型重建可重试，旧代迟到的拒绝不污染新模型', async () => {
  const { db, embed, worker, claim, warn } = setup();
  const seq = claim('claim', '需要向量的事实');
  embed.mockRejectedValueOnce(refusal());
  expect(await worker.runOnce()).toBe(0);
  expect(await worker.runOnce()).toBe(0);
  expect(embed).toHaveBeenCalledTimes(1);
  expect(ensureVectorIndex({ db, dimension: 4, rebuild: true }).rebuilt).toBe(true);
  const late = Promise.withResolvers<Awaited<ReturnType<typeof embed>>>();
  embed.mockReturnValueOnce(late.promise);
  const stale = worker.runOnce();
  expect(embed).toHaveBeenCalledTimes(2);
  expect(ensureVectorIndex({ db, dimension: 4, modelId: 'other', rebuild: true }).rebuilt).toBe(true);
  late.reject(refusal());
  expect(await stale).toBe(0);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(await worker.runOnce()).toBe(1);
  expect(vectorSeqs(db, 'vec_atoms_hot')).toEqual([seq]);
});

it('持续拒绝超过内存上限也不会循环回填同一批次，新记录仍可前进', async () => {
  const { embed, worker, claim } = setup(1);
  embed.mockRejectedValue(refusal('input'));
  for (let i = 0; i < 130; i++) claim(`item:${i}`, `内容 ${i}`);
  for (let i = 0; i < 135; i++) expect(await worker.runOnce()).toBe(0);
  expect(embed).toHaveBeenCalledTimes(130);
  expect(new Set(embed.mock.calls.map(([texts]) => texts[0])).size).toBe(130);
  claim('last', '最后一条');
  embed.mockResolvedValueOnce([new Float32Array([0, 1, 0, 0])]);
  expect(await worker.runOnce()).toBe(1);
  expect(await worker.runOnce()).toBe(0);
});
