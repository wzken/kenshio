import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from 'better-sqlite3';
import type {
  RecallDebug,
  ScopeKey,
  TurnTraceRecord,
  UnifiedImpulse,
} from '../../src/contracts.ts';
import { createReplayService, recordTurnTrace } from '../../src/engine/replay.ts';
import { indexAtomFts } from '../../src/ledger/indexes.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { createRecentHistoryService } from '../../src/ledger/recent-history.ts';
import { createWorkingMemoryAssembler } from '../../src/ledger/working-memory.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const SCOPE = 'qq:group:100' as ScopeKey;

function impulse(id = 'impulse-1', text = '原始刺激'): UnifiedImpulse {
  return {
    id,
    kind: 'message',
    scopeKey: SCOPE,
    chatType: 'group',
    network: 'qq',
    senderId: 'u1',
    text,
    isAtBot: true,
    receivedAt: NOW,
  };
}

function recallDebug(): RecallDebug {
  return {
    paths: [
      { path: 'fts', candidates: 3, allowed: 2, added: 2, supersededDropped: 0, ms: 0.2 },
      { path: 'hot', candidates: 0, allowed: 0, added: 0, supersededDropped: 0, ms: 0 },
      { path: 'cold', candidates: 0, allowed: 0, added: 0, supersededDropped: 0, ms: 0 },
      { path: 'graph', candidates: 1, allowed: 1, added: 1, supersededDropped: 0, ms: 0.1 },
      { path: 'alias', candidates: 0, allowed: 0, added: 0, supersededDropped: 0, ms: 0 },
    ],
    aliases: [],
    scopes: [SCOPE],
    candidates: 4,
    allowed: 3,
    supersededDropped: 0,
    deduped: 0,
    final: 3,
    truncated: false,
    charBudget: 2000,
    chars: 42,
    ms: 1.2,
  };
}

function trace(overrides: Partial<TurnTraceRecord> = {}): TurnTraceRecord {
  return {
    id: 'trace-1',
    impulseId: 'impulse-1',
    scopeKey: SCOPE,
    route: 'chat',
    nodePath: [
      'ingest_enrich',
      'wake_or_pulse_gate',
      'governance_gate',
      'safety_gate',
      'compile_working_memory',
      'slash_bypass_or_reason_loop',
      'decorate_effects',
      'atomic_commit',
    ],
    segmentTokens: [
      { index: 1, name: 'stable_anchor', chars: 100, tokens: 30 },
      { index: 2, name: 'recent_window', chars: 200, tokens: 50 },
      { index: 3, name: 'auto_memory', chars: 80, tokens: 20 },
      { index: 4, name: 'current_impulse', chars: 10, tokens: 5 },
    ],
    promptTokens: 105,
    completionTokens: 20,
    cachedTokens: 64,
    recallDebug: recallDebug(),
    gateDecisions: [
      { node: 'wake_or_pulse_gate', allowed: true, deduction: 0.2, reason: 'at_bot' },
      { node: 'governance_gate', allowed: true, reason: 'allowed' },
      { node: 'safety_gate', allowed: true },
    ],
    effects: [{ type: 'reply.send', ok: true }],
    impulse: impulse(),
    personaId: 'persona-1',
    parameters: { temperature: 0.6 },
    outcome: 'committed',
    startedAt: NOW,
    finishedAt: NOW + 20,
    ...overrides,
  };
}

function seedPersona(db: Database, id = 'persona-1'): void {
  db.prepare(
    `INSERT INTO personas (id, name, body, begin_dialogs, revision, created_at, updated_at)
     VALUES (?, ?, ?, '[]', 1, ?, ?)`,
  ).run(id, '测试人格', '你是一个克制的中文助手。', NOW, NOW);
}

