import { definePlugin } from '#kenshio/sdk';
import { hash } from 'node:crypto';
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

export const { name, inject, apply, packageId } = definePlugin('ext-observability', { required: ['pipeline', 'webui', 'storage'] }, setup);

export const schema: PluginConfigSchema = {
  title: '用量统计与链路追踪',
  fields: {
    enableTrace: { type: 'boolean', label: '链路详情记录开关', default: false },
    retentionDays: { type: 'number', label: '统计数据保留天数', default: 7 },
    modelPrices: {
      type: 'json', label: '模型单价（元 / 百万 token）', default: {},
      help: '按完整模型标识填写，例如 {"ep1/chat":{"input":2,"cached":0.5,"output":8}}。分别为未命中输入、缓存命中和输出；按当前价格重估，缺项不计价。',
    },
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
const windows = new Map([
  ['1h', { hours: 1, step: 300_000 }], ['24h', { hours: 24, step: HOUR_MS }],
  ['3d', { hours: 72, step: 3 * HOUR_MS }], ['7d', { hours: 168, step: 6 * HOUR_MS }],
  ['30d', { hours: 720, step: 24 * HOUR_MS }],
]);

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
  bot_id: string;
  attempts: number;
  failures: number;
  attempt_ms: number;
  timed_attempts: number;
  first_ms: number;
  first_samples: number;
  prompt_tokens: number;
  cached_tokens: number;
  completion_tokens: number;
  latency_ms: number;
  ttft_ms: number;
  ttft_calls: number;
  calls: number;
  model_uid: string;
  session_id: string;
  caller_id: string;
}

interface Price { input: number; cached: number; output: number }

function readPrices(value: unknown) {
  const prices = new Map<string, Price>();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return prices;
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'unknown' || !key.trim() || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { input, cached, output } = entry as Partial<Price>;
    const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    if (valid(input) && valid(cached) && valid(output)) prices.set(key, { input, cached, output });
  }
  return prices;
}

function emptyUsage() {
  return {
    calls: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, totalTokens: 0,
    latencyMs: 0, ttftMs: 0, ttftCalls: 0, pricedCalls: 0, cost: 0,
    attempts: 0, failures: 0, attemptMs: 0, timedAttempts: 0, firstMs: 0, firstSamples: 0,
  };
}

type UsageAgg = ReturnType<typeof emptyUsage>;

function addUsage(item: UsageAgg, row: UsageRow, price?: Price) {
  item.calls += row.calls;
  item.promptTokens += row.prompt_tokens;
  item.cachedTokens += row.cached_tokens;
  item.completionTokens += row.completion_tokens;
  item.totalTokens += row.prompt_tokens + row.completion_tokens;
  item.latencyMs += row.latency_ms;
  item.ttftMs += row.ttft_ms;
  item.ttftCalls += row.ttft_calls;
  item.attempts += row.attempts;
  item.failures += row.failures;
  item.attemptMs += row.attempt_ms;
  item.timedAttempts += row.timed_attempts;
  item.firstMs += row.first_ms;
  item.firstSamples += row.first_samples;
  if (!price || row.cached_tokens > row.prompt_tokens || Math.min(row.cached_tokens, row.completion_tokens) < 0) return;
  const cost = ((row.prompt_tokens - row.cached_tokens) * price.input + row.cached_tokens * price.cached
    + row.completion_tokens * price.output) / 1_000_000;
  if (Number.isFinite(item.cost + cost)) {
    item.cost += cost;
    item.pricedCalls += row.calls;
  }
}

function finishUsage({ cost, attemptMs, firstMs, ...item }: UsageAgg) {
  return {
    ...item,
    estimatedCost: item.pricedCalls ? cost : null,
    unpricedCalls: item.calls - item.pricedCalls,
    failureRate: item.attempts ? item.failures / item.attempts : null,
    avgAttemptLatencyMs: item.timedAttempts ? Math.round(attemptMs / item.timedAttempts) : null,
    avgAttemptTtftMs: item.firstSamples ? Math.round(firstMs / item.firstSamples) : null,
    // 用量上报和调用尝试分别统计。
    cacheHitRate: item.promptTokens ? Number((item.cachedTokens / item.promptTokens).toFixed(4)) : 0,
    avgLatencyMs: item.calls ? Math.round(item.latencyMs / item.calls) : 0,
    avgTtftMs: item.ttftCalls ? Math.round(item.ttftMs / item.ttftCalls) : 0,
  };
}

