import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { pruneTransportOutbox } from '../engine/effects.ts';
import { pruneDistilledUtterances } from '../ledger/distiller.ts';
import type {
  Distiller,
  MediaVault,
  ProactiveFeedback,
  ProactiveScheduler,
  ScopeKey,
} from '../contracts.ts';

/**
 * 后台定时四件套（P0-4）：主动跟进 + 接话率扫描、记忆蒸馏、媒体 GC。
 *
 * 运行约束（2GB 容器 + 只读根 FS）：
 * - 每个任务独立 in-flight 互斥：上一轮没跑完就跳过本轮，绝不并发堆叠；
 * - 全部 `.catch()`，任何异常只记日志，不影响主链；
 * - 定时器 `unref()`，并在 `stop()` / `ctx.effect` / `before-shutdown` 中 `clearInterval`；
 * - 主动跟进仅在 v2 主链开启时运行（`enableProactive=false` 时只保留蒸馏与 GC）。
 */

export interface BackgroundJobsOptions {
  db: Database;
  proactive?: ProactiveScheduler;
  feedback?: ProactiveFeedback;
  distiller?: Distiller;
  media?: MediaVault;
  enableProactive?: boolean;
  now?: () => number;
  intervals?: {
    proactiveMs?: number;
    distillMs?: number;
    pruneMs?: number;
  };
  /** 冷媒体保留时长（默认 14 天，与 MediaVault 默认一致）。 */
  ephemeralMaxAgeMs?: number;
  /** 幂等记录保留时长（默认 30 天）。活跃传输和回复路径的 sending 记录受保护。 */
  outboxRetentionMs?: number;
  /** 每轮蒸馏最多处理的 scope 数。 */
  distillScopesPerRound?: number;
  /** 测试/运维覆盖项；缺省使用 P5.2 生产上限。 */
  turnTraceRetentionMs?: number;
  turnTraceMaxRows?: number;
  proactiveFeedbackRetentionMs?: number;
  inboundDedupeRetentionMs?: number;
  /** 数据根目录（用于 cache/ 容量 GC）。 */
  dataDir?: string;
  /** `data/cache/` 体积上限（MB）；可传 getter 让设置页修改后下一轮 GC 立即生效。 */
  cacheMaxMb?: number | (() => number);
  log?: { info(message: string): void; warn(message: string, error?: unknown): void };
}

export interface BackgroundJobs {
  stop(): void;
  readonly running: { proactive: boolean; distill: boolean; prune: boolean };
  runProactive(): Promise<void>;
  runDistill(): Promise<void>;
  runPrune(): Promise<void>;
}

export const DEFAULT_OUTBOX_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const TURN_TRACE_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const TURN_TRACE_MAX_ROWS = 50_000;
export const PROACTIVE_FEEDBACK_RETENTION_MS = 90 * 24 * 60 * 60_000;
export const INBOUND_DEDUPE_RETENTION_MS = 7 * 24 * 60 * 60_000;

/**
 * 按修改时间从旧到新清理目录，直到总字节数不超过 maxBytes。
 * 只处理普通文件，跳过符号链接；单个文件删除失败不影响其余文件。
 */
export function pruneCacheDirectory(dir: string, maxBytes: number): { removed: number; bytes: number } {
  const limit = Math.max(0, Math.floor(maxBytes));
  const files: Array<{ abs: string; size: number; mtimeMs: number }> = [];
  const walk = (current: string, depth: number): void => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(abs, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stat = fs.statSync(abs);
        files.push({ abs, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        /* 并发删除 */
      }
    }
  };
  walk(dir, 0);
  let total = files.reduce((sum, file) => sum + file.size, 0);
  if (total <= limit) return { removed: 0, bytes: 0 };
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  let bytes = 0;
  for (const file of files) {
    if (total <= limit) break;
    try {
      fs.rmSync(file.abs, { force: true });
      total -= file.size;
      bytes += file.size;
      removed += 1;
    } catch {
      /* 删除失败：保留，下一轮再试 */
    }
  }
  return { removed, bytes };
}

