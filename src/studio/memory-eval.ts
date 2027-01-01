import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { Context, ScopeKey } from '../contracts.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import { readRecallPolicy, updateRecallPolicy } from '../ledger/recall-policy.ts';
import { LONG_MEMORY_PRESETS, type LongMemoryReport, type LongMemoryScore } from '../shared/long-memory.ts';
import { error } from './routes.ts';
import type { CognitiveApiOptions, StudioApiRequest, StudioApiResponse } from './types.ts';

type Job = {
  id: string;
  state: 'running' | 'completed' | 'cancelled' | 'failed';
  startedAt: number;
  report?: LongMemoryReport;
  message?: string;
};
type Runtime = { job?: Job; stop?: () => Promise<void> };
const controllers = new WeakMap<CognitiveApiOptions['db'], Runtime>();

export function installMemoryEval(ctx: Context) {
  const db = ctx.storage.db;
  if (controllers.has(db)) throw new Error('评测控制器已注册');
  const runtime: Runtime = {};
  controllers.set(db, runtime);
  ctx.effect(() => async () => {
    controllers.delete(db);
    await runtime.stop?.();
  });
}

function nonRegression(current: LongMemoryScore, reference: LongMemoryScore) {
  return current.queries > 0 && current.queries === reference.queries && current.leaks === 0
    && current.passed >= reference.passed && current.hits >= reference.hits
    && current.precision >= reference.precision && current.correctAbstentions >= reference.correctAbstentions
    && current.noise <= reference.noise && current.estimatedTokens < reference.estimatedTokens;
}

/** A recommendation is only a candidate. Recheck both splits before offering an active policy. */
export function eligiblePreset(report: LongMemoryReport) {
  const baseline = report.strategies.find(row => row.id === 'baseline');
  const chosen = report.strategies.find(row => row.id === report.recommendedId);
  if (!chosen || !baseline || chosen === baseline || baseline.overall.leaks || chosen.overall.leaks
    || !nonRegression(chosen.holdout, baseline.holdout) || !nonRegression(chosen.train, baseline.train)
    || chosen.overall.estimatedTokens >= baseline.overall.estimatedTokens) return;
  return LONG_MEMORY_PRESETS.find(p => p.id === chosen.id && p.limit === chosen.limit && p.charBudget === chosen.charBudget);
}

function start(runtime: Runtime, optimize?: (report: LongMemoryReport, id: string) => string) {
  const worker = new Worker(new URL('../workers/long-memory-worker.ts', import.meta.url), {
    env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 192 },
  });
  const job: Job = { id: randomUUID(), state: 'running', startedAt: Date.now() };
  runtime.job = job;
  let done: Promise<void> | undefined;
  const finish = (state: Job['state'], message?: string, report?: LongMemoryReport) => {
    if (done) return done;
    clearTimeout(timeout);
    job.state = state;
    if (message) job.message = message;
    if (report) job.report = report;
    done = worker.terminate().then(() => {}, () => {}).finally(() => { if (runtime.job === job) runtime.stop = undefined; });
    return done;
  };
  const timeout = setTimeout(() => { void finish('failed', '评测超过 90 秒，已停止。可以稍后重试。'); }, 90_000);
  timeout.unref();
  runtime.stop = () => finish('cancelled');
  worker.once('message', (report: LongMemoryReport) => {
    if (done) return;
    if (report?.baselineId !== 'baseline' || !Array.isArray(report.strategies) || !report.queries) {
      void finish('failed', '报告不完整，没有生成可用策略。');
    } else {
      let message: string | undefined;
      try { message = optimize?.(report, job.id); }
      catch { message = '评测已结束，但未能确认策略变更，请刷新核对。'; }
      void finish('completed', message, report);
    }
  });
  worker.once('error', () => { void finish('failed', '本地评测未完成，请检查工作进程与数据库依赖。'); });
  worker.once('exit', () => { if (!done) void finish('failed', '工作进程未返回报告。'); });
}

