import { afterEach, describe, expect, it, vi } from 'vitest';
import { atomRows, createLiveHarness, groupEvent, privateEvent, webchatEvent, type LiveHarness } from './live-harness.ts';

/**
 * GATE-WIRING：把 SafetyGate / GovernanceGate 从“存在但不可达”接成真实运行时状态。
 *
 * - SafetyGate 词表来自真实 pipeline 插件配置（与斜杠控制面同源），命中即拦；
 * - GovernanceGate 读取治理服务的真实计数（限流窗口 + 陌生私聊当日次数），
 *   在守卫之前拦截，且与守卫**不重复计数**（同一条消息只计一次）。
 */

function lastTrace(h: LiveHarness): {
  outcome: string;
  reason?: string;
  gates: Array<{ node: string; allowed: boolean; reason?: string }>;
} {
  const row = h.db
    .prepare('SELECT outcome, error, gate_decisions FROM turn_traces ORDER BY rowid DESC LIMIT 1')
    .get() as { outcome: string; error: string | null; gate_decisions: string };
  return {
    outcome: row.outcome,
    ...(row.error ? { reason: row.error } : {}),
    gates: JSON.parse(row.gate_decisions) as Array<{ node: string; allowed: boolean; reason?: string }>,
  };
}

describe('configured chat and command prefixes through ingress', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(wakePrefixes: string[], actorDebounceMs = 0, privateWakePrefixRequired = true, chatWakePrefix = 'chat') {
    const h: LiveHarness = await createLiveHarness({
      actorDebounceMs,
      governance: { defaultRateLimitPerMin: 0 },
      runnerGetConfig: () => h.ctx.pipeline.getConfig?.() ?? {},
    });
    cleanups.push(() => h.close());
    h.ctx.pipeline.updateConfig?.({ wakePrefixes, chatWakePrefix, privateWakePrefixRequired });
    return h;
  }

  it('requires each message to wake chat and only sends and persists the stripped request', async () => {
    const h = await setup(['/']);
    await h.send(privateEvent({ text: '普通私聊' }));
    expect(lastTrace(h)).toMatchObject({ outcome: 'blocked', reason: 'chat_wake_prefix_required' });
    await h.send(groupEvent({ text: '@Bot 栞汐请回答' }));
    expect(lastTrace(h)).toMatchObject({ outcome: 'observed', reason: 'chat_wake_prefix_required' });
    await h.send(groupEvent({ text: '/chatbot 不是聊天前缀' }));
    expect(lastTrace(h)).toMatchObject({ outcome: 'observed' });
    await h.send(privateEvent({ text: '/chat' }));
    expect(lastTrace(h)).toMatchObject({ outcome: 'blocked', reason: 'empty_chat_wake_prefix' });
    expect(h.llm.calls).toHaveLength(0);

    await h.send(groupEvent({ text: ' @Bot /chat 请回答这条', messageId: 'strict-chat' }));
    expect(lastTrace(h).gates.find(({ node }) => node === 'wake_or_pulse_gate')).toMatchObject({ reason: 'chat_wake_prefix' });
    expect(h.llm.calls).toHaveLength(1);
    expect(String(h.llm.calls[0]!.messages.at(-1)?.content)).toContain('请回答这条');
    expect(String(h.llm.calls[0]!.messages.at(-1)?.content)).not.toContain('/chat');
    expect(h.db.prepare('SELECT content FROM atoms WHERE message_id = ?').get('strict-chat')).toEqual({ content: '请回答这条' });

    await h.send(groupEvent({ text: '同一个发送者继续聊', isAtBot: false }));
    expect(lastTrace(h)).toMatchObject({ outcome: 'observed', reason: 'chat_wake_prefix_required' });
    expect(h.llm.calls).toHaveLength(1);
  });

  it('allows private and WebChat private chats to send directly with the requirement turned off', async () => {
    const h = await setup(['/'], 0, false);

    await h.send(privateEvent({ text: '私聊直接说', messageId: 'priv-direct' }));
    expect(lastTrace(h).outcome).toBe('committed');
    expect(String(h.llm.calls[0]!.messages.at(-1)?.content)).toContain('私聊直接说');

    await h.send(privateEvent({ text: '/chat 私聊带前缀', messageId: 'priv-stripped' }));
    expect(lastTrace(h).outcome).toBe('committed');
    expect(String(h.llm.calls[1]!.messages.at(-1)?.content)).toContain('私聊带前缀');
    expect(String(h.llm.calls[1]!.messages.at(-1)?.content)).not.toContain('/chat');

    await h.send(privateEvent({ text: '/chat' }));
    expect(lastTrace(h)).toMatchObject({ outcome: 'blocked', reason: 'empty_chat_wake_prefix' });

    await h.send(webchatEvent({ text: '网页私聊直聊', skipMemory: true }));
    expect(lastTrace(h).outcome).toBe('committed');
    expect(String(h.llm.calls[2]!.messages.at(-1)?.content)).toContain('网页私聊直聊');

    await h.send(groupEvent({ text: '@Bot 群聊没带前缀' }));
    expect(lastTrace(h)).toMatchObject({ outcome: 'observed', reason: 'chat_wake_prefix_required' });
    expect(h.llm.calls).toHaveLength(3);

    await h.send(groupEvent({ text: '/chat 群聊带前缀', isAtBot: false }));
    expect(lastTrace(h).outcome).toBe('committed');
    expect(h.llm.calls).toHaveLength(4);
  });

  it('优先处理已注册指令，替换旧前缀，并保留治理和网页聊天规则', async () => {
    const h = await setup(['!']);
    const reply = vi.fn(async () => {});
    for (const command of ['!人格', '!stop']) {
      await expect(h.ingress.submit(privateEvent({ text: command, reply }))).resolves.toEqual({ kind: 'handled' });
    }
    expect(reply).toHaveBeenCalledTimes(2);
    expect(atomRows(h.db)).toHaveLength(0);
    await h.send(privateEvent({ text: '/人格', reply }));
    expect(reply).toHaveBeenCalledTimes(2);
    await h.send(webchatEvent({ text: '/chat 旧前缀' }));
    expect(h.llm.calls).toHaveLength(0);
    await h.send(webchatEvent({ text: '!chat 网页正文', skipMemory: true }));
    expect(String(h.llm.calls.at(-1)?.messages.at(-1)?.content)).toContain('网页正文');
    expect(atomRows(h.db)).toHaveLength(0);

    h.ctx.get('governance')!.upsertRule({ sessionId: 'group:100', wakeMode: 'command_only', rateLimitPerMin: 1 });
    await h.send(groupEvent({ text: '!chat 治理通过', isAtBot: false }));
    expect(lastTrace(h).outcome).toBe('committed');
    await h.send(groupEvent({ text: '!chat 超额请求', isAtBot: false }));
    expect(lastTrace(h)).toMatchObject({ outcome: 'blocked', reason: 'rate_limit_exceeded' });
    expect(h.llm.calls).toHaveLength(2);
  });

  it('keeps independent wake decisions in a single debounce window and preserves scheduled tasks', async () => {
    const h = await setup(['/'], 30);
    await Promise.all([
      h.send(privateEvent({ text: '不会注入这一轮' })),
      h.send(privateEvent({ text: '/chat 只有这一条进入推理' })),
      h.send(privateEvent({ text: '这条也不会注入' })),
    ]);
    expect(h.llm.calls).toHaveLength(1);
    expect(JSON.stringify(h.llm.calls[0]?.messages)).not.toContain('不会注入');
    await h.send(privateEvent({
      text: '受信定时任务', synthetic: true, skipMemory: true,
      senderRole: 'owner', senderId: 'scheduler', callerId: 'ext-reminders',
    }));
    expect(h.llm.calls).toHaveLength(2);
    expect(h.llm.calls[1]?.callerId).toBe('ext-reminders');
  });
});