export const DEFAULT_INTERVALS = {
  proactiveMs: 60_000,
  distillMs: 5 * 60_000,
  pruneMs: 6 * 60 * 60_000,
} as const;

export function startBackgroundJobs(options: BackgroundJobsOptions): BackgroundJobs {
  const db = options.db;
  const now = options.now ?? (() => Date.now());
  const intervals = { ...DEFAULT_INTERVALS, ...(options.intervals ?? {}) };
  const distillScopes = Math.max(1, Math.floor(options.distillScopesPerRound ?? 20));
  const turnTraceRetentionMs = Math.max(0, Math.floor(
    options.turnTraceRetentionMs ?? TURN_TRACE_RETENTION_MS,
  ));
  const turnTraceMaxRows = Math.max(1, Math.floor(options.turnTraceMaxRows ?? TURN_TRACE_MAX_ROWS));
  const proactiveFeedbackRetentionMs = Math.max(0, Math.floor(
    options.proactiveFeedbackRetentionMs ?? PROACTIVE_FEEDBACK_RETENTION_MS,
  ));
  const inboundDedupeRetentionMs = Math.max(0, Math.floor(
    options.inboundDedupeRetentionMs ?? INBOUND_DEDUPE_RETENTION_MS,
  ));
  const log = options.log ?? {
    info: (message: string) => console.log(`[jobs] ${message}`),
    warn: (message: string, error?: unknown) => console.warn(`[jobs] ${message}`, error ?? ''),
  };
  const running = { proactive: false, distill: false, prune: false };
  const timers: Array<ReturnType<typeof setInterval>> = [];
  let stopped = false;

  const tableExists = (name: string): boolean => {
    const row = db
      .prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name);
    return Boolean(row);
  };

  async function runProactive(): Promise<void> {
    if (stopped || running.proactive) return;
    if (!options.enableProactive || !options.proactive) return;
    running.proactive = true;
    try {
      const at = now();
      const result = await options.proactive.tick(at);
      // 接话率扫描：把 30 分钟窗口内没人接的主动消息标成 ignored，喂给价值模型。
      options.feedback?.sweep(at);
      if (result.enqueued > 0) {
        log.info(`主动跟进：due=${result.due} enqueued=${result.enqueued} deferred=${result.deferred ?? 0}`);
      }
    } catch (err) {
      log.warn('主动跟进 tick 失败', err);
    } finally {
      running.proactive = false;
    }
  }

  async function runDistill(): Promise<void> {
    if (stopped || running.distill) return;
    if (!options.distiller) return;
    running.distill = true;
    try {
      // 只挑最近有写入的 scope，避免每轮遍历全库；蒸馏器自身按游标跳过无新增的 scope。
      const scopes = db
        .prepare(
          `SELECT scope_key, MAX(seq) AS lastSeq FROM atoms
           WHERE is_active = 1
           GROUP BY scope_key
           ORDER BY lastSeq DESC
           LIMIT ?`,
        )
        .all(distillScopes) as Array<{ scope_key: string; lastSeq: number }>;
      for (const row of scopes) {
        if (stopped) return;
        try {
          await options.distiller.distill(row.scope_key as ScopeKey);
        } catch (err) {
          log.warn(`蒸馏失败（${row.scope_key}，下一轮重试）`, err);
        }
      }
    } catch (err) {
      log.warn('蒸馏扫描失败', err);
    } finally {
      running.distill = false;
    }
  }

  async function runPrune(): Promise<void> {
    if (stopped || running.prune) return;
    running.prune = true;
    try {
      const at = now();
      // 1) effect_outbox GC：清理过期的已送达记录和遗留的后台投递认领。
      const retention = Math.max(0, Math.floor(options.outboxRetentionMs ?? DEFAULT_OUTBOX_RETENTION_MS));
      const expiredTransport = pruneTransportOutbox(db, at - retention);
      const expiredOutbox = expiredTransport + db
        .prepare("DELETE FROM effect_outbox WHERE status = 'delivered' AND updated_at < ?")
        .run(at - retention).changes;
      if (expiredOutbox > 0) log.info(`幂等 outbox GC：清理 ${expiredOutbox} 条过期记录`);

      // 2) 观测/调度历史裁剪：先按时间，再按行数上限兜底，避免一次性大库拖垮 prune。
      const expiredTraces = db
        .prepare('DELETE FROM turn_traces WHERE started_at < ?')
        .run(at - turnTraceRetentionMs).changes;
      const overflowTraces = db
        .prepare(
          `DELETE FROM turn_traces
           WHERE rowid IN (
             SELECT rowid FROM turn_traces
             ORDER BY started_at DESC, rowid DESC
             LIMIT -1 OFFSET ?
           )`,
        )
        .run(turnTraceMaxRows).changes;
      if (expiredTraces + overflowTraces > 0) {
        log.info(
          `turn_traces GC：清理 ${expiredTraces + overflowTraces} 条（过期 ${expiredTraces} / 超限 ${overflowTraces}）`,
        );
      }
      const expiredFeedback = db
        .prepare('DELETE FROM proactive_feedback WHERE delivered_at < ?')
        .run(at - proactiveFeedbackRetentionMs).changes;
      if (expiredFeedback > 0) log.info(`proactive_feedback GC：清理 ${expiredFeedback} 条过期反馈`);
      if (tableExists('inbound_dedupe')) {
        const expiredInbound = db
          .prepare('DELETE FROM inbound_dedupe WHERE received_at < ?')
          .run(at - inboundDedupeRetentionMs).changes;
        if (expiredInbound > 0) log.info(`inbound_dedupe GC：清理 ${expiredInbound} 条去重记录`);
      }
      const prunedUtterances = pruneDistilledUtterances(db, { now: at });
      if (prunedUtterances > 0) {
        log.info(`utterance GC：软清理 ${prunedUtterances} 条已蒸馏旧流水（claim/core_blocks 保留）`);
      }

      // 3) cache/ 容量 GC：按 mtime 从旧到新清理，确保系统设置里的 cacheMaxMb 真正生效。
      const configuredCacheMaxMb =
        typeof options.cacheMaxMb === 'function' ? options.cacheMaxMb() : options.cacheMaxMb;
      if (options.dataDir && configuredCacheMaxMb !== undefined) {
        const maxBytes = Math.max(16, configuredCacheMaxMb) * 1024 * 1024;
        const cache = pruneCacheDirectory(path.join(options.dataDir, 'cache'), maxBytes);
        if (cache.removed > 0) {
          log.info(`缓存 GC：清理 ${cache.removed} 个文件，释放 ${(cache.bytes / 1024 / 1024).toFixed(1)} MB`);
        }
      }

      // 4) 媒体 GC：冷 ephemeral 文件 + 元数据。
      if (options.media) {
        const { deleted } = await options.media.prune({
          now: at,
          ...(options.ephemeralMaxAgeMs !== undefined ? { ephemeralMaxAgeMs: options.ephemeralMaxAgeMs } : {}),
        });
        if (deleted > 0) log.info(`媒体 GC：清理 ${deleted} 条冷 ephemeral`);
      }
    } catch (err) {
      log.warn('GC 失败（下一轮重试）', err);
    } finally {
      running.prune = false;
    }
  }

  function schedule(run: () => Promise<void>, intervalMs: number, name: string): void {
    const timer = setInterval(() => {
      void run().catch((err: unknown) => log.warn(`${name} 定时任务异常`, err));
    }, Math.max(10, intervalMs));
    (timer as { unref?: () => void }).unref?.();
    timers.push(timer);
  }

  schedule(runProactive, intervals.proactiveMs, 'proactive');
  schedule(runDistill, intervals.distillMs, 'distill');
  schedule(runPrune, intervals.pruneMs, 'prune');

  return {
    stop(): void {
      stopped = true;
      for (const timer of timers) clearInterval(timer);
      timers.length = 0;
    },
    running,
    runProactive,
    runDistill,
    runPrune,
  };
}
