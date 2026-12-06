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
