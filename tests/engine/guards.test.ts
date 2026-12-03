import { describe, expect, it } from 'vitest';
import type { ScopeKey, UnifiedImpulse } from '../../src/contracts.ts';
import { evaluateWakeGate } from '../../src/engine/nodes/wake-gate.ts';
import { evaluateGovernanceGate } from '../../src/engine/nodes/governance-gate.ts';
import { evaluateSafetyGate } from '../../src/engine/nodes/safety-gate.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

function impulse(overrides: Partial<UnifiedImpulse> = {}): UnifiedImpulse {
  const scopeKey = (overrides.scopeKey ?? 'qq:group:100') as ScopeKey;
  const chatType = overrides.chatType ?? 'group';
  return {
    id: 'impulse-1',
    kind: 'message',
    scopeKey,
    chatType,
    network: 'qq',
    senderId: 'u1',
    senderName: 'U1',
    text: '你好',
    receivedAt: NOW,
    isAtBot: false,
    isReplyToBot: false,
    ...overrides,
  };
}

describe('GUARD-01 唤醒守卫', () => {
  it('checks the combined prefix before other chat triggers and retains the group allowlist and cooldown', () => {
    const config = { wakePrefixes: ['!'], chatWakePrefix: 'chat', cooldownMs: 60_000 };
    expect(evaluateWakeGate({ impulse: impulse({ text: '!chatbot', isReplyToBot: true }), config }))
      .toMatchObject({ route: 'observe', reason: 'chat_wake_prefix_required' });
    expect(evaluateWakeGate({ impulse: impulse({ text: '!chat' }), config }))
      .toMatchObject({ reason: 'empty_chat_wake_prefix' });
    const chat = impulse({ text: '@Bot !chat排队', isAtBot: true });
    expect(evaluateWakeGate({ impulse: chat, config }))
      .toMatchObject({ route: 'chat', reason: 'chat_wake_prefix', strippedText: '排队' });
    expect(evaluateWakeGate({ impulse: chat, config: { ...config, groupWhitelist: ['200'] } }))
      .toMatchObject({ route: 'ignore', reason: 'group_not_whitelisted' });
    expect(evaluateWakeGate({ impulse: chat, config, state: { lastWakeAt: NOW - 1000 } }))
      .toMatchObject({ route: 'wait', reason: 'cooldown', strippedText: '排队' });
    expect(evaluateWakeGate({ impulse: impulse({ kind: 'scheduled' }), config }))
      .toMatchObject({ route: 'chat', reason: 'pulse_bypass_wake' });
  });
  it('GUARD-01: 私聊前缀门控、群黑白名单与冷却', () => {
    const privateImpulse = impulse({ chatType: 'private', scopeKey: 'qq:private:u1' as ScopeKey });
    expect(
      evaluateWakeGate({
        impulse: privateImpulse,
        config: { privatePrefixes: ['栞汐'] },
      }).route,
    ).toBe('ignore');
    expect(
      evaluateWakeGate({
        impulse: { ...privateImpulse, text: '栞汐 在吗' },
        config: { privatePrefixes: ['栞汐'] },
      }).route,
    ).toBe('chat');

    expect(
      evaluateWakeGate({
        impulse: impulse({ scopeKey: 'qq:group:200' as ScopeKey, isAtBot: true }),
        config: { groupBlacklist: ['200'] },
      }).route,
    ).toBe('ignore');
    expect(
      evaluateWakeGate({
        impulse: impulse({ scopeKey: 'qq:group:200' as ScopeKey, isAtBot: true }),
        config: { groupWhitelist: ['100'] },
      }).route,
    ).toBe('ignore');

    const cooldown = evaluateWakeGate({
      impulse: impulse({ isAtBot: true }),
      config: { cooldownMs: 60_000 },
      state: { lastWakeAt: NOW - 30_000 },
    });
    expect(cooldown.route).toBe('wait');
    expect(cooldown.waitMs).toBe(30_000);
  });

  it('GUARD-01: 忽略 @全体成员', () => {
    expect(
      evaluateWakeGate({
        impulse: impulse({ text: '@全体成员 开会', mentionsAll: true, isAtBot: true }),
        config: {},
      }).route,
    ).toBe('ignore');
  });

  it('GUARD-01: 45s 同人连聊窗口继续会话，其他发送者转旁听', () => {
    const continueChat = evaluateWakeGate({
      impulse: impulse({ text: '接着刚才的话题' }),
      config: { sameSenderWindowMs: 45_000 },
      state: { lastSenderId: 'u1', lastSenderAt: NOW - 30_000, lastWakeAt: NOW - 30_000 },
    });
    expect(continueChat.route).toBe('chat');
    expect(continueChat.reason).toContain('same_sender');

    const observe = evaluateWakeGate({
      impulse: impulse({ text: '另一个人插话', senderId: 'u2' }),
      config: { sameSenderWindowMs: 45_000 },
      state: { lastSenderId: 'u1', lastSenderAt: NOW - 30_000, lastWakeAt: NOW - 30_000 },
    });
    expect(observe.route).toBe('observe');
    expect(observe.observed).toBe(true);
  });

  it('GUARD-01: 空 @Bot 进入 60s waitSession', () => {
    const empty = evaluateWakeGate({
      impulse: impulse({ text: '@bot-1', isAtBot: true }),
      config: { botUid: 'bot-1', emptyAtWaitMs: 60_000 },
    });
    expect(empty.route).toBe('wait');
    expect(empty.waitMs).toBe(60_000);
  });

  it('GUARD-01: 未唤醒群旁听走 ObserveBranch 并标记 meta.observed', () => {
    const decision = evaluateWakeGate({
      impulse: impulse({ text: '群里闲聊' }),
      config: { groupWhitelist: ['100'] },
      state: {},
    });
    expect(decision.route).toBe('observe');
    expect(decision.observed).toBe(true);
    expect(decision.reason).toBeTruthy();
  });
});

