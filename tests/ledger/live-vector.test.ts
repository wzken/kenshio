import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLiveHarness, groupEvent, type LiveHarness } from '../engine/live-harness.ts';
import { ensureVectorIndex } from '../../src/ledger/indexes.ts';
import { startEmbeddingBackfill } from '../../src/ledger/embedding-backfill.ts';
import { openLedgerDb, seedAtom } from './ledger-test-utils.ts';

/**
 * 活体闭环 5：向量索引与回填。
 * 真实建 vec0 表 → 真实回填 → recall 出现 hot 命中路径；重复回填必须幂等。
 */
describe('LIVE 向量索引与回填', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function harness(): Promise<LiveHarness> {
    const created = await createLiveHarness({ vector: true });
    cleanups.push(() => created.close());
    return created;
  }

  it('LIVE-05: ensureVectorIndex 建表 + backfill 写向量，recall 走 hot 路径且重复回填不重复插 rowid', async () => {
    const h = await harness();
    await h.send(groupEvent({ text: '向量召回测试内容', messageId: 'm-vec-1' }));
    const utteranceSeq = Number(
      (h.db.prepare("SELECT seq FROM atoms WHERE kind = 'utterance' AND message_id = 'm-vec-1'")
        .get() as { seq: number }).seq,
    );
    // 原始流水只服务近期现场窗/FTS/蒸馏，不进入向量索引；只有提炼后的 claim 才回填。
    const claimSeq = seedAtom(h.db, {
      id: 'claim-vec-1',
      kind: 'claim',
      scopeKey: 'qq:group:100',
      content: '向量召回测试内容',
      subjectKey: 'topic',
      createdAt: Date.now(),
    });

    const hotBefore = Number((h.db.prepare('SELECT COUNT(*) AS c FROM vec_atoms_hot').get() as { c: number }).c);
    expect(hotBefore).toBe(0);

    if (!h.backfill) throw new Error('backfill missing');
    const written = await h.backfill.runOnce();
    expect(written).toBeGreaterThan(0);

    const hotAfter = Number((h.db.prepare('SELECT COUNT(*) AS c FROM vec_atoms_hot').get() as { c: number }).c);
    expect(hotAfter).toBe(written);
    expect(written).toBe(1);
    const vectorRows = (h.db.prepare('SELECT rowid FROM vec_atoms_hot').all() as Array<{ rowid: number }>)
      .map((row) => Number(row.rowid));
    expect(vectorRows).toContain(claimSeq);
    expect(vectorRows).not.toContain(utteranceSeq);

    const recall = h.ctx.get('recall');
    if (!recall) throw new Error('recall missing');
    const result = recall.recall({
      scopeKey: 'qq:group:100',
      viewer: { scopeKey: 'qq:group:100', network: 'qq', chatType: 'group' },
      text: '向量召回测试内容',
      embedding: new Float32Array([1, 0, 0, 0]),
    });
    expect(result.hits.some((hit) => hit.paths.includes('hot'))).toBe(true);
    expect(result.hits.find((hit) => hit.atomId === 'claim-vec-1')?.paths).toContain('hot');
    expect(result.debug.paths.find((funnel) => funnel.path === 'hot')!.added).toBeGreaterThan(0);

    // 幂等：cursor 已推进，重复回填不得再插
    const again = await h.backfill.runOnce();
    expect(again).toBe(0);
    expect(Number((h.db.prepare('SELECT COUNT(*) AS c FROM vec_atoms_hot').get() as { c: number }).c)).toBe(hotAfter);
  });

  it('LIVE-05b: 回填带 in-flight 互斥 —— 并发触发不会堆叠写入', async () => {
    const h = await harness();
    await h.send(groupEvent({ text: '并发回填', messageId: 'm-vec-2' }));
    seedAtom(h.db, {
      id: 'claim-vec-2',
      kind: 'claim',
      scopeKey: 'qq:group:100',
      content: '并发回填',
      subjectKey: 'topic',
      createdAt: Date.now(),
    });
    if (!h.backfill) throw new Error('backfill missing');

    const [a, b, c] = await Promise.all([
      h.backfill.runOnce(),
      h.backfill.runOnce(),
      h.backfill.runOnce(),
    ]);
    // 只有拿到锁的那一次真正执行，其余直接返回 0
    expect([a, b, c].filter((value) => value > 0)).toHaveLength(1);
    const total = Number((h.db.prepare('SELECT COUNT(*) AS c FROM vec_atoms_hot').get() as { c: number }).c);
    expect(total).toBe(Math.max(a, b, c));
  });
});

