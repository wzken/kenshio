import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from 'better-sqlite3';
import type {
  ActorJob,
  ActorRunner,
  ActorScheduler,
  DeliveryReceipt,
  DeliveryRequest,
  Endpoint,
  LlmService,
  OutboundMessage,
  PlatformManager,
  ProactiveConfig,
  ScopeKey,
} from '../../src/contracts.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { createProactiveFeedback } from '../../src/engine/proactive/feedback.ts';
import { createProactiveScheduler } from '../../src/engine/proactive/scheduler.ts';
import { createProactiveReplyGenerator } from '../../src/engine/proactive/reply.ts';
import { createPersonaResolver } from '../../src/engine/persona-resolve.ts';
import { createWorkingMemoryAssembler } from '../../src/ledger/working-memory.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

/**
 * 波次 3 · P1-5：主动调度 in-flight CAS、重试上限、僵尸回收、接话率驱动 valueScore，
 * 以及真实主动生成器与人格解析。
 */
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const MINUTE = 60_000;
const SCOPE = 'qq:group:100' as ScopeKey;

const config: ProactiveConfig = {
  enabled: true,
  allowedScopes: [SCOPE],
  mode: 'local',
  minValueScore: 0,
  minSilenceMinutes: 0,
  followUp: { minSilenceMinutes: 0 },
};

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

function directiveState(db: Database, id: string): { status?: string; attempts?: number; lastError?: string } {
  const row = db.prepare('SELECT directive_json FROM atoms WHERE id = ?').get(id) as { directive_json: string };
  return JSON.parse(row.directive_json) as { status?: string; attempts?: number; lastError?: string };
}

