import { validateProactiveConfig } from '../../src/engine/proactive/validation.ts';
import { createProactiveConfigStore } from '../../src/ledger/proactive-config.ts';
import { enqueueOpenLoopFollowup } from '../../src/ledger/open-loop-followup.ts';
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
  ProactivePolicyContext,
  ScopeKey,
} from '../../src/contracts.ts';
import { normalizeProactiveConfig } from '../../src/contracts.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createProactiveFeedback } from '../../src/engine/proactive/feedback.ts';
import {
  evaluateProactiveHardGates,
  evaluateProactivePolicy,
  resolveProactiveTimeZone,
} from '../../src/engine/proactive/policy.ts';
import {
  DEFAULT_PROACTIVE_RETRY_DELAYS_MS,
  createProactiveScheduler,
  nextProactiveRetryDelay,
  type ProactiveSchedulerOptions,
} from '../../src/engine/proactive/scheduler.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const MINUTE = 60_000;
const SCOPE = 'qq:group:100' as ScopeKey;
const WEB_SCOPE = 'web:group:200' as ScopeKey;

function config(overrides: Record<string, unknown> = {}): ProactiveConfig {
  return normalizeProactiveConfig({
    enabled: true,
    allowedScopes: [SCOPE, WEB_SCOPE],
    cooldownMinutes: 0,
    minScore: 0,
    ...overrides,
  });
}

function context(overrides: Partial<ProactivePolicyContext> = {}): ProactivePolicyContext {
  return {
    scopeKey: SCOPE,
    now: NOW,
    motive: 'interest',
    lastHumanAt: NOW - 60 * MINUTE,
    unansweredCount: 0,
    sentLastHour: 0,
    sentLast24h: 0,
    signalScore: 0.5,
    rhythmState: 'open',
    replyRate: 0.5,
    feedbackSamples: 0,
    streak: 0,
    ...overrides,
  };
}

function seedFollowup(
  db: Database,
  id: string,
  dueAt: number,
  scopeKey: ScopeKey = SCOPE,
  status = 'pending',
): void {
  seedAtom(db, {
    id,
    kind: 'directive',
    scopeKey,
    directiveJson: JSON.stringify({
      kind: 'followup',
      dueAt,
      reason: `跟进 ${id}`,
      status,
      attempts: 0,
    }),
  });
}