describe('LIVE 向量回填退避（v2.0.1）', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup() {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    ensureVectorIndex({ db, dimension: 4 });
    seedAtom(db, {
      id: 'bf-atom-1',
      kind: 'claim',
      subjectKey: 'bf-atom-1',
      scopeKey: 'qq:group:100',
      content: '需要回填的原子内容',
      createdAt: 1,
    });
    const warns: string[] = [];
    const infos: string[] = [];
    let clock = 1_000_000;
    return {
      db,
      warns,
      infos,
      now: () => clock,
      advance: (ms: number) => { clock += ms; },
    };
  }

  it('LIVE-05c: 连续失败按阶梯退避，窗口内 runOnce/kick 均不再调用 embed；仅第 1、3 次 warn', async () => {
    const { db, warns, infos, now, advance } = setup();
    const embed = vi.fn(async () => {
      throw new Error('embedding model unavailable');
    });
    const backfill = startEmbeddingBackfill({
      db,
      embed,
      now,
      intervalMs: 10_000,
      retryDelaysMs: [1_000, 2_000, 3_000, 4_000],
      log: { warn: (message) => warns.push(message), info: (message) => infos.push(message) },
    });
    cleanups.push(() => backfill.stop());

    // 第 1 次失败：1 条 warn，进入 1s 退避
    expect(await backfill.runOnce()).toBe(0);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(warns).toHaveLength(1);

    // 退避窗口内：runOnce 与 kick 都静默跳过，不触发模型加载
    expect(await backfill.runOnce()).toBe(0);
    backfill.kick();
    await Promise.resolve();
    expect(embed).toHaveBeenCalledTimes(1);

    // 第 2 次失败：静默
    advance(1_000);
    expect(await backfill.runOnce()).toBe(0);
    expect(embed).toHaveBeenCalledTimes(2);
    expect(warns).toHaveLength(1);

    // 第 3 次失败：再打 1 条 warn（进入降级退避）
    advance(2_000);
    expect(await backfill.runOnce()).toBe(0);
    expect(embed).toHaveBeenCalledTimes(3);
    expect(warns).toHaveLength(2);
    expect(warns[1]).toContain('降级退避');

    // 第 4、5 次失败：保持静默，不再刷日志
    advance(3_000);
    expect(await backfill.runOnce()).toBe(0);
    advance(4_000);
    expect(await backfill.runOnce()).toBe(0);
    expect(embed).toHaveBeenCalledTimes(5);
    expect(warns).toHaveLength(2);

    // 退避上限：继续失败也维持最后一档，不无限增长
    advance(4_000);
    expect(await backfill.runOnce()).toBe(0);
    expect(embed).toHaveBeenCalledTimes(6);
    expect(warns).toHaveLength(2);
    expect(infos).toHaveLength(0);
  });

  it('LIVE-05d: 退避期满且 embed 恢复后自动补写向量、重置失败计数', async () => {
    const { db, warns, infos, now, advance } = setup();
    let healthy = false;
    const embed = vi.fn(async (texts: string[]) =>
      texts.map(() => new Float32Array([1, 0, 0, 0])),
    );
    const failing = vi.fn(async () => {
      throw new Error('down');
    });
    const backfill = startEmbeddingBackfill({
      db,
      embed: (texts) => (healthy ? embed(texts) : failing()),
      now,
      intervalMs: 10_000,
      retryDelaysMs: [1_000, 2_000, 3_000, 4_000],
      log: { warn: (message) => warns.push(message), info: (message) => infos.push(message) },
    });
    cleanups.push(() => backfill.stop());

    expect(await backfill.runOnce()).toBe(0); // 失败 1
    advance(1_000);
    expect(await backfill.runOnce()).toBe(0); // 失败 2
    expect(infos).toHaveLength(0);

    healthy = true;
    advance(2_000);
    const written = await backfill.runOnce();
    expect(written).toBeGreaterThan(0);
    expect(infos).toHaveLength(1);
    expect(infos[0]).toContain('恢复');
    const hot = Number((db.prepare('SELECT COUNT(*) AS c FROM vec_atoms_hot').get() as { c: number }).c);
    expect(hot).toBe(written);

    // 恢复后计数已重置：新原子回填再失败时，会重新从"第 1 次"开始告警
    seedAtom(db, {
      id: 'bf-atom-2',
      kind: 'claim',
      subjectKey: 'bf-atom-2',
      scopeKey: 'qq:group:100',
      content: '第二条待回填原子',
      createdAt: 2,
    });
    healthy = false;
    advance(10_000);
    expect(await backfill.runOnce()).toBe(0);
    expect(warns.length).toBeGreaterThanOrEqual(2);
    expect(infos).toHaveLength(1);
  });
});
