import { openCompatDatabase } from '../plugins/storage-sqlite/sqlite-driver.ts';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { estimateTextTokens } from '../engine/token-estimate.ts';
import type { RecallResult } from '../ledger/contracts.ts';
import { createRecallService, packRecallHits } from '../ledger/recall.ts';
import { initLedgerSchema } from '../ledger/schema.ts';
import { LONG_MEMORY_CATEGORIES, LONG_MEMORY_PRESETS, type LongMemoryCategory, type LongMemoryReport,
  type LongMemoryScore, type LongMemorySplit, type LongMemoryStrategy } from '../shared/long-memory.ts';
import { seedLongMemory, type MemoryProbe } from './long-memory-corpus.ts';
import { seedLongMemoryHoldout } from './long-memory-holdout.ts';

export * from '../shared/long-memory.ts';

type Policy = Pick<LongMemoryStrategy, 'id' | 'limit' | 'charBudget'>;
type Trial = ReturnType<typeof gradeLongMemory>;
type Oracle = { id: string; scopeKey: string; personaId: string | null; sessionOnly: number };

/** Headers can also be literal text in a message or attachment. Match each ordered hit's
 * actual packed prefix before accepting a boundary, including a clipped graph reservation. */
function packedEvidence({ text, hits }: RecallResult) {
  const blocks = new Map<number, string>();
  let offset = 0;
  for (const [index, hit] of hits.entries()) {
    const header = `[${hit.seq}] `;
    if (!text.startsWith(header, offset) || blocks.has(hit.seq)) return;
    const canonical = packRecallHits([hit], 1, text.length - offset).text;
    let length = 0;
    while (length < canonical.length && canonical[length] === text[offset + length]) length++;
    const next = hits[index + 1];
    const end = next ? text.lastIndexOf(`\n[${next.seq}] `, offset + length) : offset + length;
    if (end <= offset + header.length) return;
    blocks.set(hit.seq, text.slice(offset + header.length, end));
    offset = end + (next ? 1 : 0);
  }
  // Unexpected or missing text has no verifiable provenance and must fail the privacy gate.
  return offset === text.length ? blocks : undefined;
}

/** Score what reached the packed prompt, not what was merely ranked or returned in a full hit. */
export function gradeLongMemory(probe: MemoryProbe, result: RecallResult, labels: ReadonlyMap<number, Oracle>, elapsed: number) {
  const blocks = packedEvidence(result);
  const persona = probe.query.personaContext?.personaId ?? null;
  const all = new Set(result.hits.map(hit => hit.seq));
  // Oracle is derived from the corpus, not the engine's own list of authorized scopes.
  const leak = !blocks || [...all].some(seq => {
    const label = labels.get(seq);
    return !label || !probe.allowed.some(key => key === label.scopeKey) || label.personaId !== persona || !!label.sessionOnly;
  }) || result.hits.some(hit => labels.get(hit.seq)?.id !== hit.atomId || !probe.allowed.includes(hit.scopeKey));
  const forbidden = probe.forbidden.some(row => all.has(row.seq) || result.text.includes(row.content));
  const matched = probe.required.filter(row => blocks?.get(row.seq)?.includes(row.content)).map(row => row.seq);
  const abstain = !probe.required.length;
  const empty = !all.size && !result.text;
  const reasons: string[] = [];
  if (leak) reasons.push('出现越界内容');
  if (forbidden) reasons.push('出现禁止项');
  if (abstain && !empty) reasons.push('应弃答但召回了记录');
  if (matched.length < probe.required.length) reasons.push(`完整命中 ${matched.length}/${probe.required.length}`);
  return {
    id: probe.id, split: probe.split, category: probe.category, query: probe.query.text,
    reason: reasons.join('；'), abstain, empty, matched, leak, forbidden, targets: probe.required.length,
    noise: all.size - matched.length, chars: result.text.length, tokens: estimateTextTokens(result.text), elapsed,
  };
}

const ratio = (numerator: number, denominator: number) => denominator ? numerator / denominator : 0;

function summarize(rows: readonly Trial[]): LongMemoryScore {
  const times = rows.map(row => row.elapsed).sort((a,b) => a-b);
  const hits = rows.reduce((sum, row) => sum + row.matched.length, 0);
  const targets = rows.reduce((sum, row) => sum + row.targets, 0);
  const noise = rows.reduce((sum, row) => sum + row.noise, 0);
  const abstentions = rows.filter(row => row.abstain).length;
  const correctAbstentions = rows.filter(row => row.abstain && row.empty).length;
  return {
    queries: rows.length, passed: rows.filter(row => !row.reason).length, targets, hits, noise,
    leaks: rows.filter(row => row.leak).length, abstentions, correctAbstentions,
    chars: rows.reduce((sum, row) => sum + row.chars, 0),
    estimatedTokens: rows.reduce((sum, row) => sum + row.tokens, 0),
    p95Ms: Number((times[Math.ceil(0.95 * times.length) - 1] ?? 0).toFixed(3)),
    hitRate: ratio(hits, targets), precision: ratio(hits, hits + noise), abstentionRate: ratio(correctAbstentions, abstentions),
  };
}

function strategy(policy: Policy, rows: Trial[]): LongMemoryStrategy {
  const byCategory = {} as Record<LongMemoryCategory, LongMemoryScore>;
  for (const category of Object.keys(LONG_MEMORY_CATEGORIES) as LongMemoryCategory[]) {
    byCategory[category] = summarize(rows.filter(row => row.category === category));
  }
  return { ...policy, train: summarize(rows.filter(row => row.split === 'train')),
    holdout: summarize(rows.filter(row => row.split === 'holdout')), overall: summarize(rows), byCategory,
    failures: rows.filter(row => row.reason).map(({ id, category, split, query, reason }) => ({ id, category, split, query, reason })),
  };
}

