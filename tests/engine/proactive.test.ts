import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from 'better-sqlite3';
import type {
  ActorJob,
  ActorRunner,
  ActorScheduler,
  DeliveryReceipt,
  DeliveryRequest,
  Endpoint,
  KernelEffect,
  PlatformManager,
  ProactiveConfig,
  ProactivePolicyContext,
  ScopeKey,
} from '../../src/contracts.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { evaluateProactivePolicy, resolveProactiveTimeZone } from '../../src/engine/proactive/policy.ts';
import { createProactiveFeedback } from '../../src/engine/proactive/feedback.ts';
import {
  DEFAULT_PROACTIVE_RETRY_DELAYS_MS,
  createProactiveScheduler,
  nextProactiveRetryDelay,
} from '../../src/engine/proactive/scheduler.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const MINUTE = 60_000;
const SCOPE = 'qq:group:100' as ScopeKey;
const WEB_SCOPE = 'web:group:200' as ScopeKey;

const baseConfig: ProactiveConfig = {
  enabled: true,
  allowedScopes: [SCOPE, WEB_SCOPE],
  mode: 'local',
  minValueScore: 0,
};

function context(overrides: Partial<ProactivePolicyContext> = {}): ProactivePolicyContext {
  return {
    scopeKey: SCOPE,
    now: NOW,
    kind: 'chime_in',
    lastHumanAt: NOW - 60 * MINUTE,
    lastBotAt: NOW - 60 * MINUTE,
    unansweredCount: 0,
    sentLastHour: 0,
    sentLast24h: 0,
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

function receipt(ok: boolean, scopeKey: ScopeKey): DeliveryReceipt {
  return {
    ok,
    adapterId: 'onebot',
    endpoint: 'onebot:group:100' as Endpoint,
    scopeKey,
    degraded: [],
    latencyMs: 1,
    ...(ok ? {} : { error: 'delivery failed' }),
  };
}

describe('PROACT-01 跟进调度器', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(deliverOk = true) {
    const db = openLedgerDb();
    cleanups.push(() => {
      db.close();
    });
    const deliver = vi.fn(async (request: DeliveryRequest) => receipt(deliverOk, request.scopeKey));
    const platform = { deliver } as unknown as Pick<PlatformManager, 'deliver'>;
    const effects = createEffectDispatcher({ db, platform, now: () => NOW });
    const feedback = createProactiveFeedback({ db, now: () => NOW, windowMs: 30 * MINUTE });
    const { actor, submitted } = immediateActor();
    const scheduler = createProactiveScheduler({
      db,
      actor,
      effects,
      feedback,
      config: baseConfig,
      now: () => NOW,
      generateReply: () => ({ text: '主动问候' }),
      retryDelaysMs: DEFAULT_PROACTIVE_RETRY_DELAYS_MS,
    });
    return { db, deliver, effects, feedback, scheduler, submitted };
  }

  it('PROACT-01: 合并同会话同 tick 多条到期 followup 为一条 Impulse', async () => {
    const { db, scheduler, submitted } = setup();
    seedFollowup(db, 'f1', NOW - 1000);
    seedFollowup(db, 'f2', NOW - 500);

    const result = await scheduler.tick(NOW);
    expect(result.due).toBe(2);
    expect(result.enqueued).toBe(1);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.scopeKey).toBe(SCOPE);
    expect(submitted[0]?.impulse.kind).toBe('proactive');
    expect(submitted[0]?.impulse.directiveAtomIds).toEqual(
      expect.arrayContaining(['f1', 'f2']),
    );
  });

  it('PROACT-01: 不同 scope 分别入队，未到期/已 ack 不投递', async () => {
    const { db, scheduler, submitted } = setup();
    seedFollowup(db, 'qq-1', NOW - 1000, SCOPE);
    seedFollowup(db, 'web-1', NOW - 1000, WEB_SCOPE);
    seedFollowup(db, 'future', NOW + 1000, SCOPE);
    seedFollowup(db, 'acked', NOW - 1000, SCOPE, 'acked');

    const result = await scheduler.tick(NOW);
    expect(result.due).toBe(2);
    expect(result.enqueued).toBe(2);
    expect(submitted.map((job) => job.scopeKey).sort()).toEqual([SCOPE, WEB_SCOPE].sort());
    for (const job of submitted) {
      expect(job.impulse.directiveAtomIds).not.toContain('future');
      expect(job.impulse.directiveAtomIds).not.toContain('acked');
    }
  });

  it('PROACT-01: scheduleFollowup 创建 Directive(followup) 原子', async () => {
    const { db, scheduler } = setup();
    const atomId = scheduler.scheduleFollowup({
      scopeKey: SCOPE,
      visibility: 'group_shared',
      dueAt: NOW + MINUTE,
      reason: '稍后跟进',
    });
    const row = db.prepare('SELECT kind, directive_json FROM atoms WHERE id = ?').get(atomId) as {
      kind: string;
      directive_json: string;
    };
    expect(row.kind).toBe('directive');
    expect(JSON.parse(row.directive_json)).toMatchObject({
      kind: 'followup',
      status: 'pending',
      reason: '稍后跟进',
    });
  });

  it('PROACT-03: qq/web 全平台投递，receipt.ok 才落回复原子并 ack 跟进', async () => {
    const { db, deliver, scheduler } = setup(true);
    seedFollowup(db, 'qq-follow', NOW - 1000, SCOPE);
    seedFollowup(db, 'web-follow', NOW - 1000, WEB_SCOPE);

    await scheduler.tick(NOW);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(
      db.prepare("SELECT scope_key FROM atoms WHERE content = '主动问候' ORDER BY scope_key").all(),
    ).toEqual([{ scope_key: SCOPE }, { scope_key: WEB_SCOPE }]);
    const directives = db
      .prepare("SELECT id, directive_json FROM atoms WHERE kind = 'directive'")
      .all() as Array<{ id: string; directive_json: string }>;
    for (const directive of directives) {
      expect(JSON.parse(directive.directive_json)).toMatchObject({ status: 'acked' });
    }
  });

  it('PROACT-03: 投递失败不落 atoms、不 ack，按 1m/5m/15m/30m 退避', async () => {
    const { db, scheduler } = setup(false);
    seedFollowup(db, 'failed-follow', NOW, SCOPE);
    await scheduler.tick(NOW);

    expect(
      db.prepare("SELECT COUNT(*) AS c FROM atoms WHERE content = '主动问候'").get(),
    ).toMatchObject({ c: 0 });
    const directive = JSON.parse(
      (db.prepare("SELECT directive_json FROM atoms WHERE id = 'failed-follow'").pluck().get() as string),
    ) as { status: string; dueAt: number; attempts: number };
    expect(directive.status).toBe('pending');
    expect(directive.attempts).toBe(1);
    expect(directive.dueAt).toBe(NOW + 60_000);

    expect([0, 1, 2, 3, 4].map((attempt) => nextProactiveRetryDelay(attempt))).toEqual([
      60_000,
      5 * 60_000,
      15 * 60_000,
      30 * 60_000,
      30 * 60_000,
    ]);
  });
});

