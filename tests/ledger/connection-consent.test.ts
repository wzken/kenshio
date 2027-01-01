import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import { connectionContext, connectionFollowups, readConnectionBook, saveConnectionBook } from '../../src/ledger/connection.ts';
import { hasCompanionConsent } from '../../src/ledger/companion-consent.ts';
import { changeMemoryTopic } from '../../src/ledger/memory-consent.ts';
import { openLedgerDb, seedAtom } from './ledger-test-utils.ts';

const scopeKey = 'qq:private:123';
const now = Date.parse('2027-01-01T10:00:00Z');
const hour = 3_600_000;

function setup(interview: string, extra: { enrichedText?: string; anchors?: string[]; subjectKey?: string } = {}) {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const book = readConnectionBook(db, scopeKey);
  for (const [id, content] of [['meeting', interview], ['walk', '明天我要去徒步。'], ['mood', 'I am ＴＩＲＥＤ today.']] as const) {
    seedAtom(db, { id, scopeKey, visibility: 'private', authorId: '123', content, createdAt: now - 1, meta: { origin: 'inbound' },
      ...(id === 'meeting' ? extra : {}) });
    const item = { sourceId: id, savedAt: now, allow: true };
    book.items.push(id === 'mood' ? { ...item, until: now + hour } : {
      ...item, care: { id: randomUUID(), dueAt: now + hour, expiresAt: now + 25 * hour, status: 'scheduled' },
    });
  }
  db.transaction(() => saveConnectionBook(db, book, now)).immediate();
  const care = book.items[0]!.care!;
  db.prepare(`INSERT INTO companion_consents(scope_key,source_id,attendee,appointment_id,due_at,confirmed_at)
    VALUES (?,'meeting','123',?,?,?)`).run(scopeKey, care.id, care.dueAt, now);
  return {
    confirmed: () => hasCompanionConsent(db, scopeKey, 'meeting', care.id, care.dueAt, now),
    context: () => connectionContext(db, scopeKey, now),
    events: () => connectionFollowups(db, scopeKey, now).map(e => e.content),
    restrict: (topic: string, enabled = true) => db.transaction(() => changeMemoryTopic(db, scopeKey, topic, enabled, now)).immediate(),
  };
}

it.each([
  ['I have an ＩＮＴＥＲＶＩＥＷ tomorrow', 'interview'],
  ['I have an interview tomorrow', '面试'],
])('checks both the normalized source and activity label before including %s under restriction %s', (text, topic) => {
  const { context, events, restrict } = setup(text);
  const original = context();
  expect(original).toContain('面试');
  expect(events()).toEqual(['面试', '徒步']);
  restrict(topic);
  expect(context()).not.toContain('面试');
  expect(context()).toContain('徒步');
  expect(events()).toEqual(['徒步']);
  restrict(topic, false);
  expect(context()).toBe(original);
  expect(events()).toEqual(['面试', '徒步']);
});

it.each([
  { enrichedText: '图注：ＣＡＦÉ 日程' }, { anchors: ['CAFE\u0301'] }, { subjectKey: 'event:CAFÉ' },
])('vetoes normalized metadata in context, appointment selection and delivery: %j', extra => {
  const { context, events, confirmed, restrict } = setup('明天我要去面试', extra);
  expect(confirmed()).toBe(true);
  restrict('café');
  expect.soft(confirmed()).toBe(false);
  expect.soft(events()).toEqual(['徒步']);
  expect.soft(context()).not.toContain('面试');
  expect(context()).toContain('徒步');
  restrict('café', false);
  expect(confirmed()).toBe(true);
});

it.each(['tired', '疲惫'])('filters a restricted temporary state independently of unrelated activities (%s)', topic => {
  const { context, events, restrict } = setup('I have an interview tomorrow');
  expect(context()).toContain('疲惫');
  restrict(topic);
  expect(context()).not.toContain('疲惫');
  expect(context()).toContain('徒步');
  expect(events()).toEqual(['面试', '徒步']);
});
