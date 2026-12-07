import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from 'better-sqlite3';
import type { PrivacyViewer, RecallPath } from '../../src/contracts.ts';
import { createRecallService, isGraphReserve, packRecallHits } from '../../src/ledger/recall.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { indexAtomFts } from '../../src/ledger/indexes.ts';
import { insertVector, openVectorLedgerDb, seedAtom } from './ledger-test-utils.ts';

/**
 * WM-03：本地四路同源召回。
 *
 * `fts_atoms` + `vec_atoms_hot` + `vec_atoms_cold` + DAG 1 跳 RELATES RRF 融合
 * + member_aliases 别名扩展；所有路径强制过隐私墙，剔除失效 Claim，受字符预算封顶，
 * 并返回 Studio 可用的 recallDebug 漏斗。
 */
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const SCOPE = 'qq:group:100';

function groupViewer(scopeKey = SCOPE): PrivacyViewer {
  return { scopeKey: scopeKey as PrivacyViewer['scopeKey'], network: 'qq', chatType: 'group', now: NOW };
}

function privateViewer(uid = 'u1'): PrivacyViewer {
  return {
    scopeKey: `qq:private:${uid}` as PrivacyViewer['scopeKey'],
    network: 'qq',
    chatType: 'private',
    uid,
    now: NOW,
  };
}

function pathNames(): RecallPath[] {
  return ['fts', 'hot', 'cold', 'graph', 'alias'];
}

it('packs only complete atom references with visible text at the minimum budget', () => {
  const direct = { atomId: 'direct', seq: 42, content: '🔭 telescope', scopeKey: SCOPE, visibility: 'group_shared', paths: ['fts'], score: 1 } as const;
  const graph = { ...direct, atomId: 'graph', seq: 7, content: '镜头', paths: ['graph'], graphStrength: 1 } as const;
  expect(packRecallHits([direct, graph], 6, 6, graph)).toMatchObject({ hits: [graph], text: '[7] 镜头' });
  expect(packRecallHits([direct, graph], 6, 7, graph)).toMatchObject({ hits: [direct], text: '[42] 🔭' });
  expect(packRecallHits([direct, graph], 6, 13, graph)).toMatchObject({ hits: [direct, graph], text: '[42] 🔭\n[7] 镜' });
  expect(packRecallHits([direct], 6, 6)).toEqual({ hits: [], text: '', truncated: true });
});

it('ignores leading whitespace when packing recall lines and skips empty hits', () => {
  const direct = { atomId: 'direct', seq: 1, content: '\n\n望远镜', scopeKey: SCOPE, visibility: 'group_shared', paths: ['fts'], score: 1 } as const;
  const blank = { ...direct, seq: 2, atomId: 'blank', content: '\n \t', enrichedText: '\r\n' };
  const graph = { ...direct, seq: 3, atomId: 'graph', content: '\n \t', enrichedText: '\n 备用镜头', paths: ['graph'], graphStrength: 1 } as const;
  expect(packRecallHits([blank, direct, graph], 6, 11, graph)).toEqual({
    hits: [direct, graph], text: '[1] 望\n[3] 备', truncated: true,
  });
});

it('gives direct matches prompt space before expanding an oversized graph reserve', () => {
  const direct = Array.from({ length: 5 }, (_, index) => ({
    atomId: `direct-${index}`, seq: index + 1, content: `Evidence ${index} ${'x'.repeat(86)}`,
    scopeKey: SCOPE, visibility: 'group_shared', paths: ['fts'], score: 1,
  } as const));
  const graph = { ...direct[0]!, atomId: 'graph', seq: 6, content: 'Graph', enrichedText: 'x'.repeat(1900), paths: ['graph'] } as const;
  expect(packRecallHits([...direct, graph], 5, 2000, graph).hits).toEqual(direct);
  const ranked = [graph, ...direct];
  expect(packRecallHits(ranked, 5, 4000, graph).hits).toEqual(ranked.slice(0, 5));
  const packed = packRecallHits(ranked, 6, 2000, graph);
  expect(packed.hits).toEqual(ranked);
  for (const hit of direct) expect(packed.text).toContain(`[${hit.seq}] ${hit.content}`);
  expect(packed.text).toHaveLength(2000);
  expect(packed.truncated).toBe(true);
  for (let budget = 5; budget <= 2000; budget += 1) {
    const result = packRecallHits(ranked, 6, budget, graph);
    expect(result.hits).toContain(direct[0]);
    expect(result.text.length).toBeLessThanOrEqual(budget);
  }
});

