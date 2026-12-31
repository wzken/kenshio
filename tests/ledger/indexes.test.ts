import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as sqliteVec from 'sqlite-vec';
import { getLedgerMeta, initLedgerSchema } from '../../src/ledger/schema.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { applySupersede, rollbackSupersede, rollbackSupersedeBatch } from '../../src/ledger/supersede.ts';
import {
  VECTOR_INDEX_MARKER,
  buildFtsQuery,
  ensureVectorIndex,
  indexAtomFts,
  removeAtomFts,
  searchAtomsFts,
  segmentForFts,
} from '../../src/ledger/indexes.ts';
import {
  openLedgerDb,
  seedAtom,
  tableExists,
  tableNames,
} from './ledger-test-utils.ts';

/**
 * LEDGER-02：vec0 虚表建表/重建严格在 SQLite 事务外；better-sqlite3 与 node:sqlite
 * 降级恢复；FTS5 集成 Intl.Segmenter 中文预分词。
 */
describe('LEDGER-02 索引层（FTS5 + vec0）', () => {
  let db: Database.Database | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it('LEDGER-02: Intl.Segmenter 中文预分词同时服务 FTS 索引与查询', () => {
    const segmented = segmentForFts('我昨天在杭州喝了拿铁咖啡，Hello World!');
    const tokens = segmented.split(' ').filter(Boolean);
    expect(tokens).toContain('杭州');
    expect(tokens).toContain('拿铁');
    expect(tokens).toContain('咖啡');
    expect(tokens).toContain('hello');
    expect(tokens).toContain('world');
    expect(segmented).not.toContain('，');

    expect(segmentForFts('')).toBe('');
    expect(segmentForFts('Hello,World 123')).toBe('hello world 123');
    expect(buildFtsQuery('拿铁 "咖啡"')).toBe('"拿铁" OR "咖啡"');
    expect(buildFtsQuery('')).toBe('');
  });

  it('LEDGER-02: FTS 索引写入/富化后可 MATCH 命中，注入字符串被安全转义', () => {
    db = openLedgerDb();
    const seq = seedAtom(db, { id: 'u-fts', content: '我喜欢拿铁咖啡' });

    indexAtomFts(db, { seq, content: '我喜欢拿铁咖啡' });
    expect(searchAtomsFts(db, '拿铁')[0]?.seq).toBe(seq);

    // 富化文本（图片描述）参与同一行索引，且不覆盖原 content
    indexAtomFts(db, { seq, content: '我喜欢拿铁咖啡', enrichedText: '照片里是一杯冰美式' });
    expect(searchAtomsFts(db, '冰美式').map((hit) => hit.seq)).toContain(seq);

    removeAtomFts(db, seq);
    expect(searchAtomsFts(db, '拿铁')).toEqual([]);

    // 恶意查询不得抛错，也不得改变 MATCH 语义。
    expect(() => searchAtomsFts(db!, '拿铁" OR 1=1 --')).not.toThrow();
    expect(searchAtomsFts(db, '拿铁" OR 1=1 --')).toEqual([]);
  });

  it('preserves independent compound terms when searching ledger FTS', () => {
    db = openLedgerDb();
    const seq = seedAtom(db, { id: 'u-compound', content: '中文 foo_bar' });
    const partial = seedAtom(db, { id: 'u-partial', content: 'foo' });
    indexAtomFts(db, { seq, content: '中文 foo_bar' });
    indexAtomFts(db, { seq: partial, content: 'foo' });
    expect(searchAtomsFts(db, 'foo_bar').map((hit) => hit.seq)).toEqual(expect.arrayContaining([seq, partial]));
    expect(searchAtomsFts(db, 'bar').map((hit) => hit.seq)).toEqual([seq]);
  });

  it('LEDGER-02: vec0 热/冷表在事务外创建，事务内调用明确拒绝且不破坏旧表', () => {
    db = openLedgerDb();

    const status = ensureVectorIndex({ db, dimension: 4, driver: 'better-sqlite3' });
    expect(status.available).toBe(true);
    expect(status.created).toBe(true);
    expect(tableExists(db, 'vec_atoms_hot')).toBe(true);
    expect(tableExists(db, 'vec_atoms_cold')).toBe(true);

    const ddl = db
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'vec_atoms_hot'")
      .pluck()
      .get() as string;
    expect(ddl).toContain('float[4]');

    // 事务内严禁 vec0 DDL（WAL + node:sqlite 下会 SQL logic error）
    expect(() => db!.transaction(() => ensureVectorIndex({ db: db!, dimension: 8 }))()).toThrow(
      /transaction|事务/i,
    );

    const ddlAfter = db
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'vec_atoms_hot'")
      .pluck()
      .get() as string;
    expect(ddlAfter).toContain('float[4]');
  });

  it('LEDGER-02: 幂等标记避免重复建表，维度变化等待显式重建', () => {
    db = openLedgerDb();
    const first = ensureVectorIndex({ db, dimension: 4 });
    expect(first.created).toBe(true);
    expect(first.rebuilt).toBe(false);

    const second = ensureVectorIndex({ db, dimension: 4 });
    expect(second.available).toBe(true);
    expect(second.created).toBe(false);
    expect(second.rebuilt).toBe(false);
    expect(getLedgerMeta(db, VECTOR_INDEX_MARKER)).toContain('"dimension":4');

    const before = db.serialize();
    expect(ensureVectorIndex({ db, dimension: 8 })).toMatchObject({ available: false, rebuilt: false });
    expect(ensureVectorIndex({ db, dimension: 4, modelId: 'new' })).toMatchObject({ available: false, rebuilt: false });
    expect(db.serialize().equals(before)).toBe(true);
    const resized = ensureVectorIndex({ db, dimension: 8, rebuild: true });
    expect(resized.available).toBe(true);
    expect(resized.rebuilt).toBe(true);
    expect(getLedgerMeta(db, VECTOR_INDEX_MARKER)).toContain('"dimension":8');
  });

  it.each([
    `DELETE FROM ledger_meta WHERE key = 'vec_index'`,
    `UPDATE ledger_meta SET value = '{' WHERE key = 'vec_index'`,
    `UPDATE ledger_meta SET value = json_set(value, '$.type', 'int8') WHERE key = 'vec_index'`,
    `UPDATE ledger_meta SET value = json_remove(value, '$.generation') WHERE key = 'vec_index'`,
    `DROP TABLE vec_atoms_cold`,
    `DROP TABLE vec_atoms_hot; CREATE VIRTUAL TABLE vec_atoms_hot USING vec0(embedding int8[4] distance_metric=cosine)`,
  ])('rejects incompatible vector layouts without conversion: %s', (sql) => {
    db = openLedgerDb();
    ensureVectorIndex({ db, dimension: 4 });
    db.exec(sql);
    const before = db.serialize();
    expect(() => initLedgerSchema(db!)).toThrow(/vector index/);
    expect(() => ensureVectorIndex({ db: db!, dimension: 4 })).toThrow(/vector index/);
    expect(db.serialize().equals(before)).toBe(true);
  });

  it('LEDGER-02: 扩展不可用时降级纯 FTS，恢复后重建向量表', () => {
    db = openLedgerDb();
    const disabledLoader = (): never => {
      const err = new Error('SQLite extension loading is disabled');
      (err as Error & { code?: string }).code = 'ERR_LOAD_SQLITE_EXTENSION';
      throw err;
    };

    const degraded = ensureVectorIndex({
      db,
      dimension: 4,
      driver: 'node:sqlite',
      loadExtension: disabledLoader,
    });
    expect(degraded.available).toBe(false);
    expect(degraded.reason).toBeTruthy();
    expect(tableExists(db, 'vec_atoms_hot')).toBe(false);

    // 降级期间 FTS 必须继续可用（不因向量失败而瘫痪召回）
    const seq = seedAtom(db, { id: 'u-degraded', content: '降级期间仍可命中' });
    indexAtomFts(db, { seq, content: '降级期间仍可命中' });
    expect(searchAtomsFts(db, '降级').map((hit) => hit.seq)).toContain(seq);

    // 恢复扩展加载能力后重建；幂等恢复不丢已有原子
    const recovered = ensureVectorIndex({
      db,
      dimension: 4,
      driver: 'node:sqlite',
      loadExtension: (target) => sqliteVec.load(target),
    });
    expect(recovered.available).toBe(true);
    expect(recovered.rebuilt).toBe(true);
    expect(tableNames(db)).toContain('vec_atoms_hot');
    expect(searchAtomsFts(db, '降级').map((hit) => hit.seq)).toContain(seq);
  });

  it.each([false, true])('recovers deferred vector mutations after reconnecting (degraded marker: %s)', (degraded) => {
    const directory = mkdtempSync(join(tmpdir(), 'kenshio-vector-lifecycle-'));
    const path = join(directory, 'ledger.sqlite');
    const scopeKey = 'qq:group:100';
    const visibility = 'group_shared';
    const modelId = 'test/vector';
    const embedding = Float32Array.of(1, 0, 0, 0);
    const bytes = Buffer.from(embedding.buffer);
    try {
      db = new Database(path);
      initLedgerSchema(db);
      ensureVectorIndex({ db, dimension: 4, modelId });
      const ledger = createCognitiveLedger(db);
      const forgotten = ledger.appendClaim({ scopeKey, visibility, subjectKey: 'tea', content: 'oolong' });
      const restored = ledger.appendClaim({ scopeKey, visibility, subjectKey: 'coffee', content: 'espresso' });
      db.prepare('INSERT INTO vec_atoms_cold(rowid, embedding) VALUES(CAST(? AS INTEGER), ?)').run(forgotten.seq, bytes);
      db.prepare('INSERT INTO vec_atoms_hot(rowid, embedding) VALUES(CAST(? AS INTEGER), ?)').run(restored.seq, bytes);
      const supersede = applySupersede(db, { scopeKey, visibility, subjectKey: 'coffee', content: 'latte', targetAtomId: restored.id });
      const first = ledger.appendClaim({ scopeKey, visibility, subjectKey: 'snack', content: 'cookie' });
      const second = ledger.appendClaim({ scopeKey, visibility, subjectKey: 'snack', content: 'muffin' });
      const batch = applySupersede(db, { scopeKey, visibility, subjectKey: 'snack', content: 'cake', targetAtomIds: [first.id, second.id] });
      db.prepare('INSERT INTO vec_atoms_hot(rowid, embedding) VALUES(CAST(? AS INTEGER), ?)').run(batch.claim.seq, bytes);
      db.close();

      db = new Database(path);
      if (degraded) {
        expect(ensureVectorIndex({ db, dimension: 4, modelId, loadExtension: () => { throw new Error('extension disabled'); } }).available)
          .toBe(false);
      }
      expect(rollbackSupersede(db, supersede.edges[0]!.seq)?.vecRestored).toBe(false);
      expect(rollbackSupersedeBatch(db, batch.claim.id).restoredAtomIds).toEqual([first.id, second.id]);
      expect(createCognitiveLedger(db).forgetClaim({ scopeKey, atomId: forgotten.id }).claim.isActive).toBe(false);
      expect(searchAtomsFts(db, 'espresso').map(({ seq }) => seq)).toContain(restored.seq);
      db.close();

      db = new Database(path);
      const recovered = ensureVectorIndex({ db, dimension: 4, modelId });
      expect(recovered.available, recovered.reason).toBe(true);
      expect(recovered.rebuilt).toBe(false);
      expect(db.prepare('SELECT rowid FROM vec_atoms_cold').pluck().all()).toEqual([]);
      expect(db.prepare('SELECT rowid FROM vec_atoms_hot').pluck().all()).toEqual([restored.seq]);
      expect(db.prepare('SELECT model_id, embedding FROM atom_embeddings WHERE atom_seq = ?').get(forgotten.seq))
        .toEqual({ model_id: modelId, embedding: bytes });
      expect(db.prepare('SELECT embedding FROM atom_embeddings WHERE atom_seq = ?').pluck().get(batch.claim.seq)).toEqual(bytes);
      const result = createRecallService(db).recall({ scopeKey, viewer: { scopeKey, network: 'qq', chatType: 'group' }, text: '', embedding });
      expect(result.hits.map(({ atomId }) => atomId)).toEqual([restored.id]);
    } finally {
      db?.close();
      db = undefined;
      rmSync(path, { force: true });
      rmdirSync(directory);
    }
  });
});
