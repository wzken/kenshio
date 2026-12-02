import type {
  ActorJob,
  ActorJobResult,
  ActorRunner,
  ActorScheduler,
  ActorSchedulerOptions,
  ImpulseImage,
  ScopeKey,
  UnifiedImpulse,
} from '../contracts.ts';
import { createDeadline, timeoutOf } from './timeout.ts';

interface Bucket {
  key: string;
  scopeKey: ScopeKey;
  actorUid: string;
  jobs: ActorJob[];
  runner: ActorRunner;
  waiters: Array<(result: ActorJobResult) => void>;
  timer?: ReturnType<typeof setTimeout>;
}

interface ActiveRun {
  bucket: Bucket;
  controller: AbortController;
  /** watchdog / stop 与 runner 结算二选一，先到先得。 */
  settled: boolean;
  deadline: ReturnType<typeof createDeadline>;
  stopGrace?: ReturnType<typeof setTimeout>;
  /** 同一回合内受控 steer 队列；只允许同 actorUid 或管理员进入。 */
  steers: SteerInjection[];
}

interface ScopeState {
  buckets: Map<string, Bucket>;
  ready: Bucket[];
  active?: ActiveRun;
  idleWaiters: Array<() => void>;
}

export const DEFAULT_ACTOR_TIMEOUT_MS = 300_000;
export const DEFAULT_STOP_GRACE_MS = 5_000;
/** 同人连发碎句的默认合并窗；实际装配可覆盖，turn-runner 接线见 P3.4 deferred hunk。 */
export const DEFAULT_ACTOR_DEBOUNCE_MS = 800;
export const DEFAULT_STEER_LIMIT = 5;

export type SteerMode = 'inject' | 'followup' | 'steer';

/**
 * 受控 steer 请求。
 *
 * - `slashCommand` / `observeOnly` 一律走 `inject`（写账本、不唤醒模型）；
 * - 只有目标 scope 正在跑 `targetActorUid` 的回合，且发送者就是该 actorUid
 *   或 `isAdmin=true` 时才允许 `steer`；
 * - 一个回合最多消费 `DEFAULT_STEER_LIMIT` 条，其余立即转 `followup`，绝不排队等死。
 */
export interface SteerRequest {
  id: string;
  scopeKey: ScopeKey;
  targetActorUid: string;
  senderId: string;
  text: string;
  isAdmin?: boolean;
  slashCommand?: boolean;
  observeOnly?: boolean;
  receivedAt?: number;
  /** 真正注入前必须先落 atoms；失败则本次 steer 放弃并转 followup。 */
  commit: () => Promise<void> | void;
  /** 回合已结束/队列满/不满足 steer 条件时转普通入站队列。 */
  followup: () => Promise<void> | void;
}

export interface SteerInjection {
  id: string;
  text: string;
  senderId: string;
  targetActorUid: string;
  isAdmin: boolean;
  receivedAt: number;
  commit: () => Promise<void> | void;
  followup: () => Promise<void> | void;
  resolve(consumed: boolean): void;
}

export interface SteerReceipt {
  mode: SteerMode;
  accepted: boolean;
  reason?: string;
  /** steer 的异步回执：reason-loop 在工具批次边界消费为 true，回合结束为 false。 */
  consumed: Promise<boolean>;
}

export interface ControlledSteerScheduler {
  steer(request: SteerRequest): SteerReceipt;
  /** 仅供 reason-loop 在工具批次安全边界调用；返回的队列已从在途回合摘除。 */
  drainSteer(scopeKey: ScopeKey, targetActorUid: string): readonly SteerInjection[];
}

/** 同 actorUid 的整桶消息：正文/图片合并后只触发一次 reason-loop，atoms 仍逐条写入。 */
export interface MergedActorBatch {
  lead: ActorJob;
  jobs: readonly ActorJob[];
  impulses: readonly UnifiedImpulse[];
  text: string;
  images: readonly ImpulseImage[];
  isAtBot: boolean;
  isReplyToBot: boolean;
  observeOnly: boolean;
  mentionsAll: boolean;
}

