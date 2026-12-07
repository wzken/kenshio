import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LlmService, ProactiveConfig, ScopeKey } from '../../src/contracts.ts';
import { normalizeProactiveConfig } from '../../src/contracts.ts';
import { evaluateProactiveSignals } from '../../src/engine/proactive/signals.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const SCOPE = 'qq:group:100' as ScopeKey;
const OTHER_SCOPE = 'qq:group:999' as ScopeKey;

function config(overrides: Record<string, unknown>): ProactiveConfig {
  return normalizeProactiveConfig({
    enabled: true,
    allowedScopes: [SCOPE],
    minScore: 0,
    ...overrides,
  });
}

function viewer(scopeKey: ScopeKey) {
  return {
    scopeKey,
    network: 'qq',
    chatType: 'group' as const,
    now: NOW,
  };
}

function embedMock(vectorFor: (text: string) => Float32Array) {
  const embed = vi.fn(async ({ texts }: { texts: string[] }) => ({
    vectors: texts.map(vectorFor),
    profile: {},
  }));
  return {
    embed,
    llm: {
      embed,
      embedProfile: () => ({ id: 'test-embed' }),
    } as unknown as Pick<LlmService, 'embed' | 'embedProfile'>,
  };
}

describe('proactive signals 0-Token 信号引擎', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup() {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    return {
      db,
      privacy: createPrivacyWall(db),
      recall: createRecallService(db),
    };
  }

  it('reads human/bot signals only from the selected brain and defaults to shared', async () => {
    const { db, privacy } = setup();
    seedAtom(db, { id: 'shared', scopeKey: SCOPE, content: '共享问题吗？', authorId: 'u', createdAt: NOW - 300_000 });
    seedAtom(db, { id: 'a', personaId: 'a', scopeKey: SCOPE, content: '甲的问题吗？', authorId: 'u', createdAt: NOW - 200_000 });
    seedAtom(db, { id: 'b', personaId: 'b', scopeKey: SCOPE, content: '乙的问题吗？', authorId: 'u', createdAt: NOW - 100_000 });
    seedAtom(db, { id: 'b-bot', personaId: 'b', scopeKey: SCOPE, content: '乙已回答', createdAt: NOW - 50_000 });
    const base = { db, privacy, config: config({ unansweredQuestion: { enabled: true, minSilenceSec: 0 } }), scopeKey: SCOPE, viewer: viewer(SCOPE), now: NOW };
    expect(await evaluateProactiveSignals(base)).toMatchObject({ latestHumanText: '共享问题吗？', unansweredQuestion: true });
    expect(await evaluateProactiveSignals({ ...base, personaContext: { personaId: 'a', memoryMode: 'persona' } }))
      .toMatchObject({ latestHumanText: '甲的问题吗？', unansweredQuestion: true });
    expect(await evaluateProactiveSignals({ ...base, personaContext: { personaId: 'b', memoryMode: 'persona' } }))
      .toMatchObject({ latestHumanText: '乙的问题吗？', unansweredQuestion: false });
  });

  it('未答提问要求问题晚于 Bot 且达到静默阈值', async () => {
    const { db, privacy } = setup();
    seedAtom(db, {
      id: 'old-bot',
      scopeKey: SCOPE,
      authorId: null,
      content: '机器人消息',
      createdAt: NOW - 10 * 60_000,
    });
    seedAtom(db, {
      id: 'human-question',
      scopeKey: SCOPE,
      authorId: 'u1',
      content: '有人知道这个怎么配置吗？',
      createdAt: NOW - 5 * 60_000,
    });
    const report = await evaluateProactiveSignals({
      db,
      privacy,
      config: config({ unansweredQuestion: { enabled: true, minSilenceSec: 60 } }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW,
    });
    expect(report).toMatchObject({
      hasSignal: true,
      motive: 'unanswered_question',
      unansweredQuestion: true,
      latestHumanText: '有人知道这个怎么配置吗？',
    });
    expect(report.signals.find((signal) => signal.motive === 'unanswered_question')).toMatchObject({
      score: 0.4,
    });
  });

  it('Follow-Up 与破冰只在各自静默阈值命中', async () => {
    const { db, privacy } = setup();
    seedAtom(db, {
      id: 'quiet-human',
      scopeKey: SCOPE,
      authorId: 'u1',
      content: '先忙了',
      createdAt: NOW - 200 * 60_000,
    });
    const report = await evaluateProactiveSignals({
      db,
      privacy,
      config: config({
        followUp: { enabled: true, minSilenceMinutes: 20 },
        icebreak: { enabled: true, minSilenceMinutes: 180, boost: 0.35 },
      }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW,
    });
    expect(report.signals.map((signal) => signal.motive)).toEqual(expect.arrayContaining(['follow_up', 'icebreak']));
    expect(report.motive).toBe('follow_up');
  });

  it('Memory-Surprise 只接受当前 scope 可见的高置信 claim，并做近期去重', async () => {
    const { db, privacy, recall } = setup();
    const cognitive = createCognitiveLedger(db);
    cognitive.appendClaim({
      id: 'claim-coffee',
      scopeKey: SCOPE,
      visibility: 'group_shared',
      content: '群友A喜欢手冲咖啡',
      subjectKey: 'drink',
      meta: { confidence: 0.9 },
      createdAt: NOW - 24 * 60 * 60_000,
    });
    seedAtom(db, {
      id: 'recent-coffee',
      scopeKey: SCOPE,
      authorId: 'u1',
      content: '最近想喝点咖啡',
      createdAt: NOW - 60_000,
    });
    const report = await evaluateProactiveSignals({
      db,
      privacy,
      recall,
      config: config({
        followUp: { enabled: false },
        unansweredQuestion: { enabled: false },
        memorySurprise: {
          enabled: true,
          minRecallScore: 0.5,
          dedupRecentMessages: 12,
          boost: 0.35,
        },
      }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW,
    });
    expect(report.signals.some((signal) => signal.motive === 'memory_surprise')).toBe(true);

    seedAtom(db, {
      id: 'recent-claim-repeat',
      scopeKey: SCOPE,
      authorId: 'u2',
      content: '群友A喜欢手冲咖啡',
      createdAt: NOW,
    });
    const deduped = await evaluateProactiveSignals({
      db,
      privacy,
      recall,
      config: config({
        followUp: { enabled: false },
        unansweredQuestion: { enabled: false },
        memorySurprise: {
          enabled: true,
          minRecallScore: 0.5,
          dedupRecentMessages: 12,
          boost: 0.35,
        },
      }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW + 1_000,
    });
    expect(deduped.signals.some((signal) => signal.motive === 'memory_surprise')).toBe(false);
  });

  it.each(['open', 'resolved'])('keeps %s loops out of the native memory-surprise trigger', async (status) => {
    const { db, privacy, recall } = setup();
    const cognitive = createCognitiveLedger(db);
    cognitive.appendClaim({ scopeKey: SCOPE, visibility: 'group_shared', content: '本周采购咖啡豆', subjectKey: 'coffee',
      createdAt: NOW, meta: { confidence: 0.95, openLoop: { dueAt: NOW, status } }, expiresAt: NOW + 60_000 });
    seedAtom(db, { id: 'recent-coffee', scopeKey: SCOPE, content: '最近想喝点咖啡', authorId: 'u1', createdAt: NOW - 1_000 });
    const report = await evaluateProactiveSignals({ db, privacy, recall, scopeKey: SCOPE, viewer: viewer(SCOPE), now: NOW,
      config: config({ followUp: { enabled: false }, memorySurprise: { enabled: true, minRecallScore: 0.5 } }) });
    expect(report.signals.some((signal) => signal.motive === 'memory_surprise')).toBe(false);
  });

  it('跨群记忆被 PrivacyWall 隔离，绝不产生其它群信号', async () => {
    const { db, privacy, recall } = setup();
    const cognitive = createCognitiveLedger(db);
    cognitive.appendClaim({
      id: 'other-secret',
      scopeKey: OTHER_SCOPE,
      visibility: 'group_shared',
      content: '另一个群的咖啡秘密',
      subjectKey: 'drink',
      meta: { confidence: 1 },
      createdAt: NOW - 24 * 60 * 60_000,
    });
    seedAtom(db, {
      id: 'current-chat',
      scopeKey: SCOPE,
      authorId: 'u1',
      content: '最近想喝点咖啡',
      createdAt: NOW - 60_000,
    });
    const report = await evaluateProactiveSignals({
      db,
      privacy,
      recall,
      config: config({
        followUp: { enabled: false },
        unansweredQuestion: { enabled: false },
        memorySurprise: { enabled: true, minRecallScore: 0.1, boost: 0.4 },
      }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW,
    });
    expect(report.signals.some((signal) => signal.motive === 'memory_surprise')).toBe(false);
  });

  it('Interest 支持大小写不敏感词法匹配', async () => {
    const { db, privacy } = setup();
    seedAtom(db, {
      id: 'interest-human',
      scopeKey: SCOPE,
      authorId: 'u1',
      content: '最近在玩 Factorio',
      createdAt: NOW - 30_000,
    });
    const report = await evaluateProactiveSignals({
      db,
      privacy,
      config: config({
        followUp: { enabled: false },
        unansweredQuestion: { enabled: false },
        interest: { enabled: true, topics: ['factorio'], matcher: 'keyword', boost: 0.35 },
      }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW,
    });
    expect(report.signals).toContainEqual(expect.objectContaining({
      motive: 'interest',
      hint: '兴趣话题：factorio',
    }));
  });

  it('Interest auto 使用本地 embed 余弦匹配；embed 失败时静默回退词法', async () => {
    const { db, privacy } = setup();
    seedAtom(db, {
      id: 'latte-human',
      scopeKey: SCOPE,
      authorId: 'u1',
      content: '今天喝了拿铁',
      createdAt: NOW - 30_000,
    });
    const { embed, llm } = embedMock((text) =>
      text.includes('咖啡') || text.includes('拿铁')
        ? new Float32Array([1, 0])
        : new Float32Array([0, 1]),
    );
    const report = await evaluateProactiveSignals({
      db,
      privacy,
      llm,
      config: config({
        followUp: { enabled: false },
        unansweredQuestion: { enabled: false },
        interest: {
          enabled: true,
          topics: ['咖啡'],
          matcher: 'auto',
          threshold: 0.8,
          boost: 0.35,
        },
      }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW,
    });
    expect(report.signals.some((signal) => signal.motive === 'interest')).toBe(true);
    expect(embed).toHaveBeenCalled();

    const failing = await evaluateProactiveSignals({
      db,
      privacy,
      llm: {
        embed: async () => {
          throw new Error('embed down');
        },
        embedProfile: () => undefined,
      } as unknown as Pick<LlmService, 'embed' | 'embedProfile'>,
      config: config({
        followUp: { enabled: false },
        unansweredQuestion: { enabled: false },
        interest: { enabled: true, topics: ['咖啡'], matcher: 'auto' },
      }),
      scopeKey: SCOPE,
      viewer: viewer(SCOPE),
      now: NOW,
    });
    expect(failing.signals.some((signal) => signal.motive === 'interest')).toBe(false);
  });
});
