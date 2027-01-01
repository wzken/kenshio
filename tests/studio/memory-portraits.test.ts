import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { memoryPortraits, validPortraitMember } from '../../src/studio/memory-portraits.ts';
import { openLedgerDb, seedAtom, type SeedAtomInput, type TestDb } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:group:100';
const now = 1_800_000_000_000;
const day = 86_400_000;
const inbound = { origin: 'inbound' };
const fromAdmin = { sourceTrust: 'admin_explicit', source: 'studio', manual: true };

describe('Studio: scoped portrait directory and evidence', () => {
  let db: TestDb;
  beforeEach(() => { db = openLedgerDb(); });
  afterEach(() => db.close());
  const read = (query: Record<string, string> = {}) => memoryPortraits(db, createPrivacyWall(db), { scopeKey, ...query }, now);
  function spoken(id: string, uid: string, extra: Partial<SeedAtomInput> = {}) {
    return seedAtom(db, { id, authorId: uid, authorName: `昵称 ${uid}`, createdAt: now, meta: inbound, ...extra });
  }
  function fact(id: string, subjectKey: string, sources: string[], extra: Partial<SeedAtomInput> = {}) {
    seedAtom(db, { id, kind: 'claim', subjectKey, meta: { category: 'preference', sourceTrust: 'inbound_group' }, createdAt: now, ...extra });
    for (const source of sources) db.prepare(`INSERT INTO links (src_id,dst_id,relation,scope_key,visibility,created_at)
      VALUES (?,?,'DERIVED_FROM',?,?,?)`).run(id, source, extra.scopeKey ?? scopeKey, extra.visibility ?? 'group_shared', now);
  }

  it('paginates real speakers, searches names and IDs literally, and measures rolling activity without a write', () => {
    for (let i = 1; i <= 25; i++) spoken(`m${i}`, `u${i}`, { createdAt: now - i });
    spoken('older', 'u2', { createdAt: now - day * 7 });
    spoken('new', 'u2', { authorName: '岚舟%_', createdAt: now });
    spoken('old-name', 'u2', { authorName: '不应采用', meta: { ...inbound, sessionOnly: true } });
    spoken('bot', 'u2', { meta: { origin: 'synthetic' } });
    const before = db.serialize();
    expect(read({ memberPage: '2' }).body).toMatchObject({ memberTotal: 25, members: Array.from({ length: 5 }, (_, i) => ({ uid: `u${i + 21}` })) });
    expect(read({ tab: 'directory', q: '%_' }).body).toEqual({ scopeKey, memberTotal: 1, memberPageSize: 20,
      members: [{ name: '岚舟%_', uid: 'u2', messages: 3, lastAt: now }] });
    expect(read({ tab: 'directory', q: 'U2' }).body).toMatchObject({ memberTotal: 7 });
    expect(read({ uid: 'u2', tab: 'messages' }).body).toMatchObject({ uid: 'u2', name: '岚舟%_',
      summary: { firstAt: now - day * 7, lastAt: now, messages: 3, speakers: 1, activity: [0, 0, 0, 0, 0, 0, 2] },
      items: [{ id: 'new' }, { id: 'm2' }, { id: 'older' }] });
    expect(db.serialize().equals(before)).toBe(true);
  });

  it('never attributes a group topic, a substring match or a third-party quote to the speaker', () => {
    spoken('q1', '12'); spoken('q2', '123');
    fact('preference', 'user:12:coffee', ['q1']);
    fact('other-person', 'user:123:music', ['q1']);
    fact('room', 'project:music', ['q1']);
    fact('ambiguous', 'user:12:3:coffee', ['q1']);
    fact('mismatch', 'user:12:goal', ['q2']);
    fact('mixed', 'user:12:trip', ['q2', 'q1'], { meta: { sourceTrust: 'model_or_third_party', category: 'project_fact' } });
    fact('manual', 'user:12:rules', [], { meta: fromAdmin });
    fact('portrait-field', 'user:12:portrait.summary', [], { meta: { ...fromAdmin, portrait: true } });
    fact('not-sourced', 'user:12:bad', []);
    expect(read({ uid: '12' }).body).toMatchObject({ total: 4, categories: { preference: 2, project_fact: 1, other: 1 },
      items: [{ id: 'manual', source: 'manual', evidence: [] }, { id: 'mixed', source: 'reported', sources: 2 },
        { id: 'mismatch', source: 'reported', evidence: [{ id: 'q2', uid: '123' }] },
        { id: 'preference', source: 'self', evidence: [{ id: 'q1', uid: '12' }] }] });
    expect(read({ uid: '12', category: 'project_fact' }).body).toMatchObject({ total: 1, summary: { facts: 4 }, items: [{ id: 'mixed' }] });
  });

  it('admits no foreign scope, persona, mismatched visibility, held review, unverifiable origin or synthetic claim', () => {
    const variants: Partial<SeedAtomInput>[] = [
      { scopeKey: 'qq:group:101' }, { scopeKey: 'other:group:100', visibility: 'public' }, { visibility: 'private' },
      { visibility: 'public' }, { personaId: 'other' }, { meta: { ...inbound, sessionOnly: true } },
      { meta: { origin: 'synthetic' } }, { meta: { origin: 'external_tool' } }, { meta: {} },
      { meta: { ...inbound, sourceTrust: 'external_tool' } }, { meta: { ...inbound, sessionOnly: 'false' } },
    ];
    spoken('good', 'u1');
    variants.forEach((extra, i) => {
      const id = `secret${i}`;
      spoken(id, id, extra);
      fact(`hidden${i}`, 'user:u1:info', ['good', id]);
      expect(validPortraitMember(db, createPrivacyWall(db), scopeKey, id)).toBe(false);
      expect(read({ uid: id }).status).toBe(404);
    });
    spoken('quarantine', 'secret-review');
    fact('held', 'user:u1:held', ['quarantine']);
    enqueueMemoryReview(db, { scopeKey, visibility: 'group_shared', dedupeKey: 'test', kind: 'trust_conflict',
      payload: { proposedAtomId: 'held', proposedSourceIds: ['quarantine'] } });
    fact('model', 'user:u1:model', [], { meta: { sourceTrust: 'model_or_third_party' } });
    fact('anchor', 'entity:who', [], { meta: { ...fromAdmin, entityAnchor: true } });
    fact('episode', 'episode:2026-02-09', ['good']);
    fact('pruned', 'user:u1:forgot', [], { meta: { ...fromAdmin, forgotten: true } });
    fact('expired', 'user:u1:temp', [], { meta: fromAdmin });
    db.prepare("UPDATE atoms SET is_active=0 WHERE id='expired'").run();
    db.exec(`INSERT INTO atoms(id,kind,visibility,scope_key,subject_key,content,meta,created_at,expires_at)
      VALUES ('old','claim','group_shared','qq:group:100','user:u1:old','old','{"sourceTrust":"admin_explicit"}',10,20)`);
    const result = read();
    expect(result.body).toMatchObject({ summary: { messages: 1, facts: 0 }, memberTotal: 1, members: [{ uid: 'u1' }], items: [] });
    expect(JSON.stringify(result.body)).not.toContain('secret');
    expect(validPortraitMember(db, createPrivacyWall(db), scopeKey, 'u1')).toBe(true);
    const denied = { ...createPrivacyWall(db), clause: () => ({ sql: '0', params: [] }) };
    expect(validPortraitMember(db, denied, scopeKey, 'u1')).toBe(false);
    expect(memoryPortraits(db, denied, { scopeKey }, now).body).toMatchObject({ memberTotal: 0, summary: { messages: 0, facts: 0 } });
  });

  it('keeps private conversations separate from authorized groups and does not infer personal traits from a conversation', () => {
    const privateScope = 'qq:private:u1';
    const wall = createPrivacyWall(db);
    wall.grantMembership({ scopeKey, uid: 'u1', alias: '其他会话的昵称' });
    spoken('foreign', 'u1');
    fact('group', 'user:u1:coffee', ['foreign']);
    const options = { scopeKey: privateScope, visibility: 'private' as const };
    spoken('local', 'u1', options);
    fact('private-claim', 'a-friend', ['local'], { ...options, meta: { sourceTrust: 'inbound_private', category: 'identity' } });
    const answer = read({ scopeKey: privateScope });
    expect(answer.body).not.toHaveProperty('members');
    expect(answer.body).toMatchObject({ total: 1, summary: { messages: 1 }, items: [{ id: 'private-claim', source: 'conversation', evidence: [{ id: 'local' }] }] });
    expect(validPortraitMember(db, wall, privateScope, 'u1')).toBe(false);
    expect(read({ scopeKey: privateScope, uid: 'u1' }).status).toBe(400);
  });

  it('uses stable pagination and a bounded evidence preview even with many sources', () => {
    const ids = Array.from({ length: 15 }, (_, i) => `utterance-${i}`);
    ids.forEach(id => spoken(id, 'member'));
    for (let i = 0; i < 12; i++) fact(`fact-${i}`, 'user:member:tea', ids);
    const result = read({ uid: 'member', page: '2' });
    expect(result.body).toMatchObject({ total: 12, pageSize: 10, items: [{ id: 'fact-1', sources: 15,
      evidence: ids.slice(-5).reverse().map(id => ({ id })) }, { id: 'fact-0' }] });
    expect(read({ uid: 'member', page: '3' }).body).toMatchObject({ total: 12, items: [] });
  });

  it('routes via Studio and rejects invalid, overly broad, or unsupported requests', async () => {
    const api = createCognitiveApi({ db, cognitive: createCognitiveLedger(db) });
    const empty = await api.handle({ method: 'GET', path: '/api/cognitive/portraits', query: { scopeKey } });
    expect(empty).toMatchObject({ status: 200, headers: { 'Cache-Control': 'no-store' }, body: { memberTotal: 0, summary: { firstAt: null, lastAt: null } } });
    for (const [k, v] of Object.entries({ page: '-1', memberPage: '2.5', tab: 'raw', q: 'Q'.repeat(129), uid: 'u:2', personaId: 'p', category: 'constructor' })) {
      expect(read({ [k]: v }).status, k).toBe(400);
    }
    for (const invalid of ['', 'global', 'all', 'persona:group:7', 'qq:group:' + 'a'.repeat(512)]) expect(read({ scopeKey: invalid }).status).toBe(400);
  });
});
