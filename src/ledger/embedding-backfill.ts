import type { Database } from 'better-sqlite3';
import { ensureVectorIndex, readVectorIndexMarker, VEC_INDEX_TABLE, VEC_INDEX_COLD_TABLE, type VectorIndexStatus } from './indexes.ts';
import { raceWithSignal } from '../engine/timeout.ts';
import { memoryConsentRevision, memoryConsentSnapshot } from './memory-consent.ts';
import { learnableAtomSql } from './learning-policy.ts';
import { contentFilterStage } from './learning-holds.ts';
import type { ScopeKey } from '../contracts.ts';

/**
 * 原子向量回填：把还没有向量的 `atoms` 批量写进 `vec_atoms_hot`。
 *
 * 运行约束（2GB 容器）：
 * - **in-flight 互斥**：上一批没跑完就跳过本次 tick，绝不并发堆叠；
 * - 定时器 `unref()` + `ctx.effect` 停止，不阻止进程退出、不残留；
 * - 单批 32 条、跳过空内容/非活跃原子，CPU embedding 慢时自动降速；
 * - **缺口驱动**：按「atoms 中还没有向量的行」取批（`NOT EXISTS` 反查缺失集合），
 *   而不是按 `MAX(rowid)` 水位推进。水位以上无缺口时回扫；暂缓清单溢出后，
 *   只回扫被淘汰批次末条之后的缺口，旧缺口待重建或重启后再查；
 * - 明确内容拒绝只暂缓本代回填实际送出的批次，不影响普通召回、其他学习任务或后续缺口；
 * - **失败退避**：连续失败按 5s → 30s → 5min → 30min 递增（上限 30min），退避窗口内
 *   tick 与 `kick()` 均静默跳过，不再反复加载模型；
 * - **日志抑噪**：仅第 1 次与第 3 次失败各 warn 一条，之后连续失败静默；恢复成功时
 *   重置计数并打一条 info；
 * - 任何错误只记日志，不影响主链。
 */

export interface EmbeddingBackfillOptions {
  db: Database;
  embed: (texts: string[], kind?: 'text', signal?: AbortSignal) => Promise<Float32Array[]>;
  signal?: AbortSignal;
  /** 当前模型与已有索引不匹配时暂停写入，等待显式重建。 */
  getTarget?: () => VectorTarget | undefined;
  batch?: number;
  intervalMs?: number;
  /** 连续失败退避阶梯（毫秒，按失败次数取，最后一档封顶）；默认 5s/30s/5min/30min。 */
  retryDelaysMs?: readonly number[];
  now?: () => number;
  log?: {
    warn(message: string, error?: unknown): void;
    info?(message: string): void;
  };
}

interface VectorTarget {
  dimension: number;
  modelId: string;
}

export interface EmbeddingBackfill {
  /** 触发一次（可带刚写入的 seq 提示，仅用于尽快调度）。 */
  kick(seq?: number): void;
  /** 立即跑一批（测试/运维用）。 */
  runOnce(): Promise<number>;
  rebuild<T extends VectorTarget>(resolveTarget: (signal: AbortSignal) => Promise<T>): Promise<{ target: T; index: VectorIndexStatus }>;
  stop(): Promise<void>;
  readonly running: boolean;
}

const DEFAULT_BATCH = 32;
const MAX_HELD_BATCHES = 128;
const DEFAULT_INTERVAL_MS = 5_000;
/** 连续失败退避阶梯：5s → 30s → 5min → 30min（之后维持 30min）。 */
const DEFAULT_RETRY_DELAYS_MS = [5_000, 30_000, 5 * 60_000, 30 * 60_000] as const;

