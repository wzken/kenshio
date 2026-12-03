import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from 'better-sqlite3';
import { createPersonaStore } from '../../src/ledger/personas.ts';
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
});
