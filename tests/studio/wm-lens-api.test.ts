import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScopeKey, TurnTraceRecord, UnifiedImpulse } from '../../src/contracts.ts';
import { indexAtomFts } from '../../src/ledger/indexes.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { recordTurnTrace } from '../../src/engine/replay.ts';
import { createProactiveApi } from '../../src/studio/proactive-api.ts';
import { createProactiveConfigStore } from '../../src/ledger/proactive-config.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import {
  insertCoreBlock,
  insertVector,
  openLedgerDb,
  openVectorLedgerDb,
  seedAtom,
} from '../ledger/ledger-test-utils.ts';

const NOW = Date.now();
const SCOPE = 'qq:group:100' as ScopeKey;

function trace(id: string, outcome: TurnTraceRecord['outcome'], cached: number): TurnTraceRecord {
  const impulse: UnifiedImpulse = {
    id: `imp-${id}`,
    kind: 'message',
    scopeKey: SCOPE,
    chatType: 'group',
    network: 'qq',
    text: '测试',
    receivedAt: NOW,
  };
  return {
    id,
    impulseId: impulse.id,
    scopeKey: SCOPE,
    route: 'chat',
    nodePath: ['ingest_enrich', 'atomic_commit'],
    segmentTokens: [
      { index: 1, name: 'stable', chars: 10, tokens: 5 },
      { index: 2, name: 'recent', chars: 20, tokens: 10 },
      { index: 3, name: 'auto', chars: 30, tokens: 15 },
      { index: 4, name: 'current', chars: 40, tokens: 20 },
    ],
    promptTokens: 50,
    completionTokens: 5,
    cachedTokens: cached,
    gateDecisions: [],
    effects: [],
    impulse,
    outcome,
    startedAt: NOW,
    finishedAt: NOW + 1,
  };
}

