import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished } from 'vitest';
import { readCare, saveCare } from '../../src/ledger/care.ts';
import { connectionContext, connectionFollowups, readConnectionBook, saveConnectionBook } from '../../src/ledger/connection.ts';
import { changeMemoryTopic } from '../../src/ledger/memory-consent.ts';
import { readMemoryUsage, recordMemoryUsage } from '../../src/ledger/memory-usage.ts';
import { readPortraitJournal, recordPortraitEvent } from '../../src/ledger/portrait-journal.ts';
import { readRecallPolicy, updateRecallPolicy } from '../../src/ledger/recall-policy.ts';
import { assertLedgerLayout } from '../../src/ledger/schema.ts';
import { STATE_TABLES } from '../../src/ledger/state-schema.ts';
import { openLedgerDb, seedAtom, tableNames } from './ledger-test-utils.ts';

const scopeKey = 'qq:private:123';
const now = Date.parse('2027-01-01T10:00:00Z');
const hour = 3600_000;
const policy = { enabled: true, start: '10:15', end: '20:45', dailyLimit: 2, backoffHours: 24 };

function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const say = (id: string, content: string) => seedAtom(db, { id, scopeKey, visibility: 'private', authorId: '123',
    createdAt: now - 1000, content, meta: { origin: 'inbound' } });
  say('event', '明天我要去面试。');
  say('state', '我今天有点累。');
  const book = readConnectionBook(db, scopeKey);
  book.items.push({ sourceId: 'event', savedAt: now, allow: true,
    care: { status: 'scheduled', id: randomUUID(), dueAt: now + hour, expiresAt: now + 25 * hour } });
  book.items.push({ sourceId: 'state', savedAt: now, allow: true, until: now + hour });
  const save = (data: typeof book) => db.transaction(() => saveConnectionBook(db, data, now)).immediate();
  return { db, book: save(book), save };
}

it('persists product state as typed rows and keeps the ledger metadata namespace free of business keys', () => {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  expect(tableNames(db)).toEqual(expect.arrayContaining([...STATE_TABLES]));
  const metadata = () => db.prepare('SELECT * FROM ledger_meta ORDER BY key').all();
  const before = metadata();
  recordPortraitEvent(db, scopeKey, undefined, { field: 'summary', source: 'manual', before: '', after: '周末喜欢阅读' });
  const recall = updateRecallPolicy(db, scopeKey, 0, 'compact', null);
  expect(saveCare(db, scopeKey, 0, policy)).toBe(true);
  expect(saveCare(db, scopeKey, 0, null)).toBe(false);
  recordMemoryUsage(db, { stage: 'episode', model: 'test/one', input: 14, output: 9, cached: 4 }, now);
  expect(metadata()).toEqual(before);
  const reopened = new Database(db.serialize());
  try {
    expect(assertLedgerLayout(reopened)).toBe('current');
    expect(reopened.pragma('foreign_key_check')).toEqual([]);
    expect(readCare(reopened, scopeKey)).toMatchObject({ managed: true, policy, revision: 1 });
    expect(readPortraitJournal(reopened, scopeKey).history[0]?.after).toBe('周末喜欢阅读');
    expect(readRecallPolicy(reopened, scopeKey)).toEqual(recall);
    expect(readMemoryUsage(reopened, '2027-01-01').usage).toEqual([{ stage: 'episode', model: 'test/one', reports: 1, input: 14, output: 9, cached: 4 }]);
  } finally { reopened.close(); }
});

it('keeps independent rows atomic and revokes only the previous appointment grant on rescheduling', () => {
  const { db, book, save } = setup();
  const care = book.items[0]!.care!;
  const grant = db.prepare('INSERT INTO companion_consents(scope_key,source_id,attendee,appointment_id,due_at,confirmed_at) VALUES (?,?,?,?,?,?)');
  grant.run(scopeKey, 'event', '123', care.id, care.dueAt, now);
  const stale = structuredClone(book);
  care.id = randomUUID();
  const changed = save(book);
  expect(() => save(stale)).toThrow('Connection book changed');
  expect(readConnectionBook(db, scopeKey)).toEqual(changed);
  expect(db.prepare('SELECT * FROM companion_consents').all()).toEqual([]);
  grant.run(scopeKey, 'event', '123', care.id, care.dueAt, now);
  db.exec("CREATE TRIGGER reject_delete BEFORE DELETE ON relationship_events BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  const remove = structuredClone(changed);
  remove.items.shift();
  expect(() => save(remove)).toThrow('interrupted');
  expect(readConnectionBook(db, scopeKey)).toEqual(changed);
  expect(db.prepare('SELECT appointment_id FROM companion_consents').pluck().get()).toBe(care.id);
  expect(db.pragma('foreign_key_check')).toEqual([]);
});

it('never interprets broken state pointers as permanent bookmarks or restores incomplete approvals', () => {
  const { db, save, book } = setup();
  expect(connectionContext(db, scopeKey, now)).toContain('疲惫');
  expect(connectionFollowups(db, scopeKey, now)).toHaveLength(1);
  db.transaction(() => changeMemoryTopic(db, scopeKey, '面试', true, now)).immediate();
  expect(connectionContext(db, scopeKey, now)).not.toContain('面试');
  expect(connectionFollowups(db, scopeKey, now)).toEqual([]);
  db.prepare('DELETE FROM temporary_states WHERE scope_key=?').run(scopeKey);
  expect(() => readConnectionBook(db, scopeKey)).toThrow('Invalid connection item');
  expect(() => save(book)).toThrow('Invalid connection item');
  expect(db.prepare('SELECT revision FROM relationship_books WHERE scope_key=?').pluck().get(scopeKey)).toBe(1);
});

it('fails closed on detached appointments and missing headers, even if foreign keys were disabled outside the app', () => {
  const { db, book, save } = setup();
  db.pragma('foreign_keys=OFF');
  db.prepare('DELETE FROM relationship_events WHERE scope_key=? AND source_id=?').run(scopeKey, 'event');
  db.prepare('UPDATE relationship_events SET position=0 WHERE scope_key=?').run(scopeKey);
  db.prepare('UPDATE relationship_books SET item_count=1 WHERE scope_key=?').run(scopeKey);
  expect(() => save(book)).toThrow('Invalid connection details');
  db.prepare('DELETE FROM relationship_books WHERE scope_key=?').run(scopeKey);
  expect(() => readConnectionBook(db, scopeKey)).toThrow('Invalid connection book');
  expect(db.prepare('SELECT id FROM care_appointments').pluck().get()).toBe(book.items[0]?.care?.id);
});

it('caps anonymous usage by model and stage without losing later updates to known models', () => {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const usage = (id: number) => recordMemoryUsage(db, { stage: 'distill', model: `test/${id}`, input: 18, cached: 3, output: 6 }, now);
  for (let i = 0; i < 129; i++) usage(i);
  usage(0);
  const result = readMemoryUsage(db, '2027-01-01');
  expect(result.invalid).toBe(1);
  expect(result.usage).toHaveLength(128);
  expect(result.usage[0]).toMatchObject({ model: 'test/0', reports: 2, input: 36, cached: 6, output: 12 });
});
