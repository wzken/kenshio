import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type DeliveryRequest, type DeliveryTarget, type JobEvent, type ReplyContent, type StorageService } from '../src/contracts.ts';
import * as jobsPlugin from '../src/plugins/jobs/index.ts';
import * as lifecyclePlugin from '../src/plugins/lifecycle.ts';
import * as pipelinePlugin from '../src/engine/pipeline.ts';
import { createPlatformManager } from '../src/runtime/platform-manager.ts';
import { createEffectDispatcher } from '../src/engine/effects.ts';
import { forallAsync } from './helpers/property.ts';
import { openLedgerDb } from './ledger/ledger-test-utils.ts';

/**
 * `ctx.jobs`：长任务 seam。
 *
 * 关键约束（工具超时 120s 只约束"提交"，不约束真实工作）：
 * 1. `start()` 必须毫秒级返回，绝不阻塞调用方（否则会话锁被长任务占住）；
 * 2. 终态结果经 `ctx.platform` 按 scopeKey/适配器动态投递（绝不写死 onebot）；
 * 3. 取消/超时/关机都会 abort `job.signal`，业务方据此停手；
 * 4. 并发配额（全局 + 单会话）和"禁止 job 套 job"防止放大。
 */
describe('ctx.jobs (long-running task seam)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(config: jobsPlugin.JobsPluginConfig = {}, seed?: (db: ReturnType<typeof openLedgerDb>) => void) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-jobs-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sent: { adapterId: string; sessionId: string; content: ReplyContent }[] = [];
    const ctx = new Context();
    const db = openLedgerDb();
    cleanups.push(() => { db.close(); });
    seed?.(db);
    ctx.provide('storage', { db } as StorageService);
    await ctx.plugin(lifecyclePlugin, {
      dataDir: dir,
      safeMode: false,
      registerSignalHandlers: false,
    });
    await ctx.plugin(pipelinePlugin, {});
    // 只替身化投递口：真实 PlatformManager + 两个网络的适配器，验证按目标平台寻址。
    const platform = createPlatformManager();
    ctx.provide('platform', platform);
    platform.registerAdapter({
      id: 'onebot',
      network: 'qq',
      selfId: '900',
      capabilities: { streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true, actions: [] },
      async send(target, content) {
        sent.push({ adapterId: 'onebot', sessionId: `${target.chatType}:${target.targetId}`, content: content as ReplyContent });
      },
    });
    platform.registerAdapter({
      id: 'webchat',
      network: 'web',
      capabilities: { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false, actions: [] },
      async send(target, content) {
        sent.push({ adapterId: 'webchat', sessionId: `${target.chatType}:${target.targetId}`, content: content as ReplyContent });
      },
    });
    const effects = createEffectDispatcher({ db, platform });
    ctx.provide('effects', effects);
    await ctx.plugin(jobsPlugin, config);
    cleanups.push(() => ctx.root.fiber.dispose());
    return { ctx, db, platform, sent };
  }

  const waitFor = async (fn: () => boolean, timeoutMs = 2000) => {
    const startedAt = Date.now();
    while (!fn()) {
      if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor 超时');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  it('returns a job id immediately and delivers the result to the owner session', async () => {
    const { ctx, sent } = await setup();
    let finished = false;
    const startedAt = Date.now();
    const id = ctx.jobs.start({
      kind: 'video',
      label: '生成视频',
      owner: 'group:100',
      async run() {
        await new Promise((resolve) => setTimeout(resolve, 60));
        finished = true;
        return 'https://example.com/out.mp4';
      },
      deliver: ({ status, value }) => (status === 'completed' ? `完成：${String(value)}` : `失败：${status}`),
    });
    // 提交是毫秒级的：绝不能等任务跑完
    expect(Date.now() - startedAt).toBeLessThan(50);
    expect(finished).toBe(false);
    expect(ctx.jobs.get(id)?.status).toBe('running');

    await waitFor(() => sent.length === 1);
    expect(sent[0]?.adapterId).toBe('onebot');
    expect(sent[0]?.sessionId).toBe('group:100');
    expect(sent[0]?.content).toEqual({ text: '完成：https://example.com/out.mp4' });
    expect(ctx.jobs.get(id)?.status).toBe('completed');
  });

  it('JOB-02: 按 ownerScopeKey 动态选择适配器，web: 作用域绝不投到 onebot', async () => {
    const { ctx, sent } = await setup();
    ctx.jobs.start({
      kind: 'report',
      label: '网页报告',
      ownerScopeKey: 'web:private:web-guest',
      async run() {
        return 'ok';
      },
      deliver: () => '网页任务完成',
    });
    await waitFor(() => sent.length === 1);
    expect(sent[0]?.adapterId).toBe('webchat');
    expect(sent[0]?.sessionId).toBe('private:web-guest');
    expect(sent[0]?.content).toEqual({ text: '网页任务完成' });
  });

  it('JOB-03: owner + ownerAdapterId 组合可投递到非 onebot 适配器', async () => {
    const { ctx, sent } = await setup();
    ctx.jobs.start({
      kind: 'report',
      label: '网页私聊',
      owner: 'private:u9',
      ownerAdapterId: 'webchat',
      async run() {
        return 'ok';
      },
      deliver: () => '到了吗',
    });
    await waitFor(() => sent.length === 1);
    expect(sent[0]?.adapterId).toBe('webchat');
    expect(sent[0]?.sessionId).toBe('private:u9');
    expect(sent[0]?.content).toEqual({ text: '到了吗' });
  });

  it('returns a Telegram job result to its signed chat and forum topic', async () => {
    const { ctx, platform, sent } = await setup();
    const targets: DeliveryTarget[] = [];
    platform.registerAdapter({
      id: 'telegram', network: 'telegram', capabilities: platform.listAdapters()[0]!.capabilities,
      async send(target) { targets.push(target); },
    });
    ctx.jobs.start({
      kind: 'report', label: 'Telegram result', owner: 'telegram:group:-1001234567890', ownerThreadId: '42',
      async run() {}, deliver: () => 'done',
    });
    await waitFor(() => targets.length === 1);
    expect(targets[0]).toMatchObject({ adapterId: 'telegram', scopeKey: 'telegram:group:-1001234567890', targetId: '-1001234567890', threadId: '42' });
    expect(sent).toEqual([]);
  });

  it('exposes progress and bounded output while running', async () => {
    const { ctx } = await setup({ outputLimitChars: 256 });
    let handle: { id: string; progress: (s: string) => void; append: (s: string) => void } | undefined;
    ctx.jobs.start({
      kind: 'crawl',
      label: '抓取',
      async run(job) {
        handle = job;
        await new Promise((resolve) => setTimeout(resolve, 80));
      },
    });
    await waitFor(() => handle !== undefined);
    handle!.progress('3/10 抓取中');
    handle!.append('x'.repeat(300));
    const info = ctx.jobs.list()[0];
    expect(info.progress).toBe('3/10 抓取中');
    // 输出环有界：只保留尾部 256 字符
    expect(info.output).toHaveLength(256);
    expect(info.output.endsWith('x'.repeat(256))).toBe(true);
  });

  it('cancel aborts the signal, marks killed, and suppresses delivery', async () => {
    const { ctx, sent } = await setup();
    let aborted = false;
    const id = ctx.jobs.start({
      kind: 'video',
      label: '生成视频',
      owner: 'group:200',
      async run(job) {
        job.signal.addEventListener('abort', () => {
          aborted = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
      },
      // deliver 收到终态：返回 undefined 表示"取消/失败不打扰用户"
      deliver: ({ status }) => (status === 'completed' ? 'done' : undefined),
    });

    expect(ctx.jobs.cancel(id, '用户取消')).toBe(true);
    await waitFor(() => aborted);
    expect(ctx.jobs.get(id)?.status).toBe('killed');
    expect(ctx.jobs.get(id)?.detail).toBe('用户取消');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sent).toHaveLength(0);
    // 已结算的任务不能重复取消
    expect(ctx.jobs.cancel(id)).toBe(false);
  });

  it('kills a job that exceeds its max duration', async () => {
    const { ctx, sent } = await setup();
    const id = ctx.jobs.start({
      kind: 'crawl',
      label: '超时任务',
      owner: 'group:300',
      maxDurationMs: 40,
      async run(job) {
        await new Promise((resolve, reject) => {
          job.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
      deliver: ({ status }) => `settled:${status}`,
    });
    await waitFor(() => ctx.jobs.get(id)?.status === 'killed');
    expect(ctx.jobs.get(id)?.detail).toContain('超时');
    await waitFor(() => sent.length === 1);
  });

  it('enforces global and per-owner concurrency quotas', async () => {
    const { ctx } = await setup({ maxJobs: 2, maxJobsPerOwner: 1 });
    const slow = async (job: { signal: AbortSignal }) =>
      new Promise<void>((resolve) => {
        job.signal.addEventListener('abort', () => resolve(), { once: true });
      });

    ctx.jobs.start({ kind: 'crawl', label: 'A', owner: 'group:1', run: slow });
    expect(() => ctx.jobs.start({ kind: 'crawl', label: 'B', owner: 'group:1', run: slow })).toThrow(/会话/);
    ctx.jobs.start({ kind: 'crawl', label: 'C', owner: 'group:2', run: slow });
    expect(() => ctx.jobs.start({ kind: 'crawl', label: 'D', owner: 'group:3', run: slow })).toThrow(/全局/);
  });

  it('hot-reloads global and per-owner concurrency quotas', async () => {
    const { ctx } = await setup({ maxJobs: 4, maxJobsPerOwner: 4 });
    const slow = async (job: { signal: AbortSignal }) =>
      new Promise<void>((resolve) => {
        job.signal.addEventListener('abort', () => resolve(), { once: true });
      });

    ctx.jobs.start({ kind: 'crawl', label: 'A', owner: 'group:1', run: slow });
    ctx.jobs.updateConfig({ maxJobs: 2, maxJobsPerOwner: 1 });
    expect(() => ctx.jobs.start({ kind: 'crawl', label: 'B', owner: 'group:1', run: slow })).toThrow(/会话/);
    ctx.jobs.start({ kind: 'crawl', label: 'C', owner: 'group:2', run: slow });

    ctx.jobs.updateConfig({ maxJobs: 1, maxJobsPerOwner: 1 });
    expect(() => ctx.jobs.start({ kind: 'crawl', label: 'D', owner: 'group:3', run: slow })).toThrow(/全局/);
  });

  it('rejects starting a job from inside a job (no recursion)', async () => {
    const { ctx } = await setup();
    let nestedError: unknown;
    const id = ctx.jobs.start({
      kind: 'crawl',
      label: 'outer',
      async run() {
        try {
          ctx.jobs.start({ kind: 'crawl', label: 'inner', run: async () => {} });
        } catch (err) {
          nestedError = err;
        }
      },
    });
    await waitFor(() => ctx.jobs.get(id)?.status === 'completed');
    expect(String(nestedError)).toContain('禁止');
  });

  it('cancels running jobs on shutdown and clears the registry on dispose', async () => {
    const { ctx } = await setup();
    let aborted = false;
    ctx.jobs.start({
      kind: 'crawl',
      label: '长任务',
      async run(job) {
        job.signal.addEventListener('abort', () => {
          aborted = true;
        });
        await new Promise<void>((resolve) => {
          job.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    });
    await ctx.events.serial('bot/before-shutdown');
    await waitFor(() => aborted);
    expect(ctx.jobs.list({ status: 'killed' }).length).toBe(1);
    expect(() => ctx.jobs.start({ kind: 'crawl', label: 'late', run: async () => {} })).toThrow(/关闭/);
  });

  it('validates kind and required run()', async () => {
    const { ctx } = await setup();
    expect(() => ctx.jobs.start({ kind: 'Bad Kind', label: 'x', run: async () => {} })).toThrow(/kind/);
    expect(() => ctx.jobs.start({ kind: 'ok', label: 'x' } as never)).toThrow(/run/);
    const run = vi.fn(async () => {});
    const registered = vi.fn();
    const unsubscribe = ctx.jobs.subscribe(registered);
    try {
      for (const maxDurationMs of [NaN, Infinity, -Infinity]) {
        expect(() => ctx.jobs.start({ kind: 'ok', label: 'x', maxDurationMs, run })).toThrow(/maxDurationMs/);
      }
      expect(run).not.toHaveBeenCalled();
      expect(registered).not.toHaveBeenCalled();
      expect(ctx.jobs.list()).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it('settles registered jobs once and skips execution on cancellation during registration', async () => {
    const { ctx } = await setup();
    await forallAsync('job-registration-reentrancy', (rng) => ({
      label: rng.string('中英文abc', 1, 30),
      kind: `test_${rng.string('abcdef012345', 2, 12)}`,
      duration: rng.int(1, 10_000),
    }), async ({ label, kind, duration }) => {
      for (const cancelOnRegister of [false, true]) {
        const events: JobEvent[] = [];
        const run = vi.fn(async () => label);
        const unsubscribe = ctx.jobs.subscribe((event) => {
          events.push(event);
          if (cancelOnRegister && event.type === 'registered') ctx.jobs.cancel(event.job.id);
        });
        try {
          const id = ctx.jobs.start({ kind, label, maxDurationMs: duration, run });
          const status = cancelOnRegister ? 'killed' : 'completed';
          await waitFor(() => ctx.jobs.get(id)?.status === status);
          expect(run).toHaveBeenCalledTimes(cancelOnRegister ? 0 : 1);
          expect(ctx.jobs.cancel(id)).toBe(false);
          expect(events.map((event) => [event.type, event.job.id, event.job.status])).toEqual([
            ['registered', id, 'running'],
            ['settled', id, status],
          ]);
        } finally {
          unsubscribe();
        }
      }
    }, { runs: 16 });
  });

  it('removes the job listener when its consumer unloads', async () => {
    const { ctx } = await setup();
    const listener = vi.fn();
    const fiber = await ctx.plugin({ name: 'job-consumer', inject: ['jobs'], apply(child: Context) {
      child.jobs.subscribe(listener);
    } });
    await fiber.dispose();
    const id = ctx.jobs.start({ kind: 'test', label: 'test', run: async () => {} });
    await vi.waitFor(() => expect(ctx.jobs.get(id)?.status).toBe('completed'));
    expect(listener).not.toHaveBeenCalled();
  });

  it('P5.2: emits a single registered/output/settled event stream', async () => {
    const { ctx } = await setup();
    const events: string[] = [];
    let settled!: () => void;
    const done = new Promise<void>((resolve) => {
      settled = resolve;
    });
    const unsubscribe = ctx.jobs.subscribe((event) => {
      events.push(event.type);
      if (event.type === 'settled') settled();
    });
    ctx.jobs.start({
      kind: 'stream',
      label: '事件流',
      async run(job) {
        job.append('chunk-1');
        return 'ok';
      },
    });
    await done;
    unsubscribe();
    expect(events).toEqual(['registered', 'output', 'settled']);
    expect(ctx.jobs.list()[0]?.status).toBe('completed');
  });

  it('P5.2: bounds terminal records and expires them by TTL', async () => {
    const { ctx } = await setup({ maxTerminalRecords: 2, terminalRetentionMs: 40 });
    for (let index = 0; index < 3; index += 1) {
      const id = ctx.jobs.start({ kind: 'short', label: `job-${index}`, async run() {} });
      await waitFor(() => ctx.jobs.get(id)?.status === 'completed');
    }
    expect(ctx.jobs.list({ status: 'completed' })).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(ctx.jobs.list()).toHaveLength(0);
  });

  it('P5.2: job result delivery uses a persistent idempotent ledger and retries once', async () => {
    const { ctx, db, platform, sent } = await setup();
    const deliver = platform.deliver.bind(platform);
    const requests: DeliveryRequest[] = [];
    const keys: string[] = [];
    platform.deliver = (request) => {
      requests.push(request);
      const row = db.prepare('SELECT idempotency_key FROM effect_outbox').get() as { idempotency_key: string };
      keys.push(row.idempotency_key);
      if (requests.length !== 1) return deliver(request);
      return Promise.resolve({
        ok: false, error: 'adapter unavailable', adapterId: 'onebot', endpoint: 'onebot:group:9',
        scopeKey: request.scopeKey, degraded: [], latencyMs: 0,
      });
    };

    ctx.jobs.start({
      kind: 'report',
      label: '幂等投递',
      owner: 'onebot:group:9',
      ownerAdapterId: 'onebot',
      async run() {
        return 'done';
      },
      deliver: () => '结果',
    });

    await waitFor(() => sent.length === 1);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ scopeKey: 'qq:group:9', adapterId: 'onebot' });
    expect(requests[0]).toEqual(requests[1]);
    expect(keys[0]).toEqual(keys[1]);
    const row = db
      .prepare('SELECT status, atom_id FROM effect_outbox')
      .get();
    expect(row).toEqual({ status: 'delivered', atom_id: null });
    expect(db.prepare('SELECT 1 FROM atoms LIMIT 1').get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'job_deliveries'").get()).toBeUndefined();
  });

  it.each([
    { stage: 'first', replacement: '901' }, { stage: 'first', replacement: undefined },
    { stage: 'retry', replacement: '901' }, { stage: 'retry', replacement: undefined },
    { stage: 'retry', replacement: '900' },
  ])('pins Telegram identity before $stage delivery, replacement=$replacement', async ({ stage, replacement }) => {
    const { ctx, platform } = await setup();
    const recipient = { id: 'telegram', network: 'telegram', capabilities: platform.listAdapters()[0]!.capabilities };
    const initial = vi.fn(async () => ({ notSent: 'offline' }));
    const send = vi.fn(async () => {});
    const detach = platform.registerAdapter({ ...recipient, selfId: '900', send: initial });
    const result = Promise.withResolvers<string>();
    const run = vi.fn(() => result.promise);
    const onDelivery = vi.fn();
    ctx.jobs.start({ kind: 'report', label: '账号绑定', ownerScopeKey: 'telegram:private:42',
      ...(stage === 'first' ? {} : { ownerAdapterId: 'telegram' }), run, deliver: () => '结果', onDelivery });
    if (stage === 'retry') {
      result.resolve('done');
      await vi.waitFor(() => expect(ctx.events.dispatch('parallel', ['platform/delivery-ready'])).toHaveLength(1));
    }
    detach();
    platform.registerAdapter({ ...recipient, selfId: replacement, send });
    if (stage === 'first') result.resolve('done');
    const same = replacement === '900';
    await vi.waitFor(() => expect(onDelivery).toHaveBeenCalledWith(same ? 'delivered' : 'skipped'));
    expect(run).toHaveBeenCalledOnce();
    expect(initial).toHaveBeenCalledTimes(stage === 'retry' ? 1 : 0);
    expect(send).toHaveBeenCalledTimes(same ? 1 : 0);
  });

  it('permits a legacy accountless first attempt only on the same registration and never retries it', async () => {
    const { ctx, platform } = await setup();
    const adapter = { id: 'legacy', network: 'legacy', capabilities: platform.listAdapters()[0]!.capabilities };
    const send = vi.fn(async () => ({ notSent: 'offline' }));
    const detach = platform.registerAdapter({ ...adapter, send });
    const onDelivery = vi.fn();
    const spec = { kind: 'report', label: '旧适配器', ownerScopeKey: 'legacy:private:42' as const,
      run: async () => '结果', deliver: () => '结果', onDelivery };
    ctx.jobs.start(spec);
    await vi.waitFor(() => expect(onDelivery).toHaveBeenCalledWith('skipped'));
    ctx.jobs.start(spec);
    detach();
    platform.registerAdapter({ ...adapter, send });
    await vi.waitFor(() => expect(onDelivery).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenCalledOnce();
  });

  it('does not retry when an adapter might have sent part of the result', async () => {
    const { ctx, db, platform } = await setup();
    let attempts = 0;
    platform.registerAdapter({
      id: 'partial', network: 'qq', capabilities: platform.listAdapters()[0]!.capabilities,
      async send() {
        attempts += 1;
        throw new Error('ack timed out');
      },
    });
    ctx.jobs.start({
      kind: 'report', label: 'partial delivery', ownerScopeKey: 'qq:group:9', ownerAdapterId: 'partial',
      async run() {}, deliver: () => '结果',
    });
    await waitFor(() => attempts > 0);
    await new Promise((resolve) => setTimeout(resolve, 330));
    expect(attempts).toBe(1);
    expect(db.prepare('SELECT status FROM effect_outbox').get()).toEqual({ status: 'delivery_unknown' });
  });

  it('does not treat a failed outbox release as authorization to retry', async () => {
    const { ctx } = await setup();
    const dispatch = vi.spyOn(ctx.effects, 'dispatch').mockImplementation(async ([effect]) => [{
      effect: effect!, ok: false, atomIds: [], error: 'effect_delivery_unknown',
      receipt: { ok: false, adapterId: 'onebot', scopeKey: 'qq:group:9', endpoint: 'onebot:group:9', degraded: [], latencyMs: 0 },
    }]);
    const onDelivery = vi.fn();
    ctx.jobs.start({ kind: 'report', label: 'outbox', ownerScopeKey: 'qq:group:9', ownerAdapterId: 'onebot',
      run: async () => 'done', deliver: () => '结果', onDelivery });
    await vi.waitFor(() => expect(onDelivery).toHaveBeenCalledWith('unknown'));
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('does not manage or prune retired job delivery tables', async () => {
    const { db } = await setup({ maxTerminalRecords: 2, terminalRetentionMs: 250 }, (db) => {
      db.exec(`CREATE TABLE job_deliveries (idempotency_key TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
      const insert = db.prepare("INSERT INTO job_deliveries VALUES (?, 'delivered', ?)");
      const now = Date.now();
      insert.run('old', now - 1000);
      insert.run('a', now - 3);
      insert.run('b', now - 2);
      insert.run('c', now - 1);
    });
    const keys = db.prepare('SELECT idempotency_key FROM job_deliveries ORDER BY idempotency_key').pluck();
    expect(keys.all()).toEqual(['a', 'b', 'c', 'old']);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(keys.all()).toEqual(['a', 'b', 'c', 'old']);
  });
});