function immediateActor(signal = new AbortController().signal) {
  const submitted: ActorJob[] = [];
  const actor = {
    submit: vi.fn(async (job: ActorJob, run: ActorRunner) => {
      submitted.push(job);
      await run({ signal, jobs: [job] });
      return { ids: [job.id], status: 'completed' as const, startedAt: 0, finishedAt: 0 };
    }),
    flush: vi.fn(async () => {}),
    stop: vi.fn(() => 0),
    pending: vi.fn(() => 0),
    running: vi.fn(() => undefined),
  } as unknown as ActorScheduler;
  return { actor, submitted };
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

function judgeLlm(judge: NonNullable<ProactiveSchedulerOptions['llm']>['judge']) {
  return {
    judge,
    embed: vi.fn(async () => ({ vectors: [] })),
    embedProfile: vi.fn(() => undefined),
  } as unknown as NonNullable<ProactiveSchedulerOptions['llm']>;
}

describe('PROACT-2.0 配置归一化与硬门控', () => {
  it('拒绝旧字段及非法类型，只给合法配置补全当前默认值', () => {
    for (const input of [{ enabled: 'true' }, { mode: 'decision' }, { motivations: {} }, { minValueScore: 0.9 },
      { minSilenceMinutes: 1 }, { followUp: { askCooldownMinutes: 3 } }, { allowedScopes: [SCOPE, 'bad'] }]) {
      expect(validateProactiveConfig(input)).toHaveProperty('error');
      expect(() => normalizeProactiveConfig(input)).toThrow();
    }
    const normalized = normalizeProactiveConfig({ allowedScopes: [SCOPE, SCOPE], followUp: { minSilenceMinutes: 7 } });
    expect(normalized.enabled).toBe(false);
    expect(normalized.allowedScopes).toEqual([SCOPE]);
    expect(normalized.followUp).toMatchObject({ enabled: true, minSilenceMinutes: 7 });
  });

  it('PROACT-02: 白名单/开关/安静时段/冷静期/配额均为硬门控', () => {
    expect(evaluateProactiveHardGates(config({ enabled: false }), context()).rejectedBy).toBe('disabled');
    expect(evaluateProactiveHardGates(
      config({ enabled: false }),
      context({ rhythmRejectedBy: 'rhythm_busy' }),
    ).rejectedBy).toBe('disabled');
    expect(evaluateProactiveHardGates(config({ allowedScopes: [] }), context()).rejectedBy).toBe('whitelist_empty');
    expect(evaluateProactiveHardGates(config(), context({ scopeKey: 'qq:group:999' as ScopeKey })).rejectedBy)
      .toBe('scope_not_allowed');
    expect(evaluateProactiveHardGates(
      config({ quietHours: { start: '23:00', end: '07:00', timezone: 'Asia/Shanghai' } }),
      context({ now: Date.UTC(2026, 0, 1, 15, 0, 0) }),
    ).rejectedBy).toBe('quiet_hours');
    expect(evaluateProactiveHardGates(
      config({ suppressedUntil: NOW + MINUTE }),
      context(),
    ).rejectedBy).toBe('suppressed_until');
    expect(evaluateProactiveHardGates(
      config({ maxUnanswered: 2 }),
      context({ unansweredCount: 2 }),
    ).rejectedBy).toBe('max_unanswered');
    expect(evaluateProactiveHardGates(
      config(),
      context({ replyRate: 0, feedbackSamples: 10 }),
    ).rejectedBy).toBe('reply_rate_too_low');
    expect(evaluateProactiveHardGates(
      config({ cooldownMinutes: 30 }),
      context({ lastBotAt: NOW - 10 * MINUTE }),
    ).rejectedBy).toBe('cooldown');
    expect(evaluateProactiveHardGates(
      config({ hourlyQuota: 2 }),
      context({ sentLastHour: 2 }),
    ).rejectedBy).toBe('hourly_quota');
    expect(evaluateProactiveHardGates(
      config({ dailyQuota: 4 }),
      context({ sentLast24h: 4 }),
    ).rejectedBy).toBe('daily_quota');
  });

  it('quietHours 支持跨零点，并按 quietHours > config > 系统时区解析', () => {
    const quiet = config({ quietHours: { start: '23:00', end: '07:00', timezone: 'Asia/Shanghai' } });
    expect(evaluateProactiveHardGates(quiet, context({ now: Date.UTC(2026, 0, 1, 15, 0, 0) })).allow).toBe(false);
    expect(evaluateProactiveHardGates(quiet, context({ now: Date.UTC(2026, 0, 1, 4, 0, 0) })).allow).toBe(true);
    const systemTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    expect(resolveProactiveTimeZone()).toBe(systemTz);
    expect(resolveProactiveTimeZone({ timezone: 'Asia/Tokyo' }, { timezone: 'UTC' })).toBe('Asia/Tokyo');
    expect(resolveProactiveTimeZone({ timezone: '   ' }, { timezone: 'America/New_York' }))
      .toBe('America/New_York');
  });

  it('综合价值分 = 信号 + 换气加分 - 连发惩罚，再乘接话率乘子', () => {
    const decision = evaluateProactivePolicy(
      config({ minScore: 0.4 }),
      context({ signalScore: 0.5, rhythmBoost: 0.1, streak: 1, replyRate: 0.5 }),
    );
    expect(decision.allow).toBe(true);
    expect(decision.valueScore).toBeCloseTo(0.45, 3);
    expect(decision.reasons.join(' ')).toMatch(/signal:0.5/);
    expect(decision.reasons.join(' ')).toMatch(/rhythm_boost:0.1/);
    expect(decision.reasons.join(' ')).toMatch(/streak_penalty:0.15/);
    expect(decision.suggestedTier).toBe('short_text');
  });

  it('Judge 拒绝/风险阈值与 followUp 开关在策略层不可绕过', () => {
    const judged = evaluateProactivePolicy(
      config({ judge: { enabled: true, mode: 'worth' } }),
      context({ judge: { approved: false, reasons: ['judge_worth:0.1'] } }),
    );
    expect(judged.rejectedBy).toBe('judge_rejected');

    const risky = evaluateProactivePolicy(
      config({ judge: { enabled: true, mode: 'risk', maxRisk: 2.5 } }),
      context({ judge: { risk: 3, reasons: ['judge_risk:3'] } }),
    );
    expect(risky.rejectedBy).toBe('judge_risk');

    const followDisabled = evaluateProactivePolicy(
      config({ followUp: { enabled: false } }),
      context({ motive: 'follow_up' }),
    );
    expect(followDisabled.rejectedBy).toBe('follow_up_disabled');

    expect(evaluateProactivePolicy(
      config(),
      context({ motive: 'follow_up', maxActionTier: 'react' }),
    ).suggestedTier).toBe('react');
  });
});

describe('PROACT-2.0 反馈闭环', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  it('PROACT-03: 文本反馈 replied/ignored/hushed，react 不进入忽略统计', () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const feedback = createProactiveFeedback({ db, now: () => NOW, windowMs: 30 * MINUTE });
    const replied = feedback.recordDelivery({
      impulseId: 'p-replied',
      scopeKey: SCOPE,
      actionTier: 'full_text',
      deliveredAt: NOW,
    });
    expect(replied.actionTier).toBe('full_text');
    expect(feedback.recordHumanReply(SCOPE, NOW + 5 * MINUTE)).toBe(1);

    feedback.recordDelivery({
      impulseId: 'p-ignored',
      scopeKey: SCOPE,
      actionTier: 'full_text',
      deliveredAt: NOW + 10 * MINUTE,
    });
    feedback.recordDelivery({
      impulseId: 'p-react',
      scopeKey: SCOPE,
      actionTier: 'react',
      deliveredAt: NOW + 15 * MINUTE,
    });
    expect(feedback.sweep(NOW + 45 * MINUTE)).toBe(1);
    expect(feedback.list(SCOPE).map((row) => `${row.impulseId}:${row.status}`)).toEqual([
      'p-replied:replied',
      'p-ignored:ignored',
      'p-react:sent',
    ]);

    const hushed = feedback.recordDelivery({
      impulseId: 'p-hushed',
      scopeKey: SCOPE,
      actionTier: 'short_text',
      deliveredAt: NOW + 50 * MINUTE,
    });
    expect(hushed.status).toBe('sent');
    expect(feedback.recordHush(SCOPE, NOW + 55 * MINUTE, 10 * MINUTE)).toBe(1);
    expect(feedback.list(SCOPE).find((row) => row.impulseId === 'p-hushed')).toMatchObject({
      status: 'hushed',
      valueMultiplier: 0.5,
    });
  });
});