describe('ENGINE-06 step_trace 与零模型 Replay/Fork', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  function setup() {
    const db = openLedgerDb();
    cleanups.push(() => {
      db.close();
    });
    seedPersona(db);
    return { db };
  }

  function counts(db: Database) {
    const count = (table: string): number =>
      (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
    return {
      atoms: count('atoms'),
      links: count('links'),
      feedback: count('proactive_feedback'),
      traces: count('turn_traces'),
    };
  }

  it('ENGINE-06: turn_traces 落库节点路径/4 段 token/真实 cached_tokens/recallDebug/门控扣分/effects', () => {
    const { db } = setup();
    recordTurnTrace(db, trace());

    const row = db.prepare('SELECT * FROM turn_traces WHERE impulse_id = ?').get('impulse-1') as {
      route: string;
      node_path: string;
      segment_tokens: string;
      prompt_tokens: number;
      completion_tokens: number;
      cached_tokens: number;
      recall_debug: string;
      gate_decisions: string;
      effects: string;
      persona_id: string;
      parameters_json: string;
    };
    expect(row.route).toBe('chat');
    expect(JSON.parse(row.node_path)).toHaveLength(8);
    expect(JSON.parse(row.segment_tokens)).toHaveLength(4);
    expect(row.prompt_tokens).toBe(105);
    expect(row.completion_tokens).toBe(20);
    expect(row.cached_tokens).toBe(64);
    expect(JSON.parse(row.recall_debug).paths).toHaveLength(5);
    expect(JSON.parse(row.gate_decisions)[0]).toMatchObject({ deduction: 0.2 });
    expect(JSON.parse(row.effects)).toEqual([{ type: 'reply.send', ok: true }]);
    expect(row.persona_id).toBe('persona-1');
    expect(JSON.parse(row.parameters_json)).toEqual({ temperature: 0.6 });
  });

  it('ENGINE-06: replay 精确按 traceId 命中源轨迹，真实门控/召回/编译且 turn_traces 行数严格不变', async () => {
    const { db } = setup();
    const seq = seedAtom(db, { id: 'mem-1', scopeKey: SCOPE, content: '原始刺激里的咖啡记忆', createdAt: NOW - 10 });
    indexAtomFts(db, { seq, content: '原始刺激里的咖啡记忆' });
    // 同一 impulse 有两条轨迹：旧实现按 started_at DESC 取"最新"，分叉链会自我漂移。
    recordTurnTrace(db, trace({ id: 'trace-old', startedAt: NOW - 100 }));
    recordTurnTrace(db, trace({ id: 'trace-new', startedAt: NOW }));
    const before = counts(db);
    const service = createReplayService({ db, recall: createRecallService(db), workingMemory: createWorkingMemoryAssembler(db, { recentHistory: createRecentHistoryService(db) }) });

    const result = await service.replay({ traceId: 'trace-old', overrides: { text: '原始刺激里的咖啡记忆' } });
    expect(result.dryRun).toBe(true);
    expect(result.persisted).toBe(false);
    expect(result.sourceTraceId).toBe('trace-old');
    expect(result.predictedRoute).toBe('chat');
    expect(result.gateDecisions.map((gate) => gate.node)).toEqual([
      'wake_or_pulse_gate',
      'governance_gate',
      'safety_gate',
    ]);
    expect(result.segments).toHaveLength(4);
    expect(result.segments.map((segment) => segment.index)).toEqual([1, 2, 3, 4]);
    expect(result.segments[0]?.name).toBe('stable_anchor');
    expect(result.recallHits.length).toBeGreaterThan(0);
    expect(result.diffSummary.originalRecallHits).toBe(3);
    expect(result.diffSummary.previewRecallHits).toBe(result.recallHits.length);
    expect(result.diffSummary.segments).toHaveLength(4);
    // 诚实预演的核心断言：不写任何假轨迹、不动 atoms/links。
    expect(counts(db)).toMatchObject({
      atoms: before.atoms,
      links: before.links,
      feedback: before.feedback,
      traces: before.traces,
    });
  });

  it('ENGINE-06: 覆写模拟条件会真实改变门控判定（不再写 replayed 假轨迹）', async () => {
    const { db } = setup();
    recordTurnTrace(db, trace());
    const before = counts(db);
    const service = createReplayService({ db, recall: createRecallService(db), workingMemory: createWorkingMemoryAssembler(db, { recentHistory: createRecentHistoryService(db) }) });

    const result = await service.replay({
      traceId: 'trace-1',
      overrides: { text: '没有 @ 的群聊', isAtBot: false },
    });
    expect(result.predictedRoute).toBe('observe');
    expect(result.gateDecisions[0]).toMatchObject({ allowed: false, reason: 'unwoken_group_observe' });
    expect(result.diffSummary.routeChanged).toBe(true);
    expect(result.segments).toHaveLength(0);
    expect(counts(db).traces).toBe(before.traces);
  });

  it('uses the global default only when a replay has no available trace persona', async () => {
    const { db } = setup();
    const store = createPersonaStore(db);
    store.create({ id: 'global', name: '全局角色', body: '全局角色提示词', memoryMode: 'persona' });
    store.setDefault('global');
    const content = '全局角色的咖啡记忆';
    const seq = seedAtom(db, { id: 'global-memory', personaId: 'global', scopeKey: SCOPE, content, createdAt: NOW - 10 });
    indexAtomFts(db, { seq, content });
    recordTurnTrace(db, trace({ id: 'original-persona' }));
    recordTurnTrace(db, trace({ id: 'missing-persona', personaId: undefined }));
    const service = createReplayService({ db, recall: createRecallService(db), workingMemory: createWorkingMemoryAssembler(db, { recentHistory: createRecentHistoryService(db) }) });

    const original = await service.replay({ traceId: 'original-persona', overrides: { text: content } });
    expect(original.recallHits).toEqual([]);
    const fallback = await service.replay({ traceId: 'missing-persona', overrides: { text: content } });
    expect(fallback.recallHits.map((hit) => hit.atomId)).toEqual(['global-memory']);
  });

  it('ENGINE-06: 未知 traceId 直接报错，不会回退到最新轨迹', async () => {
    const { db } = setup();
    recordTurnTrace(db, trace());
    const service = createReplayService({ db, recall: createRecallService(db), workingMemory: createWorkingMemoryAssembler(db, { recentHistory: createRecentHistoryService(db) }) });
    await expect(service.replay({ traceId: 'trace-missing' })).rejects.toThrow(/trace not found/);
    await expect(service.replay({ traceId: '' })).rejects.toThrow('traceId is required');
  });

  it('ENGINE-06: listTraces 可按 scope 读取历史轨迹', async () => {
    const { db } = setup();
    recordTurnTrace(db, trace({ id: 'trace-1', impulseId: 'impulse-1' }));
    recordTurnTrace(db, trace({ id: 'trace-2', impulseId: 'impulse-2', scopeKey: SCOPE }));
    const service = createReplayService({ db, recall: createRecallService(db), workingMemory: createWorkingMemoryAssembler(db, { recentHistory: createRecentHistoryService(db) }) });

    const traces = service.listTraces(SCOPE, 10);
    expect(traces.map((item) => item.impulseId)).toEqual(
      expect.arrayContaining(['impulse-1', 'impulse-2']),
    );
  });
});
