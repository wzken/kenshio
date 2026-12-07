import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Service,
  type Context,
  type EffectDispatcher,
  type JobHandle,
  type JobEvent,
  type JobInfo,
  type JobService,
  type JobSpec,
  type JobStatus,
  type KernelEffect,
  type PluginConfigSchema,
  type ReplyContent,
  type ScopeKey,
  type StorageService,
} from '../../contracts.ts';
import { registerJobRoutes } from './http-routes.ts';

export { studioRoutes } from './http-routes.ts';

export const name = 'jobs';
export const inject: string[] = ['platform', 'storage', 'effects'];

export const schema: PluginConfigSchema = {
  title: '后台任务（长任务）',
  fields: {
    maxJobs: { type: 'number', label: '全局并发任务上限', default: 32, slider: { min: 1, max: 128, step: 1 } },
    maxJobsPerOwner: {
      type: 'number',
      label: '单会话并发任务上限',
      default: 2,
      slider: { min: 1, max: 16, step: 1 },
      help: '防止一个群连发长任务把额度与 GPU 队列打满',
    },
    maxDurationMs: {
      type: 'number',
      label: '单任务最长运行时间（毫秒）',
      default: 600_000,
      help: '上限 30 分钟；超时按 killed 结算并触发 signal',
    },
    outputLimitChars: {
      type: 'number',
      label: '单任务输出保留上限（字符）',
      default: 8192,
    },
  },
};

export interface JobsPluginConfig {
  maxJobs?: number;
  maxJobsPerOwner?: number;
  maxDurationMs?: number;
  outputLimitChars?: number;
  /** 终态任务保留上限/时长（默认 100 条 / 24h；供测试与运维收紧）。 */
  maxTerminalRecords?: number;
  terminalRetentionMs?: number;
}

type JobsPluginOptions = JobsPluginConfig;

const HARD_MAX_DURATION_MS = 30 * 60_000;
const DELIVER_RETRY_MS = 300;
const TERMINAL_RETENTION_MS = 24 * 60 * 60_000;
const MAX_TERMINAL_RECORDS = 100;

interface JobRecord {
  info: JobInfo;
  controller: AbortController;
  output: string;
  maxDurationMs: number;
  deliver?: JobSpec['deliver'];
  /** 结果投递目标：v2 scopeKey 优先，其次 owner + ownerAdapterId。 */
  ownerScopeKey?: ScopeKey;
  ownerAdapterId?: string;
  ownerThreadId?: string;
  timer?: ReturnType<typeof setTimeout>;
  settled: boolean;
  deliveryKey: string;
}

type JobSettlement = Omit<Parameters<NonNullable<JobSpec['deliver']>>[0], 'status' | 'error'> & { detail?: string };

/** 用于识别"job 内再 start job"，避免递归放大。 */
const jobScope = new AsyncLocalStorage<string>();

class JobsServiceImpl extends Service implements JobService {
  private readonly ownerCtx: Context;
  private readonly log: ReturnType<NonNullable<ReturnType<Context['get']>>['forPlugin']> | undefined;
  private maxJobs = 32;
  private maxJobsPerOwner = 2;
  private defaultMaxDurationMs = 600_000;
  private outputLimitChars = 8192;
  private maxTerminalRecords = MAX_TERMINAL_RECORDS;
  private terminalRetentionMs = TERMINAL_RETENTION_MS;
  private readonly records = new Map<string, JobRecord>();
  private readonly listeners = new Set<(event: JobEvent) => void>();
  private readonly effects: EffectDispatcher;
  private stopping = false;
  private disposed = false;

