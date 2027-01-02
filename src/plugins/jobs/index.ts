import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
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
} from '../../contracts.ts';
import { registerJobRoutes } from './http-routes.ts';
import { updateWork } from '../../runtime/update-idle.ts';
import { bindDelivery, sameRecipient, waitForDelivery, type DeliveryBinding } from './delivery.ts';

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
const DELIVERY_WINDOW_MS = 60_000;
const TERMINAL_RETENTION_MS = 24 * 60 * 60_000;
const MAX_TERMINAL_RECORDS = 100;

interface JobRecord {
  info: JobInfo;
  controller: AbortController;
  output: string;
  maxDurationMs: number;
  deliver?: JobSpec['deliver'];
  onDelivery?: JobSpec['onDelivery'];
  canDeliver?: JobSpec['canDeliver'];
  /** 结果投递目标：v2 scopeKey 优先，其次 owner + 原注册实例。 */
  ownerScopeKey?: ScopeKey;
  ownerThreadId?: string;
  timer?: ReturnType<typeof setTimeout>;
  settled: boolean;
  deliveryKey: string;
  recipient?: DeliveryBinding;
  pendingDelivery?: AbortController;
}

type JobSettlement = Omit<Parameters<NonNullable<JobSpec['deliver']>>[0], 'status' | 'error'> & { detail?: string };

/** 用于识别"job 内再 start job"，避免递归放大。 */
const jobScope = new AsyncLocalStorage<string>();

class JobsServiceImpl extends Service implements JobService {
  private readonly ownerCtx: Context;
  private readonly log: ReturnType<Context['logs']['forPlugin']> | undefined;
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

