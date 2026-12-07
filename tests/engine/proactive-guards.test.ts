import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from 'better-sqlite3';
import type {
  ActorJob,
  ActorRunner,
  ActorScheduler,
  DeliveryReceipt,
  DeliveryRequest,
  Endpoint,
  PlatformManager,
  ProactiveConfig,
  ScopeKey,
} from '../../src/contracts.ts';
import { normalizeProactiveConfig } from '../../src/contracts.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { createPersonaResolver } from '../../src/engine/persona-resolve.ts';
import { createProactiveFeedback } from '../../src/engine/proactive/feedback.ts';
import { createProactiveScheduler, type ProactiveSchedulerOptions } from '../../src/engine/proactive/scheduler.ts';
import { createProactiveConfigStore } from '../../src/ledger/proactive-config.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

/**
 * 主动回复 2.0 调度护栏：CAS、重试上限、僵尸回收、接话率熔断。
 */
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const MINUTE = 60_000;
const SCOPE = 'qq:group:100' as ScopeKey;

function config(overrides: Record<string, unknown> = {}): ProactiveConfig {
  return normalizeProactiveConfig({
    enabled: true,
    allowedScopes: [SCOPE],
    cooldownMinutes: 0,
    minScore: 0,
    followUp: { enabled: true, minSilenceMinutes: 0 },
    ...overrides,
  });
}

function receipt(ok: boolean, scopeKey: ScopeKey): DeliveryReceipt {
  return {
    ok,
    adapterId: 'onebot',
    endpoint: 'onebot:group:100' as Endpoint,
    scopeKey,
    degraded: [],
    latencyMs: 1,
    ...(ok ? { messageId: 'm-proactive' } : { error: 'delivery failed' }),
  };
}

function seedFollowup(db: Database, id: string, dueAt: number, status = 'pending'): void {
  seedAtom(db, {
    id,
    kind: 'directive',
    scopeKey: SCOPE,
    directiveJson: JSON.stringify({ kind: 'followup', dueAt, reason: `跟进 ${id}`, status, attempts: 0 }),
  });
}

function directiveState(db: Database, id: string): {
  status?: string;
  attempts?: number;
  lastError?: string;
} {
  const row = db.prepare('SELECT directive_json FROM atoms WHERE id = ?').get(id) as { directive_json: string };
  return JSON.parse(row.directive_json) as { status?: string; attempts?: number; lastError?: string };
}

