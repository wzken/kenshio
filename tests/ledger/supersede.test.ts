import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from 'better-sqlite3';
import type { ScopeKey, SupersedeResult } from '../../src/contracts.ts';
import { applySupersede, rollbackSupersede } from '../../src/ledger/supersede.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { ensureVectorIndex, VECTOR_INDEX_MARKER } from '../../src/ledger/indexes.ts';
import { setLedgerMetaValue } from '../../src/ledger/schema.ts';
import {
  ftsContentOf,
  insertFtsContent,
  insertVector,
  openVectorLedgerDb,
  seedAtom,
  vectorBuffer,
  vectorSeqs,
} from './ledger-test-utils.ts';

/**
 * LEDGER-03 / LEDGER-04：确定性 SUPERSEDES 硬更替与零损耗回滚。
 *
 * 约定的确定性规则：同 scope_key / visibility / subject_key，且剔除主体词、停用词与
 * 纯数字后**锚点交集非空**（`|新 ∩ 旧| >= 1`）时才允许启发式硬更替；
 * 真实更新必然引入新词，子集判定会让绝大多数更替失效。
 * 显式 `targetAtomId` 表示调用方已完成判定，跳过启发式匹配。
 */
describe('LEDGER-03 确定性硬更替', () => {
  let db: Database | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  function seedOldClaim(target: string, anchors: readonly string[], content = '用户喜欢拿铁咖啡'): number {
    const seq = seedAtom(db!, {
      id: target,
      kind: 'claim',
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      anchors,
      content,
    });
    insertFtsContent(db!, seq, '用户 喜欢 拿铁 咖啡');
    insertVector(db!, 'vec_atoms_hot', seq, [1, 0, 0, 0]);
    return seq;
  }

  it('LEDGER-03: 同 scope/visibility/subject 且锚点命中时写入 SUPERSEDES 边并停用旧 Claim', () => {
    db = openVectorLedgerDb(4);
    const oldSeq = seedOldClaim('old-claim', ['拿铁', '咖啡']);

    const result = applySupersede(db, {
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: '  user:u1:drink\t',
      content: '用户现在喜欢美式',
      anchors: ['咖啡'],
      targetAtomId: 'old-claim',
    });

    expect(result.claim.kind).toBe('claim');
    expect(result.claim.seq).toBeGreaterThan(oldSeq);
    expect(result.superseded.map((atom) => atom.id)).toEqual(['old-claim']);
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0]?.relation).toBe('SUPERSEDES');
    expect(result.edges[0]?.srcId).toBe(result.claim.id);
    expect(result.edges[0]?.dstId).toBe('old-claim');

    const oldRow = db
      .prepare('SELECT is_active, superseded_at FROM atoms WHERE id = ?')
      .get('old-claim') as { is_active: number; superseded_at: number | null };
    expect(oldRow.is_active).toBe(0);
    expect(oldRow.superseded_at).toBeGreaterThan(0);
  });

  it('LEDGER-03: 锚点交集为空、跨 scope 或跨 visibility 时绝不硬更替', () => {
    db = openVectorLedgerDb(4);
    seedOldClaim('old-claim', ['拿铁', '咖啡']);

    const anchorMiss = applySupersede(db!, {
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      content: '用户改喝别的了',
      anchors: ['美式', '果汁'],
    });
    expect(anchorMiss.superseded).toEqual([]);
    expect(anchorMiss.edges).toEqual([]);

    const scopeMiss = applySupersede(db!, {
      scopeKey: 'qq:group:200',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      content: '另一个群的陈述',
      anchors: ['咖啡'],
    });
    expect(scopeMiss.superseded).toEqual([]);

    const visibilityMiss = applySupersede(db!, {
      scopeKey: 'qq:group:100',
      visibility: 'private',
      subjectKey: 'user:u1:drink',
      content: '私聊里的陈述',
      anchors: ['咖啡'],
    });
    expect(visibilityMiss.superseded).toEqual([]);
    expect(
      (db!.prepare('SELECT is_active FROM atoms WHERE id = ?').get('old-claim') as { is_active: number })
        .is_active,
    ).toBe(1);
  });

  it('LEDGER-03: 真实更新引入新锚点词时按交集命中（不要求互为子集）', () => {
    db = openVectorLedgerDb(4);
    seedAtom(db, {
      id: 'old-residence',
      kind: 'claim',
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: '小明:居住地',
      anchors: ['小明', '住', '深圳', '南山'],
      content: '小明住在深圳南山',
    });

    // 新事实含 "搬到/福田" 等旧集合里没有的词；交集 "深圳" 必须足以触发更替。
    const result = applySupersede(db, {
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: '小明:居住地',
      content: '小明搬到深圳福田了',
      anchors: ['小明', '搬到', '深圳', '福田'],
    });
    expect(result.superseded.map((atom) => atom.id)).toEqual(['old-residence']);
    expect(result.edges).toHaveLength(1);
  });

  it('LEDGER-03: 主体词/停用词/纯数字不参与匹配，过滤后无有效交集则不更替', () => {
    db = openVectorLedgerDb(4);
    seedAtom(db, {
      id: 'old-claim',
      kind: 'claim',
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: '小明:居住地',
      anchors: ['小明', '的', '2024'],
      content: '小明 2024 的记录',
    });

    // 交集只剩主体词 "小明"、停用词 "的/在" 与纯数字 "2024"，过滤后为空。
    const result = applySupersede(db, {
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: '小明:居住地',
      content: '2024 的补充说明',
      anchors: ['小明', '在', '2024'],
    });
    expect(result.superseded).toEqual([]);
    expect(result.edges).toEqual([]);
  });

  it('LEDGER-03: 显式 targetAtomId 跳过锚点启发式，直接完成更替', () => {
    db = openVectorLedgerDb(4);
    seedOldClaim('old-claim', ['拿铁', '咖啡']);

    const result = applySupersede(db, {
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      content: '调用方已完成同义判定的新事实',
      anchors: ['完全', '无关词'],
      targetAtomId: 'old-claim',
      meta: { category: 'preference', confidence: 0.9 },
    });
    expect(result.superseded.map((atom) => atom.id)).toEqual(['old-claim']);
    expect(result.claim.meta).toEqual({ category: 'preference', confidence: 0.9 });
  });

  it('LEDGER-03: 显式目标已失效或不存在时拒绝写入，保留原有账本与索引', () => {
    const database = openVectorLedgerDb(4);
    db = database;
    const oldSeq = seedOldClaim('old-claim', ['拿铁', '咖啡']);
    const sourceId = 'source-utterance';
    seedAtom(database, { id: sourceId, kind: 'utterance', content: '我每天都喝拿铁' });
    const input = {
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      content: '用户现在喜欢美式',
      anchors: ['咖啡'],
      sourceAtomIds: [sourceId],
      targetAtomId: 'old-claim',
    } as const;
    const first = applySupersede(database, input);
    insertVector(database, 'vec_atoms_cold', first.claim.seq, [0, 1, 0, 0]);

    const snapshot = () => ({
      atoms: database.prepare('SELECT * FROM atoms ORDER BY seq').all(),
      links: database.prepare('SELECT * FROM links ORDER BY seq').all(),
      fts: database.prepare('SELECT rowid, * FROM fts_atoms ORDER BY rowid').all(),
      hot: database.prepare('SELECT rowid, embedding FROM vec_atoms_hot ORDER BY rowid').all(),
      cold: database.prepare('SELECT rowid, embedding FROM vec_atoms_cold ORDER BY rowid').all(),
      archive: database.prepare('SELECT * FROM atom_embeddings ORDER BY atom_seq').all(),
      sequences: database.prepare('SELECT * FROM sqlite_sequence ORDER BY name').all(),
    });
    const before = snapshot();
    const retry = { ...input, content: '用户现在喜欢冷萃', newClaimId: 'stale-claim' };

    expect(() => applySupersede(database, retry)).toThrow('SUPERSEDES target is inactive');
    expect(snapshot()).toEqual(before);
    for (const targetAtomId of ['missing-claim', '']) {
      expect(() => applySupersede(database, { ...retry, targetAtomId })).toThrow('SUPERSEDES target not found');
      expect(snapshot()).toEqual(before);
    }

    // 失败不影响已有更替边的回滚，或原始向量的恢复。
    expect(rollbackSupersede(database, first.edges[0]!.seq)).toMatchObject({
      restoredAtomId: 'old-claim', ftsRestored: true, vecRestored: true,
    });
    expect(ftsContentOf(database, oldSeq)).toMatch(/拿铁/);
    expect(vectorSeqs(database, 'vec_atoms_hot')).toContain(oldSeq);
  });

  it('LEDGER-03: 旧 Claim 立即退出活跃 FTS/热向量索引，原文与 DERIVED_FROM 证据链保留', () => {
    db = openVectorLedgerDb(4);
    const oldSeq = seedOldClaim('old-claim', ['拿铁', '咖啡']);
    // 冷表也是「仍然活跃」的检索表；失效节点必须从 hot/cold 同时消失。
    insertVector(db, 'vec_atoms_cold', oldSeq, [0, 1, 0, 0]);
    seedAtom(db, { id: 'source-utterance', kind: 'utterance', content: '我每天都喝拿铁' });
    db.prepare(
      `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, evidence, created_at)
       VALUES ('old-claim', 'source-utterance', 'DERIVED_FROM', 'qq:group:100', 'group_shared', '原话证据', 1)`,
    ).run();

    const result: SupersedeResult = applySupersede(db, {
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      content: '用户现在喜欢美式',
      anchors: ['咖啡'],
      sourceAtomIds: ['source-utterance'],
      targetAtomId: 'old-claim',
    });

    expect(ftsContentOf(db, oldSeq)).toBeUndefined();
    expect(vectorSeqs(db, 'vec_atoms_hot')).not.toContain(oldSeq);
    expect(vectorSeqs(db, 'vec_atoms_cold')).not.toContain(oldSeq);

    // 原始向量字节归档到普通表，供零 embedding 成本回滚。
    const archive = db
      .prepare('SELECT atom_seq, dim, embedding FROM atom_embeddings WHERE atom_seq = ?')
      .get(oldSeq) as { atom_seq: number; dim: number; embedding: Buffer } | undefined;
    expect(archive?.dim).toBe(4);
    expect(Buffer.compare(archive!.embedding, vectorBuffer([1, 0, 0, 0]))).toBe(0);

    const original = db.prepare('SELECT content FROM atoms WHERE id = ?').get('old-claim') as {
      content: string;
    };
    expect(original.content).toBe('用户喜欢拿铁咖啡');

    const links = db
      .prepare('SELECT src_id, dst_id, relation FROM links ORDER BY seq')
      .all() as Array<{ src_id: string; dst_id: string; relation: string }>;
    expect(links).toEqual(
      expect.arrayContaining([
        // 旧 Claim 的原文证据链在更替后原样保留
        { src_id: 'old-claim', dst_id: 'source-utterance', relation: 'DERIVED_FROM' },
        // 新 Claim 同样溯源到原始证据
        { src_id: result.claim.id, dst_id: 'source-utterance', relation: 'DERIVED_FROM' },
      ]),
    );
  });
});

