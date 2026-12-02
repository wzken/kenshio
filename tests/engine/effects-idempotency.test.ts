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
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

/**
 * 波次 3 · P1-6：`reply.send` 幂等防重发。
 * 真实 SQLite + 真实 outbox 表；用触发器制造"投递成功后落库失败"。
 */
const SCOPE = 'qq:group:100' as ScopeKey;
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

function receipt(scopeKey: ScopeKey, messageId: string): DeliveryReceipt {
  return {
    ok: true,
    adapterId: 'onebot',
    endpoint: 'onebot:group:100' as Endpoint,
    scopeKey,
    messageId,
    degraded: [],
    latencyMs: 1,
  };
}

describe('W3-01 reply.send 幂等 outbox', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(deliverImpl?: (req: DeliveryRequest) => Promise<DeliveryReceipt>) {
    const db: Database = openLedgerDb();
    cleanups.push(() => db.close());
    let seq = 0;
    const deliver = vi.fn(async (req: DeliveryRequest) => {
      seq += 1;
      if (deliverImpl) return deliverImpl(req);
      return receipt(req.scopeKey, `msg-${seq}`);
    });
    const effects = createEffectDispatcher({ db, platform: { deliver } as unknown as Pick<PlatformManager, 'deliver'> });
    return { db, deliver, effects };
  }

  function failAtomInsertOnce(db: Database, content: string): void {
    db.exec(
      `CREATE TRIGGER trg_w3_boom BEFORE INSERT ON atoms
       WHEN NEW.kind = 'utterance' AND NEW.content = '${content}'
       BEGIN SELECT RAISE(ABORT, 'w3 boom'); END;`,
    );
  }

  it('W3-01: 投递成功但落库失败 -> 重试只补写 atoms、deliver 只调用 1 次', async () => {
    const { db, deliver, effects } = setup();
    const effect: KernelEffect = {
      type: 'reply.send',
      scopeKey: SCOPE,
      content: { text: 'boom' },
      impulseId: 'imp-1',
    };
    failAtomInsertOnce(db, 'boom');

    const first = await effects.dispatch([effect]);
    expect(first[0]!.ok).toBe(false);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((db.prepare("SELECT COUNT(*) AS c FROM atoms WHERE kind='utterance'").get() as { c: number }).c).toBe(0);
    const outbox = db.prepare('SELECT status, message_id, atom_id FROM effect_outbox').get() as {
      status: string; message_id: string | null; atom_id: string | null;
    };
    expect(outbox.status).toBe('delivered');
    expect(outbox.message_id).toBe('msg-1');
    expect(outbox.atom_id).toBeNull();

    db.exec('DROP TRIGGER trg_w3_boom');
    const second = await effects.dispatch([effect]);
    expect(second[0]!.ok).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((db.prepare("SELECT COUNT(*) AS c FROM atoms WHERE kind='utterance'").get() as { c: number }).c).toBe(1);

    const third = await effects.dispatch([effect]);
    expect(third[0]!.ok).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((db.prepare("SELECT COUNT(*) AS c FROM atoms WHERE kind='utterance'").get() as { c: number }).c).toBe(1);
  });

  it('W3-01: 补齐落库时同步 ack 跟进原子', async () => {
    const { db, deliver, effects } = setup();
    db.prepare(
      `INSERT INTO atoms (id, kind, scope_key, visibility, content, directive_json, meta, created_at)
       VALUES ('fu-1', 'directive', ?, 'group_shared', '跟进', ?, '{}', ?)`,
    ).run(SCOPE, JSON.stringify({ kind: 'followup', dueAt: NOW, status: 'pending', attempts: 0 }), NOW);
    const effect: KernelEffect = {
      type: 'reply.send',
      scopeKey: SCOPE,
      content: { text: 'boom2' },
      impulseId: 'imp-2',
      followupAtomIds: ['fu-1'],
    };
    failAtomInsertOnce(db, 'boom2');
    expect((await effects.dispatch([effect]))[0]!.ok).toBe(false);
    db.exec('DROP TRIGGER trg_w3_boom');

    expect((await effects.dispatch([effect]))[0]!.ok).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    const directive = JSON.parse(
      (db.prepare("SELECT directive_json FROM atoms WHERE id='fu-1'").get() as { directive_json: string }).directive_json,
    ) as { status: string };
    expect(directive.status).toBe('acked');
  });

  it('W3-01: 并发同一条 effect 只投递一次，另一路返回 effect_in_flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { deliver, effects } = setup(async (req) => {
      await gate;
      return receipt(req.scopeKey, 'msg-gated');
    });
    const effect: KernelEffect = {
      type: 'reply.send',
      scopeKey: SCOPE,
      content: { text: '并发' },
      impulseId: 'imp-3',
    };

    const first = effects.dispatch([effect]);
    const second = await effects.dispatch([effect]);
    expect(second[0]!.ok).toBe(false);
    expect(second[0]!.error).toBe('effect_in_flight');

    release();
    const done = await first;
    expect(done[0]!.ok).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('W3-01: 不同正文/不同 impulse 生成不同幂等键，各自投递', async () => {
    const { db, deliver, effects } = setup();
    await effects.dispatch([
      { type: 'reply.send', scopeKey: SCOPE, content: { text: 'A' }, impulseId: 'imp-a' },
      { type: 'reply.send', scopeKey: SCOPE, content: { text: 'B' }, impulseId: 'imp-b' },
    ]);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect((db.prepare('SELECT COUNT(*) AS c FROM effect_outbox').get() as { c: number }).c).toBe(2);
  });
});
