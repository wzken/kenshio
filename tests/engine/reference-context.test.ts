import { describe, expect, it, vi } from 'vitest';
import type { PlatformManager, ResolvedForwardNode } from '../../src/contracts.ts';
import {
  DEFAULT_REFERENCE_LIMITS,
  expandMessageReferences,
} from '../../src/engine/reference-context.ts';

function platformWith(overrides: {
  reply?: (id: string) => Promise<unknown>;
  forward?: (id: string) => Promise<readonly ResolvedForwardNode[] | undefined>;
}): PlatformManager {
  return {
    resolveReplyMessage: vi.fn(async (_adapterId: string, id: string) => (overrides.reply ?? (async () => undefined))(id)),
    resolveForwardMessage: vi.fn(async (_adapterId: string, id: string) => (overrides.forward ?? (async () => undefined))(id)),
  } as unknown as PlatformManager;
}

function multimsgCard(): string {
  return JSON.stringify({
    app: 'com.tencent.multimsg',
    prompt: '[聊天记录] <qq_message_id value="111"/>',
    meta: {
      detail_1: {
        title: '<qq_verified_components types="dice" count="1"/>聊天记录',
        summary: '三条<qq_message_id value="222"/>消息',
        count: 3,
      },
    },
  });
}

function cqJson(card: string): string {
  return `[CQ:json,data=${
    card
      .replace(/&/g, '&amp;')
      .replace(/\[/g, '&#91;')
      .replace(/\]/g, '&#93;')
      .replace(/,/g, '&#44;')
  }]`;
}

