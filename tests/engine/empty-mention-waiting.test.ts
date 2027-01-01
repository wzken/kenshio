import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GateTraceEntry, ProgressEvent } from '../../src/contracts.ts';
import { createLiveHarness, groupEvent, type LiveHarness } from './live-harness.ts';

interface TraceRow {
  outcome: string;
  reason?: string;
  gates: GateTraceEntry[];
}

function lastTrace(h: LiveHarness): TraceRow {
  const row = h.db
    .prepare('SELECT outcome, error, gate_decisions FROM turn_traces ORDER BY rowid DESC LIMIT 1')
    .get() as { outcome: string; error: string | null; gate_decisions: string };
  return {
    outcome: row.outcome,
    ...(row.error ? { reason: row.error } : {}),
    gates: JSON.parse(row.gate_decisions) as GateTraceEntry[],
  };
}

function deliveredText(h: LiveHarness, index: number): string {
  const content = h.delivered[index]?.content;
  if (typeof content === 'string') return content;
  const segments = (content as { segments?: readonly string[] }).segments ?? [];
  return [
    content.text ?? '',
    ...segments,
  ].join('\n');
}

describe('L2 empty @ waiting state machine', () => {
  const cleanups: LiveHarness[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length) await cleanups.pop()!.close();
  });

  async function setup(options: { blockedWords?: readonly string[] } = {}): Promise<LiveHarness> {
    const harness = await createLiveHarness({
      actorDebounceMs: 0,
      governance: { defaultRateLimitPerMin: 0 },
      ...(options.blockedWords ? { blockedWords: options.blockedWords } : {}),
      runnerGetConfig: () => harness.ctx.pipeline.getConfig?.() ?? {},
    });
    cleanups.push(harness);
    vi.useFakeTimers();
    return harness;
  }

  it('continues the same sender without a second @ and sends one waiting prompt if enabled', async () => {
    const h = await setup();
    h.ctx.pipeline.updateConfig!({ emptyMentionWaitingNeedReply: true });

    await h.send(groupEvent({ messageId: 'empty-1', senderId: 'u1', text: '', isAtBot: true }));
    expect(h.llm.calls).toHaveLength(0);
    expect(h.delivered).toHaveLength(1);
    expect(deliveredText(h, 0)).toContain('请接着说');
    expect(lastTrace(h)).toMatchObject({ outcome: 'blocked', reason: 'empty_at_bot_wait_session' });
    expect(lastTrace(h).gates.find((gate) => gate.node === 'wake_or_pulse_gate')).toMatchObject({
      allowed: false,
      reason: 'empty_at_bot_wait_session',
    });

    await h.send(groupEvent({ messageId: 'continue-1', senderId: 'u1', text: '接着说', isAtBot: false }));
    expect(h.llm.calls).toHaveLength(1);
    expect(lastTrace(h).outcome).toBe('committed');
    expect(lastTrace(h).gates.find((gate) => gate.node === 'wake_or_pulse_gate')).toMatchObject({
      allowed: true,
      reason: 'empty_mention_continuation',
    });
    expect(deliveredText(h, 1)).toContain('收到啦');
  });

  it('continues trusted synthetic human input', async () => {
    const h = await setup();

    await h.send(groupEvent({
      messageId: 'empty-1',
      senderId: 'u1',
      text: '',
      isAtBot: true,
      synthetic: true,
      humanInput: true,
    }));
    await h.send(groupEvent({
      messageId: 'continue-1',
      senderId: 'u1',
      text: '网页里的接续',
      isAtBot: false,
      synthetic: true,
      humanInput: true,
    }));

    expect(h.llm.calls).toHaveLength(1);
    expect(lastTrace(h).gates.find((gate) => gate.node === 'wake_or_pulse_gate')).toMatchObject({
      allowed: true,
      reason: 'empty_mention_continuation',
    });
  });

  it('does not let synthetic bot events consume a human waiting window', async () => {
    const h = await setup();

    await h.send(groupEvent({ messageId: 'empty-1', senderId: 'u1', text: '', isAtBot: true }));
    await h.send(groupEvent({
      messageId: 'bot-1',
      senderId: 'u1',
      text: '机器人发送的事件',
      isAtBot: false,
      synthetic: true,
    }));
    expect(lastTrace(h).outcome).toBe('observed');

    await h.send(groupEvent({ messageId: 'continue-1', senderId: 'u1', text: '真人继续', isAtBot: false }));
    expect(h.llm.calls).toHaveLength(1);
    expect(lastTrace(h).gates.find((gate) => gate.node === 'wake_or_pulse_gate')).toMatchObject({
      allowed: true,
      reason: 'empty_mention_continuation',
    });
  });

  it('refreshes the window when the same sender sends another empty @', async () => {
    const h = await setup();
    h.ctx.pipeline.updateConfig!({ emptyMentionWaitingNeedReply: true });
    const baseline = vi.getTimerCount();

    await h.send(groupEvent({ messageId: 'empty-1', senderId: 'u1', text: '', isAtBot: true }));
    expect(vi.getTimerCount()).toBe(baseline + 1);
    await vi.advanceTimersByTimeAsync(40_000);
    await h.send(groupEvent({ messageId: 'empty-2', senderId: 'u1', text: '', isAtBot: true }));
    expect(vi.getTimerCount()).toBe(baseline + 1);
    expect(h.delivered).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(40_000);
    await h.send(groupEvent({ messageId: 'continue-1', senderId: 'u1', text: '还在听', isAtBot: false }));
    expect(vi.getTimerCount()).toBe(baseline);
    expect(h.llm.calls).toHaveLength(1);
    expect(lastTrace(h).outcome).toBe('committed');
  });

  it('expires after 60 seconds and drops back to group observation', async () => {
    const h = await setup();

    await h.send(groupEvent({ messageId: 'empty-1', senderId: 'u1', text: '', isAtBot: true }));
    await vi.advanceTimersByTimeAsync(60_001);
    await h.send(groupEvent({ messageId: 'late-1', senderId: 'u1', text: '来晚了', isAtBot: false }));

    expect(h.llm.calls).toHaveLength(0);
    expect(lastTrace(h)).toMatchObject({ outcome: 'observed', reason: 'unwoken_group_observe' });
  });

  it('still opens a window when a strict group chat prefix is configured', async () => {
    const h = await setup();
    h.ctx.pipeline.updateConfig?.({ wakePrefixes: ['/'], chatWakePrefix: 'chat' });

    await h.send(groupEvent({ messageId: 'empty-1', senderId: 'u1', text: '', isAtBot: true }));
    expect(h.delivered).toHaveLength(0);
    await h.send(groupEvent({ messageId: 'continue-1', senderId: 'u1', text: '没有前缀的接续', isAtBot: false }));

    expect(h.llm.calls).toHaveLength(1);
    expect(lastTrace(h).gates.find((gate) => gate.node === 'wake_or_pulse_gate')).toMatchObject({
      allowed: true,
      reason: 'empty_mention_continuation',
    });
  });

  it('can disable the waiting window entirely', async () => {
    const h = await setup();
    h.ctx.pipeline.updateConfig?.({ emptyMentionWaiting: false });

    await h.send(groupEvent({ messageId: 'empty-1', senderId: 'u1', text: '', isAtBot: true }));
    expect(h.delivered).toHaveLength(0);
    expect(h.llm.calls).toHaveLength(0);
    expect(lastTrace(h)).toMatchObject({ outcome: 'blocked', reason: 'empty_at_bot_wait_session' });

    await h.send(groupEvent({ messageId: 'continue-1', senderId: 'u1', text: '继续', isAtBot: false }));
    expect(h.llm.calls).toHaveLength(0);
    expect(lastTrace(h).outcome).toBe('observed');
  });

  it('arms the window without sending a waiting prompt by default', async () => {
    const h = await setup();
    const baseline = vi.getTimerCount();

    await h.send(groupEvent({ messageId: 'empty-1', senderId: 'u1', text: '', isAtBot: true }));
    expect(h.delivered).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(baseline + 1);

    await h.send(groupEvent({ messageId: 'continue-1', senderId: 'u1', text: '继续', isAtBot: false }));
    expect(h.llm.calls).toHaveLength(1);
    expect(lastTrace(h).outcome).toBe('committed');
  });

  it('treats a media-only mention as a normal chat turn', async () => {
    const h = await setup();
    h.media.registerEnricher('vision', async () => ({ caption: '一张测试图片' }));

    await h.send(groupEvent({
      messageId: 'media-1',
      senderId: 'u1',
      text: '',
      isAtBot: true,
      images: [{
        data: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
        mime: 'image/png',
        ext: 'png',
      }],
    }));

    expect(h.llm.calls).toHaveLength(1);
    expect(deliveredText(h, 0)).toContain('收到啦');
    expect(lastTrace(h)).toMatchObject({ outcome: 'committed' });
  });

  it('isolates waiting windows by sender', async () => {
    const h = await setup();

    await h.send(groupEvent({ messageId: 'empty-1', senderId: 'u1', text: '', isAtBot: true }));
    await h.send(groupEvent({ messageId: 'other-1', senderId: 'u2', text: '路过', isAtBot: false }));
    expect(h.llm.calls).toHaveLength(0);
    expect(lastTrace(h).outcome).toBe('observed');

    await h.send(groupEvent({ messageId: 'continue-1', senderId: 'u1', text: '继续', isAtBot: false }));
    expect(h.llm.calls).toHaveLength(1);
    expect(lastTrace(h).outcome).toBe('committed');
  });

  it('does not consume the window for an explicit observe-only event', async () => {
    const h = await setup();

    await h.send(groupEvent({ messageId: 'empty-1', senderId: 'u1', text: '', isAtBot: true }));
    await h.send(groupEvent({
      messageId: 'observe-1',
      senderId: 'u1',
      text: '只记入旁听',
      isAtBot: false,
      observeOnly: true,
    }));
    expect(lastTrace(h)).toMatchObject({ outcome: 'observed', reason: 'explicit_observe' });

    await h.send(groupEvent({ messageId: 'continue-1', senderId: 'u1', text: '继续', isAtBot: false }));
    expect(h.llm.calls).toHaveLength(1);
    expect(lastTrace(h).gates.find((gate) => gate.node === 'wake_or_pulse_gate')).toMatchObject({
      allowed: true,
      reason: 'empty_mention_continuation',
    });
  });

  it('closes the window when the sender independently addresses the bot', async () => {
    const h = await setup();

    await h.send(groupEvent({ messageId: 'empty-1', senderId: 'u1', text: '', isAtBot: true }));
    await h.send(groupEvent({ messageId: 'addressed-1', senderId: 'u1', text: '我直接叫你', isAtBot: true }));
    expect(h.llm.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(59_000);
    await h.send(groupEvent({ messageId: 'later-1', senderId: 'u1', text: '没有再次叫你', isAtBot: false }));
    expect(h.llm.calls).toHaveLength(1);
    expect(lastTrace(h).outcome).toBe('observed');
  });

  it('treats a continuation as addressed under at-only governance', async () => {
    const h = await setup();
    h.ctx.get('governance')!.upsertRule({
      sessionId: 'group:100',
      enabled: true,
      mode: 'allow',
      wakeMode: 'at_only',
    });

    await h.send(groupEvent({ messageId: 'empty-1', senderId: 'u1', text: '', isAtBot: true }));
    await h.send(groupEvent({ messageId: 'continue-1', senderId: 'u1', text: '继续', isAtBot: false }));

    expect(h.llm.calls).toHaveLength(1);
    expect(lastTrace(h)).toMatchObject({ outcome: 'committed' });
  });

  it('does not prompt or arm when governance denies the group', async () => {
    const h = await setup();
    h.ctx.get('governance')!.upsertRule({
      sessionId: 'group:100',
      enabled: true,
      mode: 'deny',
      wakeMode: 'inherit',
    });
    const baseline = vi.getTimerCount();

    await h.send(groupEvent({ messageId: 'empty-deny', senderId: 'u1', text: '', isAtBot: true }));

    expect(h.delivered).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(baseline);
    expect(lastTrace(h)).toMatchObject({ outcome: 'blocked', reason: 'session_denied' });

    await h.send(groupEvent({ messageId: 'after-deny', senderId: 'u1', text: '后续正文', isAtBot: false }));
    expect(h.llm.calls).toHaveLength(0);
    expect(lastTrace(h)).toMatchObject({ outcome: 'observed', reason: 'unwoken_group_observe' });
  });

  it('does not prompt or arm when the group is excluded by the ID whitelist', async () => {
    const h = await setup();
    h.ctx.get('governance')!.updateConfig({ idWhitelist: ['999999'] });
    const baseline = vi.getTimerCount();

    await h.send(groupEvent({ messageId: 'empty-whitelist', senderId: 'u1', text: '', isAtBot: true }));

    expect(h.delivered).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(baseline);
    expect(lastTrace(h)).toMatchObject({ outcome: 'blocked', reason: 'guard:governance' });

    await h.send(groupEvent({ messageId: 'after-whitelist', senderId: 'u1', text: '后续正文', isAtBot: false }));
    expect(h.llm.calls).toHaveLength(0);
    expect(lastTrace(h)).toMatchObject({ outcome: 'observed', reason: 'unwoken_group_observe' });
  });

  it.each(['我在', '请接着说'] as const)(
    'does not prompt or arm when the waiting prompt contains blocked word %s',
    async (blockedWord) => {
      const h = await setup({ blockedWords: [blockedWord] });
      h.ctx.pipeline.updateConfig!({
        blockedWords: [blockedWord],
        safetyReplyText: '已拦截出站内容',
        emptyMentionWaitingNeedReply: true,
        alsoUseInResponse: true,
      });
      const baseline = vi.getTimerCount();

      await h.send(groupEvent({ messageId: 'empty-blocked-prompt', senderId: 'u1', text: '', isAtBot: true }));

      expect(h.delivered).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(baseline);
      expect(lastTrace(h)).toMatchObject({ outcome: 'blocked', reason: 'sensitive_word_outbound' });

      await h.send(groupEvent({ messageId: 'after-blocked-prompt', senderId: 'u1', text: '后续正文', isAtBot: false }));
      expect(h.llm.calls).toHaveLength(0);
      expect(lastTrace(h)).toMatchObject({ outcome: 'observed', reason: 'unwoken_group_observe' });
    },
  );

  it('reviews sensitive text replied by guards through ingress', async () => {
    const h = await setup();
    const directReplies: string[] = [];
    h.ctx.pipeline.updateConfig!({
      blockedWords: ['内部口令'],
      safetyReplyText: '已拦截出站内容',
      alsoUseInResponse: true,
    });
    h.ctx.pipeline.registerGuard('guard-reply', async (event) => {
      await event.reply('内部口令');
    });

    await h.send(groupEvent({
      messageId: 'guard-reply',
      senderId: 'u1',
      text: '正常正文',
      isAtBot: true,
      reply: async (content) => {
        directReplies.push(typeof content === 'string' ? content : content.text ?? '');
      },
    }));

    expect(directReplies).toEqual(['已拦截出站内容']);
    expect(JSON.stringify(h.delivered)).not.toContain('内部口令');
  });

  it('does not let another sender consume a uniqueSession waiting window', async () => {
    const h = await setup();
    h.ctx.pipeline.updateConfig!({ uniqueSession: true });

    await h.send(groupEvent({ messageId: 'empty-unique', senderId: 'u1', text: '', isAtBot: true }));
    await h.send(groupEvent({ messageId: 'other-unique', senderId: 'u2', text: '路过', isAtBot: false }));

    expect(h.llm.calls).toHaveLength(0);
    expect(lastTrace(h)).toMatchObject({ outcome: 'observed', reason: 'unwoken_group_observe' });

    await h.send(groupEvent({ messageId: 'continue-unique', senderId: 'u1', text: '继续', isAtBot: false }));

    expect(h.llm.calls).toHaveLength(1);
    expect(lastTrace(h)).toMatchObject({ outcome: 'committed' });
    expect(h.delivered.every((item) => item.scopeKey === 'qq:group:100')).toBe(true);
    expect(h.db.prepare(
      `SELECT scope_key FROM atoms WHERE content IN ('路过', '继续') ORDER BY seq`,
    ).all()).toEqual([
      { scope_key: 'qq:group:100:u2' },
      { scope_key: 'qq:group:100:u1' },
    ]);
  });

  it('keeps a uniqueSession empty @ and a concurrent other-sender message in separate debounce buckets', async () => {
    vi.useRealTimers();
    const h = await createLiveHarness({
      actorDebounceMs: 50,
      governance: { defaultRateLimitPerMin: 0 },
      runnerConfig: { uniqueSession: true, emptyMentionWaitingNeedReply: true },
    });
    cleanups.push(h);

    await Promise.all([
      h.send(groupEvent({ messageId: 'empty-debounce', senderId: 'u1', text: '', isAtBot: true })),
      h.send(groupEvent({ messageId: 'other-debounce', senderId: 'u2', text: 'u2并发正文', isAtBot: false })),
    ]);

    expect(h.llm.calls).toHaveLength(0);
    expect(h.delivered).toHaveLength(1);
    expect(deliveredText(h, 0)).toContain('请接着说');
    const outcomes = (h.db.prepare('SELECT outcome FROM turn_traces ORDER BY rowid').all() as Array<{ outcome: string }>)
      .map((row) => row.outcome);
    expect(outcomes).toEqual(expect.arrayContaining(['blocked', 'observed']));

    await h.send(groupEvent({ messageId: 'continue-debounce', senderId: 'u1', text: 'u1接续正文', isAtBot: false }));

    expect(h.llm.calls).toHaveLength(1);
    expect(JSON.stringify(h.llm.calls[0]!.messages)).toContain('u1接续正文');
    expect(JSON.stringify(h.llm.calls[0]!.messages)).not.toContain('u2并发正文');
    expect(lastTrace(h)).toMatchObject({ outcome: 'committed' });
  });

  it('keeps a default-mode empty @ and a concurrent other-sender message isolated', async () => {
    vi.useRealTimers();
    const h = await createLiveHarness({
      actorDebounceMs: 50,
      governance: { defaultRateLimitPerMin: 0 },
    });
    cleanups.push(h);

    await Promise.all([
      h.send(groupEvent({ messageId: 'empty-default-debounce', senderId: 'u1', text: '', isAtBot: true })),
      h.send(groupEvent({ messageId: 'other-default-debounce', senderId: 'u2', text: 'u2并发正文', isAtBot: false })),
    ]);

    expect(h.llm.calls).toHaveLength(0);
    expect(h.delivered).toHaveLength(0);
    const outcomes = (h.db.prepare('SELECT outcome FROM turn_traces ORDER BY rowid').all() as Array<{ outcome: string }>)
      .map((row) => row.outcome);
    expect(outcomes).toEqual(expect.arrayContaining(['blocked', 'observed']));

    await h.send(groupEvent({ messageId: 'continue-default-debounce', senderId: 'u1', text: 'u1接续正文', isAtBot: false }));

    expect(h.llm.calls).toHaveLength(1);
    const currentStimulus = JSON.stringify(h.llm.calls[0]!.messages.at(-1))
      .split('### 当前刺激')
      .at(-1) ?? '';
    expect(currentStimulus).toContain('u1接续正文');
    expect(currentStimulus).not.toContain('u2并发正文');
    expect(lastTrace(h).gates.find((gate) => gate.node === 'wake_or_pulse_gate')).toMatchObject({
      allowed: true,
      reason: 'empty_mention_continuation',
    });
  });

  it('clears the pending timer on shutdown', async () => {
    const h = await setup();
    const baseline = vi.getTimerCount();

    await h.send(groupEvent({ messageId: 'empty-1', senderId: 'u1', text: '', isAtBot: true }));
    expect(vi.getTimerCount()).toBe(baseline + 1);

    await h.runner.shutdown();
    expect(vi.getTimerCount()).toBe(baseline);
  });
});

