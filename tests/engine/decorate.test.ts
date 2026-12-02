import { describe, expect, it } from 'vitest';
import type { MediaAsset, ScopeKey } from '../../src/contracts.ts';
import { decorateReply } from '../../src/engine/nodes/decorate-effects.ts';

function meme(sha: string, role: MediaAsset['role'], reviewStatus: MediaAsset['reviewStatus']): MediaAsset {
  return {
    sha256: sha,
    ext: 'png',
    mime: 'image/png',
    kind: 'image',
    bytes: 10,
    role,
    scopeKey: 'qq:group:100' as ScopeKey,
    visibility: 'public',
    reviewStatus,
    moodTags: ['开心'],
    createdAt: 1,
  };
}

describe('DECOR-01 结果装饰管道', () => {
  it('DECOR-01: 150 字阈值与 regex 切分', () => {
    const content = `${'甲'.repeat(120)}。${'乙'.repeat(120)}。${'丙'.repeat(20)}。`;
    const decorated = decorateReply(content, {
      segmentThreshold: 150,
      splitMode: 'regex',
      splitRegex: '。',
    });
    expect(decorated.segments.length).toBeGreaterThanOrEqual(2);
    expect(decorated.segments.join('')).toContain('。');
    expect(decorated.forward).toBe(false);
  });

  it('DECOR-01: word 切分、cleanupRule、replyPrefix 与随机延迟', () => {
    const decorated = decorateReply('one two three four five six', {
      segmentThreshold: 10,
      splitMode: 'word',
      cleanupRule: 'two',
      replyPrefix: '[栞汐]',
      delayMode: 'random',
      delayRangeMs: [100, 200],
    }, { randomSeed: 7 });
    expect(decorated.segments.length).toBeGreaterThanOrEqual(2);
    expect(decorated.segments[0]).toMatch(/^\[栞汐\]/);
    expect(decorated.segments.join(' ')).not.toContain('two');
    expect(decorated.delaysMs).toHaveLength(decorated.segments.length);
    for (const delay of decorated.delaysMs) {
      expect(delay).toBeGreaterThanOrEqual(100);
      expect(delay).toBeLessThanOrEqual(200);
    }
  });

  it('DECOR-01: 仅首段保留引用与 @，后续段不重复', () => {
    const content = `${'一'.repeat(100)}。${'二'.repeat(100)}。${'三'.repeat(100)}。`;
    const decorated = decorateReply(
      content,
      { segmentThreshold: 120, splitMode: 'regex', splitRegex: '。' },
      { quote: '原消息', ats: ['u2'] },
    );
    expect(decorated.segments.length).toBeGreaterThan(1);
    expect(decorated.quote).toBe('原消息');
    expect(decorated.ats).toEqual(['u2']);
    expect(decorated.segments.slice(1).every((segment) => !segment.includes('@u2'))).toBe(true);
  });

  it('DECOR-01: 含图片/转发时不分段', () => {
    const content = '长文本'.repeat(120);
    const withImage = decorateReply(content, { segmentThreshold: 100 }, { hasImages: true });
    const withForward = decorateReply(content, { segmentThreshold: 100 }, { hasForward: true });
    expect(withImage.segments).toHaveLength(1);
    expect(withForward.segments).toHaveLength(1);
  });

  it('DECOR-01: 群聊 ≥1500 字自动转单节点合并转发', () => {
    const decorated = decorateReply(
      '转'.repeat(1600),
      { forwardThreshold: 1500, segmentThreshold: 150 },
      { chatType: 'group' },
    );
    expect(decorated.forward).toBe(true);
    expect(decorated.forwardNodes).toHaveLength(1);
    expect(decorated.forwardNodes?.[0]?.text?.length).toBe(1600);
  });

  it('DECOR-01: log 延迟模式随段号非递减', () => {
    const decorated = decorateReply(
      `${'一'.repeat(40)}。${'二'.repeat(40)}。${'三'.repeat(40)}。`,
      { segmentThreshold: 60, splitMode: 'regex', splitRegex: '。', delayMode: 'log' },
    );
    expect(decorated.delaysMs).toHaveLength(decorated.segments.length);
    for (let index = 1; index < decorated.delaysMs.length; index += 1) {
      expect(decorated.delaysMs[index]!).toBeGreaterThanOrEqual(decorated.delaysMs[index - 1]!);
    }
  });

  it('DECOR-01: 可选情绪配图只选 role=meme 且 approved', () => {
    const memes = [
      meme('a'.repeat(64), 'ephemeral', 'approved'),
      meme('b'.repeat(64), 'meme', 'pending'),
      meme('c'.repeat(64), 'meme', 'approved'),
    ];
    const decorated = decorateReply('开心地回复', { emotionImage: true }, { memes });
    expect(decorated.image?.sha256).toBe('c'.repeat(64));
    expect(decorated.image?.role).toBe('meme');
    expect(decorated.image?.reviewStatus).toBe('approved');
  });
});