function gatedActor() {
  const submitted: ActorJob[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const actor = {
    submit: vi.fn(async (job: ActorJob, run: ActorRunner) => {
      submitted.push(job);
      await gate;
      await run({ signal: new AbortController().signal, jobs: [job] });
      return { ids: [job.id], status: 'completed' as const, startedAt: 0, finishedAt: 0 };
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

describe('W3-02 主动调度护栏', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(options: {
    actor?: ActorScheduler;
    deliverOk?: boolean;
    cfg?: ProactiveConfig;
    now?: () => number;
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
      config: options.cfg ?? config,
      now: options.now ?? (() => NOW),
      generateReply: () => ({ text: '主动问候' }),
      retryDelaysMs: [0],
    });
    return { db, deliver, feedback, scheduler };
  }

  it('W3-02: 同一 directive 并发两次 tick 只入队一次（CAS sending 生效）', async () => {
    const { actor, submitted, release } = gatedActor();
    const { db, scheduler } = setup({ actor });
    seedFollowup(db, 'fu-1', NOW);

    const first = scheduler.tick(NOW);
    const second = scheduler.tick(NOW);
    await Promise.resolve();
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(submitted).toHaveLength(1);
    expect([a.enqueued + b.enqueued]).toEqual([1]);
    expect(directiveState(db, 'fu-1').status).toBe('acked');
  });

  it('W3-02: 连续失败 5 次进入终态 failed，不再每 30 分钟重试', async () => {
    const { db, deliver, scheduler } = setup({ deliverOk: false });
    seedFollowup(db, 'fu-2', NOW);

    for (let i = 0; i < 5; i += 1) {
      await scheduler.tick(NOW + i);
      expect(directiveState(db, 'fu-2').attempts).toBe(i + 1);
    }
    expect(directiveState(db, 'fu-2').status).toBe('failed');
    expect(deliver).toHaveBeenCalledTimes(5);

    const after = await scheduler.tick(NOW + 10 * MINUTE);
    expect(after.due).toBe(0);
    expect(deliver).toHaveBeenCalledTimes(5);
  });

  it('W3-02: 僵尸 sending 在超时后被回收并重新入队', async () => {
    const { db, scheduler } = setup();
    seedFollowup(db, 'fu-3', NOW, 'sending');
    db.prepare('UPDATE atoms SET directive_json = ? WHERE id = ?').run(
      JSON.stringify({ kind: 'followup', dueAt: NOW, reason: '僵尸', status: 'sending', attempts: 0, sendingAt: NOW - 10 * MINUTE }),
      'fu-3',
    );

    const result = await scheduler.tick(NOW);
    expect(result.reclaimed).toBe(1);
    expect(result.enqueued).toBe(1);
    expect(directiveState(db, 'fu-3').status).toBe('acked');
  });

  it('W3-02: 接话率真实驱动 valueScore —— 低接话率被策略顺延，高接话率放行', async () => {
    const { db, scheduler } = setup({
      cfg: { ...config, minValueScore: 0.5 },
    });
    const insert = db.prepare(
      `INSERT INTO proactive_feedback (impulse_id, scope_key, status, value_multiplier, delivered_at)
       VALUES (?, ?, ?, 1, ?)`,
    );
    for (let i = 0; i < 10; i += 1) insert.run(`p-ignored-${i}`, SCOPE, 'ignored', NOW - 60 * MINUTE);
    seedFollowup(db, 'fu-4', NOW);

    const rejected = await scheduler.tick(NOW);
    expect(rejected.enqueued).toBe(0);
    expect(rejected.deferred).toBe(1);

    db.prepare("UPDATE proactive_feedback SET status = 'replied' WHERE scope_key = ?").run(SCOPE);
    db.prepare('UPDATE atoms SET directive_json = ? WHERE id = ?').run(
      JSON.stringify({ kind: 'followup', dueAt: NOW, reason: '接话率高', status: 'pending', attempts: 0 }),
      'fu-4',
    );
    const allowed = await scheduler.tick(NOW);
    expect(allowed.enqueued).toBe(1);
    expect(directiveState(db, 'fu-4').status).toBe('acked');
  });

  it('W3-02: 真人消息 30 分钟内记 replied，超时 sweep 记 ignored', () => {
    const { db, feedback } = setup();
    feedback.recordDelivery({ impulseId: 'a', scopeKey: SCOPE, deliveredAt: NOW });
    expect(feedback.recordHumanReply(SCOPE, NOW + 10 * MINUTE)).toBe(1);
    feedback.recordDelivery({ impulseId: 'b', scopeKey: SCOPE, deliveredAt: NOW + 20 * MINUTE });
    expect(feedback.sweep(NOW + 60 * MINUTE)).toBe(1);
    const rows = feedback.list(SCOPE);
    expect(rows.map((row) => row.status).sort()).toEqual(['ignored', 'replied']);
  });
});

describe('W3-02b 真实主动生成器与人格解析', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup() {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const personas = createCognitiveLedger(db).personas;
    const calls: Array<{ systemPrompt?: string }> = [];
    let reply = '晚上好呀';
    const llm = {
      async chat(req: { systemPrompt?: string }) {
        calls.push({ ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}) });
        return { text: reply };
      },
      async judge() { return {}; },
      async embed() { throw new Error('unused'); },
      embedProfile() { return undefined; },
    } as unknown as LlmService;
    const workingMemory = createWorkingMemoryAssembler(db);
    const recall = createRecallService(db);
    return { db, personas, llm, workingMemory, recall, calls, setReply: (value: string) => { reply = value; } };
  }

  it('W3-02b: 主动回复复用同一套人格前缀；空文本返回空串（由调度器按失败重试）', async () => {
    const { personas, llm, workingMemory, recall, calls, setReply } = setup();
    const generator = createProactiveReplyGenerator({ personas, llm, workingMemory, recall, now: () => NOW });
    const content = await generator({ scopeKey: SCOPE, directives: [{ atomId: 'd1', scopeKey: SCOPE, visibility: 'group_shared', dueAt: NOW, reason: '问问他面试结果', attempts: 0 }] });
    expect(content).toMatchObject({ text: '晚上好呀' });
    expect(String(calls[0]!.systemPrompt)).toContain('栞汐');

    setReply('   ');
    const empty = await generator({ scopeKey: SCOPE, directives: [] });
    expect((empty as OutboundMessage).text).toBe('');
  });

  it('W3-02b: 人格解析优先级 —— decider 指定 > 会话绑定 > 默认 > 库内首个', () => {
    const { db, personas } = setup();
    const resolver = createPersonaResolver({ personas });
    // 空表：幂等创建默认人格
    expect(resolver.resolve({ scopeKey: SCOPE })).toBe('kenshio');

    personas.create({ id: 'strict', name: '严格助手', body: '严格' });
    // decider 显式指定优先
    expect(resolver.resolve({ scopeKey: SCOPE, preferredId: 'strict' })).toBe('strict');
    // 指定不存在 -> 回落默认人格
    expect(resolver.resolve({ scopeKey: SCOPE, preferredId: 'missing' })).toBe('kenshio');
    // 会话绑定优先于默认人格
    personas.bindSession(SCOPE, 'strict');
    expect(resolver.resolve({ scopeKey: SCOPE })).toBe('strict');
    expect(db.prepare("SELECT COUNT(*) AS c FROM personas WHERE id='kenshio'").get()).toEqual({ c: 1 });
  });
});
