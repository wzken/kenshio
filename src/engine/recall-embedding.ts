import type { Database } from 'better-sqlite3';
import type { LlmService } from '../contracts.ts';
import { readVectorIndexMarker } from '../ledger/indexes.ts';
import { createDeadline, raceWithSignal, timeoutOf } from './timeout.ts';

export interface RecallEmbeddingOptions {
  llm?: LlmService;
  text: string;
  signal: AbortSignal;
  timeoutMs?: number;
  db?: Database;
  log?: { warn(message: string, detail?: unknown): void };
}

/** Shared query encoding for automatic recall and explicit memory tools. */
export async function queryEmbeddingForRecall(options: RecallEmbeddingOptions): Promise<Float32Array | undefined> {
  const { llm, signal } = options;
  signal.throwIfAborted();
  const text = options.text.trim();
  if (!llm || !text) return undefined;
  const warn = (message: string, detail?: unknown): void => options.log?.warn(message, detail);
  let profile;
  try {
    profile = llm.embedProfile?.('text');
  } catch (error) {
    warn('读取嵌入档位失败（本轮降级纯 FTS）', error);
    return undefined;
  }
  if (!profile) return undefined;
  const timeoutMs = Math.max(0, Math.floor(options.timeoutMs ?? 1200));
  const deadline = createDeadline(signal, timeoutMs, 'RECALL_EMBED');
  try {
    const result = await raceWithSignal(llm.embed({ texts: [text], kind: 'query', signal: deadline.signal }), deadline.signal);
    signal.throwIfAborted();
    const vector = result.vectors[0];
    const expected = Math.max(1, Math.floor(result.profile.hotDim ?? result.profile.dim));
    if (!vector || vector.length < expected || !vector.every(Number.isFinite)) {
      warn('查询向量为空或维度无效（本轮降级纯 FTS）', { actualDim: vector?.length ?? 0, expectedDim: expected });
      return undefined;
    }
    if (options.db) {
      const marker = readVectorIndexMarker(options.db);
      const modelId = result.profile.modelUid ?? '';
      if (!marker || marker.degraded || marker.dimension !== expected || marker.modelId !== modelId) {
        warn('查询向量模型与索引不一致（本轮降级纯 FTS）', { modelId, indexModelId: marker?.modelId, expectedDim: expected, indexDim: marker?.dimension });
        return undefined;
      }
    }
    return vector.length === expected ? vector : vector.slice(0, expected);
  } catch (error) {
    if (signal.aborted) throw error;
    if ((error as { code?: string } | null)?.code === 'CONTENT_FILTER') throw error;
    warn('查询向量生成失败（本轮降级纯 FTS）', {
      timeoutMs,
      timedOut: Boolean(timeoutOf(deadline.signal, 'RECALL_EMBED')),
      message: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  } finally {
    deadline.dispose();
  }
}