describe('v2.1.1 reference-context expansion guards', () => {
  it('exposes the AstrBot-aligned defaults and gates failure warnings', async () => {
    expect(DEFAULT_REFERENCE_LIMITS).toMatchObject({
      maxChainDepth: 4,
      maxForwardDepth: 6,
      maxForwardNodes: 32,
      maxImages: 20,
      warnOnActionFailure: false,
    });

    const platform = platformWith({ reply: async () => { throw new Error('get_msg 500'); } });
    const log = { warn: vi.fn() };
    await expandMessageReferences({ platform, adapterId: 'onebot', replyToId: 'bad', log });
    expect(log.warn).not.toHaveBeenCalled();

    await expandMessageReferences({
      platform,
      adapterId: 'onebot',
      replyToId: 'bad',
      log,
      limits: { warnOnActionFailure: true },
    });
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it('does nothing when there is no reply/forward ID (zero network)', async () => {
    const platform = platformWith({});
    const text = await expandMessageReferences({ platform, adapterId: 'onebot' });
    expect(text).toEqual({ text: '', images: [] });
    expect(platform.resolveReplyMessage).not.toHaveBeenCalled();
    expect(platform.resolveForwardMessage).not.toHaveBeenCalled();
  });

  it('formats reply text/images and degrades unavailable replies', async () => {
    const reply = platformWith({
      reply: async () => ({ messageId: 'm1', senderName: 'Alice', text: '引用原文', images: ['https://img/1.png'], flags: ['语音'] }),
    });
    const text = await expandMessageReferences({ platform: reply, adapterId: 'onebot', replyToId: 'm1' });
    expect(text.text).toContain('[引用消息] Alice：引用原文 [图片×1] [语音]');
    expect(text.images).toEqual(['https://img/1.png']);

    const missing = platformWith({});
    const missingResult = await expandMessageReferences({
      platform: missing,
      adapterId: 'onebot',
      replyToId: 'expired',
    });
    expect(missingResult.text).toContain('[引用消息不可用]');

    const failure = platformWith({ reply: async () => { throw new Error('get_msg 500'); } });
    const failureResult = await expandMessageReferences({
      platform: failure,
      adapterId: 'onebot',
      replyToId: 'bad',
    });
    expect(failureResult.text).toContain('[引用消息不可用]');
  });

  it('honors maxForwardDepth=2, visited IDs and nested forward expansion', async () => {
    const calls: string[] = [];
    const platform = platformWith({
      forward: async (id) => {
        calls.push(id);
        if (id === 'f1') return [{ senderName: 'A', text: '一层', forwardId: 'f2' }];
        if (id === 'f2') return [{ senderName: 'B', text: '二层', forwardId: 'f3' }];
        return [{ senderName: 'C', text: '三层' }];
      },
    });
    const text = await expandMessageReferences({
      platform,
      adapterId: 'onebot',
      forwardIds: ['f1'],
      limits: { maxForwardDepth: 2 },
    });
    expect(calls).toEqual(['f1', 'f2']);
    expect(text.text).toContain('A：一层');
    expect(text.text).toContain('B：二层');
    expect(text.text).toContain('[更深层合并转发已省略]');
    expect(text.text).not.toContain('C：三层');
  });

  it('truncates cycles and caps node count', async () => {
    const cycle = platformWith({
      forward: async (id) => (id === 'loop' ? [{ senderName: 'A', text: '循环', forwardId: 'loop' }] : []),
    });
    const cycleText = await expandMessageReferences({ platform: cycle, adapterId: 'onebot', forwardIds: ['loop'] });
    expect(cycleText.text).toContain('[循环合并转发已省略]');

    const many = platformWith({
      forward: async () => Array.from({ length: 5 }, (_, index) => ({ senderName: `U${index + 1}`, text: `节点${index + 1}` })),
    });
    const manyText = await expandMessageReferences({
      platform: many,
      adapterId: 'onebot',
      forwardIds: ['many'],
      limits: { maxForwardNodes: 3 },
    });
    expect(manyText.text).toContain('U3：节点3');
    expect(manyText.text).not.toContain('U4：节点4');
    expect(manyText.text).toContain('节点数已达上限');
  });

  it('hard-caps total chars at 4000 and marks truncation', async () => {
    const platform = platformWith({
      reply: async () => ({ messageId: 'm1', senderName: 'Long', text: '字'.repeat(5000) }),
    });
    const text = await expandMessageReferences({ platform, adapterId: 'onebot', replyToId: 'm1' });
    expect(text.text.length).toBeLessThanOrEqual(4000);
    expect(text.text).toContain('[...内容过长已截断]');
  });

  it('degrades expired forward and per-fetch timeout without throwing', async () => {
    const expired = platformWith({ forward: async () => undefined });
    const expiredResult = await expandMessageReferences({
      platform: expired,
      adapterId: 'onebot',
      forwardIds: ['gone'],
    });
    expect(expiredResult.text).toContain('[合并转发内容已过期或拉取失败]');

    const hanging = platformWith({ reply: () => new Promise(() => {}) });
    const text = await expandMessageReferences({
      platform: hanging,
      adapterId: 'onebot',
      replyToId: 'hang',
      limits: { perFetchTimeoutMs: 15, overallTimeoutMs: 40 },
    });
    expect(text.text).toContain('[引用消息不可用]');
  });

  it('uses the configured image cap and resolves a single non-http reference through get_image', async () => {
    const getImage = vi.fn(async () => ({ data: { url: 'https://img.example/resolved.png' } }));
    const platform = {
      resolveReplyMessage: vi.fn(async () => ({
        messageId: 'm1',
        senderName: 'Alice',
        text: '看图',
        images: ['file-a.png', 'https://img.example/2.png', 'https://img.example/3.png', 'https://img.example/4.png'],
      })),
      resolveForwardMessage: vi.fn(),
      callRawAction: getImage,
    } as unknown as PlatformManager;

    const result = await expandMessageReferences({ platform, adapterId: 'onebot', replyToId: 'm1' });
    expect(getImage).toHaveBeenCalledTimes(1);
    expect(getImage).toHaveBeenCalledWith(
      'onebot',
      'get_image',
      { file: 'file-a.png' },
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    expect(result.images).toEqual([
      'https://img.example/2.png',
      'https://img.example/3.png',
      'https://img.example/4.png',
      'https://img.example/resolved.png',
    ]);
  });

  it('degrades get_forward_msg failure to a sanitized com.tencent.multimsg card summary', async () => {
    const platform = platformWith({});
    const result = await expandMessageReferences({
      platform,
      adapterId: 'onebot',
      forwardIds: ['missing'],
      raw: {
        message: [{
          type: 'json',
          data: { data: multimsgCard() },
        }],
      },
    });
    expect(result.text).toContain('[合并转发] 聊天记录 | 三条消息 | 3 条');
    expect(result.text).not.toContain('qq_verified_components');
    expect(result.text).not.toContain('qq_message_id');
    expect(result.text).not.toContain('value="111"');
    expect(result.text).not.toContain('value="222"');
  });

  it('parses com.tencent.multimsg from a CQ:json string', async () => {
    const platform = platformWith({});
    const result = await expandMessageReferences({
      platform,
      adapterId: 'onebot',
      forwardIds: ['missing'],
      raw: cqJson(multimsgCard()),
    });
    expect(result.text).toContain('[合并转发] 聊天记录 | 三条消息 | 3 条');
    expect(result.text).not.toContain('qq_verified_components');
    expect(result.text).not.toContain('qq_message_id');
    expect(result.text).not.toContain('value="111"');
    expect(result.text).not.toContain('value="222"');
  });
});
