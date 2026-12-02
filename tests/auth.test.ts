import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, type UnifiedMessageEvent } from '../src/contracts.ts';
import * as authPlugin from '../src/plugins/auth.ts';

function makeEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'group:10001',
    groupId: '10001',
    senderId: '20001',
    senderName: 'Member',
    senderRole: 'member',
    isAtBot: true,
    isReplyToBot: false,
    text: '/reboot',
    reply: async () => {},
    ...overrides,
  };
}

describe('auth plugin (Bot admin whitelist)', () => {
  const tempDirs: string[] = [];

  function makeTempAdminsFile(content?: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-auth-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'admins.json');
    if (content !== undefined) {
      fs.writeFileSync(file, content, 'utf8');
    }
    return file;
  }

  afterEach(() => {
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('grants admin strictly to listed { platform, uid } entries', async () => {
    const adminsPath = makeTempAdminsFile(
      JSON.stringify([
        { platform: 'onebot', uid: '99999' },
        { platform: 'webchat', uid: 'web-admin' },
      ]),
    );
    const ctx = new Context();
    await ctx.plugin(authPlugin, { adminsPath });

    expect(ctx.auth.isAdmin(makeEvent({ platform: 'onebot', senderId: '99999' }))).toBe(true);
    expect(ctx.auth.isAdmin(makeEvent({ platform: 'webchat', senderId: 'web-admin' }))).toBe(true);
    expect(ctx.auth.isAdmin(makeEvent({ platform: 'onebot', senderId: '12345' }))).toBe(false);

    await ctx.root.fiber.dispose();
  });

  it('NEVER grants Bot admin privilege to group owner or group admin not in admins.json', async () => {
    const adminsPath = makeTempAdminsFile(JSON.stringify([{ platform: 'onebot', uid: '99999' }]));
    const ctx = new Context();
    await ctx.plugin(authPlugin, { adminsPath });

    expect(
      ctx.auth.isAdmin(makeEvent({ senderId: '77777', senderRole: 'owner', chatType: 'group' })),
    ).toBe(false);
    expect(
      ctx.auth.isAdmin(makeEvent({ senderId: '88888', senderRole: 'admin', chatType: 'group' })),
    ).toBe(false);

    await ctx.root.fiber.dispose();
  });

  it('isolates admin identities by platform', async () => {
    const adminsPath = makeTempAdminsFile(JSON.stringify([{ platform: 'webchat', uid: '99999' }]));
    const ctx = new Context();
    await ctx.plugin(authPlugin, { adminsPath });

    expect(ctx.auth.isAdmin(makeEvent({ platform: 'onebot', senderId: '99999' }))).toBe(false);
    expect(ctx.auth.isAdmin(makeEvent({ platform: 'webchat', senderId: '99999' }))).toBe(true);

    await ctx.root.fiber.dispose();
  });

  it('fails closed when admins.json is missing or invalid JSON', async () => {
    const missingPath = makeTempAdminsFile();
    const ctx1 = new Context();
    await ctx1.plugin(authPlugin, { adminsPath: missingPath });
    expect(ctx1.auth.isAdmin(makeEvent({ senderRole: 'owner' }))).toBe(false);
    await ctx1.root.fiber.dispose();

    const corruptPath = makeTempAdminsFile('{not valid json');
    const ctx2 = new Context();
    await ctx2.plugin(authPlugin, { adminsPath: corruptPath });
    expect(ctx2.auth.isAdmin(makeEvent({ senderRole: 'owner' }))).toBe(false);
    await ctx2.root.fiber.dispose();
  });

  it('refreshes cache on same-millisecond atomic rename (inode change) and size change (P2)', async () => {
    const adminsPath = makeTempAdminsFile(JSON.stringify([{ platform: 'onebot', uid: '11111' }]));
    const ctx = new Context();
    await ctx.plugin(authPlugin, { adminsPath });

    expect(ctx.auth.isAdmin(makeEvent({ senderId: '11111' }))).toBe(true);
    expect(ctx.auth.isAdmin(makeEvent({ senderId: '22222' }))).toBe(false);

    // Atomic rename with identical mtime AND identical byte length (changes inode)
    const origStat = fs.statSync(adminsPath);
    const tmpPath = `${adminsPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify([{ platform: 'onebot', uid: '22222' }]), 'utf8');
    fs.utimesSync(tmpPath, origStat.atime, origStat.mtime);
    fs.renameSync(tmpPath, adminsPath);

    expect(ctx.auth.isAdmin(makeEvent({ senderId: '11111' }))).toBe(false);
    expect(ctx.auth.isAdmin(makeEvent({ senderId: '22222' }))).toBe(true);

    // In-place overwrite with identical mtime but different byte size
    const stat2 = fs.statSync(adminsPath);
    fs.writeFileSync(
      adminsPath,
      JSON.stringify([
        { platform: 'onebot', uid: '22222' },
        { platform: 'onebot', uid: '33333' },
      ]),
      'utf8',
    );
    fs.utimesSync(adminsPath, stat2.atime, stat2.mtime);

    expect(ctx.auth.isAdmin(makeEvent({ senderId: '33333' }))).toBe(true);
    await ctx.root.fiber.dispose();
  });
});
