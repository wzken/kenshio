import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from 'better-sqlite3';
import { startEmbeddingBackfill } from '../../src/ledger/embedding-backfill.ts';
import { ensureVectorIndex, readVectorIndexMarker } from '../../src/ledger/indexes.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { openLedgerDb, seedAtom } from './ledger-test-utils.ts';

/**
 * VEC-CONSISTENCY：热/冷 vec0 表统一 float32 编码与维度口径，
 * 写入 / 查询 / 启动恢复三处完全一致；失败必须可见（结构化告警）而不是静默 0 命中。
 */

const SCOPE = 'qq:group:100';
const DIM = 4;

function vector(values: readonly number[]): Float32Array {
  return new Float32Array(values);
}

describe('VEC-CONSISTENCY: 编码/维度/降级', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup() {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const status = ensureVectorIndex({ db, dimension: DIM });
    expect(status.available).toBe(true);
    return db;
  }

  it('VEC-CONSISTENCY: 即使传入 type=int8，在线热/冷表也建为 float32', () => {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    ensureVectorIndex({ db, dimension: DIM, type: 'int8' });
    for (const table of ['vec_atoms_hot', 'vec_atoms_cold']) {
      const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").pluck().get(table) as string;
      expect(ddl).toContain(`float[${DIM}]`);
      expect(ddl).not.toContain('int8');
    }
    expect(readVectorIndexMarker(db)).toMatchObject({ dimension: DIM, type: 'float' });
  });

  it('VEC-CONSISTENCY: 回填空向量不丢缺口（下一轮补齐，不被 MAX(rowid) 越过）', async () => {
    const db = setup();
    seedAtom(db, { id: 'gap-1', kind: 'claim', subjectKey: 'gap-1', content: '原子一', scopeKey: SCOPE, createdAt: 1 });
    seedAtom(db, { id: 'gap-2', kind: 'claim', subjectKey: 'gap-2', content: '原子二', scopeKey: SCOPE, createdAt: 2 });
    seedAtom(db, { id: 'gap-3', kind: 'claim', subjectKey: 'gap-3', content: '原子三', scopeKey: SCOPE, createdAt: 3 });

    let attempt = 0;
    const warns: string[] = [];
    const backfill = startEmbeddingBackfill({
      db,
      intervalMs: 60_000,
      retryDelaysMs: [0],
      log: { warn: (message) => warns.push(message), info: () => {} },
      embed: async (texts) => {
        attempt += 1;
        // 第一次：第二条返回空向量（临时失败）；之后全部正常。
        if (attempt === 1) {
          return texts.map((text) => (text === '原子二' ? new Float32Array(0) : vector([1, 0, 0, 0])));
        }
        return texts.map(() => vector([0, 1, 0, 0]));
      },
    });
    cleanups.push(() => backfill.stop());

    const first = await backfill.runOnce();
    expect(first).toBe(2);
    const rowsAfterFirst = (db.prepare('SELECT rowid FROM vec_atoms_hot ORDER BY rowid').all() as Array<{ rowid: number }>)
      .map((row) => Number(row.rowid));
    const seqs = (db.prepare('SELECT id, seq FROM atoms ORDER BY seq').all() as Array<{ id: string; seq: number }>);
    const seqOf = (id: string) => seqs.find((row) => row.id === id)!.seq;
    expect(rowsAfterFirst).toEqual([seqOf('gap-1'), seqOf('gap-3')]);
    expect(warns.join(' ')).toContain('空向量');

    // 关键：缺口没有被游标越过 —— 第二轮（水位以上无缺口时回扫）必须补齐 gap-2。
    const second = await backfill.runOnce();
    expect(second).toBe(1);
    const rowsAfterSecond = (db.prepare('SELECT rowid FROM vec_atoms_hot ORDER BY rowid').all() as Array<{ rowid: number }>)
      .map((row) => Number(row.rowid));
    expect(rowsAfterSecond).toEqual([seqOf('gap-1'), seqOf('gap-2'), seqOf('gap-3')]);

    // 幂等：补满后不再重复写入。
    expect(await backfill.runOnce()).toBe(0);
  });

  it('VEC-CONSISTENCY: 整批有效但维度与索引不一致时自动重建 vec0 后写入', async () => {
    const db = setup();
    seedAtom(db, { id: 'dim-1', kind: 'claim', subjectKey: 'dim-1', content: '维度不一致的原子', scopeKey: SCOPE, createdAt: 1 });
    const warns: string[] = [];
    const infos: string[] = [];
    const backfill = startEmbeddingBackfill({
      db,
      intervalMs: 60_000,
      retryDelaysMs: [0],
      log: { warn: (message) => warns.push(message), info: (message) => infos.push(message) },
      embed: async (texts) => texts.map(() => vector([1, 0, 0])),
    });
    cleanups.push(() => backfill.stop());

    expect(await backfill.runOnce()).toBe(1);
    expect(Number((db.prepare('SELECT COUNT(*) AS c FROM vec_atoms_hot').get() as { c: number }).c)).toBe(1);
    expect(readVectorIndexMarker(db)).toMatchObject({ dimension: 3, type: 'float' });
    expect(infos.join(' ')).toContain('已自动重建为 3 维');
    expect(warns).toEqual([]);
  });

  it('VEC-CONSISTENCY: 查询向量维度不一致时该路安全降级并打结构化 warn', () => {
    const db = setup();
    const seq = seedAtom(db, { id: 'recall-dim', content: '向量召回条目', scopeKey: SCOPE });
    db.prepare('INSERT INTO vec_atoms_hot (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)')
      .run(seq, Buffer.from(vector([1, 0, 0, 0]).buffer));

    const warnings: string[] = [];
    const recall = createRecallService(db, { log: { warn: (message) => warnings.push(message) } });
    const result = recall.recall({
      scopeKey: SCOPE as never,
      viewer: { scopeKey: SCOPE as never, network: 'qq', chatType: 'group' },
      text: '向量召回条目',
      embedding: vector([1, 0]), // 维度 2 ≠ 索引 4
    });

    const hot = result.debug.paths.find((funnel) => funnel.path === 'hot')!;
    expect(hot.candidates).toBe(0);
    expect(warnings.join(' ')).toContain('维度');
  });

  it('stops and drains a non-cooperative embedding, discarding its late vectors', async () => {
    const db = setup();
    seedAtom(db, { id: 'late-vector', kind: 'claim', subjectKey: 'late', content: '延迟回填', scopeKey: SCOPE });
    let resolveEmbedding!: (vectors: Float32Array[]) => void;
    let receivedSignal: AbortSignal | undefined;
    const backfill = startEmbeddingBackfill({
      db,
      intervalMs: 60_000,
      embed: (_texts, _kind, signal) => {
        receivedSignal = signal;
        return new Promise((resolve) => { resolveEmbedding = resolve; });
      },
    });
    const pending = backfill.runOnce();
    await backfill.stop();
    expect(receivedSignal?.aborted).toBe(true);
    expect(await pending).toBe(0);
    resolveEmbedding([vector([1, 0, 0, 0])]);
    await Promise.resolve();
    expect(db.prepare('SELECT COUNT(*) FROM vec_atoms_hot').pluck().get()).toBe(0);
    expect(await backfill.runOnce()).toBe(0);
  });

  it('does not index a claim superseded while its embedding was pending', async () => {
    const db = setup();
    const seq = seedAtom(db, { id: 'inactive-vector', kind: 'claim', subjectKey: 'inactive', content: '旧事实', scopeKey: SCOPE });
    let resolveEmbedding!: (vectors: Float32Array[]) => void;
    const backfill = startEmbeddingBackfill({
      db,
      intervalMs: 60_000,
      embed: () => new Promise((resolve) => { resolveEmbedding = resolve; }),
    });
    const pending = backfill.runOnce();
    db.prepare('UPDATE atoms SET is_active = 0 WHERE seq = ?').run(seq);
    resolveEmbedding([vector([1, 0, 0, 0])]);
    expect(await pending).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM vec_atoms_hot').pluck().get()).toBe(0);
    await backfill.stop();
  });

  it('VEC-CONSISTENCY: 热/冷两表 float32 查询都能命中候选', () => {
    const db = setup();
    const hotSeq = seedAtom(db, { id: 'both-hot', content: '热表候选', scopeKey: SCOPE });
    const coldSeq = seedAtom(db, { id: 'both-cold', content: '冷表候选', scopeKey: SCOPE });
    const bytes = Buffer.from(vector([1, 0, 0, 0]).buffer);
    db.prepare('INSERT INTO vec_atoms_hot (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)').run(hotSeq, bytes);
    db.prepare('INSERT INTO vec_atoms_cold (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)').run(coldSeq, bytes);

    const recall = createRecallService(db);
    const result = recall.recall({
      scopeKey: SCOPE as never,
      viewer: { scopeKey: SCOPE as never, network: 'qq', chatType: 'group' },
      text: '不相关文本',
      embedding: vector([1, 0, 0, 0]),
    });
    const pathsOf = (id: string) => result.hits.find((hit) => hit.atomId === id)?.paths ?? [];
    expect(pathsOf('both-hot')).toContain('hot');
    expect(pathsOf('both-cold')).toContain('cold');
  });
});

void vector;
type _Db = Database;