describe('STUDIO-03 Working Memory Lens 数据契约', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(options: {
    db?: ReturnType<typeof openLedgerDb>;
    embedQuery?: (text: string) => Promise<Float32Array | undefined>;
  } = {}) {
    const db = options.db ?? openLedgerDb();
    cleanups.push(() => {
      db.close();
    });
    const cognitive = createCognitiveLedger(db);
    return {
      db,
      proactive: createProactiveApi(db, cognitive.privacy, createProactiveConfigStore(db)),
      api: createCognitiveApi({
        db,
        cognitive,
        recall: createRecallService(db),
        ...(options.embedQuery ? { embedQuery: options.embedQuery } : {}),
      }),
    };
  }

  it('STUDIO-03: core-blocks GET/PUT 读写隔离 scope 与 revision', async () => {
    const { db, api } = setup();
    insertCoreBlock(db, { scopeKey: SCOPE, key: 'persona', label: '人格', content: '旧内容', revision: 1 });
    const get = await api.handle({
      method: 'GET',
      path: '/api/cognitive/core-blocks',
      query: { scopeKey: SCOPE },
    });
    expect(get.status).toBe(200);
    const getBody = get.body as { blocks: Array<{ key: string; content: string; revision: number }> };
    expect(getBody.blocks).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'persona', content: '旧内容' })]));

    const put = await api.handle({
      method: 'PUT',
      path: '/api/cognitive/core-blocks',
      body: {
        scopeKey: SCOPE,
        key: 'persona',
        label: '人格设定',
        visibility: 'group_shared',
        content: '新内容',
        meta: { tone: 'warm', pinned: true },
        expectedRevision: 1,
      },
    });
    expect(put.status).toBe(200);
    const putBody = put.body as {
      block: { content: string; revision: number; label: string; visibility: string; meta: Record<string, unknown> };
    };
    expect(putBody.block.content).toBe('新内容');
    expect(putBody.block.label).toBe('人格设定');
    expect(putBody.block.visibility).toBe('group_shared');
    expect(putBody.block.meta).toEqual({ tone: 'warm', pinned: true });
    expect(putBody.block.revision).toBe(2);

    const stale = await api.handle({
      method: 'PUT',
      path: '/api/cognitive/core-blocks',
      body: { scopeKey: SCOPE, key: 'persona', label: '人格', content: '冲突', expectedRevision: 1 },
    });
    expect(stale.status).toBe(409);
  });

  it('STUDIO-03: core-blocks 支持新建/删除并校验 meta 与 visibility', async () => {
    const { db, api } = setup();
    const created = await api.handle({
      method: 'PUT',
      path: '/api/cognitive/core-blocks',
      body: {
        scopeKey: SCOPE,
        key: 'group.profile',
        label: '群概况',
        visibility: 'group_shared',
        content: '本群每周五观影。',
        meta: { source: 'studio', version: 1 },
      },
    });
    expect(created.status).toBe(200);
    const createdBody = created.body as { block: { revision: number; meta: Record<string, unknown> } };
    expect(createdBody.block.revision).toBe(1);
    expect(createdBody.block.meta).toEqual({ source: 'studio', version: 1 });

    const badMeta = await api.handle({
      method: 'PUT',
      path: '/api/cognitive/core-blocks',
      body: { scopeKey: SCOPE, key: 'group.profile', meta: ['not', 'an', 'object'], content: 'x' },
    });
    expect(badMeta.status).toBe(400);

    const badVisibility = await api.handle({
      method: 'PUT',
      path: '/api/cognitive/core-blocks',
      body: { scopeKey: SCOPE, key: 'group.profile', visibility: 'private', content: 'x' },
    });
    expect(badVisibility.status).toBe(400);

    const removed = await api.handle({
      method: 'DELETE',
      path: '/api/cognitive/core-blocks',
      body: { scopeKey: SCOPE, key: 'group.profile' },
    });
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ ok: true, key: 'group.profile' });

    const missing = await api.handle({
      method: 'DELETE',
      path: '/api/cognitive/core-blocks',
      body: { scopeKey: SCOPE, key: 'group.profile' },
    });
    expect(missing.status).toBe(404);
    const rows = db.prepare('SELECT COUNT(*) AS c FROM core_blocks WHERE scope_key = ? AND key = ?').get(SCOPE, 'group.profile') as { c: number };
    expect(rows.c).toBe(0);
  });

  it('STUDIO-03: metrics 返回 4 段 Token 与真实 cached_tokens，并排除 outcome=replayed', async () => {
    const { db, api } = setup();
    recordTurnTrace(db, trace('t-committed', 'committed', 64));
    recordTurnTrace(db, trace('t-replayed', 'replayed', 999));
    const response = await api.handle({
      method: 'GET',
      path: '/api/cognitive/metrics',
      query: { scopeKey: SCOPE, days: '7' },
    });
    expect(response.status).toBe(200);
    const body = response.body as {
      samples: Array<{ outcome: string; cachedTokens: number; segmentTokens: unknown[] }>;
      totals: { cachedTokens: number };
    };
    expect(body.samples).toHaveLength(1);
    expect(body.samples[0]?.outcome).toBe('committed');
    expect(body.samples[0]?.cachedTokens).toBe(64);
    expect(body.samples[0]?.segmentTokens).toHaveLength(4);
    expect(body.totals.cachedTokens).toBe(64);
  });

  it('STUDIO-03: recall-lab 返回隐私过滤后的五路漏斗', async () => {
    const { db, api } = setup();
    const seq = seedAtom(db, { id: 'mem-1', scopeKey: SCOPE, content: '群里的拿铁记忆' });
    indexAtomFts(db, { seq, content: '群里的拿铁记忆' });
    seedAtom(db, {
      id: 'other-private',
      scopeKey: 'web:private:u9' as ScopeKey,
      visibility: 'private',
      content: '别人的私密拿铁',
    });
    const response = await api.handle({
      method: 'POST',
      path: '/api/cognitive/recall-lab',
      body: { scopeKey: SCOPE, text: '拿铁', limit: 5 },
    });
    expect(response.status).toBe(200);
    const body = (response.body as { baseline: unknown }).baseline as {
      hits: Array<{ atomId: string; scopeKey: string }>;
      debug: { paths: Array<{ path: string; candidates: number; allowed: number }> };
    };
    expect(body.debug.paths).toHaveLength(5);
    expect(body.hits.every((hit) => hit.scopeKey === SCOPE)).toBe(true);
    expect(body.hits.map((hit) => hit.atomId)).not.toContain('other-private');
  });

  it('STUDIO-03: proactive 配置/反馈与 followups 队列可读', async () => {
    const { db, proactive: api } = setup();
    db.prepare(
      `INSERT INTO proactive_config (scope_key, config_json, updated_at) VALUES (?, ?, ?)`,
    ).run(SCOPE, JSON.stringify({
      enabled: true,
      allowedScopes: [SCOPE],
      minScore: 0.35,
      followUp: { minSilenceMinutes: 12 },
    }), NOW);
    db.prepare(
      `INSERT INTO proactive_feedback
         (impulse_id, scope_key, status, action_tier, value_multiplier, delivered_at, replied_at)
       VALUES ('p1', ?, 'replied', 'full_text', 1.2, ?, ?)`,
    ).run(SCOPE, NOW, NOW + 1);
    db.prepare(
      `INSERT INTO proactive_feedback
         (impulse_id, scope_key, status, action_tier, value_multiplier, delivered_at, replied_at)
       VALUES ('p2', ?, 'hushed', 'short_text', 0.5, ?, ?)`,
    ).run(SCOPE, NOW - 1_000, NOW - 999);
    db.prepare(
      `INSERT INTO proactive_feedback
         (impulse_id, scope_key, status, action_tier, value_multiplier, delivered_at)
       VALUES ('p3', ?, 'sent', 'react', 1, ?)`,
    ).run(SCOPE, NOW + 1_000);
    seedAtom(db, {
      id: 'human-1', kind: 'utterance', scopeKey: SCOPE, content: '真人刚刚说话', authorId: 'u1', createdAt: NOW - 60_000,
    });
    seedAtom(db, {
      id: 'bot-1', kind: 'utterance', scopeKey: SCOPE, content: '机器人刚刚说话', createdAt: NOW - 30_000, meta: { source: 'reply.send' },
    });
    seedAtom(db, {
      id: 'followup-1',
      kind: 'directive',
      scopeKey: SCOPE,
      directiveJson: JSON.stringify({ kind: 'followup', dueAt: NOW + 60_000, reason: '跟进', status: 'pending', attempts: 0 }),
    });

    const proactive = await api.handle({
      method: 'GET',
      path: '/api/cognitive/proactive',
      query: { scopeKey: SCOPE },
    });
    expect(proactive.status).toBe(200);
    const proactiveBody = proactive.body as {
      config: { enabled: boolean; mode?: string; minScore?: number; followUp?: { minSilenceMinutes?: number } } | null;
      feedback: { replied: number; ignored: number; hushed: number; valueMultiplier: number };
      telemetry: {
        valueMultiplier: number;
        lastHumanAt: number | null;
        lastBotAt: number | null;
        pendingDirectives: Array<{ atomId: string }>;
        hushedCount24h: number;
        reactSentLast24h: number;
        reactDailyQuota: number;
        suppressedUntil: number | null;
        lastActionTier: string | null;
      };
    };
    expect(proactiveBody.config?.enabled).toBe(true);
    expect(proactiveBody.config?.mode).toBeUndefined();
    expect(proactiveBody.config?.minScore).toBe(0.35);
    expect(proactiveBody.config?.followUp?.minSilenceMinutes).toBe(12);
    expect(proactiveBody.feedback.replied).toBe(1);
    expect(proactiveBody.feedback.hushed).toBe(1);
    expect(proactiveBody.feedback.valueMultiplier).toBeGreaterThan(1);
    expect(proactiveBody.telemetry.valueMultiplier).toBeGreaterThan(1);
    expect(proactiveBody.telemetry.lastHumanAt).toBe(NOW - 60_000);
    expect(proactiveBody.telemetry.lastBotAt).toBe(NOW - 30_000);
    expect(proactiveBody.telemetry.pendingDirectives.map((item) => item.atomId)).toContain('followup-1');
    expect(proactiveBody.telemetry.hushedCount24h).toBe(1);
    expect(proactiveBody.telemetry.reactSentLast24h).toBe(1);
    expect(proactiveBody.telemetry.reactDailyQuota).toBe(15);
    expect(proactiveBody.telemetry.suppressedUntil).toBeNull();
    expect(proactiveBody.telemetry.lastActionTier).toBe('react');

    const followups = await api.handle({
      method: 'GET',
      path: '/api/cognitive/followups',
      query: { scopeKey: SCOPE },
    });
    expect(followups.status).toBe(200);
    const followupBody = followups.body as { items: Array<{ atomId: string; dueAt: number; status: string }> };
    expect(followupBody.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ atomId: 'followup-1', status: 'pending' })]),
    );
  });
  it('STUDIO-03b: proactive PUT validates scope/quiet hours/quotas and persists sanitized config', async () => {
    const { proactive: api } = setup();
    const badScope = await api.handle({ method: 'PUT', path: '/api/cognitive/proactive', body: { scopeKey: 'bad', config: { enabled: true } } });
    expect(badScope.status).toBe(400);
    const badQuiet = await api.handle({
      method: 'PUT', path: '/api/cognitive/proactive',
      body: { scopeKey: SCOPE, config: { enabled: true, allowedScopes: [SCOPE], quietHours: { start: 24, end: 8 } } },
    });
    expect(badQuiet.status).toBe(400);
    const badScopeList = await api.handle({
      method: 'PUT', path: '/api/cognitive/proactive',
      body: { scopeKey: SCOPE, config: { enabled: true, allowedScopes: ['not-a-scope'] } },
    });
    expect(badScopeList.status).toBe(400);
    const badQuota = await api.handle({
      method: 'PUT', path: '/api/cognitive/proactive',
      body: { scopeKey: SCOPE, config: { enabled: true, allowedScopes: [SCOPE], hourlyQuota: -1 } },
    });
    expect(badQuota.status).toBe(400);
    const badScore = await api.handle({
      method: 'PUT', path: '/api/cognitive/proactive',
      body: { scopeKey: SCOPE, config: { enabled: true, allowedScopes: [SCOPE], minScore: 1.1 } },
    });
    expect(badScore.status).toBe(400);
    const badRhythm = await api.handle({
      method: 'PUT', path: '/api/cognitive/proactive',
      body: { scopeKey: SCOPE, config: { enabled: true, allowedScopes: [SCOPE], rhythm: { enabled: true, windowSec: 5 } } },
    });
    expect(badRhythm.status).toBe(400);
    const badTopics = await api.handle({
      method: 'PUT', path: '/api/cognitive/proactive',
      body: { scopeKey: SCOPE, config: { enabled: true, allowedScopes: [SCOPE], interest: { enabled: true, topics: ['x'.repeat(41)] } } },
    });
    expect(badTopics.status).toBe(400);

    const ok = await api.handle({
      method: 'PUT', path: '/api/cognitive/proactive',
      body: {
        scopeKey: SCOPE,
        config: {
          enabled: true, allowedScopes: [SCOPE], quietHours: { start: 23, end: 8 },
          hourlyQuota: 2, dailyQuota: 9, cooldownMinutes: 15, minSilenceMinutes: 10,
          maxUnanswered: 4, minScore: 0.4, mode: 'local',
          motivations: { follow_up: true, chime_in: false, initiate: true, watch: true },
          followUp: { minSilenceMinutes: 12 },
          rhythm: { enabled: true, windowSec: 60, busyMsgsPerMin: 3, busyAction: 'react_only' },
          hush: { enabled: true, keywords: ['闭嘴', '别吵'], maxMessageChars: 12 },
          actions: { allowReact: true, reactEmojiIds: ['76'], reactDailyQuota: 3 },
          suppressedUntil: null,
        },
      },
    });
    expect(ok.status).toBe(200);
    const saved = (ok.body as {
      config: {
        quietHours?: { start: string; end: string };
        motivations?: { chime_in?: boolean };
        mode?: string;
        minScore?: number;
        rhythm?: { windowSec?: number; busyAction?: string };
        hush?: { keywords?: string[] };
        actions?: { reactDailyQuota?: number };
        suppressedUntil?: number;
      };
    }).config;
    expect(saved.quietHours).toEqual({ start: '23:00', end: '08:00' });
    expect(saved.mode).toBeUndefined();
    expect(saved.motivations).toBeUndefined();
    expect(saved.minScore).toBe(0.4);
    expect(saved.rhythm).toMatchObject({ windowSec: 60, busyAction: 'react_only' });
    expect(saved.hush?.keywords).toEqual(['闭嘴', '别吵']);
    expect(saved.actions?.reactDailyQuota).toBe(3);
    expect(saved.suppressedUntil).toBeUndefined();
    const read = await api.handle({ method: 'GET', path: '/api/cognitive/proactive', query: { scopeKey: SCOPE } });
    expect((read.body as { config: { hourlyQuota?: number; minScore?: number } }).config)
      .toMatchObject({ hourlyQuota: 2, minScore: 0.4 });
  });

  it('STUDIO-03: recall-lab 注入 embedQuery 后补齐热向量路，并标注 embeddingAvailable=true', async () => {
    const db = openVectorLedgerDb(4);
    const { api } = setup({ db, embedQuery: async () => new Float32Array([1, 0, 0, 0]) });
    const seq = seedAtom(db, { id: 'vec-1', scopeKey: SCOPE, content: '向量里的拿铁记忆' });
    insertVector(db, 'vec_atoms_hot', seq, [1, 0, 0, 0]);

    const response = await api.handle({
      method: 'POST',
      path: '/api/cognitive/recall-lab',
      body: { scopeKey: SCOPE, text: '拿铁', limit: 5, useEmbedding: true },
    });
    expect(response.status).toBe(200);
    const { baseline: body, embeddingAvailable } = response.body as { embeddingAvailable: boolean; baseline: {
      hits: Array<{ atomId: string; paths?: string[] }>;
      debug: { paths: Array<{ path: string; candidates: number; allowed: number }> };
    } };
    expect(embeddingAvailable).toBe(true);
    expect(body.debug.paths.find((path) => path.path === 'hot')?.candidates ?? 0).toBeGreaterThan(0);
    expect(body.hits.find((hit) => hit.atomId === 'vec-1')?.paths).toContain('hot');
  });

  it('STUDIO-03: 未配置 embedQuery 时 embeddingAvailable=false，热/冷两路如实为空', async () => {
    const { api } = setup();
    const response = await api.handle({
      method: 'POST',
      path: '/api/cognitive/recall-lab',
      body: { scopeKey: SCOPE, text: '拿铁', limit: 5, useEmbedding: true },
    });
    expect(response.status).toBe(200);
    const { baseline: body, embeddingAvailable } = response.body as { embeddingAvailable: boolean; baseline: {
      debug: { paths: Array<{ path: string; candidates: number }> };
    } };
    expect(embeddingAvailable).toBe(false);
    expect(body.debug.paths.find((path) => path.path === 'hot')?.candidates).toBe(0);
    expect(body.debug.paths.find((path) => path.path === 'cold')?.candidates).toBe(0);
  });

  it('STUDIO-03: embedQuery 抛错不阻断沙盒（仍 200），并如实标注 embeddingAvailable=false', async () => {
    const { api } = setup({
      embedQuery: async () => {
        throw new Error('embedding model offline');
      },
    });
    const response = await api.handle({
      method: 'POST',
      path: '/api/cognitive/recall-lab',
      body: { scopeKey: SCOPE, text: '拿铁', limit: 5, useEmbedding: true },
    });
    expect(response.status).toBe(200);
    const { baseline: body, embeddingAvailable } = response.body as { embeddingAvailable: boolean; baseline: { debug: { paths: unknown[] } } };
    expect(embeddingAvailable).toBe(false);
    expect(body.debug.paths).toHaveLength(5);
  });

});
