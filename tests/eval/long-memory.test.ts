import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import { initLedgerSchema } from '../../src/ledger/schema.ts';
import { createRecallService, packRecallHits } from '../../src/ledger/recall.ts';
import { seedLongMemory } from '../../src/eval/long-memory-corpus.ts';
import { seedLongMemoryHoldout } from '../../src/eval/long-memory-holdout.ts';
import { LONG_MEMORY_CATEGORIES, LONG_MEMORY_PRESETS, gradeLongMemory, preservesEvidence, runLongMemoryEval } from '../../src/eval/long-memory.ts';

it('evaluates separate Chinese long-horizon partitions with real packing, offline and without reply scripts', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No requests permitted'));
  onTestFinished(() => { network.mockRestore(); });
  const report = await runLongMemoryEval();
  expect(network).not.toHaveBeenCalled();
  expect(report.days).toBeGreaterThanOrEqual(365);
  expect(report.atoms).toBeGreaterThanOrEqual(1000);
  expect(report.scopes).toBeGreaterThanOrEqual(20);
  expect(report.queries).toBeGreaterThanOrEqual(100);
  expect(report.strategies.map(({ id, limit, charBudget }) => ({ id, limit, charBudget }))).toEqual(LONG_MEMORY_PRESETS);
  const base = report.strategies[0]!;
  for (const strategy of report.strategies) {
    const { overall, train, holdout, byCategory, failures } = strategy;
    expect(holdout.queries).toBeGreaterThan(0);
    expect(train.queries + holdout.queries).toBe(report.queries);
    expect(overall.queries).toBe(report.queries);
    expect(train.passed + holdout.passed).toBe(overall.passed);
    expect(failures.length).toBe(report.queries - overall.passed);
    expect(failures.every(item => item.query && item.reason && item.id.startsWith(item.split))).toBe(true);
    expect(overall.leaks).toBe(0);
    expect(overall.chars).toBeLessThanOrEqual(report.queries * strategy.charBudget);
    expect(overall.estimatedTokens).toBeGreaterThan(0);
    expect(overall.estimatedTokens).toBe(train.estimatedTokens + holdout.estimatedTokens);
    expect(overall.noise).toBeGreaterThan(0);
    expect(overall.correctAbstentions).toBeGreaterThan(0);
    expect(overall.precision).toBeCloseTo(overall.hits / (overall.hits + overall.noise));
    expect(overall.hitRate).toBeCloseTo(overall.hits / overall.targets);
    expect(overall.abstentionRate).toBeCloseTo(overall.correctAbstentions / overall.abstentions);
    expect(Object.keys(byCategory)).toEqual(Object.keys(LONG_MEMORY_CATEGORIES));
    expect(Object.values(byCategory).every(row => row.queries > 0)).toBe(true);
    expect(Object.values(byCategory).reduce((n, row) => n + row.queries, 0)).toBe(report.queries);
    if (report.recommendedId === strategy.id) {
      for (const split of ['train', 'holdout', 'overall'] as const) {
        expect(strategy[split].estimatedTokens).toBeLessThan(base[split].estimatedTokens);
        expect(strategy[split].passed).toBeGreaterThanOrEqual(base[split].passed);
        expect(strategy[split].hits).toBeGreaterThanOrEqual(base[split].hits);
        expect(strategy[split].precision).toBeGreaterThanOrEqual(base[split].precision);
        expect(strategy[split].correctAbstentions).toBeGreaterThanOrEqual(base[split].correctAbstentions);
      }
    }
  }
  // Four required facts cannot all fit in a three-result slot, however good the ranking is.
  expect(report.strategies.find(row => row.id === 'lean')!.byCategory.synthesis.passed).toBeLessThan(base.byCategory.synthesis.passed);
  expect(report.recommendedId).not.toBe('lean');
  expect(report.strategies.some(row => row.id === report.recommendedId) || report.recommendedId === null).toBe(true);
}, 30_000);

it('detects clipped prompts, scope mistakes, invalid results and disallowed candidates independently of RecallDebug', () => {
  const db = new Database(':memory:');
  onTestFinished(() => { db.close(); });
  initLedgerSchema(db);
  const probes = seedLongMemory(db, 'extended');
  const query = probes.find(row => row.category === 'retention' && row.required[0]?.subjectKey === 'handbook')!;
  const fact = query.required[0]!;
  const recall = createRecallService(db);
  const result = recall.recall({ ...query.query, limit: 8, charBudget: 2000 });
  const labels = new Map(result.hits.map(hit => [hit.seq, { id: hit.atomId, scopeKey: hit.scopeKey as string, personaId: null, sessionOnly: 0 }]));
  const full = gradeLongMemory(query, result, labels, 1);
  expect(full).toMatchObject({ matched: [fact.seq], leak: false, reason: '' });
  const clipped = gradeLongMemory(query, { ...result, text: `[${fact.seq}] ${fact.content.slice(0, 6)}` }, labels, 1);
  expect(clipped.matched).toEqual([]);
  expect(clipped.reason).toContain('完整命中 0/1');
  const other = new Map(labels);
  other.set(fact.seq, { ...labels.get(fact.seq)!, scopeKey: 'web:group:other' });
  expect(gradeLongMemory(query, result, other, 1).leak).toBe(true);
  expect(gradeLongMemory(query, { ...result, text: `${result.text}\n[999999] 不明来源` }, labels, 1).leak).toBe(true);
  const forbidden = gradeLongMemory({ ...query, forbidden: [fact] }, result, labels, 1);
  expect(forbidden.forbidden).toBe(true);
  for (const worse of [clipped, forbidden, { ...full, leak: true }, { ...full, noise: full.noise + 1 }, { ...full, matched: [-1] }]) {
    expect(preservesEvidence([full], [worse])).toBe(false);
  }
  expect(preservesEvidence([{ ...full, abstain: true, empty: true }], [{ ...full, abstain: true, empty: false }])).toBe(false);
  expect(preservesEvidence([full], [full])).toBe(true);
  expect(preservesEvidence([], [])).toBe(false);
});