function groupUsage<K extends string>(groups: Map<string, UsageAgg>, field: K) {
  return Array.from(groups, ([key, item]) => ({ ...finishUsage(item), ...({ [field]: key } as Record<K, string>) }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.attempts - a.attempts);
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

const OBSERVATION_MS = 5 * 60_000;
const MODEL_ACTIONS = {
  AUTH: '鉴权失败：核对提供商密钥是否失效、账号是否有此模型权限',
  QUOTA: '额度不足：核对账号余额和配额',
  RATE_LIMIT: '上游限流：先等待，若持续请降低并发或核对速率上限',
  NETWORK: '连接失败或超时：检查网络、代理和提供商地址',
  SERVER: '上游服务异常：稍后再看，若持续请检查备用模型',
  RESPONSE: '上游响应异常：核对模型协议与返回格式',
};
type Issue = keyof typeof MODEL_ACTIONS;
type Observation = { at: number; count: number };

function modelIssue(code?: string): Issue | undefined {
  switch (code) {
    case 'AUTH': case 'QUOTA': case 'RATE_LIMIT': case 'SERVER': return code;
    case 'TRANSPORT': case 'TIMEOUT': return 'NETWORK';
    case 'EMPTY_RESPONSE': case 'MALFORMED_RESPONSE': return 'RESPONSE';
    default: return undefined;
  }
}

function modelKey(uid: string): string {
  // 只保留短目录标识；其他标识按完整摘要隔离，显示时才缩短。
  return uid.length <= 96 && /^[\w.-]{1,64}(?:\/[\w.:-]+)*$/.test(uid)
    && !SENSITIVE_SLOT_RE.test(uid) && !/(?:^|[/._-])(?:sk-|bearer|key-|AIza)|[a-z0-9]{32}/i.test(uid)
    ? uid : `#${hash('sha256', uid)}`;
}

/** 本次挂载的被动观察；不读取错误详情、会话、账号名或消息内容，不改变路由健康状态。 */
function observeOperations(ctx: Context) {
  const models = new Map<string, Map<Issue, Observation>>();
  const offline = new Map<string, number>();
  const refusals = new Map<string, Observation>();
  const recent = (at: number, now: number) => now >= at && now - at <= OBSERVATION_MS;
  const next = (previous: Observation | undefined, at: number) => ({
    at, count: previous && recent(previous.at, at) ? previous.count + 1 : 1,
  });
  const prune = (now: number) => {
    for (const [uid, issues] of models) {
      for (const [key, entry] of issues) if (!recent(entry.at, now)) issues.delete(key);
      if (!issues.size) models.delete(uid);
    }
    for (const [stage, entry] of refusals) if (!recent(entry.at, now)) refusals.delete(stage);
    for (const [id, at] of offline) if (!recent(at, now)) offline.delete(id);
  };

  ctx.on('llm/attempt', ({ modelUid, success, code, filterStage }) => {
    if (typeof modelUid !== 'string' || !modelUid.trim() || typeof success !== 'boolean') return;
    if (success) {
      if (models.size) models.delete(modelKey(modelUid));
      return;
    }
    const now = Date.now();
    if (code === 'CONTENT_FILTER') {
      const stage = filterStage === 'input' ? '输入' : filterStage === 'output' ? '生成' : '阶段未明';
      refusals.set(stage, next(refusals.get(stage), now));
      return;
    }
    const issue = modelIssue(code);
    if (!issue) return;
    const uid = modelKey(modelUid);
    const issues = models.get(uid) ?? new Map<Issue, Observation>();
    issues.set(issue, next(issues.get(issue), now));
    models.delete(uid);
    models.set(uid, issues);
    if (models.size > 512) models.delete(models.keys().next().value!);
  });
  ctx.on('bot/platform-event', ({ kind, platform }) => {
    if (kind !== 'bot_offline' || !/^onebot(?:-[a-z][a-z0-9_]{0,23})?$/.test(platform)) return;
    offline.set(platform, Date.now());
    if (offline.size > 65) offline.delete(offline.keys().next().value!);
  });
  ctx.on('platform/delivery-ready', id => { offline.delete(id); });

  function summary() {
    const now = Date.now();
    prune(now);
    const lines: string[] = [];
    try {
      // 只读本机快照；重连不等于账号失效，离线通知也不是当前状态的充分证据。
      for (const { adapter, state } of ctx.get('adapterLifecycle')?.connections?.() ?? []) {
        if (!/^(?:onebot|telegram)(?:-[a-z][a-z0-9_]{0,23})?$/.test(adapter)) continue;
        if (state === 'unavailable' && offline.has(adapter)) {
          lines.push(`${adapter} 账号上报离线：检查桥接端登录状态，必要时重新登录`);
        } else if (state === 'error' || state === 'unavailable') {
          lines.push(`${adapter} 接入未就绪：核对连接配置、账号状态和运行日志`);
        } else if (state === 'retrying') {
          lines.push(`${adapter} 正在重连：若持续，请检查网络和接入地址`);
        }
      }
    } catch { lines.push('暂时读不到机器人连接状态，请查看机器人管理'); }
    for (const [uid, issues] of [...models].reverse()) {
      const reasons: string[] = [];
      for (const [issue, { count, at }] of issues) {
        if (issue !== 'AUTH' && issue !== 'QUOTA' && count < 2) continue;
        const minutes = Math.floor((now - at) / 60_000);
        reasons.push(`${MODEL_ACTIONS[issue]}（${count} 次尝试，${minutes ? `上次在 ${minutes} 分钟前` : '刚刚发生'}）`);
      }
      const label = uid.startsWith('#') ? `已隐藏标识 ${uid.slice(0, 9)}` : uid;
      if (reasons.length) lines.push(`模型 ${label} · ${reasons.join('；')}`);
    }
    const output = ['运行提示（本机观察）', ...lines.slice(0, 6)];
    if (!lines.length) output.push('暂无需要处理的异常记录。');
    if (lines.length > 6) output.push(`另有 ${lines.length - 6} 项，请查看机器人管理和模型调用统计。`);
    if (refusals.size) {
      const stages = [...refusals].map(([stage, { count }]) => `${stage} ${count} 次`).join('、');
      output.push(`另有上游内容拒绝（${stages}），仅针对相关请求，不计为服务故障，请勿自动重发。`);
    }
    return output.join('\n');
  }
  return { summary, prune };
}

function setup(ctx: Context, config: Record<string, unknown> = {}): void {
  const log = pluginLogger(ctx, name);
  const dataDir = typeof config.__dataDir === 'string' ? config.__dataDir : ctx.storage.dataDir;
  const stateFile = dataDir ? path.join(dataDir, 'plugin-data', name, 'state.json') : '';
  const prices = readPrices(config.modelPrices);
  let traceEnabled = Boolean(config.enableTrace);
  if (stateFile) {
    try {
      const stored: unknown = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!stored || typeof stored !== 'object' || !('enableTrace' in stored)
        || typeof stored.enableTrace !== 'boolean' || Object.keys(stored).length !== 1) {
        throw new Error('需要布尔字段 enableTrace');
      }
      traceEnabled = stored.enableTrace;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('无法读取 ext-observability/state.json，已拒绝启动', { cause: error });
      }
    }
  }

  const metrics = `model_uid TEXT NOT NULL, session_id TEXT NOT NULL,
      caller_id TEXT NOT NULL DEFAULT 'unknown',
      prompt_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0,
      ttft_ms INTEGER NOT NULL DEFAULT 0, ttft_calls INTEGER NOT NULL DEFAULT 0,
      bot_id TEXT NOT NULL DEFAULT '', calls INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
      attempt_ms INTEGER NOT NULL DEFAULT 0, timed_attempts INTEGER NOT NULL DEFAULT 0,
      first_ms INTEGER NOT NULL DEFAULT 0, first_samples INTEGER NOT NULL DEFAULT 0`;
  ctx.storage.ensureSchema(name, 7, [
    'usage_metrics', 'obs_trace_metrics', 'obs_traces', 'obs_tool_stats',
    'obs_error_metrics', 'obs_recent_usage', 'obs_recent_requests',
  ], [
    `CREATE TABLE usage_metrics (
      hour_bucket INTEGER NOT NULL, ${metrics},
      PRIMARY KEY (hour_bucket, model_uid, session_id, caller_id, bot_id)
    )`,
    `CREATE TABLE obs_trace_metrics (
      hour_bucket INTEGER PRIMARY KEY, intercepted INTEGER NOT NULL DEFAULT 0, llm_traces INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE obs_traces (seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, payload TEXT NOT NULL)`,
    `CREATE TABLE obs_tool_stats (
      tool_name TEXT PRIMARY KEY, mount_count INTEGER NOT NULL DEFAULT 0, uncached_tokens INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE obs_error_metrics (
      hour_bucket INTEGER PRIMARY KEY, errors INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE obs_recent_usage (ts INTEGER NOT NULL, ${metrics})`,
    'CREATE INDEX idx_obs_recent_usage_ts ON obs_recent_usage(ts)',
    `CREATE TABLE obs_recent_requests (
      ts INTEGER NOT NULL, intercepted INTEGER NOT NULL, degraded INTEGER NOT NULL
    )`,
    'CREATE INDEX idx_obs_recent_requests_ts ON obs_recent_requests(ts)',
  ]);

  const persistTraceState = (): void => {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      writeJsonAtomic(stateFile, { enableTrace: traceEnabled });
    } catch (error) {
      log.warn('保存 Trace 开关状态失败', error);
    }
  };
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

  const storedTraces = ctx.storage.db
    .prepare('SELECT seq, payload FROM obs_traces ORDER BY seq DESC LIMIT ?')
    .all(MAX_TRACES) as Array<{ seq: number; payload: string }>;
  let traceSequence = storedTraces[0]?.seq ?? 0;
  for (const row of storedTraces.reverse()) {
    try {
      traces.push(JSON.parse(row.payload) as RecordedTrace);
    } catch (error) {
      log.warn('读取历史链路记录失败，已跳过该条', error);
    }
  }
  const storedStats = ctx.storage.db
    .prepare('SELECT tool_name, mount_count, uncached_tokens FROM obs_tool_stats')
    .all() as Array<{ tool_name: string; mount_count: number; uncached_tokens: number }>;
  for (const row of storedStats) {
    toolStats.set(row.tool_name, { mountCount: row.mount_count, uncachedTokens: row.uncached_tokens });
  }

  const dimensions = 'model_uid, session_id, caller_id, bot_id';
  const counters = ['prompt_tokens', 'cached_tokens', 'completion_tokens', 'latency_ms', 'ttft_ms', 'ttft_calls', 'calls',
    'attempts', 'failures', 'attempt_ms', 'timed_attempts', 'first_ms', 'first_samples'] as const;
  const insertMetrics = `${dimensions}, ${counters.join(', ')}) VALUES (?, ?, ?, ?, ?, ${counters.map(() => '?').join(', ')})`;
  const upsertUsageStmt = ctx.storage.db.prepare(
    `INSERT INTO usage_metrics (hour_bucket, ${insertMetrics}
     ON CONFLICT(hour_bucket, ${dimensions}) DO UPDATE SET
       ${counters.map((field) => `${field} = ${field} + excluded.${field}`).join(', ')}`,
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
  const insertRecentUsage = ctx.storage.db.prepare(`INSERT INTO obs_recent_usage (ts, ${insertMetrics}`);
  const insertRecentRequest = ctx.storage.db.prepare(
    'INSERT INTO obs_recent_requests (ts, intercepted, degraded) VALUES (?, ?, ?)',
  );
  const pruneRecentUsage = ctx.storage.db.prepare('DELETE FROM obs_recent_usage WHERE ts < ?');
  const pruneRecentRequests = ctx.storage.db.prepare('DELETE FROM obs_recent_requests WHERE ts < ?');

  type Source = { modelUid: string; sessionId?: string; callerId?: string; botId?: string };
  const recordUsage = ctx.storage.db.transaction((now: number, source: Source, metrics: Partial<UsageRow>) => {
    const values = [
      source.modelUid || 'unknown', source.sessionId || 'sys', source.callerId || 'unknown', source.botId?.trim() || '',
      ...counters.map((field) => metrics[field] ?? 0),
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

  const operations = observeOperations(ctx);
  const measured = (ms?: number): ms is number => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0;
  ctx.on('llm/attempt', (attempt) => {
    if (typeof attempt.success !== 'boolean') return;
    try {
      recordUsage(Date.now(), attempt, {
        attempts: 1, failures: attempt.success ? 0 : 1,
        attempt_ms: measured(attempt.latencyMs) ? attempt.latencyMs : 0,
        timed_attempts: measured(attempt.latencyMs) ? 1 : 0,
        first_ms: measured(attempt.ttftMs) ? attempt.ttftMs : 0,
        first_samples: measured(attempt.ttftMs) ? 1 : 0,
      });
    } catch (error) {
      log.error('写入模型尝试统计失败', error);
    }
  });

  ctx.on('llm/usage', (usage: LlmUsage) => {
    const now = Date.now();
    try {
      recordUsage(now, usage, {
        calls: 1, prompt_tokens: usage.promptTokens, cached_tokens: usage.cachedTokens,
        completion_tokens: usage.completionTokens, latency_ms: usage.latencyMs,
        ttft_ms: measured(usage.ttftMs) ? usage.ttftMs : 0, ttft_calls: measured(usage.ttftMs) ? 1 : 0,
      });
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
      operations.prune(Date.now());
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
    const range = windows.has(rangeKey) ? rangeKey : '24h';
    const now = Date.now();
    const { hours, step } = windows.get(range)!;
    // 长窗口只有小时级数据，含当前小时，不多计一个起始小时。
    const cutoff = hours === 1 ? now - HOUR_MS : Math.floor(now / HOUR_MS) * HOUR_MS - (hours - 1) * HOUR_MS;
    const buckets = Array.from({ length: hours * HOUR_MS / step }, emptyUsage);
    const rows = (range === '1h'
      ? ctx.storage.db.prepare('SELECT * FROM obs_recent_usage WHERE ts BETWEEN ? AND ?').all(cutoff, now)
      : ctx.storage.db.prepare('SELECT *, hour_bucket AS ts FROM usage_metrics WHERE hour_bucket BETWEEN ? AND ?').all(cutoff, now)) as (UsageRow & { ts: number })[];

    const total = emptyUsage();
    const botMap = new Map<string, UsageAgg>();
    const modelMap = new Map<string, UsageAgg>();
    const sessionMap = new Map<string, UsageAgg>();
    const callerMap = new Map<string, UsageAgg>();

    for (const row of rows) {
      const price = prices.get(row.model_uid);
      addUsage(total, row, price);
      // 滚动一小时右端点也属于最后一桶。
      const index = Math.min(buckets.length - 1, Math.floor((row.ts - cutoff) / step));
      addUsage(buckets[index]!, row);
      for (const [map, key] of [
        [modelMap, row.model_uid], [sessionMap, row.session_id],
        [callerMap, row.caller_id], [botMap, row.bot_id],
      ] as const) {
        const current = map.get(key) ?? emptyUsage();
        addUsage(current, row, price);
        map.set(key, current);
      }
    }
    const totalCalls = total.calls;

    const requestCounts = (range === '1h'
      ? ctx.storage.db.prepare(`SELECT COALESCE(SUM(intercepted), 0) AS intercepted,
          COUNT(*) - COALESCE(SUM(intercepted), 0) AS llm_traces,
          COALESCE(SUM(degraded), 0) AS errors, COUNT(*) AS total
        FROM obs_recent_requests WHERE ts BETWEEN ? AND ?`).get(cutoff, now)
      : ctx.storage.db.prepare(`SELECT intercepted, llm_traces, errors, total FROM (
          SELECT COALESCE(SUM(intercepted), 0) AS intercepted, COALESCE(SUM(llm_traces), 0) AS llm_traces
          FROM obs_trace_metrics WHERE hour_bucket BETWEEN ? AND ?
        ) CROSS JOIN (
          SELECT COALESCE(SUM(errors), 0) AS errors, COALESCE(SUM(total), 0) AS total
          FROM obs_error_metrics WHERE hour_bucket BETWEEN ? AND ?
        )`).get(cutoff, now, cutoff, now)) as {
        intercepted: number; llm_traces: number; errors: number; total: number;
      };
    const intercepted = Number(requestCounts.intercepted);
    const totalRequests = intercepted + Math.max(Number(requestCounts.llm_traces), totalCalls);
    const zeroTokenRate = totalRequests > 0 ? Number((intercepted / totalRequests).toFixed(4)) : 0;

    const degradedRate = Number(requestCounts.total) > 0
      ? Number((Number(requestCounts.errors) / Number(requestCounts.total)).toFixed(4))
      : 0;

    // 24h 按小时序列：固定 24 个桶（空桶补 0），避免前端 x 轴随数据量晃动。
    const hourStart = Math.floor((now - 23 * HOUR_MS) / HOUR_MS) * HOUR_MS;
    const hourlyUsage = ctx.storage.db
      .prepare(
        `SELECT hour_bucket, SUM(calls) AS calls, SUM(attempts) AS attempts, SUM(failures) AS failures, SUM(prompt_tokens) AS prompt_tokens,
                SUM(cached_tokens) AS cached_tokens, SUM(completion_tokens) AS completion_tokens
         FROM usage_metrics WHERE hour_bucket >= ? GROUP BY hour_bucket ORDER BY hour_bucket ASC`,
      )
      .all(hourStart) as Array<{ hour_bucket: number; calls: number; attempts: number; failures: number; prompt_tokens: number; cached_tokens: number; completion_tokens: number }>;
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
        attempts: row?.attempts ?? 0,
        failures: row?.failures ?? 0,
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
      ...finishUsage(total),
      currency: 'CNY',
      retentionDays: retentionMs / 86_400_000,
      degradedRequests: Number(requestCounts.errors),
      degradedRate,
      hourly,
      trend: buckets.map(({ calls, attempts, failures, promptTokens, cachedTokens, totalTokens }, index) => ({
        start: cutoff + index * step, calls, attempts, failures, promptTokens, cachedTokens, totalTokens,
        cacheHitRate: promptTokens ? cachedTokens / promptTokens : null,
      })),
      byBot: groupUsage(botMap, 'botId').map((row) => ({ ...row, botId: row.botId || null })),
      byModel: groupUsage(modelMap, 'modelUid').map((row) => ({ ...row, price: prices.get(row.modelUid) ?? null })),
      bySession: groupUsage(sessionMap, 'sessionId'),
      byCaller: groupUsage(callerMap, 'callerId'),
      toolSuggestions: getToolSuggestions(),
    };
  };

  ctx.pipeline.registerTool({
    name: 'obs_stats',
    slashCommand: 'stats',
    slashOnly: true,
    adminOnly: true,
    scope: 'all',
    description: '查看拦截率、Token 消耗、缓存命中率与前三会话；私聊另显示运行提示',
    parameters: { type: 'object', properties: {} },
    async execute(_args, { event }) {
      const denied = '仅限机器人管理员本人使用此指令。';
      try {
        if (!event || event.forwarded || (event.synthetic && !event.humanInput)
          || ctx.get('auth')?.isAdmin(event) !== true) return denied;
      } catch { return denied; }
      const hints = event.chatType === 'private' ? `\n\n${operations.summary()}` : '';
      try {
        const summary = getSummary('24h');
        const top3 =
          summary.bySession.filter((item) => item.calls > 0)
            .slice(0, 3)
            .map((item, index) => `${index + 1}. ${item.sessionId} (${item.totalTokens} tokens)`)
            .join('\n') || '暂无';
        return `📊 今日统计 (24h)
拦截率: ${(summary.zeroTokenRate * 100).toFixed(1)}% (${summary.interceptedRequests}/${summary.totalRequests})
总Token: ${summary.totalTokens} (输入 ${summary.promptTokens} / 输出 ${summary.completionTokens})
缓存节省比: ${(summary.cacheHitRate * 100).toFixed(1)}% (命中 ${summary.cachedTokens})
Top3会话:
${top3}${hints}`;
      } catch (error) {
        log.error('读取统计摘要失败', error);
        return `统计读取失败，请稍后重试；若持续失败请查看服务端日志。${hints}`;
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
