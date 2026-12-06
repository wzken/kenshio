import { pluginLogger, type Context, type RecallService, type RecallHit, type RecallResult } from '../contracts.ts';
import { createBuiltinToolRegistry } from '../engine/builtin-tools.ts';
import { registerMemoryRecallCommand } from '../engine/memory-command.ts';
import { createRecallBudgetRunner } from '../engine/recall-budget.ts';
import { queryEmbeddingForRecall } from '../engine/recall-embedding.ts';
import { startAccessLifecycle } from '../ledger/access-lifecycle.ts';
import { startEmbeddingBackfill, type EmbeddingBackfill } from '../ledger/embedding-backfill.ts';
import { ensureVectorIndex } from '../ledger/indexes.ts';
import { createRecallService } from '../ledger/recall.ts';
import { createReranker } from '../runtime/rerank.ts';
import { registerMemoryStudio } from '../studio/memory-registration.ts';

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
  const rerankConfig = {
    baseUrl: (config.rerankBaseUrl ?? '').trim(),
    apiKey: (config.rerankApiKey ?? '').trim(),
    model: (config.rerankModel ?? '').trim(),
  };
  const rerank = config.rerankEnabled === true && rerankConfig.baseUrl && rerankConfig.apiKey
    ? createReranker(rerankConfig, { timeoutMs: 2000, log, label: '记忆' })
    : undefined;
  const recall: RecallService = {
    recall(query) {
      controller.signal.throwIfAborted();
      return local.recall(query);
    },
    async recallAsync(query, signal) {
      const combined = AbortSignal.any([signal, controller.signal]);
      combined.throwIfAborted();
      if (!rerank || !query.text.trim()) return local.recall(query);
      const limit = Math.max(1, Math.floor(query.limit ?? 10));
      const budget = Math.max(0, Math.floor(query.charBudget ?? 2000));
      if (!Number.isFinite(budget) || !Number.isFinite(limit) || budget === 0 || limit > MAX_RERANK_CANDIDATES) return local.recall(query);
      const expandedQuery = { ...query, limit: MAX_RERANK_CANDIDATES, charBudget: MAX_RERANK_CANDIDATES * MAX_RERANK_TEXT };
      const initial = local.recall(expandedQuery);
      const candidates = initial.hits.slice(0, MAX_RERANK_CANDIDATES);
      if (candidates.length < 2) return local.recall(query);
      const { scores } = await rerank(query.text.slice(0, MAX_RERANK_TEXT),
        candidates.map((hit) => `${hit.content}\n${hit.enrichedText ?? ''}`.slice(0, MAX_RERANK_TEXT)), combined);
      combined.throwIfAborted();
      if (!scores || scores.size !== candidates.length) return local.recall(query);
      // Permissions, expiration and supersession can change while the provider is running.
      const fresh = local.recall({ ...expandedQuery, viewer: { ...query.viewer, now: Math.max(query.viewer.now ?? 0, Date.now()) } });
      const scoreById = new Map(candidates.map((hit, index) => [hit.atomId, scores.get(index)!]));
      const ordered = fresh.hits.filter((hit) => scoreById.has(hit.atomId)).sort((a, b) =>
        (scoreById.get(b.atomId) ?? -Infinity) - (scoreById.get(a.atomId) ?? -Infinity));
      return selectHits(fresh, ordered, limit, budget);
    },
    queryEmbedding(text, signal, timeoutMs = config.embedTimeoutMs) {
      return queryEmbeddingForRecall({
        llm: ctx.get('llm'),
        db,
        text,
        signal: AbortSignal.any([signal, controller.signal]),
        timeoutMs,
        log,
      });
    },
  };
  ctx.provide('recall', recall);
  let backfill: EmbeddingBackfill | undefined;
  try {
    const llm = ctx.get('llm');
    const profile = llm?.embedProfile?.('text');
    if (profile && llm) {
      const status = ensureVectorIndex({ db, dimension: profile.hotDim, type: 'float', modelId: profile.modelUid ?? '' });
      if (status.available) {
        backfill = startEmbeddingBackfill({
          db,
          signal: controller.signal,
          embed: async (texts, _kind, signal) => {
            const result = await llm.embed({ texts, kind: 'document', signal });
            if ((result.profile.modelUid ?? '') !== (profile.modelUid ?? '') || result.profile.hotDim !== profile.hotDim) {
              throw new Error('回填模型与当前索引模型不一致');
            }
            if (result.vectors.some((vector) => vector.length !== profile.hotDim)) {
              throw new Error('回填向量与当前索引维度不一致');
            }
            return result.vectors;
          },
          modelId: profile.modelUid ?? '',
          intervalMs: config.backfillIntervalMs,
          log,
        });
        ctx.provide('embeddingBackfill', backfill);
      } else {
        log.warn('向量索引降级', { reason: status.reason });
      }
    }
  } catch (error) {
    log.warn('初始化向量索引失败，召回使用本地文本和关系通道', error);
  }
  const access = startAccessLifecycle({ db, log });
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
  void ctx.inject(['webui'], (scope) => registerMemoryStudio(scope, name));
  ctx.effect(() => async () => {
    controller.abort(new Error('memory-recall unloaded'));
    access.stop();
    await backfill?.stop();
  });
}