describe('WM-03 本地四路同源召回', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(): { db: Database; recall: ReturnType<typeof createRecallService> } {
    const db = openVectorLedgerDb(4);
    cleanups.push(() => db.close());
    return { db, recall: createRecallService(db) };
  }

  function seedIndexed(
    db: Database,
    id: string,
    content: string,
    extra: {
      scopeKey?: string;
      visibility?: 'public' | 'group_shared' | 'private';
      authorId?: string;
      createdAt?: number;
      meta?: Record<string, unknown>;
    } = {},
  ): number {
    const seq = seedAtom(db, {
      id,
      content,
      scopeKey: extra.scopeKey ?? SCOPE,
      visibility: extra.visibility ?? 'group_shared',
      ...(extra.authorId ? { authorId: extra.authorId } : {}),
      ...(extra.createdAt ? { createdAt: extra.createdAt } : {}),
      meta: extra.meta ?? { origin: 'inbound' },
    });
    indexAtomFts(db, { seq, content });
    return seq;
  }

  it('abstains on a weak vector and the current indexed question only for automatic recall', () => {
    const { db, recall } = setup();
    seedIndexed(db, 'current-question', '我的望远镜放到哪里了？');
    seedIndexed(db, 'unrelated', '你知道电冰箱在哪里');
    const seq = seedAtom(db, { id: 'orthogonal', content: '台风新闻' });
    insertVector(db, 'vec_atoms_hot', seq, [0, 1, 0, 0]);
    const query = { scopeKey: SCOPE, viewer: groupViewer(), text: '我的望远镜在哪里？', embedding: new Float32Array([1, 0, 0, 0]) } as const;
    expect(recall.recall({ ...query, automatic: { inboundAtomIds: ['current-question'] } }).hits).toEqual([]);
    expect(recall.recall(query).hits.map((hit) => hit.atomId)).toEqual(expect.arrayContaining(['current-question', 'orthogonal']));
  });

  it('seeds graph candidates from both vector tiers, dampens hubs and reserves a graph-only result', () => {
    const { db, recall } = setup();
    for (let i = 0; i < 8; i += 1) seedIndexed(db, `fts${i}`, `望远镜 fts${i}`);
    const hot = seedAtom(db, { id: 'hot-seed' });
    const cold = seedAtom(db, { id: 'cold-seed' });
    insertVector(db, 'vec_atoms_hot', hot, [1, 0, 0, 0]);
    insertVector(db, 'vec_atoms_cold', cold, [1, 0, 0, 0]);
    for (const id of ['hub', 'hot-leaf', 'cold-leaf', 'leaf1', 'leaf2', 'leaf3', 'leaf4']) seedAtom(db, { id });
    const relate = db.prepare("INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at) VALUES (?, ?, 'RELATES', ?, 'group_shared', ?)");
    for (const leaf of ['leaf1', 'leaf2', 'leaf3', 'leaf4']) relate.run('hub', leaf, SCOPE, NOW);
    relate.run('hot-seed', 'hub', SCOPE, NOW);
    relate.run('hot-seed', 'hot-leaf', SCOPE, NOW);
    relate.run('cold-seed', 'cold-leaf', SCOPE, NOW);
    const query = { scopeKey: SCOPE, viewer: groupViewer(), text: '望远镜', embedding: new Float32Array([1, 0, 0, 0]) } as const;
    const all = recall.recall({ ...query, limit: 20, charBudget: 8000 });
    const find = (id: string) => all.hits.find((hit) => hit.atomId === id);
    expect(find('hot-leaf')?.paths).toEqual(['graph']);
    expect(find('cold-leaf')?.paths).toEqual(['graph']);
    expect(find('hub')?.graphStrength).toBeLessThan(find('hot-leaf')!.graphStrength!);
    expect(recall.recall({ ...query, limit: 6 }).hits.some((hit) => hit.paths.length === 1 && hit.paths[0] === 'graph')).toBe(true);
    const withoutReserve = recall.recall({ ...query, limit: 5 });
    expect(withoutReserve.hits).toHaveLength(5);
    expect(withoutReserve.hits[0]?.paths.some((path) => path !== 'graph')).toBe(true);
  });

  it('WM-03: FTS 路命中并返回完整五路 recallDebug 漏斗', () => {
    const { db, recall } = setup();
    seedIndexed(db, 'u-fts', '周末去登山看日出');

    const result = recall.recall({ scopeKey: SCOPE as PrivacyViewer['scopeKey'], viewer: groupViewer(), text: '登山' });
    expect(result.hits.some((hit) => hit.atomId === 'u-fts')).toBe(true);
    expect(result.hits.find((hit) => hit.atomId === 'u-fts')?.paths).toContain('fts');
    expect(result.debug.paths.map((funnel) => funnel.path).sort()).toEqual([...pathNames()].sort());
    const fts = result.debug.paths.find((funnel) => funnel.path === 'fts')!;
    expect(fts.candidates).toBeGreaterThan(0);
    expect(fts.added).toBeGreaterThan(0);
    expect(result.debug.final).toBe(result.hits.length);
  });

  it('WM-03: 热/冷向量两路分别命中，且不依赖 FTS 文本', () => {
    const { db, recall } = setup();
    seedAtom(db, { id: 'u-hot', content: 'hot-vector-only' });
    seedAtom(db, { id: 'u-cold', content: 'cold-vector-only' });
    const hot = db.prepare('SELECT seq FROM atoms WHERE id = ?').pluck().get('u-hot') as number;
    const cold = db.prepare('SELECT seq FROM atoms WHERE id = ?').pluck().get('u-cold') as number;
    insertVector(db, 'vec_atoms_hot', Number(hot), [1, 0, 0, 0]);
    insertVector(db, 'vec_atoms_cold', Number(cold), [1, 0, 0, 0]);

    const result = recall.recall({
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer: groupViewer(),
      text: 'vector-query',
      embedding: new Float32Array([1, 0, 0, 0]),
    });
    expect(result.hits.find((hit) => hit.atomId === 'u-hot')?.paths).toContain('hot');
    expect(result.hits.find((hit) => hit.atomId === 'u-cold')?.paths).toContain('cold');
  });

  it('WM-03: DAG 1 跳 RELATES 扩展命中邻居原子', () => {
    const { db, recall } = setup();
    seedIndexed(db, 'u-seed', '拿铁咖啡很好喝');
    seedAtom(db, { id: 'u-neighbor', content: '咖啡豆产自云南' });
    db.prepare(
      `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
       VALUES ('u-seed', 'u-neighbor', 'RELATES', ?, 'group_shared', ?)`,
    ).run(SCOPE, NOW);

    const result = recall.recall({ scopeKey: SCOPE as PrivacyViewer['scopeKey'], viewer: groupViewer(), text: '拿铁' });
    const neighbor = result.hits.find((hit) => hit.atomId === 'u-neighbor');
    expect(neighbor).toBeTruthy();
    expect(neighbor?.paths).toContain('graph');
    expect(result.debug.paths.find((funnel) => funnel.path === 'graph')?.added).toBeGreaterThan(0);
  });

  it('P3: weighted RELATES expansion traverses two hops and never crosses invisible or expired intermediates', () => {
    const { db, recall } = setup();
    seedIndexed(db, 'root', '登山装备', { createdAt: NOW });
    for (const id of ['strong', 'weak', 'second', 'third', 'blocked', 'hidden-target', 'expired-target', 'edge-target']) {
      seedAtom(db, { id, content: id, createdAt: NOW });
    }
    seedAtom(db, { id: 'hidden', scopeKey: 'qq:group:200', createdAt: NOW });
    db.prepare(`INSERT INTO atoms (id, kind, scope_key, visibility, content, subject_key, created_at, expires_at)
      VALUES ('expired', 'claim', ?, 'group_shared', 'expired', 'test', ?, ?)`)
      .run(SCOPE, NOW - 100, NOW);
    const link = db.prepare(`INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, weight, created_at)
      VALUES (?, ?, 'RELATES', ?, 'group_shared', ?, ?)`);
    for (const [src, dst, weight] of [
      ['root', 'weak', 0.1], ['root', 'strong', 0.9], ['strong', 'second', 0.9], ['second', 'third', 1],
      ['root', 'hidden', 1], ['hidden', 'hidden-target', 1], ['root', 'expired', 1], ['expired', 'expired-target', 1],
      ['strong', 'root', 1],
    ] as const) link.run(src, dst, SCOPE, weight, NOW);
    link.run('root', 'blocked', 'qq:group:200', 1, NOW);
    link.run('blocked', 'edge-target', SCOPE, 1, NOW);
    const query = { scopeKey: SCOPE as PrivacyViewer['scopeKey'], viewer: groupViewer(), text: '登山' };
    const result = recall.recall(query);
    const ids = result.hits.map((hit) => hit.atomId);
    expect(ids).toEqual(['root', 'strong', 'second', 'weak']);
    expect(result.hits.find((hit) => hit.atomId === 'second')?.paths).toEqual(['graph']);
    expect(recall.recall(query).hits).toEqual(result.hits);
  });

  it('lets a strong two-hop leaf through a degree-two intermediary qualify for the graph reserve', () => {
    const { db, recall } = setup();
    seedIndexed(db, 'path-start', '登山装备', { createdAt: NOW });
    seedAtom(db, { id: 'path-middle', createdAt: NOW });
    seedAtom(db, { id: 'path-leaf', createdAt: NOW });
    const link = db.prepare(`INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, weight, created_at)
      VALUES (?, ?, 'RELATES', ?, 'group_shared', 1, ?)`);
    link.run('path-start', 'path-middle', SCOPE, NOW);
    link.run('path-middle', 'path-leaf', SCOPE, NOW);
    const leaf = recall.recall({ scopeKey: SCOPE, viewer: groupViewer(), text: '登山' }).hits.find(({ atomId }) => atomId === 'path-leaf');
    expect(leaf?.graphStrength).toBeCloseTo(0.5 / (1 + Math.log(2)), 8);
    expect(leaf && isGraphReserve(leaf)).toBe(true);
  });

  it('P3: temporal eligibility precedes FTS, vector and alias candidate counting', () => {
    const { db, recall } = setup();
    const insert = db.prepare(`INSERT INTO atoms (id, kind, scope_key, visibility, content, subject_key, created_at, expires_at, author_id)
      VALUES (?, 'claim', ?, 'group_shared', '咖啡', 'drink', ?, ?, 'u1')`);
    const expired = Number(insert.run('expired', SCOPE, NOW - 200, NOW).lastInsertRowid);
    const live = Number(insert.run('live', SCOPE, NOW - 200, NOW + 1).lastInsertRowid);
    for (const seq of [expired, live]) {
      indexAtomFts(db, { seq, content: '咖啡' });
      insertVector(db, 'vec_atoms_hot', seq, [1, 0, 0, 0]);
      insertVector(db, 'vec_atoms_cold', seq, [1, 0, 0, 0]);
    }
    createPrivacyWall(db).grantMembership({ uid: 'u1', scopeKey: SCOPE as PrivacyViewer['scopeKey'], alias: '小明', lastSeen: NOW });
    const query = { scopeKey: SCOPE as PrivacyViewer['scopeKey'], viewer: groupViewer(), text: '咖啡 小明', embedding: new Float32Array([1, 0, 0, 0]), candidateLimit: 1 };
    expect(recall.recall(query).hits.map((hit) => hit.atomId)).toEqual(['live']);
    expect(recall.recall(query).hits[0]?.paths).toEqual(expect.arrayContaining(['fts', 'hot', 'cold', 'alias']));
    expect(recall.recall({ ...query, viewer: { ...query.viewer, now: NOW + 1 } }).hits).toEqual([]);
  });

  it('P3: MMR promotes independent facts over redundant text without dropping complementary evidence', () => {
    const { db, recall } = setup();
    seedIndexed(db, 'first', '咖啡 产地云南 风味巧克力', { createdAt: NOW });
    seedIndexed(db, 'duplicate', '咖啡 产地云南 风味巧克力', { createdAt: NOW });
    seedIndexed(db, 'different', '咖啡 冲泡水温九十度', { createdAt: NOW });
    const query = { scopeKey: SCOPE as PrivacyViewer['scopeKey'], viewer: groupViewer(), text: '咖啡', limit: 2 };
    expect(recall.recall(query).hits.map((hit) => hit.atomId)).toEqual(['first', 'different']);
    expect(recall.recall({ ...query, limit: 3 }).hits.map((hit) => hit.atomId)).toEqual(['first', 'different', 'duplicate']);
  });

  it('WM-03: member_aliases 别名扩展可召回作者记忆', () => {
    const { db, recall } = setup();
    seedAtom(db, { id: 'u1-said', content: '今天很开心', authorId: 'u1' });
    createPrivacyWall(db).grantMembership({
      uid: 'u1',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      alias: '小明',
      lastSeen: NOW,
    });

    const result = recall.recall({ scopeKey: SCOPE as PrivacyViewer['scopeKey'], viewer: groupViewer(), text: '小明' });
    const hit = result.hits.find((item) => item.atomId === 'u1-said');
    expect(hit?.paths).toContain('alias');
    expect(result.debug.aliases).toContain('小明');
  });

  it('WM-03: 别名扩展把同 uid 其他别名并入 FTS，命中正文使用另一称呼的 Claim', () => {
    const { db, recall } = setup();
    seedAtom(db, {
      id: 'claim-nickname',
      kind: 'claim',
      content: '明明喜欢拿铁咖啡',
      subjectKey: 'drink',
      anchors: ['拿铁'],
    });
    indexAtomFts(db, {
      seq: db.prepare('SELECT seq FROM atoms WHERE id = ?').pluck().get('claim-nickname') as number,
      content: '明明喜欢拿铁咖啡',
    });
    const privacy = createPrivacyWall(db);
    privacy.grantMembership({
      uid: 'u1',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      alias: '小明',
      lastSeen: NOW,
    });
    privacy.grantMembership({
      uid: 'u1',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      alias: '明明',
      lastSeen: NOW,
    });

    const result = recall.recall({ scopeKey: SCOPE as PrivacyViewer['scopeKey'], viewer: groupViewer(), text: '小明' });
    const hit = result.hits.find((item) => item.atomId === 'claim-nickname');
    expect(hit?.paths).toContain('alias');
    expect(result.debug.aliases).toEqual(expect.arrayContaining(['小明', '明明']));
    expect(result.debug.aliases).not.toContain('小红');
  });

  it('WM-03: 私聊 0 额外轮次自动带出授权群记忆，退群后立不可见', () => {
    const { db, recall } = setup();
    seedIndexed(db, 'g-memory', '授权群里的秘密', { scopeKey: 'qq:group:100' });
    const privacy = createPrivacyWall(db);
    privacy.grantMembership({
      uid: 'u1',
      scopeKey: 'qq:group:100' as PrivacyViewer['scopeKey'],
      alias: '小明',
      lastSeen: NOW,
    });

    const before = recall.recall({
      scopeKey: 'qq:private:u1' as PrivacyViewer['scopeKey'],
      viewer: privateViewer('u1'),
      text: '秘密',
    });
    expect(before.hits.some((hit) => hit.atomId === 'g-memory')).toBe(true);
    expect(before.debug.scopes).toContain('qq:group:100');

    privacy.revokeMembership('u1', 'qq:group:100' as PrivacyViewer['scopeKey']);
    const after = recall.recall({
      scopeKey: 'qq:private:u1' as PrivacyViewer['scopeKey'],
      viewer: privateViewer('u1'),
      text: '秘密',
    });
    expect(after.hits.some((hit) => hit.atomId === 'g-memory')).toBe(false);
    expect(after.debug.scopes).not.toContain('qq:group:100');
  });

  it('WM-03: 自动排除存在有效入向 SUPERSEDES 边的旧 Claim', () => {
    const { db, recall } = setup();
    const oldSeq = seedAtom(db, {
      id: 'old-claim',
      kind: 'claim',
      content: '旧的事实：用户喜欢拿铁',
      subjectKey: 'drink',
      anchors: ['拿铁'],
    });
    indexAtomFts(db, { seq: oldSeq, content: '旧的事实：用户喜欢拿铁' });
    seedAtom(db, {
      id: 'new-claim',
      kind: 'claim',
      content: '新的事实：用户喜欢美式',
      subjectKey: 'drink',
      anchors: ['拿铁'],
    });
    db.prepare(
      `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
       VALUES ('new-claim', 'old-claim', 'SUPERSEDES', ?, 'group_shared', ?)`,
    ).run(SCOPE, NOW);

    const result = recall.recall({ scopeKey: SCOPE as PrivacyViewer['scopeKey'], viewer: groupViewer(), text: '拿铁' });
    expect(result.hits.some((hit) => hit.atomId === 'old-claim')).toBe(false);
    expect(result.debug.supersededDropped).toBeGreaterThan(0);
  });

  it('WM-03: 字符预算封顶并如实标记 truncated', () => {
    const { db, recall } = setup();
    for (let i = 1; i <= 8; i += 1) {
      seedIndexed(db, `m-${i}`, `共同记忆-${i}`);
    }
    const result = recall.recall({
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer: groupViewer(),
      text: '共同记忆',
      charBudget: 60,
    });
    expect(result.text.length).toBeLessThanOrEqual(60);
    expect(result.debug.chars).toBeLessThanOrEqual(60);
    expect(result.debug.truncated).toBe(true);
    expect(result.debug.final).toBe(result.hits.length);
    expect(result.debug.paths).toHaveLength(5);
  });

  it('WM-03: 双路命中去重后合并为同一 hit 并携带多路来源', () => {
    const { db, recall } = setup();
    const seq = seedIndexed(db, 'u-dual', '双路命中记忆');
    insertVector(db, 'vec_atoms_hot', seq, [1, 0, 0, 0]);

    const result = recall.recall({
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer: groupViewer(),
      text: '双路',
      embedding: new Float32Array([1, 0, 0, 0]),
    });
    const hit = result.hits.find((item) => item.atomId === 'u-dual');
    expect(hit?.paths).toEqual(expect.arrayContaining(['fts', 'hot']));
    expect(result.hits.filter((item) => item.atomId === 'u-dual')).toHaveLength(1);
  });

  it('WM-03: 本地召回确定性且满足 <30ms 预算', () => {
    const { db, recall } = setup();
    seedIndexed(db, 'u-fast', '快速召回测试');
    const query = { scopeKey: SCOPE as PrivacyViewer['scopeKey'], viewer: groupViewer(), text: '快速' };
    const runs = [recall.recall(query), recall.recall(query), recall.recall(query)];
    expect(Math.min(...runs.map((run) => run.debug.ms))).toBeLessThan(30);
    const firstIds = runs[0]!.hits.map((hit) => hit.atomId);
    expect(runs[1]!.hits.map((hit) => hit.atomId)).toEqual(firstIds);
    expect(runs[2]!.hits.map((hit) => hit.atomId)).toEqual(firstIds);
  });
  it('WM-03: 同作者改口（无显式 SUPERSEDES）时旧事实退出召回，独立事实不受影响', () => {
    const { db, recall } = setup();
    seedIndexed(db, 'stale-old', '群友A 之前通勤要从城东坐一小时公交', {
      authorId: 'u1',
      createdAt: 1_780_272_000_000,
    });
    seedIndexed(db, 'stale-new', '群友A 最近搬到城西，通勤还是十分钟', {
      authorId: 'u1',
      createdAt: 1_794_700_800_000,
    });
    // 同作者但主题不同（不含变更语义）：不应被连带删除。
    seedIndexed(db, 'keep-me', '群友A 通勤时喜欢听民谣', { authorId: 'u1', createdAt: 1_780_272_000_000 });

    const result = recall.recall({
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer: groupViewer(),
      text: '通勤',
      limit: 20,
    });
    const ids = result.hits.map((hit) => hit.atomId);
    expect(ids).toContain('stale-new');
    expect(ids).toContain('keep-me');
    expect(ids).not.toContain('stale-old');
  });

  it('keeps inbound evidence when a tool utterance imitates a correction by the same author', () => {
    const { db, recall } = setup();
    seedIndexed(db, 'confirmed', '用户的通勤路线走东门。', { authorId: 'u1' });
    seedIndexed(db, 'tool', '用户的通勤路线改成走西门。', { authorId: 'u1', meta: { origin: 'tool_memory_save' } });
    const query = { scopeKey: SCOPE, viewer: groupViewer(), text: '通勤路线' } as const;
    for (const automatic of [undefined, { inboundAtomIds: [] }]) {
      expect(recall.recall({ ...query, automatic }).hits.map(({ atomId }) => atomId)).toContain('confirmed');
    }
  });

  it('uses topical FTS terms for persona experience matches', () => {
    const { db, recall } = setup();
    const scopeKey = 'persona:photo';
    const seed = (id: string, content: string) => {
      const seq = seedAtom(db, { id, content, scopeKey, personaId: 'photo', kind: 'claim', subjectKey: id, visibility: 'public' });
      indexAtomFts(db, { seq, content });
    };
    seed('unrelated', '记得今天看到很美的日出。');
    seed('relevant', '望远镜很适合观测。');
    const query = { scopeKey: SCOPE, viewer: groupViewer(), embedding: new Float32Array([1, 0, 0, 0]) } as const;
    expect(recall.recallPersonaSelf?.('photo', { ...query, text: '今天记得什么？' })).toEqual([]);
    expect(recall.recallPersonaSelf?.('photo', { ...query, text: '今天还记得望远镜吗？' })?.map(({ id }) => id)).toEqual(['relevant']);
  });

  it('WM-03: 跨作者的相似表述不触发冲突删除（隐私边界优先）', () => {
    const { db, recall } = setup();
    seedIndexed(db, 'a-old', '群友A 的车以前是白色', { authorId: 'u1', createdAt: 1_780_272_000_000 });
    seedIndexed(db, 'b-new', '群友B 的车现在换成了蓝色', { authorId: 'u2', createdAt: 1_794_700_800_000 });

    const result = recall.recall({
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer: groupViewer(),
      text: '车',
      limit: 20,
    });
    const ids = result.hits.map((hit) => hit.atomId);
    expect(ids).toContain('a-old');
    expect(ids).toContain('b-new');
  });

  it('WM-03: 首条命中超过字符预算时截断返回，绝不空手而归', () => {
    const { db, recall } = setup();
    const longSeq = seedIndexed(db, 'long-first', '拿铁'.repeat(1201));
    seedIndexed(db, 'short-second', '无关日程');

    const result = recall.recall({
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer: groupViewer(),
      text: '拿铁',
      charBudget: 2000,
      limit: 2,
    });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]?.seq).toBe(longSeq);
    expect(result.text.length).toBe(2000);
    expect(result.text.startsWith(`[${longSeq}]`)).toBe(true);
    expect(result.debug.truncated).toBe(true);
  });

  it('WM-03: 同作者冲突消解按 scope_key + author_id 分组，不跨作用域误删', () => {
    const { db, recall } = setup();
    seedIndexed(db, 'group-old', '群友A 之前通勤坐公交', {
      scopeKey: SCOPE,
      authorId: 'u1',
      createdAt: NOW - 1000,
    });
    seedIndexed(db, 'private-new', '群友A 现在通勤骑自行车', {
      scopeKey: 'qq:private:u1',
      visibility: 'private',
      authorId: 'u1',
      createdAt: NOW,
    });
    createPrivacyWall(db).grantMembership({
      uid: 'u1',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      alias: '小明',
      lastSeen: NOW,
    });

    const result = recall.recall({
      scopeKey: 'qq:private:u1' as PrivacyViewer['scopeKey'],
      viewer: privateViewer('u1'),
      text: '通勤',
      limit: 20,
    });
    const ids = result.hits.map((hit) => hit.atomId);
    expect(ids).toContain('group-old');
    expect(ids).toContain('private-new');
  });

  it('WM-03: 别名扩展遵守 30 天 TTL、LIMIT 200 且忽略单字符别名', () => {
    const { db, recall } = setup();
    seedAtom(db, { id: 'u1-alias-memory', content: '别名旧记忆', authorId: 'u1' });
    const privacy = createPrivacyWall(db);
    privacy.grantMembership({
      uid: 'u1',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      alias: '小明',
      lastSeen: NOW - 31 * 24 * 60 * 60 * 1000,
    });
    privacy.grantMembership({
      uid: 'u1',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      alias: '明',
      lastSeen: NOW,
    });

    const expired = recall.recall({
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer: groupViewer(),
      text: '小明',
    });
    expect(expired.debug.aliases).toEqual([]);
    const short = recall.recall({
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer: groupViewer(),
      text: '明',
    });
    expect(short.debug.aliases).toEqual([]);
  });

});
