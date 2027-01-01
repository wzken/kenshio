import { expect, it, onTestFinished, vi } from 'vitest';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { reservedMemberKey } from '../../src/ledger/member-portrait.ts';
import type { PortraitSnapshot } from '../../src/shared/portrait-fields.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:group:102450';
const visibility = 'group_shared';
const uid = '1024';
const member = { scopeKey, uid };
const route = '/api/cognitive/portrait-fields';
function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const ledger = createCognitiveLedger(db);
  const api = createCognitiveApi({ db, cognitive: ledger });
  const source = ledger.appendUtterance({ scopeKey, visibility, authorId: uid, authorName: '岚舟',
    content: '我喜欢清晨骑行。', meta: { origin: 'inbound' } });
  const fact = ledger.appendClaim({ scopeKey, visibility, subjectKey: 'user:1024:cycling', content: '岚舟喜欢清晨骑行。',
    meta: { category: 'preference', confidence: .93, sourceTrust: 'inbound_group' }, sourceAtomIds: [source.id] });
  const get = async (query: Record<string, string> = member) => {
    const response = await api.handle({ method: 'GET', path: route, query });
    expect(response.status).toBe(200);
    return response.body as PortraitSnapshot;
  };
  const write = (base: PortraitSnapshot, params: Record<string, unknown>) => api.handle({ method: 'PUT', path: route,
    body: { scopeKey: base.scopeKey, uid: base.uid, version: base.version, ...params } });
  const apply = async (base: PortraitSnapshot, params: Record<string, unknown>) => {
    const result = await write(base, params);
    expect(result.status).toBe(200);
    const next = result.body as PortraitSnapshot;
    expect(next.version).not.toBe(base.version);
    return next;
  };
  return { db, ledger, api, source, fact, get, write, apply };
}

it('requires fresh matching evidence, never trusts client-selected replacement text, and preserves a navigable source', async () => {
  const { ledger, apply, write, get, fact } = setup();
  const initial = await get();
  const { id } = initial.suggestions[0]!;
  expect(initial.fields).toEqual({});
  expect(initial.history).toEqual([]);
  expect((await write(initial, { action: 'accept', id, changes: { interests: '别的内容' } })).status).toBe(400);
  expect((await write(await get({ scopeKey }), { action: 'accept', id })).status).toBe(409);
  const first = await apply(initial, { action: 'accept', id });
  expect(first.fields.interests).toMatchObject({ value: '喜欢清晨骑行', source: 'suggestion' });
  expect(first.history[0]).toMatchObject({ field: 'interests', source: 'suggestion', before: '', after: '喜欢清晨骑行', claimIds: [fact.id] });
  expect(first.suggestions).toEqual([]);
  expect((await write(initial, { action: 'accept', id })).status).toBe(409);
  expect(ledger.getAtom(first.fields.interests!.atomId!)?.visibility).toBe('group_shared');
  expect((await get({ scopeKey })).history).toEqual([]);
  expect((await get({ scopeKey: 'qq:private:1024' })).history).toEqual([]);
});

it('appends interests without silently replacing or truncating the previous text', async () => {
  const { get, apply, write } = setup();
  const full = await apply(await get(), { changes: { interests: '阅读'.repeat(100) }, confirmClear: false });
  const id = full.suggestions[0]!.id;
  expect((await write(full, { action: 'append', id })).status).toBe(400);
  const first = await apply(full, { changes: { interests: '阅读' }, confirmClear: false });
  const next = await apply(first, { action: 'append', id });
  expect(next.fields.interests?.value).toBe('阅读\n喜欢清晨骑行');
  expect(next.history[0]?.before).toBe('阅读');
  expect(next.suggestions).toHaveLength(0);
});

it('rejects a suggestion even when only its underlying fact changed after opening the comparison', async () => {
  const { get, ledger, fact, write } = setup();
  const initial = await get();
  ledger.forgetClaim({ scopeKey, atomId: fact.id });
  const res = await write(initial, { action: 'accept', id: initial.suggestions[0]!.id });
  expect(res).toMatchObject({ status: 409, body: { code: 'suggestion_stale' } });
  expect((await get()).history).toEqual([]);
});

it('persists dismissal and pause separately per person and prevents replay across an ABA lock cycle', async () => {
  const { get, write, apply } = setup();
  const initial = await get();
  const locked = await apply(initial, { action: 'lock', field: 'interests' });
  expect(locked.suggestions).toEqual([]);
  const unlocked = await apply(locked, { action: 'unlock', field: 'interests' });
  expect(unlocked.suggestions).toEqual(initial.suggestions);
  expect((await write(initial, { changes: { interests: 'abc' }, confirmClear: false })).status).toBe(409);
  const paused = await apply(unlocked, { action: 'disable' });
  expect(paused.suggestions).toEqual([]);
  expect((await get({ scopeKey })).suggestionsEnabled).toBe(true);
  const enabled = await apply(paused, { action: 'enable' });
  const dismissed = await apply(enabled, { action: 'dismiss', id: initial.suggestions[0]!.id });
  expect(dismissed.suggestions).toEqual([]);
  expect(await get()).toEqual(dismissed);
  expect(dismissed.fields).toEqual({});
});

