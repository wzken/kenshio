import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  writeJsonAtomic,
  pluginLogger,
  type LlmUsage,
  type PipelineRequest,
  type PluginConfigSchema,
  type TraceRecord,
} from '#kenshio/sdk';

export const name = 'ext-observability';
export const inject = { required: ['pipeline', 'webui', 'storage'] };

export const schema: PluginConfigSchema = {
  title: '用量统计与链路追踪',
  fields: {
    enableTrace: { type: 'boolean', label: '链路详情记录开关', default: false },
    retentionDays: { type: 'number', label: '统计数据保留天数', default: 7 },
    traceDbMaxMb: {
      type: 'number',
      label: '链路详情数据库上限（MB）',
      default: 80,
      slider: { min: 1, max: 1024, step: 1 },
      advanced: true,
      help: '超过后优先删除最旧的链路详情；用量统计不受影响。',
    },
  },
};

export interface RecordedTrace extends TraceRecord {
  id: number;
  ts: number;
  totalMs: number;
  zeroToken: boolean;
  contextSlots: Record<string, string>;
  decidedBy: Record<string, string>;
  mountedTools: string[];
}

const HOUR_MS = 3_600_000;
const RANGE_MS: Record<string, number> = {
  '1h': HOUR_MS,
  '24h': 86_400_000,
  '7d': 604_800_000,
  '30d': 2_592_000_000,
};

const MAX_TRACES = 100;
const MAX_PENDING = 200;
const PENDING_TTL_MS = 5 * 60_000;
const MAX_SLOT_CHARS = 300;
const SENSITIVE_SLOT_RE = /(?:token|secret|password|authorization|cookie|api[_-]?key|credential)/i;

export function redactContextSlots(slots: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(slots ?? {}).slice(0, 50)) {
    const text = String(value ?? '');
    out[key] = SENSITIVE_SLOT_RE.test(key)
      ? '[REDACTED]'
      : text.length > MAX_SLOT_CHARS ? `${text.slice(0, MAX_SLOT_CHARS)}…` : text;
  }
  return out;
}

interface UsageRow {
  prompt_tokens: number;
  cached_tokens: number;
  completion_tokens: number;
  latency_ms: number;
  ttft_ms: number;
  ttft_calls: number;
  calls: number;
  model_uid: string;
  session_id: string;
  caller_id: string | null;
}

interface UsageAgg {
  calls: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  ttftMs: number;
  ttftCalls: number;
  modelUid?: string;
  sessionId?: string;
  callerId?: string;
}

interface TraceExtras {
  triggeredTools?: string[];
  contextSlots?: Record<string, string>;
  decidedBy?: Record<string, string>;
  mountedTools?: string[];
}

