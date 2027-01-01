import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { createCognitiveApi, CONVERSATION_ROUTES } from '../../src/studio/cognitive-api.ts';
import { portraitFields, isPortraitClaim } from '../../src/studio/portrait-fields.ts';
import type { PortraitSnapshot } from '../../src/shared/portrait-fields.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const path = '/api/cognitive/portrait-fields';
const scopeKey = 'qq:group:123';
const visibility = 'group_shared';
const uid = '109';
const person = { scopeKey, uid };
const single = { scopeKey: 'web:private:travel:42' };
function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const cognitive = createCognitiveLedger(db);
  const kick = vi.fn();
  const api = createCognitiveApi({ db, cognitive, backfill: { kick, running: false } });
  const read = async (query: Record<string, string> = { scopeKey }) => {
    const res = await api.handle({ method: 'GET', path, query });
    expect(res.status).toBe(200);
    expect(res.headers?.['Cache-Control']).toBe('no-store');
    return res.body as PortraitSnapshot;
  };
  const put = (snapshot: PortraitSnapshot, changes: Record<string, unknown>, confirmClear = false, extra: Record<string, unknown> = {}) =>
    api.handle({ method: 'PUT', path, body: { scopeKey: snapshot.scopeKey, uid: snapshot.uid, version: snapshot.version, changes, confirmClear, ...extra } });
  seedAtom(db, { id: 'person', authorId: uid, authorName: '小林', content: '我喜欢徒步', scopeKey, visibility, meta: { origin: 'inbound' } });
  return { db, cognitive, read, put, api, kick };
}