it('protects member fields against alternate append, archive, supersede and rollback paths', async () => {
  const { db, ledger, get, api, apply, write } = setup();
  const subjectKey = 'user:1024:portrait.summary';
  expect(reservedMemberKey(subjectKey)).toBe(true);
  expect(reservedMemberKey('user:1024:portraiture')).toBe(false);
  const a = await apply(await get(), { changes: { summary: '骑行', name: '小林' }, confirmClear: false });
  const b = await apply(a, { changes: { summary: '摄影' }, confirmClear: false });
  const locked = await apply(b, { action: 'lock', field: 'summary' });
  const atomId = b.fields.summary!.atomId!;
  expect(() => ledger.appendClaim({ scopeKey, visibility, subjectKey, content: '另写' })).toThrow();
  expect(() => ledger.supersede({ scopeKey, visibility, subjectKey, content: '另写', targetAtomId: atomId })).toThrow();
  expect(() => ledger.forgetClaim({ scopeKey, atomId })).toThrow();
  const link = db.prepare('SELECT seq FROM links WHERE src_id=? AND relation=?').pluck().get(atomId, 'SUPERSEDES');
  expect((await api.handle({ method: 'POST', path: `/api/cognitive/supersede/${link}/rollback`, body: { scopeKey } })).status).toBe(409);
  expect((await write(locked, { changes: { name: '不应写入', summary: '' }, confirmClear: true })).status).toBe(409);
  expect((await write(locked, { action: 'restore', id: b.history[0]!.id, confirmClear: false })).status).toBe(409);
  expect(await get()).toEqual(locked);
  const unlocked = await apply(locked, { action: 'unlock', field: 'summary' });
  const restored = await apply(unlocked, { action: 'restore', id: b.history[0]!.id, confirmClear: false });
  expect(restored.fields).toMatchObject({ name: { value: '小林' }, summary: { value: '骑行', source: 'restore' } });
  expect(restored.history[0]).toMatchObject({ before: '摄影', after: '骑行', source: 'restore' });
  expect(ledger.getAtom(atomId)?.isActive).toBe(false);
});

it('applies core block locks to alternate Studio APIs and requires explicit confirmation to restore an empty value', async () => {
  const { get, api, apply, write } = setup();
  const saved = await apply(await get({ scopeKey }), { changes: { summary: '读书会' }, confirmClear: false });
  const id = saved.history[0]!.id;
  expect((await write(saved, { action: 'restore', id, confirmClear: false })).status).toBe(400);
  const locked = await apply(saved, { action: 'lock', field: 'summary' });
  for (const method of ['PUT', 'DELETE'] as const) {
    const res = await api.handle({ method, path: '/api/cognitive/core-blocks', body: { scopeKey, key: 'profile:summary', content: '别的' } });
    expect(res.status).toBe(409);
  }
  const unlocked = await apply(locked, { action: 'unlock', field: 'summary' });
  const cleared = await apply(unlocked, { action: 'restore', id, confirmClear: true });
  expect(cleared.fields.summary).toBeUndefined();
  expect(cleared.history[0]).toMatchObject({ before: '读书会', after: '', source: 'restore' });
  expect((await write(await get(), { action: 'restore', id, confirmClear: true })).status).toBe(409);
});

it('rolls back both the consumed candidate and its new fact on an interrupted journal commit', async () => {
  const { get, ledger, write, db } = setup();
  const old = await get();
  const append = vi.spyOn(ledger, 'appendClaim');
  db.exec(`CREATE TRIGGER fail_save BEFORE UPDATE ON ledger_meta WHEN NEW.key LIKE 'portrait-journal:%'
    BEGIN SELECT RAISE(ABORT,'failed save'); END`);
  expect((await write(old, { action: 'accept', id: old.suggestions[0]!.id })).status).toBe(500);
  expect(append).toHaveBeenCalledOnce();
  expect(await get()).toEqual(old);
});

it('shows the time of the statement separately from its subject and rejects a plan replacing a current fact', async () => {
  const { ledger, api } = setup();
  const subjectKey = 'work';
  const actual = ledger.appendClaim({ scopeKey, visibility, subjectKey, content: '目前在深圳工作', meta: { sourceTrust: 'admin_explicit' } });
  const create = (body: Record<string, unknown>) => api.handle({ method: 'POST', path: '/api/cognitive/claims', body: { scopeKey, subjectKey, ...body } });
  expect((await create({ content: '明年准备去上海工作', supersedeAtomId: actual.id, temporal: 'current' })).status).toBe(409);
  expect((await create({ content: '上海办公', temporal: 'plan' })).status).toBe(200);
  expect((await create({ content: '广州工作', temporal: 'past' })).status).toBe(200);
  expect((await create({ content: '未知', temporal: 'n/a' })).status).toBe(400);
  for (const patch of [{ scopeKey: 'other:group:102450' as const }, { personaId: 'other' }, { visibility: 'public' as const }]) {
    ledger.appendClaim({ scopeKey, visibility, subjectKey, content: '不得泄漏', ...patch });
  }
  const response = await api.handle({ method: 'GET', path: `/api/cognitive/atoms/${actual.id}/evidence`, query: { scopeKey } });
  expect(JSON.stringify(response.body)).not.toContain('不得泄漏');
  expect(response.body).toMatchObject({ timeline: expect.arrayContaining([
    expect.objectContaining({ temporal: 'current', isActive: true }), expect.objectContaining({ temporal: 'past' }),
    expect.objectContaining({ temporal: 'plan' }),
  ]) });
});
