import { describe, expect, it } from 'vitest';
import type { UnifiedImpulse } from '../../src/contracts.ts';
import { evaluateWakeGate } from '../../src/engine/nodes/wake-gate.ts';

/**
 * PROACT-04：群聊唤醒词（叫 Bot 名字即回，无需 @）与未命中时旁听。
 */
const NOW = Date.now();

function impulse(text: string, overrides: Partial<UnifiedImpulse> = {}): UnifiedImpulse {
  return {
    id: 'imp-wake',
    kind: 'message',
    scopeKey: 'qq:group:100' as never,
    chatType: 'group',
    network: 'qq',
    senderId: 'u1',
    senderName: '群友A',
    text,
    isAtBot: false,
    isReplyToBot: false,
    receivedAt: NOW,
    ...overrides,
  } as UnifiedImpulse;
}

describe('PROACT-04 群聊唤醒词', () => {
  it('命中 wakeWords 时进入 chat，未命中保持 observe', () => {
    const config = { wakeWords: ['栞汐', 'Kenshio'] };
    expect(evaluateWakeGate({ impulse: impulse('栞汐今天好安静'), config, state: {} })).toMatchObject({
      route: 'chat',
      reason: 'wake_word',
    });
    expect(evaluateWakeGate({ impulse: impulse('今天好热啊'), config, state: {} })).toMatchObject({
      route: 'observe',
    });
  });

  it('@Bot / 回复 Bot / 私聊的既有优先级不被唤醒词破坏', () => {
    const config = { wakeWords: ['栞汐'] };
    expect(evaluateWakeGate({ impulse: impulse('随便聊聊', { isAtBot: true }), config, state: {} }).reason).toBe('at_bot');
    expect(evaluateWakeGate({ impulse: impulse('随便聊聊', { isReplyToBot: true }), config, state: {} }).reason).toBe('reply_to_bot');
    expect(
      evaluateWakeGate({ impulse: impulse('在吗', { chatType: 'private', scopeKey: 'qq:private:u1' as never }), config, state: {} }).reason,
    ).toBe('private_addressed');
  });
});