function gatedActor(controller = new AbortController()) {
  const submitted: ActorJob[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const actor = {
    submit: vi.fn(async (job: ActorJob, run: ActorRunner) => {
      submitted.push(job);
      await gate;
      if (!controller.signal.aborted) await run({ signal: controller.signal, jobs: [job] });
      return { ids: [job.id], status: controller.signal.aborted ? 'aborted' : 'completed', startedAt: 0, finishedAt: 0 };
    }),
    flush: vi.fn(async () => {}),
    stop: vi.fn(() => 0),
    pending: vi.fn(() => 0),
    running: vi.fn(() => undefined),
  } as unknown as ActorScheduler;
  return { actor, submitted, release };
}

function immediateActor() {
  const submitted: ActorJob[] = [];
  const actor = {
    submit: vi.fn(async (job: ActorJob, run: ActorRunner) => {
      submitted.push(job);
      await run({ signal: new AbortController().signal, jobs: [job] });
      return { ids: [job.id], status: 'completed' as const, startedAt: 0, finishedAt: 0 };
    }),
    flush: vi.fn(async () => {}),
    stop: vi.fn(() => 0),
    pending: vi.fn(() => 0),
    running: vi.fn(() => undefined),
  } as unknown as ActorScheduler;
  return { actor, submitted };
}

describe('主动回复 2.0 调度护栏', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(options: {
    actor?: ActorScheduler;
    deliverOk?: boolean;
    cfg?: ProactiveConfig;
    getTimezone?: () => string;
    generateReply?: ProactiveSchedulerOptions['generateReply'];
  } = {}) {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const deliver = vi.fn(async (request: DeliveryRequest) => receipt(options.deliverOk !== false, request.scopeKey));
    const effects = createEffectDispatcher({
      db,
      platform: { deliver } as unknown as Pick<PlatformManager, 'deliver'>,
      now: () => NOW,
    });
    const feedback = createProactiveFeedback({ db, now: () => NOW, windowMs: 30 * MINUTE });
    const actor = options.actor ?? immediateActor().actor;
    const scheduler = createProactiveScheduler({
      db,
      actor,
      effects,
      feedback,
      config: options.cfg ?? config(),
      getTimezone: options.getTimezone,
      now: () => NOW,
      generateReply: options.generateReply ?? (() => ({ text: '主动问候' })),
      retryDelaysMs: [0],
    });
    return { db, deliver, feedback, scheduler };
  }

  it('同一 directive 并发 tick 只 claim 一次', async () => {
    const { actor, submitted, release } = gatedActor();
    const { db, scheduler } = setup({ actor });
    seedFollowup(db, 'fu-1', NOW);
    const first = scheduler.tick(NOW);
    const second = scheduler.tick(NOW);
    await Promise.resolve();
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(submitted).toHaveLength(1);
    expect(a.enqueued + b.enqueued).toBe(1);
    expect(directiveState(db, 'fu-1').status).toBe('acked');
  });

  it('releases a cancelled queued follow-up without using a retry attempt', async () => {
    const controller = new AbortController();
    const { actor, submitted, release } = gatedActor(controller);
    const { db, scheduler, deliver } = setup({ actor });
    seedFollowup(db, 'queued', NOW);
    const pending = scheduler.tick();
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    expect(directiveState(db, 'queued')).toMatchObject({ status: 'sending' });
    controller.abort();
    release();
    await expect(pending).resolves.toMatchObject({ deferred: 1 });
    expect(directiveState(db, 'queued')).toMatchObject({ status: 'pending', attempts: 0, lastDeferReason: 'actor_cancelled' });
    expect(deliver).not.toHaveBeenCalled();
  });

  it('rechecks settings when the Actor grants the slot', async () => {
    const { actor, submitted, release } = gatedActor();
    const generateReply = vi.fn(() => ({ text: '主动问候' }));
    const { db, scheduler, deliver } = setup({ actor, generateReply });
    seedFollowup(db, 'queued', NOW);
    const pending = scheduler.tick();
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    createProactiveConfigStore(db).set(SCOPE, config({ enabled: false }), NOW);
    release();
    await expect(pending).resolves.toMatchObject({ deferred: 1 });
    expect(directiveState(db, 'queued')).toMatchObject({ status: 'pending', attempts: 0, lastDeferReason: 'disabled' });
    expect(generateReply).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('uses the updated system timezone for inherited quiet hours before delivery', async () => {
    const { actor, submitted, release } = gatedActor();
    let timezone = 'UTC';
    const { db, scheduler, deliver } = setup({
      actor,
      cfg: config({ quietHours: { start: '21:00', end: '22:00' } }),
      getTimezone: () => timezone,
    });
    seedFollowup(db, 'quiet', NOW);
    const pending = scheduler.tick();
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    timezone = 'Asia/Tokyo';
    release();
    await expect(pending).resolves.toMatchObject({ deferred: 1 });
    expect(directiveState(db, 'quiet')).toMatchObject({ status: 'pending', attempts: 0, lastDeferReason: 'quiet_hours' });
    expect(deliver).not.toHaveBeenCalled();
  });

  it('cancels generation and ignores content returned after cancellation', async () => {
    const controller = new AbortController();
    const { actor, release } = gatedActor(controller);
    let finish!: (content: { text: string }) => void;
    const generateReply = vi.fn<NonNullable<ProactiveSchedulerOptions['generateReply']>>(() => new Promise((resolve) => { finish = resolve; }));
    const { db, scheduler, deliver } = setup({ actor, generateReply });
    seedFollowup(db, 'running', NOW);
    release();
    const pending = scheduler.tick();
    await vi.waitFor(() => expect(generateReply).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal })));
    controller.abort();
    await expect(pending).resolves.toMatchObject({ deferred: 1 });
    finish({ text: '主动问候' });
    expect(directiveState(db, 'running')).toMatchObject({ status: 'pending', attempts: 0 });
    expect(deliver).not.toHaveBeenCalled();
  });

  it('连续失败达到上限后终止，不再无限重试', async () => {
    const { db, deliver, scheduler } = setup({ deliverOk: false });
    seedFollowup(db, 'fu-2', NOW);
    for (let index = 0; index < 5; index += 1) {
      await scheduler.tick(NOW + index);
      expect(directiveState(db, 'fu-2').attempts).toBe(index + 1);
    }
    expect(directiveState(db, 'fu-2').status).toBe('failed');
    expect(deliver).toHaveBeenCalledTimes(5);
    expect((await scheduler.tick(NOW + 10 * MINUTE)).due).toBe(0);
  });

  it('僵尸 sending 超时后回收并重新入队', async () => {
    const { db, scheduler } = setup();
    seedFollowup(db, 'fu-3', NOW, 'sending');
    db.prepare('UPDATE atoms SET directive_json = ? WHERE id = ?').run(
      JSON.stringify({
        kind: 'followup',
        dueAt: NOW,
        reason: '僵尸',
        status: 'sending',
        attempts: 0,
        sendingAt: NOW - 10 * MINUTE,
      }),
      'fu-3',
    );
    const result = await scheduler.tick(NOW);
    expect(result.reclaimed).toBe(1);
    expect(result.enqueued).toBe(1);
    expect(directiveState(db, 'fu-3').status).toBe('acked');
  });

  it('低接话率优先熔断，高接话率恢复后放行', async () => {
    const { db, scheduler } = setup({ cfg: config({ minScore: 0.5, hourlyQuota: 100, dailyQuota: 100 }) });
    const insert = db.prepare(
      `INSERT INTO proactive_feedback
         (impulse_id, scope_key, status, action_tier, value_multiplier, delivered_at)
       VALUES (?, ?, ?, 'text', 1, ?)`,
    );
    for (let index = 0; index < 10; index += 1) {
      insert.run(`ignored-${index}`, SCOPE, 'ignored', NOW - 60 * MINUTE);
    }
    seedFollowup(db, 'fu-low', NOW);
    const rejected = await scheduler.tick(NOW);
    expect(rejected.enqueued).toBe(0);
    expect(rejected.deferred).toBe(1);

    db.prepare("UPDATE proactive_feedback SET status = 'replied' WHERE scope_key = ?").run(SCOPE);
    db.prepare('UPDATE atoms SET directive_json = ? WHERE id = ?').run(
      JSON.stringify({ kind: 'followup', dueAt: NOW, reason: '高接话率', status: 'pending', attempts: 0 }),
      'fu-low',
    );
    const allowed = await scheduler.tick(NOW);
    expect(allowed.enqueued).toBe(1);
    expect(directiveState(db, 'fu-low').status).toBe('acked');
  });

  it('react 记录不参与文本未回应/忽略统计', async () => {
    const { db, feedback } = setup();
    feedback.recordDelivery({ impulseId: 'react-1', scopeKey: SCOPE, actionTier: 'react', deliveredAt: NOW });
    expect(feedback.sweep(NOW + 60 * MINUTE)).toBe(0);
    expect(feedback.recordHumanReply(SCOPE, NOW + 60 * MINUTE)).toBe(0);
    expect(feedback.list(SCOPE)[0]).toMatchObject({ status: 'sent', actionTier: 'react' });
  });

  it('人格解析优先级保持默认 > 会话绑定 > 指定', () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const personas = createCognitiveLedger(db).personas;
    const resolver = createPersonaResolver({ personas });
    expect(resolver.resolve({ scopeKey: SCOPE })).toBe('kenshio');
    personas.create({ id: 'strict', name: '严格助手', body: '严格' });
    expect(resolver.resolve({ scopeKey: SCOPE, preferredId: 'strict' })).toBe('strict');
    expect(resolver.resolve({ scopeKey: SCOPE, preferredId: 'missing' })).toBe('kenshio');
    personas.bindSession(SCOPE, 'strict');
    expect(resolver.resolve({ scopeKey: SCOPE })).toBe('strict');
  });
});
