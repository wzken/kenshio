import { describe, expect, it } from 'vitest';
import type { UnifiedImpulse } from '../../src/contracts.ts';
import { evaluateWakeGate } from '../../src/engine/nodes/wake-gate.ts';

function impulse(overrides: Partial<UnifiedImpulse>): UnifiedImpulse {
  return {
    id: 'impulse-1',
    kind: 'message',
    scopeKey: 'qq:group:100',
    chatType: 'group',
    network: 'qq',
    senderId: '20002',
    text: '[QQ事件:撤回] 撤回了一条消息',
    receivedAt: 1_000,
    ...overrides,
  };
}

describe('wake gate observeOnly', () => {
  it('routes observe-only impulses to observe_branch even in private chats', () => {
    expect(
      evaluateWakeGate({
        impulse: impulse({ chatType: 'private', scopeKey: 'qq:private:20002', observeOnly: true }),
        config: {},
      }),
    ).toMatchObject({ route: 'observe', reason: 'explicit_observe', observed: true });
  });

  it('does not change ordinary private-message wake behavior', () => {
    expect(
      evaluateWakeGate({
        impulse: impulse({ chatType: 'private', scopeKey: 'qq:private:20002' }),
        config: {},
      }),
    ).toMatchObject({ route: 'chat', reason: 'private_addressed' });
  });
});
