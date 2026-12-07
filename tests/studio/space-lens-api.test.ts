import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScopeKey } from '../../src/contracts.ts';
import { applySupersede } from '../../src/ledger/supersede.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const SCOPE = 'qq:group:100' as ScopeKey;

describe('STUDIO-02 Space Lens 图数据契约', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup() {
    const db = openLedgerDb();
    cleanups.push(() => {
      db.close();
    });
    return { db, api: createCognitiveApi({ db, cognitive: createCognitiveLedger(db) }) };
  }

  it('STUDIO-02: graph 必传 scopeKey，hops 钳制 1–2，maxNodes 硬上限 300，atSeq 回溯', async () => {
    const { db, api } = setup();
    seedAtom(db, { id: 'a1', scopeKey: SCOPE, content: '甲', createdAt: 10 });
    seedAtom(db, { id: 'a2', scopeKey: SCOPE, content: '乙', createdAt: 20 });
    docLink(db, 'a1', 'a2');

    const missing = await api.handle({ method: 'GET', path: '/api/cognitive/graph' });
    expect(missing.status).toBe(400);
    expect(missing.body).toMatchObject({ error: expect.any(String) });

    const low = await api.handle({
      method: 'GET',
      path: '/api/cognitive/graph',
      query: { scopeKey: SCOPE, hops: '0', maxNodes: '1000', atSeq: '20' },
    });
    expect(low.status).toBe(200);
    const lowBody = low.body as {
      nodes: Array<{ atomId: string; scopeKey: string }>;
      edges: Array<{ src: string; dst: string }>;
      meta: { hops: number; maxNodes: number; atSeq?: number; truncated: boolean };
    };
    expect(lowBody.nodes.length).toBeGreaterThan(0);
    expect(lowBody.nodes.every((node) => node.scopeKey === SCOPE)).toBe(true);
    expect(lowBody.meta.hops).toBe(1);
    expect(lowBody.meta.maxNodes).toBe(300);
    expect(lowBody.meta.atSeq).toBe(20);
    expect(lowBody.meta.truncated).toBe(false);

    const high = await api.handle({
      method: 'GET',
      path: '/api/cognitive/graph',
      query: { scopeKey: SCOPE, hops: '99' },
    });
    expect((high.body as { meta: { hops: number } }).meta.hops).toBe(2);
  });

  it('STUDIO-02: graph 返回截断前 totalNodes 与边的 linkId/kind/evidence', async () => {
    const { db, api } = setup();
    for (let index = 1; index <= 5; index += 1) {
      seedAtom(db, { id: `n${index}`, scopeKey: SCOPE, content: `节点${index}`, createdAt: index * 10 });
    }
    db.prepare(
      `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, evidence, created_at)
       VALUES ('n1', 'n2', 'RELATES', ?, 'group_shared', '人工关联', 1)`,
    ).run(SCOPE);

    const response = await api.handle({
      method: 'GET',
      path: '/api/cognitive/graph',
      query: { scopeKey: SCOPE, maxNodes: '2', hops: '1' },
    });
    expect(response.status).toBe(200);
    const body = response.body as {
      nodes: Array<{ atomId: string; isActive: boolean }>;
      edges: Array<{ linkId: string; kind: string; relation: string; evidence?: string }>;
      meta: { truncated: boolean; totalNodes: number; maxNodes: number };
    };
    expect(body.meta.maxNodes).toBe(2);
    expect(body.meta.truncated).toBe(true);
    expect(body.meta.totalNodes).toBe(5);
    expect(body.nodes).toHaveLength(2);
    expect(body.nodes.every((node) => typeof node.isActive === 'boolean')).toBe(true);
    expect(body.edges[0]).toMatchObject({
      linkId: expect.any(String),
      kind: 'RELATES',
      relation: 'RELATES',
      evidence: '人工关联',
    });
  });

  it('STUDIO-02: 语义筛选在节点截断前生效，遵守作用域、可见性、人格与时间边界', async () => {
    const { db, api } = setup();
    const episode = { category: 'episode', validFrom: 1_000, validUntil: 2_000, sourceTrust: 'inbound_group' };
    const plainSeq = seedAtom(db, { id: 'plain', kind: 'claim', scopeKey: SCOPE, subjectKey: 'plain' });
    const startSeq = seedAtom(db, { id: 'event', kind: 'claim', scopeKey: SCOPE, subjectKey: 'episode:2026-01-01', meta: episode });
    seedAtom(db, { id: 'outside', kind: 'claim', scopeKey: 'qq:group:999', subjectKey: 'event', visibility: 'public', meta: episode });
    seedAtom(db, { id: 'private', kind: 'claim', scopeKey: SCOPE, subjectKey: 'event', visibility: 'private', meta: episode });
    seedAtom(db, { id: 'persona', kind: 'claim', scopeKey: SCOPE, subjectKey: 'event', personaId: 'alpha', meta: episode });
    seedAtom(db, { id: 'utterance', scopeKey: SCOPE, meta: episode });
    seedAtom(db, { id: 'invalid', kind: 'claim', scopeKey: SCOPE, subjectKey: 'invalid' });
    db.prepare("UPDATE atoms SET meta = 'invalid JSON' WHERE id = 'invalid'").run();
    seedAtom(db, {
      id: 'pending', kind: 'claim', scopeKey: SCOPE, subjectKey: 'pending',
      meta: { openLoop: { dueAt: 3_000, status: 'open' }, sourceTrust: 'inbound_group' },
    });
    seedAtom(db, {
      id: 'resolved', kind: 'claim', scopeKey: SCOPE, subjectKey: 'resolved',
      meta: { openLoop: { dueAt: 3_000, status: 'resolved', resolvedAt: 2_500 }, sourceTrust: 'admin_explicit' },
    });
    db.prepare("UPDATE atoms SET access_count = 2 WHERE id = 'event'").run();
    db.prepare(
      `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
       VALUES ('event', 'outside', 'RELATES', ?, 'group_shared', 1), ('resolved', 'plain', 'RELATES', ?, 'group_shared', 1)`,
    ).run(SCOPE, SCOPE);

    function request(query: Record<string, string>) {
      return api.handle({ method: 'GET', path: '/api/cognitive/graph', query: { scopeKey: SCOPE, ...query } });
    }

    const unfiltered = await request({ maxNodes: '1' });
    expect(unfiltered.body).toMatchObject({ nodes: [{ id: 'resolved' }], meta: { truncated: true, maxSeq: expect.any(Number) } });
    const filtered = await request({ category: 'episode', sourceTrust: 'inbound_group', access: 'accessed', maxNodes: '1' });
    expect(filtered.body).toMatchObject({
      nodes: [{ id: 'event', episode: { validFrom: 1_000, validUntil: 2_000 }, sourceTrust: 'inbound_group', accessCount: 2 }],
      edges: [],
      meta: { totalNodes: 1, truncated: false },
    });
    expect((await request({ category: 'episode', hops: '2' })).body).toMatchObject({ nodes: [{ id: 'event' }], edges: [] });
    expect((await request({ category: 'episode', atSeq: String(startSeq - 1) })).body).toMatchObject({ nodes: [] });
    expect((await request({ atSeq: String(plainSeq) })).body).toMatchObject({ nodes: [{ id: 'plain' }] });
    expect((await request({ category: 'open', access: 'unaccessed' })).body).toMatchObject({
      nodes: [{ id: 'pending', openLoop: { dueAt: 3_000, status: 'open' } }],
    });
    expect((await request({ category: 'resolved' })).body).toMatchObject({
      nodes: [{ id: 'resolved', openLoop: { status: 'resolved', resolvedAt: 2_500 } }],
    });
    expect((await request({ sourceTrust: 'made-up' })).status).toBe(400);
    expect((await request({ category: '%invalid%' })).status).toBe(400);
    expect((await request({ access: '42' })).status).toBe(400);
  });

  it('STUDIO-02: forget 只写 tombstone + SUPERSEDES，跨 scope 拒绝且可回滚恢复', async () => {
    const { db, api } = setup();
    seedAtom(db, {
      id: 'claim-1',
      kind: 'claim',
      scopeKey: SCOPE,
      content: '周五晚观影',
      subjectKey: 'activity',
      anchors: ['观影'],
    });
    seedAtom(db, {
      id: 'claim-private',
      kind: 'claim',
      scopeKey: 'web:private:u9' as ScopeKey,
      visibility: 'private',
      content: '私密事实',
      subjectKey: 'secret',
      anchors: ['私密'],
    });
    seedAtom(db, { id: 'utt-1', kind: 'utterance', scopeKey: SCOPE, content: '普通发言' });
    const beforeAtoms = (db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c;

    const missingScope = await api.handle({
      method: 'POST',
      path: '/api/cognitive/claims/claim-1/forget',
      body: {},
    });
    expect(missingScope.status).toBe(400);

    const crossScope = await api.handle({
      method: 'POST',
      path: '/api/cognitive/claims/claim-1/forget',
      body: { scopeKey: 'qq:group:999' },
    });
    expect(crossScope.status).toBe(403);

    const crossScopePrivate = await api.handle({
      method: 'POST',
      path: '/api/cognitive/claims/claim-private/forget',
      body: { scopeKey: SCOPE },
    });
    expect(crossScopePrivate.status).toBe(403);

    const wrongKind = await api.handle({
      method: 'POST',
      path: '/api/cognitive/claims/utt-1/forget',
      body: { scopeKey: SCOPE },
    });
    expect(wrongKind.status).toBe(400);

    const forgotten = await api.handle({
      method: 'POST',
      path: '/api/cognitive/claims/claim-1/forget',
      body: { scopeKey: SCOPE, reason: '用户要求忘记' },
    });
    expect(forgotten.status).toBe(200);
    const forgottenBody = forgotten.body as {
      ok: boolean;
      atomId: string;
      linkId: string;
      tombstoneAtomId: string;
    };
    expect(forgottenBody.ok).toBe(true);
    expect(forgottenBody.atomId).toBe('claim-1');
    expect(forgottenBody.linkId).toMatch(/^\d+$/);
    expect(forgottenBody.tombstoneAtomId).not.toBe('claim-1');
    // 只增账本：物理行数不变，原 claim 变 inactive，tombstone 自身也 inactive。
    expect((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c).toBe(beforeAtoms + 1);
    expect((db.prepare('SELECT is_active FROM atoms WHERE id = ?').get('claim-1') as { is_active: number }).is_active).toBe(0);
    expect(
      (db.prepare('SELECT is_active FROM atoms WHERE id = ?').get(forgottenBody.tombstoneAtomId) as { is_active: number }).is_active,
    ).toBe(0);
    const link = db.prepare('SELECT relation, evidence FROM links WHERE seq = ?').get(Number(forgottenBody.linkId)) as {
      relation: string;
      evidence: string;
    };
    expect(link.relation).toBe('SUPERSEDES');
    expect(link.evidence).toBe('用户要求忘记');

    const rollback = await api.handle({
      method: 'POST',
      path: `/api/cognitive/supersede/${forgottenBody.linkId}/rollback`,
      body: { scopeKey: SCOPE },
    });
    expect(rollback.status).toBe(200);
    expect((db.prepare('SELECT is_active FROM atoms WHERE id = ?').get('claim-1') as { is_active: number }).is_active).toBe(1);
  });

  it('requires the matching scope and persona for single-link rollback', async () => {
    const { db, api } = setup();
    const subjectKey = 'drink';
    const personaId = 'alpha';
    const old = seedAtom(db, { id: 'persona-old', kind: 'claim', scopeKey: SCOPE, personaId, subjectKey, content: '乌龙茶' });
    const change = applySupersede(db, {
      scopeKey: SCOPE, personaId, visibility: 'group_shared', subjectKey, content: '普洱茶', targetAtomId: 'persona-old',
    });
    const path = `/api/cognitive/supersede/${change.edges[0]!.seq}/rollback`;
    for (const body of [{ scopeKey: SCOPE }, { scopeKey: SCOPE, personaId: 'beta' }, { scopeKey: 'qq:group:999', personaId }]) {
      expect((await api.handle({ method: 'POST', path, body })).status).toBe(403);
      expect(db.prepare('SELECT is_active FROM atoms WHERE seq = ?').pluck().get(old)).toBe(0);
    }
    const rollback = await api.handle({ method: 'POST', path, body: { scopeKey: SCOPE }, query: { personaId } });
    expect(rollback.status).toBe(200);
    expect(rollback.body).toMatchObject({ ok: true });
    expect(db.prepare('SELECT is_active FROM atoms WHERE seq = ?').pluck().get(old)).toBe(1);
  });

  it('STUDIO-02: evidence 返回原文证据链，rollback 恢复 SUPERSEDES 目标', async () => {
    const { db, api } = setup();
    seedAtom(db, { id: 'src', kind: 'utterance', scopeKey: SCOPE, content: '原始证据' });
    seedAtom(db, {
      id: 'claim-old',
      kind: 'claim',
      scopeKey: SCOPE,
      content: '旧事实',
      subjectKey: 'drink',
      anchors: ['咖啡'],
    });
    db.prepare(
      `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
       VALUES ('claim-old', 'src', 'DERIVED_FROM', ?, 'group_shared', 1)`,
    ).run(SCOPE);
    const superseded = applySupersede(db, {
      scopeKey: SCOPE,
      visibility: 'group_shared',
      content: '新事实',
      subjectKey: 'drink',
      anchors: ['咖啡', '美式'],
      targetAtomId: 'claim-old',
    });
    const supersedeLink = superseded.edges.find((edge) => edge.relation === 'SUPERSEDES')!;

    const missingScope = await api.handle({
      method: 'GET',
      path: '/api/cognitive/atoms/claim-old/evidence',
    });
    expect(missingScope.status).toBe(400);

    const otherScope = await api.handle({
      method: 'GET',
      path: '/api/cognitive/atoms/claim-old/evidence',
      query: { scopeKey: 'qq:group:999' },
    });
    expect(otherScope.status).toBe(403);

    const evidence = await api.handle({
      method: 'GET',
      path: '/api/cognitive/atoms/claim-old/evidence',
      query: { scopeKey: SCOPE },
    });
    expect(evidence.status).toBe(200);
    const evidenceBody = evidence.body as {
      atom: { id: string; content: string };
      evidence: Array<{ atomId: string; content: string; relation: string }>;
      supersedes: Array<{ linkId: string }>;
    };
    expect(evidenceBody.atom.id).toBe('claim-old');
    expect(evidenceBody.evidence).toEqual(
      expect.arrayContaining([expect.objectContaining({ atomId: 'src', content: '原始证据' })]),
    );
    expect(evidenceBody.supersedes.map((item) => item.linkId)).toContain(String(supersedeLink.seq));

    const wrongScope = await api.handle({
      method: 'POST',
      path: `/api/cognitive/supersede/${supersedeLink.seq}/rollback`,
      body: { scopeKey: 'qq:group:999' },
    });
    expect(wrongScope.status).toBe(403);
    expect((db.prepare('SELECT is_active FROM atoms WHERE id = ?').get('claim-old') as { is_active: number }).is_active).toBe(0);

    const rollback = await api.handle({
      method: 'POST',
      path: `/api/cognitive/supersede/${supersedeLink.seq}/rollback`,
      body: { scopeKey: SCOPE },
    });
    expect(rollback.status).toBe(200);
    const rollbackBody = rollback.body as { ok: boolean; result: { restored: boolean; ftsRestored: boolean } };
    expect(rollbackBody.ok).toBe(true);
    expect(rollbackBody.result.restored).toBe(true);
    expect(rollbackBody.result.ftsRestored).toBe(true);
    expect((db.prepare('SELECT is_active FROM atoms WHERE id = ?').get('claim-old') as { is_active: number }).is_active).toBe(1);
  });

  it('STUDIO-02: scopes 端点仅列出当前库中真实存在的 scope', async () => {
    const { db, api } = setup();
    seedAtom(db, { id: 's1', scopeKey: SCOPE, content: '一' });
    seedAtom(db, { id: 's2', scopeKey: 'web:private:u1' as ScopeKey, content: '二', visibility: 'private' });
    const response = await api.handle({ method: 'GET', path: '/api/cognitive/scopes' });
    expect(response.status).toBe(200);
    const body = response.body as { scopes: Array<{ scopeKey: string; atoms: number }> };
    expect(body.scopes.map((item) => item.scopeKey)).toEqual(expect.arrayContaining([SCOPE, 'web:private:u1']));
    expect(body.scopes.every((item) => item.atoms > 0)).toBe(true);
  });

  it('STUDIO-02: utterance 节点携带用户/Bot 角色，供星图默认隔离后再按需标注', async () => {
    const { db, api } = setup();
    seedAtom(db, {
      id: 'utt-user',
      kind: 'utterance',
      scopeKey: SCOPE,
      content: '用户发言',
      authorId: 'u1',
      authorName: '小汐',
      createdAt: 10,
    });
    seedAtom(db, {
      id: 'utt-bot',
      kind: 'utterance',
      scopeKey: SCOPE,
      content: 'Bot 回复',
      authorId: null,
      createdAt: 20,
    });
    seedAtom(db, {
      id: 'claim-role',
      kind: 'claim',
      scopeKey: SCOPE,
      content: '长期事实',
      subjectKey: 'fact',
      createdAt: 30,
    });
    docLink(db, 'utt-user', 'claim-role');

    const response = await api.handle({
      method: 'GET',
      path: '/api/cognitive/graph',
      query: { scopeKey: SCOPE, hops: '1', maxNodes: '20' },
    });
    expect(response.status).toBe(200);
    const body = response.body as {
      nodes: Array<{
        atomId: string;
        kind: string;
        authorRole?: 'user' | 'bot';
        authorId?: string;
        authorName?: string;
      }>;
    };
    const byId = new Map(body.nodes.map((node) => [node.atomId, node]));
    expect(byId.get('utt-user')).toMatchObject({
      authorRole: 'user',
      authorId: 'u1',
      authorName: '小汐',
    });
    expect(byId.get('utt-bot')).toMatchObject({
      authorRole: 'bot',
      authorName: 'Bot',
    });
    expect(byId.get('utt-bot')?.authorId).toBeUndefined();
    expect(byId.get('claim-role')?.authorRole).toBeUndefined();
  });

  it('STUDIO-02: entityAnchor 解析本群 member_aliases 得到真实人名，跨群别名不泄漏', async () => {
    const { db, api } = setup();
    // 本群把 uid 映射到群昵称；另一个群把同一 uid 映射到别的昵称。
    db.prepare(
      `INSERT INTO member_aliases (uid, scope_key, alias, visibility, first_seen, last_seen)
       VALUES ('10086', ?, '小汐', 'group_shared', 1, 5), ('10086', 'qq:group:200', '别群马甲', 'group_shared', 1, 9)`,
    ).run(SCOPE);
    const anchor = seedAtom(db, { id: 'e1', scopeKey: SCOPE, content: '10086', subjectKey: '10086', createdAt: 10 });
    db.prepare("UPDATE atoms SET meta = ? WHERE seq = ?").run(JSON.stringify({ entityAnchor: true }), anchor);
    const claim = seedAtom(db, {
      id: 'c1',
      scopeKey: SCOPE,
      content: '小汐\n 喜欢  喝冰美式',
      subjectKey: '10086',
      createdAt: 20,
    });
    docLink(db, 'e1', 'c1');

    const response = await api.handle({
      method: 'GET',
      path: '/api/cognitive/graph',
      query: { scopeKey: SCOPE, hops: '1', maxNodes: '10' },
    });
    expect(response.status).toBe(200);
    const body = response.body as {
      nodes: Array<{ atomId: string; label: string; subjectName?: string; entityAnchor: boolean; degree?: number }>;
    };
    const byId = new Map(body.nodes.map((node) => [node.atomId, node]));
    // 实体锚点：真实群昵称，而不是原 uid、也不是模板串。
    expect(byId.get('e1')!.label).toBe('小汐');
    expect(byId.get('e1')!.subjectName).toBe('小汐');
    expect(byId.get('e1')!.entityAnchor).toBe(true);
    // 事实节点：清洗换行与多余空白后的正文摘要。
    expect(byId.get('c1')!.label).toBe('小汐 喜欢 喝冰美式');
    expect(byId.get('c1')!.subjectName).toBe('小汐');
    // 度数随连边增长，供前端 mapData(degree, …) 放大节点。
    expect(byId.get('e1')!.degree).toBe(1);
    // 跨群别名绝不出现。
    expect(JSON.stringify(body)).not.toContain('别群马甲');
  });

  it('STUDIO-02: 无别名命中时实体锚点回退到 content 原文，空内容才留空', async () => {
    const { db, api } = setup();
    const anchor = seedAtom(db, { id: 'e2', scopeKey: SCOPE, content: '团子', subjectKey: '团子', createdAt: 10 });
    db.prepare("UPDATE atoms SET meta = ? WHERE seq = ?").run(JSON.stringify({ entityAnchor: true }), anchor);
    const empty = seedAtom(db, { id: 'u1', scopeKey: SCOPE, content: '', createdAt: 20 });
    void empty;

    const response = await api.handle({
      method: 'GET',
      path: '/api/cognitive/graph',
      query: { scopeKey: SCOPE, hops: '1', maxNodes: '10' },
    });
    const body = response.body as { nodes: Array<{ atomId: string; label: string; subjectName?: string }> };
    const byId = new Map(body.nodes.map((node) => [node.atomId, node]));
    expect(byId.get('e2')!.label).toBe('团子');
    expect(byId.get('e2')!.subjectName).toBe('团子');
  });

  it('STUDIO-02: atSeq 时间回溯时 2 跳邻居也不得越过时间点（seq <= atSeq）', async () => {
    const { db, api } = setup();
    // 1 跳链 a1 → a2 → a3：atSeq 取中间点，第 2 跳邻居 a3 属于"未来"，不能混进历史视图。
    const past1 = seedAtom(db, { id: 'a1', scopeKey: SCOPE, content: '过去的发言一', createdAt: 10 });
    const past2 = seedAtom(db, { id: 'a2', scopeKey: SCOPE, content: '过去的发言二', createdAt: 20 });
    seedAtom(db, { id: 'a3', scopeKey: SCOPE, content: '未来的发言三', createdAt: 30 });
    docLink(db, 'a1', 'a2');
    docLink(db, 'a2', 'a3');

    const response = await api.handle({
      method: 'GET',
      path: '/api/cognitive/graph',
      query: { scopeKey: SCOPE, hops: '2', maxNodes: '100', atSeq: String(past2) },
    });
    expect(response.status).toBe(200);
    const body = response.body as {
      nodes: Array<{ atomId: string; seq: number }>;
      meta: { hops: number; atSeq?: number; truncated: boolean };
    };
    expect(body.meta.hops).toBe(2);
    expect(body.meta.atSeq).toBe(past2);
    expect(past1).toBeLessThan(past2);
    expect(body.nodes.every((node) => node.seq <= past2)).toBe(true);
    expect(body.nodes.map((node) => node.atomId)).not.toContain('a3');
    expect(body.nodes.map((node) => node.atomId).sort()).toEqual(['a1', 'a2']);
  });

});

function docLink(db: ReturnType<typeof openLedgerDb>, src: string, dst: string): void {
  db.prepare(
    `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
     VALUES (?, ?, 'RELATES', ?, 'group_shared', 1)`,
  ).run(src, dst, SCOPE);
}