function imageKey(image: ImpulseImage): string {
  return image.url?.trim() || image.path?.trim() || JSON.stringify(image);
}

/**
 * 供 TurnRunner 真合并使用：保留逐条 impulses 以写入 atoms，正文按到达顺序合并。
 * 不在调度器内偷偷丢弃任何 job，避免"合并"变"吞消息"。
 */
export function mergeActorJobs(jobs: readonly ActorJob[]): MergedActorBatch | undefined {
  if (jobs.length === 0) return undefined;
  const ordered = [...jobs].sort((a, b) => a.impulse.receivedAt - b.impulse.receivedAt);
  const text = ordered
    .map((job) => job.impulse.text.trim())
    .filter(Boolean)
    .join('\n');
  const seen = new Set<string>();
  const images: ImpulseImage[] = [];
  for (const job of ordered) {
    for (const image of job.impulse.images ?? []) {
      const key = imageKey(image);
      if (seen.has(key)) continue;
      seen.add(key);
      images.push(image);
    }
  }
  return {
    lead: ordered[0]!,
    jobs: ordered,
    impulses: ordered.map((job) => job.impulse),
    text,
    images,
    isAtBot: ordered.some((job) => job.impulse.isAtBot === true),
    isReplyToBot: ordered.some((job) => job.impulse.isReplyToBot === true),
    observeOnly: ordered.every((job) => job.impulse.observeOnly === true),
    mentionsAll: ordered.some((job) => job.impulse.mentionsAll === true),
  };
}

