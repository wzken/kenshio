import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  Service,
  type Context,
  type JobHandle,
  type JobEvent,
  type JobInfo,
  type JobService,
  type JobSpec,
  type JobStatus,
  type PluginConfigSchema,
  type ReplyContent,
  type ScopeKey,
  type StorageService,
} from '../../contracts.ts';

export const name = 'jobs';
// 结果投递统一经平台枢纽（按 scopeKey/适配器动态寻址）
export const inject: string[] = ['platform'];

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

const HARD_MAX_DURATION_MS = 30 * 60_000;
const DELIVER_RETRY_MS = 300;
const TERMINAL_RETENTION_MS = 24 * 60 * 60_000;
const MAX_TERMINAL_RECORDS = 100;
const DELIVERY_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS job_deliveries (
    idempotency_key TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )
`;

interface JobRecord {
  info: JobInfo;
  controller: AbortController;
  output: string;
  maxDurationMs: number;
  deliver?: JobSpec['deliver'];
  /** 结果投递目标：v2 scopeKey 优先，其次 owner + ownerAdapterId。 */
  ownerScopeKey?: ScopeKey;
  ownerAdapterId?: string;
  timer?: ReturnType<typeof setTimeout>;
  settled: boolean;
  deliveryKey: string;
}

/** 用于识别"job 内再 start job"，避免递归放大。 */
const jobScope = new AsyncLocalStorage<string>();

class JobsServiceImpl extends Service implements JobService {
  private readonly ownerCtx: Context;
  private readonly log: ReturnType<NonNullable<ReturnType<Context['get']>>['forPlugin']> | undefined;
  private readonly maxJobs: number;
  private readonly maxJobsPerOwner: number;
  private readonly defaultMaxDurationMs: number;
  private readonly outputLimitChars: number;
  private readonly maxTerminalRecords: number;
  private readonly terminalRetentionMs: number;
  private readonly records = new Map<string, JobRecord>();
  private readonly listeners = new Set<(event: JobEvent) => void>();
  private readonly deliveredKeys = new Set<string>();
  private deliveryTableReady = false;
  private seq = 1;

  constructor(ctx: Context, config: JobsPluginConfig = {}) {
    super(ctx, 'jobs');
    this.ownerCtx = ctx;
    const logs = ctx.get('logs') as { forPlugin(name: string): unknown } | undefined;
    this.log = logs?.forPlugin('jobs') as typeof this.log;
    this.maxJobs = Math.max(1, Math.floor(config.maxJobs ?? 32));
    this.maxJobsPerOwner = Math.max(1, Math.floor(config.maxJobsPerOwner ?? 2));
    this.defaultMaxDurationMs = Math.min(
      HARD_MAX_DURATION_MS,
      Math.max(1000, Math.floor(config.maxDurationMs ?? 600_000)),
    );
    this.outputLimitChars = Math.max(256, Math.floor(config.outputLimitChars ?? 8192));
    this.maxTerminalRecords = Math.max(1, Math.floor(config.maxTerminalRecords ?? MAX_TERMINAL_RECORDS));
    this.terminalRetentionMs = Math.max(0, Math.floor(config.terminalRetentionMs ?? TERMINAL_RETENTION_MS));

    // 关机/卸载：先发 stop 信号，再统一清理（不等待业务方，避免拖死退出流程）
    ctx.on('bot/before-shutdown', async () => {
      for (const record of this.records.values()) {
        if (!record.settled) this.settle(record, 'killed', { detail: '关机中止' });
      }
    });
    ctx.effect(() => () => {
      for (const record of this.records.values()) {
        if (!record.settled) this.settle(record, 'killed', { detail: '核心卸载' });
      }
      this.records.clear();
    });
  }

  start(spec: JobSpec): string {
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
    if (owner) {
      const owned = running.filter((r) => r.info.owner === owner).length;
      if (owned >= this.maxJobsPerOwner) {
        throw new Error(`该会话的后台任务已达上限 (${this.maxJobsPerOwner})`);
      }
    }

    const id = `${kind}-${String(this.seq++).padStart(4, '0')}`;
    const controller = new AbortController();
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
      maxDurationMs: Math.min(HARD_MAX_DURATION_MS, Math.max(1000, Math.floor(spec.maxDurationMs ?? this.defaultMaxDurationMs))),
      deliver: spec.deliver,
      ...(spec.ownerScopeKey ? { ownerScopeKey: spec.ownerScopeKey } : {}),
      ...(spec.ownerAdapterId ? { ownerAdapterId: spec.ownerAdapterId } : {}),
      settled: false,
      deliveryKey: `job:${randomUUID()}`,
    };
    this.records.set(id, record);
    this.emit({ type: 'registered', at: Date.now(), job: this.snapshot(record) });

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
      if (!record.settled) this.settle(record, 'killed', { detail: `任务超时（>${record.maxDurationMs}ms）` });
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
    this.settle(record, 'killed', { detail: reason?.trim() || '用户取消' });
    return true;
  }

  subscribe(listener: (event: JobEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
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

  private deliveryDb() {
    const storage = this.ownerCtx.get('storage') as StorageService | undefined;
    const db = storage?.db;
    if (!db) return undefined;
    if (!this.deliveryTableReady) {
      db.exec(DELIVERY_TABLE_DDL);
      this.deliveryTableReady = true;
    }
    return db;
  }

  /**
   * 统一幂等投递闸门：同一 job+终态只允许成功投递一次。
   * 有 `ctx.storage` 时落插件私有表（重启/并发安全），否则退化为进程内键集。
   */
  private claimDelivery(key: string): boolean {
    const db = this.deliveryDb();
    if (!db) {
      if (this.deliveredKeys.has(key)) return false;
      this.deliveredKeys.add(key);
      return true;
    }
    const row = db
      .prepare('SELECT status FROM job_deliveries WHERE idempotency_key = ?')
      .get(key) as { status: string } | undefined;
    if (row?.status === 'delivered') return false;
    db.prepare(
      `INSERT INTO job_deliveries (idempotency_key, status, updated_at)
       VALUES (?, 'sending', ?)
       ON CONFLICT(idempotency_key) DO UPDATE SET status = 'sending', updated_at = excluded.updated_at`,
    ).run(key, Date.now());
    return true;
  }

  private markDeliveryDelivered(key: string): void {
    const db = this.deliveryDb();
    if (!db) {
      this.deliveredKeys.add(key);
      return;
    }
    db.prepare(
      `INSERT INTO job_deliveries (idempotency_key, status, updated_at)
       VALUES (?, 'delivered', ?)
       ON CONFLICT(idempotency_key) DO UPDATE SET status = 'delivered', updated_at = excluded.updated_at`,
    ).run(key, Date.now());
  }

  private releaseDelivery(key: string): void {
    const db = this.deliveryDb();
    if (!db) {
      this.deliveredKeys.delete(key);
      return;
    }
    db.prepare('DELETE FROM job_deliveries WHERE idempotency_key = ?').run(key);
  }

  private settle(
    record: JobRecord,
    status: Exclude<JobStatus, 'running' | 'stopping'>,
    extra: { value?: unknown; detail?: string },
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
    this.deliverResult(record, status, extra);
  }

  private deliverResult(
    record: JobRecord,
    status: JobStatus,
    extra: { value?: unknown; detail?: string },
  ): void {
    const owner = record.info.owner;
    // 投递目标：owner（+ ownerAdapterId）或显式 ownerScopeKey，二者有一个即可。
    if ((!owner && !record.ownerScopeKey) || !record.deliver) return;
    let payload: ReplyContent | undefined;
    try {
      payload = record.deliver({ status, value: extra.value, error: extra.detail });
    } catch (err) {
      this.log?.error('deliver() 抛出异常', err);
      return;
    }
    if (payload === undefined) return;
    // 统一成 OutboundMessage：字符串结果也要按 { text } 投递，避免适配器拿到裸字符串。
    const content: ReplyContent =
      typeof payload === 'string' ? ({ text: payload } as ReplyContent) : payload;
    const sendOnce = async (): Promise<void> => {
      if (!this.claimDelivery(`${record.deliveryKey}:${status}`)) {
        this.log?.info(`结果已投递过，跳过重复发送: ${record.info.id}`);
        return;
      }
      const platform = this.ownerCtx.get('platform');
      try {
        if (!platform) throw new Error('平台枢纽未装配，后台任务结果无法投递');
        // v2：按 scopeKey / ownerAdapterId 动态解析适配器，绝不再写死 onebot。
        const receipt = record.ownerScopeKey
          ? await platform.deliver({
              scopeKey: record.ownerScopeKey,
              content: content as unknown as Parameters<typeof platform.deliver>[0]['content'],
              ...(record.ownerAdapterId ? { adapterId: record.ownerAdapterId } : {}),
            })
          : await platform.deliverToSession(record.ownerAdapterId ?? 'onebot', owner!, content);
        if (!receipt.ok) throw new Error(receipt.error ?? '结果投递失败');
        this.markDeliveryDelivered(`${record.deliveryKey}:${status}`);
      } catch (err) {
        this.releaseDelivery(`${record.deliveryKey}:${status}`);
        throw err;
      }
    };
    const send = () =>
      sendOnce().catch(async (err: unknown) => {
        // 投递失败重试一次：结果不该因为一次网络抖动就丢失
        this.log?.warn('结果投递失败，重试一次', err instanceof Error ? err.message : err);
        await new Promise((resolve) => setTimeout(resolve, DELIVER_RETRY_MS));
        await sendOnce().catch((e: unknown) => this.log?.error('结果投递最终失败', e));
      });
    void send();
  }
}

export function apply(ctx: Context, config: JobsPluginConfig = {}): void {
  new JobsServiceImpl(ctx, config);
}
