import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatResult, LlmService, ScopeKey } from '../../src/contracts.ts';
import { createReconciliation } from '../../src/ledger/reconciliation.ts';
import { indexAtomFts, VECTOR_INDEX_MARKER } from '../../src/ledger/indexes.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { setLedgerMetaValue } from '../../src/ledger/schema.ts';
import { advanceLedgerCursor, readLedgerCursor } from '../../src/ledger/maintenance-store.ts';
import { resolveMemoryReview } from '../../src/ledger/review-resolution.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { openLedgerDb, openVectorLedgerDb, insertVector, seedAtom, type TestDb } from './ledger-test-utils.ts';

const now = 1_800_000_000_000;
const budget = () => ({ day: '2027-01-15', limit: 1000, spent: 0, remaining: 1000 });
const answer = (decision = 'duplicate', sourceIds = ['utter-first', 'utter-second']): ChatResult => ({ text: JSON.stringify({ decision, winnerId: 'second', sourceIds, reason: 'Evidence supports the second claim.' }) });

function seed(db: TestDb, id: string, options: Parameters<typeof seedAtom>[1] = { id }) {
  const partition = { scopeKey: options.scopeKey, visibility: options.visibility, personaId: options.personaId };
  seedAtom(db, { ...partition, id: `utter-${id}`, content: `Source for ${id}`, createdAt: now - 100 });
  const seq = seedAtom(db, { ...partition, kind: 'claim', content: 'likes tea', subjectKey: 'user:drink', createdAt: now - 50, ...options, id });
  const row = db.prepare('SELECT scope_key, visibility FROM atoms WHERE id = ?').get(id) as { scope_key: string; visibility: string };
  db.prepare("INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at) VALUES (?, ?, 'DERIVED_FROM', ?, ?, ?)")
    .run(id, `utter-${id}`, row.scope_key, row.visibility, now);
  return seq;
}

function writer(db: TestDb, chat: (request: ChatRequest) => Promise<ChatResult>, signal?: AbortSignal, sharedScope?: ScopeKey) {
  return createReconciliation({ db, llm: { chat } as LlmService, now: () => now, signal, sharedScope, budget });
}

