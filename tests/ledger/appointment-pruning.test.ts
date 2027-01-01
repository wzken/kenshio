import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import { hasCompanionConsent } from '../../src/ledger/companion-consent.ts';
import { connectionFollowups, readConnectionBook, revokeConnectionCare, saveConnectionBook } from '../../src/ledger/connection.ts';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { createFakeLlm } from '../engine/live-harness.ts';
import { ftsContentOf, insertFtsContent, openLedgerDb, seedAtom } from './ledger-test-utils.ts';

const day = 86_400_000;
const start = Date.parse('2027-01-01T03:00:00Z');
const at = start + 8 * day;
const dueAt = start + 15 * day;
const scopeKey = 'qq:private:123';

function setup({ neighbors = 0, replies = 0, content = '我要去面试' } = {}) {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const llm = createFakeLlm({ reply: '讨论了阅读计划。' });
  const worker = createDistiller({ db, llm: llm.service, now: () => at });
  const sourceId = 'event';
  const id = randomUUID();
  const room = { scopeKey, visibility: 'private' } as const;
  const inbound = { ...room, authorId: '123', meta: { origin: 'inbound' } };
  const seq = seedAtom(db, { ...inbound, id: sourceId, content, createdAt: start });
  insertFtsContent(db, seq, '面试');
  let last = seq;
  for (let i = 1; i <= neighbors; i++) last = seedAtom(db, { ...inbound, id: `n${i}`, content: `读书计划${i}`, createdAt: start + i });
  for (let i = 1; i <= replies; i++) last = seedAtom(db, { ...room, id: `r${i}`, createdAt: start + i, meta: { source: 'reply.send' } });
  db.prepare('INSERT INTO distill_cursor(scope_key,last_seq,updated_at) VALUES (?,?,?)').run(scopeKey, last, start + 1000);
  const book = (savedAt: number) => db.transaction(() => {
    const data = readConnectionBook(db, scopeKey);
    data.items.push({ sourceId, savedAt, allow: false, care: { id, dueAt, expiresAt: dueAt + day, status: 'scheduled' } });
    saveConnectionBook(db, data, savedAt);
    db.prepare('INSERT INTO companion_consents(scope_key,source_id,attendee,appointment_id,due_at,confirmed_at) VALUES (?,?,?,?,?,?)')
      .run(scopeKey, sourceId, '123', id, dueAt, savedAt);
  }).immediate();
  const ready = () => {
    expect(ftsContentOf(db, seq)).toBe('面试');
    expect(hasCompanionConsent(db, scopeKey, sourceId, id, dueAt, dueAt)).toBe(true);
    expect(connectionFollowups(db, scopeKey, dueAt)).toEqual([{ id, sourceId, content: '面试', dueAt, expiresAt: dueAt + day }]);
  };
  return { db, worker, llm, seq, book, ready };
}

it('keeps a scheduled source outside adjacent episode windows until its delivery window expires', async () => {
  const { db, worker, llm, seq, book, ready } = setup({ neighbors: 4 });
  book(start + 1000);
  expect(await worker.pruneWithEpisodes()).toBe(4);
  expect(llm.calls).toHaveLength(1);
  expect(llm.calls[0]!.messages[1]!.content).not.toContain('面试');
  expect(await worker.pruneWithEpisodes({ now: dueAt + day - 1 })).toBe(0);
  ready();
  expect(await worker.pruneWithEpisodes({ now: dueAt + day })).toBe(1);
  expect(ftsContentOf(db, seq)).toBeUndefined();
  expect(db.prepare('SELECT is_active,content FROM atoms WHERE seq=?').get(seq)).toEqual({ is_active: 0, content: '我要去面试' });
});

it('protects an emotional activity from count-based pruning until cancellation', async () => {
  const { db, worker, seq, book, ready } = setup({ content: '我要去面试，有点紧张', replies: 200 });
  book(start + 1000);
  const options = { sharedScope: scopeKey, now: start + day } as const;
  expect(await worker.pruneWithEpisodes(options)).toBe(0);
  ready();
  db.transaction(() => {
    const current = readConnectionBook(db, scopeKey);
    revokeConnectionCare(db, current, current.items[0]!, options.now);
    saveConnectionBook(db, current, options.now);
  }).immediate();
  expect(await worker.pruneWithEpisodes(options)).toBe(1);
  expect(ftsContentOf(db, seq)).toBeUndefined();
});

it('discards a pending summary if a source was booked during the model call', async () => {
  const { db, worker, llm, book, ready } = setup({ neighbors: 4 });
  const pending = worker.pruneWithEpisodes();
  expect(llm.calls).toHaveLength(1);
  book(at);
  expect(await pending).toBe(0);
  expect(db.prepare("SELECT 1 FROM atoms WHERE kind='claim'").get()).toBeUndefined();
  ready();
  expect(await worker.pruneWithEpisodes()).toBe(4);
  ready();
});