describe('GUARD-02 治理守卫', () => {
  it('uses configured command prefixes when evaluating command-only sessions', () => {
    const config = { wakeMode: 'command_only' as const, wakePrefixes: ['!'] };
    expect(evaluateGovernanceGate({ impulse: impulse({ text: '/chat 你好' }), config }))
      .toMatchObject({ route: 'block', reason: 'wake_mode_command_only' });
    expect(evaluateGovernanceGate({ impulse: impulse({ text: '!chat 你好' }), config }))
      .toMatchObject({ route: 'allow' });
  });
  it('GUARD-02: 会话 deny 直接拦截', () => {
    const decision = evaluateGovernanceGate({
      impulse: impulse(),
      config: { deniedSessions: ['qq:group:100'] },
    });
    expect(decision.route).toBe('block');
    expect(decision.detail?.reason ?? decision.reason).toBeTruthy();
  });

  it('GUARD-02: 陌生私聊日限拦截', () => {
    const decision = evaluateGovernanceGate({
      impulse: impulse({ chatType: 'private', scopeKey: 'qq:private:new' as ScopeKey }),
      config: { strangerPrivateDailyLimit: 3 },
      state: { privateMessagesToday: 3 },
      isKnownUser: false,
    });
    expect(decision.route).toBe('block');
    expect(decision.reason).toContain('stranger');
  });

  it('GUARD-02: wakeMode command_only/at_only/always 校验', () => {
    expect(
      evaluateGovernanceGate({
        impulse: impulse({ text: 'hello' }),
        config: { wakeMode: 'command_only' },
      }).route,
    ).toBe('block');
    expect(
      evaluateGovernanceGate({
        impulse: impulse({ text: '/ping' }),
        config: { wakeMode: 'command_only' },
      }).route,
    ).toBe('allow');
    expect(
      evaluateGovernanceGate({
        impulse: impulse({ text: 'hello' }),
        config: { wakeMode: 'at_only' },
      }).route,
    ).toBe('block');
    expect(
      evaluateGovernanceGate({
        impulse: impulse({ text: 'hello', isAtBot: true }),
        config: { wakeMode: 'at_only' },
      }).route,
    ).toBe('allow');
    expect(
      evaluateGovernanceGate({
        impulse: impulse({ text: 'hello' }),
        config: { wakeMode: 'always' },
      }).route,
    ).toBe('allow');
  });

  it('GUARD-02: 每分钟限流与连聊窗口校验', () => {
    const throttled = evaluateGovernanceGate({
      impulse: impulse(),
      config: { rateLimitPerMin: 3 },
      state: { sentThisMinute: 3 },
    });
    expect(throttled.route).toBe('wait');
    expect(throttled.detail?.reason ?? throttled.reason).toContain('rate');

    const sameSender = evaluateGovernanceGate({
      impulse: impulse({ text: '继续', isAtBot: false }),
      config: { sameSenderWindowMs: 45_000, wakeMode: 'at_only' },
      state: { lastSenderId: 'u1', lastSenderAt: NOW - 30_000 },
    });
    expect(sameSender.route).toBe('allow');
    expect(sameSender.reason).toContain('same_sender');
  });

  it('GUARD-02: 拦截原因结构化写入 detail', () => {
    const decision = evaluateGovernanceGate({
      impulse: impulse(),
      config: { rateLimitPerMin: 1 },
      state: { sentThisMinute: 1 },
    });
    expect(decision.detail).toMatchObject({
      reason: expect.stringMatching(/rate/i),
    });
  });
});

describe('GUARD-03 内容安全硬节点', () => {
  const config = { blockedWords: ['敏感词', 'badword'], replyText: '内容不合规' };

  it('GUARD-03: 入站敏感词硬拦截且大小写不敏感', () => {
    expect(
      evaluateSafetyGate({ impulse: impulse({ text: '这里包含敏感词' }), config }).allowed,
    ).toBe(false);
    expect(
      evaluateSafetyGate({ impulse: impulse({ text: 'BADWORD' }), config }).allowed,
    ).toBe(false);
    expect(
      evaluateSafetyGate({ impulse: impulse({ text: '正常聊天' }), config }).allowed,
    ).toBe(true);
  });

  it('GUARD-03: 私聊/@Bot/回复Bot/有 waiter 时返回提示', () => {
    const cases = [
      impulse({ chatType: 'private', scopeKey: 'qq:private:u1' as ScopeKey, text: '敏感词' }),
      impulse({ text: '敏感词', isAtBot: true }),
      impulse({ text: '敏感词', isReplyToBot: true }),
      impulse({ text: '敏感词' }),
    ];
    for (const [index, current] of cases.entries()) {
      const decision = evaluateSafetyGate({
        impulse: current,
        config,
        hasWaiter: index === 3,
      });
      expect(decision.allowed).toBe(false);
      expect(decision.silent).toBe(false);
      expect(decision.reply).toBeTruthy();
    }
  });

  it('GUARD-03: 群旁听静默拦截，不刷屏', () => {
    const decision = evaluateSafetyGate({
      impulse: impulse({ text: '敏感词' }),
      config,
      hasWaiter: false,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.silent).toBe(true);
    expect(decision.reply).toBeUndefined();
  });
});
