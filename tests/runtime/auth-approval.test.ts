import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from 'better-sqlite3';
import { ADMIN_DIRECTORY_PATH, Context, type UnifiedMessageEvent } from '../../src/contracts.ts';
import * as authPlugin from '../../src/plugins/auth.ts';
import * as approvalPlugin from '../../src/plugins/approval/index.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

/**
 * PRIV-03：管理员与审批红线不变。
 * - adminOnly 唯一判定源为 `data/admins.json`，群 senderRole 永不授权；
 * - 高危操作与人格演化只认 `ctx.approval` 的 `allowed-once`（fail-closed）。
 */
describe('PRIV-03 管理员与审批红线', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const tempDirs: string[] = [];
  let db: Database | undefined;
  let previousRoot: string | undefined;
  let rootCaptured = false;

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
    db?.close();
    db = undefined;
    if (!rootCaptured) return;
    if (previousRoot === undefined) delete process.env.KENSHIO_ROOT_DIR;
    else process.env.KENSHIO_ROOT_DIR = previousRoot;
    previousRoot = undefined;
    rootCaptured = false;
    while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeAuthRoot(admins: unknown | string | null): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-priv03-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    if (admins !== null) {
      const file = path.join(dir, ADMIN_DIRECTORY_PATH);
      fs.writeFileSync(file, typeof admins === 'string' ? admins : JSON.stringify(admins), 'utf8');
    }
    if (!rootCaptured) {
      rootCaptured = true;
      previousRoot = process.env.KENSHIO_ROOT_DIR;
    }
    process.env.KENSHIO_ROOT_DIR = dir;
    return dir;
  }

  async function setupAuth(): Promise<Context> {
    const ctx = new Context();
    await ctx.plugin(authPlugin, {});
    cleanups.push(() => ctx.root.fiber.dispose());
    return ctx;
  }

  const makeEvent = (overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent => ({
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'group:100',
    groupId: '100',
    senderId: 'u1',
    senderName: 'U1',
    senderRole: 'member',
    isAtBot: true,
    isReplyToBot: false,
    text: 'hello',
    reply: async () => {},
    ...overrides,
  });

  const granted = (outcome: string): boolean => outcome === 'allowed-once';

  it('PRIV-03: adminOnly 唯一判定源为 data/admins.json，群 owner/admin 角色永不授权', async () => {
    makeAuthRoot([
      { platform: 'onebot', uid: 'admin-1' },
      { platform: 'webchat', uid: 'web-admin' },
    ]);
    expect(ADMIN_DIRECTORY_PATH).toBe('data/admins.json');
    const ctx = await setupAuth();

    expect(ctx.auth.isAdmin(makeEvent({ senderId: 'admin-1', senderRole: 'member' }))).toBe(true);
    expect(ctx.auth.isAdmin(makeEvent({ platform: 'webchat', senderId: 'web-admin' }))).toBe(true);
    expect(ctx.auth.isAdmin(makeEvent({ platform: 'milky', senderId: 'admin-1' }))).toBe(false);

    // 群角色仅是聊天上下文；不在 admins.json 里就绝不是管理员。
    expect(ctx.auth.isAdmin(makeEvent({ senderId: 'owner-1', senderRole: 'owner' }))).toBe(false);
    expect(ctx.auth.isAdmin(makeEvent({ senderId: 'group-admin', senderRole: 'admin' }))).toBe(false);
  });

  it('PRIV-03: admins.json 缺失或损坏时 fail-closed（一律不授权）', async () => {
    makeAuthRoot(null);
    const missing = await setupAuth();
    expect(missing.auth.isAdmin(makeEvent({ senderId: 'owner-1', senderRole: 'owner' }))).toBe(false);

    makeAuthRoot('{ not json');
    const broken = await setupAuth();
    expect(broken.auth.isAdmin(makeEvent({ senderId: 'u1', senderRole: 'owner' }))).toBe(false);

    makeAuthRoot([]);
    const empty = await setupAuth();
    expect(empty.auth.isAdmin(makeEvent({ senderId: 'u1' }))).toBe(false);
  });

  it('PRIV-03: 高危操作只认 ctx.approval 的 allowed-once，其余结果一律 fail-closed', async () => {
    const ctx = new Context();
    await ctx.plugin(approvalPlugin, { defaultTimeoutMs: 40 });
    cleanups.push(() => ctx.root.fiber.dispose());

    let next: 'allowed-once' | 'rejected' | 'cancelled' = 'rejected';
    ctx.approval.registerAnswerer(() => next);
    const request = { action: 'tool:group_kick', summary: '踢出成员', sessionId: 'qq:group:100' };

    next = 'rejected';
    expect(granted(await ctx.approval.request(request))).toBe(false);
    next = 'cancelled';
    expect(granted(await ctx.approval.request(request))).toBe(false);
    next = 'allowed-once';
    expect(granted(await ctx.approval.request(request))).toBe(true);

    const noAnswerer = new Context();
    await noAnswerer.plugin(approvalPlugin, { defaultTimeoutMs: 40 });
    cleanups.push(() => noAnswerer.root.fiber.dispose());
    const unavailable = await noAnswerer.approval.request(request);
    expect(unavailable).toBe('unavailable');
    expect(granted(unavailable)).toBe(false);
  });

  it('PRIV-03: 人格演化只有 allowed-once 才改写正文，且 allowed-once 不可复用', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'persona-a', name: '栞汐', body: '基础人格' });

    const proposal = store.proposeEvolution({ personaId: 'persona-a', proposedBody: '演化后的人格' });
    const applied = store.decideEvolution(proposal.id, 'allowed-once');
    expect(applied.status).toBe('approved');
    expect(store.get('persona-a')?.body).toBe('演化后的人格');

    // 同一条审批结果不得当作长期令牌复用：只能生效一次。
    expect(() => store.decideEvolution(proposal.id, 'allowed-once')).toThrow();
    expect(store.get('persona-a')?.body).toBe('演化后的人格');
    expect(store.get('persona-a')?.revision).toBe(2);
  });

  it('PRIV-03: 人格演化在 rejected/cancelled/unavailable 下保持正文与 revision 不变', () => {
    db = openLedgerDb();
    const store = createPersonaStore(db);
    store.create({ id: 'persona-a', name: '栞汐', body: '基础人格' });

    for (const outcome of ['rejected', 'cancelled', 'unavailable'] as const) {
      const proposal = store.proposeEvolution({
        personaId: 'persona-a',
        proposedBody: `不应生效：${outcome}`,
      });
      const decided = store.decideEvolution(proposal.id, outcome);
      expect(decided.status).not.toBe('approved');
      expect(decided.approvalAction).toBe(outcome);
      expect(store.get('persona-a')?.body).toBe('基础人格');
      expect(store.get('persona-a')?.revision).toBe(1);
    }
  });
});