  constructor(ctx: Context, config: JobsPluginOptions) {
    super(ctx, 'jobs');
    this.ownerCtx = ctx;
    this.effects = ctx.effects as EffectDispatcher;
    const logs = ctx.get('logs') as { forPlugin(name: string): unknown } | undefined;
    this.log = logs?.forPlugin('jobs') as typeof this.log;
    this.updateConfig(config as unknown as Record<string, unknown>);

    // 关机/卸载：先发 stop 信号，再统一清理（不等待业务方，避免拖死退出流程）
    ctx.on('bot/before-shutdown', async () => {
      this.stopping = true;
      for (const record of this.records.values()) {
        record.pendingDelivery?.abort();
        if (!record.settled) this.settle(record, 'killed', { detail: '关机中止', termination: 'shutdown' });
      }
    });
    ctx.effect(() => () => {
      this.stopping = true;
      for (const record of this.records.values()) {
        record.pendingDelivery?.abort();
        if (!record.settled) this.settle(record, 'killed', { detail: '核心卸载', termination: 'shutdown' });
      }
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

  isUpdateIdle(): boolean {
    return !this.stopping && [...this.records.values()].every(record => record.settled && !record.pendingDelivery);
  }

  start(spec: JobSpec): string {
    if (this.stopping) throw new Error('后台任务服务正在关闭');
    const work = updateWork(this.ownerCtx);
    if (work.draining()) throw new Error('更新排空中，暂不接受新的后台任务');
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
    const address = spec.ownerScopeKey ?? owner;
    const recipient = spec.deliver && address ? bindDelivery(this.ownerCtx, spec.ownerAdapterId, address) : undefined;
    const record: JobRecord = {
      recipient,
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
      onDelivery: spec.onDelivery,
      canDeliver: spec.canDeliver,
      ...(spec.ownerScopeKey ? { ownerScopeKey: spec.ownerScopeKey } : {}),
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
    const finished = work.begin();
    try {
      runResult = jobScope.run(id, () => Promise.resolve(spec.run(handle))) as Promise<unknown>;
    } catch (err) {
      finished();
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
    ).finally(finished);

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
    if (!record) return false;
    if (record.settled) {
      if (!record.pendingDelivery || record.pendingDelivery.signal.aborted) return false;
      record.pendingDelivery.abort();
      return true;
    }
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
        record.pendingDelivery?.abort();
        this.records.delete(record.info.id);
      }
    }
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
    const delivered = updateWork(this.ownerCtx).begin();
    void this.deliverResult(record, status, extra).then(state => {
      record.onDelivery?.(state);
    }, (error: unknown) => {
      this.log?.error('结果投递最终失败', error);
      record.onDelivery?.('unknown');
    }).catch(() => this.log?.error('记录回推状态失败')).finally(() => {
      record.pendingDelivery = undefined;
      record.recipient = undefined;
      record.deliver = record.canDeliver = record.onDelivery = undefined;
      delivered();
    });
  }

  private async deliverResult(
    record: JobRecord,
    status: JobStatus,
    extra: JobSettlement,
  ): Promise<'skipped' | 'delivered' | 'failed' | 'unknown'> {
    const owner = record.info.owner;
    // 投递目标：owner（+ ownerAdapterId）或显式 ownerScopeKey，二者有一个即可。
    if ((!owner && !record.ownerScopeKey) || !record.deliver) return 'skipped';
    let payload: ReplyContent | undefined;
    try {
      payload = record.deliver({ status, value: extra.value, error: extra.detail, termination: extra.termination });
    } catch (err) {
      this.log?.error('deliver() 抛出异常', err);
      return 'failed';
    }
    const recipient = record.recipient;
    if (!recipient) return 'skipped';
    const allowed = () => {
      if (this.stopping || this.records.get(record.info.id) !== record || record.pendingDelivery?.signal.aborted) return false;
      try { return (!record.canDeliver || record.canDeliver() === true) && sameRecipient(this.ownerCtx, recipient); } catch { return false; }
    };
    if (payload === undefined || extra.termination === 'cancelled' || extra.termination === 'shutdown' || !allowed()) return 'skipped';
    const platform = this.ownerCtx.get('platform');
    if (!platform) throw new Error('平台枢纽未装配，后台任务结果无法投递');
    let scopeKey = record.ownerScopeKey;
    const adapterId = recipient.adapter.id;
    if (!scopeKey) {
      if (!owner) return 'skipped';
      scopeKey = platform.scopeKeyForSession(adapterId, owner);
    }
    const effect: KernelEffect = {
      type: 'message.deliver',
      scopeKey,
      adapterId,
      ...(record.ownerThreadId ? { threadId: record.ownerThreadId } : {}),
      content: typeof payload === 'string' ? { text: payload } : payload,
      idempotencyKey: `${record.deliveryKey}:${status}`,
    };
    const pending = record.pendingDelivery = new AbortController();
    const [first] = await this.effects.dispatch([effect]);
    if (first?.ok) return 'delivered';
    const receipt = first?.receipt;
    if (first?.error === 'effect_delivery_unknown' || first?.error === 'effect_in_flight'
      || receipt?.ok !== false || receipt.deliveryUnknown || receipt.scopeKey !== scopeKey
      || receipt.adapterId !== adapterId) return 'unknown';
    if (!recipient.accountId || !allowed()) return 'skipped';
    const gate = recipient.gate;
    const deadline = record.info.finishedAt! + Math.min(DELIVERY_WINDOW_MS, this.terminalRetentionMs);
    const signal = gate ? AbortSignal.any([pending.signal, gate.signal]) : pending.signal;
    const ready = await waitForDelivery(this.ownerCtx, adapterId, gate, signal, deadline);
    if (signal.aborted || !allowed()) return 'skipped';
    if (!ready || Date.now() >= deadline) return 'failed';
    if (gate && !gate.ready) return 'skipped';
    const [second] = await this.effects.dispatch([effect]);
    if (second?.ok) return 'delivered';
    this.log?.error('结果投递最终失败', second?.error);
    return second?.receipt?.ok === false && !second.receipt.deliveryUnknown && second.error !== 'effect_delivery_unknown' ? 'failed' : 'unknown';
  }
}

export function apply(ctx: Context, config: JobsPluginOptions = {}): void {
  const jobs = new JobsServiceImpl(ctx, config);
  void ctx.inject(['webui'], (child) => registerJobRoutes(child, jobs));
}