function tableExists(db: Database, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function toVectorBuffer(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

export function startEmbeddingBackfill(options: EmbeddingBackfillOptions): EmbeddingBackfill {
  const db = options.db;
  const table = VEC_INDEX_TABLE;
  const batch = Math.max(1, Math.min(256, Math.floor(options.batch ?? DEFAULT_BATCH)));
  const intervalMs = Math.max(100, Math.floor(options.intervalMs ?? DEFAULT_INTERVAL_MS));
  const retryDelays = (options.retryDelaysMs?.length ? options.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS)
    .map((delay) => Math.max(0, Math.floor(delay)));
  const now = options.now ?? (() => Date.now());
  const warn = (message: string, error?: unknown): void => {
    if (options.log) options.log.warn(message, error);
    else console.warn(`[embed-backfill] ${message}`, error ?? '');
  };
  const info = (message: string): void => {
    if (options.log?.info) options.log.info(message);
    else console.log(`[embed-backfill] ${message}`);
  };

  let running = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let consecutiveFailures = 0;
  let nextRetryAt = 0;
  /** 扫描位置不是完成凭据；空批时从回扫下界重查缺口。 */
  let watermark = 0;
  let rescanAfter = 0;
  let indexKey: string | undefined;
  const heldBatches: number[][] = [];
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  let inFlight: Promise<number> | undefined;
  let batchController: AbortController | undefined;
  let rebuildInFlight: Promise<unknown> | undefined;

  /** 记录一次失败并进入退避；只在第 1/3 次打日志，避免不可用模型每 5s 刷屏。 */
  function recordFailure(err: unknown, message = '回填批次失败'): void {
    consecutiveFailures += 1;
    const delay = retryDelays[Math.min(consecutiveFailures - 1, retryDelays.length - 1)]!;
    nextRetryAt = now() + delay;
    const seconds = Math.max(1, Math.round(delay / 1_000));
    if (consecutiveFailures === 1) {
      warn(`${message}（第 1 次，${seconds}s 后重试；连续失败将退避到 30min）`, err);
    } else if (consecutiveFailures === 3) {
      warn(`${message}（第 3 次，已进入降级退避，后续连续失败静默）`, err);
    }
  }

  function resetBackoff(): void {
    consecutiveFailures = 0;
    nextRetryAt = 0;
  }

  function matchesTarget(marker: VectorTarget): boolean {
    if (!options.getTarget) return true;
    const target = options.getTarget();
    return target?.dimension === marker.dimension && target.modelId === marker.modelId;
  }

  async function runBatch(batchSignal: AbortSignal): Promise<number> {
    // 退避窗口内静默跳过：tick 与 kick() 都不会再触发模型加载/embedding 调用。
    if (now() < nextRetryAt) return 0;
    running = true;
    try {
      const marker = readVectorIndexMarker(db);
      if (!marker || marker.degraded || marker.type !== 'float' || !matchesTarget(marker) || !tableExists(db, table)) return 0;
      const key = JSON.stringify([marker.modelId, marker.dimension, marker.generation]);
      if (key !== indexKey) {
        indexKey = key;
        heldBatches.length = 0;
        watermark = rescanAfter = 0;
      }
      const held = JSON.stringify(heldBatches.flat());
      const missingOther = tableExists(db, VEC_INDEX_COLD_TABLE)
        ? `AND NOT EXISTS (SELECT 1 FROM ${VEC_INDEX_COLD_TABLE} v WHERE v.rowid = a.seq)` : '';
      const selectMissing = db.prepare(
        `SELECT a.seq AS seq, a.content AS content, a.scope_key AS scopeKey FROM atoms a
         WHERE a.seq > ?
           AND a.kind = 'claim'
           AND a.is_active = 1
           AND (a.expires_at IS NULL OR a.expires_at > ?)
           AND length(trim(a.content)) > 0
           AND ${learnableAtomSql('a')}
           AND a.seq NOT IN (SELECT value FROM json_each(?))
           AND NOT EXISTS (SELECT 1 FROM ${table} v WHERE v.rowid = a.seq)
           ${missingOther}
         ORDER BY a.seq ASC LIMIT ?`,
      );
      type Candidate = { seq: number; content: string; scopeKey: ScopeKey };
      let rows = selectMissing.all(watermark, now(), held, batch) as Candidate[];
      if (rows.length === 0 && watermark > rescanAfter) {
        // 水位以上已无缺口：立即回扫一次，补齐此前的空向量/临时失败。
        watermark = rescanAfter;
        rows = selectMissing.all(watermark, now(), held, batch) as Candidate[];
      }
      if (rows.length === 0) return 0;
      const scannedThrough = rows[rows.length - 1]!.seq;
      const policies = new Map<ScopeKey, ReturnType<typeof memoryConsentSnapshot>>();
      rows = rows.filter(row => {
        let policy = policies.get(row.scopeKey);
        if (!policy) { policy = memoryConsentSnapshot(db, row.scopeKey); policies.set(row.scopeKey, policy); }
        return !policy.restricted(row.content);
      });
      if (!rows.length) { watermark = scannedThrough; return 0; }
      let vectors: Float32Array[] | undefined;
      let refusal: ReturnType<typeof contentFilterStage>;
      try {
        vectors = await raceWithSignal(options.embed(rows.map((row) => row.content), 'text', batchSignal), batchSignal);
      } catch (error) {
        if (batchSignal.aborted) return 0;
        refusal = contentFilterStage(error);
        if (!refusal) {
          // Provider errors can echo the request body. Do not forward the raw exception.
          recordFailure(undefined, '向量回填调用失败');
          return 0;
        }
      }
      if (batchSignal.aborted || !matchesTarget(marker)) return 0;
      const current = readVectorIndexMarker(db);
      if (!current || current.degraded || current.type !== marker.type
          || current.generation !== marker.generation
          || current.modelId !== marker.modelId || current.dimension !== marker.dimension) return 0;
      if (refusal) {
        // Keep whole batches, never a numeric range: consent can leave holes in the scan.
        heldBatches.push(rows.map(row => row.seq));
        if (heldBatches.length > MAX_HELD_BATCHES) {
          // Do not cycle evicted batches back into a full scan on a rejecting endpoint.
          const oldest = heldBatches.shift()!;
          rescanAfter = Math.max(rescanAfter, oldest.at(-1)!);
        }
        watermark = Math.max(rescanAfter, scannedThrough);
        resetBackoff();
        warn('模型拒绝向量回填，已暂缓本批', { stage: refusal, batchSize: rows.length });
        return 0;
      }
      if (!Array.isArray(vectors) || vectors.length !== rows.length) {
        recordFailure(
          new Error(`embedding 返回数量不匹配：${vectors?.length ?? 0}/${rows.length}`),
          'embedding 返回数量不匹配',
        );
        return 0;
      }
      const expectedDim = marker.dimension;
      // 维度口径与建表/查询一致：写错维度会让 vec0 插入失败或留下错位索引。
      const insert = db.prepare(
        `INSERT INTO ${table} (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)`,
      );
      let written = 0;
      let empty = 0;
      let dimensionMismatch = 0;
      const mismatchedDims = new Set<number>();
      const gapSeqs: number[] = [];
      const active = db.prepare(`SELECT 1 FROM atoms a WHERE a.seq = ? AND a.kind = 'claim' AND a.is_active = 1
        AND ${learnableAtomSql('a')}
        AND (a.expires_at IS NULL OR a.expires_at > ?)
        AND NOT EXISTS (SELECT 1 FROM ${table} v WHERE v.rowid = a.seq) ${missingOther}`);
      db.transaction(() => {
        for (const [key, policy] of policies) {
          if (memoryConsentRevision(db, key) !== policy.revision) return;
        }
        for (let i = 0; i < rows.length; i += 1) {
          if (!active.get(rows[i]!.seq, now())) continue;
          const vector = vectors[i];
          // 无效向量保留为缺口，下一轮 NOT EXISTS 会重新选中。
          if (!(vector instanceof Float32Array) || vector.length === 0 || !vector.every(Number.isFinite)) {
            empty += 1;
            if (gapSeqs.length < 5) gapSeqs.push(rows[i]!.seq);
            continue;
          }
          if (vector.length !== expectedDim) {
            dimensionMismatch += 1;
            mismatchedDims.add(vector.length);
            if (gapSeqs.length < 5) gapSeqs.push(rows[i]!.seq);
            continue;
          }
          insert.run(rows[i]!.seq, toVectorBuffer(vector));
          written += 1;
        }
      })();
      // 只推进到本批最后一条；空批时归零重扫 → 「连续成功边界 + 回扫缺口」。
      watermark = scannedThrough;
      if (empty > 0) {
        warn(`本批有 ${empty} 条原子返回空向量或无效向量，已保留为待回填缺口`, {
          batchSize: rows.length,
          seqs: gapSeqs,
        });
      }
      if (dimensionMismatch > 0) {
        warn(`本批有 ${dimensionMismatch} 条向量维度与索引不一致，已拒绝写入并保留缺口`, {
          batchSize: rows.length,
          expectedDim,
          actualDim: mismatchedDims.size === 1 ? [...mismatchedDims][0] : undefined,
          actualDims: [...mismatchedDims].slice(0, 8),
          seqs: gapSeqs,
        });
      }
      if (written === 0 && (empty > 0 || dimensionMismatch > 0)) {
        recordFailure(new Error('本批无可写入向量（空向量或维度不一致）'), '回填批次无有效向量');
        return 0;
      }
      // 成功探测：恢复后重置计数与退避窗口（只打一条 info，便于确认"已自愈"）。
      if (consecutiveFailures > 0) {
        info(`嵌入回填已恢复（此前连续失败 ${consecutiveFailures} 次）`);
        resetBackoff();
      }
      return written;
    } catch (err) {
      if (!batchSignal.aborted) recordFailure(err);
      return 0;
    } finally {
      running = false;
    }
  }

  function runOnce(): Promise<number> {
    if (inFlight || rebuildInFlight || stopped || signal.aborted) return Promise.resolve(0);
    batchController = new AbortController();
    inFlight = runBatch(AbortSignal.any([signal, batchController.signal])).finally(() => {
      inFlight = undefined;
      batchController = undefined;
    });
    return inFlight;
  }

  function kick(): void {
    void runOnce().catch((err: unknown) => warn('回填失败', err));
  }

  function rebuild<T extends VectorTarget>(resolveTarget: (signal: AbortSignal) => Promise<T>): Promise<{ target: T; index: VectorIndexStatus }> {
    batchController?.abort();
    const pending = (rebuildInFlight ?? inFlight ?? Promise.resolve()).catch(() => {});
    const result = pending.then(async () => {
      signal.throwIfAborted();
      const target = await raceWithSignal(resolveTarget(signal), signal);
      signal.throwIfAborted();
      if (!matchesTarget(target)) throw new Error('Embedding rebuild target is no longer active');
      const index = ensureVectorIndex({ db, ...target, rebuild: true });
      if (index.available) {
        watermark = 0;
        resetBackoff();
      }
      return { target, index };
    }).finally(() => {
      if (rebuildInFlight !== result) return;
      rebuildInFlight = undefined;
      kick();
    });
    rebuildInFlight = result;
    return result;
  }

  timer = setInterval(() => {
    // runOnce 内部已吞掉失败；这里只兜底运行期异常，且不在退避窗口重复打日志。
    void runOnce().catch((err: unknown) => warn('回填 tick 失败', err));
  }, intervalMs);
  (timer as { unref?: () => void }).unref?.();

  return {
    kick,
    runOnce,
    rebuild,
    async stop(): Promise<void> {
      stopped = true;
      controller.abort();
      if (timer) clearInterval(timer);
      timer = undefined;
      await Promise.allSettled([inFlight, rebuildInFlight]);
    },
    get running(): boolean {
      return running;
    },
  };
}
