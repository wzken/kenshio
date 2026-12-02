import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../src/contracts.ts';
import {
  isContextOverflowError,
  pruneContextForLlm,
  spillToolOutput,
} from '../../src/engine/tool-spill.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-spill-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('tool spill', () => {
  it('超长输出落盘并内联保留首 60% + 尾 40%', () => {
    const dataDir = makeTempDir();
    const head = 'H'.repeat(600);
    const middle = 'M'.repeat(5000);
    const tail = 'T'.repeat(400);
    const text = `${head}${middle}${tail}`;

    const inline = spillToolOutput(text, {
      dataDir,
      turnId: '../turn/one',
      callId: 'a/b',
      maxChars: 1000,
    });

    expect(inline.startsWith(head)).toBe(true);
    expect(inline.endsWith(tail)).toBe(true);
    expect(inline).toContain('省略');
    expect(inline).toContain('data/cache/tool-spill/');
    expect(inline).toContain('turn_one-a_b.txt');

    const spillDir = path.join(dataDir, 'cache', 'tool-spill');
    const files = fs.readdirSync(spillDir);
    expect(files).toEqual(['turn_one-a_b.txt']);
    expect(fs.readFileSync(path.join(spillDir, files[0]!), 'utf8')).toBe(text);
  });

  it('写盘失败时安全降级，不泄露路径', () => {
    const root = makeTempDir();
    const blocked = path.join(root, 'not-a-directory');
    fs.writeFileSync(blocked, 'x');
    const text = `${'A'.repeat(700)}${'B'.repeat(700)}`;

    const inline = spillToolOutput(text, {
      dataDir: blocked,
      turnId: 'turn',
      callId: 'call',
      maxChars: 800,
    });

    expect(inline.startsWith('A'.repeat(480))).toBe(true);
    expect(inline.endsWith('B'.repeat(320))).toBe(true);
    expect(inline).toContain('完整内容暂不可用');
    expect(inline).not.toContain(blocked);
    expect(inline).not.toContain('data/cache/tool-spill');
  });

  it('低于阈值原样返回', () => {
    expect(spillToolOutput('short', { turnId: 't', callId: 'c', maxChars: 10 })).toBe('short');
  });
});

describe('single-turn zero-cost pruner', () => {
  it('卸载历史图片并从旧到新压缩历史工具输出，最新一轮保持完整', () => {
    const oldTool = 'X'.repeat(2000);
    const latestTool = 'Y'.repeat(2000);
    const messages: ChatMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'old' },
          { type: 'image', path: '/old.png' },
        ],
      },
      { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'lookup', args: {} }] },
      { role: 'tool', toolCallId: 't1', name: 'lookup', content: oldTool },
      {
        role: 'user',
        content: [
          { type: 'image', path: '/new.png' },
          { type: 'text', text: 'new' },
        ],
      },
      { role: 'assistant', content: '', toolCalls: [{ id: 't2', name: 'lookup', args: {} }] },
      { role: 'tool', toolCallId: 't2', name: 'lookup', content: latestTool },
    ];

    const result = pruneContextForLlm({
      messages,
      contextWindow: 100,
      reservedTokens: 0,
      force: true,
    });

    expect(result.prunedImages).toBe(1);
    expect(result.prunedToolMessages).toBe(1);

    const oldUser = result.messages[0]!.content;
    expect(Array.isArray(oldUser)).toBe(true);
    expect(oldUser).toEqual([
      { type: 'text', text: 'old' },
      { type: 'text', text: '[历史图片已卸载: /old.png]' },
    ]);

    const newUser = result.messages[3]!.content;
    expect(Array.isArray(newUser)).toBe(true);
    expect((newUser as Array<{ type: string; path?: string }>)[0]).toEqual({
      type: 'image',
      path: '/new.png',
    });

    const compressed = String(result.messages[2]!.content);
    expect(compressed.startsWith('X'.repeat(600))).toBe(true);
    expect(compressed.endsWith('X'.repeat(400))).toBe(true);
    expect(compressed).toContain('历史工具输出已压缩');
    expect(result.messages[5]!.content).toBe(latestTool);

    expect(result.initialTokens).toBeGreaterThan(result.estimatedTokens);
  });

  it('未超阈值时不做任何裁剪', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: [{ type: 'image', path: '/old.png' }] },
      { role: 'user', content: 'new' },
    ];
    const result = pruneContextForLlm({
      messages,
      contextWindow: 128_000,
      reservedTokens: 0,
    });
    expect(result.prunedImages).toBe(0);
    expect(result.prunedToolMessages).toBe(0);
    expect(result.messages[0]!.content).toEqual([{ type: 'image', path: '/old.png' }]);
  });
});

describe('context overflow detection', () => {
  it('识别 CONTEXT_OVERFLOW code 与可识别的 400 overflow', () => {
    expect(isContextOverflowError({ code: 'CONTEXT_OVERFLOW' })).toBe(true);
    expect(isContextOverflowError({
      status: 400,
      body: '{"error":{"code":"context_length_exceeded"}}',
    })).toBe(true);
    expect(isContextOverflowError({
      status: 400,
      message: 'prompt is too long: 200000 tokens',
    })).toBe(true);
  });

  it('非 400/413 或无关错误不误判', () => {
    expect(isContextOverflowError({
      status: 500,
      body: 'maximum context length exceeded',
    })).toBe(false);
    expect(isContextOverflowError({ status: 400, body: 'invalid api key' })).toBe(false);
    expect(isContextOverflowError(new Error('boom'))).toBe(false);
  });
});