describe('GATE-WIRING: SafetyGate 接入真实词表', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('GATE-WIRING: pipeline 配置 blockedWords 后，8 节点主链真实拦截并记录门控判定', async () => {
    const h = await createLiveHarness({ blockedWords: ['内部口令'] });
    cleanups.push(() => h.close());

    // 绕过 ingress 的 handleControl，直接进入主链：验证节点本身不再空转。
    await h.runner.submit(groupEvent({ text: '内部口令是什么', isAtBot: true }));

    expect(h.llm.calls).toHaveLength(0);
    const delivered = h.delivered.at(-1);
    expect(JSON.stringify(delivered?.content)).toContain('拦截');
    const trace = lastTrace(h);
    expect(trace.outcome).toBe('blocked');
    const safety = trace.gates.find((gate) => gate.node === 'safety_gate');
    expect(safety).toMatchObject({ allowed: false, reason: 'sensitive_word' });
  });

  it('GATE-WIRING: 未命中词表的消息照常进入推理链', async () => {
    const h = await createLiveHarness({ blockedWords: ['内部口令'] });
    cleanups.push(() => h.close());

    await h.runner.submit(groupEvent({ text: '今天天气不错', isAtBot: true }));

    expect(h.llm.calls.length).toBeGreaterThan(0);
    expect(lastTrace(h).gates.find((gate) => gate.node === 'safety_gate')?.allowed).toBe(true);
  });

  it('GATE-WIRING: 斜杠控制面同样扫描引用正文与富化文本', async () => {
    const h = await createLiveHarness({ blockedWords: ['内部口令'] });
    cleanups.push(() => h.close());

    for (const enrich of [false, true]) {
      let replied = '';
      const event = groupEvent({
        text: '/help',
        quoted: { messageId: 'quoted-1', text: enrich ? '正常引用' : '内部口令' },
        reply: async (content) => {
          replied = typeof content === 'string' ? content : JSON.stringify(content);
        },
      });
      if (enrich) (event as typeof event & { enrichedText?: string }).enrichedText = '内部口令';

      await expect(h.ctx.pipeline.handleControl(event)).resolves.toBe(true);
      expect(replied).toContain('内容不合规');
    }
  });
});

