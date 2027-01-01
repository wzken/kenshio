import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaAsset, MediaPutInput, ToolCallContext, UnifiedMessageEvent } from '../../src/contracts.ts';
import { registerMemeCommand } from '../../src/engine/meme-command.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function png(): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
}

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-meme-'));
  dirs.push(dataDir);
  const imagePath = path.join(dataDir, 'quoted.png');
  fs.writeFileSync(imagePath, png());
  const tools: Array<Record<string, unknown> & { execute: (args: Record<string, unknown>, call: ToolCallContext) => unknown }> = [];
  const puts: MediaPutInput[] = [];
  const asset: MediaAsset = {
    sha256: 'a'.repeat(64),
    ext: 'png',
    mime: 'image/png',
    kind: 'image',
    bytes: png().byteLength,
    role: 'meme',
    scopeKey: 'qq:group:100',
    visibility: 'group_shared',
    reviewStatus: 'approved',
    moodTags: [],
    createdAt: Date.now(),
  };
  let stored = asset;
  const media = {
    async put(input: MediaPutInput) {
      puts.push(input);
      stored = { ...asset, scopeKey: input.scopeKey, visibility: input.visibility, role: input.role ?? 'meme', moodTags: [...(input.moodTags ?? [])] };
      return stored;
    },
    get: vi.fn(() => stored),
    setRole: vi.fn(() => stored),
    review: vi.fn(() => stored),
  };
  const isAdmin = vi.fn(({ senderId }: { senderId: string }) => senderId === 'admin');
  const ctx = {
    get: (name: string) => (name === 'media' ? media : name === 'auth' ? { isAdmin } : undefined),
    pipeline: {
      registerTool(spec: Record<string, unknown>) {
        tools.push(spec as never);
        return () => {};
      },
    },
  };
  registerMemeCommand(ctx as never, { dataDir });
  const run = (target: UnifiedMessageEvent, raw = '') => tools[0]!.execute({ _raw: raw }, { event: target, signal: new AbortController().signal });
  return { tools, puts, imagePath, dataDir, media, asset, isAdmin, run };
}

function event(chatType: 'group' | 'private', imagePath: string, text = '/偷图 开心 猫猫'): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType,
    sessionId: `${chatType}:100`,
    scopeKey: `qq:${chatType}:100` as never,
    senderId: 'admin',
    senderName: 'Admin',
    isAtBot: true,
    isReplyToBot: false,
    text,
    quoted: { images: [{ path: imagePath }] },
    reply: async () => {},
  };
}

describe('kernel /偷图 表情包指令', () => {
  it('注册 /偷图 与 /存表情，仅管理员可用', () => {
    const { tools } = setup();
    expect(tools.map((tool) => tool.slashCommand)).toEqual(['偷图', '存表情']);
    for (const tool of tools) {
      expect(tool.adminOnly).toBe(true);
      expect(tool.slashOnly).toBe(true);
      expect(tool.scope).toBe('all');
    }
  });

  it('群聊指令只在原群收藏，不复制引用正文，明确公开也要另行授权', async () => {
    const { run, puts, imagePath } = setup();
    const incoming = event('group', imagePath);
    incoming.quoted!.text = '群内昵称和聊天记录';
    const reply = await run(incoming, '开心 猫猫');
    expect(String(reply)).toContain('当前会话可见');
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      role: 'meme',
      scopeKey: 'qq:group:100',
      visibility: 'group_shared',
      reviewApproved: true,
      moodTags: ['开心', '猫猫'],
    });
    expect(puts[0]).not.toHaveProperty('caption');
    expect(String(await run(incoming, '公开 猫猫'))).toContain('控制台');
    expect(puts[1]).toMatchObject({ scopeKey: 'qq:group:100', visibility: 'group_shared', moodTags: ['猫猫'] });
  });

  it('私聊始终保持私聊可见，显式「公共」也不跨群', async () => {
    const { run, puts, imagePath } = setup();
    await run(event('private', imagePath), '摸鱼');
    expect(puts[0]).toMatchObject({ scopeKey: 'qq:private:100', visibility: 'private', moodTags: ['摸鱼'] });
    expect(String(await run(event('private', imagePath), '公共 摸鱼'))).toContain('未公开');
    expect(puts[1]).toMatchObject({ scopeKey: 'qq:private:100', visibility: 'private', moodTags: ['摸鱼'] });
  });

  it.each(['pending', 'rejected'] as const)('不能通过重复收藏覆盖 %s 审核决定', async reviewStatus => {
    const { run, media, asset, imagePath } = setup();
    media.get.mockReturnValueOnce({ ...asset, reviewStatus });
    expect(String(await run(event('group', imagePath), '公共 开心'))).toContain('未更改');
    expect(media.review).not.toHaveBeenCalled();
    expect(media.setRole).not.toHaveBeenCalled();
  });

  it('群角色、转发、不同会话或写入前失去授权均无权收藏', async () => {
    const { run, puts, isAdmin, imagePath } = setup();
    const incoming = event('group', imagePath);
    await run({ ...incoming, senderRole: 'owner', senderId: 'other' });
    await run({ ...incoming, scopeKey: 'qq:group:222' });
    await run({ ...incoming, forwarded: true });
    isAdmin.mockReturnValueOnce(true).mockReturnValue(false);
    await run(incoming);
    expect(puts).toHaveLength(0);
  });

  it('没有引用图片时给出明确用法', async () => {
    const { run, puts } = setup();
    const noQuote = event('group', '');
    delete noQuote.quoted;
    const reply = await run(noQuote);
    expect(String(reply)).toContain('/偷图');
    expect(puts).toHaveLength(0);
  });
});
