import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from 'better-sqlite3';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { openLedgerDb, seedAtom } from './ledger-test-utils.ts';

/**
 * LEDGER-05：共用大脑隔离约束（Utterance/Claim/RELATES 仅绑定 scope_key + visibility，
 * 切换人格不丢记忆）＋ 人格正文/会话绑定/IRIS_EVOLUTION 的 SQLite 事务管理。
 */
describe('LEDGER-05 共用大脑与人格事务', () => {
  let db: Database | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it('LEDGER-05: 切换人格不改变 atoms 的 scope/visibility 归属，记忆零丢失', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    const p1 = store.create({ id: 'persona-a', name: '人格 A', body: '你是 A' });
    const p2 = store.create({ id: 'persona-b', name: '人格 B', body: '你是 B' });
    expect(p1.revision).toBe(1);
    expect(p2.revision).toBe(1);

    const firstSeq = seedAtom(db, {
      id: 'u-shared-1',
      kind: 'utterance',
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      content: '群里聊到周末登山',
    });
    const secondSeq = seedAtom(db, {
      id: 'c-shared-1',
      kind: 'claim',
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      subjectKey: 'plan:weekend',
      anchors: ['登山'],
      content: '群友周末去登山',
    });
    db.prepare(
      `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
       VALUES ('c-shared-1', 'u-shared-1', 'RELATES', 'qq:group:100', 'group_shared', 1)`,
    ).run();

    const countMemory = (): number =>
      (
        db!
          .prepare("SELECT COUNT(*) AS c FROM atoms WHERE scope_key = 'qq:group:100' AND visibility = 'group_shared'")
          .get() as { c: number }
      ).c;

    store.bindSession('qq:group:100', 'persona-a');
    expect(store.personaForSession('qq:group:100')?.id).toBe('persona-a');
    expect(countMemory()).toBe(2);
    expect(firstSeq).toBeLessThan(secondSeq);

    store.bindSession('qq:group:100', 'persona-b');
    expect(store.personaForSession('qq:group:100')?.id).toBe('persona-b');
    expect(countMemory()).toBe(2);

    const link = db
      .prepare('SELECT scope_key, visibility FROM links WHERE relation = ?')
      .get('RELATES') as { scope_key: string; visibility: string };
    expect(link).toEqual({ scope_key: 'qq:group:100', visibility: 'group_shared' });
  });

  it('保护当前默认人格，切换后可删除栞汐，并始终保留一个角色', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'kenshio', name: '栞汐', body: '默认' });
    store.create({ id: 'custom', name: '自定义', body: '正文' });
    expect(store.delete('kenshio', { force: true })).toMatchObject({ ok: false, code: 'default_persona' });
    expect(store.setDefault('custom')).toMatchObject({ id: 'custom', isDefault: true, revision: 1 });
    expect(store.get('kenshio')?.isDefault).toBe(false);
    expect(store.delete('kenshio').ok).toBe(true);
    expect(store.delete('custom', { force: true })).toMatchObject({ ok: false, code: 'default_persona' });
    expect(store.list()).toEqual([store.getDefault()]);
  });

  it('首次创建即为默认，切换失败后保留之前的默认人格', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    const original = store.create({ id: 'custom', name: '自定义', body: '正文' });
    expect(original.isDefault).toBe(true);
    expect(store.create({ id: 'kenshio', name: '栞汐', body: '正文' }).isDefault).toBe(false);
    expect(() => store.setDefault('missing')).toThrow('persona not found');
    expect(store.setDefault('custom')).toEqual(original);
    db.exec(`CREATE TRIGGER reject_test_default BEFORE UPDATE OF is_default ON personas
      WHEN NEW.id = 'kenshio' AND NEW.is_default = 1 BEGIN SELECT RAISE(ABORT, 'cannot switch'); END`);
    expect(() => store.setDefault('kenshio')).toThrow('cannot switch');
    expect(store.getDefault()).toEqual(original);
  });

  it('默认拒绝删除已绑定人格并报告全部受影响会话', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'kenshio', name: '默认', body: '默认' });
    store.create({ id: 'custom', name: '自定义', body: '正文' });
    store.bindSession('qq:group:1', 'custom');
    store.bindSession('qq:private:2', 'custom');
    const evolution = store.proposeEvolution({ personaId: 'custom', proposedBody: '演化正文' });
    expect(store.delete('custom')).toMatchObject({ ok: false, code: 'bound_sessions', affectedSessions: 2, error: expect.stringContaining('2') });
    expect(store.personaForSession('qq:group:1')?.id).toBe('custom');
    expect(store.listEvolutions('custom')[0]?.id).toBe(evolution.id);
  });

  it('强制删除原子解绑会话并清理人格演化，不删除认知记忆', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'kenshio', name: '默认', body: '默认' });
    store.create({ id: 'custom', name: '自定义', body: '正文' });
    store.bindSession('qq:group:1', 'custom');
    store.bindSession('qq:group:2', 'kenshio');
    store.proposeEvolution({ personaId: 'custom', proposedBody: '演化正文' });
    seedAtom(db, { id: 'retained-memory', kind: 'utterance', content: '保留的记忆' });
    expect(store.delete('custom', { force: true })).toEqual({ ok: true, id: 'custom', affectedSessions: 1, deletedEvolutions: 1 });
    expect(store.get('custom')).toBeUndefined();
    expect(store.personaForSession('qq:group:1')).toBeUndefined();
    expect(store.personaForSession('qq:group:2')?.id).toBe('kenshio');
    expect(store.listEvolutions('custom')).toEqual([]);
    expect(db.prepare('SELECT id FROM atoms WHERE id = ?').get('retained-memory')).toBeTruthy();
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('无绑定人格直接删除，空 ID 与不存在 ID 返回结构化失败', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'kenshio', name: '默认', body: '默认' });
    store.create({ id: 'custom', name: '自定义', body: '正文' });
    expect(store.delete(' ')).toMatchObject({ ok: false, code: 'invalid_id' });
    expect(store.delete('missing')).toMatchObject({ ok: false, code: 'not_found' });
    expect(store.delete('custom')).toEqual({ ok: true, id: 'custom', affectedSessions: 0, deletedEvolutions: 0 });
  });

  it('无法枚举绑定时拒绝删除', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'kenshio', name: '默认', body: '默认' });
    store.create({ id: 'custom', name: '自定义', body: '正文' });
    db.exec('DROP TABLE persona_sessions');
    expect(() => store.delete('custom', { force: true })).toThrow();
    expect(store.get('custom')).toBeDefined();
  });

  it('删除失败会回滚已解绑会话与已清理演化', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'kenshio', name: '默认', body: '默认' });
    store.create({ id: 'custom', name: '自定义', body: '正文' });
    store.bindSession('qq:group:1', 'custom');
    store.proposeEvolution({ personaId: 'custom', proposedBody: '演化正文' });
    db.exec("CREATE TRIGGER prevent_persona_delete BEFORE DELETE ON personas BEGIN SELECT RAISE(ABORT, 'test deletion failure'); END");
    expect(() => store.delete('custom', { force: true })).toThrow('test deletion failure');
    expect(store.get('custom')).toBeDefined();
    expect(store.personaForSession('qq:group:1')?.id).toBe('custom');
    expect(store.listEvolutions('custom')).toHaveLength(1);
  });

  it('LEDGER-05: 人格正文与会话绑定持久化，更新按 revision 递增', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({
      id: 'persona-a',
      name: '栞汐',
      body: '你是栞汐',
      beginDialogs: [{ role: 'user', content: '在吗' }],
    });

    const loaded = store.get('persona-a');
    expect(loaded?.body).toBe('你是栞汐');
    expect(loaded?.beginDialogs).toEqual([{ role: 'user', content: '在吗' }]);

    const updated = store.update('persona-a', { body: '你是栞汐，说话更短' }, { expectedRevision: 1 });
    expect(updated.revision).toBe(2);
    expect(store.get('persona-a')?.body).toBe('你是栞汐，说话更短');

    store.bindSession('qq:private:9', 'persona-a');
    expect(store.personaForSession('qq:private:9')?.id).toBe('persona-a');
  });

  it('LEDGER-05: 人格能力、报错文案与 beginDialogs 完整存取并规范化', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    const created = store.create({
      id: 'persona-tools',
      name: '工具人格',
      body: '你是工具人格',
      beginDialogs: [
        { role: 'user', content: '帮我查一下' },
        { role: 'assistant', content: '好的' },
      ],
      toolMode: 'selected',
      selectedTools: ['memory_recall', ' memory_recall ', '', 'web_search'],
      errorReply: '  模型暂时不可用  ',
    });

    expect(created).toMatchObject({
      toolMode: 'selected',
      selectedTools: ['memory_recall', 'web_search'],
      errorReply: '模型暂时不可用',
      beginDialogs: [
        { role: 'user', content: '帮我查一下' },
        { role: 'assistant', content: '好的' },
      ],
    });

    const updated = store.update('persona-tools', {
      toolMode: 'none',
      selectedTools: ['web_search', 'web_search'],
      errorReply: '  自定义失败回复  ',
      beginDialogs: [{ role: 'assistant', content: '开场白' }],
    });
    expect(updated).toMatchObject({
      toolMode: 'none',
      selectedTools: ['web_search'],
      errorReply: '自定义失败回复',
      beginDialogs: [{ role: 'assistant', content: '开场白' }],
    });

    const defaults = store.create({ id: 'persona-defaults', name: '默认能力', body: '默认' });
    expect(defaults).toMatchObject({ toolMode: 'all', selectedTools: [], errorReply: '' });

    const proposal = store.proposeEvolution({
      personaId: 'persona-tools',
      proposedBody: '演化后的正文',
    });
    store.decideEvolution(proposal.id, 'allowed-once');
    expect(store.get('persona-tools')).toMatchObject({
      body: '演化后的正文',
      toolMode: 'none',
      selectedTools: ['web_search'],
      errorReply: '自定义失败回复',
      beginDialogs: [{ role: 'assistant', content: '开场白' }],
    });
  });

  it('LEDGER-05: 人格更新为事务性：版本冲突时正文与会话绑定均不落库', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'persona-a', name: '栞汐', body: 'v1' });
    store.bindSession('qq:group:100', 'persona-a');

    expect(() =>
      store.update('persona-a', { body: '不应落库' }, { expectedRevision: 99 }),
    ).toThrow(/revision|版本/i);
    expect(store.get('persona-a')?.body).toBe('v1');
    expect(store.get('persona-a')?.revision).toBe(1);
    expect(store.personaForSession('qq:group:100')?.id).toBe('persona-a');
  });

  it('LEDGER-05: IRIS_EVOLUTION 提案持久化，allowed-once 后原子应用正文', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'persona-a', name: '栞汐', body: '基础人格' });

    const proposal = store.proposeEvolution({
      personaId: 'persona-a',
      proposedBody: '基础人格 + IRIS_EVOLUTION 区块',
      rationale: '从群聊反馈学习',
    });
    expect(proposal.block).toBe('IRIS_EVOLUTION');
    expect(proposal.status).toBe('pending');
    expect(store.listEvolutions('persona-a', 'pending')).toHaveLength(1);

    const decided = store.decideEvolution(proposal.id, 'allowed-once');
    expect(decided.status).toBe('approved');
    expect(decided.approvalAction).toBe('allowed-once');
    expect(decided.decidedAt).toBeGreaterThan(0);
    expect(store.get('persona-a')?.body).toBe('基础人格 + IRIS_EVOLUTION 区块');
    expect(store.get('persona-a')?.revision).toBe(2);
  });

  it('LEDGER-05: 非 allowed-once 的演化结果绝不改写人格正文', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'persona-a', name: '栞汐', body: '基础人格' });

    const outcomes = [
      { outcome: 'rejected', status: 'rejected' },
      { outcome: 'cancelled', status: 'cancelled' },
      { outcome: 'unavailable', status: 'cancelled' },
    ] as const;
    for (const { outcome, status } of outcomes) {
      const proposal = store.proposeEvolution({
        personaId: 'persona-a',
        proposedBody: `试图写入：${outcome}`,
        rationale: outcome,
      });
      const decided = store.decideEvolution(proposal.id, outcome);
      expect(decided.status).toBe(status);
      expect(store.get('persona-a')?.body).toBe('基础人格');
      expect(store.get('persona-a')?.revision).toBe(1);
    }
  });

  it('LEDGER-05: 过期 baseRevision 的演化裁决整笔回滚，不产生半写', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'persona-a', name: '栞汐', body: 'v1' });
    const proposal = store.proposeEvolution({
      personaId: 'persona-a',
      proposedBody: '基于 v1 的演化',
    });
    expect(proposal.baseRevision).toBe(1);

    store.update('persona-a', { body: 'v2（人工修订）' });
    expect(() => store.decideEvolution(proposal.id, 'allowed-once')).toThrow(/revision|版本/i);

    expect(store.get('persona-a')?.body).toBe('v2（人工修订）');
    expect(store.get('persona-a')?.revision).toBe(2);
    expect(store.listEvolutions('persona-a', 'pending')).toHaveLength(1);
  });

  it('defaults to shared memory and persists explicit persona brain switches with revision checks', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    expect(store.create({ id: 'shared', name: 'shared', body: 'body' }).memoryMode).toBe('shared');
    expect(store.create({ id: 'isolated', name: 'isolated', body: 'body', memoryMode: 'persona' }).memoryMode).toBe('persona');
    expect(store.update('shared', { memoryMode: 'persona' }, { expectedRevision: 1 })).toMatchObject({ memoryMode: 'persona', revision: 2 });
    expect(store.update('shared', { name: 'renamed' }).memoryMode).toBe('persona');
    expect(() => store.update('shared', { memoryMode: 'invalid' as never })).toThrow(/memoryMode/);
    expect(() => store.update('shared', { memoryMode: null as never })).toThrow(/memoryMode/);
    expect(() => store.create({ id: 'bad', name: 'bad', body: 'body', memoryMode: 'invalid' as never })).toThrow(/memoryMode/);
    expect(store.get('shared')?.revision).toBe(3);
  });

  it('stores bounded self memories with exact persona ownership and soft deletion evidence', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'a', name: 'A', body: 'body' });
    store.create({ id: 'b', name: 'B', body: 'body' });
    const first = store.addSelfMemory('a', { content: ' 我开始喜欢读诗。 ', subjectKey: 'self:reading' });
    const second = store.addSelfMemory('a', { content: '我练习用更清楚的方式表达。' });
    const other = store.addSelfMemory('b', { content: '我喜欢绘画。' });
    expect(first).toMatchObject({ kind: 'claim', scopeKey: 'persona:a', personaId: 'a', visibility: 'public', content: '我开始喜欢读诗。', isActive: true });
    expect(store.listSelfMemories('a').map((atom) => atom.id)).toEqual([second.id, first.id]);
    expect(store.listSelfMemories('a', 1).map((atom) => atom.id)).toEqual([second.id]);
    expect(store.deleteSelfMemory('a', other.id)).toBe(false);
    expect(store.deleteSelfMemory('a', first.id)).toBe(true);
    expect(store.deleteSelfMemory('a', first.id)).toBe(false);
    expect(store.listSelfMemories('a').map((atom) => atom.id)).toEqual([second.id]);
    expect(db.prepare('SELECT is_active FROM atoms WHERE id = ?').get(first.id)).toEqual({ is_active: 0 });
    expect(db.prepare("SELECT relation FROM links WHERE dst_id = ? AND relation = 'SUPERSEDES'").get(first.id)).toEqual({ relation: 'SUPERSEDES' });
    expect(db.prepare('SELECT rowid FROM fts_atoms WHERE rowid = ?').get(first.seq)).toBeUndefined();
    expect(() => store.listSelfMemories('a', 0)).toThrow(RangeError);
    expect(() => store.addSelfMemory('missing', { content: '我喜欢读诗。' })).toThrow(/not found/);
    expect(() => store.addSelfMemory('../a', { content: '我喜欢读诗。' })).toThrow(TypeError);
  });

  it.each(['', 'a\u0000b', 'a\u202eb', '我记得他的QQ号是12345678', '联系人 a@example.com', '我记住密码：abc', '诗'.repeat(501)])(
    'rejects unsafe self-memory content %j at the store boundary', (content) => {
      db = openLedgerDb();
      const store = createPersonaStore(db);
      store.create({ id: 'a', name: 'A', body: 'body' });
      expect(() => store.addSelfMemory('a', { content })).toThrow();
      expect(store.listSelfMemories('a')).toEqual([]);
    },
  );

  it('accepts the Unicode character limit and validates subject keys', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'a', name: 'A', body: 'body' });
    expect(store.addSelfMemory('a', { content: '🌱'.repeat(500) }).content).toBe('🌱'.repeat(500));
    for (const subjectKey of ['', 'x\nb', 'x'.repeat(129)]) {
      expect(() => store.addSelfMemory('a', { content: '我喜欢诗。', subjectKey })).toThrow();
    }
  });

  it('applies the self-memory ownership and privacy checks to direct ledger writes', () => {
    db = openLedgerDb();
    const ledger = createCognitiveLedger(db);
    ledger.personas.create({ id: 'a', name: 'A', body: 'body' });
    ledger.personas.create({ id: 'invalid:id', name: 'invalid', body: 'body' });
    const claim = { scopeKey: 'persona:a' as const, personaId: 'a', visibility: 'public' as const, content: '我喜欢诗。', subjectKey: 'self:poetry' };
    expect(() => ledger.appendClaim({ ...claim, content: '私人邮箱 a@example.com' })).toThrow();
    expect(() => ledger.appendClaim({ ...claim, personaId: 'b' })).toThrow();
    expect(() => ledger.appendClaim({ ...claim, visibility: 'private' })).toThrow();
    expect(() => ledger.appendClaim({ ...claim, personaId: 'invalid:id', scopeKey: 'persona:invalid:id' })).toThrow();
    expect(() => ledger.appendUtterance(claim)).toThrow();
    expect(() => ledger.appendDirective({ ...claim, directive: { kind: 'followup', reason: '我喜欢诗。', dueAt: 1 } })).toThrow();
    expect(() => ledger.supersede({ ...claim, content: '账号是12345678' })).toThrow();
    expect(() => ledger.coreBlocks.upsert({ ...claim, key: 'profile', label: '成长', content: '私人邮箱 a@example.com' })).toThrow();
    expect(() => ledger.coreBlocks.upsert({ ...claim, key: 'profile', label: '联系人 a@example.com' })).toThrow();
    expect(ledger.personas.listSelfMemories('a')).toEqual([]);
  });

  it('deleting a persona atomically retires its self atoms and removes its self core blocks', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'kenshio', name: 'K', body: 'body' });
    store.create({ id: 'a', name: 'A', body: 'body' });
    const memory = store.addSelfMemory('a', { content: '我练习写诗。' });
    const ledger = createCognitiveLedger(db);
    ledger.coreBlocks.upsert({ scopeKey: 'persona:a', personaId: 'a', key: 'growth', label: '成长', content: '我喜欢诗。', visibility: 'public' });
    ledger.coreBlocks.upsert({ scopeKey: 'persona:kenshio', personaId: 'kenshio', key: 'growth', label: '成长', content: '我喜欢绘画。', visibility: 'public' });
    expect(store.listSelfCoreBlocks('a')).toHaveLength(1);
    db.exec("CREATE TRIGGER reject_persona_removal BEFORE DELETE ON personas BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    expect(() => store.delete('a')).toThrow(/injected failure/);
    expect(store.listSelfMemories('a')).toHaveLength(1);
    expect(store.listSelfCoreBlocks('a')).toHaveLength(1);
    db.exec('DROP TRIGGER reject_persona_removal');
    expect(store.delete('a')).toMatchObject({ ok: true });
    expect(db.prepare('SELECT is_active FROM atoms WHERE id = ?').get(memory.id)).toEqual({ is_active: 0 });
    expect(db.prepare("SELECT key FROM core_blocks WHERE scope_key = 'persona:a'").all()).toEqual([]);
    expect(store.listSelfCoreBlocks('kenshio')).toHaveLength(1);
    expect(store.listSelfMemories('a')).toEqual([]);
  });
});
