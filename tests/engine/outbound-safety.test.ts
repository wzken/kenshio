import { describe, expect, it } from 'vitest';
import type { OutboundMessage } from '../../src/runtime/platform-contracts.ts';
import {
  maskBlockedWords,
  outboundTextOf,
  replaceOutboundContent,
  replacementForBlockedOutbound,
  reviewOutboundContent,
  reviewOutboundText,
} from '../../src/engine/outbound-safety.ts';

const policy = {
  blockedWords: ['internal'],
  replyText: 'that internal text is blocked',
};

describe('outbound safety review', () => {
  it('collects every user-visible text field, including nested forwards', () => {
    const content: OutboundMessage = {
      text: 'headline',
      segments: ['first segment', 'second segment'],
      jsonCards: ['{"card":"body"}'],
      shares: [{ url: 'https://example.com/share', title: 'share title', content: 'share body' }],
      forwardNodes: [{
        text: 'forward body',
        jsonCards: ['{"nested":"card"}'],
        shares: [{ url: 'https://example.com/nested', title: 'nested title' }],
      }],
    };

    expect(outboundTextOf(content)).toBe([
      'headline',
      'first segment',
      'second segment',
      '{"card":"body"}',
      'share title',
      'share body',
      'forward body',
      '{"nested":"card"}',
      'nested title',
    ].join('\n'));
  });

  it('masks blocked words case-insensitively and treats regex syntax literally', () => {
    expect(maskBlockedWords('interNAL and INTERNAL', [' internal '])).toBe('*** and ***');
    expect(maskBlockedWords('a+b and a+b', ['a+b', ''])).toBe('*** and ***');
  });

  it('prefers configured replacement text, falls back safely, and masks the replacement itself', () => {
    expect(replacementForBlockedOutbound('blocked internal reply', 'fallback', ['internal']))
      .toBe('blocked *** reply');
    expect(replacementForBlockedOutbound('', ' fallback ', ['fallback'])).toBe('***');
    expect(replacementForBlockedOutbound(undefined, undefined, [])).toBe('内容不合规，已拦截');
  });

  it('reviews plain text and replaces any hit with masked policy text', () => {
    expect(reviewOutboundText('ordinary reply', policy)).toEqual({
      text: 'ordinary reply',
      blocked: false,
    });
    expect(reviewOutboundText('contains INTERNAL data', policy)).toEqual({
      text: 'that *** text is blocked',
      blocked: true,
    });
    expect(reviewOutboundText('   ', policy)).toEqual({ text: '   ', blocked: false });
  });

  it('keeps clean rich content unchanged and reduces blocked rich content to a safe text reply', () => {
    const clean: OutboundMessage = {
      text: 'ordinary reply',
      segments: ['second bubble'],
      images: ['https://example.com/image.png'],
    };
    expect(reviewOutboundContent(clean, policy)).toEqual({
      content: clean,
      blocked: false,
    });

    const blocked: OutboundMessage = {
      text: 'safe prefix',
      segments: ['contains internal data'],
      segmentDelaysMs: [100],
      forward: true,
      forwardNodes: [{ text: 'forward body' }],
      jsonCards: ['{"card":"body"}'],
      shares: [{ url: 'https://example.com/share', content: 'share body' }],
      images: ['https://example.com/image.png'],
      videos: ['https://example.com/video.mp4'],
    };
    const reviewed = reviewOutboundContent(blocked, policy);

    expect(reviewed.blocked).toBe(true);
    expect(reviewed.content).toEqual({
      text: 'that *** text is blocked',
      images: ['https://example.com/image.png'],
      videos: ['https://example.com/video.mp4'],
    });
  });

  it('drops all rich text paths when replacing content', () => {
    const content: OutboundMessage = {
      text: 'replace me',
      segments: ['segment'],
      segmentDelaysMs: [50],
      forward: true,
      forwardNodes: [{ text: 'forward' }],
      jsonCards: ['card'],
      shares: [{ url: 'https://example.com', title: 'title' }],
      images: ['image'],
      deliverables: [{ path: '/tmp/report.md', kind: 'markdown' }],
    };

    expect(replaceOutboundContent(content, 'safe')).toEqual({
      text: 'safe',
      images: ['image'],
      deliverables: [{ path: '/tmp/report.md', kind: 'markdown' }],
    });
  });
});
