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
import { createEffectDispatcher, TRANSPORT_OUTBOX_MAX_ROWS } from '../../src/engine/effects.ts';
import { forallAsync } from '../helpers/property.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { invalidateRecordedSource } from '../../src/ledger/turn-continuity.ts';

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

  it('rechecks the original secondary input on repair even if the retry omits that source', async () => {
    const { db, deliver, effects } = setup();
    const scopeKey = 'telegram:group:-22';
    for (const id of ['first', 'second']) seedAtom(db, { id, scopeKey, authorId: '7', adapterId: 'telegram', messageId: id,
      meta: { origin: 'inbound', impulseId: id, threadId: '9' } });
    const effect = { type: 'reply.send', scopeKey, impulseId: 'first', sourceImpulseIds: ['first', 'second'],
      content: { text: 'original reply' }, idempotencyKey: 'after-edit' } as const;
    failAtomInsertOnce(db, 'original reply');
    expect((await effects.dispatch([effect]))[0]?.ok).toBe(false);
    db.exec('DROP TRIGGER trg_w3_boom');
    expect(invalidateRecordedSource(db, createPrivacyWall(db), scopeKey, { kind: 'edit', scopeKey, platform: 'telegram',
      senderId: '7', messageId: 'second', threadId: '9' })).toBe(true);
    const restart = createEffectDispatcher({ db });
    const [repaired] = await restart.dispatch([{ ...effect, sourceImpulseIds: ['first'], content: { text: 'not the original' } }]);
    expect(repaired?.ok).toBe(true);
    expect(deliver).toHaveBeenCalledOnce();
    const row = db.prepare<[string], { content: string; meta: string }>('SELECT content,meta FROM atoms WHERE id=?')
      .get(repaired!.atomIds[0]!)!;
    expect(row.content).toBe('original reply');
    expect(JSON.parse(row.meta)).toMatchObject({ impulseId: 'first', sourceImpulseIds: ['first', 'second'], modelUse: 'edited' });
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

  it('recovers the first confirmed reply and its ledger metadata after dispatcher restart', async () => {
    const { db, deliver } = setup();
    const original = createEffectDispatcher({ db, platform: { deliver }, now: () => NOW });
    const effect = { type: 'reply.send', scopeKey: SCOPE, deliveryScopeKey: 'qq:group:200',
      adapterId: 'onebot', personaId: 'brain', impulseId: 'original-impulse', idempotencyKey: 'confirmed-reply',
      content: { segments: ['original', ' reply'] }, followupAtomIds: ['original-followup'] } as const;
    const addFollowup = db.prepare(`INSERT INTO atoms(id,kind,scope_key,visibility,content,directive_json,created_at)
      VALUES (?, 'directive', ?, 'group_shared', '', '{"status":"pending"}', ?)`);
    addFollowup.run('original-followup', SCOPE, NOW);
    addFollowup.run('unrelated-followup', SCOPE, NOW);
    failAtomInsertOnce(db, 'original reply');
    expect((await original.dispatch([effect]))[0]?.ok).toBe(false);
    db.exec('DROP TRIGGER trg_w3_boom');
    const restart = createEffectDispatcher({ db, now: () => NOW + 5000 });
    const changed = { ...effect, adapterId: 'other', impulseId: 'other', content: { text: 'changed reply' },
      followupAtomIds: ['unrelated-followup'] };
    expect((await restart.dispatch([{ ...changed, personaId: 'other' }]))[0]?.error).toBe('effect_reply_scope_mismatch');
    const [first, second] = await Promise.all([restart.dispatch([changed]), restart.dispatch([changed])]);
    expect(first[0]).toMatchObject({ ok: true, receipt: { adapterId: 'onebot', messageId: 'msg-1' } });
    expect(second[0]?.atomIds).toEqual(first[0]?.atomIds);
    expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: effect.content }));
    expect(db.prepare(`SELECT content, scope_key, persona_id, created_at, json_extract(meta, '$.impulseId') AS impulse
      FROM atoms WHERE kind = 'utterance'`).all()).toEqual([
      { content: 'original reply', scope_key: SCOPE, persona_id: 'brain', created_at: NOW, impulse: 'original-impulse' },
    ]);
    expect(db.prepare(`SELECT id, json_extract(directive_json, '$.status') AS status
      FROM atoms WHERE kind = 'directive' ORDER BY id`).all()).toEqual([
      { id: 'original-followup', status: 'acked' }, { id: 'unrelated-followup', status: 'pending' },
    ]);
  });

  it.each(['throw', 'unknown receipt', 'definite failure'] as const)('settles an ordinary reply after %s', async (kind) => {
    let attempts = 0;
    const { db, deliver } = setup(async ({ scopeKey }) => {
      if (++attempts > 1) return receipt(scopeKey, 'success');
      if (kind === 'throw') throw new Error('lost acknowledgment');
      return { ...receipt(scopeKey, ''), ok: false, error: 'failed', ...(kind === 'unknown receipt' ? { deliveryUnknown: true } : {}) };
    });
    const original = createEffectDispatcher({ db, platform: { deliver }, now: () => NOW });
    const retry = createEffectDispatcher({ db, platform: { deliver }, now: () => NOW + 300_000 });
    const effect = { type: 'reply.send', scopeKey: SCOPE, idempotencyKey: 'ordinary', content: { text: 'Hi' } } as const;
    expect((await original.dispatch([effect]))[0]?.error).toBe(kind === 'definite failure' ? 'failed' : 'effect_delivery_unknown');
    const result = (await retry.dispatch([effect]))[0];
    if (kind === 'definite failure') {
      expect(result?.ok).toBe(true);
      expect(deliver).toHaveBeenCalledTimes(2);
    } else {
      expect(result?.error).toBe('effect_delivery_unknown');
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(db.prepare('SELECT 1 FROM atoms').get()).toBeUndefined();
    }
  });

  it('fails closed on a confirmed legacy row without a reply snapshot and an orphaned sending row', async () => {
    const { db, deliver } = setup();
    const insert = db.prepare(`INSERT INTO effect_outbox(scope_key,idempotency_key,status,created_at,updated_at)
      VALUES (?, ?, ?, ?, ?)`);
    insert.run(SCOPE, 'legacy', 'delivered', NOW, NOW);
    insert.run(SCOPE, 'orphaned', 'sending', NOW, NOW);
    const effects = createEffectDispatcher({ db, platform: { deliver }, now: () => NOW + 300_000 });
    const probe = (idempotencyKey: string) => ({ type: 'reply.send', scopeKey: SCOPE, idempotencyKey, content: { text: 'Hi' } } as const);
    const result = await effects.dispatch([probe('legacy'), probe('orphaned')]);
    expect(result.map(({ error }) => error)).toEqual(['effect_reply_snapshot_unavailable', 'effect_delivery_unknown']);
    expect(deliver).not.toHaveBeenCalled();
    expect(db.prepare('SELECT 1 FROM atoms').get()).toBeUndefined();
  });

  it('fences both new work and late adapter success after the dispatcher lifetime ends', async () => {
    const gate = Promise.withResolvers<DeliveryReceipt>();
    const { db, deliver } = setup(() => gate.promise);
    const lifetime = new AbortController();
    const effects = createEffectDispatcher({ db, platform: { deliver }, now: () => NOW, lifetime: lifetime.signal });
    const effect = { type: 'reply.send', scopeKey: SCOPE, content: { text: 'hi' }, idempotencyKey: 'slow-reply' } as const;
    const pending = effects.dispatch([effect]);
    const concurrent = createEffectDispatcher({ db, platform: { deliver }, now: () => NOW + 300_000 });
    expect((await concurrent.dispatch([effect]))[0]?.error).toBe('effect_in_flight');
    lifetime.abort();
    expect(db.prepare('SELECT status FROM effect_outbox').pluck().get()).toBe('delivery_unknown');
    expect((await pending)[0]?.error).toBe('effect_delivery_unknown');
    gate.resolve(receipt(SCOPE, 'late'));
    await gate.promise;
    expect((await effects.dispatch([{ ...effect, idempotencyKey: 'new-reply' }]))[0]?.error).toBe('delivery_cancelled');
    expect((await concurrent.dispatch([effect]))[0]?.error).toBe('effect_delivery_unknown');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT 1 FROM atoms').get()).toBeUndefined();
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

  it('distinguishes media payloads and deduplicates equivalent retries across key order', async () => {
    const { deliver, effects, db } = setup();
    let run = 0;
    await forallAsync('reply-effect-content-identity', (rng) => ({
      slug: rng.string('abcdef0123456789', 2, 20),
      text: rng.string('abc 中文', 1, 24),
    }), async ({ slug, text }) => {
      const effect = { type: 'reply.send', scopeKey: SCOPE, impulseId: `media-${run++}` } as const;
      const a = `https://example.test/${slug}-a`;
      const b = `https://example.test/${slug}-b`;
      const markdown = `${slug}.md`;
      const outcomes = await effects.dispatch([
        { ...effect, content: { images: [`${a},${b}`] } },
        { ...effect, content: { images: [a, b] } },
        { ...effect, content: { images: [b, a] } },
        { ...effect, content: { videos: [`${slug}-a.mp4`] } },
        { ...effect, content: { videos: [`${slug}-b.mp4`] } },
        { ...effect, content: { text, deliverables: [{ path: markdown, kind: 'markdown' }] } },
        { ...effect, content: { deliverables: [{ kind: 'markdown', path: markdown }], text } },
        { ...effect, content: { text, deliverables: [{ path: `${slug}-other.md`, kind: 'markdown' }] } },
      ]);
      expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
      const ids = outcomes.map((outcome) => outcome.receipt?.messageId);
      expect(ids.every(Boolean)).toBe(true);
      expect(ids[6]).toBe(ids[5]);
      expect(new Set(ids).size).toBe(7);
      expect(deliver).toHaveBeenCalledTimes(run * 7);
      expect(db.prepare('SELECT COUNT(*) FROM effect_outbox').pluck().get()).toBe(run * 7);
    }, { runs: 16 });
  });

  it('deduplicates transport-only effects by scope and adapter without writing atoms', async () => {
    const { db, deliver, effects } = setup();
    const effect = {
      type: 'message.deliver', scopeKey: SCOPE, adapterId: 'onebot', idempotencyKey: 'terminal-1',
      content: { text: 'result' },
    } as const;
    const outcomes = await effects.dispatch([
      effect,
      effect,
      { ...effect, adapterId: 'milky' },
      { ...effect, scopeKey: 'qq:group:200' },
    ]);
    expect(deliver).toHaveBeenCalledTimes(3);
    expect(outcomes.map((outcome) => outcome.receipt?.messageId)).toEqual(['msg-1', 'msg-1', 'msg-2', 'msg-3']);
    expect(outcomes.every((outcome) => outcome.ok && outcome.atomIds.length === 0)).toBe(true);
    expect(db.prepare('SELECT 1 FROM atoms LIMIT 1').get()).toBeUndefined();
  });

  it('retains uncertain transport claims across dispatcher recreation and the stale-send window', async () => {
    const { db, deliver, effects } = setup(async (req) => ({
      ...receipt(req.scopeKey, 'unused'), ok: false, deliveryUnknown: true, error: 'ack timeout',
    }));
    const effect = {
      type: 'message.deliver', scopeKey: SCOPE, idempotencyKey: 'terminal-2', content: { text: 'result' },
    } as const;
    expect((await effects.dispatch([effect]))[0]).toMatchObject({ ok: false, error: 'effect_delivery_unknown' });
    const recreated = createEffectDispatcher({ db, platform: { deliver }, now: () => Date.now() + 300_000 });
    expect((await recreated.dispatch([effect]))[0]).toMatchObject({ ok: false, error: 'effect_delivery_unknown' });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('keeps an open-loop send uncertain after external acceptance and crash before the local receipt', async () => {
    const { db, deliver, effects } = setup();
    const effect = { type: 'reply.send', scopeKey: SCOPE, impulseId: 'loop',
      idempotencyKey: 'proactive:openloop:loop', content: { text: '答辩怎么样？' } } as const;
    db.exec(`CREATE TRIGGER simulate_crash BEFORE UPDATE ON effect_outbox WHEN NEW.status = 'delivered'
      BEGIN SELECT RAISE(ABORT, 'local acknowledgment interrupted'); END;`);
    expect((await effects.dispatch([effect]))[0]).toMatchObject({ ok: false, error: 'effect_delivery_unknown' });
    db.exec('DROP TRIGGER simulate_crash');
    expect(db.prepare('SELECT status FROM effect_outbox').pluck().get()).toBe('sending');
    const restarted = createEffectDispatcher({ db, platform: { deliver }, now: () => Date.now() + 300_000 });
    expect((await restarted.dispatch([effect]))[0]?.error).toBe('effect_delivery_unknown');
    expect(db.prepare('SELECT status FROM effect_outbox').pluck().get()).toBe('delivery_unknown');
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('retains an ambiguous adapter receipt for a proactive reminder', async () => {
    const { db, effects, deliver } = setup(async (req) => ({ ...receipt(req.scopeKey, ''), ok: false, deliveryUnknown: true }));
    const effect = { type: 'reply.send', scopeKey: SCOPE, impulseId: 'loop',
      idempotencyKey: 'proactive:openloop:loop', content: { text: '答辩怎么样？' } } as const;
    await effects.dispatch([effect]);
    expect((await effects.dispatch([effect]))[0]?.error).toBe('effect_delivery_unknown');
    expect(db.prepare('SELECT status FROM effect_outbox').pluck().get()).toBe('delivery_unknown');
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('bounds transport claims without evicting unexpired keys at capacity', async () => {
    const { db, deliver, effects } = setup();
    const effect = {
      type: 'message.deliver', scopeKey: SCOPE, idempotencyKey: 'first', content: { text: 'result' },
    } as const;
    await effects.dispatch([effect]);
    db.prepare(`WITH RECURSIVE seq(n) AS (
      VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < ?
    ) INSERT INTO effect_outbox(scope_key, idempotency_key, status, created_at, updated_at)
      SELECT ?, 'message.deliver:seed-' || n, 'sending', ?, ? FROM seq`)
      .run(TRANSPORT_OUTBOX_MAX_ROWS - 1, SCOPE, NOW, NOW);
    const blocked = await effects.dispatch([{ ...effect, idempotencyKey: 'at-capacity' }]);
    expect(blocked[0]).toMatchObject({ ok: false, error: 'effect_outbox_full' });
    expect((await effects.dispatch([effect]))[0]).toMatchObject({ ok: true, receipt: { messageId: 'msg-1' } });
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