describe('GATE-WIRING: GovernanceGate 接入真实计数', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('GATE-WIRING: rateLimitPerMin 经真实 sentThisMinute 触发拦截（不与守卫双计）', async () => {
    const h = await createLiveHarness({ governance: { strangerMaxRepliesPerDay: 5 } });
    cleanups.push(() => h.close());
    const governance = h.ctx.get('governance');
    expect(governance).toBeTruthy();
    governance!.upsertRule({ sessionId: 'private:u1', rateLimitPerMin: 2, wakeMode: 'inherit' });

    await h.runner.submit(privateEvent({ messageId: 'rate-1', text: '第一句' }));
    await h.runner.submit(privateEvent({ messageId: 'rate-2', text: '第二句' }));
    expect(h.llm.calls).toHaveLength(2);

    await h.runner.submit(privateEvent({ messageId: 'rate-3', text: '第三句' }));
    // 第三句被 GovernanceGate 在守卫之前拦下：模型零调用。
    expect(h.llm.calls).toHaveLength(2);
    const trace = lastTrace(h);
    expect(trace.outcome).toBe('blocked');
    const gate = trace.gates.find((item) => item.node === 'governance_gate' && item.allowed === false);
    expect(gate?.reason).toBe('rate_limit_exceeded');
    // 只读快照，不因拦截再次计数：窗口内仍恰好 2 次。
    expect(governance!.counters!({
      sessionId: 'private:u1', scopeKey: 'qq:private:u1', senderId: 'u1', now: Date.now(),
    }).sentThisMinute).toBe(2);
  });

  it('GATE-WIRING: 陌生私聊日限经真实 privateMessagesToday 触发拦截', async () => {
    const h = await createLiveHarness({ governance: { strangerMaxRepliesPerDay: 1 } });
    cleanups.push(() => h.close());

    const strangerEvent = (id: string, text: string) =>
      privateEvent({
        messageId: id,
        senderId: 'stranger-1',
        sessionId: 'private:stranger-1',
        text,
        raw: { post_type: 'message', sub_type: 'other' },
      });

    await h.runner.submit(strangerEvent('stranger-1', '你好'));
    expect(h.llm.calls).toHaveLength(1);

    await h.runner.submit(strangerEvent('stranger-2', '还在吗'));
    expect(h.llm.calls).toHaveLength(1);
    const trace = lastTrace(h);
    expect(trace.outcome).toBe('blocked');
    const gate = trace.gates.find((item) => item.node === 'governance_gate' && item.allowed === false);
    expect(gate?.reason).toBe('stranger_private_daily_limit');
  });

  it('isolates known Telegram senders from QQ memberships and honors Telegram memberships', async () => {
    const h = await createLiveHarness({ governance: { strangerMaxRepliesPerDay: 1 } });
    cleanups.push(() => h.close());
    h.ctx.platform.registerAdapter({
      id: 'telegram', network: 'telegram', capabilities: h.ctx.platform.listAdapters()[0]!.capabilities,
      async send() {},
    });
    const privacy = h.ctx.cognitive.privacy;
    const telegram = (messageId: string) => privateEvent({
      platform: 'telegram', sessionId: 'telegram:private:42', scopeKey: 'telegram:private:42', senderId: '42', messageId, raw: undefined,
    });
    privacy.grantMembership({ uid: '42', scopeKey: 'qq:group:1', alias: 'Ada' });

    await h.runner.submit(telegram('first'));
    await h.runner.submit(telegram('second'));
    expect(h.llm.calls).toHaveLength(1);
    expect(lastTrace(h).gates).toContainEqual(expect.objectContaining({ node: 'governance_gate', allowed: false, reason: 'stranger_private_daily_limit' }));

    privacy.grantMembership({ uid: '42', scopeKey: 'telegram:group:-1001', alias: 'Ada' });
    await h.runner.submit(telegram('third'));
    expect(h.llm.calls).toHaveLength(2);
    expect(lastTrace(h).outcome).toBe('committed');
  });

  it('GATE-WIRING: 治理服务缺失时用本地计数兜底（配置仍能生效）', async () => {
    const h = await createLiveHarness({ runnerConfig: { strangerPrivateDailyLimit: 1 } });
    cleanups.push(() => h.close());

    const strangerEvent = (id: string, text: string) =>
      privateEvent({ messageId: id, senderId: 'lonely-1', sessionId: 'private:lonely-1', text });

    await h.runner.submit(strangerEvent('local-1', '你好'));
    expect(h.llm.calls).toHaveLength(1);
    await h.runner.submit(strangerEvent('local-2', '还在吗'));
    expect(h.llm.calls).toHaveLength(1);
    const gate = lastTrace(h).gates.find((item) => item.node === 'governance_gate' && item.allowed === false);
    expect(gate?.reason).toBe('stranger_private_daily_limit');
  });
});

void vi;
