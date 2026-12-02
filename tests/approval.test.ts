import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '../src/contracts.ts';
import * as approvalPlugin from '../src/plugins/approval/index.ts';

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
    await ctx.plugin(approvalPlugin, config);
    cleanups.push(() => ctx.root.fiber.dispose());
    return { ctx, asked, decided };
  }

  const req = { action: 'tool:qq_admin', summary: '禁言 10 分钟' };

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
    expect(ctx.approval.decide(item!.requestId, true)).toBe(true);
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
    expect(ctx.approval.decide(onPending.mock.calls[0]![0] as string, true)).toBe(true);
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

    expect(ctx.approval.decide(list[0]!.requestId, true)).toBe(true);
    await expect(pending).resolves.toBe('allowed-once');
    expect(ctx.approval.listPending()).toHaveLength(0);
  });

  it('denies when the human rejects, and ignores stale ids', async () => {
    const ctx = await setup();
    ctx.approval.listPending();
    const pending = ctx.approval.request({ action: 'tool:qq_admin', summary: '踢人确认' });
    const id = ctx.approval.listPending()[0]!.requestId;
    expect(ctx.approval.decide(id, false)).toBe(true);
    await expect(pending).resolves.toBe('rejected');
    // 重复裁决无效
    expect(ctx.approval.decide(id, true)).toBe(false);
  });

  it('preserves the human decision reason in the audit event', async () => {
    const ctx = await setup();
    const decided: Array<{ outcome: string; reason?: string }> = [];
    ctx.on('approval/decided', (event) => decided.push(event));
    ctx.approval.listPending();
    const pending = ctx.approval.request({ action: 'tool:qq_kick', summary: '踢人确认' });
    const id = ctx.approval.listPending()[0]!.requestId;
    expect(ctx.approval.decide(id, false, '群主确认误踢')).toBe(true);
    await expect(pending).resolves.toBe('rejected');
    expect(decided.at(-1)).toMatchObject({
      outcome: 'rejected',
      reason: '群主确认误踢',
    });
  });
});
