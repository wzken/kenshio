import { describe, expect, it } from 'vitest';
import type { UnifiedMessageEvent } from '../../src/contracts.ts';
import { impulseFromEvent, networkOfPlatform, scopeKeyOf, sessionIdOfScope, viewerOf } from '../../src/engine/scope.ts';

function event(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'group:100',
    groupId: '100',
    senderId: 'u1',
    senderName: 'Alice',
    isAtBot: true,
    isReplyToBot: false,
    text: 'hi',
    reply: async () => {},
    ...overrides,
  };
}

describe('scopeKey 唯一派生点', () => {
  it('两段 sessionId 派生三段 scopeKey；三段 sessionId 原样透传', () => {
    expect(scopeKeyOf(event())).toBe('qq:group:100');
    expect(scopeKeyOf(event({ chatType: 'private', sessionId: 'private:u1' }))).toBe('qq:private:u1');
    expect(scopeKeyOf(event({ platform: 'telegram-work', chatType: 'private', sessionId: 'private:tenant:42' }))).toBe('telegram-work:private:tenant:42');
    expect(scopeKeyOf(event({ sessionId: 'qq:group:100' }))).toBe('qq:group:100');
    expect(scopeKeyOf(event({
      platform: 'webchat', chatType: 'private', sessionId: 'private:web-guest', senderId: 'web-guest',
    }))).toBe('web:private:web-guest');
  });

  it('显式 scopeKey 优先；网络由平台映射而非硬编码', () => {
    expect(scopeKeyOf(event({ scopeKey: 'qq:group:999' as never }))).toBe('qq:group:999');
    expect(networkOfPlatform('webchat')).toBe('web');
    expect(networkOfPlatform('onebot')).toBe('qq');
    expect(networkOfPlatform(undefined)).toBe('qq');
  });

  it('私聊 viewer 带 uid，群聊不带；sessionIdOfScope 反向可用', () => {
    expect(viewerOf(event({ chatType: 'private', sessionId: 'private:u1' })).uid).toBe('u1');
    expect(viewerOf(event()).uid).toBeUndefined();
    expect(sessionIdOfScope('qq:group:100' as never)).toBe('group:100');
    expect(sessionIdOfScope('web:private:u1' as never)).toBe('private:u1');
  });

  it('impulse 携带 scopeKey/富化位与 skipMemory', () => {
    const impulse = impulseFromEvent(event({ skipMemory: true, images: [{ url: 'https://x.test/a.png' }] }), 123);
    expect(impulse.scopeKey).toBe('qq:group:100');
    expect(impulse.chatType).toBe('group');
    expect(impulse.network).toBe('qq');
    expect(impulse.skipMemory).toBe(true);
    expect(impulse.receivedAt).toBe(123);
    expect(impulse.images?.[0]?.url).toBe('https://x.test/a.png');
  });
});