describe('PROACT-2.0 调度器', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(
    deliverOk = true,
    overrides: Record<string, unknown> = {},
    extra: Partial<ProactiveSchedulerOptions> = {},
  ) {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const deliver = vi.fn(async (request: DeliveryRequest) => receipt(deliverOk, request.scopeKey));
    const effects = createEffectDispatcher({
      db,
      platform: { deliver } as unknown as Pick<PlatformManager, 'deliver'>,
      now: () => NOW,
    });
    const feedback = createProactiveFeedback({ db, now: () => NOW, windowMs: 30 * MINUTE });
    const { actor, submitted } = immediateActor();
    const scheduler = createProactiveScheduler({
      db,
      actor,
      effects,
      feedback,
      config: config({ followUp: { enabled: true, minSilenceMinutes: 0 }, ...overrides }),
      now: () => NOW,
      generateReply: () => ({ text: '主动问候' }),
      retryDelaysMs: DEFAULT_PROACTIVE_RETRY_DELAYS_MS,
      ...extra,
    });
    return { db, deliver, feedback, scheduler, submitted };
  }

  it('dispatches a due memory once using its claim key and skips a resolved sibling', async () => {
    const { db, scheduler, deliver } = setup();
    for (const [id, status] of [['exam', 'open'], ['trip', 'resolved']] as const) {
      createCognitiveLedger(db).appendClaim({ id, scopeKey: SCOPE, visibility: 'group_shared', subjectKey: id,
        content: '周五答辩', createdAt: NOW - 1000, expiresAt: NOW + MINUTE, meta: { openLoop: { status, dueAt: NOW } } });
      enqueueOpenLoopFollowup(db, id, NOW, NOW - 1000);
    }
    await scheduler.tick(NOW);
    await scheduler.tick(NOW);
    expect(db.prepare("SELECT idempotency_key FROM effect_outbox WHERE status = 'delivered'").pluck().all())
      .toEqual(['proactive:openloop:exam']);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('records each reminder attempt when an explicitly failed delivery succeeds on retry', async () => {
    let now = NOW;
    const { db, scheduler, deliver } = setup(true, {}, { now: () => now });
    createCognitiveLedger(db).appendClaim({ id: 'exam', scopeKey: SCOPE, visibility: 'group_shared', subjectKey: 'exam',
      content: '周五答辩', createdAt: NOW - 1000, expiresAt: NOW + 10 * MINUTE, meta: { openLoop: { status: 'open', dueAt: NOW } } });
    enqueueOpenLoopFollowup(db, 'exam', NOW, NOW - 1000);
    deliver.mockResolvedValueOnce(receipt(false, SCOPE));
    await scheduler.tick(now);
    now += MINUTE;
    await scheduler.tick(now);
    await scheduler.tick(now);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(db.prepare('SELECT idempotency_key, status FROM effect_outbox').all())
      .toEqual([{ idempotency_key: 'proactive:openloop:exam', status: 'delivered' }]);
    expect(db.prepare("SELECT outcome FROM turn_traces WHERE route = 'pulse' ORDER BY rowid").pluck().all())
      .toEqual(['failed', 'committed']);
  });

  it.each([false, true])('settles an uncertain reminder on adapter throw (actor aborted: %s)', async (abort) => {
    const controller = new AbortController();
    const { actor } = immediateActor(controller.signal);
    let now = NOW;
    const generateReply = vi.fn(() => ({ text: '主动问候' }));
    const { db, scheduler, deliver } = setup(true, {}, { actor, generateReply, now: () => now });
    createCognitiveLedger(db).appendClaim({ id: 'exam', scopeKey: SCOPE, visibility: 'group_shared', subjectKey: 'exam',
      content: '周五答辩', createdAt: NOW - 1000, expiresAt: NOW + 10 * MINUTE, meta: { openLoop: { status: 'open', dueAt: NOW } } });
    enqueueOpenLoopFollowup(db, 'exam', NOW, NOW - 1000);
    deliver.mockImplementationOnce(async () => {
      if (abort) controller.abort();
      throw new Error('adapter acknowledgment lost');
    });
    await scheduler.tick(now);
    expect(db.prepare("SELECT json_extract(directive_json, '$.status') FROM atoms WHERE kind = 'directive'").pluck().get())
      .toBe('acked');
    expect(db.prepare('SELECT status FROM effect_outbox').pluck().get()).toBe('delivery_unknown');
    now += 5 * MINUTE;
    await scheduler.tick(now);
    expect(generateReply).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('defers inactive persona directives and tags generated replies with the active brain', async () => {
    const { db, deliver, scheduler, submitted } = setup();
    const personas = createCognitiveLedger(db).personas;
    personas.create({ id: 'a', name: '甲', body: '角色甲', memoryMode: 'persona' });
    personas.create({ id: 'b', name: '乙', body: '角色乙', memoryMode: 'persona' });
    personas.bindSession(SCOPE, 'a');
    seedFollowup(db, 'shared-directive', NOW);
    const own = scheduler.scheduleFollowup({ scopeKey: SCOPE, visibility: 'group_shared', dueAt: NOW, reason: '甲的跟进' });
    const foreign = scheduler.scheduleFollowup({ scopeKey: SCOPE, visibility: 'group_shared', dueAt: NOW, reason: '乙的跟进', personaContext: { personaId: 'b', memoryMode: 'persona' } });
    const result = await scheduler.tick(NOW);
    expect(result).toMatchObject({ due: 3, deferred: 2, enqueued: 1 });
    expect(submitted[0]?.impulse.directiveAtomIds).toEqual([own]);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT persona_id FROM atoms WHERE kind = 'utterance' AND author_id IS NULL").all())
      .toEqual([{ persona_id: 'a' }]);
    expect(JSON.parse(db.prepare('SELECT directive_json FROM atoms WHERE id = ?').pluck().get(foreign) as string))
      .toMatchObject({ status: 'pending', lastDeferReason: 'persona_inactive', attempts: 0 });
  });

  it('reschedules a captured directive when the persona changes during generation', async () => {
    const { db, deliver } = setup();
    const personas = createCognitiveLedger(db).personas;
    personas.create({ id: 'a', name: '甲', body: '角色甲', memoryMode: 'persona' });
    personas.create({ id: 'b', name: '乙', body: '角色乙', memoryMode: 'persona' });
    personas.bindSession(SCOPE, 'a');
    const { actor } = immediateActor();
    const scheduler = createProactiveScheduler({
      db, actor, personas,
      effects: createEffectDispatcher({ db, platform: { deliver }, now: () => NOW }),
      config: config({ followUp: { enabled: true, minSilenceMinutes: 0 } }),
      now: () => NOW,
      generateReply: () => {
        personas.bindSession(SCOPE, 'b');
        return { text: '甲的回复' };
      },
    });
    const id = scheduler.scheduleFollowup({ scopeKey: SCOPE, visibility: 'group_shared', dueAt: NOW, reason: '甲的跟进' });
    await scheduler.tick(NOW);
    expect(deliver).not.toHaveBeenCalled();
    expect(JSON.parse(db.prepare('SELECT directive_json FROM atoms WHERE id = ?').pluck().get(id) as string))
      .toMatchObject({ status: 'pending', lastError: 'persona_changed', attempts: 1 });
  });

  it('PROACT-01: 合并同 scope 到期 followup，并按真实投递成功 ack', async () => {
    const { db, deliver, scheduler, submitted } = setup();
    seedFollowup(db, 'f1', NOW - 1000);
    seedFollowup(db, 'f2', NOW - 500);
    const result = await scheduler.tick(NOW);
    expect(result).toMatchObject({ due: 2, enqueued: 1 });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.impulse.directiveAtomIds).toEqual(expect.arrayContaining(['f1', 'f2']));
    expect(deliver).toHaveBeenCalledTimes(1);
    const states = db.prepare("SELECT directive_json FROM atoms WHERE kind = 'directive'")
      .all() as Array<{ directive_json: string }>;
    for (const state of states) expect(JSON.parse(state.directive_json)).toMatchObject({ status: 'acked' });
    const trace = db.prepare(
      "SELECT route, outcome, parameters_json, impulse_json FROM turn_traces WHERE route = 'pulse'",
    ).get() as { route: string; outcome: string; parameters_json: string; impulse_json: string };
    expect(trace.route).toBe('pulse');
    expect(trace.outcome).toBe('committed');
    expect(JSON.parse(trace.parameters_json)).toMatchObject({
      motive: 'follow_up',
      targetScope: SCOPE,
      actionTier: 'full_text',
      result: 'committed',
    });
    expect(JSON.parse(trace.impulse_json)).toMatchObject({
      kind: 'proactive',
      scopeKey: SCOPE,
      directiveAtomIds: expect.arrayContaining(['f1', 'f2']),
    });
  });

  it('不同 scope 分别入队，未到期/终态不投递；失败按退避表重试', async () => {
    const { db, scheduler } = setup();
    seedFollowup(db, 'qq-1', NOW - 1000, SCOPE);
    seedFollowup(db, 'web-1', NOW - 1000, WEB_SCOPE);
    seedFollowup(db, 'future', NOW + 1000, SCOPE);
    seedFollowup(db, 'acked', NOW - 1000, SCOPE, 'acked');
    const result = await scheduler.tick(NOW);
    expect(result.due).toBe(2);
    expect(result.enqueued).toBe(2);

    const failed = setup(false);
    seedFollowup(failed.db, 'failed', NOW, SCOPE);
    await failed.scheduler.tick(NOW);
    const directive = JSON.parse(
      failed.db.prepare("SELECT directive_json FROM atoms WHERE id = 'failed'").pluck().get() as string,
    ) as { status: string; attempts: number; dueAt: number };
    expect(directive).toMatchObject({ status: 'pending', attempts: 1, dueAt: NOW + 60_000 });
    expect([0, 1, 2, 3, 4, 8].map((attempt) => nextProactiveRetryDelay(attempt))).toEqual([
      60_000,
      5 * MINUTE,
      15 * MINUTE,
      30 * MINUTE,
      30 * MINUTE,
      30 * MINUTE,
    ]);
  });

  it('普通提醒收到分段投递的不确定回执后结束调度', async () => {
    const generateReply = vi.fn(() => ({ text: '两段提醒' }));
    const { scheduler, deliver, db } = setup(true, {}, { generateReply });
    seedFollowup(db, 'reminder', NOW);
    deliver.mockResolvedValueOnce({ ...receipt(false, SCOPE), deliveryUnknown: true });
    await scheduler.tick(NOW);
    await scheduler.tick(NOW + 5 * MINUTE);
    expect(generateReply).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT status FROM effect_outbox').pluck().get()).toBe('delivery_unknown');
    expect(db.prepare("SELECT count(*) FROM atoms WHERE kind='utterance'").pluck().get()).toBe(0);
  });

  it('补写提醒账本时沿用原批次，保留首次投递正文', async () => {
    let now = NOW;
    const generateReply = vi.fn().mockReturnValueOnce({ text: '首次正文 A' }).mockReturnValue({ text: '重新生成 B' });
    const { scheduler, deliver, db } = setup(true, {}, { generateReply, now: () => now });
    seedFollowup(db, 'original', NOW);
    db.exec("CREATE TRIGGER simulate_write_failure BEFORE INSERT ON atoms WHEN NEW.kind='utterance' BEGIN SELECT RAISE(ABORT,'unavailable'); END");
    await scheduler.tick(now);
    expect(deliver.mock.calls[0]?.[0].content.text).toBe('首次正文 A');
    expect(db.prepare('SELECT status FROM effect_outbox').pluck().get()).toBe('delivered');
    db.exec('DROP TRIGGER simulate_write_failure');
    now += MINUTE;
    seedFollowup(db, 'new-reminder', now);
    await scheduler.tick(now);
    const ledgerTexts = db.prepare("SELECT content FROM atoms WHERE kind='utterance'").pluck().all();
    const sentTexts = deliver.mock.calls.map(([request]) => request.content.text);
    expect(sentTexts).toEqual(['首次正文 A', '重新生成 B']);
    expect(ledgerTexts.sort()).toEqual([...sentTexts].sort());
    expect(db.prepare(`SELECT content FROM atoms WHERE id=(SELECT atom_id FROM effect_outbox WHERE idempotency_key=
      (SELECT json_extract(directive_json, '$.deliveryKey') FROM atoms WHERE id='original'))`).pluck().get()).toBe('首次正文 A');
    expect(db.prepare("SELECT json_extract(directive_json, '$.status') FROM atoms WHERE id='original'").pluck().get()).toBe('acked');
  });

  it('主动回复命中出站敏感词时发送脱敏文案，并记录 blocked pulse trace', async () => {
    const { db, deliver, scheduler } = setup(
      true,
      { followUp: { enabled: true, minSilenceMinutes: 0 } },
      {
        generateReply: () => ({ text: '这是机密项目内容' }),
        getOutboundSafety: () => ({
          blockedWords: ['机密'],
          replyText: '已脱敏',
          alsoUseInResponse: true,
        }),
      },
    );
    seedFollowup(db, 'blocked-followup', NOW);

    expect((await scheduler.tick(NOW)).enqueued).toBe(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]?.[0].content).toMatchObject({ text: '已脱敏' });

    const trace = db.prepare(
      "SELECT outcome, error, gate_decisions, parameters_json FROM turn_traces WHERE route = 'pulse'",
    ).get() as {
      outcome: string;
      error: string | null;
      gate_decisions: string;
      parameters_json: string;
    };
    expect(trace.outcome).toBe('blocked');
    expect(trace.error).toBeNull();
    expect(JSON.parse(trace.gate_decisions)).toEqual([
      { node: 'safety_gate', allowed: false, reason: 'blocked_words' },
    ]);
    expect(JSON.parse(trace.parameters_json)).toMatchObject({
      motive: 'follow_up',
      targetScope: SCOPE,
      result: 'blocked',
    });
  });

  it('alsoUseInResponse 关闭时跳过出站词审；生成失败仍写 failed pulse trace', async () => {
    const bypassed = setup(
      true,
      { followUp: { enabled: true, minSilenceMinutes: 0 } },
      {
        generateReply: () => ({ text: '这是机密项目内容' }),
        getOutboundSafety: () => ({
          blockedWords: ['机密'],
          replyText: '已脱敏',
          alsoUseInResponse: false,
        }),
      },
    );
    seedFollowup(bypassed.db, 'not-reviewed', NOW);
    await bypassed.scheduler.tick(NOW);
    expect(bypassed.deliver.mock.calls[0]?.[0].content).toMatchObject({ text: '这是机密项目内容' });
    expect(
      (bypassed.db.prepare("SELECT outcome FROM turn_traces WHERE route = 'pulse'").pluck().get() as string),
    ).toBe('committed');

    const failed = setup(
      true,
      { followUp: { enabled: true, minSilenceMinutes: 0 } },
      {
        generateReply: () => {
          throw new Error('generator down');
        },
      },
    );
    seedFollowup(failed.db, 'failed-followup', NOW);
    expect((await failed.scheduler.tick(NOW)).enqueued).toBe(1);
    expect(failed.deliver).not.toHaveBeenCalled();
    const trace = failed.db.prepare(
      "SELECT outcome, error, parameters_json FROM turn_traces WHERE route = 'pulse'",
    ).get() as { outcome: string; error: string; parameters_json: string };
    expect(trace).toMatchObject({ outcome: 'failed', error: 'generator down' });
    expect(JSON.parse(trace.parameters_json)).toMatchObject({
      result: 'failed',
      error: 'generator down',
    });
  });

  it('原生扫描用 Unanswered Question 触发完整动作，并写入 action_tier', async () => {
    const { db, scheduler } = setup(true, {
      unansweredQuestion: { enabled: true, minSilenceSec: 0, boost: 0.5 },
      followUp: { enabled: false },
    });
    seedAtom(db, {
      id: 'human-question',
      content: '今晚有人一起打本吗？',
      scopeKey: SCOPE,
      authorId: 'u1',
      createdAt: NOW - 120 * MINUTE,
    });
    const result = await scheduler.tick(NOW);
    expect(result.enqueued).toBe(1);
    expect(result.plans[0]).toMatchObject({
      scopeKey: SCOPE,
      motive: 'unanswered_question',
      tier: 'full_text',
    });
    const row = db.prepare(
      "SELECT action_tier, status FROM proactive_feedback WHERE scope_key = ? AND action_tier != 'react'",
    ).get(SCOPE) as { action_tier: string; status: string };
    expect(row).toMatchObject({ action_tier: 'full_text', status: 'sent' });
  });

  it('无信号时根本不调用 Judge；Judge 拒绝时静默不投递', async () => {
    const judge = vi.fn(async () => ({
      worth_speaking: { kind: 'boolean' as const, probability: 0.9 },
    }));
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const { actor, submitted } = immediateActor();
    const deliver = vi.fn(async (request: DeliveryRequest) => receipt(true, request.scopeKey));
    const effects = createEffectDispatcher({
      db,
      platform: { deliver } as unknown as Pick<PlatformManager, 'deliver'>,
      now: () => NOW,
    });
    const scheduler = createProactiveScheduler({
      db,
      actor,
      effects,
      config: config({ judge: { enabled: true, mode: 'worth' }, followUp: { enabled: false } }),
      now: () => NOW,
      llm: judgeLlm(judge),
      generateReply: () => ({ text: '不该出现' }),
    });
    expect((await scheduler.tick(NOW)).enqueued).toBe(0);
    expect(judge).not.toHaveBeenCalled();

    seedAtom(db, {
      id: 'judge-human',
      content: '周末去爬山吗？',
      scopeKey: SCOPE,
      authorId: 'u1',
      createdAt: NOW - 120 * MINUTE,
    });
    const rejected = createProactiveScheduler({
      db,
      actor,
      effects,
      config: config({
        judge: { enabled: true, mode: 'worth' },
        unansweredQuestion: { enabled: true, minSilenceSec: 0 },
        followUp: { enabled: false },
      }),
      now: () => NOW,
      llm: judgeLlm(vi.fn(async () => ({
        worth_speaking: { kind: 'boolean' as const, probability: 0.2 },
      }))),
      generateReply: () => ({ text: '不该出现' }),
    });
    expect((await rejected.tick(NOW)).enqueued).toBe(0);
    expect(submitted).toHaveLength(0);
  });

  it('拒绝旧主动策略，不能读取或覆盖原值', () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    db.prepare(
      'INSERT OR REPLACE INTO proactive_config (scope_key, config_json, updated_at) VALUES (?, ?, ?)',
    ).run(SCOPE, JSON.stringify({
      enabled: true,
      allowedScopes: [SCOPE],
      mode: 'decision',
      minValueScore: 0,
      motivations: { chime_in: true },
    }), NOW);
    const store = createProactiveConfigStore(db);
    const original = db.serialize();
    expect(() => store.get(SCOPE)).toThrow(/unsupported/);
    expect(() => store.set(SCOPE, config())).toThrow(/unsupported/);
    expect(db.serialize().equals(original)).toBe(true);
  });

  it('低接话率仍按现行规则 fail-closed', async () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const insert = db.prepare(
      `INSERT INTO proactive_feedback (impulse_id, scope_key, status, action_tier, value_multiplier, delivered_at)
       VALUES (?, ?, 'ignored', 'text', 1, ?)`,
    );
    for (let index = 0; index < 10; index += 1) insert.run(`ignored-${index}`, SCOPE, NOW - 10 * MINUTE);
    const { actor } = immediateActor();
    const scheduler = createProactiveScheduler({
      db,
      actor,
      config: config({ allowedScopes: [SCOPE] }),
      now: () => NOW,
      generateReply: () => ({ text: '不该出现' }),
    });
    seedAtom(db, {
      id: 'low-rate-human',
      content: '有人知道吗？',
      scopeKey: SCOPE,
      authorId: 'u1',
      createdAt: NOW - 120 * MINUTE,
    });
    const result = await scheduler.tick(NOW);
    expect(result.enqueued).toBe(0);
    expect(result.plans).toHaveLength(0);
  });
});