describe('Studio portrait editing', () => {
  it('requires explicit Studio provenance and checks mode again inside the field writer', async () => {
    const { db, read } = setup();
    expect(isPortraitClaim({ portrait: true, sourceTrust: 'inbound_group', source: 'studio' })).toBe(false);
    expect(isPortraitClaim({ portrait: true, sourceTrust: 'admin_explicit', source: 'tool' })).toBe(false);
    expect(isPortraitClaim({ portrait: true, sourceTrust: 'admin_explicit', source: 'studio' })).toBe(true);
    const before = await read();
    const result = portraitFields(db, createCognitiveLedger(db, () => 'readonly'), { method: 'PUT', path,
      body: { scopeKey, changes: { summary: '禁止写入' }, version: before.version, confirmClear: false } });
    expect(result.status).toBe(403);
    expect(await read()).toEqual(before);
  });

  it('uses the existing scoped core blocks, preserves unrelated keys and never crosses networks, visibility or personas', async () => {
    const { read, put, cognitive, api } = setup();
    const base = { scopeKey, label: '原文', key: 'profile:summary', visibility } as const;
    cognitive.coreBlocks.upsert({ ...base, content: '隔离内容', personaId: 'other' });
    cognitive.coreBlocks.upsert({ ...base, content: '旧公开块', visibility: 'public', key: 'profile:interests' });
    cognitive.coreBlocks.upsert({ ...base, content: '不相关', key: 'other' });
    const before = await read();
    expect(before.fields).toEqual({});
    expect(before.locked).toEqual(['interests']);
    expect(await put(before, { interests: '不允许覆盖' })).toMatchObject({ status: 409 });
    expect(await put(before, { name: '读书会', summary: '线下读书' })).toMatchObject({ status: 200 });
    expect(cognitive.coreBlocks.get(scopeKey, 'profile:summary')).toMatchObject({ visibility, content: '线下读书' });
    expect((await read({ scopeKey: 'qq-work:group:123' })).fields).toEqual({});
    expect(await put(await read(), { name: '', summary: '' }, true)).toMatchObject({ status: 200 });
    expect(cognitive.coreBlocks.get(scopeKey, 'profile:summary')).toBeUndefined();
    expect(cognitive.coreBlocks.get(scopeKey, 'profile:summary', 'other')?.content).toBe('隔离内容');
    expect(cognitive.coreBlocks.get(scopeKey, 'other')?.content).toBe('不相关');
    expect(cognitive.coreBlocks.get(scopeKey, 'profile:interests')?.content).toBe('旧公开块');
    const start = await read(single);
    expect(await put(start, { summary: '私聊内容' })).toMatchObject({ status: 200 });
    expect(cognitive.coreBlocks.get('web:private:travel:42', 'profile:summary')).toMatchObject({ visibility: 'private' });
    const scopes = await api.handle({ method: 'GET', path: '/api/cognitive/scopes' });
    expect(scopes.body).toMatchObject({ scopes: expect.arrayContaining([expect.objectContaining({ ...single, atoms: 0 })]) });
  });

  it('requires an exact member with eligible speech, not a shared name, a grant or a session-only message', async () => {
    const { api, db, put, read } = setup();
    for (const query of [{}, { scopeKey: 'all' }, { scopeKey: 'persona:private:1' }, { ...person, personaId: 'x' },
      { ...single, uid }, { scopeKey, uid: '' }, { scopeKey, uid: 'x:1' }]) {
      expect((await api.handle({ method: 'GET', path, query })).status).toBe(400);
    }
    seedAtom(db, { id: 'inactive', scopeKey, visibility, authorId: 'x', authorName: '小林', meta: { origin: 'inbound', sessionOnly: true } });
    expect((await api.handle({ method: 'GET', path, query: { scopeKey, uid: 'x' } })).status).toBe(404);
    const before = await read(person);
    expect((await put(before, { summary: 'x' }, false, { uid: 'x' })).status).toBe(404);
    expect((await put(before, { summary: 'x' }, false, { scopeKey: 'qq-work:group:123' })).status).toBe(404);
    expect((await put(before, { summary: 'x' }, false, { uid: undefined })).status).toBe(409);
    expect((await read()).fields).toEqual({});
  });

  it('creates FTS-backed member facts, supersedes edits and keeps history on clear', async () => {
    const { db, api, cognitive, kick, put, read } = setup();
    const initial = await read(person);
    const first = await put(initial, { name: '小林', interests: '骑行' });
    expect(first.status).toBe(200);
    const saved = first.body as PortraitSnapshot;
    const old = saved.fields.interests!.atomId!;
    expect(cognitive.getAtom(old)).toMatchObject({ scopeKey, visibility, subjectKey: 'user:109:portrait.interests', isActive: true,
      meta: { portrait: true, sourceTrust: 'admin_explicit' } });
    expect(cognitive.coreBlocks.list(scopeKey)).toHaveLength(0);
    expect(kick).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT count(*) FROM fts_atoms WHERE rowid=?').pluck().get(cognitive.getAtom(old)!.seq)).toBe(1);
    expect((await api.handle({ method: 'POST', path: '/api/cognitive/claims', body: { scopeKey, supersedeAtomId: old, content: 'wrong' } })).status).toBe(409);
    expect((await put(saved, { interests: '阅读' })).status).toBe(200);
    const updated = await read(person);
    expect(updated.fields.interests?.value).toBe('阅读');
    expect(cognitive.getAtom(old)?.isActive).toBe(false);
    expect(await put(updated, { interests: '' })).toMatchObject({ status: 400 });
    expect(await put(updated, { interests: '' }, true)).toMatchObject({ status: 200 });
    expect((await read(person)).fields).toEqual({ name: expect.objectContaining({ value: '小林' }) });
    expect(cognitive.getAtom(updated.fields.interests!.atomId!)?.isActive).toBe(false);
    expect(db.prepare("SELECT count(*) FROM links WHERE relation='SUPERSEDES'").pluck().get()).toBe(2);
  });

  it('rejects stale drafts and invalid fields, and rolls an entire multi-field write back on failure', async () => {
    const { put, read, db, cognitive } = setup();
    const initial = await read();
    for (const invalid of [{}, { rules: 123 }, { name: 'x'.repeat(49) }, { rules: '\0' }, { unknown: 'x' }]) {
      expect((await put(initial, invalid)).status).toBe(400);
    }
    expect((await put(initial, { name: '声明' }, false, { visibility: 'public' })).status).toBe(400);
    const results = await Promise.all([put(initial, { summary: 'A' }), put(initial, { summary: 'B' })]);
    expect(results.map(r => r.status)).toEqual([200, 409]);
    const first = await read();
    cognitive.coreBlocks.upsert({ scopeKey, visibility, key: 'profile:summary', content: 'A', label: 'other' });
    expect((await put(first, { summary: 'stale' })).status).toBe(409);
    db.exec("CREATE TRIGGER fail_second BEFORE INSERT ON core_blocks WHEN NEW.key='procedural:rules' BEGIN SELECT RAISE(ABORT, 'test'); END");
    expect((await put(await read(), { name: '不能写一半', rules: '不能写一半' })).status).toBe(500);
    expect((await read()).fields.name).toBeUndefined();
  });

  it('does not let a manual update leave an obsolete proposal actionable', async () => {
    const { db, put, read } = setup();
    const { id } = enqueueMemoryReview(db, { scopeKey, visibility, kind: 'core_block_proposal', dedupeKey: 'profile:summary',
      expectedRevision: 0, payload: { key: 'profile:summary', content: '旧提案' } });
    await put(await read(), { summary: '手工内容' });
    expect(db.prepare('SELECT status FROM memory_review_queue WHERE id=?').pluck().get(id)).toBe('stale');
  });

  it('refuses to adopt a non-portrait claim that happens to use a reserved key', async () => {
    const { db, cognitive, read, put } = setup();
    const fact = { id: 'pre-existing', scopeKey, visibility, subjectKey: 'user:109:portrait.name', content: '其他来源' } as const;
    seedAtom(db, { ...fact, kind: 'claim' });
    const draft = await read(person);
    expect(draft.locked).toContain('name');
    expect(draft.fields.name).toBeUndefined();
    expect((await put(draft, { name: 'other' })).status).toBe(409);
    expect(cognitive.getAtom(fact.id)?.isActive).toBe(true);
  });

  it('enforces read-only and detached memory ownership', async () => {
    const { db, cognitive, read } = setup();
    const { version } = await read();
    for (const mode of ['readonly', 'off'] as const) {
      const api = createCognitiveApi({ db, cognitive: createCognitiveLedger(db, () => mode) });
      expect((await api.handle({ method: 'GET', path, query: { scopeKey } })).status).toBe(200);
      expect((await api.handle({ method: 'PUT', path, body: { scopeKey, version, changes: { name: 'x' }, confirmClear: false } })).status).toBe(403);
    }
    const api = createCognitiveApi({ db, cognitive }, CONVERSATION_ROUTES);
    for (const route of [path, '/api/cognitive/portraits']) expect((await api.handle({ method: 'GET', path: route, query: { scopeKey } })).status).toBe(404);
  });
});
