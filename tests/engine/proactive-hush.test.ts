import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import type { ScopeKey, UnifiedMessageEvent } from '../../src/contracts.ts';
import { normalizeProactiveConfig } from '../../src/contracts.ts';
import { createEvalEngine } from '../../src/eval/engine-harness.ts';
import type { EvalScenario } from '../../src/eval/types.ts';
import { initLedgerSchema } from '../../src/ledger/schema.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

const SCOPE = 'web:group:g01' as ScopeKey;

function scenario(): EvalScenario {
  return {
    id: 'test/proactive-hush',
    tier: 'proactive',
    source: 'synthetic',
    session: {
      platform: 'webchat',
      chatType: 'group',
      sessionId: 'group:g01',
      groupId: 'g01',
      senderId: 'u01',
      senderName: '群友A',
    },
    setup: { time: '2026-01-01T20:00:00+08:00', llmScript: [] },
    turns: [],
    expect: {},
  };
}

function event(text: string): UnifiedMessageEvent {
  return {
    platform: 'webchat',
    chatType: 'group',
    sessionId: 'group:g01',
    groupId: 'g01',
    messageId: `m-${text}`,
    senderId: 'u01',
    senderName: '群友A',
    isAtBot: false,
    isReplyToBot: false,
    text,
    reply: async () => {},
  };
}

