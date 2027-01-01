import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { CONVERSATION_ROUTES, MEMORY_ROUTES, createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { memoryOverview } from '../../src/studio/memory-overview.ts';
import { openLedgerDb, seedAtom, type TestDb } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:group:100';
const now = Date.parse('2026-03-09T12:00:00Z');
const day = 86_400_000;
const component = '../../web/src/views/cognitive/MemoryOverview.tsx';
let db: TestDb;
beforeEach(() => { db = openLedgerDb(); });
afterEach(() => { db.close(); vi.unstubAllGlobals(); });

function get(query: Record<string, string | undefined> = {}) {
  return memoryOverview(db, createPrivacyWall(db), { scopeKey, ...query }, now);
}

function fact(id: string, patch: Partial<Parameters<typeof seedAtom>[1]> = {}) {
  seedAtom(db, { id, subjectKey: id, kind: 'claim', createdAt: now - 60_000, ...patch });
}

describe('Scoped memory overview', () => {
  it('belongs to the authenticated conversation API and can be read without a learning provider', async () => {
    const options = { db, cognitive: createCognitiveLedger(db, () => 'off') };
    const path = '/api/cognitive/memory-overview';
    const query = { scopeKey };
    const conversation = createCognitiveApi(options, CONVERSATION_ROUTES);
    expect(conversation.routes).toContainEqual({ method: 'GET', path, auth: 'session', csrf: 'none' });
    expect(MEMORY_ROUTES.some(r => r.path === path)).toBe(false);
    expect((await conversation.handle({ method: 'GET', path, query })).status).toBe(200);
    expect((await conversation.handle({ method: 'GET', path, query: {} })).status).toBe(400);
  });

  it('rejects non-conversation scopes, personality selection, invalid ranges and zones', () => {
    for (const key of ['', 'any', 'global', 'all', 'persona:private:42', 'qq:group:', 'qq:group:123 ']) {
      expect(get({ scopeKey: key }).status).toBe(400);
    }
    for (const query of [{ personaId: '' }, { personaId: 'p1' }, { days: '07' }, { days: '1000' }, { timezone: 'missing/zone' }]) {
      expect(get(query).status).toBe(400);
    }
    const empty = get();
    expect(empty.status).toBe(200);
    expect(empty.headers).toEqual({ 'Cache-Control': 'no-store' });
    expect(empty.body).toMatchObject({ scopeKey, days: 7, generatedAt: now, latest: [], popular: [], upcoming: [],
      counts: { claim: 0, utterance: 0, entity: 0, directive: 0 }, sources: [], edges: { evidence: 0, related: 0 } });
  });

  it('applies exact scope, visibility and shared partition to previews, statistics and both endpoints of each link', () => {
    fact('visible', { meta: { sourceTrust: 'admin_explicit' } });
    fact('same-scope-public', { visibility: 'public', meta: { entityAnchor: true } });
    seedAtom(db, { id: 'spoken', content: 'excluded-original', createdAt: now });
    fact('private-excluded', { visibility: 'private' });
    fact('persona-excluded', { personaId: 'assistant', meta: { openLoop: { status: 'open', dueAt: now } } });
    fact('public-excluded', { scopeKey: 'qq:group:100:other', visibility: 'public' });
    const edge = db.prepare(`INSERT INTO links(src_id,dst_id,relation,scope_key,visibility,created_at) VALUES(?,?,?,?,?,?)`);
    edge.run('visible', 'same-scope-public', 'RELATES', scopeKey, 'group_shared', now);
    edge.run('visible', 'spoken', 'DERIVED_FROM', scopeKey, 'group_shared', now);
    edge.run('spoken', 'visible', 'RELATES', 'qq:group:200', 'public', now);
    edge.run('spoken', 'same-scope-public', 'RELATES', scopeKey, 'private', now);
    for (const id of ['private-excluded', 'persona-excluded', 'public-excluded']) {
      edge.run(id, 'visible', 'RELATES', scopeKey, 'group_shared', now);
      edge.run('visible', id, 'DERIVED_FROM', scopeKey, 'group_shared', now);
    }
    const before = db.serialize();
    const result = get().body;
    expect(JSON.stringify(result)).not.toContain('excluded');
    expect(result).toMatchObject({ counts: { claim: 1, entity: 1, utterance: 1, directive: 0 }, inactive: 0, open: 0,
      sources: [{ source: 'admin_explicit', count: 1 }], edges: { evidence: 1, related: 1 }, latest: [{ id: 'visible' }] });
    const deny = { ...createPrivacyWall(db), clause: () => ({ sql: '1=0', params: [] }) };
    expect(memoryOverview(db, deny, { scopeKey }, now).body).toMatchObject({ counts: { claim: 0, entity: 0, utterance: 0 },
      edges: { evidence: 0, related: 0 }, latest: [], sources: [] });
    expect(db.serialize().equals(before)).toBe(true);
  });

  it('uses local civil dates across DST, keeps empty days and never includes future writes in a daily bucket', () => {
    const key = 'web:private:reader:09';
    for (const [i, date] of ['2026-03-08T04:59:59Z', '2026-03-08T05:00:00Z', '2026-03-09T03:59:59Z', '2026-03-09T04:00:00Z', '2026-03-09T13:00:00Z'].entries()) {
      fact(`entry-${i}`, { scopeKey: key, visibility: 'private', createdAt: Date.parse(date) });
    }
    seedAtom(db, { id: 'same-day', scopeKey: key, visibility: 'private', createdAt: now });
    const data = get({ scopeKey: key, days: '30', timezone: 'America/New_York' }).body as { trend: unknown[] };
    expect(data.trend).toHaveLength(30);
    expect(data.trend.slice(-4)).toMatchObject([
      { date: '2026-03-06', claim: 0, utterance: 0 }, { date: '2026-03-07', claim: 1, utterance: 0 },
      { date: '2026-03-08', claim: 2, utterance: 0 }, { date: '2026-03-09', claim: 1, utterance: 1 },
    ]);
  });

  it('matches active snapshot semantics, caps lists independently and orders urgent items by the earlier deadline', () => {
    db.exec(`INSERT INTO atoms(id,kind,scope_key,visibility,content,subject_key,created_at,expires_at,is_active) VALUES
      ('expired','claim','qq:group:100','group_shared','expired','a',1,${now},1),
      ('soon','claim','qq:group:100','group_shared','soon','b',2,${now + 7 * day},1),
      ('later','claim','qq:group:100','group_shared','later','c',3,${now + 7 * day + 1},1),
      ('inactive','claim','qq:group:100','group_shared','inactive','d',4,NULL,0)`);
    db.prepare('UPDATE atoms SET meta = ? WHERE id = ?').run(JSON.stringify({ openLoop: { status: 'open', dueAt: now + 10 * day } }), 'soon');
    fact('open', { meta: { openLoop: { status: 'open', dueAt: now - 30_000 } } });
    fact('closed', { meta: { openLoop: { status: 'resolved', dueAt: now - 40_000 } } });
    fact('malformed');
    db.prepare('UPDATE atoms SET meta = ? WHERE id = ?').run('{', 'malformed');
    for (let n = 0; n < 330; n++) fact(`item-${n}`, { createdAt: now, meta: { sourceTrust: 'inbound_group' } });
    db.exec(`UPDATE atoms SET access_count=8 WHERE id IN ('open', 'item-10', 'expired');
      UPDATE atoms SET access_count=15 WHERE id='item-20'`);
    const body = get().body as { latest: {id: string}[] };
    expect(body).toMatchObject({ counts: { claim: 335 }, inactive: 2, accessed: 3, expiring: 1, open: 2,
      sources: [{ source: 'inbound_group', count: 330 }, { source: null, count: 5 }],
      popular: [{ id: 'item-20' }, { id: 'item-10' }, { id: 'open' }], upcoming: [{ id: 'open' }, { id: 'soon' }] });
    expect(body.latest.map(i => i.id)).toEqual(['item-329', 'item-328', 'item-327', 'item-326', 'item-325']);
  });

  it('does not publish stale or cross-scope rows via the browser client', async () => {
    fact('visible');
    const { fetchMemoryOverview } = await import(component);
    const data = get().body as {latest: { scopeKey: string }[]};
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(data))
      .mockResolvedValueOnce(Response.json({ ...data, scopeKey: 'qq:private:other' }))
      .mockResolvedValueOnce(Response.json({ ...data, latest: [{ ...data.latest[0], scopeKey: 'qq:private:other' }] }))
      .mockResolvedValueOnce(Response.json(data));
    vi.stubGlobal('fetch', fetch);
    expect(await fetchMemoryOverview(scopeKey, 7)).toMatchObject({ scopeKey });
    expect(fetch.mock.calls[0][0]).toContain('memory-overview?scopeKey=qq%3Agroup%3A100&');
    for (const days of [7, 7, 30]) await expect(fetchMemoryOverview(scopeKey, days)).rejects.toThrow('不匹配');
  });
});
