import type { Database } from 'better-sqlite3';
import { pluginLogger, type Context } from '../contracts.ts';
import { parseScopeKey } from '../ledger/privacy.ts';
import { getLedgerMeta, setLedgerMetaValue } from '../ledger/schema.ts';
import { memoryStages, validCostModel, type MemoryCostDay, type MemoryCostReport, type MemoryStage, type MemoryUsage } from '../shared/memory-cost.ts';
import { error } from './routes.ts';
import type { CognitiveApiOptions, StudioApiRequest, StudioApiResponse } from './types.ts';

const DAY = 86_400_000;
const PREFIX = 'memory-cost:1:';
const TRACE_LIMIT = 20_000;
const MAX_ROWS = 128;
const date = (instant: number) => new Date(instant).toISOString().slice(0, 10);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000_000;
type Bucket = Omit<MemoryCostDay, 'budgetTokens'>;

function parseBucket(raw: string | undefined, day: string): Bucket {
  if (raw === undefined) return { day, usage: [], attempts: 0, failures: 0, invalid: 0 };
  if (raw.length > 65_536) throw new Error('Oversize memory usage bucket');
  const data = JSON.parse(raw) as Bucket;
  const keys = new Set<string>();
  if (data?.day !== day || ![data.attempts, data.failures, data.invalid].every(count) || data.failures > data.attempts
    || !Array.isArray(data.usage) || data.usage.length > MAX_ROWS || Object.keys(data).length !== 5) throw new Error('Invalid memory usage bucket');
  for (const row of data.usage) {
    if (!row || Object.keys(row).length !== 6 || !memoryStages.includes(row.stage) || (row.model !== null && !validCostModel(row.model))
      || ![row.reports, row.input, row.cached, row.output].every(count) || !row.reports || row.cached > row.input) {
      throw new Error('Invalid memory usage row');
    }
    const key = `${row.stage}:${row.model}`;
    if (keys.has(key)) throw new Error('Duplicate memory usage row');
    keys.add(key);
  }
  return data;
}

// Session IDs are used only to recognize the four internal operations. They are never stored or returned.
function stageOf(session: string | undefined) {
  return typeof session === 'string' ? memoryStages.find(stage => session.startsWith(`${stage}:`)) : undefined;
}

function addReport(data: Bucket, stage: MemoryStage, modelUid: string, input: number, cached: number, output: number) {
  if (![input, cached, output].every(count) || cached > input) { data.invalid++; return; }
  const model = validCostModel(modelUid) ? modelUid : null;
  let row = data.usage.find(entry => entry.model === model && entry.stage === stage);
  if (!row) {
    if (data.usage.length >= MAX_ROWS) { data.invalid++; return; }
    row = { stage, model, reports: 0, input: 0, cached: 0, output: 0 } satisfies MemoryUsage;
    data.usage.push(row);
  }
  if (![row.reports + 1, row.input + input, row.cached + cached, row.output + output].every(count)) { data.invalid++; return; }
  row.reports++; row.input += input; row.cached += cached; row.output += output;
}

/** The memory-system owner installs this only in full mode. Scope disposal removes both listeners. */
export function installMemoryCost(ctx: Context): void {
  const db = ctx.storage.db;
  const log = pluginLogger(ctx, 'memory-system');
  function record(update: (data: Bucket) => void) {
    try {
      if (ctx.cognitive.longTermMode !== 'full') return;
      const now = Date.now();
      const day = date(now);
      db.transaction(() => {
        const raw = getLedgerMeta(db, PREFIX + day);
        const data = parseBucket(raw, day);
        update(data);
        setLedgerMetaValue(db, PREFIX + day, JSON.stringify(data), now);
        if (raw === undefined) {
          db.prepare('DELETE FROM ledger_meta WHERE key GLOB ? AND key < ?')
            .run(`${PREFIX}????-??-??`, PREFIX + date(now - 29 * DAY));
        }
      }).immediate();
    } catch {
      // A telemetry failure must never turn a paid completion into a retry or print its content.
      log.warn('记忆用量统计写入失败，原记录未被覆盖。');
    }
  }
  ctx.on('llm/usage', event => {
    if (event.task !== 'distill') return;
    const stage = stageOf(event.sessionId);
    if (stage) record(day => addReport(day, stage, event.modelUid, event.promptTokens, event.cachedTokens, event.completionTokens));
  });
  ctx.on('llm/attempt', event => {
    if (event.callerId === 'distill' && stageOf(event.sessionId)) {
      record(day => { day.attempts++; if (!event.success) day.failures++; });
    }
  });
}

