import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MediaAsset, MediaPutInput, UnifiedMessageEvent } from '../../src/contracts.ts';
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
  const tools: Array<Record<string, unknown> & { execute: (args: Record<string, unknown>, call: { event?: UnifiedMessageEvent }) => unknown }> = [];
  const puts: MediaPutInput[] = [];
  const asset: MediaAsset = {
    sha256: 'a'.repeat(64),
    ext: 'png',
    mime: 'image/png',
    kind: 'image',
    bytes: png().byteLength,
    role: 'meme',
    scopeKey: 'global' as never,
    visibility: 'public',
    reviewStatus: 'approved',
    moodTags: [],
    createdAt: Date.now(),
  };
  const media = {
    async put(input: MediaPutInput) {
      puts.push(input);
      return { ...asset, scopeKey: input.scopeKey, visibility: input.visibility, role: input.role ?? 'meme' };
    },
    setRole: () => asset,
    review: () => asset,
  };
  const ctx = {
    get: (name: string) => (name === 'media' ? media : undefined),
    pipeline: {
      registerTool(spec: Record<string, unknown>) {
        tools.push(spec as never);
        return () => {};
      },
    },
  };
  registerMemeCommand(ctx as never, { dataDir });
  return { tools, puts, imagePath, dataDir };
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
      expect(tool.scope).toBe('all');
    }
  });

  it('群图默认入公共库并带情绪标签', async () => {
    const { tools, puts, imagePath } = setup();
    const reply = await tools[0]!.execute({ _raw: '开心 猫猫' }, { event: event('group', imagePath) });
    expect(String(reply)).toContain('公共表情库');
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      role: 'meme',
      scopeKey: 'global',
      visibility: 'public',
      reviewApproved: true,
      moodTags: ['开心', '猫猫'],
    });
  });

  it('私聊默认保持私聊可见，显式「公共」才进公共库', async () => {
    const { tools, puts, imagePath } = setup();
    await tools[0]!.execute({ _raw: '摸鱼' }, { event: event('private', imagePath) });
    expect(puts[0]).toMatchObject({ scopeKey: 'qq:private:100', visibility: 'private', moodTags: ['摸鱼'] });

    await tools[0]!.execute({ _raw: '公共 摸鱼' }, { event: event('private', imagePath) });
    expect(puts[1]).toMatchObject({ scopeKey: 'global', visibility: 'public', moodTags: ['摸鱼'] });
  });

  it('没有引用图片时给出明确用法', async () => {
    const { tools, puts } = setup();
    const noQuote = event('group', '');
    delete noQuote.quoted;
    const reply = await tools[0]!.execute({}, { event: noQuote });
    expect(String(reply)).toContain('/偷图');
    expect(puts).toHaveLength(0);
  });
});
