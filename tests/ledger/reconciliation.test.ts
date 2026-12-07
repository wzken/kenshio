import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatResult, LlmService } from '../../src/contracts.ts';
import { createReconciliation } from '../../src/ledger/reconciliation.ts';
import { VECTOR_INDEX_MARKER } from '../../src/ledger/indexes.ts';
import { setLedgerMetaValue } from '../../src/ledger/schema.ts';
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

function writer(db: TestDb, chat: (request: ChatRequest) => Promise<ChatResult>, signal?: AbortSignal) {
  return createReconciliation({ db, llm: { chat } as LlmService, now: () => now, signal, budget });
}

describe('offline reconciliation', () => {
  let db: TestDb;
  afterEach(() => db.close());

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

  it('uses same-model vectors only for candidate discovery and requires an explicit contradiction decision', async () => {
    db = openVectorLedgerDb();
    const first = seed(db, 'first', { id: 'first', content: 'prefers tea' });
    const second = seed(db, 'second', { id: 'second', content: 'prefers coffee' });
    insertVector(db, 'vec_atoms_hot', first, [1, 0, 0, 0]);
    insertVector(db, 'vec_atoms_cold', second, [1, 0, 0, 0]);
    const chat = vi.fn(async () => answer('contradiction', ['utter-second']));
    expect(await writer(db, chat)()).toBe(0);
    expect(chat).not.toHaveBeenCalled();
    setLedgerMetaValue(db, VECTOR_INDEX_MARKER, JSON.stringify({ dimension: 4, type: 'float', modelId: 'embedding-model' }));
    expect(await writer(db, chat)()).toBe(1);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT content FROM atoms WHERE kind='claim' AND is_active=1").all()).toEqual([{ content: 'prefers coffee' }]);
  });

  it.each(['duplicate', 'contradiction'] as const)('finds an older cross-key neighbor past 32 distractors and handles %s adjudication', async (decision) => {
    db = openVectorLedgerDb();
    setLedgerMetaValue(db, VECTOR_INDEX_MARKER, JSON.stringify({ dimension: 4, type: 'float', modelId: 'embedding-model' }));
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
    setLedgerMetaValue(db, 'reconciliation_cursor', String(second - 1));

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
      setLedgerMetaValue(source, VECTOR_INDEX_MARKER, JSON.stringify({ dimension: 4, type: 'float', modelId: 'embedding-model' }));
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