/** Scope-only telemetry: no utterance or prompt lookup, no cross-scope fallback, and no independent persona traces. */
function contextCost(db: Database, scopeKey: string, start: number, now: number): MemoryCostReport['context'] {
  const rows = db.prepare<unknown[], { segments: string }>(`SELECT substr(t.segment_tokens,1,4097) AS segments
    FROM turn_traces t LEFT JOIN personas p ON t.persona_id = p.id
    WHERE t.scope_key=? AND t.started_at BETWEEN ? AND ? AND t.route='chat' AND t.outcome='committed'
      AND (t.persona_id IS NULL OR p.memory_mode='shared') AND t.segment_tokens <> '[]'
    ORDER BY t.started_at DESC, t.id DESC LIMIT ?`).all(scopeKey, start, now, TRACE_LIMIT + 1);
  const segments: [number, number, number, number] = [0, 0, 0, 0];
  let samples = 0, skipped = 0;
  for (const row of rows.slice(0, TRACE_LIMIT)) {
    try {
      const parts = JSON.parse(row.segments) as { index: number; tokens: number }[];
      if (row.segments.length > 4096 || !Array.isArray(parts) || parts.length !== 4
        || !parts.every((part, i) => part?.index === i + 1 && count(part.tokens) && part.tokens <= 1_000_000_000)) {
        skipped++; continue;
      }
      parts.forEach(({ tokens }, index) => { segments[index] += tokens; });
      samples++;
    } catch { skipped++; }
  }
  return { samples, skipped, segments, truncated: rows.length > TRACE_LIMIT };
}

export function memoryCost(options: CognitiveApiOptions, request: StudioApiRequest, now = Date.now()): StudioApiResponse {
  const { db, cognitive } = options;
  const query = request.query ?? {};
  const { days: span = '7', scopeKey } = query;
  if (request.method !== 'GET') return error(405, '只支持读取记忆用量');
  if (!cognitive) return error(503, '记忆服务不可用');
  const scope = parseScopeKey(scopeKey);
  if ((span !== '7' && span !== '30') || Object.keys(query).some(key => key !== 'scopeKey' && key !== 'days')
      || (scopeKey !== undefined && (!scope || scope.network === 'persona' || scopeKey.length > 512))) {
    return error(400, '请选择有效的对话空间与统计天数');
  }
  const days = span === '30' ? 30 : 7;
  const start = Math.floor(now / DAY) * DAY - (days - 1) * DAY;
  try {
    const body = db.transaction((): MemoryCostReport => {
      const budget = db.prepare<[string], { tokens: number }>('SELECT tokens FROM distill_budget WHERE day = ?');
      const global = Array.from({ length: days }, (_, i) => {
        const day = date(start + i * DAY);
        const row = budget.get(day);
        if (row && !count(row.tokens)) throw new Error('Invalid budget');
        return { ...parseBucket(getLedgerMeta(db, PREFIX + day), day), budgetTokens: row?.tokens ?? null };
      });
      return { days, generatedAt: now, scopeKey: scopeKey ?? null, global, recording: cognitive.longTermMode === 'full',
        context: scopeKey ? contextCost(db, scopeKey, start, now) : null };
    })();
    return { status: 200, headers: { 'Cache-Control': 'no-store' }, body };
  } catch { return error(503, '无法核对记忆成本记录，请检查数据库和统计日志'); }
}
