import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type ApprovalOutcome } from '../src/contracts.ts';
import * as approvalPlugin from '../src/plugins/approval/index.ts';
import { forallAsync } from './helpers/property.ts';

/**
 * `ctx.approval`：高危操作的人工/策略确认。
 *
 * 语义要点（与 DSH 的 approval seam 对齐）：
 * - 结果是**闭合**的：只有 `allowed-once` 才算同意，且只授权这一次；
 * - **fail-closed**：无应答者 / 超时 / 应答者抛错 一律不得放行；
 * - `never` 策略确定性地拒绝，不打扰任何应答者（无人值守/CI 场景）；
 * - `asked` / `decided` 审计事件成对出现，共用 requestId。
 */
describe('ctx.approval (closed, fail-closed approval seam)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(config: approvalPlugin.ApprovalPluginConfig = {}) {
    const ctx = new Context();
    const asked: string[] = [];
    const decided: { id: string; outcome: string; reason?: string }[] = [];
    ctx.on('approval/asked', (req) => asked.push(req.requestId));
    ctx.on('approval/decided', (res) =>
      decided.push({
        id: res.requestId,
        outcome: res.outcome,
        ...(res.reason ? { reason: res.reason } : {}),
      }),
    );
    const fiber = await ctx.plugin(approvalPlugin, config);
    cleanups.push(() => ctx.root.fiber.dispose());
    return { ctx, asked, decided, fiber };
  }

  const req = { action: 'tool:qq_admin', summary: '禁言 10 分钟' };

  it('removes a consumer answerer and cancels pending requests when the provider unloads', async () => {
    const { ctx, fiber, decided } = await setup();
    const answerer = vi.fn(() => 'allowed-once' as const);
    const consumer = await ctx.plugin({ name: 'approval-consumer', inject: ['approval'], apply(child: Context) {
      child.approval.registerAnswerer(answerer);
    } });
    await consumer.dispose();
    await expect(ctx.approval.request(req)).resolves.toBe('unavailable');
    expect(answerer).not.toHaveBeenCalled();

    const pending = ctx.approval.request({ ...req, waitForHuman: true });
    expect(ctx.approval.listPending()).toHaveLength(1);
    await fiber.dispose();
    await expect(pending).resolves.toBe('cancelled');
    expect(decided.at(-1)).toMatchObject({ outcome: 'cancelled', reason: 'unloaded' });
  });

  it('is unavailable (fail-closed) when no answerer is registered', async () => {
    const { ctx, asked, decided } = await setup();
    expect(await ctx.approval.request(req)).toBe('unavailable');
    expect(asked).toHaveLength(1);
    expect(decided[0]?.outcome).toBe('unavailable');
    expect(decided[0]?.id).toBe(asked[0]);
  });

  it('uses a 60s default timeout instead of colliding with the watchdog', () => {
    expect(approvalPlugin.DEFAULT_APPROVAL_TIMEOUT_MS).toBe(60_000);
    expect(approvalPlugin.schema.fields.defaultTimeoutMs?.default).toBe(60_000);
  });

  it('passes finite timeout bounds to answerers and uses the configured default for non-finite requests', async () => {
    const defaultTimeoutMs = 7_000;
    const { ctx } = await setup({ defaultTimeoutMs });
    const answerer = vi.fn(() => 'rejected' as const);
    ctx.approval.registerAnswerer(answerer);
    await forallAsync('approval-timeout-normalization', (rng) => ({
      belowMinimum: rng.int(-10_000, 999),
      inRange: rng.int(1000, 599_999),
      aboveMaximum: rng.int(600_001, 900_000),
    }), async ({ belowMinimum, inRange, aboveMaximum }) => {
      const cases = [
        [belowMinimum, 1000], [inRange + 0.75, inRange], [aboveMaximum, 600_000],
        [undefined, defaultTimeoutMs], [NaN, defaultTimeoutMs],
        [Infinity, defaultTimeoutMs], [-Infinity, defaultTimeoutMs],
      ] as const;
      for (const [timeoutMs, expected] of cases) {
        await expect(ctx.approval.request({ ...req, timeoutMs })).resolves.toBe('rejected');
        expect(answerer).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: expected }));
      }
    }, { runs: 12 });
  });

  it('allows once when an answerer approves, and rejects on explicit rejection', async () => {
    const { ctx } = await setup();
    ctx.approval.registerAnswerer(async () => 'allowed-once' as const);
    expect(await ctx.approval.request(req)).toBe('allowed-once');

    const denyCtx = await setup();
    denyCtx.ctx.approval.registerAnswerer(async () => 'rejected' as const);
    expect(await denyCtx.ctx.approval.request(req)).toBe('rejected');
  });

  it('never policy short-circuits to rejected without asking any answerer', async () => {
    const { ctx, asked } = await setup({ defaultPolicy: 'never' });
    const answerer = vi.fn(async () => 'allowed-once' as const);
    ctx.approval.registerAnswerer(answerer);
    expect(await ctx.approval.request({ ...req, sessionId: 'group:1' })).toBe('rejected');
    expect(answerer).not.toHaveBeenCalled();
    expect(ctx.approval.effectivePolicy('group:1')).toBe('never');

    // 会话级覆盖：该会话改回 ask 后应答者才会被调用
    ctx.approval.setPolicy('group:1', 'ask');
    expect(await ctx.approval.request({ ...req, sessionId: 'group:1' })).toBe('allowed-once');
    expect(answerer).toHaveBeenCalledTimes(1);
  });

  it('hot-reloads the default policy while preserving session overrides', async () => {
    const { ctx } = await setup({ defaultPolicy: 'ask' });
    ctx.approval.setPolicy('group:override', 'ask');

    ctx.approval.updateConfig({ defaultPolicy: 'never' });
    expect(ctx.approval.effectivePolicy()).toBe('never');
    expect(ctx.approval.effectivePolicy('group:new')).toBe('never');
    expect(ctx.approval.effectivePolicy('group:override')).toBe('ask');

    ctx.approval.updateConfig({ defaultPolicy: 'ask' });
    expect(ctx.approval.effectivePolicy()).toBe('ask');
  });

  it('times out as cancelled (never as allowed)', async () => {
    const { ctx } = await setup({ defaultTimeoutMs: 40 });
    ctx.approval.registerAnswerer(() => new Promise(() => {})); // 永不返回
    const startedAt = Date.now();
    expect(await ctx.approval.request(req)).toBe('cancelled');
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('treats throwing or garbage-returning answerers as unavailable', async () => {
    const throwing = await setup();
    throwing.ctx.approval.registerAnswerer(() => {
      throw new Error('answerer boom');
    });
    expect(await throwing.ctx.approval.request(req)).toBe('unavailable');

    const garbage = await setup();
    garbage.ctx.approval.registerAnswerer((() => 'yes-please') as never);
    expect(await garbage.ctx.approval.request(req)).toBe('unavailable');
  });

  it('settles approval once and resumes the answerer chain only while the request is live', async () => {
    const { ctx, asked, decided } = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      await forallAsync('approval-answerer-settlement', (rng) => ({
        timeoutMs: rng.int(1000, 10_000),
        priority: rng.int(1, 25),
      }), async ({ timeoutMs, priority }) => {
        for (const ending of ['answer', 'abort', 'timeout', 'human'] as const) {
          const first = Promise.withResolvers<ApprovalOutcome>();
          const next = vi.fn(() => 'allowed-once' as const);
          const offFirst = ctx.approval.registerAnswerer(() => first.promise, priority);
          const offNext = ctx.approval.registerAnswerer(next);
          try {
            const previousDecisions = decided.length;
            const controller = new AbortController();
            const result = ctx.approval.request({ ...req, timeoutMs }, controller.signal);
            const id = asked.at(-1)!;
            const expected = { answer: 'allowed-once', abort: 'cancelled', timeout: 'cancelled', human: 'rejected' }[ending];
            if (ending === 'answer') first.resolve('unavailable');
            if (ending === 'abort') controller.abort();
            if (ending === 'human') expect(ctx.approval.claimBlocking(id, false)).toBe(true);
            if (ending === 'timeout') await vi.advanceTimersByTimeAsync(timeoutMs);
            await expect(result).resolves.toBe(expected);

            first.resolve('unavailable');
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(next).toHaveBeenCalledTimes(ending === 'answer' ? 1 : 0);
            expect(decided.slice(previousDecisions)).toMatchObject([{ id, outcome: expected }]);
          } finally {
            offFirst();
            offNext();
            first.resolve('unavailable');
          }
        }
      }, { runs: 12 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('honours an already-aborted signal and unregisters answerers on dispose', async () => {
    const { ctx } = await setup();
    const ac = new AbortController();
    ac.abort();
    expect(await ctx.approval.request(req, ac.signal)).toBe('cancelled');

    const answerer = vi.fn(async () => 'allowed-once' as const);
    const off = ctx.approval.registerAnswerer(answerer);
    off();
    expect(await ctx.approval.request(req)).toBe('unavailable');
    expect(answerer).not.toHaveBeenCalled();
  });

  it('does not let an unavailable answerer kill a live human approval', async () => {
    const { ctx } = await setup({ defaultTimeoutMs: 5_000 });
    ctx.approval.listPending();
    ctx.approval.registerAnswerer(async () => 'unavailable' as const);
    const pending = ctx.approval.request(req);
    await vi.waitFor(() => expect(ctx.approval.listPending()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const [item] = ctx.approval.listPending();
    expect(ctx.approval.claimBlocking(item!.requestId, true)).toBe(true);
    await expect(pending).resolves.toBe('allowed-once');
  });

  it('expires a stale pending-queue watcher after 15s and fails closed immediately', async () => {
    const { ctx } = await setup({ defaultTimeoutMs: 5_000 });
    ctx.approval.listPending();
    ctx.approval.registerAnswerer(async () => 'unavailable' as const);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 15_001);
    try {
      await expect(ctx.approval.request(req)).resolves.toBe('unavailable');
    } finally {
      clock.mockRestore();
    }
  });

  it('isolates explicit human waiting to the requesting approval', async () => {
    const { ctx } = await setup({ defaultTimeoutMs: 5_000 });
    const onPending = vi.fn();
    const first = ctx.approval.request({ ...req, waitForHuman: true, onPending });
    const otherOnPending = vi.fn();
    await expect(ctx.approval.request({ ...req, onPending: otherOnPending })).resolves.toBe('unavailable');
    expect(otherOnPending).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort();
    await expect(ctx.approval.request({ ...req, waitForHuman: true, onPending: otherOnPending }, controller.signal))
      .resolves.toBe('cancelled');
    expect(otherOnPending).not.toHaveBeenCalled();
    expect(ctx.approval.claimBlocking(onPending.mock.calls[0]![0] as string, true)).toBe(true);
    await expect(first).resolves.toBe('allowed-once');
  });
});

describe('approval over the pending queue (WebUI / command answerer)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!;
  });

  async function setup() {
    const ctx = new Context();
    await ctx.plugin(approvalPlugin, { defaultTimeoutMs: 5000 });
    cleanups.push(() => ctx.root.fiber.dispose());
    return ctx;
  }

  it('lists a pending request and resolves it when a human decides', async () => {
    const ctx = await setup();
    ctx.approval.listPending(); // 模拟 WebUI 已开始轮询（存在人工通道）
    const pending = ctx.approval.request({ action: 'tool:qq_admin', summary: '踢人确认', sessionId: 'group:9' });
    // 请求已挂进待决策队列
    const list = ctx.approval.listPending();
    expect(list).toHaveLength(1);
    expect(list[0]?.action).toBe('tool:qq_admin');

    expect(ctx.approval.claimBlocking(list[0]!.requestId, true)).toBe(true);
    await expect(pending).resolves.toBe('allowed-once');
    expect(ctx.approval.listPending()).toHaveLength(0);
  });

  it('denies when the human rejects, and ignores stale ids', async () => {
    const ctx = await setup();
    ctx.approval.listPending();
    const pending = ctx.approval.request({ action: 'tool:qq_admin', summary: '踢人确认' });
    const id = ctx.approval.listPending()[0]!.requestId;
    expect(ctx.approval.claimBlocking(id, false)).toBe(true);
    await expect(pending).resolves.toBe('rejected');
    // 重复裁决无效
    expect(ctx.approval.claimBlocking(id, true)).toBe(false);
  });

  it('preserves the human decision reason in the audit event', async () => {
    const ctx = await setup();
    const decided: Array<{ outcome: string; reason?: string }> = [];
    ctx.on('approval/decided', (event) => decided.push(event));
    ctx.approval.listPending();
    const pending = ctx.approval.request({ action: 'tool:qq_kick', summary: '踢人确认' });
    const id = ctx.approval.listPending()[0]!.requestId;
    expect(ctx.approval.claimBlocking(id, false, '群主确认误踢')).toBe(true);
    await expect(pending).resolves.toBe('rejected');
    expect(decided.at(-1)).toMatchObject({
      outcome: 'rejected',
      reason: '群主确认误踢',
    });
  });
});

describe('deferred approval proposals', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup() {
    const ctx = new Context();
    await ctx.plugin(approvalPlugin, {});
    cleanups.push(() => ctx.root.fiber.dispose());
    const requested = vi.fn();
    const decided = vi.fn();
    ctx.on('approval/asked', requested);
    ctx.on('approval/decided', decided);
    return { approval: ctx.approval, requested, decided };
  }

  const input = {
    action: 'config:proactive', summary: 'Enable proactive replies', category: 'proactive',
    diff: [{ field: 'enabled', before: false, after: true }],
    onApprove: () => ({ applied: true }),
  };

  it('adds a five-minute proposal, snapshots its display values, and applies once across concurrent decisions', async () => {
    const { approval, requested, decided } = await setup();
    vi.useFakeTimers();
    const now = Date.now();
    const application = Promise.withResolvers<{ applied: boolean; summary: string; requiresRestart: true }>();
    const onApprove = vi.fn(() => application.promise);
    const result = approval.registerProposal({ ...input, onApprove });
    expect(result).toEqual({ ok: true, requestId: expect.stringMatching(/^cfg-[a-f0-9]{8}$/), expiresAt: now + 300_000 });
    if (!result.ok) throw new Error(result.error);
    const { requestId } = result;
    const item = approval.listPending()[0]!;
    expect(item).toMatchObject({ requestId, kind: 'proposal', category: 'proactive', expiresAt: result.expiresAt, diff: input.diff });
    item.summary = 'caller mutation';
    expect(approval.listPending()[0]?.summary).toBe(input.summary);
    expect(onApprove).not.toHaveBeenCalled();
    expect(requested).toHaveBeenCalledWith(expect.objectContaining({ requestId }));

    const first = approval.decideWithResult(requestId, true, 'change verified');
    const second = approval.decideWithResult(requestId, true);
    expect(approval.listPending()).toHaveLength(0);
    expect(approval.claimBlocking(requestId, true)).toBe(false);
    await expect(second).resolves.toMatchObject({ ok: false, allow: true, error: expect.any(String) });
    application.resolve({ applied: true, summary: 'Saved', requiresRestart: true });
    await expect(first).resolves.toEqual({ ok: true, allow: true, kind: 'proposal', applied: true, summary: 'Saved', requiresRestart: true });
    expect(onApprove).toHaveBeenCalledOnce();
    expect(decided).toHaveBeenCalledExactlyOnceWith({ requestId, action: input.action, outcome: 'allowed-once', reason: 'change verified' });
  });

  it('rejects with no callback and atomically claims through the proposal decision path', async () => {
    const { approval, decided } = await setup();
    const onApprove = vi.fn(input.onApprove);
    const result = approval.registerProposal({ ...input, onApprove });
    if (!result.ok) throw new Error(result.error);
    await expect(approval.decideWithResult(result.requestId, 'true' as never)).resolves.toMatchObject({ ok: false });
    expect(onApprove).not.toHaveBeenCalled();
    await expect(approval.decideWithResult(result.requestId, false, 'denied')).resolves.toEqual({ ok: true, allow: false, kind: 'proposal' });
    expect(onApprove).not.toHaveBeenCalled();
    expect(decided).toHaveBeenCalledExactlyOnceWith({ requestId: result.requestId, action: input.action, outcome: 'rejected', reason: 'denied' });
    const next = approval.registerProposal({ ...input, onApprove });
    if (!next.ok) throw new Error(next.error);
    expect(approval.claimBlocking(next.requestId, true)).toBe(false);
    expect(onApprove).not.toHaveBeenCalled();
    await expect(approval.decideWithResult(next.requestId, true)).resolves.toMatchObject({ ok: true, kind: 'proposal' });
    await expect(approval.decideWithResult(next.requestId, true)).resolves.toMatchObject({ ok: false });
    expect(onApprove).toHaveBeenCalledOnce();
  });

  it('caps TTL at fifteen minutes and audits expiry once whether discovered by list or decision', async () => {
    const { approval, decided } = await setup();
    vi.useFakeTimers();
    const now = Date.now();
    const onApprove = vi.fn(input.onApprove);
    const short = approval.registerProposal({ ...input, ttlMs: 10, onApprove });
    const capped = approval.registerProposal({ ...input, ttlMs: 1_000_000, onApprove });
    if (!short.ok || !capped.ok) throw new Error('proposal registration failed');
    expect(capped.expiresAt).toBe(now + 900_000);
    vi.setSystemTime(now + 10);
    expect(approval.listPending().map((item) => item.requestId)).toEqual([capped.requestId]);
    expect(approval.listPending()).toHaveLength(1);
    vi.setSystemTime(capped.expiresAt);
    await expect(approval.decideWithResult(capped.requestId, true)).resolves.toMatchObject({ ok: false, allow: true });
    expect(approval.listPending()).toHaveLength(0);
    expect(onApprove).not.toHaveBeenCalled();
    expect(decided.mock.calls.map(([event]) => event)).toEqual([short, capped].map(({ requestId }) => ({
      requestId, action: input.action, outcome: 'cancelled', reason: 'expired',
    })));
  });

  it('rejects new proposals at capacity and recovers capacity on expiry without clearing live entries', async () => {
    const { approval, requested } = await setup();
    vi.useFakeTimers();
    expect(approval.registerProposal({ ...input, ttlMs: 10 }).ok).toBe(true);
    for (let index = 1; index < 50; index++) expect(approval.registerProposal(input).ok).toBe(true);
    expect(approval.registerProposal(input)).toMatchObject({ ok: false });
    expect(approval.listPending()).toHaveLength(50);
    expect(requested).toHaveBeenCalledTimes(50);
    vi.setSystemTime(Date.now() + 10);
    expect(approval.registerProposal(input).ok).toBe(true);
    expect(approval.listPending()).toHaveLength(50);
  });

  it('redacts structured secret fields, text credentials, decision reasons, and thrown application errors', async () => {
    const { approval, requested, decided } = await setup();
    const registered = approval.registerProposal({
      ...input,
      summary: 'Update twoFactorSecret="test-long value"',
      diff: [
        { field: 'auth.apiToken', before: 'test-previous', after: 'test-updated' },
        { field: 'enabled', before: { enabled: false, clientSecret: 'test-nested' }, after: true },
      ],
      onApprove() { throw new Error('test-callback-error'); },
    });
    if (!registered.ok) throw new Error(registered.error);
    const [pending] = approval.listPending();
    expect(pending?.diff).toEqual([{ field: 'enabled', before: { enabled: false }, after: true }]);
    const result = await approval.decideWithResult(registered.requestId, true, 'password="test-long password"');
    expect(result).toMatchObject({ ok: true, applied: false, error: expect.any(String) });
    expect(JSON.stringify([pending, requested.mock.calls, decided.mock.calls, result])).not.toContain('test-');
  });
});
