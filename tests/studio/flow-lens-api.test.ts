import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScopeKey, TurnTraceRecord, UnifiedImpulse } from '../../src/contracts.ts';
import { recordTurnTrace } from '../../src/engine/replay.ts';
import { createExplicitStateGraph } from '../../src/engine/graph.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const SCOPE = 'qq:group:100' as ScopeKey;

function trace(id: string, overrides: Partial<TurnTraceRecord> = {}): TurnTraceRecord {
  const impulse: UnifiedImpulse = {
    id: `imp-${id}`,
    kind: 'message',
    scopeKey: SCOPE,
    chatType: 'group',
    network: 'qq',
    senderId: 'u1',
    text: '原始刺激',
    isAtBot: true,
    receivedAt: NOW,
  };
  return {
    id,
    impulseId: impulse.id,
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
    segmentTokens: [],
    promptTokens: 10,
    completionTokens: 2,
    cachedTokens: 4,
    gateDecisions: [],
    effects: [{ type: 'reply.send', ok: true }],
    impulse,
    outcome: 'committed',
    startedAt: NOW,
    finishedAt: NOW + 1,
    ...overrides,
  };
}

describe('STUDIO-04 Flow Lens 数据契约', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup() {
    const db = openLedgerDb();
    cleanups.push(() => {
      db.close();
    });
    return { db, api: createCognitiveApi({ db, cognitive: createCognitiveLedger(db), graph: createExplicitStateGraph() }) };
  }

  it('STUDIO-04: topology 直出 8 节点真实拓扑与终端', async () => {
    const { api } = setup();
    const response = await api.handle({ method: 'GET', path: '/api/cognitive/topology' });
    expect(response.status).toBe(200);
    const body = response.body as {
      topology: { nodes: Array<{ id: string; label: string }>; edges: unknown[]; terminals: unknown[]; entry: string };
    };
    expect(body.topology.nodes).toHaveLength(8);
    expect(body.topology.nodes.map((node) => node.label)).toContain('SafetyGate');
    expect(body.topology.entry).toBe('ingest_enrich');
    expect(body.topology.edges.length).toBeGreaterThan(0);
    expect(body.topology.terminals.length).toBeGreaterThan(0);
  });

  it('STUDIO-04: traces 列表/详情返回节点路径、4段 token 与五路 recallDebug', async () => {
    const { db, api } = setup();
    recordTurnTrace(db, trace('trace-1'));
    const list = await api.handle({
      method: 'GET',
      path: '/api/cognitive/traces',
      query: { scopeKey: SCOPE, limit: '10' },
    });
    expect(list.status).toBe(200);
    const listBody = list.body as { items: Array<{ id: string; nodePath: string[] }>; total: number };
    expect(Object.keys(listBody).sort()).toEqual(['items', 'limit', 'offset', 'total']);
    expect(listBody.total).toBe(1);
    expect(listBody.items[0]?.nodePath).toHaveLength(8);

    const detail = await api.handle({ method: 'GET', path: '/api/cognitive/traces/trace-1' });
    expect(detail.status).toBe(200);
    const detailBody = detail.body as { trace: { id: string; outcome: string; impulse: { id: string } } };
    expect(detailBody.trace.id).toBe('trace-1');
    expect(detailBody.trace.impulse.id).toBe('imp-trace-1');
  });

  it('STUDIO-04: traces 支持 scopeKey/route/outcome/q/limit/offset 多维筛选并返回 total', async () => {
    const { db, api } = setup();
    recordTurnTrace(db, trace('trace-ok'));
    recordTurnTrace(db, trace('trace-blocked', { outcome: 'blocked', error: 'session_denied' }));
    recordTurnTrace(db, trace('trace-failed', { outcome: 'failed', error: 'llm timeout' }));
    recordTurnTrace(db, trace('trace-other-scope', { scopeKey: 'qq:group:999' as ScopeKey }));

    const failed = await api.handle({
      method: 'GET',
      path: '/api/cognitive/traces',
      query: { scopeKey: SCOPE, outcome: 'error', limit: '10', offset: '0' },
    });
    expect(failed.status).toBe(200);
    const failedBody = failed.body as { items: Array<{ id: string; error?: string }>; total: number };
    expect(failedBody.total).toBe(1);
    expect(failedBody.items.map((item) => item.id)).toEqual(['trace-failed']);

    const blocked = await api.handle({
      method: 'GET',
      path: '/api/cognitive/traces',
      query: { scopeKey: SCOPE, outcome: 'blocked', q: 'session', route: 'chat' },
    });
    expect((blocked.body as { total: number }).total).toBe(1);
    expect((blocked.body as { items: Array<{ id: string }> }).items[0]?.id).toBe('trace-blocked');

    const paged = await api.handle({
      method: 'GET',
      path: '/api/cognitive/traces',
      query: { scopeKey: SCOPE, limit: '1', offset: '1' },
    });
    const pagedBody = paged.body as { items: unknown[]; total: number; offset: number };
    expect(pagedBody.items).toHaveLength(1);
    expect(pagedBody.total).toBe(3);
    expect(pagedBody.offset).toBe(1);

    const badOutcome = await api.handle({
      method: 'GET',
      path: '/api/cognitive/traces',
      query: { outcome: 'nope' },
    });
    expect(badOutcome.status).toBe(400);
  });

  it('STUDIO-04: fork 诚实预演零污染，不写假轨迹、不写 atoms', async () => {
    const { db, api } = setup();
    seedAtom(db, { id: 'existing', scopeKey: SCOPE, content: '已有记忆' });
    recordTurnTrace(db, trace('trace-1'));
    const beforeAtoms = (db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c;
    const beforeTraces = (db.prepare('SELECT COUNT(*) AS c FROM turn_traces').get() as { c: number }).c;

    const response = await api.handle({
      method: 'POST',
      path: '/api/cognitive/traces/trace-1/fork',
      body: { overrides: { text: '分叉刺激' } },
    });
    expect(response.status).toBe(200);
    const body = response.body as {
      dryRun: true;
      persisted: false;
      sourceTraceId: string;
      predictedRoute: string;
      gateDecisions: Array<{ node: string; allowed: boolean }>;
      segments: unknown[];
      recallHits: unknown[];
      diffSummary: { originalRoute: string; predictedRoute: string; segments: unknown[] };
    };
    expect(body.dryRun).toBe(true);
    expect(body.persisted).toBe(false);
    expect(body.sourceTraceId).toBe('trace-1');
    expect(body.predictedRoute).toBe('chat');
    expect(body.gateDecisions.map((gate) => gate.node)).toEqual([
      'wake_or_pulse_gate',
      'governance_gate',
      'safety_gate',
    ]);
    expect(body.diffSummary.segments).toHaveLength(4);
    expect((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c).toBe(beforeAtoms);
    expect((db.prepare('SELECT COUNT(*) AS c FROM turn_traces').get() as { c: number }).c).toBe(beforeTraces);
  });
});
