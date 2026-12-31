import { afterEach, describe, expect, it } from 'vitest';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { messageStats } from '../../src/studio/message-stats.ts';
import { openLedgerDb, seedAtom, type TestDb } from '../ledger/ledger-test-utils.ts';

const HOUR = 3_600_000;
const now = Date.UTC(2026, 7, 20, 13, 23);
describe('Studio inbound message totals', () => {
  let db: TestDb;
  afterEach(() => db.close());
  function fixture() {
    db = openLedgerDb();
    const inbound = { authorId: 'secret-sender', content: 'secret-content', meta: { origin: 'inbound' }, adapterId: 'onebot', createdAt: now };
    return { inbound, privacy: createPrivacyWall(db) };
  }
  it('counts only authorized inbound messages, neither assistant output nor model activity or future data', () => {
    const { inbound, privacy } = fixture();
    seedAtom(db, { ...inbound, id: 'start', createdAt: now - HOUR });
    seedAtom(db, { ...inbound, id: 'end', meta: { origin: 'inbound', observed: true, sessionOnly: true } });
    seedAtom(db, { ...inbound, id: 'second', adapterId: 'onebot-work', personaId: 'secret-persona' });
    seedAtom(db, { ...inbound, id: 'private', scopeKey: 'qq:private:secret-chat', visibility: 'private', adapterId: null });
    seedAtom(db, { ...inbound, id: 'earlier', createdAt: now - HOUR - 1 });
    seedAtom(db, { ...inbound, id: 'future', createdAt: now + 1 });
    seedAtom(db, { ...inbound, id: 'blocked', visibility: 'private' });
    seedAtom(db, { ...inbound, id: 'tick', meta: { origin: 'synthetic' } });
    seedAtom(db, { ...inbound, id: 'bot', meta: { origin: 'inbound', source: 'reply.send' } });
    seedAtom(db, { ...inbound, id: 'claim', kind: 'claim', subjectKey: 'x' });
    const { body, status } = messageStats(db, privacy, '1h', now);
    expect(status).toBe(200);
    expect(body).toEqual({ range: '1h', platforms: [{ platform: 'onebot', count: 2 }, { platform: 'onebot-work', count: 1 }, { platform: 'unknown', count: 1 }],
      trend: Array.from({ length: 12 }, (_, i) => ({ start: now - HOUR + i * 300000, count: i === 0 ? 1 : i === 11 ? 3 : 0 })) });
    expect(JSON.stringify(body)).not.toContain('secret');
    expect(messageStats(db, { ...privacy, clause: () => ({ sql: '1=0', params: [] }) }, '1h', now).body).toMatchObject({ platforms: [] });
    expect(messageStats(db, { ...privacy, clause: () => { throw new Error('sensitive'); } }, '1h', now).status).toBe(503);
  });
  it.each([['24h', 24, 1], ['3d', 72, 3], ['7d', 168, 6], ['30d', 720, 24]] as const)('uses the same time buckets as usage in %s', (range, hours, step) => {
    const { inbound, privacy } = fixture();
    const start = Math.floor(now / HOUR) * HOUR - (hours - 1) * HOUR;
    for (const createdAt of [start - 1, start, start + step * HOUR, now]) seedAtom(db, { ...inbound, id: String(createdAt), createdAt });
    const { body } = messageStats(db, privacy, range, now);
    expect(body).toMatchObject({ platforms: [{ platform: 'onebot', count: 3 }],
      trend: Array.from({ length: hours / step }, (_, i) => ({ start: start + i * step * HOUR, count: [0, 1, hours / step - 1].includes(i) ? 1 : 0 })) });
  });
  it('accepts only GET and known windows', async () => {
    fixture();
    const api = createCognitiveApi({ db, cognitive: createCognitiveLedger(db) });
    const path = '/api/cognitive/message-stats';
    expect((await api.handle({ method: 'GET', path })).status).toBe(200);
    expect((await api.handle({ method: 'GET', path, query: { range: 'all' } })).status).toBe(400);
    expect((await api.handle({ method: 'POST', path })).status).toBe(405);
  });
});