  constructor(ctx: Context, config: JobsPluginOptions) {
    super(ctx, 'jobs');
    this.ownerCtx = ctx;
    this.effects = ctx.effects as EffectDispatcher;
    const logs = ctx.get('logs') as { forPlugin(name: string): unknown } | undefined;
    this.log = logs?.forPlugin('jobs') as typeof this.log;
    this.updateConfig(config as unknown as Record<string, unknown>);
    this.scheduleDeliveryHistoryPrune();

    // 关机/卸载：先发 stop 信号，再统一清理（不等待业务方，避免拖死退出流程）
    ctx.on('bot/before-shutdown', async () => {
      this.stopping = true;
      for (const record of this.records.values()) {
        if (!record.settled) this.settle(record, 'killed', { detail: '关机中止', termination: 'shutdown' });
      }
    });
    ctx.effect(() => () => {
      this.stopping = true;
      for (const record of this.records.values()) {
        if (!record.settled) this.settle(record, 'killed', { detail: '核心卸载', termination: 'shutdown' });
      }
      this.disposed = true;
      this.records.clear();
      this.listeners.clear();
    });
  }

  updateConfig(config: Record<string, unknown>): void {
    const integer = (value: unknown, fallback: number, min: number, max: number): number => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.min(max, Math.max(min, Math.floor(parsed))) : fallback;
    };
    this.maxJobs = integer(config.maxJobs, 32, 1, 1_000);
    this.maxJobsPerOwner = integer(config.maxJobsPerOwner, 2, 1, 1_000);
    this.defaultMaxDurationMs = integer(config.maxDurationMs, 600_000, 1000, HARD_MAX_DURATION_MS);
    this.outputLimitChars = integer(config.outputLimitChars, 8192, 256, 1_000_000);
    this.maxTerminalRecords = integer(config.maxTerminalRecords, MAX_TERMINAL_RECORDS, 1, 100_000);
    this.terminalRetentionMs = integer(config.terminalRetentionMs, TERMINAL_RETENTION_MS, 0, Number.MAX_SAFE_INTEGER);
    this.pruneSettled(Date.now());
  }

  start(spec: JobSpec): string {
    if (this.stopping) throw new Error('后台任务服务正在关闭');
    if (jobScope.getStore()) {
      throw new Error('禁止在后台任务内再启动后台任务（会导致任务树无限放大）');
    }
    if (!spec || typeof spec.run !== 'function') throw new Error('JobSpec.run 必须是函数');
    const kind = String(spec.kind ?? '').trim();
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(kind)) throw new Error(`非法 job kind: "${spec.kind}"`);

    this.pruneSettled(Date.now());
    const running = [...this.records.values()].filter((r) => !r.settled);
    if (running.length >= this.maxJobs) {
      throw new Error(`后台任务已达全局上限 (${this.maxJobs})`);
    }
    const owner = spec.owner?.trim() || undefined;
    if (spec.ownerScopeKey || owner) {
      const owned = running.filter((r) => (r.ownerScopeKey ?? r.info.owner) === (spec.ownerScopeKey ?? owner)).length;
      if (owned >= this.maxJobsPerOwner) {
        throw new Error(`该会话的后台任务已达上限 (${this.maxJobsPerOwner})`);
      }
    }

    const id = `${kind}-${randomUUID()}`;
    const controller = new AbortController();
    const maxDurationMs = spec.maxDurationMs ?? this.defaultMaxDurationMs;
    if (!Number.isFinite(maxDurationMs)) throw new Error('maxDurationMs 必须是有限数值');
    const record: JobRecord = {
      info: {
        id,
        kind,
        label: String(spec.label ?? kind).slice(0, 120),
        status: 'running',
        owner,
        output: '',
        startedAt: Date.now(),
      },
      controller,
      output: '',
      maxDurationMs: Math.min(HARD_MAX_DURATION_MS, Math.max(1000, Math.floor(maxDurationMs))),
      deliver: spec.deliver,
      ...(spec.ownerScopeKey ? { ownerScopeKey: spec.ownerScopeKey } : {}),
      ...(spec.ownerAdapterId ? { ownerAdapterId: spec.ownerAdapterId } : {}),
      ...(spec.ownerThreadId ? { ownerThreadId: spec.ownerThreadId } : {}),
      settled: false,
      deliveryKey: `job:${randomUUID()}`,
    };
    this.records.set(id, record);
    this.emit({ type: 'registered', at: Date.now(), job: this.snapshot(record) });
    if (record.settled) return id;

    const handle: JobHandle = {
      id,
      signal: controller.signal,
      progress: (line) => {
        if (record.settled) return;
        record.info.progress = String(line ?? '').slice(0, 200);
      },
      append: (chunk) => {
        if (record.settled) return;
        const text = String(chunk ?? '');
        record.output += text;
        if (record.output.length > this.outputLimitChars) {
          record.output = record.output.slice(-this.outputLimitChars);
        }
        record.info.output = record.output;
        this.emit({ type: 'output', at: Date.now(), job: this.snapshot(record), chunk: text });
      },
    };

    record.timer = setTimeout(() => {
      if (!record.settled) this.settle(record, 'killed', { detail: `任务超时（>${record.maxDurationMs}ms）`, termination: 'timeout' });
    }, record.maxDurationMs);
    record.timer.unref?.();

    // 真正的执行：**同步**进入 run()（只是不 await），这样业务方在 run 开头注册的
    // signal 监听一定早于任何后置的 cancel()，不会漏掉取消事件；调用方仍然
    // 毫秒级拿到 id，会话锁不会被长任务占住。
    let runResult: Promise<unknown>;
    try {
      runResult = jobScope.run(id, () => Promise.resolve(spec.run(handle))) as Promise<unknown>;
    } catch (err) {
      this.settle(record, 'failed', { detail: err instanceof Error ? err.message : String(err) });
      return id;
    }
    void runResult.then(
      (value) => this.settle(record, 'completed', { value }),
      (err: unknown) => {
        if (record.settled) return;
        const message = err instanceof Error ? err.message : String(err);
        this.settle(record, controller.signal.aborted ? 'killed' : 'failed', {
          detail: controller.signal.aborted ? `${message}（已取消）` : message,
        });
      },
    );

    return id;
  }

  list(filter: { owner?: string; status?: JobStatus } = {}): JobInfo[] {
    this.pruneSettled(Date.now());
    return [...this.records.values()]
      .filter((r) => (filter.owner ? r.info.owner === filter.owner : true))
      .filter((r) => (filter.status ? r.info.status === filter.status : true))
      .map((r) => ({ ...r.info }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  get(id: string): JobInfo | undefined {
    this.pruneSettled(Date.now());
    const record = this.records.get(id);
    return record ? { ...record.info } : undefined;
  }

  cancel(id: string, reason?: string): boolean {
    const record = this.records.get(id);
    if (!record || record.settled) return false;
    this.settle(record, 'killed', { detail: reason?.trim() || '用户取消', termination: 'cancelled' });
    return true;
  }

  subscribe(listener: (event: JobEvent) => void): () => void {
    const subscription = (event: JobEvent) => listener(event);
    return this.ctx.effect(() => {
      this.listeners.add(subscription);
      return () => { this.listeners.delete(subscription); };
    });
  }

  private snapshot(record: JobRecord): JobInfo {
    return { ...record.info };
  }

  private emit(event: JobEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        this.log?.warn('job 事件监听器失败（已跳过）', err);
      }
    }
  }

  /** 终态最多保留 100 条且 TTL 24h；在途任务永不被淘汰。 */
  private pruneSettled(now: number): void {
    const settled = [...this.records.values()]
      .filter((record) => record.settled)
      .sort((a, b) => (b.info.finishedAt ?? 0) - (a.info.finishedAt ?? 0));
    for (let index = 0; index < settled.length; index += 1) {
      const record = settled[index]!;
      const finishedAt = record.info.finishedAt ?? 0;
      if (index >= this.maxTerminalRecords || now - finishedAt > this.terminalRetentionMs) {
        this.records.delete(record.info.id);
      }
    }
  }

  private scheduleDeliveryHistoryPrune(): void {
    const storage = this.ownerCtx.get('storage') as StorageService | undefined;
    const db = storage?.db;
    if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'job_deliveries'").get()) return;

    const prune = () => db.prepare(
      `DELETE FROM job_deliveries
       WHERE updated_at <= ? OR idempotency_key IN (
         SELECT idempotency_key FROM job_deliveries
         ORDER BY updated_at DESC, idempotency_key DESC LIMIT -1 OFFSET ?
       )`,
    ).run(Date.now() - this.terminalRetentionMs, this.maxTerminalRecords);

    prune();
    if (!db.prepare('SELECT 1 FROM job_deliveries LIMIT 1').get()) return;
    // Only databases with historical rows need scheduled pruning. New deliveries use the shared outbox.
    const timer = setInterval(() => {
      try {
        prune();
        if (!db.prepare('SELECT 1 FROM job_deliveries LIMIT 1').get()) clearInterval(timer);
      } catch (error) {
        this.log?.warn('清理后台任务投递历史失败', error);
      }
    }, Math.max(1, Math.min(this.terminalRetentionMs, 60 * 60_000)));
    timer.unref?.();
    this.ownerCtx.effect(() => () => clearInterval(timer));
  }

  private settle(
    record: JobRecord,
    status: Exclude<JobStatus, 'running' | 'stopping'>,
    extra: JobSettlement,
  ): void {
    if (record.settled) return;
    record.settled = true;
    if (record.timer) clearTimeout(record.timer);
    record.info.status = status;
    record.info.finishedAt = Date.now();
    record.info.progress = undefined;
    if (extra.detail) record.info.detail = extra.detail;
    // 取消/超时/关机：通知业务方停手（长任务必须把 signal 透传给 fetch/worker）
    if (status !== 'completed' && !record.controller.signal.aborted) {
      record.controller.abort(new Error(extra.detail ?? status));
    }
    this.emit({ type: 'settled', at: Date.now(), job: this.snapshot(record) });
    this.pruneSettled(Date.now());
    void this.deliverResult(record, status, extra).catch((error: unknown) => {
      this.log?.error('结果投递最终失败', error);
    });
  }

  private async deliverResult(
    record: JobRecord,
    status: JobStatus,
    extra: JobSettlement,
  ): Promise<void> {
    const owner = record.info.owner;
    // 投递目标：owner（+ ownerAdapterId）或显式 ownerScopeKey，二者有一个即可。
    if ((!owner && !record.ownerScopeKey) || !record.deliver) return;
    let payload: ReplyContent | undefined;
    try {
      payload = record.deliver({ status, value: extra.value, error: extra.detail, termination: extra.termination });
    } catch (err) {
      this.log?.error('deliver() 抛出异常', err);
      return;
    }
    if (payload === undefined || this.disposed) return;
    const platform = this.ownerCtx.get('platform');
    if (!platform) throw new Error('平台枢纽未装配，后台任务结果无法投递');
    let scopeKey = record.ownerScopeKey;
    const adapterId = record.ownerAdapterId;
    if (!scopeKey) {
      if (!owner) return;
      if (adapterId) {
        scopeKey = platform.scopeKeyForSession(adapterId, owner);
      } else {
        scopeKey = /^(?:group|private):/.test(owner) ? `qq:${owner}` as ScopeKey : owner as ScopeKey;
      }
    }
    const effect: KernelEffect = {
      type: 'message.deliver',
      scopeKey,
      adapterId,
      ...(record.ownerThreadId ? { threadId: record.ownerThreadId } : {}),
      content: typeof payload === 'string' ? { text: payload } : payload,
      idempotencyKey: `${record.deliveryKey}:${status}`,
    };
    const [first] = await this.effects.dispatch([effect]);
    if (first?.ok) return;
    // Only retry a receipt that confirms transport never started.
    if (!first?.receipt || first.receipt.deliveryUnknown) throw new Error(first?.error ?? '结果投递失败');
    this.log?.warn('结果投递失败，重试一次', first.error);
    await delay(DELIVER_RETRY_MS, undefined, { ref: false });
    if (this.disposed) return;
    const [second] = await this.effects.dispatch([effect]);
    if (!second?.ok) throw new Error(second?.error ?? '结果投递失败');
  }
}

export function apply(ctx: Context, config: JobsPluginOptions = {}): void {
  const jobs = new JobsServiceImpl(ctx, config);
  void ctx.inject(['webui'], (child) => registerJobRoutes(child, jobs));
}
