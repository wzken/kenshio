import { pluginLogger, type Context, type RecallService, type RecallHit, type RecallResult } from '../contracts.ts';
import { createBuiltinToolRegistry } from '../engine/builtin-tools.ts';
import { registerMemoryRecallCommand } from '../engine/memory-command.ts';
import { createRecallBudgetRunner } from '../engine/recall-budget.ts';
import { queryEmbeddingForRecall } from '../engine/recall-embedding.ts';
import { startAccessLifecycle } from '../ledger/access-lifecycle.ts';
import { startEmbeddingBackfill } from '../ledger/embedding-backfill.ts';
import { ensureVectorIndex, readVectorIndexMarker } from '../ledger/indexes.ts';
import { createRecallService, keepGraphRecallHit, MIN_GRAPH_RESERVE_STRENGTH } from '../ledger/recall.ts';
import { createReranker } from '../runtime/rerank.ts';
import { RECALL_ROUTES } from '../studio/cognitive-api.ts';
import { registerMemoryStudio } from '../studio/memory-registration.ts';

export { RECALL_ROUTES as studioRoutes };
export const name = 'memory-recall';
export const inject = ['storage', 'cognitive', 'pipeline', 'llm'];

export interface MemoryRecallConfig {
  embedTimeoutMs?: number;
  backfillIntervalMs?: number;
  /** Explicitly permits sending authorized memory text to the configured provider. */
  rerankEnabled?: boolean;
  rerankBaseUrl?: string;
  rerankApiKey?: string;
  rerankModel?: string;
}

const MAX_RERANK_CANDIDATES = 20;
const MAX_RERANK_TEXT = 800;

function selectHits(result: RecallResult, ordered: readonly RecallHit[], limit: number, budget: number): RecallResult {
  const hits: RecallHit[] = [];
  let text = '';
  for (const hit of ordered) {
    if (hits.length >= limit) break;
    const line = `[${hit.seq}] ${hit.content}${hit.enrichedText ? `\n  ${hit.enrichedText}` : ''}`;
    const next = text ? `${text}\n${line}` : line;
    if (next.length > budget) {
      if (hits.length === 0 && budget > 0) {
        text = line.slice(0, budget);
        hits.push(hit);
      }
      continue;
    }
    text = next;
    hits.push(hit);
  }
  return { hits, text, debug: { ...result.debug, final: hits.length, charBudget: budget, chars: text.length,
    truncated: result.debug.truncated || ordered.length > hits.length } };
}