describe('offline reconciliation', () => {
  let db: TestDb;
  afterEach(() => db.close());

  it('accepts only safe integer cursors and never resets damaged global or scoped positions', async () => {
    db = openLedgerDb();
    const chat = vi.fn(async () => answer());
    seed(db, 'first');
    seed(db, 'second');
    for (const sharedScope of [undefined, 'qq:group:100'] as const) {
      const run = writer(db, chat, undefined, sharedScope);
      expect(readLedgerCursor(db, 'reconciliation', sharedScope)).toBe(0);
      const set = db.prepare("INSERT OR REPLACE INTO maintenance_cursors(stage,scope_key,last_seq,updated_at) VALUES('reconciliation',?,?,?)");
      for (const raw of ['', -1, 1.1, 'NaN', 9_007_199_254_740_992]) {
        expect(() => set.run(sharedScope ?? '', raw, now)).toThrow(/CHECK/);
        db.pragma('ignore_check_constraints=ON');
        set.run(sharedScope ?? '', raw, now);
        db.pragma('ignore_check_constraints=OFF');
        await expect(run()).rejects.toThrow('Invalid ledger cursor');
        expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='reconciliation' AND scope_key=?").pluck().get(sharedScope ?? '')).toBe(raw);
      }
      set.run(sharedScope ?? '', Number.MAX_SAFE_INTEGER, now);
      expect(readLedgerCursor(db, 'reconciliation', sharedScope)).toBe(Number.MAX_SAFE_INTEGER);
    }
    expect(chat).not.toHaveBeenCalled();
  });

  it('does not apply or advance when a cursor becomes unreadable during adjudication', async () => {
    db = openLedgerDb();
    seed(db, 'first');
    seed(db, 'second');
    const run = writer(db, async () => {
      db.pragma('ignore_check_constraints=ON');
      db.prepare("UPDATE maintenance_cursors SET last_seq='broken' WHERE stage='reconciliation'").run();
      return answer();
    });
    await expect(run()).rejects.toThrow('Invalid ledger cursor');
    expect(db.prepare("SELECT last_seq FROM maintenance_cursors WHERE stage='reconciliation'").pluck().get()).toBe('broken');
    expect(db.prepare("SELECT 1 FROM links WHERE relation='SUPERSEDES'").get()).toBeUndefined();
  });

  it('appends a supported duplicate replacement and preserves both original claims and utterances', async () => {
    db = openLedgerDb();
    seed(db, 'first');
    seed(db, 'second');
    const chat = vi.fn(async () => answer());
    expect(await writer(db, chat)()).toBe(1);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT id FROM atoms WHERE kind='claim' AND is_active=0 ORDER BY seq").all()).toEqual([{ id: 'first' }, { id: 'second' }]);
    expect(db.prepare("SELECT dst_id FROM links WHERE relation='SUPERSEDES' ORDER BY dst_id").all()).toEqual([{ dst_id: 'first' }, { dst_id: 'second' }]);
    expect(db.prepare("SELECT dst_id FROM links WHERE relation='DERIVED_FROM' AND src_id NOT IN ('first','second') ORDER BY dst_id").all()).toEqual([{ dst_id: 'utter-first' }, { dst_id: 'utter-second' }]);
  });

  it('approves the two cited targets when reconciliation prefers a lower-trust duplicate', async () => {
    db = openLedgerDb();
    const scopeKey = 'qq:group:100';
    seed(db, 'first', { scopeKey, id: 'first' });
    seed(db, 'second', { scopeKey, id: 'second' });
    db.prepare('UPDATE atoms SET meta = ? WHERE id = ?').run(JSON.stringify({ sourceTrust: 'inbound_group' }), 'first');
    expect(await writer(db, async () => answer())()).toBe(0);
    const review = db.prepare<[], { id: string }>("SELECT id FROM memory_review_queue WHERE kind = 'trust_conflict'").get()!;
    expect(db.prepare("SELECT is_active FROM atoms WHERE id = 'second'").pluck().get()).toBe(1);
    expect(resolveMemoryReview(db, { id: review.id, caller: { scopeKey, network: 'qq', chatType: 'group' },
      personaId: null, action: 'approve', now })).toBe('approved');
    expect(db.prepare("SELECT dst_id FROM links WHERE relation = 'SUPERSEDES' ORDER BY dst_id").pluck().all()).toEqual(['first', 'second']);
  });

  it.each(['approve', 'reject'] as const)('quarantines only the lower-trust contradiction and its distinct evidence until %s', async (action) => {
    db = openLedgerDb();
    const scopeKey = 'qq:group:100';
    const caller = { scopeKey, network: 'qq', chatType: 'group' } as const;
    seed(db, 'first', { scopeKey, id: 'first', content: 'usual tea is oolong', anchors: ['usual', 'tea'] });
    seed(db, 'second', { scopeKey, id: 'second', content: 'usual tea is jasmine', anchors: ['usual', 'tea'] });
    db.prepare("UPDATE atoms SET meta = ? WHERE id = 'first'").run(JSON.stringify({ sourceTrust: 'inbound_group' }));
    db.prepare("INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at) VALUES ('second','utter-first','DERIVED_FROM',?,'group_shared',?)")
      .run(scopeKey, now);
    for (const row of db.prepare<[], { seq: number; content: string }>('SELECT seq, content FROM atoms').all()) indexAtomFts(db, row);
    const recall = createRecallService(db);
    const automatic = (text: string) => recall.recall({ scopeKey, viewer: caller, text, automatic: { inboundAtomIds: [] } }).hits.map(({ atomId }) => atomId);
    expect(automatic('usual tea')).toEqual(expect.arrayContaining(['first', 'second']));
    const chat = vi.fn(async () => answer('contradiction', ['utter-second']));
    const reconcile = writer(db, chat);
    expect(await reconcile()).toBe(0);
    const review = db.prepare<[], { id: string; payload_json: string }>("SELECT id, payload_json FROM memory_review_queue WHERE kind = 'trust_conflict'").get()!;
    expect(JSON.parse(review.payload_json)).toMatchObject({ proposedAtomId: 'second', proposedSourceIds: ['utter-second'] });
    expect(automatic('usual tea')).toContain('first');
    expect(automatic('usual tea')).not.toContain('second');
    expect(automatic('source')).toContain('utter-first');
    expect(automatic('source')).not.toContain('utter-second');
    expect(db.prepare("SELECT is_active FROM atoms WHERE id = 'second'").pluck().get()).toBe(1);
    expect(resolveMemoryReview(db, { id: review.id, caller, personaId: null, action, now })).toBe(action === 'approve' ? 'approved' : 'rejected');
    if (action === 'approve') {
      expect(db.prepare("SELECT dst_id FROM links WHERE relation = 'DERIVED_FROM' AND src_id NOT IN ('first', 'second')").pluck().all()).toEqual(['utter-second']);
    }
    if (action === 'reject') {
      expect(automatic('usual tea')).not.toContain('second');
      expect(await reconcile()).toBe(0);
      expect(chat).toHaveBeenCalledTimes(1);
      expect(db.prepare('SELECT COUNT(*) FROM memory_review_queue').pluck().get()).toBe(1);
    }
  });

  it.each([false, true])('skips pending and rejected duplicate pairs across sweeps (cross-subject: %s)', async (cross) => {
    db = cross ? openVectorLedgerDb() : openLedgerDb();
    const scopeKey = 'qq:group:100';
    const first = seed(db, 'first', { scopeKey, id: 'first', subjectKey: 'user:u1:drink' });
    const second = seed(db, 'second', { scopeKey, id: 'second', subjectKey: cross ? 'user:u1:tea' : 'user:u1:drink' });
    db.prepare("UPDATE atoms SET meta = ? WHERE id = 'first'").run(JSON.stringify({ sourceTrust: 'inbound_group' }));
    if (cross) {
      setLedgerMetaValue(db, VECTOR_INDEX_MARKER, JSON.stringify({ dimension: 4, driver: 'better-sqlite3', type: 'float', generation: 'test', modelId: 'embedding-model' }));
      insertVector(db, 'vec_atoms_hot', first, [1, 0, 0, 0]);
      insertVector(db, 'vec_atoms_cold', second, [1, 0, 0, 0]);
    }
    const chat = vi.fn(async () => answer());
    const reconcile = writer(db, chat);
    expect(await reconcile()).toBe(0);
    expect(await reconcile()).toBe(0);
    const row = db.prepare<[], { id: string }>('SELECT id FROM memory_review_queue').get()!;
    expect(resolveMemoryReview(db, { id: row.id, caller: { scopeKey, network: 'qq', chatType: 'group' },
      personaId: null, action: 'reject', now })).toBe('rejected');
    expect(await reconcile()).toBe(0);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT status FROM memory_review_queue').pluck().all()).toEqual(['rejected']);
  });

  it.each(['trust_conflict', 'cross_subject_merge'] as const)('stales a %s merge when its evidence is quarantined after enqueue', async (kind) => {
    const scopeKey = 'qq:group:100';
    const cross = kind === 'cross_subject_merge';
    db = cross ? openVectorLedgerDb() : openLedgerDb();
    const first = seed(db, 'first', { scopeKey, id: 'first', subjectKey: 'user:u1:drink' });
    const second = seed(db, 'second', { scopeKey, id: 'second', subjectKey: cross ? 'user:u1:tea' : 'user:u1:drink' });
    db.prepare('UPDATE atoms SET meta = ? WHERE id = ?').run(JSON.stringify({ sourceTrust: 'inbound_group' }), 'first');
    if (cross) {
      setLedgerMetaValue(db, VECTOR_INDEX_MARKER, JSON.stringify({ dimension: 4, driver: 'better-sqlite3', type: 'float', generation: 'test', modelId: 'embedding-model' }));
      insertVector(db, 'vec_atoms_hot', first, [1, 0, 0, 0]);
      insertVector(db, 'vec_atoms_cold', second, [1, 0, 0, 0]);
    }

    expect(await writer(db, async () => answer())()).toBe(0);
    const review = db.prepare<[string], { id: string }>("SELECT id FROM memory_review_queue WHERE kind = ? AND status = 'pending'").get(kind)!;
    enqueueMemoryReview(db, { scopeKey, visibility: 'group_shared', kind: 'trust_conflict', dedupeKey: 'later-dispute',
      payload: { proposedSourceIds: ['utter-second'] } }, now + 1);
    expect(resolveMemoryReview(db, { id: review.id, caller: { scopeKey, network: 'qq', chatType: 'group' },
      personaId: null, action: 'approve', now: now + 2 })).toBe('stale');
    expect(db.prepare("SELECT id FROM atoms WHERE kind = 'claim' AND is_active = 1 ORDER BY id").pluck().all()).toEqual(['first', 'second']);
    expect(db.prepare("SELECT seq FROM links WHERE relation = 'SUPERSEDES'").all()).toEqual([]);
  });

  it('keeps separate partitions and requires original citation IDs even when content is identical', async () => {
    db = openLedgerDb();
    seed(db, 'first');
    seed(db, 'second');
    seed(db, 'private', { id: 'private', scopeKey: 'qq:private:100', visibility: 'private' });
    seed(db, 'persona', { id: 'persona', personaId: 'other' });
    seed(db, 'subject', { id: 'subject', subjectKey: 'other:drink' });
    const chat = vi.fn(async () => answer('duplicate', ['utter-private', 'utter-second']));
    expect(await writer(db, chat)()).toBe(0);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM atoms WHERE kind='claim' AND is_active=1").get()).toEqual({ n: 5 });
  });

  it.each(['before', 'during'])('honors an evidence review opened %s adjudication', async (timing) => {
    db = openLedgerDb();
    seed(db, 'first');
    seed(db, 'second');
    const quarantine = () => enqueueMemoryReview(db, { scopeKey: 'qq:group:100', visibility: 'group_shared',
      kind: 'trust_conflict', dedupeKey: 'dispute', payload: { proposedSourceIds: ['utter-second'] } });
    if (timing === 'before') quarantine();
    const chat = vi.fn(async () => {
      if (timing === 'during') quarantine();
      return answer();
    });
    expect(await writer(db, chat)()).toBe(0);
    expect(chat).toHaveBeenCalledTimes(timing === 'during' ? 1 : 0);
    expect(db.prepare("SELECT seq FROM links WHERE relation='SUPERSEDES'").all()).toEqual([]);
  });

  it('requires adjudication and aborts cleanly during a pending call', async () => {
    db = openLedgerDb();
    seed(db, 'first');
    seed(db, 'second');
    expect(await writer(db, vi.fn(async () => ({ text: '{"decision":"keep"}' })))()).toBe(0);
    const controller = new AbortController();
    let finish!: (result: ChatResult) => void;
    const pending = writer(db, () => new Promise((resolve) => { finish = resolve; }), controller.signal)();
    controller.abort(new Error('unloaded'));
    await expect(pending).rejects.toThrow('unloaded');
    finish(answer());
    expect(db.prepare("SELECT COUNT(*) AS n FROM links WHERE relation='SUPERSEDES'").get()).toEqual({ n: 0 });
  });

  it('continues after provider rejection and timeout, and retries both pairs on the next sweep', async () => {
    db = openLedgerDb();
    const scopeKeys = ['qq:group:100', 'qq:group:200', 'qq:group:300'] as const;
    for (const [index, scopeKey] of scopeKeys.entries()) {
      seed(db, `first-${index}`, { id: `first-${index}`, scopeKey });
      seed(db, `second-${index}`, { id: `second-${index}`, scopeKey });
    }
    const succeeded = (index: number): ChatResult => ({ text: JSON.stringify({ decision: 'duplicate', winnerId: `second-${index}`,
      sourceIds: [`utter-first-${index}`, `utter-second-${index}`], reason: 'The sources agree.' }) });
    let timedOutSignal: AbortSignal | undefined;
    const chat = vi.fn(async ({ sessionId }: ChatRequest) => succeeded(scopeKeys.findIndex((scopeKey) => sessionId?.endsWith(scopeKey))));
    chat.mockRejectedValueOnce(new Error('provider unavailable'));
    chat.mockImplementationOnce(({ signal }) => {
      timedOutSignal = signal;
      return new Promise(() => {});
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const reconcile = writer(db, chat);
      const firstSweep = reconcile();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(chat).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await expect(firstSweep).resolves.toBe(1);
      expect(timedOutSignal?.aborted).toBe(true);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(chat.mock.calls.map(([request]) => request.sessionId)).toEqual(scopeKeys.map((scopeKey) => `reconciliation:${scopeKey}`));
      await expect(reconcile()).resolves.toBe(2);
      expect(chat).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('uses same-model vectors only for candidate discovery and requires an explicit contradiction decision', async () => {
    db = openVectorLedgerDb();
    const first = seed(db, 'first', { id: 'first', content: 'prefers tea' });
    const second = seed(db, 'second', { id: 'second', content: 'prefers coffee' });
    insertVector(db, 'vec_atoms_hot', first, [1, 0, 0, 0]);
    insertVector(db, 'vec_atoms_cold', second, [1, 0, 0, 0]);
    const chat = vi.fn(async () => answer('contradiction', ['utter-second', 'utter-first']));
    expect(await writer(db, chat)()).toBe(0);
    expect(chat).not.toHaveBeenCalled();
    setLedgerMetaValue(db, VECTOR_INDEX_MARKER, JSON.stringify({ dimension: 4, driver: 'better-sqlite3', type: 'float', generation: 'test', modelId: 'embedding-model' }));
    expect(await writer(db, chat)()).toBe(1);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT content FROM atoms WHERE kind='claim' AND is_active=1").all()).toEqual([{ content: 'prefers coffee' }]);
    expect(db.prepare("SELECT dst_id FROM links WHERE relation = 'DERIVED_FROM' AND src_id NOT IN ('first', 'second')").pluck().all()).toEqual(['utter-second']);
  });

  it.each(['duplicate', 'contradiction'] as const)('finds an older cross-key neighbor past 32 distractors and handles %s adjudication', async (decision) => {
    db = openVectorLedgerDb();
    setLedgerMetaValue(db, VECTOR_INDEX_MARKER, JSON.stringify({ dimension: 4, driver: 'better-sqlite3', type: 'float', generation: 'test', modelId: 'embedding-model' }));
    const first = seed(db, 'first', { id: 'first', subjectKey: 'user:mei:drink', content: '梅喜欢乌龙茶' });
    insertVector(db, 'vec_atoms_cold', first, [0.95, 0.31, 0, 0]);
    for (let index = 0; index < 33; index++) {
      const id = `distractor-${index}`;
      const seq = seed(db, id, { id, subjectKey: `user:mei:other-${index}`, content: id });
      insertVector(db, 'vec_atoms_hot', seq, [0, 1, 0, 0]);
    }
    for (const options of [
      { id: 'different-uid', subjectKey: 'user:meimei:drink' },
      { id: 'different-scope', scopeKey: 'qq:group:200' },
      { id: 'different-visibility', visibility: 'public' },
      { id: 'different-persona', personaId: 'other' },
      { id: 'inactive' },
      { id: 'nearer-portrait', meta: { portrait: true } },
      { id: 'nearer-plan', meta: { temporal: 'plan' } },
    ] as const) {
      const seq = seed(db, options.id, { subjectKey: 'user:mei:other', ...options });
      insertVector(db, 'vec_atoms_hot', seq, [1, 0, 0, 0]);
      if (options.id === 'inactive') db.prepare('UPDATE atoms SET is_active = 0 WHERE seq = ?').run(seq);
    }
    const temporary = db.prepare(`INSERT INTO atoms (id, kind, scope_key, visibility, subject_key, content, created_at, expires_at)
      VALUES ('temporary', 'claim', 'qq:group:100', 'group_shared', 'user:mei:temporary', 'prefers tea', ?, ?) RETURNING seq`)
      .pluck().get(now - 1, now + 100) as number;
    insertVector(db, 'vec_atoms_hot', temporary, [1, 0, 0, 0]);
    const second = seed(db, 'second', { id: 'second', subjectKey: 'user:mei:tea', content: '梅爱喝乌龙茶' });
    insertVector(db, 'vec_atoms_hot', second, [1, 0, 0, 0]);
    advanceLedgerCursor(db, 'reconciliation', undefined, 0, second - 1, now);

    const chat = vi.fn(async (_request: ChatRequest) => answer(decision));
    expect(await writer(db, chat)()).toBe(0);
    expect(chat).toHaveBeenCalledTimes(1);
    const request = chat.mock.calls[0]![0];
    expect(JSON.parse(String(request.messages[1]?.content)).map(({ id }: { id: string }) => id)).toEqual(['second', 'first']);
    const reviews = db.prepare("SELECT kind, status, evidence_json FROM memory_review_queue").all();
    expect(reviews).toEqual(decision === 'duplicate' ? [{
      kind: 'cross_subject_merge', status: 'pending', evidence_json: '["utter-second","utter-first"]',
    }] : []);
    expect(db.prepare("SELECT seq FROM links WHERE relation = 'SUPERSEDES'").all()).toEqual([]);
  });

  it('skips cross-key vector discovery when a reopened connection has yet to load vec0', async () => {
    const source = openVectorLedgerDb();
    try {
      setLedgerMetaValue(source, VECTOR_INDEX_MARKER, JSON.stringify({ dimension: 4, driver: 'better-sqlite3', type: 'float', generation: 'test', modelId: 'embedding-model' }));
      const first = seed(source, 'first', { id: 'first', subjectKey: 'user:mei:tea' });
      const second = seed(source, 'second', { id: 'second', subjectKey: 'user:mei:drink' });
      insertVector(source, 'vec_atoms_hot', first, [1, 0, 0, 0]);
      insertVector(source, 'vec_atoms_cold', second, [1, 0, 0, 0]);
      db = new Database(source.serialize());
    } finally {
      source.close();
    }
    const chat = vi.fn(async () => answer());
    await expect(writer(db, chat)()).resolves.toBe(0);
    expect(chat).not.toHaveBeenCalled();
  });

  it('skips bounded-lifetime facts even before expiry', async () => {
    db = openLedgerDb();
    seed(db, 'first');
    db.prepare(`INSERT INTO atoms (id, kind, scope_key, visibility, subject_key, content, created_at, expires_at)
      VALUES ('temporary', 'claim', 'qq:group:100', 'group_shared', 'user:drink', 'likes tea', ?, ?)`).run(now - 1, now + 100);
    const chat = vi.fn(async () => answer());
    expect(await writer(db, chat)()).toBe(0);
    expect(chat).not.toHaveBeenCalled();
  });

  it('rechecks active targets after adjudication', async () => {
    db = openLedgerDb();
    seed(db, 'first');
    seed(db, 'second');
    const chat = vi.fn(async () => {
      db.prepare("UPDATE atoms SET is_active=0 WHERE id='first'").run();
      return answer();
    });
    expect(await writer(db, chat)()).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM links WHERE relation='SUPERSEDES'").get()).toEqual({ n: 0 });
  });
});
