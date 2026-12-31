import { afterEach, describe, expect, it } from 'vitest';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { memoryPage } from '../../src/studio/memory-page.ts';
import { openLedgerDb, seedAtom, type TestDb } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:group:100';
const path = '/api/cognitive/memories';
describe('Memory workbench live queries', () => {
  let db: TestDb;
  afterEach(() => db.close());
  function setup() {
    db = openLedgerDb();
    const api = createCognitiveApi({ db, cognitive: createCognitiveLedger(db) });
    return (query: Record<string, string> = {}, url = path) => api.handle({ method: 'GET', path: url, query: { scopeKey, ...query } });
  }

  it('returns stable pages and counts before applying kind, never limited to a graph sample', async () => {
    const get = setup();
    const anchor = seedAtom(db, { id: 'anchor', kind: 'claim', subjectKey: 'entity', meta: { entityAnchor: true }, createdAt: 10 });
    for (let n = 0; n < 312; n++) seedAtom(db, { id: `row-${n}`, content: `Coffee ${n}%_`, createdAt: 12 });
    seedAtom(db, { id: 'hot', kind: 'claim', subjectKey: 'drink', createdAt: 40, meta: { sourceTrust: 'admin_explicit' } });
    db.prepare('UPDATE atoms SET access_count=2 WHERE id=?').run('hot');
    const before = db.serialize();
    expect((await get({ kind: 'utterance', page: '4', pageSize: '100', sort: 'oldest' })).body).toMatchObject({
      counts: { utterance: 312, claim: 1, entity: 1, directive: 0 }, total: 312,
      nodes: Array.from({ length: 12 }, (_, n) => expect.objectContaining({ id: `row-${300 + n}` })),
    });
    expect((await get({ q: 'coffee 20%_' })).body).toMatchObject({ total: 1, nodes: [{ id: 'row-20' }] });
    expect((await get({ q: `#${anchor}` })).body).toMatchObject({ nodes: [{ id: 'anchor', entityAnchor: true }] });
    expect((await get({ from: '12', to: '40', pageSize: '1' })).body).toMatchObject({ total: 312, nodes: [{ id: 'row-311' }] });
    expect((await get({ sort: 'access', pageSize: '1' })).body).toMatchObject({ nodes: [{ id: 'hot', accessCount: 2 }] });
    expect((await get({ sourceTrust: 'admin_explicit', access: 'accessed' })).body).toMatchObject({ total: 1, nodes: [{ id: 'hot' }] });
    expect((await get({ page: '1000' })).body).toMatchObject({ total: 314, nodes: [] });
    expect((await get({ maxNodes: '1', focusAtomId: 'row-1' }, '/api/cognitive/graph')).body).toMatchObject({ nodes: [{ id: 'row-1' }] });
    expect(db.serialize().equals(before)).toBe(true);
  });

  it('treats expired and superseded facts as inactive without modifying the ledger', async () => {
    const get = setup();
    db.exec(`INSERT INTO atoms(id,kind,scope_key,visibility,content,subject_key,is_active,created_at,expires_at) VALUES
      ('expired','claim','qq:group:100','group_shared','expired','key1',1,10,20),
      ('old','claim','qq:group:100','group_shared','old','key2',0,11,NULL)`);
    seedAtom(db, { id: 'current', kind: 'claim', subjectKey: 'key3' });
    expect((await get()).body).toMatchObject({ total: 1, nodes: [{ id: 'current', isActive: true }] });
    expect((await get({ status: 'inactive' })).body).toMatchObject({ total: 2, nodes: [{ id: 'old', isActive: false }, { id: 'expired', isActive: false }] });
    expect((await get({ status: 'all' })).body).toMatchObject({ total: 3 });
  });

  it('excludes other scopes even if public, private rows, private personas, and links to them from every view', async () => {
    const get = setup();
    seedAtom(db, { id: 'visible', kind: 'claim', subjectKey: 'safe' });
    seedAtom(db, { id: 'elsewhere', scopeKey: 'qq:group:200', visibility: 'public' });
    seedAtom(db, { id: 'private', visibility: 'private' });
    seedAtom(db, { id: 'persona', personaId: 'alpha' });
    for (const id of ['elsewhere', 'private', 'persona']) {
      db.prepare(`INSERT INTO links(src_id,dst_id,scope_key,visibility,relation,created_at) VALUES ('visible',?,?,'group_shared','DERIVED_FROM',1)`).run(id, scopeKey);
    }
    expect((await get()).body).toMatchObject({ total: 1, counts: { utterance: 0 }, nodes: [{ id: 'visible', hasEdge: false }] });
    expect((await get({ hops: '2', focusAtomId: 'elsewhere' }, '/api/cognitive/graph')).body).toMatchObject({
      nodes: [{ id: 'visible', hasEdge: false }], edges: [], meta: { totalNodes: 1 },
    });
    expect((await get({}, '/api/cognitive/atoms/visible/evidence')).body).toMatchObject({ evidence: [] });
    expect(memoryPage(db, {}, 20, { sql: '1=0', params: [] }, { sql: '0', params: [] }, row => row).body).toMatchObject({ total: 0 });
  });

  it('rejects malformed filters and unsupported partition requests', async () => {
    const get = setup();
    for (const [key, value] of Object.entries({ scopeKey: '', pageSize: '101', page: '-2', kind: 'unknown',
      sort: 'constructor', q: 'x'.repeat(201), status: 'any', from: 'NaN', to: '0', personaId: 'alpha', access: 'any' })) {
      expect((await get({ [key]: value })).status, key).toBe(400);
    }
  });
});
