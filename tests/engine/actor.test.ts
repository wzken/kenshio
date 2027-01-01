import { describe, expect, it, vi } from 'vitest';
import type { ActorJob, ScopeKey, UnifiedImpulse } from '../../src/contracts.ts';
import {
  DEFAULT_ACTOR_DEBOUNCE_MS,
  DEFAULT_STOP_GRACE_MS,
  createActorScheduler,
  mergeActorJobs,
} from '../../src/engine/actor.ts';

const SCOPE = 'qq:group:100' as ScopeKey;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function impulse(id: string, overrides: Partial<UnifiedImpulse> = {}): UnifiedImpulse {
  return {
    id,
    kind: 'message',
    scopeKey: SCOPE,
    chatType: 'group',
    network: 'qq',
    text: `text-${id}`,
    receivedAt: 1,
    ...overrides,
  };
}

function job(id: string, actorUid: string, overrides: Partial<ActorJob> = {}): ActorJob {
  return {
    id,
    scopeKey: SCOPE,
    actorUid,
    impulse: impulse(id),
    ...overrides,
  };
}

describe('ENGINE-02 按 scopeKey 串行化的 Actor 调度器', () => {
  it('bounds shutdown, cancels queued jobs and steers, and ignores a detached runner rejection', async () => {
    vi.useFakeTimers();
    try {
      const scheduler = createActorScheduler({ debounceMs: 0 });
      const runner = Promise.withResolvers<void>();
      const started = Promise.withResolvers<AbortSignal>();
      const running = scheduler.submit(job('running', 'u1'), ({ signal }) => {
        started.resolve(signal);
        return runner.promise;
      });
      const signal = await started.promise;
      const nextRunner = vi.fn(async () => {});
      const next = scheduler.submit(job('queued', 'u2'), nextRunner);
      const followup = vi.fn();
      const steer = scheduler.steer({ id: 'steer', scopeKey: SCOPE, targetActorUid: 'u1', senderId: 'u1',
        text: 'follow up', commit() {}, followup });
      expect(steer.accepted).toBe(true);
      const idle = scheduler.flush();
      const shutdown = scheduler.shutdown();
      const concurrentShutdown = scheduler.shutdown();
      expect(signal.aborted).toBe(true);
      expect(await next).toMatchObject({ status: 'aborted', error: 'stopped' });
      expect(await steer.consumed).toBe(false);
      await vi.advanceTimersByTimeAsync(DEFAULT_STOP_GRACE_MS - 1);
      expect(scheduler.running()).toBeDefined();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([shutdown, concurrentShutdown, idle]);
      expect(await running).toMatchObject({ status: 'aborted', error: 'stopped' });
      expect(scheduler.running()).toBeUndefined();
      expect(nextRunner).not.toHaveBeenCalled();
      expect(followup).not.toHaveBeenCalled();
      runner.reject(new Error('detached runner stopped late'));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('watchdog waits for cooperative cleanup before running the next bucket', async () => {
    vi.useFakeTimers();
    try {
      const scheduler = createActorScheduler({ timeoutMs: 100, debounceMs: 0 });
      const events: string[] = [];
      const first = scheduler.submit(job('slow', 'u1'), async ({ signal }) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            events.push('abort');
            setTimeout(() => { events.push('cleanup'); resolve(); }, 200);
          }, { once: true });
        });
      });
      const next = scheduler.submit(job('next', 'u2'), async () => { events.push('next'); });
      await vi.advanceTimersByTimeAsync(100);
      expect(events).toEqual(['abort']);
      await vi.advanceTimersByTimeAsync(200);
      expect((await first).status).toBe('aborted');
      expect((await next).status).toBe('completed');
      await scheduler.flush();
      expect(events).toEqual(['abort', 'cleanup', 'next']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('ENGINE-02: 同 scope 的真人消息与主动脉冲严格串行不撞车', async () => {
    const scheduler = createActorScheduler({ debounceMs: 1 });
    const events: string[] = [];
    const run =
      (label: string) =>
      async (): Promise<void> => {
        events.push(`start:${label}`);
        await wait(10);
        events.push(`end:${label}`);
      };

    const human = scheduler.submit(job('human', 'u1'), run('human'));
    const proactive = scheduler.submit(job('pulse', 'proactive'), run('pulse'));
    const [first, second] = await Promise.all([human, proactive]);

    expect(first.status).toBe('completed');
    expect(second.status).toBe('completed');
    expect(events).toEqual(['start:human', 'end:human', 'start:pulse', 'end:pulse']);
  });

  it('ENGINE-02: 同 scopeKey:actorUid 防抖合并为一次执行', async () => {
    const scheduler = createActorScheduler({ debounceMs: 25 });
    const batches: string[][] = [];
    const run = async (context: { jobs: readonly ActorJob[] }): Promise<void> => {
      batches.push(context.jobs.map((item) => item.id));
      await wait(1);
    };

    const first = scheduler.submit(job('m1', 'u1'), run);
    const second = scheduler.submit(job('m2', 'u1'), run);
    const results = await Promise.all([first, second]);

    expect(batches).toEqual([['m1', 'm2']]);
    expect(results.map((result) => result.status)).toEqual(['completed', 'completed']);
    expect(results[0]?.ids).toEqual(['m1', 'm2']);
  });

  it('P3.4: 每次调度都读取动态 debounceMs，保存配置后无需重建 Actor', async () => {
    vi.useFakeTimers();
    try {
      let debounceMs = 0;
      const scheduler = createActorScheduler({ debounceMs: () => debounceMs });
      const batches: string[][] = [];
      const run = async (context: { jobs: readonly ActorJob[] }): Promise<void> => {
        batches.push(context.jobs.map((job) => job.id));
      };

      await scheduler.submit(job('instant', 'u1'), run);
      expect(batches).toEqual([['instant']]);

      debounceMs = 30;
      const delayed = scheduler.submit(job('delayed', 'u1'), run);
      await vi.advanceTimersByTimeAsync(29);
      expect(batches).toEqual([['instant']]);
      await vi.advanceTimersByTimeAsync(1);
      await delayed;
      expect(batches).toEqual([['instant'], ['delayed']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a continuous fragment burst to three debounce windows', async () => {
    vi.useFakeTimers();
    try {
      const scheduler = createActorScheduler({ debounceMs: 100 });
      const run = vi.fn();
      const jobs = [scheduler.submit(job('a', 'u1'), run)];
      for (const id of ['b', 'c', 'd']) {
        await vi.advanceTimersByTimeAsync(90);
        jobs.push(scheduler.submit(job(id, 'u1'), run));
      }
      await vi.advanceTimersByTimeAsync(29);
      expect(run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledOnce();
      expect((await Promise.all(jobs)).every(item => item.ids.join('') === 'abcd')).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('ENGINE-02: 带图消息立即 flush，不等待防抖窗口', async () => {
    const scheduler = createActorScheduler({ debounceMs: 500 });
    let started = false;
    const submitted = scheduler
      .submit(job('image', 'u1', { urgent: true }), async () => {
        started = true;
      })
      .then(() => true);
    const quick = await Promise.race([submitted, wait(100).then(() => false)]);
    expect(quick).toBe(true);
    expect(started).toBe(true);
  });

  it('P3.4: 默认防抖窗为 800ms，同 actorUid 的多条消息只执行一轮', async () => {
    vi.useFakeTimers();
    try {
      expect(DEFAULT_ACTOR_DEBOUNCE_MS).toBe(800);
      const scheduler = createActorScheduler();
      const batches: string[][] = [];
      const run = async (context: { jobs: readonly ActorJob[] }): Promise<void> => {
        batches.push(context.jobs.map((item) => item.id));
      };
      const first = scheduler.submit(job('m1', 'u1'), run);
      const second = scheduler.submit(job('m2', 'u1'), run);
      await vi.advanceTimersByTimeAsync(799);
      expect(batches).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([first, second]);
      expect(batches).toEqual([['m1', 'm2']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('P3.4: mergeActorJobs 保留逐条 impulses，合并正文并按顺序去重图片', () => {
    const merged = mergeActorJobs([
      job('m2', 'u1', {
        impulse: impulse('m2', {
          text: '第二句',
          receivedAt: 2,
          images: [{ url: 'https://img.example/2.png' }],
        }),
      }),
      job('m1', 'u1', {
        impulse: impulse('m1', {
          text: '第一句',
          receivedAt: 1,
          isAtBot: true,
          images: [{ url: 'https://img.example/1.png' }, { url: 'https://img.example/2.png' }],
        }),
      }),
    ]);
    expect(merged?.text).toBe('第一句\n第二句');
    expect(merged?.impulses.map((item) => item.id)).toEqual([
      merged!.lead.impulse.id,
      merged!.jobs[1]!.impulse.id,
    ]);
    expect(merged?.images.map((item) => item.url)).toEqual([
      'https://img.example/1.png',
      'https://img.example/2.png',
    ]);
    expect(merged).toMatchObject({
      isAtBot: true,
      isReplyToBot: false,
      observeOnly: false,
      mentionsAll: false,
    });
  });

  it('P3.4: steer 只接受同 actorUid 或管理员，上限 5，工具边界消费为 true', async () => {
    const scheduler = createActorScheduler({ debounceMs: 0 });
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = scheduler.submit(job('active', 'u1'), async (context) => {
      await started;
      await new Promise<void>((resolve) => {
        context.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    });
    await wait(0);

    const followups: string[] = [];
    const makeRequest = (id: string, senderId: string, isAdmin = false) => ({
      id,
      scopeKey: SCOPE,
      targetActorUid: 'u1',
      senderId,
      text: id,
      isAdmin,
      commit: vi.fn(),
      followup: () => {
        followups.push(id);
      },
    });

    const cross = scheduler.steer(makeRequest('cross', 'u2'));
    expect(cross).toMatchObject({ mode: 'followup', accepted: false, reason: 'cross_user_blocked' });

    const inject = scheduler.steer({ ...makeRequest('slash', 'u1'), slashCommand: true });
    expect(inject.mode).toBe('inject');

    const accepted = Array.from({ length: 5 }, (_, index) =>
      scheduler.steer(makeRequest(`s${index}`, 'u1')),
    );
    expect(accepted.every((receipt) => receipt.accepted && receipt.mode === 'steer')).toBe(true);
    const overflow = scheduler.steer(makeRequest('overflow', 'u1'));
    expect(overflow).toMatchObject({ mode: 'followup', accepted: false, reason: 'steer_limit' });

    const admin = scheduler.steer(makeRequest('admin', 'u2', true));
    // 队列已满，管理员也必须降级 followup，不能突破 5 条上限。
    expect(admin).toMatchObject({ mode: 'followup', accepted: false, reason: 'steer_limit' });

    const drained = scheduler.drainSteer(SCOPE, 'u1');
    expect(drained.map((entry) => entry.id)).toEqual(['s0', 's1', 's2', 's3', 's4']);
    for (const entry of drained) entry.resolve(true);
    expect(await Promise.all(accepted.map((receipt) => receipt.consumed))).toEqual([
      true, true, true, true, true,
    ]);
    expect(scheduler.steer(makeRequest('after-drain', 'u1'))).toMatchObject({ reason: 'steer_limit' });
    expect(followups.sort()).toEqual(['admin', 'cross', 'overflow', 'slash', 'after-drain'].sort());

    release();
    scheduler.stop(SCOPE);
    await run;
  });

  it('cancels a queued job without aborting adjacent jobs of the same sender', async () => {
    const scheduler = createActorScheduler({ debounceMs: 0 });
    const active = Promise.withResolvers<void>();
    const activeRunner = vi.fn(async () => active.promise);
    const activeResult = scheduler.submit(job('active', 'u1'), activeRunner);
    const controller = new AbortController();
    const cancelledRunner = vi.fn();
    const cancelledResult = scheduler.submit({ ...job('queued', 'u1'), signal: controller.signal }, cancelledRunner);
    const nextRunner = vi.fn();
    const nextResult = scheduler.submit(job('next', 'u1'), nextRunner);
    controller.abort();
    expect(await cancelledResult).toMatchObject({ status: 'aborted', ids: ['queued'] });
    expect(cancelledRunner).not.toHaveBeenCalled();
    expect(nextRunner).not.toHaveBeenCalled();
    active.resolve();
    expect(await activeResult).toMatchObject({ status: 'completed', ids: ['active'] });
    expect(await nextResult).toMatchObject({ status: 'completed', ids: ['next'] });
  });

  it('P3.4: 回合结束仍未消费的 steer 自动 resolve=false 并转 followup', async () => {
    const scheduler = createActorScheduler({ debounceMs: 0 });
    const followups: string[] = [];
    const run = scheduler.submit(job('active', 'u1'), async () => {
      await wait(5);
    });
    await wait(0);
    const receipt = scheduler.steer({
      id: 'late',
      scopeKey: SCOPE,
      targetActorUid: 'u1',
      senderId: 'u1',
      text: '补充一句',
      commit: vi.fn(),
      followup: () => {
        followups.push('late');
      },
    });
    expect(receipt.accepted).toBe(true);
    await run;
    expect(await receipt.consumed).toBe(false);
    await wait(0);
    expect(followups).toEqual(['late']);
  });

  it('ENGINE-02: /stop 经 AbortSignal 取消在途生成且不占锁', async () => {
    const scheduler = createActorScheduler({ debounceMs: 1 });
    let releaseStart!: () => void;
    const started = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let secondStarted = false;

    const first = scheduler.submit(job('slow', 'u1'), async (context) => {
      releaseStart();
      await new Promise<void>((resolve) => {
        context.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    });
    const second = scheduler.submit(job('next', 'u2'), async () => {
      secondStarted = true;
    });

    await started;
    const stopped = scheduler.stop(SCOPE);
    expect(stopped).toBeGreaterThan(0);

    const firstResult = await first;
    const secondResult = await second;
    expect(firstResult.status).toBe('aborted');
    expect(secondResult.status).toBe('completed');
    expect(secondStarted).toBe(true);
  });
});