function deferredConsumed(): { promise: Promise<boolean>; resolve(value: boolean): void } {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * 按 scopeKey 严格串行化的 Actor 调度器：
 * - `scopeKey:actorUid` 防抖合桶，带图/urgent 立即 flush；
 * - 同 scope 真人消息、群通知、主动脉冲、定时提醒统一互斥排队；
 * - watchdog 默认 300s，abort 后给 5s 协作收尾；超时通知调用方。
 * - 槽位保留至 runner 真正结束，防止非协作任务与后续任务并发；
 * - 在途回合携带受控 steer 队列，回合结束自动把未消费项转回普通 followup。
 */
export function createActorScheduler(
  options: ActorSchedulerOptions = {},
): ActorScheduler & ControlledSteerScheduler {
  const debounceMs = Math.max(0, Math.floor(options.debounceMs ?? DEFAULT_ACTOR_DEBOUNCE_MS));
  const timeoutMs = Math.max(0, Math.floor(options.timeoutMs ?? DEFAULT_ACTOR_TIMEOUT_MS));
  const now = options.now ?? (() => Date.now());
  const scopes = new Map<ScopeKey, ScopeState>();

  function stateOf(scopeKey: ScopeKey): ScopeState {
    let state = scopes.get(scopeKey);
    if (!state) {
      state = { buckets: new Map(), ready: [], idleWaiters: [] };
      scopes.set(scopeKey, state);
    }
    return state;
  }

  function isIdle(state: ScopeState): boolean {
    return state.buckets.size === 0 && state.ready.length === 0 && state.active === undefined;
  }

  function resolveIdle(state: ScopeState): void {
    if (!isIdle(state) || state.idleWaiters.length === 0) return;
    const waiters = state.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  function clearTimers(active: ActiveRun): void {
    active.deadline.dispose();
    if (active.stopGrace) clearTimeout(active.stopGrace);
    active.stopGrace = undefined;
  }

  function finish(bucket: Bucket, result: ActorJobResult): void {
    for (const waiter of bucket.waiters.splice(0)) waiter(result);
  }

  function pump(scopeKey: ScopeKey): void {
    const state = stateOf(scopeKey);
    if (state.active) return;
    const bucket = state.ready.shift();
    if (!bucket) {
      resolveIdle(state);
      return;
    }
    const controller = new AbortController();
    const startedAt = now();
    const deadline = createDeadline(controller.signal, timeoutMs, 'ACTOR_WATCHDOG');
    const ids = bucket.jobs.map((job) => job.id);

    const settle = (
      status: ActorJobResult['status'],
      error?: string,
    ): void => {
      if (active.settled) return;
      active.settled = true;
      clearTimers(active);
      // watchdog/stop 先到时也要立即解除 steer 等待，不能等非协作 runner 真正退出。
      for (const steer of active.steers.splice(0)) fallbackSteer(steer);
      if (status === 'aborted' && !error) {
        error = timeoutOf(deadline.signal, 'ACTOR_WATCHDOG') ? `watchdog_timeout:${timeoutMs}ms` : 'stopped';
      }
      finish(bucket, {
        ids,
        status,
        ...(error ? { error } : {}),
        startedAt,
        finishedAt: now(),
      });
    };

    const active: ActiveRun = { bucket, controller, deadline, settled: false, steers: [] };
    state.active = active;
    const fallbackSteer = (steer: SteerInjection): void => {
      steer.resolve(false);
      try {
        // 回合结束时尚未消费的 steer 不再写入本轮 atoms，交由 followup 的普通入站路径统一落账，
        // 避免同一消息在"steer 落账 + followup 落账"之间重复。
        void Promise.resolve(steer.followup()).catch(() => undefined);
      } catch {
        // followup 入队失败不得阻塞槽位释放；调用方仍可从 consumed=false 感知。
      }
    };
    const onAbort = (): void => {
      if (active.settled || active.stopGrace) return;
      active.stopGrace = setTimeout(() => settle(
        'aborted', timeoutOf(deadline.signal, 'ACTOR_WATCHDOG') ? `watchdog_timeout:${timeoutMs}ms` : 'stopped',
      ), DEFAULT_STOP_GRACE_MS);
      active.stopGrace.unref();
    };
    deadline.signal.addEventListener('abort', onAbort, { once: true });

    Promise.resolve()
      .then(() => bucket.runner({ signal: deadline.signal, jobs: bucket.jobs }))
      .then(
        () => settle(deadline.signal.aborted ? 'aborted' : 'completed'),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          settle(deadline.signal.aborted ? 'aborted' : 'failed', deadline.signal.aborted ? undefined : message);
        },
      )
      .finally(() => {
        deadline.signal.removeEventListener('abort', onAbort);
        clearTimers(active);
        // 回合结束是 steer 的硬边界：未消费的一律 resolve=false 并自动转 followup。
        for (const steer of active.steers.splice(0)) fallbackSteer(steer);
        if (state.active === active) state.active = undefined;
        resolveIdle(state);
        pump(scopeKey);
      });
  }

  function readyBucket(bucket: Bucket): void {
    const state = stateOf(bucket.scopeKey);
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = undefined;
    }
    if (state.buckets.get(bucket.key) === bucket) state.buckets.delete(bucket.key);
    state.ready.push(bucket);
    pump(bucket.scopeKey);
  }

  function schedule(bucket: Bucket): void {
    if (debounceMs === 0 || bucket.jobs.some((job) => job.urgent || (job.impulse.images?.length ?? 0) > 0)) {
      readyBucket(bucket);
      return;
    }
    if (bucket.timer) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => readyBucket(bucket), debounceMs);
  }

  function waitIdle(scopeKey?: ScopeKey): Promise<void> {
    const targets = scopeKey ? [stateOf(scopeKey)] : [...scopes.values()];
    const pending = targets.filter((state) => !isIdle(state));
    if (pending.length === 0) return Promise.resolve();
    return Promise.all(
      pending.map(
        (state) =>
          new Promise<void>((resolve) => {
            state.idleWaiters.push(resolve);
          }),
      ),
    ).then(() => undefined);
  }

  return {
    submit(job: ActorJob, run: ActorRunner): Promise<ActorJobResult> {
      const state = stateOf(job.scopeKey);
      const key = `${job.scopeKey}:${job.actorUid}`;
      const result = new Promise<ActorJobResult>((resolve) => {
        const existing = state.buckets.get(key);
        if (existing) {
          existing.jobs.push(job);
          existing.waiters.push(resolve);
          schedule(existing);
          return;
        }
        const bucket: Bucket = {
          key,
          scopeKey: job.scopeKey,
          actorUid: job.actorUid,
          jobs: [job],
          runner: run,
          waiters: [resolve],
        };
        state.buckets.set(key, bucket);
        schedule(bucket);
      });
      return result;
    },

    async flush(scopeKey?: ScopeKey): Promise<void> {
      const targets = scopeKey ? [stateOf(scopeKey)] : [...scopes.values()];
      for (const state of targets) {
        for (const bucket of [...state.buckets.values()]) readyBucket(bucket);
      }
      await waitIdle(scopeKey);
    },

    stop(scopeKey?: ScopeKey): number {
      const targets = scopeKey ? [stateOf(scopeKey)] : [...scopes.values()];
      let stopped = 0;
      for (const state of targets) {
        const active = state.active;
        if (!active) continue;
        stopped += 1;
        active.controller.abort(new Error('用户停止生成'));
      }
      return stopped;
    },

    pending(scopeKey?: ScopeKey): number {
      const targets = scopeKey ? [stateOf(scopeKey)] : [...scopes.values()];
      let count = 0;
      for (const state of targets) {
        for (const bucket of state.buckets.values()) count += bucket.jobs.length;
        for (const bucket of state.ready) count += bucket.jobs.length;
      }
      return count;
    },

    running(scopeKey?: ScopeKey): string | undefined {
      if (scopeKey) return stateOf(scopeKey).active?.bucket.key;
      for (const state of scopes.values()) {
        if (state.active) return state.active.bucket.key;
      }
      return undefined;
    },

    steer(request: SteerRequest): SteerReceipt {
      const state = stateOf(request.scopeKey);
      const active = state.active;
      const reject = (mode: SteerMode, reason: string): SteerReceipt => {
        try {
          void Promise.resolve(request.followup()).catch(() => undefined);
        } catch {
          // followup 只是兜底排队；任何异常都不能让 steer 调用方拿到悬挂 Promise。
        }
        return { mode, accepted: false, reason, consumed: Promise.resolve(false) };
      };

      if (request.slashCommand === true || request.observeOnly === true) {
        return reject('inject', request.slashCommand ? 'slash_command' : 'observe_only');
      }
      if (!active) return reject('followup', 'no_active_turn');
      if (active.bucket.actorUid !== request.targetActorUid) {
        return reject('followup', 'actor_mismatch');
      }
      const sameSender = request.senderId === request.targetActorUid;
      if (!sameSender && request.isAdmin !== true) {
        return reject('followup', 'cross_user_blocked');
      }
      if (active.steers.length >= DEFAULT_STEER_LIMIT) {
        return reject('followup', 'steer_limit');
      }

      const consumed = deferredConsumed();
      let settled = false;
      const settle = (value: boolean): void => {
        if (settled) return;
        settled = true;
        consumed.resolve(value);
      };
      active.steers.push({
        id: request.id,
        text: request.text,
        senderId: request.senderId,
        targetActorUid: request.targetActorUid,
        isAdmin: request.isAdmin === true,
        receivedAt: request.receivedAt ?? now(),
        commit: request.commit,
        followup: request.followup,
        resolve: settle,
      });
      return { mode: 'steer', accepted: true, consumed: consumed.promise };
    },

    drainSteer(scopeKey: ScopeKey, targetActorUid: string): readonly SteerInjection[] {
      const active = stateOf(scopeKey).active;
      if (!active || active.bucket.actorUid !== targetActorUid) return [];
      return active.steers.splice(0);
    },
  };
}