describe('proactive hush 负反馈止损', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  it('“闭嘴”命中时 hushed ×0.5、写冷静期，且绝不误记 replied', async () => {
    const engine = await createEvalEngine(scenario(), { timeoutMs: 5_000 });
    cleanups.push(() => {
      void engine.close();
    });
    const config = normalizeProactiveConfig({
      enabled: true,
      allowedScopes: [SCOPE],
      hush: {
        enabled: true,
        windowSec: 180,
        cooldownMinutes: 120,
        maxMessageChars: 24,
      },
    });
    engine.db.prepare(
      'INSERT INTO proactive_config (scope_key, config_json, updated_at) VALUES (?, ?, ?)',
    ).run(SCOPE, JSON.stringify(config), Date.now());
    engine.db.prepare(
      `INSERT INTO proactive_feedback
         (impulse_id, scope_key, status, action_tier, value_multiplier, delivered_at)
       VALUES ('pending-hush', ?, 'sent', 'short_text', 1, ?)`,
    ).run(SCOPE, Date.now() - 1_000);

    await engine.runTurn(event('闭嘴'));
    const row = engine.db.prepare(
      "SELECT status, value_multiplier FROM proactive_feedback WHERE impulse_id = 'pending-hush'",
    ).get() as { status: string; value_multiplier: number };
    expect(row).toMatchObject({ status: 'hushed', value_multiplier: 0.5 });
    expect(engine.db.prepare(
      "SELECT COUNT(*) AS c FROM proactive_feedback WHERE status = 'replied'",
    ).get()).toEqual({ c: 0 });
    const saved = JSON.parse(
      engine.db.prepare('SELECT config_json FROM proactive_config WHERE scope_key = ?')
        .pluck().get(SCOPE) as string,
    ) as { suppressedUntil?: number };
    expect(saved.suppressedUntil).toBeGreaterThanOrEqual(Date.now() + 119 * 60_000);
  });

  it.each([['歇会儿', 'hushed'], ['说说看', 'replied']])('存量时区错误时仍处理真人反馈“%s”，不改原配置', async (text, status) => {
    const engine = await createEvalEngine(scenario(), { timeoutMs: 5_000 });
    cleanups.push(() => { void engine.close(); });
    const raw = JSON.stringify({ enabled: true, allowedScopes: [SCOPE], timezone: 'UTC+8',
      hush: { enabled: true, keywords: ['歇会儿'] } });
    engine.db.prepare('INSERT INTO proactive_config (scope_key, config_json, updated_at) VALUES (?,?,?)').run(SCOPE, raw, Date.now());
    engine.db.prepare(`INSERT INTO proactive_feedback (impulse_id, scope_key, status, action_tier, delivered_at)
      VALUES ('bad-zone', ?, 'sent', 'short_text', ?)`).run(SCOPE, Date.now() - 1_000);
    await engine.runTurn(event(text));
    expect(engine.db.prepare("SELECT status FROM proactive_feedback WHERE impulse_id='bad-zone'").pluck().get()).toBe(status);
    expect(engine.db.prepare('SELECT config_json FROM proactive_config WHERE scope_key=?').pluck().get(SCOPE)).toBe(raw);
  });

  it('超长消息即使包含关键词也不触发 hush，正常记 replied', async () => {
    const engine = await createEvalEngine(scenario(), { timeoutMs: 5_000 });
    cleanups.push(() => {
      void engine.close();
    });
    const config = normalizeProactiveConfig({
      enabled: true,
      allowedScopes: [SCOPE],
      hush: { enabled: true, maxMessageChars: 8, keywords: ['闭嘴'] },
    });
    engine.db.prepare(
      'INSERT INTO proactive_config (scope_key, config_json, updated_at) VALUES (?, ?, ?)',
    ).run(SCOPE, JSON.stringify(config), Date.now());
    engine.db.prepare(
      `INSERT INTO proactive_feedback
         (impulse_id, scope_key, status, action_tier, value_multiplier, delivered_at)
       VALUES ('pending-normal', ?, 'sent', 'short_text', 1, ?)`,
    ).run(SCOPE, Date.now() - 1_000);
    await engine.runTurn(event('你别在这里闭嘴闭嘴闭嘴'));
    expect(engine.db.prepare(
      "SELECT status FROM proactive_feedback WHERE impulse_id = 'pending-normal'",
    ).pluck().get()).toBe('replied');
  });

  it('拒绝不兼容的 proactive_feedback 表，且原记录不变', () => {
    const db = new Database(':memory:');
    cleanups.push(() => db.close());
    db.exec(`
      CREATE TABLE proactive_feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        impulse_id TEXT NOT NULL UNIQUE,
        scope_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('sent', 'replied', 'ignored')),
        value_multiplier REAL NOT NULL DEFAULT 1,
        delivered_at INTEGER NOT NULL,
        replied_at INTEGER,
        swept_at INTEGER
      );
      INSERT INTO proactive_feedback
        (impulse_id, scope_key, status, value_multiplier, delivered_at)
      VALUES ('legacy', '${SCOPE}', 'replied', 1.2, 123);
    `);
    const before = db.serialize();
    expect(() => initLedgerSchema(db, 456)).toThrow(/ledger_meta/);
    expect(db.serialize().equals(before)).toBe(true);
    expect(db.prepare("SELECT status FROM proactive_feedback WHERE impulse_id = 'legacy'").get()).toEqual({ status: 'replied' });
  });

  it('空库一次建齐现行反馈结构，重复初始化幂等', () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    initLedgerSchema(db, 789);
    expect(() => db.prepare(
      `INSERT INTO proactive_feedback
         (impulse_id, scope_key, status, action_tier, value_multiplier, delivered_at)
       VALUES ('new-hushed', ?, 'hushed', 'short_text', 0.5, 999)`,
    ).run(SCOPE)).not.toThrow();
  });

  it('反馈窗口外旧记录不会被新的 hush 改写', async () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    db.prepare(
      `INSERT INTO proactive_feedback
         (impulse_id, scope_key, status, action_tier, value_multiplier, delivered_at)
       VALUES ('old', ?, 'sent', 'text', 1, 1)`,
    ).run(SCOPE);
    const { createProactiveFeedback } = await import('../../src/engine/proactive/feedback.ts');
    const feedback = createProactiveFeedback({ db, now: () => 1_000_000, windowMs: 30_000 });
    expect(feedback.recordHush(SCOPE, 1_000_000, 10_000)).toBe(0);
    expect(feedback.list(SCOPE)[0]?.status).toBe('sent');
  });
});