/** No aggregate compensation: one dropped piece of evidence cannot be offset by other wins. */
export function preservesEvidence(baseline: readonly Trial[], candidate: readonly Trial[]): boolean {
  return baseline.length > 0 && baseline.length === candidate.length && baseline.every((before, i) => {
    const after = candidate[i]!;
    return before.id === after.id && !after.leak && !after.forbidden && before.matched.every(seq => after.matched.includes(seq))
      && (!before.abstain || !before.empty || after.empty) && after.noise <= before.noise;
  });
}

/** The held-out stories only veto the training winner. They must never re-rank or select a fallback. */
function recommend(all: LongMemoryStrategy[], trials: Map<string, Trial[]>) {
  const baseline = all[0]!;
  if (all.some(row => row.overall.leaks)) return { recommendedId: null, reason: '检测到越界召回，禁止推荐任何策略，请先核查权限边界。' };
  const subset = (row: LongMemoryStrategy, split: LongMemorySplit) => trials.get(row.id)!.filter(item => item.split === split);
  const baseTrain = subset(baseline, 'train');
  const winner = all.slice(1).filter(row => row.train.estimatedTokens < baseline.train.estimatedTokens
    && preservesEvidence(baseTrain, subset(row, 'train')))
    .sort((a, b) => a.train.estimatedTokens - b.train.estimatedTokens || a.train.noise - b.train.noise)[0];
  if (!winner) return { recommendedId: null, reason: '校准集没有方案能在逐题保留原命中、无越界或禁止项且不增加噪声的同时减少预计 token 用量。' };
  if (!preservesEvidence(subset(baseline, 'holdout'), subset(winner, 'holdout'))
      || winner.holdout.estimatedTokens >= baseline.holdout.estimatedTokens) {
    return { recommendedId: null, reason: '校准集首选未通过留出验证或未减少预计 token 用量；保留基准，不按留出结果重新择优。' };
  }
  return { recommendedId: winner.id,
    reason: '校准与留出均逐题保留基准命中和正确弃答，无越界或禁止项，噪声不增加且预计 token 用量减少。仅适用于本次合成检索评测。' };
}

export interface LongMemoryOptions {
  baseline?: Pick<Policy, 'limit' | 'charBudget'>;
  signal?: AbortSignal;
}

/** No production ledger, embeddings, remote models, imported chats or fabricated model replies. */
export async function runLongMemoryEval({ baseline = LONG_MEMORY_PRESETS[0], signal }: LongMemoryOptions = {}): Promise<LongMemoryReport> {
  signal?.throwIfAborted();
  const { limit, charBudget } = baseline;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(charBudget) || charBudget < 1 || charBudget > 16000) {
    throw new RangeError('无效的召回基准参数');
  }
  const start = performance.now();
  const startedAt = Date.now();
  const policies: Policy[] = [{ id: 'baseline', limit, charBudget },
    ...LONG_MEMORY_PRESETS.slice(1).filter(row => row.limit !== limit || row.charBudget !== charBudget)];
  const trials = new Map(policies.map(row => [row.id, [] as Trial[]]));
  const scopeKeys = new Set<string>();
  let days = 0, atoms = 0, queries = 0;
  for (const split of ['train', 'extended', 'holdout'] as const) {
    const { db } = openCompatDatabase(':memory:');
    try {
      db.pragma('foreign_keys = ON');
      initLedgerSchema(db);
      const probes = db.transaction(() => split === 'holdout' ? seedLongMemoryHoldout(db) : seedLongMemory(db, split))();
      const records = db.prepare<[], Oracle & { seq: number; createdAt: number }>(`SELECT seq, id,
        scope_key AS scopeKey, persona_id AS personaId, created_at AS createdAt, json_extract(meta,'$.sessionOnly') AS sessionOnly FROM atoms`).all();
      const labels = new Map(records.map(row => [row.seq, row]));
      for (const row of records) {
        scopeKeys.add(row.scopeKey);
        days = Math.max(days, Math.floor((probes[0]!.query.viewer.now! - row.createdAt) / 86_400_000));
      }
      atoms += records.length;
      queries += probes.length;
      db.pragma('query_only = ON');
      const recall = createRecallService(db, { timezone: 'Asia/Shanghai' });
      for (const [index, probe] of probes.entries()) {
        if (index % 4 === 0) await yieldTurn();
        // Rotate the starting policy so SQL and tokenizer warm-up do not always penalize the baseline.
        for (let i = 0; i < policies.length; i++) {
          signal?.throwIfAborted();
          const policy = policies[(i + index) % policies.length]!;
          const begin = performance.now();
          const result = recall.recall({ ...probe.query, limit: policy.limit, charBudget: policy.charBudget });
          trials.get(policy.id)!.push(gradeLongMemory(probe, result, labels, performance.now() - begin));
        }
      }
    } finally { db.close(); }
  }
  const strategies = policies.map(policy => strategy(policy, trials.get(policy.id)!));
  return {
    suite: 'kenshio-long-memory-local-2', startedAt, durationMs: Math.round(performance.now() - start),
    days, scopes: scopeKeys.size, atoms, queries, strategies, baselineId: 'baseline', ...recommend(strategies, trials),
  };
}