describe('PROACT-02 主动门控与价值模型', () => {
  it('PROACT-02: proactive_config 按 scope 持久化并驱动门控', () => {
    const db = openLedgerDb();
    db.prepare(
      'INSERT OR REPLACE INTO proactive_config (scope_key, config_json, updated_at) VALUES (?, ?, ?)',
    ).run(SCOPE, JSON.stringify(baseConfig), NOW);
    const raw = db.prepare('SELECT config_json FROM proactive_config WHERE scope_key = ?').pluck().get(SCOPE) as string;
    const config = JSON.parse(raw) as ProactiveConfig;
    expect(config).toMatchObject({ enabled: true, allowedScopes: [SCOPE, WEB_SCOPE] });
    expect(evaluateProactivePolicy(config, context()).allow).toBe(true);
    db.close();
  });

  it('PROACT-02: 白名单为空即全关，enabled=false/scope 不匹配均拒绝', () => {
    const emptyWhitelist = evaluateProactivePolicy(
      { ...baseConfig, allowedScopes: [] },
      context(),
    );
    expect(emptyWhitelist.allow).toBe(false);
    expect(emptyWhitelist.reasons.join(' ')).toMatch(/whitelist|白名单|disabled/i);

    const disabled = evaluateProactivePolicy({ ...baseConfig, enabled: false }, context());
    expect(disabled.allow).toBe(false);

    const otherScope = evaluateProactivePolicy(baseConfig, context({ scopeKey: 'qq:group:999' as ScopeKey }));
    expect(otherScope.allow).toBe(false);
  });

  it('PROACT-02: quietHours 跨零点且按时区读取', () => {
    const quietConfig: ProactiveConfig = {
      ...baseConfig,
      quietHours: { start: '23:00', end: '07:00', timezone: 'Asia/Shanghai' },
    };
    const atShanghai23 = evaluateProactivePolicy(
      quietConfig,
      context({ now: Date.UTC(2026, 0, 1, 15, 0, 0) }),
    );
    expect(atShanghai23.allow).toBe(false);
    expect(atShanghai23.reasons.join(' ')).toMatch(/quiet|安静/i);

    const shanghaiNoon = Date.UTC(2026, 0, 1, 4, 0, 0);
    const atShanghai12 = evaluateProactivePolicy(
      quietConfig,
      context({
        now: shanghaiNoon,
        lastHumanAt: shanghaiNoon - 60 * MINUTE,
        lastBotAt: shanghaiNoon - 60 * MINUTE,
      }),
    );
    expect(atShanghai12.allow).toBe(true);
  });

  it('PROACT-02b: 未配置时区时按系统时区判定安静时段，不再硬兜底 UTC', () => {
    const systemTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    // 纯函数语义：quietHours.timezone > config.timezone > 系统时区
    expect(resolveProactiveTimeZone()).toBe(systemTz);
    expect(resolveProactiveTimeZone({ timezone: 'Asia/Tokyo' }, { timezone: 'UTC' })).toBe('Asia/Tokyo');
    expect(resolveProactiveTimeZone({}, { timezone: 'Europe/London' })).toBe('Europe/London');
    // 空白时区按"未配置"处理：空串交给 Intl 会抛 RangeError，进而静默按 UTC 计算
    expect(resolveProactiveTimeZone({ timezone: '   ' }, { timezone: 'America/New_York' })).toBe('America/New_York');
    // 本机时区不是 UTC 时，"不硬兜底 UTC" 必须可观测
    if (systemTz !== 'UTC') expect(resolveProactiveTimeZone()).not.toBe('UTC');

    const quietConfig: ProactiveConfig = {
      ...baseConfig,
      quietHours: { start: '23:00', end: '08:00' },
      minSilenceMinutes: 0,
    };
    // 用本地时间构造时刻：不管宿主时区是哪个，本地 23:30 必须命中安静时段（旧实现硬按 UTC 会时好时坏）
    const followUpAt = (now: number) =>
      context({ now, kind: 'follow_up', lastHumanAt: now - 60 * MINUTE, lastBotAt: now - 60 * MINUTE });
    const lateNight = new Date(2026, 0, 15, 23, 30, 0, 0).getTime();
    const quiet = evaluateProactivePolicy(quietConfig, followUpAt(lateNight));
    expect(quiet.allow).toBe(false);
    expect(quiet.reasons.join(' ')).toMatch(/quiet|安静/i);

    // 本地正午必须放行：证明不是"永远拒绝"式的假绿
    const noon = new Date(2026, 0, 15, 12, 0, 0, 0).getTime();
    expect(evaluateProactivePolicy(quietConfig, followUpAt(noon)).allow).toBe(true);
  });

  it('PROACT-02: suppressedUntil/maxUnanswered/cooldown/小时与24h配额', () => {
    expect(
      evaluateProactivePolicy({ ...baseConfig, suppressedUntil: NOW + MINUTE }, context()).allow,
    ).toBe(false);
    expect(
      evaluateProactivePolicy({ ...baseConfig, maxUnanswered: 2 }, context({ unansweredCount: 2 })).allow,
    ).toBe(false);
    expect(
      evaluateProactivePolicy({ ...baseConfig, cooldownMinutes: 30 }, context({ lastBotAt: NOW - 10 * MINUTE })).allow,
    ).toBe(false);
    expect(
      evaluateProactivePolicy({ ...baseConfig, hourlyQuota: 2 }, context({ sentLastHour: 2 })).allow,
    ).toBe(false);
    expect(
      evaluateProactivePolicy({ ...baseConfig, dailyQuota: 5 }, context({ sentLast24h: 5 })).allow,
    ).toBe(false);
  });

  it('PROACT-02: follow_up 放宽 minSilence/askCooldown，门控失败绝不降级为 chime_in', () => {
    const config: ProactiveConfig = {
      ...baseConfig,
      minSilenceMinutes: 60,
      askCooldownMinutes: 30,
      followUp: { minSilenceMinutes: 5, askCooldownMinutes: 5 },
    };
    const followUp = evaluateProactivePolicy(
      config,
      context({ kind: 'follow_up', lastHumanAt: NOW - 10 * MINUTE, lastBotAt: NOW - 10 * MINUTE }),
    );
    expect(followUp.allow).toBe(true);
    expect(followUp.kind).toBe('follow_up');

    const chimeIn = evaluateProactivePolicy(
      config,
      context({ kind: 'chime_in', lastHumanAt: NOW - 10 * MINUTE, lastBotAt: NOW - 10 * MINUTE }),
    );
    expect(chimeIn.allow).toBe(true);
    expect(chimeIn.kind).toBe('chime_in');

    const failedFollowUp = evaluateProactivePolicy(
      config,
      context({ kind: 'follow_up', lastHumanAt: NOW - 10 * MINUTE, lastBotAt: NOW - 2 * MINUTE }),
    );
    expect(failedFollowUp.allow).toBe(false);
    expect(failedFollowUp.kind).toBe('follow_up');
    expect(failedFollowUp.kind).not.toBe('chime_in');
  });

  it('PROACT-02: valueScore 严格公式（willingness/静默/未提问/热聊/streak/接话率）与 reasons', () => {
    const decision = evaluateProactivePolicy(
      {
        ...baseConfig,
        minValueScore: 0.5,
        minSilenceMinutes: 30,
      },
      context({
        kind: 'follow_up',
        lastHumanAt: NOW - 60 * MINUTE,
        hasUnansweredQuestion: true,
        willingness: 100,
        hotChatMessagesLast30m: 0,
        streak: 0,
        replyRate: 0.5,
      }),
    );
    expect(decision.allow).toBe(true);
    expect(decision.valueScore).toBeCloseTo(0.742, 3);
    expect(decision.reasons).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/follow_up_due/),
        expect.stringMatching(/willingness/),
        expect.stringMatching(/silence/),
        expect.stringMatching(/unanswered/),
        expect.stringMatching(/hot_chat/),
        expect.stringMatching(/streak/),
        expect.stringMatching(/reply_rate/),
      ]),
    );
  });

  it('PROACT-02: watch 模式直接短路永不发言', () => {
    const decision = evaluateProactivePolicy(
      { ...baseConfig, mode: 'watch' },
      context({
        kind: 'watch',
        willingness: 100,
        hasUnansweredQuestion: true,
        lastHumanAt: NOW - 600 * MINUTE,
      }),
    );
    expect(decision.allow).toBe(false);
    expect(decision.reasons.join(' ')).toMatch(/watch/i);
    expect(decision.valueScore).toBe(0);
  });

  it('PROACT-02: 热聊刷屏降分拦截', () => {
    const decision = evaluateProactivePolicy(
      { ...baseConfig, minValueScore: 0.5, minSilenceMinutes: 30 },
      context({
        willingness: 100,
        lastHumanAt: NOW - 60 * MINUTE,
        hotChatMessagesLast30m: 4,
        hasUnansweredQuestion: false,
        streak: 0,
      }),
    );
    expect(decision.allow).toBe(false);
    expect(decision.valueScore).toBeCloseTo(0.292, 3);
    expect(decision.reasons.join(' ')).toMatch(/hot_chat/);
  });

  it('PROACT-02: 连发 streak 惩罚', () => {
    const decision = evaluateProactivePolicy(
      { ...baseConfig, minValueScore: 0.5, minSilenceMinutes: 30 },
      context({
        willingness: 100,
        lastHumanAt: NOW - 60 * MINUTE,
        hotChatMessagesLast30m: 0,
        hasUnansweredQuestion: false,
        streak: 3,
      }),
    );
    expect(decision.allow).toBe(false);
    expect(decision.valueScore).toBeCloseTo(0.192, 3);
    expect(decision.reasons.join(' ')).toMatch(/streak/);
  });

  it('PROACT-02: initiate 长静默破冰，chime_in 超阈值必须改走 initiate', () => {
    const config = { ...baseConfig, minValueScore: 0.5, minSilenceMinutes: 30 };
    const initiate = evaluateProactivePolicy(
      config,
      context({
        kind: 'initiate',
        willingness: 100,
        lastHumanAt: NOW - 130 * MINUTE,
        lastBotAt: NOW - 130 * MINUTE,
        hasUnansweredQuestion: false,
        hotChatMessagesLast30m: 0,
        streak: 0,
      }),
    );
    expect(initiate.allow).toBe(true);
    expect(initiate.kind).toBe('initiate');
    expect(initiate.valueScore).toBeCloseTo(0.589, 3);
    expect(initiate.reasons.join(' ')).toMatch(/initiate|silence/i);

    const mislabeledChimeIn = evaluateProactivePolicy(
      config,
      context({
        kind: 'chime_in',
        willingness: 100,
        lastHumanAt: NOW - 130 * MINUTE,
        lastBotAt: NOW - 130 * MINUTE,
      }),
    );
    expect(mislabeledChimeIn.allow).toBe(false);
    expect(mislabeledChimeIn.reasons.join(' ')).toMatch(/initiate|silence/i);
  });

  it('PROACT-02: llm 模式缺 why_now/topic_source 弃用，齐备后按严格公式计分', () => {
    const llmConfig: ProactiveConfig = { ...baseConfig, mode: 'llm', minValueScore: 0.5 };
    const missing = evaluateProactivePolicy(
      llmConfig,
      context({ llm: { valueScore: 0.9 } }),
    );
    expect(missing.allow).toBe(false);
    expect(missing.reasons.join(' ')).toMatch(/why_now|topic_source|弃用/i);

    const complete = evaluateProactivePolicy(
      llmConfig,
      context({
        willingness: 100,
        lastHumanAt: NOW - 60 * MINUTE,
        hasUnansweredQuestion: true,
        llm: {
          whyNow: '群里刚聊到这件事',
          topicSource: '最近 10 分钟群聊',
          valueScore: 0.83,
          reasons: ['llm_topic_interest'],
        },
      }),
    );
    expect(complete.allow).toBe(true);
    expect(complete.valueScore).toBeCloseTo(0.742, 3);
    expect(complete.reasons).toContain('llm_topic_interest');
  });

  it('PROACT-02: decision 模式 risk >= 2.5 一票否决', () => {
    const decisionConfig: ProactiveConfig = { ...baseConfig, mode: 'decision' };
    const vetoed = evaluateProactivePolicy(
      decisionConfig,
      context({ decision: { approved: true, risk: 2.5, reasons: ['risky'] } }),
    );
    expect(vetoed.allow).toBe(false);
    expect(vetoed.reasons.join(' ')).toMatch(/risk|risk>=2.5/i);

    const allowed = evaluateProactivePolicy(
      decisionConfig,
      context({ decision: { approved: true, risk: 1.2, reasons: ['safe'] } }),
    );
    expect(allowed.allow).toBe(true);
  });
});

