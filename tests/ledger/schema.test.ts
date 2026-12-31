import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from 'better-sqlite3';
import {
  LEDGER_FTS_TABLES,
  LEDGER_SCHEMA_VERSION,
  LEDGER_TABLES,
  getLedgerMeta,
  initLedgerSchema,
} from '../../src/ledger/schema.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import {
  columnNames,
  openLedgerDb,
  seedAtom,
  tableExists,
  tableNames,
} from './ledger-test-utils.ts';

/**
 * LEDGER-01：单文件 SQLite 认知 DAG 核心表（atoms / links / core_blocks）初始化。
 * 验收点：全局单调 seq、Append-Only（不原地修改 Utterance/Claim）、彻底移除混用 tier 列。
 */
describe('LEDGER-01 认知 DAG 核心表结构', () => {
  let db: Database | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it('rejects a weakened cross-subject trigger without replacing it', () => {
    db = openLedgerDb();
    db.exec(`DROP TRIGGER trg_links_supersede_scope;
      CREATE TRIGGER trg_links_supersede_scope BEFORE INSERT ON links BEGIN SELECT 1; END;`);
    const before = db.serialize();
    expect(() => initLedgerSchema(db!)).toThrow(/trg_links_supersede_scope/);
    expect(db.serialize().equals(before)).toBe(true);
  });

  it('enforces cross-subject validation on a current v9 ledger', () => {
    db = openLedgerDb();
    initLedgerSchema(db);
    const scopeKey = 'qq:group:100';
    const visibility = 'group_shared';
    const targetAtomIds = ['old'];
    const base = { kind: 'claim', scopeKey, visibility } as const;
    seedAtom(db, { ...base, id: 'old', subjectKey: 'old-key', content: 'old content' });
    seedAtom(db, { ...base, id: 'valid', subjectKey: 'winner', content: 'approved content' });
    seedAtom(db, { ...base, id: 'wrong-key', subjectKey: 'different', content: 'approved content' });
    seedAtom(db, { ...base, id: 'wrong-content', subjectKey: 'winner', content: 'different content' });
    const review = enqueueMemoryReview(db, { kind: 'cross_subject_merge', scopeKey, visibility, dedupeKey: 'old',
      payload: { targetAtomIds, subjectKey: 'winner', content: 'approved content' } });
    const link = db.prepare(`INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at, meta)
      VALUES (?, 'old', 'SUPERSEDES', ?, ?, ?, ?)`);
    const insert = (id: string, mergeBatch: number) => link.run(id, scopeKey, visibility, Date.now(),
      JSON.stringify({ reviewId: review.id, crossSubject: 1, mergeBatch }));
    expect(() => insert('valid', 0)).toThrow(/same scope\/visibility\/subject/);
    expect(() => insert('wrong-key', 1)).toThrow(/same scope\/visibility\/subject/);
    expect(() => insert('wrong-content', 1)).toThrow(/same scope\/visibility\/subject/);
    expect(insert('valid', 1).changes).toBe(1);
    expect(db.prepare("SELECT is_active FROM atoms WHERE id = 'old'").pluck().get()).toBe(0);
    expect(getLedgerMeta(db, 'schema_version')).toBe('9');
  });

  it('LEDGER-01: 初始化 atoms/links/core_blocks 等核心表，且全库不存在混用 tier 列', () => {
    db = openLedgerDb();

    for (const table of LEDGER_TABLES) {
      expect(tableExists(db, table), `缺少核心表 ${table}`).toBe(true);
    }
    for (const table of LEDGER_FTS_TABLES) {
      expect(tableExists(db, table), `缺少 FTS5 表 ${table}`).toBe(true);
    }

    // v1 的 tier 把「层级 L1/L2/L3」与「生命周期」混用；v2 任何表都不得再出现该列。
    for (const table of [...LEDGER_TABLES, ...LEDGER_FTS_TABLES]) {
      expect(columnNames(db, table), `${table} 不应再包含 tier 列`).not.toContain('tier');
    }

    expect(columnNames(db, 'atoms')).toEqual(
      expect.arrayContaining([
        'seq',
        'id',
        'kind',
        'scope_key',
        'visibility',
        'content',
        'subject_key',
        'anchors',
        'enriched_text',
        'is_active',
        'superseded_at',
        'created_at',
      ]),
    );
    // 失效向量归档在普通表：hot/cold 都是活跃检索表，不能混入死节点。
    expect(columnNames(db, 'atom_embeddings')).toEqual(
      expect.arrayContaining(['atom_seq', 'model_id', 'dim', 'embedding']),
    );
    expect(getLedgerMeta(db, 'schema_version')).toBe(String(LEDGER_SCHEMA_VERSION));
  });

  it('LEDGER-01: atoms.seq 跨 scope 与 kind 全局单调递增', () => {
    db = openLedgerDb();
    const first = seedAtom(db, {
      id: 'u-group',
      kind: 'utterance',
      scopeKey: 'qq:group:1',
      visibility: 'group_shared',
    });
    const second = seedAtom(db, {
      id: 'c-private',
      kind: 'claim',
      scopeKey: 'qq:private:2',
      visibility: 'private',
      subjectKey: 'drink',
      anchors: ['拿铁'],
    });
    const third = seedAtom(db, {
      id: 'd-followup',
      kind: 'directive',
      scopeKey: 'qq:group:3',
      visibility: 'group_shared',
      directiveJson: JSON.stringify({ kind: 'followup', dueAt: 1, reason: '跟进' }),
    });

    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);

    // 失败插入不得回退/复用 seq（AUTOINCREMENT 只增不减）
    expect(() =>
      db!
        .prepare(
          "INSERT INTO atoms (id, kind, scope_key, visibility, content, created_at) VALUES ('bad-claim', 'claim', 'qq:group:1', 'public', '缺 subject', 1)",
        )
        .run(),
    ).toThrow();
    const fourth = seedAtom(db, { id: 'u-after-failure', kind: 'utterance' });
    expect(fourth).toBeGreaterThan(third);
  });

  it('LEDGER-01: atoms 为 Append-Only，禁止原地修改正文与删除，仅允许富化元数据', () => {
    db = openLedgerDb();
    const seq = seedAtom(db, {
      id: 'u-append-only',
      kind: 'utterance',
      content: '原始消息正文',
      messageId: 'm-1',
      adapterId: 'onebot',
    });

    expect(() =>
      db!.prepare('UPDATE atoms SET content = ? WHERE seq = ?').run('被篡改的正文', seq),
    ).toThrow(/append-only/i);
    expect(() => db!.prepare('DELETE FROM atoms WHERE seq = ?').run(seq)).toThrow(/append-only/i);

    // Vision/ASR 富化只补齐 enriched_text（原文不动），属于允许的元数据更新。
    db!.prepare('UPDATE atoms SET enriched_text = ? WHERE seq = ?').run('图片里是一杯拿铁', seq);
    const row = db!.prepare('SELECT content, enriched_text FROM atoms WHERE seq = ?').get(seq) as {
      content: string;
      enriched_text: string;
    };
    expect(row.content).toBe('原始消息正文');
    expect(row.enriched_text).toBe('图片里是一杯拿铁');
  });

  it('LEDGER-01: links 证据链不可改；DERIVED_FROM 不可删，SUPERSEDES 可回滚删除', () => {
    db = openLedgerDb();
    seedAtom(db, { id: 'source-utterance', kind: 'utterance' });
    seedAtom(db, { id: 'old-claim', kind: 'claim', subjectKey: 'drink', anchors: ['拿铁'] });
    seedAtom(db, {
      id: 'new-claim',
      kind: 'claim',
      subjectKey: 'drink',
      anchors: ['拿铁', '美式'],
    });

    db!
      .prepare(
        `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, evidence, created_at)
         VALUES ('old-claim', 'source-utterance', 'DERIVED_FROM', 'qq:group:100', 'group_shared', '原话证据', ?)`,
      )
      .run(Date.now());

    const edge = db!
      .prepare(
        `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
         VALUES ('new-claim', 'old-claim', 'SUPERSEDES', 'qq:group:100', 'group_shared', ?)`,
      )
      .run(Date.now());

    expect(() => db!.prepare("UPDATE links SET relation = 'RELATES'").run()).toThrow(/append-only/i);
    expect(() =>
      db!.prepare("DELETE FROM links WHERE relation = 'DERIVED_FROM'").run(),
    ).toThrow(/DERIVED_FROM/i);

    // 触发器：SUPERSEDES 插入即停用旧 Claim。
    expect(
      (db!.prepare('SELECT is_active FROM atoms WHERE id = ?').get('old-claim') as { is_active: number })
        .is_active,
    ).toBe(0);

    db!.prepare('DELETE FROM links WHERE seq = ?').run(Number(edge.lastInsertRowid));
    const restored = db!
      .prepare('SELECT is_active, superseded_at FROM atoms WHERE id = ?')
      .get('old-claim') as { is_active: number; superseded_at: number | null };
    expect(restored.is_active).toBe(1);
    expect(restored.superseded_at).toBeNull();
  });

  it('LEDGER-01: 显式枚举约束拒绝非法 kind/visibility/link relation', () => {
    db = openLedgerDb();
    expect(() =>
      seedAtom(db!, { id: 'bad-visibility', visibility: 'secret' as never }),
    ).toThrow();
    expect(() => seedAtom(db!, { id: 'bad-kind', kind: 'note' as never })).toThrow();
    expect(() =>
      db!
        .prepare(
          `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
           VALUES ('a', 'b', 'OWNS', 'qq:group:1', 'public', 1)`,
        )
        .run(),
    ).toThrow();
  });

  it('LEDGER-01: 人格脑分区标记落原子与核心块，关系与会话绑定独立成表', () => {
    db = openLedgerDb();
    expect(columnNames(db!, 'atoms')).toContain('persona_id');
    expect(columnNames(db!, 'core_blocks')).toContain('persona_id');
    expect(columnNames(db!, 'links')).not.toContain('persona_id');
    expect(columnNames(db!, 'personas')).toEqual(
      expect.arrayContaining(['id', 'name', 'body', 'begin_dialogs', 'revision', 'memory_mode']),
    );
    expect(columnNames(db!, 'persona_sessions')).toEqual(
      expect.arrayContaining(['session_id', 'persona_id', 'bound_at']),
    );
    expect(columnNames(db!, 'persona_evolutions')).toEqual(
      expect.arrayContaining(['id', 'persona_id', 'block', 'status', 'base_revision']),
    );
    expect(tableNames(db!)).toEqual(expect.arrayContaining(['personas', 'persona_sessions', 'persona_evolutions']));
  });

  it('LEDGER-01: SUPERSEDES 边只允许连接同 scope/visibility/subject 的两条 Claim', () => {
    db = openLedgerDb();
    seedAtom(db, { id: 'claim-a', kind: 'claim', scopeKey: 'qq:group:1', subjectKey: 'drink' });
    seedAtom(db, { id: 'claim-b', kind: 'claim', scopeKey: 'qq:group:2', subjectKey: 'drink' });
    seedAtom(db, { id: 'claim-c', kind: 'claim', scopeKey: 'qq:group:1', subjectKey: 'food' });

    const insertEdge = (src: string, dst: string) =>
      db!
        .prepare(
          `INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
           VALUES (?, ?, 'SUPERSEDES', 'qq:group:1', 'group_shared', 1)`,
        )
        .run(src, dst);

    expect(() => insertEdge('claim-b', 'claim-a')).toThrow(/same scope/i);
    expect(() => insertEdge('claim-c', 'claim-a')).toThrow(/same scope/i);
  });
});