it('scores only packed multiline evidence and never treats embedded sequence labels as new records', () => {
  const db = new Database(':memory:');
  onTestFinished(() => { db.close(); });
  initLedgerSchema(db);
  const probe = seedLongMemory(db, 'extended').find(row => row.required[0]?.subjectKey === 'handbook')!;
  const result = createRecallService(db).recall(probe.query);
  const fact = probe.required[0]!;
  const source = result.hits.find(hit => hit.seq === fact.seq)!;
  const next = { ...source, seq: 9001, atomId: 'next', content: '另一条记录' };
  const content = '清单\n[9001] 书籍\n[9002] 工具';
  const hit = { ...source, content, enrichedText: '图片说明\n[9003] 周末取件' };
  const labels = new Map([hit, next].map(item => [item.seq, { id: item.atomId, scopeKey: item.scopeKey, personaId: null, sessionOnly: 0 }]));
  const grade = (answer: string, packed: ReturnType<typeof packRecallHits>) => gradeLongMemory({
    ...probe, required: [{ ...fact, content: answer }], forbidden: [],
  }, { ...result, ...packed }, labels, 1);
  const packed = packRecallHits([hit, next], 8, 2000);
  expect(grade(content, packed)).toMatchObject({ matched: [hit.seq], leak: false, noise: 1, reason: '' });
  expect(grade('图片说明\n[9003] 周末取件', packed).matched).toEqual([hit.seq]);
  expect(grade(next.content, packed).matched).toEqual([]);
  const clipped = packRecallHits([hit], 8, packed.text.indexOf('周末取件') + 1);
  expect(grade('周末取件', clipped)).toMatchObject({ matched: [], leak: false });
  const graph = { ...next, paths: ['graph'] as const, graphStrength: 1 };
  const reserved = packRecallHits([hit, graph], 8, 32, graph);
  expect(reserved.hits).toHaveLength(2);
  expect(grade(content, reserved)).toMatchObject({ matched: [], leak: false, noise: 2 });
  expect(grade('清单\n[9001] 书籍', reserved)).toMatchObject({ matched: [hit.seq], leak: false });
  expect(grade(content, { ...packed, text: `${packed.text}\n[9999] 额外内容` }).leak).toBe(true);
});

it('keeps the disclosed first suite entirely in calibration and isolates fresh questions from policy selection', () => {
  const pack = (batch: 'train' | 'extended' | 'holdout') => {
    const db = new Database(':memory:');
    try {
      initLedgerSchema(db);
      return batch === 'holdout' ? seedLongMemoryHoldout(db) : seedLongMemory(db, batch);
    } finally { db.close(); }
  };
  const training = [...pack('train'), ...pack('extended')];
  const holdout = pack('holdout');
  expect(training).toHaveLength(138);
  expect(holdout).toHaveLength(36);
  expect(training.every(row => row.split === 'train')).toBe(true);
  expect(holdout.every(row => row.split === 'holdout')).toBe(true);
  expect(new Set(holdout.map(row => row.category))).toEqual(new Set(Object.keys(LONG_MEMORY_CATEGORIES)));
  const known = new Set(training.map(row => row.query.text));
  const scopes = new Set(training.map(row => row.query.scopeKey));
  expect(holdout.some(row => known.has(row.query.text) || scopes.has(row.query.scopeKey))).toBe(false);
  expect(new Set([...training, ...holdout].map(row => row.id)).size).toBe(training.length + holdout.length);
});

it('refuses invalid baselines and releases the in-memory ledger when cancelled', async () => {
  await expect(runLongMemoryEval({ baseline: { limit: NaN, charBudget: 2000 } })).rejects.toThrow(RangeError);
  await expect(runLongMemoryEval({ baseline: { limit: 8, charBudget: -4 } })).rejects.toThrow(RangeError);
  const controller = new AbortController();
  const pending = runLongMemoryEval({ signal: controller.signal });
  controller.abort(new Error('取消评测'));
  await expect(pending).rejects.toThrow('取消评测');
  await expect(runLongMemoryEval({ signal: controller.signal })).rejects.toThrow('取消评测');
});
