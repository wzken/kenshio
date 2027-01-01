import { describe, expect, it } from 'vitest';
import type { UnifiedImpulse } from '../../src/contracts.ts';
import { evaluateWakeGate } from '../../src/engine/nodes/wake-gate.ts';

/**
 * PROACT-04：群聊以配置前缀唤醒，未命中时旁听。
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
  it('only infers a persona name from a direct call; explicit keywords retain substring matching', () => {
    const wake = (personaName: string, text: string) => evaluateWakeGate({ impulse: impulse(text), config: { personaName } }).route;
    for (const text of ['小舟', '小舟，看看这个', '小舟在吗', '小舟今天好安静']) expect(wake('小舟', text)).toBe('chat');
    for (const text of ['看到小舟了', '小舟漂流记', '小舟上的人']) expect(wake('小舟', text)).toBe('observe');
    for (const [name, text] of [['天气', '天气怎么样'], ['今天', '今天，吃什么'], ['我', '我，来吧'],
      ['123', '123'], ['Rust', 'RustVision'], ['哈哈', '哈哈！']] as const) expect(wake(name, text)).toBe('observe');
    expect(wake('舟', '舟，在吗')).toBe('chat');
    expect(wake('Nova', 'NOVA, hello')).toBe('chat');
    const config = { personaName: '小舟', wakeWords: ['舟舟'] };
    expect(evaluateWakeGate({ impulse: impulse('小舟在吗'), config }).route).toBe('observe');
    expect(evaluateWakeGate({ impulse: impulse('可以问舟舟吗'), config }).reason).toBe('wake_word');
  });

  it('只在消息开头匹配唤醒词，并返回去掉唤醒词的正文', () => {
    const config = { wakePrefixes: ['栞汐', 'Kenshio'] };
    expect(evaluateWakeGate({ impulse: impulse('栞汐今天好安静'), config, state: {} })).toMatchObject({
      route: 'chat',
      reason: 'chat_wake_prefix',
      strippedText: '今天好安静',
    });
    expect(evaluateWakeGate({ impulse: impulse('今天栞汐好安静'), config, state: {} })).toMatchObject({
      route: 'observe',
    });
  });

  it('@Bot / 回复 Bot / 私聊的既有优先级不被唤醒词破坏', () => {
    const config = { wakePrefixes: ['栞汐'] };
    expect(evaluateWakeGate({ impulse: impulse('随便聊聊', { isAtBot: true }), config, state: {} }).reason).toBe('at_bot');
    expect(evaluateWakeGate({ impulse: impulse('随便聊聊', { isReplyToBot: true }), config, state: {} }).reason).toBe('reply_to_bot');
    expect(
      evaluateWakeGate({ impulse: impulse('在吗', { chatType: 'private', scopeKey: 'qq:private:u1' as never }), config, state: {} }).reason,
    ).toBe('private_addressed');
  });
});