export async function memoryEval(options: CognitiveApiOptions, request: StudioApiRequest): Promise<StudioApiResponse> {
  const { db, cognitive } = options;
  const runtime = controllers.get(db);
  if (!runtime || !cognitive) return error(503, '评测服务未启动');
  const query = request.method === 'GET';
  const input: Record<string, unknown> = (query ? request.query : request.body) ?? {};
  const { action, scopeKey: raw, id, revision, confirm } = input;
  const valid = (...keys: string[]) => Object.keys(input).every(k => k === 'scopeKey' || keys.includes(k));
  const scope = parseScopeKey(raw);
  if (raw !== undefined && (!scope || scope.network === 'persona' || typeof raw !== 'string' || raw.length > 512)) return error(400, '无效的对话空间');
  const scopeKey = raw as ScopeKey | undefined;
  const invalid = () => error(400, '请核对评测参数');
  const conflict = () => error(409, '任务或当前空间的策略已变化，请刷新后重试');
  try {
    const read = () => scopeKey ? readRecallPolicy(db, scopeKey) : null;
    const result = (): StudioApiResponse => ({ status: 200, headers: { 'Cache-Control': 'no-store' }, body: {
      scopeKey: scopeKey ?? null, policy: read(), job: runtime.job ?? null,
      recommended: runtime.job?.report ? eligiblePreset(runtime.job.report)?.id ?? null : null,
    } });
    if (query) return valid() ? result() : invalid();
    if (request.method !== 'POST' || Object.keys(request.query ?? {}).length) return invalid();
    if (action === 'run' && valid('action')) {
      if (runtime.stop || runtime.job?.state === 'running') return conflict();
      read();
      start(runtime);
    } else if (action === 'optimize' && valid('action', 'revision', 'confirm')) {
      if (!scopeKey || confirm !== true || !Number.isSafeInteger(revision)) return invalid();
      if (cognitive.longTermMode !== 'full') return error(403, '当前不允许调整策略');
      const before = read();
      if (runtime.stop || !before || before.id !== 'baseline' || before.revision !== revision) return conflict();
      start(runtime, (report, id) => {
        const eligible = eligiblePreset(report);
        if (!eligible) return '没有通过留出验证的节省方案，未调整策略。';
        // Cancellation, unloading and concurrent edits all invalidate prior consent.
        if (controllers.get(db) !== runtime || runtime.job?.id !== id || runtime.job.state !== 'running'
          || cognitive.longTermMode !== 'full') return '运行状态已变化，没有应用调优。';
        return updateRecallPolicy(db, scopeKey, before.revision, eligible.id, id)
          ? '已对发起调优的会话应用推荐策略。' : '策略已被修改，未覆盖当前值。';
      });
    } else if (action === 'cancel' && valid('action', 'id')) {
      if (!runtime.stop || runtime.job?.id !== id || runtime.job?.state !== 'running') return conflict();
      await runtime.stop();
    } else {
      if (cognitive.longTermMode !== 'full') return error(403, '仅读写与学习模式可修改策略');
      if (!scopeKey || !Number.isSafeInteger(revision) || confirm !== true) return invalid();
      if (action === 'apply' && valid('action', 'id', 'revision', 'confirm')) {
        const job = runtime.job;
        if (!job?.report || job.state !== 'completed' || job.id !== id) return conflict();
        const eligible = eligiblePreset(job.report);
        if (!eligible || !updateRecallPolicy(db, scopeKey, Number(revision), eligible.id, job.id)) return conflict();
      } else if ((action === 'reset' || action === 'undo') && valid('action', 'revision', 'confirm')) {
        if (!updateRecallPolicy(db, scopeKey, Number(revision), action === 'undo' ? 'undo' : 'baseline', null)) return conflict();
      } else return invalid();
    }
    return result();
  } catch { return error(500, '无法读取本地评测或策略，请检查服务状态。没有自动重置数据。'); }
}
