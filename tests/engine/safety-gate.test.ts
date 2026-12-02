import { describe, expect, it } from 'vitest';
import type { UnifiedImpulse } from '../../src/contracts.ts';
import { evaluateSafetyGate } from '../../src/engine/nodes/safety-gate.ts';

const config = { blockedWords: ['敏感词', 'badword'], replyText: '已拦截' };

function impulse(overrides: Partial<UnifiedImpulse> = {}): UnifiedImpulse {
  return {
    id: 'p14-safety',
    kind: 'message',
    scopeKey: 'qq:group:100' as UnifiedImpulse['scopeKey'],
    chatType: 'group',
    network: 'qq',
    senderId: 'u1',
    text: '正常正文',
    isAtBot: true,
    isReplyToBot: false,
    receivedAt: 1_000,
    ...overrides,
  };
}

describe('P1.4 SafetyGate scans quoted and enriched text', () => {
  it('blocks forbidden content in quoted text', () => {
    const decision = evaluateSafetyGate({
      impulse: impulse({ quoted: { senderName: 'Alice', text: '这里藏着敏感词' } }),
      config,
    });
    expect(decision).toMatchObject({ allowed: false, reason: 'sensitive_word' });
  });

  it('blocks forbidden content in enriched text', () => {
    const decision = evaluateSafetyGate({
      impulse: impulse({ enrichedText: '[语音转写] BADWORD' }),
      config,
    });
    expect(decision).toMatchObject({ allowed: false, reason: 'sensitive_word' });
  });

  it('allows clean text across all three fields', () => {
    expect(
      evaluateSafetyGate({
        impulse: impulse({ quoted: { text: '引用正常' }, enrichedText: '图片描述正常' }),
        config,
      }),
    ).toMatchObject({ allowed: true, silent: false });
  });
});
