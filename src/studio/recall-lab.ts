import type { ScopeKey } from '../contracts.ts';
import { estimateTextTokens } from '../engine/token-estimate.ts';
import { raceWithSignal } from '../engine/timeout.ts';
import { readVectorIndexMarker } from '../ledger/indexes.ts';
import { inspectScopedRecall } from '../ledger/recall.ts';
import { readRecallPolicy } from '../ledger/recall-policy.ts';
import { isMemoryRestricted } from '../ledger/memory-consent.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import { error, viewerFor } from './routes.ts';
import type { CognitiveApiOptions, StudioApiRequest, StudioApiResponse } from './types.ts';

interface Plan { limit: number; charBudget: number; excludedAtomIds: string[] }
const record = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
);
const positive = (n: unknown, max: number): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= max;

function parseCompare(value: unknown): Plan | undefined {
  if (!record(value) || Object.keys(value).some(k => !['limit', 'charBudget', 'excludedAtomIds'].includes(k))) return;
  const { limit, charBudget, excludedAtomIds } = value;
  if (!positive(limit, 20) || !positive(charBudget, 6000) || !Array.isArray(excludedAtomIds)
    || excludedAtomIds.length > 20 || new Set(excludedAtomIds).size !== excludedAtomIds.length
    || !excludedAtomIds.every(id => typeof id === 'string' && id.trim() && id.length <= 512 && !id.includes('\0'))) return;
  return { limit, charBudget, excludedAtomIds };
}

function simulate(options: CognitiveApiOptions, scopeKey: ScopeKey, text: string, now: number,
  { limit, charBudget, excludedAtomIds }: Plan, embedding?: Float32Array) {
  const result = inspectScopedRecall(options.db, options.cognitive!.privacy, {
    scopeKey, viewer: { ...viewerFor(scopeKey), now }, text, limit, charBudget, embedding,
    automatic: { inboundAtomIds: excludedAtomIds },
  }, options.timezone);
  const { paths, deduped, ms, chars, truncated, decisions, degraded } = result;
  const hits = decisions.filter(row => row.rank !== undefined).sort((a, b) => a.rank! - b.rank!)
    .map(row => ({ ...row, paths: row.contributions.map(c => c.path) }));
  // Only active and readable contenders reach the trace. Never return global candidate IDs, aliases,
  // or text rejected by the SQL privacy, expiration, persona and learning-policy predicates.
  const dropped = decisions.filter(row => row.rank === undefined).sort((a, b) => b.score - a.score || b.seq - a.seq);
  return {
    limit, charBudget, text: result.text, estimatedTokens: estimateTextTokens(result.text),
    debug: { paths, deduped, ms, chars, truncated, degraded },
    hits, excluded: dropped.slice(0, 20), excludedCount: dropped.length,
  };
}

export async function recallLab(options: CognitiveApiOptions, request: StudioApiRequest): Promise<StudioApiResponse> {
  if (!options.cognitive || !options.recall || options.cognitive.longTermMode === 'off') return error(404, '当前未启用长期召回');
  const body = request.body;
  if (request.method !== 'POST' || !record(body) || Object.keys(body).some(k => !['scopeKey', 'text', 'limit', 'charBudget', 'compare', 'useEmbedding'].includes(k))) {
    return error(400, '实验参数无效');
  }
  const { scopeKey: raw, text, useEmbedding = false, limit, charBudget } = body;
  const scope = parseScopeKey(raw);
  const compare = parseCompare(body.compare);
  if (!scope || scope.network === 'persona' || typeof raw !== 'string' || raw.length > 512
    || typeof text !== 'string' || !text.trim() || text.length > 500 || text.includes('\0') || typeof useEmbedding !== 'boolean'
    || (limit !== undefined && !positive(limit, 20)) || (charBudget !== undefined && !positive(charBudget, 6000))
    || (body.compare !== undefined && !compare)) return error(400, '请核对会话、问题及对照参数');
  const scopeKey = raw as ScopeKey;
  const { db } = options;
  const query = text.trim();
  if (isMemoryRestricted(db, scopeKey, query)) return error(403, '该会话已限制此话题的记忆使用，请换一个问题。');
  let embedding: Float32Array | undefined;
  if (useEmbedding && options.embedQuery) {
    try {
      request.signal?.throwIfAborted();
      const marker = readVectorIndexMarker(db);
      if (marker && !marker.degraded) {
        const signal = request.signal ?? new AbortController().signal;
        const vector = await raceWithSignal(options.embedQuery(query, signal), signal);
        signal.throwIfAborted();
        const fresh = readVectorIndexMarker(db);
        if (fresh && !fresh.degraded && fresh.generation === marker.generation && fresh.modelId === marker.modelId
          && fresh.dimension === marker.dimension && vector instanceof Float32Array && vector.length === marker.dimension
          && vector.every(Number.isFinite)) embedding = vector;
      }
    } catch { /* Provider errors can include credentials. Report only the fallback mode. */ }
  }
  if (request.signal?.aborted || !['full', 'readonly'].includes(options.cognitive.longTermMode)) return error(409, '召回状态已变化，请重新测试');
  try {
    return db.transaction(() => {
      // Both passes share a read snapshot, clock, and optional query vector. The second pass
      // excludes selected items before retrieval, so paths and graph seeds are rebuilt.
      const now = Date.now();
      const policy = readRecallPolicy(db, scopeKey);
      const baseline = simulate(options, scopeKey, query, now, { limit: limit ?? policy.limit,
        charBudget: charBudget ?? policy.charBudget, excludedAtomIds: [] }, embedding);
      if (compare?.excludedAtomIds.some(id => !baseline.hits.some(hit => hit.atomId === id))) {
        return error(409, '待排除记录不在本次基准结果中，请先重新测试');
      }
      const comparison = compare && simulate(options, scopeKey, query, now, compare, embedding);
      return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: {
        scopeKey, embeddingAvailable: !!embedding && !baseline.debug.degraded && !comparison?.debug.degraded,
        baseline, ...(comparison ? { comparison } : {}),
      } };
    })();
  } catch { return error(503, '暂时无法核验召回结果，请检查当前记忆服务与策略'); }
}