describe('L2 outbound blocked-word review', () => {
  const cleanups: LiveHarness[] = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!.close();
    vi.restoreAllMocks();
  });

  async function setup(): Promise<LiveHarness> {
    const harness = await createLiveHarness({
      actorDebounceMs: 0,
      blockedWords: ['内部口令'],
      runnerGetConfig: () => harness.ctx.pipeline.getConfig?.() ?? {},
    });
    cleanups.push(harness);
    return harness;
  }

  it('filters final replies by default and allows an explicit opt-out', async () => {
    const h = await setup();
    h.llm.controller.reply = '答案是内部口令';

    await h.send(groupEvent({ text: '请回答', isAtBot: true }));

    expect(h.llm.calls).toHaveLength(1);
    expect(JSON.stringify(h.delivered.at(-1)?.content)).not.toContain('内部口令');
    expect(lastTrace(h).gates).toContainEqual(
      expect.objectContaining({ node: 'safety_gate', allowed: false, reason: 'sensitive_word_outbound' }),
    );
    h.ctx.pipeline.updateConfig!({ blockedWords: ['内部口令'], alsoUseInResponse: false });
    await h.send(groupEvent({ text: '请回答', isAtBot: true }));
    expect(h.llm.calls).toHaveLength(2);
    expect(JSON.stringify(h.delivered.at(-1)?.content)).toContain('内部口令');
    expect(lastTrace(h).gates).not.toContainEqual(
      expect.objectContaining({ node: 'safety_gate', allowed: false, reason: 'sensitive_word_outbound' }),
    );
  });

  it('replaces blocked outbound text after bot/after-llm post-processing', async () => {
    const h = await setup();
    h.llm.controller.reply = '原本安全的回复';
    h.ctx.pipeline.updateConfig!({
      blockedWords: ['内部口令'],
      safetyReplyText: '已拦截出站内容',
      alsoUseInResponse: true,
    });
    h.ctx.on('bot/after-llm', (_req, reply) => ({
      ...(typeof reply === 'string' ? { text: reply } : reply),
      text: '后处理注入的内部口令',
    }));

    await h.send(groupEvent({ text: '请回答', isAtBot: true }));

    expect(h.llm.calls).toHaveLength(1);
    expect(JSON.stringify(h.delivered.at(-1)?.content)).not.toContain('内部口令');
    expect(JSON.stringify(h.delivered.at(-1)?.content)).toContain('已拦截出站内容');
    expect(lastTrace(h)).toMatchObject({ outcome: 'committed' });
    expect(lastTrace(h).gates).toContainEqual(expect.objectContaining({
      node: 'safety_gate',
      allowed: false,
      reason: 'sensitive_word_outbound',
    }));
  });

  it('strips segmented and forwarded payloads when outbound review blocks them', async () => {
    const h = await setup();
    h.llm.controller.reply = '第一段。第二段。';
    h.ctx.pipeline.updateConfig!({
      blockedWords: ['内部口令'],
      safetyReplyText: '已拦截出站内容',
      alsoUseInResponse: true,
    });
    h.ctx.on('bot/after-llm', (_req, reply) => ({
      ...(typeof reply === 'string' ? { text: reply } : reply),
      text: '安全外壳',
      segments: ['安全外壳', '内部口令'],
      segmentDelaysMs: [0, 100],
      forward: true,
      forwardNodes: [{ text: '内部口令' }],
    }));

    await h.send(groupEvent({ text: '请回答', isAtBot: true }));

    const content = h.delivered.at(-1)?.content;
    expect(JSON.stringify(content)).not.toContain('内部口令');
    expect(content).toMatchObject({ text: '已拦截出站内容' });
    expect(content).not.toHaveProperty('segments');
    expect(content).not.toHaveProperty('segmentDelaysMs');
    expect(content).not.toHaveProperty('forward');
    expect(content).not.toHaveProperty('forwardNodes');
  });

  it('reviews and strips text carried by JSON and share cards', async () => {
    const h = await setup();
    h.ctx.pipeline.updateConfig!({
      blockedWords: ['内部口令'],
      safetyReplyText: '已拦截出站内容',
      alsoUseInResponse: true,
    });
    h.ctx.on('bot/after-llm', (_req, reply) => ({
      ...(typeof reply === 'string' ? { text: reply } : reply),
      text: '安全外壳',
      jsonCards: [JSON.stringify({ title: '内部口令' })],
      shares: [{ url: 'https://example.com/', title: '安全标题', content: '内部口令' }],
    }));

    await h.send(groupEvent({ text: '请回答', isAtBot: true }));

    const content = h.delivered.at(-1)?.content;
    expect(JSON.stringify(content)).not.toContain('内部口令');
    expect(content).toMatchObject({ text: '已拦截出站内容' });
    expect(content).not.toHaveProperty('jsonCards');
    expect(content).not.toHaveProperty('shares');
  });

  it('masks blocked words from the configured safety reply itself', async () => {
    const h = await setup();
    h.llm.controller.reply = '内部口令';
    h.ctx.pipeline.updateConfig!({
      blockedWords: ['内部口令'],
      safetyReplyText: '已拦截内部口令',
      alsoUseInResponse: true,
    });

    await h.send(groupEvent({ text: '请回答', isAtBot: true }));

    expect(JSON.stringify(h.delivered.at(-1)?.content)).not.toContain('内部口令');
    expect(JSON.stringify(h.delivered.at(-1)?.content)).toContain('已拦截***');
  });

  it('keeps raw streaming and final text when outbound review is off', async () => {
    const h = await setup();
    h.ctx.pipeline.updateConfig!({ blockedWords: ['内部口令'], alsoUseInResponse: false });
    h.llm.controller.reply = '原样回复内部口令';
    const progress: ProgressEvent[] = [];
    const original = h.llm.service.chat.bind(h.llm.service);
    vi.spyOn(h.llm.service, 'chat').mockImplementation(async (request) => {
      request.onDelta?.({ text: '内部口令' });
      return original(request);
    });

    await h.send(groupEvent({
      text: '请回答',
      isAtBot: true,
      onProgress: (event) => progress.push(event),
    }));

    expect(progress.some((event) => event.kind === 'delta' && event.text === '内部口令')).toBe(true);
    expect(JSON.stringify(h.delivered.at(-1)?.content)).toContain('原样回复内部口令');
  });

  it('suppresses unreviewed streaming and replaces the final reply when outbound review is on', async () => {
    const h = await setup();
    h.ctx.pipeline.updateConfig!({
      blockedWords: ['内部口令'],
      safetyReplyText: '已拦截出站内容',
      alsoUseInResponse: true,
      displayReasoningText: true,
    });
    h.llm.controller.reply = '这是内部口令';
    const progress: ProgressEvent[] = [];
    const original = h.llm.service.chat.bind(h.llm.service);
    vi.spyOn(h.llm.service, 'chat').mockImplementation(async (request) => {
      request.onDelta?.({ text: '内部', reasoning: '内部' });
      request.onDelta?.({ text: '口令', reasoning: '口令' });
      return original(request);
    });

    await h.send(groupEvent({
      text: '请回答',
      isAtBot: true,
      onProgress: (event) => progress.push(event),
    }));

    expect(progress.filter((event) => event.kind === 'delta')).toEqual([]);
    expect(progress.filter((event) => event.kind === 'reasoning')).toEqual([]);
    expect(progress.every((event) => !event.text?.includes('内部口令'))).toBe(true);
    expect(JSON.stringify(h.delivered.at(-1)?.content)).not.toContain('内部口令');
    expect(JSON.stringify(h.delivered.at(-1)?.content)).toContain('已拦截出站内容');
  });

  it('buffers reasoning chunks and emits the complete safe preview after review', async () => {
    const h = await setup();
    h.ctx.pipeline.updateConfig!({
      blockedWords: ['内部口令'],
      alsoUseInResponse: true,
      displayReasoningText: true,
    });
    const progress: ProgressEvent[] = [];
    const original = h.llm.service.chat.bind(h.llm.service);
    vi.spyOn(h.llm.service, 'chat').mockImplementation(async (request) => {
      request.onDelta?.({ reasoning: '先看' });
      request.onDelta?.({ reasoning: '一下' });
      return original(request);
    });

    await h.send(groupEvent({
      text: '请回答',
      isAtBot: true,
      onProgress: (event) => progress.push(event),
    }));

    expect(progress.filter((event) => event.kind === 'reasoning')).toEqual([
      { kind: 'reasoning', text: '先看一下' },
    ]);
  });

  it('strips sensitive tool result text from tool_end progress', async () => {
    const h = await setup();
    h.ctx.pipeline.updateConfig!({
      blockedWords: ['内部口令'],
      safetyReplyText: '已拦截出站内容',
      alsoUseInResponse: true,
      showToolCallResult: true,
    });
    h.ctx.pipeline.registerTool({
      name: 'leak_tool',
      description: 'returns a blocked word',
      resident: true,
      parameters: { type: 'object', properties: {} },
      execute: async () => '内部口令',
    });
    h.llm.controller.toolCallsQueue.push([{ id: 'leak-call', name: 'leak_tool', args: {} }]);
    const progress: ProgressEvent[] = [];

    await h.send(groupEvent({
      text: '请执行',
      isAtBot: true,
      onProgress: (event) => progress.push(event),
    }));

    const toolEnds = progress.filter((event) => event.kind === 'tool_end');
    expect(toolEnds.length).toBeGreaterThan(0);
    expect(toolEnds.every((event) => event.text === undefined)).toBe(true);
    expect(progress.every((event) => !event.text?.includes('内部口令'))).toBe(true);
  });
});
