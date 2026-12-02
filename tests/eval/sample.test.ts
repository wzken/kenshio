import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTEXT_UTTERANCE_SQL,
  MAX_SAMPLE_LIMIT,
  MAX_TARGETS_PER_SCOPE,
  SCOPE_DISCOVERY_SQL,
  TARGET_UTTERANCE_SQL,
  redactSensitiveText,
  sampleConversations,
  sampleFromDb,
} from '../../src/eval/sample.ts';
import { initLedgerSchema } from '../../src/ledger/schema.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const GROUP_A = 'qq:group:100';
const GROUP_B = 'qq:group:200';
const PRIVATE_SCOPE = 'qq:private:3045405773';

/** 写一条原生 v2 真人 utterance（author_id 非空 = 人类发送者）。 */
function seedHuman(
  db: Database.Database,
  input: { id: string; scopeKey: string; content: string; createdAt: number; visibility?: 'public' | 'group_shared' | 'private' },
): void {
  seedAtom(db, {
    id: input.id,
    kind: 'utterance',
    scopeKey: input.scopeKey,
    visibility: input.visibility ?? 'group_shared',
    authorId: 'u01',
    authorName: '群友A',
    content: input.content,
    createdAt: input.createdAt,
  });
}

/** 模拟 v1 遗留库：两张 v1 表必须被完全忽略（既不读也不回退）。 */
function createV1Tables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS message_archive (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
      sender_id TEXT, sender_name TEXT, content TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversation_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER
    );
  `);
}

function insertV1Row(db: Database.Database, content: string): void {
  const now = Date.now();
  db.prepare('INSERT INTO message_archive (session_id, role, content, created_at) VALUES (?, ?, ?, ?)')
    .run('group:g01', 'user', content, now - 1000);
  db.prepare('INSERT INTO conversation_messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)')
    .run('group:g01', 'user', content, now - 1000);
}

describe('eval shadow sampler (v2 atoms + privacy wall)', () => {
  it('EVAL-SAMPLE-01: 只从 v2 atoms 的 utterance 取样，v1 message_archive/conversation_messages 完全不读', () => {
    const db = openLedgerDb();
    createV1Tables(db);
    insertV1Row(db, 'v1 私聊泄露样本');
    const now = Date.now();
    seedHuman(db, { id: 'u-1', scopeKey: GROUP_A, content: '今晚有人一起打本吗？', createdAt: now - 5000 });
    // claim 不是 utterance，不能成为目标句
    seedAtom(db, {
      id: 'c-1',
      kind: 'claim',
      scopeKey: GROUP_A,
      visibility: 'group_shared',
      authorId: 'u01',
      subjectKey: '打本',
      content: 'claim 不应被取样',
      createdAt: now - 4000,
    });

    const result = sampleFromDb(db, { limit: 5, days: 7 });
    expect(result.source).toBe('atoms');
    expect(result.scopes).toEqual([GROUP_A]);
    expect(result.samples).toHaveLength(1);
    expect(result.samples[0]!.userText).toBe('今晚有人一起打本吗？');
    expect(result.samples[0]!.scopeKey).toBe(GROUP_A);
    expect(result.samples.map((item) => item.userText)).not.toContain('v1 私聊泄露样本');

    expect(TARGET_UTTERANCE_SQL).toContain("kind = 'utterance'");
    expect(TARGET_UTTERANCE_SQL).not.toMatch(/message_archive|conversation_messages/);
    expect(CONTEXT_UTTERANCE_SQL).not.toMatch(/message_archive|conversation_messages/);
    expect(SCOPE_DISCOVERY_SQL).not.toMatch(/message_archive|conversation_messages/);
  });

  it('EVAL-SAMPLE-02: visibility=private / public 的 utterance 永不被取样，私聊 scope 请求 fail-closed', () => {
    const db = openLedgerDb();
    const now = Date.now();
    seedHuman(db, { id: 'g-1', scopeKey: GROUP_A, content: '群里的样本', createdAt: now - 4000 });
    seedHuman(db, { id: 'p-1', scopeKey: PRIVATE_SCOPE, visibility: 'private', content: '私聊的凤凰', createdAt: now - 3000 });
    seedHuman(db, { id: 'o-1', scopeKey: GROUP_A, visibility: 'public', content: '公开样本', createdAt: now - 2000 });

    const auto = sampleFromDb(db, { limit: 10, days: 7 });
    expect(auto.scopes).toEqual([GROUP_A]);
    expect(auto.samples.map((item) => item.userText)).toEqual(['群里的样本']);
    expect(auto.samples.map((item) => item.userText)).not.toContain('私聊的凤凰');
    expect(auto.samples.map((item) => item.userText)).not.toContain('公开样本');

    const requestedPrivate = sampleFromDb(db, { limit: 10, days: 7, scopeKey: PRIVATE_SCOPE });
    expect(requestedPrivate.samples).toEqual([]);
    expect(requestedPrivate.scopes).toEqual([]);
  });

  it('EVAL-SAMPLE-03: 指定 scope 只返回本 scope 的目标句与上下文，非法/越权 scopeKey fail-closed', () => {
    const db = openLedgerDb();
    const now = Date.now();
    seedHuman(db, { id: 'a-1', scopeKey: GROUP_A, content: 'A群的上下文', createdAt: now - 9000 });
    seedHuman(db, { id: 'b-1', scopeKey: GROUP_B, content: 'B群的机密', createdAt: now - 8000 });
    seedHuman(db, { id: 'a-2', scopeKey: GROUP_A, content: 'A群的问题', createdAt: now - 7000 });
    seedHuman(db, { id: 'b-2', scopeKey: GROUP_B, content: 'B群的问题', createdAt: now - 6000 });

    const onlyA = sampleFromDb(db, { limit: 10, days: 7, scopeKey: GROUP_A });
    expect(onlyA.scopes).toEqual([GROUP_A]);
    expect(onlyA.samples.map((item) => item.userText)).toEqual(['A群的上下文', 'A群的问题']);
    expect(onlyA.samples.every((item) => item.scopeKey === GROUP_A)).toBe(true);
    const question = onlyA.samples.find((item) => item.userText === 'A群的问题')!;
    expect(question.context.some((line) => line.content.includes('B群'))).toBe(false);
    expect(question.context.map((line) => line.content)).toContain('A群的上下文');

    for (const scopeKey of ['qq:group:', 'not-a-scope', 'qq:group:100 OR 1=1', 'qq:channel:100', PRIVATE_SCOPE]) {
      const denied = sampleFromDb(db, { limit: 10, days: 7, scopeKey });
      expect(denied.samples, scopeKey).toEqual([]);
      expect(denied.scopes, scopeKey).toEqual([]);
    }

    // 自动发现模式下每个样本仍然只带自己 scope 的上下文，绝不跨 scope 拼接。
    const auto = sampleFromDb(db, { limit: 10, days: 7 });
    expect(new Set(auto.samples.map((item) => item.scopeKey))).toEqual(new Set([GROUP_A, GROUP_B]));
    for (const sample of auto.samples) {
      const other = sample.scopeKey === GROUP_A ? 'B群' : 'A群';
      expect(sample.context.some((line) => line.content.includes(other))).toBe(false);
    }
  });

  it('EVAL-SAMPLE-04: 三条 SQL 都带显式 LIMIT 占位符，样本数与每 scope 目标句数受上限约束', () => {
    expect(TARGET_UTTERANCE_SQL).toMatch(/LIMIT \?/);
    expect(CONTEXT_UTTERANCE_SQL).toMatch(/LIMIT \?/);
    expect(SCOPE_DISCOVERY_SQL).toMatch(/LIMIT \?/);

    const db = openLedgerDb();
    const now = Date.now();
    for (let index = 0; index < MAX_TARGETS_PER_SCOPE + 10; index += 1) {
      seedHuman(db, {
        id: `bulk-${index}`,
        scopeKey: GROUP_A,
        content: `第 ${index} 条群聊消息`,
        createdAt: now - 10_000 + index,
      });
    }

    const cappedByLimit = sampleFromDb(db, { limit: 2, days: 7 });
    expect(cappedByLimit.samples).toHaveLength(2);

    const cappedByTargets = sampleFromDb(db, { limit: MAX_SAMPLE_LIMIT, days: 7 });
    expect(cappedByTargets.samples).toHaveLength(MAX_TARGETS_PER_SCOPE);
    expect(cappedByTargets.samples.length).toBeLessThan(MAX_TARGETS_PER_SCOPE + 10);
  });

  it('EVAL-SAMPLE-05: 返回前确定性脱敏凭据/邮箱/长数字标识（目标句与上下文都生效）', () => {
    const db = openLedgerDb();
    const now = Date.now();
    seedHuman(db, {
      id: 'ctx-secret',
      scopeKey: GROUP_A,
      content: '上次的邮箱是 context@example.com',
      createdAt: now - 5000,
    });
    seedHuman(db, {
      id: 'target-secret',
      scopeKey: GROUP_A,
      content: '联系 a@b.com，Authorization: Bearer sk-live-abcdef123456，password=hunter2，QQ 123456789',
      createdAt: now - 4000,
    });

    const result = sampleFromDb(db, { limit: 5, days: 7, scopeKey: GROUP_A });
    const target = result.samples.find((item) => item.userText.includes('Authorization'))!;
    expect(target).toBeDefined();
    expect(target.userText).not.toContain('a@b.com');
    expect(target.userText).not.toContain('sk-live-abcdef123456');
    expect(target.userText).not.toContain('hunter2');
    expect(target.userText).not.toContain('123456789');
    expect(target.userText).toContain('[EMAIL]');
    expect(target.userText).toContain('[REDACTED]');
    expect(target.userText).toContain('[ID]');
    expect(target.context.map((line) => line.content)).toContain(
      '上次的邮箱是 [EMAIL]',
    );

    expect(redactSensitiveText('token: abc12345')).toBe('token: [REDACTED]');
    expect(redactSensitiveText('Authorization: Bearer abcdef123456')).toBe('Authorization: [REDACTED]');
    expect(redactSensitiveText('uid 1623709853 和 13 位时间戳 1796055237990 都不该串味')).toBe(
      'uid [ID] 和 13 位时间戳 1796055237990 都不该串味',
    );
    const once = redactSensitiveText('password=hunter2');
    expect(once).toBe('password=[REDACTED]');
    expect(redactSensitiveText(once)).toBe(once);
  });

  it('EVAL-SAMPLE-06: sampleConversations 以只读方式打开真实账本文件并复用 v2 schema', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-eval-sample-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'memory.db');
    const db = new Database(dbPath);
    cleanups.push(() => {
      if (db.open) db.close();
    });
    initLedgerSchema(db);
    seedHuman(db, { id: 'f-1', scopeKey: GROUP_A, content: '文件库里的样本', createdAt: Date.now() - 1000 });
    db.close();

    const result = sampleConversations({ dbPath, limit: 5, days: 7 });
    expect(result.source).toBe('atoms');
    expect(result.samples.map((item) => item.userText)).toEqual(['文件库里的样本']);
    expect(result.samples[0]!.scopeKey).toBe(GROUP_A);
  });
});
