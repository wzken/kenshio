import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from 'better-sqlite3';
import {
  MEMBER_ALIAS_TTL_MS,
  createPrivacyWall,
} from '../../src/ledger/privacy.ts';
import type { PlatformNotice, PrivacyViewer } from '../../src/contracts.ts';
import { openLedgerDb, seedAtom, selectVisibleIds } from './ledger-test-utils.ts';

/**
 * PRIV-01 / PRIV-02：隐私墙（visibility + scope_key 双条件）与退群即时收权。
 */
const NOW = Date.UTC(2026, 0, 1, 0, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function groupViewer(scopeKey = 'qq:group:100'): PrivacyViewer {
  return { scopeKey: scopeKey as PrivacyViewer['scopeKey'], network: 'qq', chatType: 'group', now: NOW };
}

function privateViewer(uid = 'u1', network = 'qq'): PrivacyViewer {
  return {
    scopeKey: `${network}:private:${uid}` as PrivacyViewer['scopeKey'],
    network,
    chatType: 'private',
    uid,
    now: NOW,
  };
}

describe('PRIV-01 全库检索隐私墙', () => {
  let db: Database | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  function seedCorpus(target: Database): void {
    seedAtom(target, {
      id: 'pub',
      visibility: 'public',
      scopeKey: 'qq:private:u2',
      content: '公开知识',
    });
    seedAtom(target, {
      id: 'g100',
      visibility: 'group_shared',
      scopeKey: 'qq:group:100',
      content: 'A 群共享记忆',
    });
    seedAtom(target, {
      id: 'g200',
      visibility: 'group_shared',
      scopeKey: 'qq:group:200',
      content: 'B 群共享记忆',
    });
    seedAtom(target, {
      id: 'priv-u1',
      visibility: 'private',
      scopeKey: 'qq:private:u1',
      content: 'u1 私聊记忆',
    });
    seedAtom(target, {
      id: 'priv-u2',
      visibility: 'private',
      scopeKey: 'qq:private:u2',
      content: 'u2 私聊记忆',
    });
    seedAtom(target, {
      id: 'web-g100',
      visibility: 'group_shared',
      scopeKey: 'web:group:100',
      content: 'web 端同名群记忆',
    });

    const upsertAlias = target.prepare(
      `INSERT INTO member_aliases (uid, scope_key, alias, visibility, first_seen, last_seen)
       VALUES (?, ?, ?, 'group_shared', ?, ?)`,
    );
    upsertAlias.run('u1', 'qq:group:100', 'alice', NOW - 29 * DAY, NOW - 29 * DAY);
    upsertAlias.run('u1', 'qq:group:200', 'alice', NOW - 31 * DAY, NOW - 31 * DAY);
    upsertAlias.run('u2', 'qq:group:100', 'bob', NOW - DAY, NOW - DAY);
  }

  it('PRIV-01: 群聊视角仅见 public 与本群 group_shared，绝不泄漏私聊/他群', () => {
    db = openLedgerDb();
    seedCorpus(db);
    const wall = createPrivacyWall(db);

    const clause = wall.clause(groupViewer(), 'a');
    expect(clause.sql).toContain('visibility');
    expect(clause.sql).toContain('scope_key');
    expect(clause.params).toContain('qq:group:100');
    expect(selectVisibleIds(db, clause)).toEqual(['pub', 'g100']);
  });

  it('PRIV-01: 私聊视角见 public/本人 private 及 30 天 TTL 内授权群的 group_shared', () => {
    db = openLedgerDb();
    seedCorpus(db);
    const wall = createPrivacyWall(db);

    // u1 在 qq:group:100 的别名 29 天前仍在 TTL 内；qq:group:200 已过期；
    // web 逻辑网络与 qq 不同，绝不能因 uid/群号相同而串域。
    expect(selectVisibleIds(db, wall.clause(privateViewer('u1')))).toEqual([
      'pub',
      'g100',
      'priv-u1',
    ]);

    // u2 从未进入 qq:group:200，因此看不到 B 群共享记忆。
    expect(selectVisibleIds(db, wall.clause(privateViewer('u2')))).toEqual([
      'pub',
      'g100',
      'priv-u2',
    ]);
  });

  it('PRIV-01: TTL 边界可配置，过期授权群立即退出跨群召回', () => {
    db = openLedgerDb();
    seedCorpus(db);
    const wall = createPrivacyWall(db);

    const widened = wall.clause(privateViewer('u1'), undefined, {
      memberAliasTtlMs: 60 * DAY,
    });
    expect(selectVisibleIds(db, widened)).toEqual(['pub', 'g100', 'g200', 'priv-u1']);

    const disabled = wall.clause(privateViewer('u1'), undefined, { memberAliasTtlMs: 0 });
    expect(selectVisibleIds(db, disabled)).toEqual(['pub', 'g100', 'g200', 'priv-u1']);
    expect(MEMBER_ALIAS_TTL_MS).toBe(30 * DAY);
  });

  it('PRIV-01: 私聊群授权精确匹配网络前缀，区分下划线与大小写', () => {
    db = openLedgerDb();
    const wall = createPrivacyWall(db);
    wall.grantMembership({ uid: 'u1', scopeKey: 'q_:group:100', alias: 'alice', lastSeen: NOW });
    wall.grantMembership({ uid: 'u1', scopeKey: 'qq:group:200', alias: 'alice', lastSeen: NOW });
    wall.grantMembership({ uid: 'u1', scopeKey: 'Q_:group:300', alias: 'alice', lastSeen: NOW });
    wall.grantMembership({ uid: 'u1', scopeKey: 'q_:group:malformed scope', alias: 'alice', lastSeen: NOW });

    expect(wall.recallScopes(privateViewer('u1', 'q_'))).toEqual(['q_:private:u1', 'q_:group:100']);
    expect(wall.clause(privateViewer('u1', 'q_'), undefined, { memberAliasTtlMs: 0 }).params)
      .toEqual(['q_:private:u1', 'q_:group:100']);
  });

  it('PRIV-01: canRead 与 SQL 片段语义一致（群聊/私聊各一组正反例）', () => {
    db = openLedgerDb();
    seedCorpus(db);
    const wall = createPrivacyWall(db);
    const atomOf = (id: string, visibility: 'public' | 'group_shared' | 'private', scopeKey: string) => ({
      seq: 1,
      id,
      kind: 'utterance' as const,
      scopeKey: scopeKey as PrivacyViewer['scopeKey'],
      visibility,
      content: id,
      anchors: [],
      meta: {},
      isActive: true,
      createdAt: 0,
    });

    expect(wall.canRead(groupViewer(), atomOf('pub', 'public', 'qq:private:u2'))).toBe(true);
    expect(wall.canRead(groupViewer(), atomOf('g100', 'group_shared', 'qq:group:100'))).toBe(true);
    expect(wall.canRead(groupViewer(), atomOf('g200', 'group_shared', 'qq:group:200'))).toBe(false);
    expect(wall.canRead(groupViewer(), atomOf('priv-u1', 'private', 'qq:private:u1'))).toBe(false);

    expect(wall.canRead(privateViewer('u1'), atomOf('priv-u1', 'private', 'qq:private:u1'))).toBe(true);
    expect(wall.canRead(privateViewer('u1'), atomOf('g100', 'group_shared', 'qq:group:100'))).toBe(true);
    expect(wall.canRead(privateViewer('u1'), atomOf('g200', 'group_shared', 'qq:group:200'))).toBe(false);
    expect(wall.canRead(privateViewer('u1'), atomOf('priv-u2', 'private', 'qq:private:u2'))).toBe(false);
    expect(wall.canRead(privateViewer('u1'), atomOf('web-g100', 'group_shared', 'web:group:100'))).toBe(
      false,
    );
  });

  it('PRIV-01: 表别名严格白名单，非法别名直接拒绝且不拼接进 SQL', () => {
    db = openLedgerDb();
    seedCorpus(db);
    const wall = createPrivacyWall(db);

    for (const alias of ['a', 'm', 't1', 'T_2']) {
      expect(() => wall.clause(groupViewer(), alias)).not.toThrow();
      expect(wall.clause(groupViewer(), alias).sql).toContain(`${alias}.visibility`);
    }
    for (const alias of ['1a', 'a b', 'a;', 'a.b', 'a"', 'a) OR 1=1 --']) {
      expect(() => wall.clause(groupViewer(), alias), `别名 ${alias} 必须被拒绝`).toThrow(
        /alias|别名/i,
      );
    }

  });

  it('PRIV-01: 非法/注入格式 scopeKey 直接 fail-closed，返回 1 = 0 与空结果', () => {
    db = openLedgerDb();
    seedCorpus(db);
    const wall = createPrivacyWall(db);

    const evilViewer: PrivacyViewer = {
      ...groupViewer(),
      scopeKey: "qq:group:100' OR '1'='1" as PrivacyViewer['scopeKey'],
    };
    const evil = wall.clause(evilViewer, 'a');
    expect(evil.sql).not.toContain("OR '1'='1");
    expect(evil.sql).toBe('1 = 0');
    expect(evil.params).toEqual([]);
    expect(selectVisibleIds(db, evil)).toEqual([]);

    const malformed = wall.clause({ ...groupViewer(), scopeKey: 'not-a-scope' as PrivacyViewer['scopeKey'] });
    expect(malformed).toEqual({ sql: '1 = 0', params: [] });
    expect(selectVisibleIds(db, malformed)).toEqual([]);
  });

  it('PRIV-01: 合法陌生 scopeKey 仅见 public，不越权见他群 group_shared', () => {
    db = openLedgerDb();
    seedCorpus(db);
    const wall = createPrivacyWall(db);

    const stranger = wall.clause(groupViewer('qq:group:999'));
    const ids = selectVisibleIds(db, stranger);
    expect(ids).toEqual(['pub']);
    expect(ids).not.toContain('g100');
    expect(ids).not.toContain('g200');
  });

  it('PRIV-01: 别名表/语句缓存后，退群即时收权与非法 scopeKey fail-closed 语义不变', () => {
    db = openLedgerDb();
    seedCorpus(db);
    const wall = createPrivacyWall(db);

    // 连续多次 clause 复用同一份缓存语句：授权群命中保持稳定。
    const before = db;
    expect(selectVisibleIds(before, wall.clause(privateViewer('u1')))).toEqual(['pub', 'g100', 'priv-u1']);
    expect(selectVisibleIds(before, wall.clause(privateViewer('u1')))).toEqual(['pub', 'g100', 'priv-u1']);

    // 退群删别名后无需重建 PrivacyWall，立即失去该群跨群召回。
    expect(wall.revokeMembership('u1', 'qq:group:100')).toBeGreaterThan(0);
    expect(selectVisibleIds(before, wall.clause(privateViewer('u1')))).toEqual(['pub', 'priv-u1']);

    // 非法 scopeKey 仍然 fail-closed 为 1 = 0。
    const invalid = wall.clause(
      { ...privateViewer('u1'), scopeKey: 'not-a-scope' as PrivacyViewer['scopeKey'] },
      'a',
    );
    expect(invalid.sql).toBe('1 = 0');
    expect(invalid.params).toEqual([]);
  });
});


describe('PRIV-02 退群即时收权', () => {
  let db: Database | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  function seed(target: Database): void {
    seedAtom(target, {
      id: 'g100-memory',
      visibility: 'group_shared',
      scopeKey: 'qq:group:100',
      content: 'A 群记忆',
    });
    seedAtom(target, {
      id: 'g200-memory',
      visibility: 'group_shared',
      scopeKey: 'qq:group:200',
      content: 'B 群记忆',
    });
    const upsert = target.prepare(
      `INSERT INTO member_aliases (uid, scope_key, alias, visibility, first_seen, last_seen)
       VALUES (?, ?, ?, 'group_shared', ?, ?)`,
    );
    upsert.run('u1', 'qq:group:100', 'alice', NOW - DAY, NOW - DAY);
    upsert.run('u1', 'qq:group:200', 'alice', NOW - DAY, NOW - DAY);
    upsert.run('u2', 'qq:group:100', 'bob', NOW - DAY, NOW - DAY);
  }

  const leaveNotice = (uid: string, groupId: string): PlatformNotice => ({
    adapterId: 'onebot',
    kind: 'group_decrease',
    rawKind: 'group_decrease',
    scopeKey: `qq:group:${groupId}` as PlatformNotice['scopeKey'],
    groupId,
    actorId: uid,
    userId: uid,
    receivedAt: NOW,
    raw: { notice_type: 'group_decrease', group_id: groupId, user_id: uid },
  });

  it('PRIV-02: group_decrease 立即删除对应 member_aliases，私聊瞬间失去该群召回', () => {
    db = openLedgerDb();
    seed(db);
    const wall = createPrivacyWall(db);
    const viewer = privateViewer('u1');

    expect(selectVisibleIds(db, wall.clause(viewer))).toEqual(['g100-memory', 'g200-memory']);

    const result = wall.handleNotice(leaveNotice('u1', '100'));
    expect(result.revoked).toBe(1);
    expect(
      db
        .prepare('SELECT COUNT(*) AS c FROM member_aliases WHERE uid = ? AND scope_key = ?')
        .get('u1', 'qq:group:100'),
    ).toMatchObject({ c: 0 });

    expect(selectVisibleIds(db, wall.clause(viewer))).toEqual(['g200-memory']);
  });

  it('PRIV-02: 收权只影响退群者本群，其他成员/其他群授权原样保留', () => {
    db = openLedgerDb();
    seed(db);
    const wall = createPrivacyWall(db);

    wall.handleNotice(leaveNotice('u1', '100'));

    expect(
      db
        .prepare('SELECT COUNT(*) AS c FROM member_aliases WHERE uid = ? AND scope_key = ?')
        .get('u1', 'qq:group:200'),
    ).toMatchObject({ c: 1 });
    expect(
      db
        .prepare('SELECT COUNT(*) AS c FROM member_aliases WHERE uid = ? AND scope_key = ?')
        .get('u2', 'qq:group:100'),
    ).toMatchObject({ c: 1 });
    expect(selectVisibleIds(db, wall.clause(privateViewer('u2')))).toContain('g100-memory');
  });

  it('PRIV-02: 重复退群通知幂等，revokeMembership 返回删除行数且值全部参数化', () => {
    db = openLedgerDb();
    seed(db);
    const wall = createPrivacyWall(db);

    expect(wall.handleNotice(leaveNotice('u1', '100')).revoked).toBe(1);
    expect(wall.handleNotice(leaveNotice('u1', '100')).revoked).toBe(0);
    expect(wall.revokeMembership('u2', 'qq:group:100')).toBe(1);
    expect(wall.revokeMembership('u2', 'qq:group:100')).toBe(0);

    // 恶意 uid 只作为参数，不会被当作 SQL 片段
    expect(wall.revokeMembership("u1' OR '1'='1", 'qq:group:100')).toBe(0);
    expect(
      db.prepare('SELECT COUNT(*) AS c FROM member_aliases').get(),
    ).toMatchObject({ c: 1 });
  });

});