interface PendingRequest {
  slots: Record<string, string>;
  decidedBy: Record<string, string>;
  mountedTools: string[];
  triggeredTools: string[];
}

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  const log = pluginLogger(ctx, name);
  const storageDataDir = (ctx.storage as unknown as { dataDir?: string }).dataDir;
  const dataDir = typeof config.__dataDir === 'string' ? config.__dataDir : storageDataDir;
  const stateFile = dataDir ? path.join(dataDir, 'plugin-data', name, 'state.json') : '';

  const usageFields = `model_uid TEXT NOT NULL, session_id TEXT NOT NULL,
      caller_id TEXT NOT NULL DEFAULT 'unknown',
      prompt_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0,
      ttft_ms INTEGER NOT NULL DEFAULT 0, ttft_calls INTEGER NOT NULL DEFAULT 0`;
  ctx.storage.migrate(name, 6, [
    `CREATE TABLE IF NOT EXISTS usage_metrics (
      hour_bucket INTEGER NOT NULL, ${usageFields}, calls INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hour_bucket, model_uid, session_id, caller_id)
    )`,
    `CREATE TABLE IF NOT EXISTS obs_trace_metrics (
      hour_bucket INTEGER PRIMARY KEY, intercepted INTEGER NOT NULL DEFAULT 0, llm_traces INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS obs_traces (seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, payload TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS obs_tool_stats (
      tool_name TEXT PRIMARY KEY, mount_count INTEGER NOT NULL DEFAULT 0, uncached_tokens INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS obs_error_metrics (
      hour_bucket INTEGER PRIMARY KEY, errors INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS obs_recent_usage (ts INTEGER NOT NULL, ${usageFields})`,
    'CREATE INDEX IF NOT EXISTS idx_obs_recent_usage_ts ON obs_recent_usage(ts)',
    `CREATE TABLE IF NOT EXISTS obs_recent_requests (
      ts INTEGER NOT NULL, intercepted INTEGER NOT NULL, degraded INTEGER NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS idx_obs_recent_requests_ts ON obs_recent_requests(ts)',
  ]);

  let traceEnabled = Boolean(config.enableTrace);
  if (stateFile) {
    try {
      const stored = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { enableTrace?: unknown };
      if (typeof stored.enableTrace === 'boolean') traceEnabled = stored.enableTrace;
    } catch {
      // 首次启动或状态文件损坏：沿用插件配置
    }
  }
  const persistTraceState = (): void => {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      writeJsonAtomic(stateFile, { enableTrace: traceEnabled });
    } catch (error) {
      log.warn('保存 Trace 开关状态失败', error);
    }
  };
  let traceSequence = 0;
  const retentionMs = Math.max(1, Number(config.retentionDays) || 7) * 86_400_000;
  const traceDbMaxBytes = Math.max(1, Number(config.traceDbMaxMb) || 80) * 1024 * 1024;

  const traces: RecordedTrace[] = [];
  const lastUsage = new Map<string, { usage: LlmUsage; at: number }>();
  const pendingRequests = new Map<string, { request: PendingRequest; at: number }>();

  const pruneSessionCaches = (): void => {
    const now = Date.now();
    for (const [key, entry] of lastUsage) if (now - entry.at > PENDING_TTL_MS) lastUsage.delete(key);
    for (const [key, entry] of pendingRequests) if (now - entry.at > PENDING_TTL_MS) pendingRequests.delete(key);
    while (lastUsage.size > MAX_PENDING) {
      const oldest = lastUsage.keys().next().value;
      if (oldest === undefined) break;
      lastUsage.delete(oldest);
    }
    while (pendingRequests.size > MAX_PENDING) {
      const oldest = pendingRequests.keys().next().value;
      if (oldest === undefined) break;
      pendingRequests.delete(oldest);
    }
  };

  // toolStats 是累计口径（重启后不归零）：启动从 obs_tool_stats 回灌，每次 bot/trace 增量落盘。
  const toolStats = new Map<string, { mountCount: number; uncachedTokens: number }>();

  try {
    const storedTraces = ctx.storage.db
      .prepare('SELECT payload FROM obs_traces ORDER BY seq DESC LIMIT ?')
      .all(MAX_TRACES) as Array<{ payload: string }>;
    for (const row of storedTraces.reverse()) {
      try {
        traces.push(JSON.parse(row.payload) as RecordedTrace);
      } catch (error) {
        log.warn('读取历史链路记录失败，已跳过该条', error);
      }
    }
    traceSequence = Math.max(0, ...traces.map((trace) => trace.id));

    const storedStats = ctx.storage.db
      .prepare('SELECT tool_name, mount_count, uncached_tokens FROM obs_tool_stats')
      .all() as Array<{ tool_name: string; mount_count: number; uncached_tokens: number }>;
    for (const row of storedStats) {
      toolStats.set(row.tool_name, {
        mountCount: Number(row.mount_count) || 0,
        uncachedTokens: Number(row.uncached_tokens) || 0,
      });
    }
  } catch (error) {
    // 旧库/损坏：按空轨迹与空统计启动
    log.warn('读取统计持久化数据失败，按空数据启动', error);
  }

  const upsertUsageStmt = ctx.storage.db.prepare(
    `INSERT INTO usage_metrics (
       hour_bucket, model_uid, session_id, caller_id,
       prompt_tokens, cached_tokens, completion_tokens, latency_ms,
       ttft_ms, ttft_calls, calls
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
     ON CONFLICT(hour_bucket, model_uid, session_id, caller_id) DO UPDATE SET
       prompt_tokens = prompt_tokens + excluded.prompt_tokens,
       cached_tokens = cached_tokens + excluded.cached_tokens,
       completion_tokens = completion_tokens + excluded.completion_tokens,
       latency_ms = latency_ms + excluded.latency_ms,
       ttft_ms = ttft_ms + excluded.ttft_ms,
       ttft_calls = ttft_calls + excluded.ttft_calls,
       calls = calls + 1`,
  );
  const pruneUsageStmt = ctx.storage.db.prepare('DELETE FROM usage_metrics WHERE hour_bucket < ?');

  const upsertTraceMetricsStmt = ctx.storage.db.prepare(
    `INSERT INTO obs_trace_metrics (hour_bucket, intercepted, llm_traces)
     VALUES (?, ?, ?)
     ON CONFLICT(hour_bucket) DO UPDATE SET
       intercepted = intercepted + excluded.intercepted,
       llm_traces = llm_traces + excluded.llm_traces`,
  );
  const pruneTraceMetricsStmt = ctx.storage.db.prepare('DELETE FROM obs_trace_metrics WHERE hour_bucket < ?');
  const upsertErrorStmt = ctx.storage.db.prepare(
    `INSERT INTO obs_error_metrics (hour_bucket, errors, total) VALUES (?, ?, 1)
     ON CONFLICT(hour_bucket) DO UPDATE SET
       errors = errors + excluded.errors,
       total = total + 1`,
  );
  const pruneErrorStmt = ctx.storage.db.prepare('DELETE FROM obs_error_metrics WHERE hour_bucket < ?');
  const insertRecentUsage = ctx.storage.db.prepare(
    `INSERT INTO obs_recent_usage (
       ts, model_uid, session_id, caller_id, prompt_tokens, cached_tokens, completion_tokens,
       latency_ms, ttft_ms, ttft_calls
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertRecentRequest = ctx.storage.db.prepare(
    'INSERT INTO obs_recent_requests (ts, intercepted, degraded) VALUES (?, ?, ?)',
  );
  const pruneRecentUsage = ctx.storage.db.prepare('DELETE FROM obs_recent_usage WHERE ts < ?');
  const pruneRecentRequests = ctx.storage.db.prepare('DELETE FROM obs_recent_requests WHERE ts < ?');

  const recordUsage = ctx.storage.db.transaction((now: number, usage: LlmUsage) => {
    const rawTtft = usage.ttftMs;
    const hasTtft = typeof rawTtft === 'number' && Number.isFinite(rawTtft);
    const values = [
      usage.modelUid || 'unknown', usage.sessionId || 'sys', usage.callerId || 'unknown',
      usage.promptTokens || 0, usage.cachedTokens || 0, usage.completionTokens || 0,
      usage.latencyMs || 0, hasTtft ? Math.max(0, Math.floor(rawTtft)) : 0, hasTtft ? 1 : 0,
    ];
    upsertUsageStmt.run(Math.floor(now / HOUR_MS) * HOUR_MS, ...values);
    insertRecentUsage.run(now, ...values);
    pruneUsageStmt.run(now - retentionMs);
    pruneRecentUsage.run(now - HOUR_MS);
  });
  const recordRequest = ctx.storage.db.transaction((now: number, zeroToken: boolean, degraded: boolean) => {
    const bucket = Math.floor(now / HOUR_MS) * HOUR_MS;
    upsertTraceMetricsStmt.run(bucket, zeroToken ? 1 : 0, zeroToken ? 0 : 1);
    upsertErrorStmt.run(bucket, degraded ? 1 : 0);
    insertRecentRequest.run(now, zeroToken ? 1 : 0, degraded ? 1 : 0);
    pruneTraceMetricsStmt.run(now - retentionMs);
    pruneErrorStmt.run(now - retentionMs);
    pruneRecentRequests.run(now - HOUR_MS);
  });

  const insertTraceStmt = ctx.storage.db.prepare(
    'INSERT OR REPLACE INTO obs_traces (seq, ts, payload) VALUES (?, ?, ?)',
  );
  const trimTraceStmt = ctx.storage.db.prepare(
    'DELETE FROM obs_traces WHERE seq <= (SELECT seq FROM obs_traces ORDER BY seq DESC LIMIT 1 OFFSET ?)',
  );
  const traceBytesStmt = ctx.storage.db.prepare(
    'SELECT COALESCE(SUM(length(CAST(payload AS BLOB))), 0) AS bytes FROM obs_traces',
  );
  const traceSizesStmt = ctx.storage.db.prepare(
    'SELECT seq, length(CAST(payload AS BLOB)) AS bytes FROM obs_traces ORDER BY seq DESC',
  );
  const oldestTraceStmt = ctx.storage.db.prepare(
    'SELECT seq FROM obs_traces ORDER BY seq ASC LIMIT 1',
  );
  const deleteOldTracesStmt = ctx.storage.db.prepare(
    'DELETE FROM obs_traces WHERE seq <= ?',
  );

  const databaseFilePath = (): string | undefined => {
    try {
      const rows = ctx.storage.db.prepare('PRAGMA database_list').all() as Array<{
        name?: unknown;
        file?: unknown;
      }>;
      const main = rows.find((row) => row.name === 'main');
      const file = typeof main?.file === 'string' ? main.file.trim() : '';
      return file && file !== ':memory:' ? path.resolve(file) : undefined;
    } catch {
      return undefined;
    }
  };
  const databaseFootprintBytes = (filePath: string): number => {
    let total = 0;
    for (const suffix of ['', '-wal']) {
      try {
        total += fs.statSync(`${filePath}${suffix}`).size;
      } catch {
        // Missing WAL is normal outside WAL mode.
      }
    }
    return total;
  };
  const checkpointWal = (): void => {
    try {
      ctx.storage.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Checkpointing can be blocked by another reader; size will be retried next round.
    }
  };
  const vacuumDatabase = (): void => {
    try {
      ctx.storage.db.exec('VACUUM');
    } catch (error) {
      log.warn('压缩链路详情数据库失败', error);
    }
  };
  /**
   * `traceDbMaxMb` applies to the real file footprint, not just payload bytes:
   * deleting rows only frees pages, so checkpoint + VACUUM are required for the cap to take effect.
   */
  const trimTraceStorage = (): void => {
    const filePath = databaseFilePath();
    if (!filePath) return;
    checkpointWal();
    if (databaseFootprintBytes(filePath) <= traceDbMaxBytes) return;

    vacuumDatabase();
    checkpointWal();
    if (databaseFootprintBytes(filePath) <= traceDbMaxBytes) return;

    for (let round = 0; round < 8; round += 1) {
      const footprint = databaseFootprintBytes(filePath);
      if (footprint <= traceDbMaxBytes) return;
      const current = traceBytesStmt.get() as { bytes?: unknown } | undefined;
      const payloadBytes = Number(current?.bytes) || 0;
      const rows = traceSizesStmt.all() as Array<{ seq: number; bytes: number }>;
      if (rows.length === 0) return;

      const overhead = Math.max(0, footprint - payloadBytes);
      const targetPayload = Math.max(0, traceDbMaxBytes - overhead);
      let keptBytes = 0;
      let cutoff: number | undefined;
      for (const row of rows) {
        const size = Math.max(0, Number(row.bytes) || 0);
        if (keptBytes + size > targetPayload) {
          cutoff = row.seq;
          break;
        }
        keptBytes += size;
      }
      if (cutoff === undefined) {
        cutoff = (oldestTraceStmt.get() as { seq?: unknown } | undefined)?.seq as number | undefined;
      }
      if (cutoff === undefined) return;

      deleteOldTracesStmt.run(cutoff);
      vacuumDatabase();
      checkpointWal();
      if (databaseFootprintBytes(filePath) <= traceDbMaxBytes) return;
    }
    log.warn(`链路详情数据库仍超过 ${traceDbMaxBytes} bytes（用量统计保留，无法继续压缩）`);
  };
  const pruneRecentMetrics = (now: number): void => {
    pruneRecentUsage.run(now - HOUR_MS);
    pruneRecentRequests.run(now - HOUR_MS);
  };
  const pruneExpiredMetrics = (now = Date.now()): void => {
    const cutoff = now - retentionMs;
    pruneUsageStmt.run(cutoff);
    pruneTraceMetricsStmt.run(cutoff);
    pruneErrorStmt.run(cutoff);
    pruneRecentMetrics(now);
  };
  const upsertToolStatStmt = ctx.storage.db.prepare(
    `INSERT INTO obs_tool_stats (tool_name, mount_count, uncached_tokens) VALUES (?, 1, ?)
     ON CONFLICT(tool_name) DO UPDATE SET
       mount_count = mount_count + 1,
       uncached_tokens = uncached_tokens + excluded.uncached_tokens`,
  );

  const captureRequest = (req: PipelineRequest): void => {
    pruneSessionCaches();
    pendingRequests.delete(req.event.sessionId);
    pendingRequests.set(req.event.sessionId, {
      at: Date.now(),
      request: {
        slots: traceEnabled ? redactContextSlots(req.contextSlots) : {},
        decidedBy: traceEnabled ? { ...req.decision.decidedBy } : {},
        mountedTools: req.tools.map((tool) => tool.name),
        triggeredTools: req.tools.filter((tool) => !tool.resident && tool.triggers?.length).map((tool) => tool.name),
      },
    });
  };

  try {
    pruneExpiredMetrics();
    trimTraceStorage();
  } catch (error) {
    log.warn('清理超限链路详情失败', error);
  }

  ctx.on('bot/prepare-context', captureRequest);
  ctx.on('bot/after-llm', (req) => captureRequest(req));

  ctx.on('llm/usage', (usage: LlmUsage) => {
    const now = Date.now();
    try {
      recordUsage(now, usage);
    } catch (error) {
      log.error('写入用量统计失败', error);
    }
    pruneSessionCaches();
    const key = usage.sessionId || 'sys';
    lastUsage.delete(key);
    lastUsage.set(key, { usage, at: now });
  });

  ctx.on('bot/trace', (trace: TraceRecord) => {
    const snapshot = pendingRequests.get(trace.sessionId)?.request;
    pendingRequests.delete(trace.sessionId);

    const usage = trace.usage ?? lastUsage.get(trace.sessionId)?.usage;
    const zeroToken = !trace.stages.some((stage) => stage.name === 'llm');
    const now = Date.now();

    const degraded = !zeroToken && trace.stages.some((stage) => /error|fail|timeout|降级|异常/i.test(stage.note ?? ''));
    try {
      recordRequest(now, zeroToken, degraded);
    } catch (error) {
      log.error('写入拦截率统计失败', error);
    }

    const extras = trace as unknown as TraceExtras;
    const triggeredTools = snapshot?.triggeredTools ?? extras.triggeredTools ?? [];
    const uncachedTokens = Math.max(0, (usage?.promptTokens ?? 0) - (usage?.cachedTokens ?? 0));

    const tokenShare = triggeredTools.length > 0 ? Math.floor(uncachedTokens / triggeredTools.length) : 0;
    for (const toolName of triggeredTools) {
      const current = toolStats.get(toolName) ?? { mountCount: 0, uncachedTokens: 0 };
      current.mountCount += 1;
      current.uncachedTokens += tokenShare;
      toolStats.set(toolName, current);
      try {
        upsertToolStatStmt.run(toolName, tokenShare);
      } catch (error) {
        // 统计落盘失败不影响本轮聚合
        log.warn(`工具统计 ${toolName} 落盘失败`, error);
      }
    }

    if (!traceEnabled) return;

    const recorded: RecordedTrace = {
      ...trace,
      usage,
      id: ++traceSequence,
      ts: Date.now(),
      totalMs: trace.stages.reduce((sum, stage) => sum + (stage.ms || 0), 0),
      zeroToken,
      contextSlots: redactContextSlots(snapshot?.slots ?? extras.contextSlots ?? {}),
      decidedBy: snapshot?.decidedBy ?? extras.decidedBy ?? {},
      mountedTools: snapshot?.mountedTools ?? extras.mountedTools ?? triggeredTools,
    };
    traces.push(recorded);
    if (traces.length > MAX_TRACES) traces.shift();

    try {
      insertTraceStmt.run(recorded.id, recorded.ts, JSON.stringify(recorded));
      trimTraceStmt.run(MAX_TRACES);
      trimTraceStorage();
    } catch (error) {
      // 轨迹落盘失败不影响聚合
      log.warn('链路详情落盘失败', error);
    }
  });

  ctx.effect(() => {
    const timer = setInterval(() => {
      pruneSessionCaches();
      try {
        pruneRecentMetrics(Date.now());
      } catch (error) {
        log.warn('清理最近一小时统计失败', error);
      }
    }, 60_000);
    timer.unref?.();
    return () => {
      clearInterval(timer);
      lastUsage.clear();
      pendingRequests.clear();
    };
  });

  const getToolSuggestions = () =>
    Array.from(toolStats.entries())
      .map(([toolName, stats]) => ({
        name: toolName,
        mountCount: stats.mountCount,
        uncachedTokens: stats.uncachedTokens,
        recommendResident: stats.mountCount >= 3,
      }))
      .sort((a, b) => b.mountCount - a.mountCount);

  const getSummary = (rangeKey = '24h') => {
    const range = Object.hasOwn(RANGE_MS, rangeKey) ? rangeKey : '24h';
    const now = Date.now();
    const cutoff = now - RANGE_MS[range]!;
    const hourCutoff = Math.floor(cutoff / HOUR_MS) * HOUR_MS;
    const rows = (range === '1h'
      ? ctx.storage.db.prepare('SELECT *, 1 AS calls FROM obs_recent_usage WHERE ts BETWEEN ? AND ?').all(cutoff, now)
      : ctx.storage.db.prepare('SELECT * FROM usage_metrics WHERE hour_bucket >= ?').all(hourCutoff)) as UsageRow[];

    let promptTokens = 0;
    let cachedTokens = 0;
    let completionTokens = 0;
    let latencyMs = 0;
    let ttftMs = 0;
    let ttftCalls = 0;
    let totalCalls = 0;
    const modelMap = new Map<string, UsageAgg>();
    const sessionMap = new Map<string, UsageAgg>();
    const callerMap = new Map<string, UsageAgg>();

    for (const row of rows) {
      promptTokens += row.prompt_tokens;
      cachedTokens += row.cached_tokens;
      completionTokens += row.completion_tokens;
      latencyMs += row.latency_ms;
      ttftMs += row.ttft_ms;
      ttftCalls += row.ttft_calls;
      totalCalls += row.calls;

      const targets = [
        { map: modelMap, key: row.model_uid, field: 'modelUid' as const },
        { map: sessionMap, key: row.session_id, field: 'sessionId' as const },
        { map: callerMap, key: row.caller_id ?? 'unknown', field: 'callerId' as const },
      ];
      for (const { map, key, field } of targets) {
        const current: UsageAgg =
          map.get(key) ??
          ({
            [field]: key,
            calls: 0,
            promptTokens: 0,
            cachedTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            latencyMs: 0,
            ttftMs: 0,
            ttftCalls: 0,
          } as UsageAgg);
        current.calls += row.calls;
        current.promptTokens += row.prompt_tokens;
        current.cachedTokens += row.cached_tokens;
        current.completionTokens += row.completion_tokens;
        current.totalTokens += row.prompt_tokens + row.completion_tokens;
        current.latencyMs += row.latency_ms;
        current.ttftMs += row.ttft_ms;
        current.ttftCalls += row.ttft_calls;
        map.set(key, current);
      }
    }

    const finalize = (items: UsageAgg[]) =>
      items
        .map((item) => ({
          ...item,
          cacheHitRate: item.promptTokens > 0 ? Number((item.cachedTokens / item.promptTokens).toFixed(4)) : 0,
          avgLatencyMs: item.calls > 0 ? Math.round(item.latencyMs / item.calls) : 0,
          avgTtftMs: item.ttftCalls > 0 ? Math.round(item.ttftMs / item.ttftCalls) : 0,
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens);

    const requestCounts = (range === '1h'
      ? ctx.storage.db.prepare(`SELECT COALESCE(SUM(intercepted), 0) AS intercepted,
          COUNT(*) - COALESCE(SUM(intercepted), 0) AS llm_traces,
          COALESCE(SUM(degraded), 0) AS errors, COUNT(*) AS total
        FROM obs_recent_requests WHERE ts BETWEEN ? AND ?`).get(cutoff, now)
      : ctx.storage.db.prepare(`SELECT intercepted, llm_traces, errors, total FROM (
          SELECT COALESCE(SUM(intercepted), 0) AS intercepted, COALESCE(SUM(llm_traces), 0) AS llm_traces
          FROM obs_trace_metrics WHERE hour_bucket >= ?
        ) CROSS JOIN (
          SELECT COALESCE(SUM(errors), 0) AS errors, COALESCE(SUM(total), 0) AS total
          FROM obs_error_metrics WHERE hour_bucket >= ?
        )`).get(hourCutoff, hourCutoff)) as {
        intercepted: number; llm_traces: number; errors: number; total: number;
      };
    const intercepted = Number(requestCounts.intercepted);
    const totalRequests = intercepted + Math.max(Number(requestCounts.llm_traces), totalCalls);
    const zeroTokenRate = totalRequests > 0 ? Number((intercepted / totalRequests).toFixed(4)) : 0;
    const cacheHitRate = promptTokens > 0 ? Number((cachedTokens / promptTokens).toFixed(4)) : 0;

    const degradedRate = Number(requestCounts.total) > 0
      ? Number((Number(requestCounts.errors) / Number(requestCounts.total)).toFixed(4))
      : 0;

    // 24h 按小时序列：固定 24 个桶（空桶补 0），避免前端 x 轴随数据量晃动。
    const hourStart = Math.floor((now - 23 * HOUR_MS) / HOUR_MS) * HOUR_MS;
    const hourlyUsage = ctx.storage.db
      .prepare(
        `SELECT hour_bucket, SUM(calls) AS calls, SUM(prompt_tokens) AS prompt_tokens,
                SUM(cached_tokens) AS cached_tokens, SUM(completion_tokens) AS completion_tokens
         FROM usage_metrics WHERE hour_bucket >= ? GROUP BY hour_bucket ORDER BY hour_bucket ASC`,
      )
      .all(hourStart) as Array<{ hour_bucket: number; calls: number; prompt_tokens: number; cached_tokens: number; completion_tokens: number }>;
    const hourlyErrors = ctx.storage.db
      .prepare('SELECT hour_bucket, errors FROM obs_error_metrics WHERE hour_bucket >= ?')
      .all(hourStart) as Array<{ hour_bucket: number; errors: number }>;
    const usageByHour = new Map(hourlyUsage.map((row) => [Number(row.hour_bucket), row]));
    const errorsByHour = new Map(hourlyErrors.map((row) => [Number(row.hour_bucket), Number(row.errors)]));
    const hourly = Array.from({ length: 24 }, (_, index) => {
      const bucket = hourStart + index * HOUR_MS;
      const row = usageByHour.get(bucket);
      return {
        hour: bucket,
        calls: Number(row?.calls ?? 0),
        promptTokens: Number(row?.prompt_tokens ?? 0),
        cachedTokens: Number(row?.cached_tokens ?? 0),
        completionTokens: Number(row?.completion_tokens ?? 0),
        degraded: errorsByHour.get(bucket) ?? 0,
      };
    });

    return {
      range,
      enableTrace: traceEnabled,
      totalCalls,
      totalRequests,
      interceptedRequests: intercepted,
      zeroTokenRate,
      interceptRate: zeroTokenRate,
      promptTokens,
      cachedTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      cacheHitRate,
      avgLatencyMs: totalCalls > 0 ? Math.round(latencyMs / totalCalls) : 0,
      avgTtftMs: ttftCalls > 0 ? Math.round(ttftMs / ttftCalls) : 0,
      degradedRequests: Number(requestCounts.errors),
      degradedRate,
      hourly,
      byModel: finalize(Array.from(modelMap.values())),
      bySession: finalize(Array.from(sessionMap.values())),
      byCaller: finalize(Array.from(callerMap.values())),
      toolSuggestions: getToolSuggestions(),
    };
  };

  ctx.pipeline.registerTool({
    name: 'obs_stats',
    slashCommand: 'stats',
    adminOnly: true,
    scope: 'all',
    description: '查看今日门控拦截率、Token消耗、缓存命中率与Top3会话',
    parameters: { type: 'object', properties: {} },
    async execute() {
      try {
        const summary = getSummary('24h');
        const top3 =
          summary.bySession
            .slice(0, 3)
            .map((item, index) => `${index + 1}. ${item.sessionId} (${item.totalTokens} tokens)`)
            .join('\n') || '暂无';
        return `📊 今日统计 (24h)
拦截率: ${(summary.zeroTokenRate * 100).toFixed(1)}% (${summary.interceptedRequests}/${summary.totalRequests})
总Token: ${summary.totalTokens} (输入 ${summary.promptTokens} / 输出 ${summary.completionTokens})
缓存节省比: ${(summary.cacheHitRate * 100).toFixed(1)}% (命中 ${summary.cachedTokens})
Top3会话:
${top3}`;
      } catch (error) {
        log.error('读取统计摘要失败', error);
        return '统计读取失败，请稍后重试；若持续失败请查看服务端日志。';
      }
    },
  });


  ctx.webui.registerRoute(name, 'GET', '/summary', (req) => {
    try {
      return getSummary(req.query?.range);
    } catch (error) {
      log.error('读取统计摘要失败', error);
      throw new Error('统计数据读取失败，请查看服务端日志。');
    }
  });

  ctx.webui.registerRoute(name, 'GET', '/traces', (req) => {
    const sessionId = String(req.query?.sessionId ?? '').trim();
    const model = String(req.query?.model ?? '').trim();
    const q = String(req.query?.q ?? '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(MAX_TRACES, Number(req.query?.limit) || MAX_TRACES));
    const rows = [...traces].reverse()
      .map((trace) => ({ ...trace, contextSlots: redactContextSlots(trace.contextSlots) }))
      .filter((trace) => {
        if (sessionId && trace.sessionId !== sessionId) return false;
        if (model && trace.usage?.modelUid !== model) return false;
        if (!q) return true;
        const haystack = [
          trace.sessionId, trace.id, trace.usage?.modelUid ?? '',
          ...trace.stages.flatMap((stage) => [stage.name, stage.note ?? '']),
          ...Object.values(trace.contextSlots ?? {}), ...(trace.mountedTools ?? []),
        ].join(' ').toLowerCase();
        return haystack.includes(q);
      })
      .slice(0, limit);
    return {
      enableTrace: traceEnabled,
      traces: rows,
      total: rows.length,
      toolSuggestions: getToolSuggestions(),
    };
  });

  ctx.webui.registerRoute(name, 'POST', '/trace-toggle', (req) => {
    const applyResident = req.body?.applyResident;
    if (applyResident !== undefined) {
      const toolName = typeof applyResident === 'string' ? applyResident.trim() : '';
      if (!toolName) return { ok: false, error: 'applyResident 必须是非空的工具名' };
      const tool = ctx.pipeline.listTools().find((item) => item.name === toolName);
      if (!tool) return { ok: false, error: `未找到工具：${toolName}` };
      ctx.pipeline.setToolPolicy(toolName, { ...(tool.policy ?? {}), resident: true });
      return { ok: true, enableTrace: traceEnabled, appliedResident: toolName };
    }

    if (req.body?.enabled !== undefined && typeof req.body.enabled !== 'boolean') {
      return { ok: false, error: 'enabled 必须是布尔值' };
    }
    traceEnabled = typeof req.body?.enabled === 'boolean' ? req.body.enabled : !traceEnabled;
    if (!traceEnabled) {
      pendingRequests.clear();
      lastUsage.clear();
    }
    persistTraceState();
    return { ok: true, enableTrace: traceEnabled };
  });
}