export function apply(ctx: Context, config: MemoryRecallConfig = {}): void {
  const db = ctx.storage.db;
  const log = pluginLogger(ctx, name);
  const controller = new AbortController();
  const local = createRecallService(db, { log });
  const embeddingGenerations = new WeakMap<Float32Array, string | undefined>();
  function recallCurrentIndex(query: Parameters<RecallService['recall']>[0]): RecallResult {
    const { embedding } = query;
    if (embedding && embeddingGenerations.has(embedding)
        && embeddingGenerations.get(embedding) !== readVectorIndexMarker(db)?.generation) {
      return local.recall({ ...query, embedding: undefined });
    }
    return local.recall(query);
  }
  const rerankConfig = {
    baseUrl: (config.rerankBaseUrl ?? '').trim(),
    apiKey: (config.rerankApiKey ?? '').trim(),
    model: (config.rerankModel ?? '').trim(),
  };
  const rerank = config.rerankEnabled === true && rerankConfig.baseUrl && rerankConfig.apiKey
    ? createReranker(rerankConfig, { timeoutMs: 2000, log, label: '记忆' })
    : undefined;
  const access = startAccessLifecycle({ db, log });
  const recall: RecallService = {
    recordAutoAccess: access.record,
    recall(query) {
      controller.signal.throwIfAborted();
      return recallCurrentIndex(query);
    },
    async recallAsync(query, signal) {
      const combined = AbortSignal.any([signal, controller.signal]);
      combined.throwIfAborted();
      if (!rerank || !query.text.trim()) return recallCurrentIndex(query);
      const limit = Math.max(1, Math.floor(query.limit ?? 10));
      const budget = Math.max(0, Math.floor(query.charBudget ?? 2000));
      if (!Number.isFinite(budget) || !Number.isFinite(limit) || budget === 0 || limit > MAX_RERANK_CANDIDATES) return recallCurrentIndex(query);
      const expandedQuery = { ...query, limit: MAX_RERANK_CANDIDATES, charBudget: MAX_RERANK_CANDIDATES * MAX_RERANK_TEXT };
      const initial = recallCurrentIndex(expandedQuery);
      const candidates = initial.hits.slice(0, MAX_RERANK_CANDIDATES);
      if (candidates.length < 2) return recallCurrentIndex(query);
      const { scores } = await rerank(query.text.slice(0, MAX_RERANK_TEXT),
        candidates.map((hit) => `${hit.content}\n${hit.enrichedText ?? ''}`.slice(0, MAX_RERANK_TEXT)), combined);
      combined.throwIfAborted();
      if (!scores || scores.size !== candidates.length) return recallCurrentIndex(query);
      // Permissions, expiration and supersession can change while the provider is running.
      const fresh = recallCurrentIndex({ ...expandedQuery, viewer: { ...query.viewer, now: Math.max(query.viewer.now ?? 0, Date.now()) } });
      const scoreById = new Map(candidates.map((hit, index) => [hit.atomId, scores.get(index)!]));
      const ordered = fresh.hits.filter((hit) => scoreById.has(hit.atomId)).sort((a, b) =>
        (scoreById.get(b.atomId) ?? -Infinity) - (scoreById.get(a.atomId) ?? -Infinity));
      const reserve = fresh.hits.find((hit) => hit.paths.length === 1 && hit.paths[0] === 'graph'
        && (hit.graphStrength ?? 0) >= MIN_GRAPH_RESERVE_STRENGTH && scoreById.has(hit.atomId));
      return selectHits(fresh, keepGraphRecallHit(ordered, reserve, limit), limit, budget);
    },
    recallPersonaSelf(personaId, query) {
      controller.signal.throwIfAborted();
      const { embedding } = query;
      if (embedding && embeddingGenerations.has(embedding)
        && embeddingGenerations.get(embedding) !== readVectorIndexMarker(db)?.generation) return [];
      return local.recallPersonaSelf?.(personaId, query) ?? [];
    },
    async queryEmbedding(text, signal, timeoutMs = config.embedTimeoutMs) {
      const generation = readVectorIndexMarker(db)?.generation;
      const vector = await queryEmbeddingForRecall({
        llm: ctx.get('llm'),
        db,
        text,
        signal: AbortSignal.any([signal, controller.signal]),
        timeoutMs,
        log,
      });
      if (generation !== readVectorIndexMarker(db)?.generation) return undefined;
      if (vector) embeddingGenerations.set(vector, generation);
      return vector;
    },
  };
  ctx.provide('recall', recall);
  const llm = ctx.llm;
  function getTarget() {
    const profile = llm.embedProfile('text');
    return profile && { dimension: profile.hotDim, modelId: profile.modelUid ?? '' };
  }
  try {
    const target = getTarget();
    if (target) {
      const status = ensureVectorIndex({ db, ...target });
      if (!status.available) log.warn('向量索引降级', { reason: status.reason });
    }
  } catch (error) {
    log.warn('初始化向量索引失败，召回使用本地文本和关系通道', error);
  }
  const backfill = startEmbeddingBackfill({
    db,
    signal: controller.signal,
    getTarget,
    embed: async (texts, _kind, signal) => {
      const target = getTarget();
      if (!target) return [];
      const result = await llm.embed({ texts, kind: 'document', signal });
      if ((result.profile.modelUid ?? '') !== target.modelId || result.profile.hotDim !== target.dimension) {
        throw new Error('回填模型与当前索引模型不一致');
      }
      return result.vectors;
    },
    intervalMs: config.backfillIntervalMs,
    log,
  });
  ctx.provide('embeddingBackfill', backfill);
  const tools = createBuiltinToolRegistry({
    db,
    privacy: ctx.cognitive.privacy,
    personas: ctx.cognitive.personas,
    recall,
    toolNames: ['memory_recall', 'memory_evidence'],
    onMemoryAccess: access.record,
    auth: ctx.get('auth'),
    approval: ctx.get('approval'),
  });
  const runWithBudget = createRecallBudgetRunner();
  for (const spec of tools.tools) {
    ctx.pipeline.registerTool({
      ...spec,
      async execute(args, call) {
        return runWithBudget(call.event, AbortSignal.any([call.signal, controller.signal]), async (signal) => {
          const result = await tools.execute(spec.name, (args ?? {}) as Record<string, unknown>, { ...call, signal });
          if (!result.ok) throw new Error(result.reason ?? '记忆检索失败');
          return typeof result.content === 'string' ? result.content : '';
        });
      },
    });
  }
  registerMemoryRecallCommand(ctx);
  void ctx.inject(['webui'], (scope) => registerMemoryStudio(scope, name, RECALL_ROUTES));
  ctx.effect(() => async () => {
    controller.abort(new Error('memory-recall unloaded'));
    access.stop();
    await backfill.stop();
  });
}
