import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from 'better-sqlite3';
import type {
  DeliveryReceipt,
  DeliveryRequest,
  Endpoint,
  KernelEffect,
  PlatformManager,
  ScopeKey,
} from '../../src/contracts.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const SCOPE = 'qq:group:100' as ScopeKey;

function receipt(ok: boolean, scopeKey = SCOPE): DeliveryReceipt {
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

function setup(ok = true) {
  const db = openLedgerDb();
  const deliver = vi.fn(async (request: DeliveryRequest) => receipt(ok, request.scopeKey));
  const platform = { deliver } as unknown as Pick<PlatformManager, 'deliver'>;
  const personas = createPersonaStore(db);
  const dispatcher = createEffectDispatcher({ db, platform, personas, now: () => NOW });
  return { db, deliver, dispatcher, personas };
}

describe('ENGINE-03 统一 EffectDispatcher', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function open(ok = true) {
    const created = setup(ok);
    cleanups.push(() => created.db.close());
    return created;
  }

  it('ENGINE-03: reply.send 成功才原子回写 atoms 并 ack 跟进', async () => {
    const { db, deliver, dispatcher } = open(true);
    seedAtom(db, {
      id: 'followup-1',
      kind: 'directive',
      directiveJson: JSON.stringify({
        kind: 'followup',
        dueAt: NOW,
        reason: '问候',
        status: 'pending',
      }),
    });

    const outcomes = await dispatcher.dispatch([
      {
        type: 'reply.send',
        scopeKey: SCOPE,
        content: { text: '晚上好' },
        impulseId: 'impulse-1',
        followupAtomIds: ['followup-1'],
      },
    ]);

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ ok: true, receipt: { ok: true } });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]?.[0].scopeKey).toBe(SCOPE);
    expect(
      db.prepare("SELECT COUNT(*) AS c FROM atoms WHERE content = '晚上好'").get(),
    ).toMatchObject({ c: 1 });
    const directive = db
      .prepare('SELECT directive_json FROM atoms WHERE id = ?')
      .pluck()
      .get('followup-1') as string;
    expect(JSON.parse(directive)).toMatchObject({ status: 'acked' });
  });

  it('ENGINE-03: DeliveryReceipt.ok=false 不写回复原子且不 ack 跟进', async () => {
    const { db, dispatcher } = open(false);
    seedAtom(db, {
      id: 'followup-1',
      kind: 'directive',
      directiveJson: JSON.stringify({
        kind: 'followup',
        dueAt: NOW,
        reason: '问候',
        status: 'pending',
      }),
    });
    const before = (db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c;

    const outcomes = await dispatcher.dispatch([
      {
        type: 'reply.send',
        scopeKey: SCOPE,
        content: { text: '不应落库' },
        followupAtomIds: ['followup-1'],
      },
    ]);
    expect(outcomes[0]?.ok).toBe(false);
    expect((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c).toBe(before);
    const directive = db
      .prepare('SELECT directive_json FROM atoms WHERE id = ?')
      .pluck()
      .get('followup-1') as string;
    expect(JSON.parse(directive)).toMatchObject({ status: 'pending' });
  });

  it('ENGINE-03: memory.upsert/memory.supersede 统一执行', async () => {
    const { db, dispatcher } = open();
    seedAtom(db, {
      id: 'old-claim',
      kind: 'claim',
      content: '用户喜欢拿铁',
      subjectKey: 'drink',
      anchors: ['咖啡'],
    });

    const outcomes = await dispatcher.dispatch([
      {
        type: 'memory.upsert',
        scopeKey: SCOPE,
        visibility: 'group_shared',
        content: '用户喜欢咖啡',
        atomKind: 'claim',
        subjectKey: 'drink',
        anchors: ['咖啡'],
      },
      {
        type: 'memory.supersede',
        scopeKey: SCOPE,
        visibility: 'group_shared',
        content: '用户现在喜欢美式',
        subjectKey: 'drink',
        anchors: ['咖啡', '美式'],
        targetAtomId: 'old-claim',
      },
    ] as KernelEffect[]);

    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true]);
    expect(
      db.prepare("SELECT COUNT(*) AS c FROM atoms WHERE kind = 'claim'").get(),
    ).toMatchObject({ c: 3 });
    expect(
      (db.prepare('SELECT is_active FROM atoms WHERE id = ?').get('old-claim') as { is_active: number })
        .is_active,
    ).toBe(0);
  });

  it('ENGINE-03: graph.upsert/persona.bind/followup.schedule 统一执行', async () => {
    const { db, dispatcher, personas } = open();
    seedAtom(db, { id: 'u-1', content: '一' });
    seedAtom(db, { id: 'u-2', content: '二' });
    personas.create({ id: 'persona-1', name: '栞汐', body: '你是栞汐' });

    const outcomes = await dispatcher.dispatch([
      {
        type: 'graph.upsert',
        scopeKey: SCOPE,
        visibility: 'group_shared',
        srcId: 'u-1',
        dstId: 'u-2',
        relation: 'RELATES',
        evidence: '同群',
      },
      { type: 'persona.bind', sessionId: SCOPE, personaId: 'persona-1' },
      {
        type: 'followup.schedule',
        scopeKey: SCOPE,
        visibility: 'group_shared',
        dueAt: NOW + 60_000,
        reason: '稍后跟进',
      },
    ]);

    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true, true]);
    expect(
      db
        .prepare("SELECT 1 AS hit FROM links WHERE relation = 'RELATES' AND src_id = 'u-1'")
        .get(),
    ).toBeTruthy();
    expect(personas.personaForSession(SCOPE)?.id).toBe('persona-1');
    const directive = db
      .prepare("SELECT directive_json FROM atoms WHERE kind = 'directive'")
      .pluck()
      .get() as string;
    expect(JSON.parse(directive)).toMatchObject({ kind: 'followup', reason: '稍后跟进' });
  });
});