describe('PROACT-03 反馈闭环', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  it('PROACT-03: 30 分钟反馈窗内 replied，超时扫为 ignored 并回喂乘子', () => {
    const db = openLedgerDb();
    cleanups.push(() => {
      db.close();
    });
    const feedback = createProactiveFeedback({ db, now: () => NOW, windowMs: 30 * MINUTE });

    const first = feedback.recordDelivery({ impulseId: 'p1', scopeKey: SCOPE, deliveredAt: NOW });
    expect(first.status).toBe('sent');
    expect(feedback.recordHumanReply(SCOPE, NOW + 5 * MINUTE)).toBe(1);
    expect(feedback.valueMultiplier(SCOPE)).toBeGreaterThan(1);

    feedback.recordDelivery({ impulseId: 'p2', scopeKey: SCOPE, deliveredAt: NOW + 10 * MINUTE });
    expect(feedback.sweep(NOW + 45 * MINUTE)).toBe(1);
    expect(feedback.list(SCOPE).map((item) => item.status).sort()).toEqual(['ignored', 'replied']);
    expect(feedback.valueMultiplier(SCOPE)).toBeLessThan(1);

    // 重复 sweep 幂等
    expect(feedback.sweep(NOW + 60 * MINUTE)).toBe(0);
  });
  it('PROACT-02: 低意愿/低接话率门控与“有未答问题可接话”边界', () => {
    expect(
      evaluateProactivePolicy(baseConfig, context({ kind: 'chime_in', willingness: 10 })).reasons.join(' '),
    ).toMatch(/willingness_too_low/);
    expect(
      evaluateProactivePolicy(baseConfig, context({ kind: 'chime_in', replyRate: 0 })).reasons.join(' '),
    ).toMatch(/reply_rate_too_low/);
    expect(
      evaluateProactivePolicy(
        { ...baseConfig, maxUnanswered: 2 },
        context({ kind: 'initiate', streak: 2, lastHumanAt: NOW - 200 * MINUTE }),
      ).allow,
    ).toBe(false);

    // 有未回答提问时长静默仍可 chime_in（回答比重新起话题更有价值）。
    const answerPending = evaluateProactivePolicy(
      { ...baseConfig, minValueScore: 0 },
      context({
        kind: 'chime_in',
        lastHumanAt: NOW - 130 * MINUTE,
        lastBotAt: NOW - 300 * MINUTE,
        hasUnansweredQuestion: true,
        willingness: 50,
        replyRate: 0.5,
      }),
    );
    expect(answerPending.allow).toBe(true);
    expect(answerPending.kind).toBe('chime_in');
    expect(answerPending.reasons.join(' ')).toMatch(/未回答的问题/);
    expect(answerPending.reasons.join(' ')).toMatch(/价值评分/);
  });

  it('PROACT-03: 原生主动扫描按静默与未答问题生成 chime_in/initiate 计划', async () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const { actor, submitted } = immediateActor();
    const scheduler = createProactiveScheduler({
      db,
      actor,
      config: { ...baseConfig, allowedScopes: [SCOPE] },
      nativeInitiatives: true,
      nativeContext: { willingness: 50, replyRate: 0.5 },
      nativeCooldownMs: 0,
      now: () => NOW,
    });
    seedAtom(db, {
      id: 'native-human-question',
      content: '今晚有人一起打本吗？',
      scopeKey: SCOPE,
      authorId: 'u1',
      createdAt: NOW - 120 * MINUTE,
    });

    const result = await scheduler.tick(NOW);
    expect(result.enqueued).toBe(1);
    expect(result.plans).toHaveLength(1);
    expect(result.plans[0]).toMatchObject({ scopeKey: SCOPE, motive: 'chime_in' });
    expect(result.plans[0]!.reasons.join(' ')).toMatch(/未回答的问题/);
    expect(result.plans[0]!.reasons.join(' ')).toMatch(/价值评分/);
    expect(submitted).toHaveLength(1);
  });

  it('P5.2: 原生主动冷却从 proactive_feedback 恢复，重启后不会立刻重复开口', async () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const { actor } = immediateActor();
    db.prepare(
      `INSERT INTO proactive_feedback (impulse_id, scope_key, status, value_multiplier, delivered_at)
       VALUES ('previous-native', ?, 'sent', 1, ?)`,
    ).run(SCOPE, NOW);
    seedAtom(db, {
      id: 'restart-human',
      content: '有人在吗？',
      scopeKey: SCOPE,
      authorId: 'u1',
      createdAt: NOW - 120 * MINUTE,
    });
    const scheduler = createProactiveScheduler({
      db,
      actor,
      config: { ...baseConfig, allowedScopes: [SCOPE] },
      nativeInitiatives: true,
      nativeContext: { willingness: 50, replyRate: 0.5 },
      nativeCooldownMs: 30 * MINUTE,
      now: () => NOW + 2 * MINUTE,
    });

    const result = await scheduler.tick(NOW + 2 * MINUTE);
    expect(result.enqueued).toBe(0);
    expect(result.plans).toHaveLength(0);
  });


  it('PROACT-04: decision 模式先本地门控，再用 judge 评估开口价值与打扰风险', async () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const { actor, submitted } = immediateActor();
    let calls = 0;
    const scheduler = createProactiveScheduler({
      db,
      actor,
      config: { ...baseConfig, mode: 'decision' },
      nativeInitiatives: true,
      nativeContext: { willingness: 50, replyRate: 0.5 },
      nativeCooldownMs: 0,
      now: () => NOW,
      llm: {
        judge: async () => {
          calls += 1;
          return {
            worth_speaking: { kind: 'boolean', probability: 0.9 },
            disturb_risk: { kind: 'score', score: 2, confidence: 0.8 },
          };
        },
      } as never,
    });
    seedAtom(db, {
      id: 'decision-human',
      content: '有人知道这个怎么配置吗？',
      scopeKey: SCOPE,
      authorId: 'u1',
      createdAt: NOW - 120 * MINUTE,
    });

    const result = await scheduler.tick(NOW);
    expect(calls).toBe(1);
    expect(result.enqueued).toBe(1);
    expect(result.plans[0]?.motive).toBe('chime_in');
    expect(result.plans[0]?.reasons.join(' ')).toMatch(/risk:2/);
    expect(submitted).toHaveLength(1);
  });

  it('PROACT-05: decision 风险 ≥ 2.5 触发 veto，不投递也不重试', async () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const { actor, submitted } = immediateActor();
    const scheduler = createProactiveScheduler({
      db,
      actor,
      config: { ...baseConfig, mode: 'decision' },
      nativeInitiatives: true,
      nativeContext: { willingness: 50, replyRate: 0.5 },
      nativeCooldownMs: 0,
      now: () => NOW,
      llm: {
        judge: async () => ({
          worth_speaking: { kind: 'boolean', probability: 0.9 },
          disturb_risk: { kind: 'score', score: 4, confidence: 0.9 },
        }),
      } as never,
    });
    seedAtom(db, {
      id: 'risky-human',
      content: '有人在吗？',
      scopeKey: SCOPE,
      authorId: 'u1',
      createdAt: NOW - 120 * MINUTE,
    });

    const result = await scheduler.tick(NOW);
    expect(result.enqueued).toBe(0);
    expect(result.plans).toHaveLength(0);
    expect(submitted).toHaveLength(0);
  });

  it('PROACT-06: llm 模式把 whyNow / topicSource 写入决策上下文', async () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const { actor, submitted } = immediateActor();
    const scheduler = createProactiveScheduler({
      db,
      actor,
      config: { ...baseConfig, mode: 'llm' },
      nativeInitiatives: true,
      nativeContext: { willingness: 50, replyRate: 0.5 },
      nativeCooldownMs: 0,
      now: () => NOW,
      llm: {
        judge: async () => ({
          worth_speaking: { kind: 'boolean', probability: 0.88 },
          why_now: { kind: 'choice', choice: 'unanswered_question', confidence: 0.9 },
          topic_source: { kind: 'choice', choice: 'last_human_message', confidence: 0.8 },
        }),
      } as never,
    });
    seedAtom(db, {
      id: 'llm-human',
      content: '周末有人一起去爬山吗？',
      scopeKey: SCOPE,
      authorId: 'u1',
      createdAt: NOW - 130 * MINUTE,
    });

    const result = await scheduler.tick(NOW);
    expect(result.enqueued).toBe(1);
    expect(result.plans[0]?.reasons.join(' ')).toMatch(/why:unanswered_question/);
    expect(submitted).toHaveLength(1);
  });

  it('PROACT-07: judge 失败/超时静默跳过；本地硬门控失败时根本不调用 judge', async () => {
    for (const [label, judge, motivations] of [
      ['throws', async () => { throw new Error('judge down'); }, undefined],
      ['timeout', async () => new Promise(() => {}), undefined],
      ['local-veto', async () => { throw new Error('should not be called'); }, { chime_in: false }],
    ] as const) {
      const db = openLedgerDb();
      cleanups.push(() => db.close());
      const { actor, submitted } = immediateActor();
      let calls = 0;
      const scheduler = createProactiveScheduler({
        db,
        actor,
        config: { ...baseConfig, mode: 'decision', ...(motivations ? { motivations } : {}) },
        nativeInitiatives: true,
        nativeContext: { willingness: 50, replyRate: 0.5 },
        nativeCooldownMs: 0,
        now: () => NOW,
        llm: { judge: async () => { calls += 1; return judge(); } } as never,
      });
      seedAtom(db, {
        id: `judge-${label}-human`,
        content: '这个报错怎么解决？',
        scopeKey: SCOPE,
        authorId: 'u1',
        createdAt: NOW - 120 * MINUTE,
      });
      const result = await scheduler.tick(NOW);
      expect(result.enqueued, label).toBe(0);
      expect(submitted, label).toHaveLength(0);
      if (label === 'local-veto') expect(calls, label).toBe(0);
      else expect(calls, label).toBeGreaterThan(0);
    }
  });
});
