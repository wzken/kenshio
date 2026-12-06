import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReplyContent } from '../../src/contracts.ts';
import {
  atomRows,
  countRows,
  createLiveHarness,
  groupEvent,
  type LiveHarness,
} from './live-harness.ts';
import { tableExists } from '../ledger/ledger-test-utils.ts';
import { registerMemoryRecallCommand, registerMemoryDistillCommand } from '../../src/engine/memory-command.ts';

/**
 * v2.1 `/记忆` 0-token 控制面活体闭环：
 * 概览 / 查 / 记 / 忘 + SUPERSEDES 回滚 / 蒸馏管理员门禁 / 跨群隔离。
 */
describe('LIVE /记忆 kernel command', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function harness(options: Parameters<typeof createLiveHarness>[0] = {}): Promise<LiveHarness> {
    const h = await createLiveHarness({ admins: ['admin-1'], ...options });
    registerMemoryRecallCommand(h.ctx);
    registerMemoryDistillCommand(h.ctx);
    cleanups.push(() => h.close());
    return h;
  }

  async function command(
    h: LiveHarness,
    text: string,
    overrides: Parameters<typeof groupEvent>[0] = {},
  ): Promise<string> {
    const replies: string[] = [];
    await h.send(groupEvent({
      ...overrides,
      text,
      reply: async (content: ReplyContent) => {
        replies.push(typeof content === 'string' ? content : content.text ?? '');
      },
    }));
    return replies.join('\n');
  }

  it('overview is 0-token and reports scope counts/persona without writing a command atom', async () => {
    const h = await harness();
    const ledger = h.ctx.get('cognitive');
    if (!ledger) throw new Error('cognitive ledger missing');
    ledger.appendClaim({
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      content: '群规：周五观影',
      subjectKey: 'group:100:rule',
    });
    const before = atomRows(h.db, 'qq:group:100').length;

    const reply = await command(h, '/记忆');
    expect(reply).toContain('记忆概览（qq:group:100）');
    expect(reply).toContain('活跃事实：1');
    expect(reply).toContain('总原子：');
    expect(reply).toContain('向量回填：');
    expect(atomRows(h.db, 'qq:group:100')).toHaveLength(before);
    expect(atomRows(h.db, 'qq:group:100').some((atom) => atom.content.includes('/记忆'))).toBe(false);
  });

  it('记 writes a claim + FTS and 查 hits it with recall paths', async () => {
    const h = await harness();
    const kick = vi.fn();
    h.ctx.provide('embeddingBackfill', { kick, running: true });
    const before = countRows(h.db, 'atoms');

    const saved = await command(h, '/记忆 记 我喜欢喝乌龙茶');
    expect(saved).toContain('已记住');
    expect(countRows(h.db, 'atoms')).toBe(before + 1);
    const claim = atomRows(h.db, 'qq:group:100').find((atom) => atom.content === '我喜欢喝乌龙茶')!;
    expect(claim.kind).toBe('claim');
    const fts = h.db.prepare('SELECT COUNT(*) AS c FROM fts_atoms WHERE rowid = (SELECT seq FROM atoms WHERE id = ?)').get(claim.id) as { c: number };
    expect(Number(fts.c)).toBe(1);
    expect(kick).toHaveBeenCalled();

    const found = await command(h, '/记忆 查 乌龙茶');
    expect(found).toContain('记忆检索');
    expect(found).toContain('我喜欢喝乌龙茶');
    expect(found).toMatch(/全文|热向量|冷向量|图谱|别名/);
  });

  it('忘 archives via SUPERSEDES and returns a rollbackable linkId; rollback restores the fact', async () => {
    const h = await harness();
    const ledger = h.ctx.get('cognitive');
    if (!ledger) throw new Error('cognitive ledger missing');
    const atom = ledger.appendClaim({
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      content: '旧习惯：每天喝可乐',
      subjectKey: 'group:100:habit',
      anchors: ['可乐', '习惯'],
    });

    const reply = await command(h, '/记忆 忘 可乐');
    expect(reply).toContain('已忘记');
    const linkMatch = reply.match(/linkId=(\d+)/);
    expect(linkMatch).toBeTruthy();
    const linkId = Number(linkMatch![1]);
    expect(ledger.getAtom(atom.id)?.isActive).toBe(false);
    expect(Number((h.db.prepare('SELECT COUNT(*) AS c FROM fts_atoms WHERE rowid = ?').get(atom.seq) as { c: number }).c)).toBe(0);
    const supersedes = h.db.prepare("SELECT COUNT(*) AS c FROM links WHERE relation = 'SUPERSEDES' AND dst_id = ?").get(atom.id) as { c: number };
    expect(Number(supersedes.c)).toBe(1);

    const restored = ledger.rollbackSupersede(linkId);
    expect(restored.restored).toBe(true);
    expect(ledger.getAtom(atom.id)?.isActive).toBe(true);
    expect(Number((h.db.prepare('SELECT COUNT(*) AS c FROM fts_atoms WHERE rowid = ?').get(atom.seq) as { c: number }).c)).toBe(1);
  });

  it('keeps cross-group isolation: a group-200 claim is never recalled in group 100', async () => {
    const h = await harness();
    const ledger = h.ctx.get('cognitive');
    if (!ledger) throw new Error('cognitive ledger missing');
    ledger.appendClaim({
      scopeKey: 'qq:group:200',
      visibility: 'group_shared',
      content: '二群的秘密暗号是蓝鲸',
      subjectKey: 'group:200:secret',
    });

    const group100 = await command(h, '/记忆 查 蓝鲸');
    expect(group100).toContain('没有找到');
    expect(group100).not.toContain('二群的秘密暗号是蓝鲸');

    const group200 = await command(h, '/记忆 查 蓝鲸', {
      sessionId: 'group:200',
      groupId: '200',
    });
    expect(group200).toContain('蓝鲸');
  });

  it('蒸馏 is admin-only and reports the distiller summary', async () => {
    const h = await harness();
    const distill = vi.fn(async () => ({
      ok: true,
      processed: 3,
      claims: 2,
      supersedes: 1,
      relations: 0,
      coreBlocks: 1,
      tokensUsed: 77,
      budget: { day: '2026-11-29', limit: 1000, spent: 77, remaining: 923 },
    }));
    h.ctx.provide('distiller', { distill });

    const denied = await command(h, '/记忆 蒸馏', { senderId: 'member-2' });
    expect(denied).toContain('拒绝');
    expect(distill).not.toHaveBeenCalled();

    const ok = await command(h, '/记忆 蒸馏', { senderId: 'admin-1' });
    expect(ok).toContain('蒸馏完成');
    expect(ok).toContain('新增 2');
    expect(distill).toHaveBeenCalledWith('qq:group:100', { personaId: 'kenshio', memoryMode: 'shared' });
  });

  it('isolates slash saves, searches, exact-ID forgetting and keyword forgetting between bound personas', async () => {
    const h = await harness();
    const ledger = h.ctx.get('cognitive')!;
    ledger.personas.create({ id: 'isolated-a', name: 'A', body: 'A persona', memoryMode: 'persona' });
    ledger.personas.create({ id: 'isolated-b', name: 'B', body: 'B persona', memoryMode: 'persona' });
    ledger.personas.create({ id: 'shared', name: 'Shared', body: 'Shared persona' });
    ledger.personas.bindSession('qq:group:100', 'isolated-a');
    expect(await command(h, '/记忆 记 独立角色喜欢乌龙茶')).toContain('已记住');
    const atom = atomRows(h.db, 'qq:group:100').find((row) => row.content === '独立角色喜欢乌龙茶')!;
    expect(ledger.getAtom(atom.id)?.personaId).toBe('isolated-a');
    expect(await command(h, '/记忆 查 乌龙茶')).toContain('独立角色喜欢乌龙茶');
    expect(await command(h, '/记忆')).toContain('活跃事实：1');

    for (const personaId of ['isolated-b', 'shared']) {
      ledger.personas.bindSession('qq:group:100', personaId);
      expect(await command(h, '/记忆')).toContain('活跃事实：0');
      expect(await command(h, '/记忆 查 乌龙茶')).toContain('没有找到');
      expect(await command(h, `/记忆 忘 ${atom.id}`)).toContain('没有找到');
      expect(await command(h, '/记忆 忘 乌龙茶')).toContain('没有找到');
      expect(ledger.getAtom(atom.id)?.isActive).toBe(true);
    }

    ledger.personas.bindSession('qq:group:100', 'isolated-a');
    expect(await command(h, `/记忆 忘 ${atom.id}`)).toContain('已忘记');
    expect(ledger.getAtom(atom.id)?.isActive).toBe(false);
    const tombstone = h.db.prepare("SELECT persona_id FROM atoms WHERE id = (SELECT src_id FROM links WHERE dst_id = ? AND relation = 'SUPERSEDES')").get(atom.id);
    expect(tombstone).toEqual({ persona_id: 'isolated-a' });
  });

  it('keeps shared claims inaccessible to isolated personas and saves shared claims without persona_id', async () => {
    const h = await harness();
    const ledger = h.ctx.get('cognitive')!;
    expect(await command(h, '/记忆 记 共用角色喜欢龙井茶')).toContain('已记住');
    const atom = atomRows(h.db, 'qq:group:100').find((row) => row.content === '共用角色喜欢龙井茶')!;
    expect(ledger.getAtom(atom.id)?.personaId).toBeUndefined();
    ledger.personas.create({ id: 'isolated', name: 'Isolated', body: 'Isolated persona', memoryMode: 'persona' });
    ledger.personas.bindSession('qq:group:100', 'isolated');
    expect(await command(h, '/记忆 查 龙井茶')).toContain('没有找到');
    expect(await command(h, `/记忆 忘 ${atom.id}`)).toContain('没有找到');
    expect(ledger.getAtom(atom.id)?.isActive).toBe(true);
  });

  it('writes to the isolated global default when the session has no persona binding', async () => {
    const h = await harness();
    const ledger = h.ctx.get('cognitive')!;
    ledger.personas.create({ id: 'kenshio', name: '栞汐', body: 'Shared persona' });
    ledger.personas.create({ id: 'global', name: '默认角色', body: 'Default persona', memoryMode: 'persona' });
    ledger.personas.setDefault('global');
    expect(await command(h, '/记忆 记 默认角色喜欢喝茶')).toContain('已记住');
    const atom = atomRows(h.db, 'qq:group:100').find((row) => row.content === '默认角色喜欢喝茶')!;
    expect(ledger.getAtom(atom.id)?.personaId).toBe('global');
  });

  it('passes the resolved isolated persona to manual distillation', async () => {
    const h = await harness();
    const ledger = h.ctx.get('cognitive')!;
    ledger.personas.create({ id: 'isolated', name: 'Isolated', body: 'Isolated persona', memoryMode: 'persona' });
    ledger.personas.bindSession('qq:group:100', 'isolated');
    const distill = vi.fn(async () => ({
      ok: true, processed: 1, claims: 0, supersedes: 0, relations: 0, coreBlocks: 0, tokensUsed: 0,
      budget: { day: '2026-12-03', limit: 1000, spent: 0, remaining: 1000 },
    }));
    h.ctx.provide('distiller', { distill });
    expect(await command(h, '/记忆 蒸馏', { senderId: 'admin-1' })).toContain('蒸馏完成');
    expect(distill).toHaveBeenCalledWith('qq:group:100', { personaId: 'isolated', memoryMode: 'persona' });
  });

  it('returns a friendly message when no distiller is configured instead of throwing', async () => {
    const h = await harness();
    const reply = await command(h, '/记忆 蒸馏', { senderId: 'admin-1' });
    expect(reply).toContain('蒸馏服务未就绪');
  });

  it('keeps every command out of atoms and leaves the FTS table untouched by command text', async () => {
    const h = await harness();
    const beforeAtoms = countRows(h.db, 'atoms');
    await command(h, '/记忆');
    await command(h, '/记忆 查 不存在的内容');
    await command(h, '/记忆 忘 不存在的内容');
    expect(countRows(h.db, 'atoms')).toBe(beforeAtoms);
    if (tableExists(h.db, 'fts_atoms')) {
      const rows = h.db.prepare('SELECT COUNT(*) AS c FROM fts_atoms').get() as { c: number };
      expect(Number(rows.c)).toBe(0);
    }
  });
});