describe('LEDGER-04 硬更替零损耗回滚', () => {
  let db: Database | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  function seedOldClaim(target: string, anchors: readonly string[]): number {
    const seq = seedAtom(db!, {
      id: target,
      kind: 'claim',
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      anchors,
      content: '用户喜欢拿铁咖啡',
    });
    insertFtsContent(db!, seq, '用户 喜欢 拿铁 咖啡');
    insertVector(db!, 'vec_atoms_hot', seq, [1, 0, 0, 0]);
    return seq;
  }

  it('LEDGER-04: 删除 SUPERSEDES 边后旧 Claim 恢复活跃态与 FTS/热向量索引', () => {
    db = openVectorLedgerDb(4);
    const oldSeq = seedAtom(db, {
      id: 'old-claim',
      kind: 'claim',
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      anchors: ['拿铁', '咖啡'],
      content: '用户喜欢拿铁咖啡',
    });
    insertFtsContent(db, oldSeq, '用户 喜欢 拿铁 咖啡');
    insertVector(db, 'vec_atoms_hot', oldSeq, [1, 0, 0, 0]);

    const result = applySupersede(db, {
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      content: '用户现在喜欢美式',
      anchors: ['咖啡'],
      targetAtomId: 'old-claim',
    });
    const edgeSeq = result.edges[0]!.seq;
    expect(ftsContentOf(db, oldSeq)).toBeUndefined();

    const rollback = rollbackSupersede(db, edgeSeq);
    expect(rollback.restored).toBe(true);
    expect(rollback.restoredAtomId).toBe('old-claim');
    expect(rollback.ftsRestored).toBe(true);
    expect(rollback.vecRestored).toBe(true);
    expect(rollback.edgeSeq).toBe(edgeSeq);

    const oldRow = db
      .prepare('SELECT is_active, superseded_at FROM atoms WHERE id = ?')
      .get('old-claim') as { is_active: number; superseded_at: number | null };
    expect(oldRow.is_active).toBe(1);
    expect(oldRow.superseded_at).toBeNull();

    expect(ftsContentOf(db, oldSeq)).toMatch(/拿铁/);
    expect(vectorSeqs(db, 'vec_atoms_hot')).toContain(oldSeq);
    expect(vectorSeqs(db, 'vec_atoms_cold')).not.toContain(oldSeq);
    expect(
      db.prepare("SELECT COUNT(*) AS c FROM links WHERE relation = 'SUPERSEDES'").get(),
    ).toMatchObject({ c: 0 });

    // 原文与证据链不受回滚影响
    expect(
      (db.prepare('SELECT content FROM atoms WHERE id = ?').get('old-claim') as { content: string })
        .content,
    ).toBe('用户喜欢拿铁咖啡');
  });

  it('LEDGER-04: 回滚只影响目标更替边，其它 Claim 与证据链零影响', () => {
    db = openVectorLedgerDb(4);
    seedAtom(db, {
      id: 'claim-drink',
      kind: 'claim',
      subjectKey: 'drink',
      anchors: ['拿铁'],
      content: '用户喜欢拿铁',
    });
    seedAtom(db, {
      id: 'claim-food',
      kind: 'claim',
      subjectKey: 'food',
      anchors: ['拉面'],
      content: '用户喜欢拉面',
    });
    db.prepare(
      `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
       VALUES ('claim-food', 'claim-drink', 'RELATES', 'qq:group:100', 'group_shared', 1)`,
    ).run();

    const first = applySupersede(db, {
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'drink',
      content: '用户改喝美式',
      anchors: ['拿铁'],
      targetAtomId: 'claim-drink',
    });

    rollbackSupersede(db, first.edges[0]!.seq);

    const active = db
      .prepare("SELECT id FROM atoms WHERE is_active = 1 AND kind = 'claim' ORDER BY id")
      .all() as Array<{ id: string }>;
    expect(active.map((row) => row.id)).toEqual(expect.arrayContaining(['claim-drink', 'claim-food']));
    expect(
      db.prepare("SELECT COUNT(*) AS c FROM links WHERE relation = 'SUPERSEDES'").get(),
    ).toMatchObject({ c: 0 });
    expect(
      db
        .prepare(
          "SELECT 1 AS hit FROM links WHERE relation = 'RELATES' AND src_id = 'claim-food' AND dst_id = 'claim-drink'",
        )
        .get(),
    ).toBeTruthy();
  });

  it('LEDGER-04: 回滚不存在的边返回 restored=false（幂等失败闭合）', () => {
    db = openVectorLedgerDb(4);
    const result = rollbackSupersede(db, 999_999);
    expect(result.restored).toBe(false);
    expect(result.ftsRestored).toBe(false);
    expect(result.vecRestored).toBe(false);
  });

  it('LEDGER-04: 目标仍被其它 SUPERSEDES 边停用时，回滚不误恢复索引', () => {
    db = openVectorLedgerDb(4);
    const oldSeq = seedOldClaim('old-claim', ['拿铁', '咖啡']);
    const first = applySupersede(db, {
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      content: '用户改喝美式',
      anchors: ['咖啡'],
      targetAtomId: 'old-claim',
      newClaimId: 'new-claim-1',
    });
    seedAtom(db, {
      id: 'new-claim-2',
      kind: 'claim',
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      anchors: ['咖啡'],
      content: '用户又改成冷萃',
    });
    db.prepare(
      `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
       VALUES ('new-claim-2', 'old-claim', 'SUPERSEDES', 'qq:group:100', 'group_shared', ?)`,
    ).run(Date.now());

    const rollback = rollbackSupersede(db, first.edges[0]!.seq);
    expect(rollback.restored).toBe(true);
    expect(rollback.ftsRestored).toBe(false);
    expect(rollback.vecRestored).toBe(false);
    expect(ftsContentOf(db, oldSeq)).toBeUndefined();
    expect(vectorSeqs(db, 'vec_atoms_hot')).not.toContain(oldSeq);
    expect(
      (db.prepare('SELECT is_active FROM atoms WHERE id = ?').get('old-claim') as {
        is_active: number;
      }).is_active,
    ).toBe(0);
  });

  it('LEDGER-04: 归档向量维度与当前热索引不一致时跳过恢复而不写坏 vec0', () => {
    db = openVectorLedgerDb(4);
    const oldSeq = seedOldClaim('old-claim', ['拿铁', '咖啡']);
    const result = applySupersede(db, {
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      content: '用户现在喜欢美式',
      anchors: ['咖啡'],
      targetAtomId: 'old-claim',
    });
    setLedgerMetaValue(
      db,
      VECTOR_INDEX_MARKER,
      JSON.stringify({ dimension: 8, driver: 'better-sqlite3', type: 'float', modelId: '' }),
    );

    const rollback = rollbackSupersede(db, result.edges[0]!.seq);
    expect(rollback.restored).toBe(true);
    expect(rollback.ftsRestored).toBe(true);
    expect(rollback.vecRestored).toBe(false);
    expect(ftsContentOf(db, oldSeq)).toMatch(/拿铁/);
    expect(vectorSeqs(db, 'vec_atoms_hot')).not.toContain(oldSeq);
  });

  it.each([false, true])('skips the old archived vector after rebuilding (same model: %s)', (sameModel) => {
    db = openVectorLedgerDb(4);
    ensureVectorIndex({ db, dimension: 4, modelId: 'old/embed', rebuild: true });
    const oldSeq = seedOldClaim('old-claim', ['拿铁', '咖啡']);
    const result = applySupersede(db, {
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'user:u1:drink',
      content: '用户现在喜欢美式',
      anchors: ['咖啡'],
      targetAtomId: 'old-claim',
    });
    expect(ensureVectorIndex({ db, dimension: 4, modelId: sameModel ? 'old/embed' : 'new/embed', rebuild: true }).rebuilt).toBe(true);

    expect(rollbackSupersede(db, result.edges[0]!.seq)).toMatchObject({ restored: true, ftsRestored: true, vecRestored: false });
    expect(ftsContentOf(db, oldSeq)).toMatch(/拿铁/);
    expect(vectorSeqs(db, 'vec_atoms_hot')).not.toContain(oldSeq);
  });

  it('LEDGER-03: cognitive.supersede 的新事实与 FTS 同事务落盘，recall 的 fts 路可直接命中', () => {
    db = openVectorLedgerDb(4);
    const ledger = createCognitiveLedger(db);
    const result = ledger.supersede({
      scopeKey: 'qq:group:100' as ScopeKey,
      visibility: 'group_shared',
      content: '用户改喝冰美式',
      subjectKey: 'user:u1:drink',
      anchors: ['冰美式'],
    });

    // 同一事务必须已写入 FTS 行，否则会变成"有事实、召回不到"的幽灵记忆。
    expect(db.prepare('SELECT 1 AS hit FROM fts_atoms WHERE rowid = ?').get(result.claim.seq)).toBeTruthy();

    const recall = createRecallService(db);
    const out = recall.recall({
      scopeKey: 'qq:group:100' as ScopeKey,
      viewer: { scopeKey: 'qq:group:100' as ScopeKey, network: 'qq', chatType: 'group' },
      text: '冰美式',
    });
    const hit = out.hits.find((item) => item.atomId === result.claim.id);
    expect(hit).toBeTruthy();
    expect(hit?.paths).toContain('fts');
  });
});
