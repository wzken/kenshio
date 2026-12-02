import { afterEach, describe, expect, it } from 'vitest';
import { createLiveHarness, groupEvent, type LiveHarness } from './live-harness.ts';

const SCOPE = 'qq:group:100';

function userText(h: LiveHarness): string {
  const call = h.llm.calls.at(-1);
  return (call?.messages ?? [])
    .filter((message) => message.role === 'user')
    .map((message) => (typeof message.content === 'string' ? message.content : ''))
    .join('\n');
}

function systemText(h: LiveHarness): string {
  const call = h.llm.calls.at(-1);
  return (call?.messages ?? [])
    .filter((message) => message.role === 'system')
    .map((message) => (typeof message.content === 'string' ? message.content : ''))
    .join('\n');
}

describe('v2.1.1 OneBot reply/forward on-demand resolution (live)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function harness(
    references: NonNullable<Parameters<typeof createLiveHarness>[0]>['references'] = {},
    blockedWords?: readonly string[],
  ): Promise<LiveHarness> {
    const h = await createLiveHarness({
      ...(blockedWords ? { blockedWords } : {}),
      references: {
        replies: {
          'r-1': { messageId: 'r-1', senderName: 'Alice', text: '被引用的原文', images: ['https://img/r1.png'], flags: ['语音'] },
          'r-overdue': { messageId: 'r-overdue', senderName: 'Old', text: '过期引用' },
        },
        forwards: {
          'f-1': [
            { senderName: 'Bob', text: '转发节点一' },
            { senderName: 'Carol', text: '转发节点二', images: ['https://img/f2.png'] },
          ],
          'f-expired': undefined as never,
        },
        ...references,
      },
    });
    cleanups.push(() => h.close());
    return h;
  }

  it('does not resolve reply/forward for observe_branch, and never calls the LLM', async () => {
    const h = await harness();
    await h.send(groupEvent({
      isAtBot: false,
      text: '旁听一条带引用和转发的消息',
      replyToId: 'r-1',
      forwardIds: ['f-1'],
    }));
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(h.referenceCalls).toEqual({ reply: 0, forward: 0 });
    expect(h.llm.calls).toHaveLength(0);
    expect(h.delivered).toHaveLength(0);
  });

  it('does not resolve references for SafetyGate-blocked messages', async () => {
    const h = await harness({}, ['敏感词']);
    await h.send(groupEvent({
      text: '这条包含敏感词',
      replyToId: 'r-1',
      forwardIds: ['f-1'],
    }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.referenceCalls).toEqual({ reply: 0, forward: 0 });
    expect(h.llm.calls).toHaveLength(0);
  });

  it('resolves after gates and injects into dynamic user context only (stablePrefix unchanged)', async () => {
    const h = await harness();
    await h.send(groupEvent({
      text: '看看这段引用和转发',
      replyToId: 'r-1',
      forwardIds: ['f-1'],
    }));
    await h.waitFor(() => h.llm.calls.length > 0);
    await h.waitFor(() => h.delivered.length > 0);

    expect(h.referenceCalls).toEqual({ reply: 1, forward: 1 });
    const user = userText(h);
    expect(user).toContain('被引用的原文');
    expect(user).toContain('[图片×1]');
    expect(user).toContain('Bob：转发节点一');
    expect(user).toContain('Carol：转发节点二');

    const system = systemText(h);
    expect(system).not.toContain('被引用的原文');
    expect(system).not.toContain('转发节点一');
    const stable = h.runner.lastStablePrefix(SCOPE) ?? '';
    expect(stable).not.toContain('被引用的原文');
    expect(stable).not.toContain('转发节点一');
  });

  it('degrades expired/unsupported references to clear placeholders and still commits a reply', async () => {
    const h = await harness({ failReply: true, failForward: true });
    await h.send(groupEvent({
      text: '引用和转发都过期了',
      replyToId: 'r-overdue',
      forwardIds: ['f-expired'],
    }));
    await h.waitFor(() => h.llm.calls.length > 0);
    await h.waitFor(() => h.delivered.length > 0);

    const user = userText(h);
    expect(user).toContain('[引用消息不可用]');
    expect(user).toContain('[合并转发内容已过期或拉取失败]');
    expect(h.delivered.length).toBeGreaterThan(0);
    // 主链完成：没有再次进入错误分支，模型仍被调用一次。
    expect(h.llm.calls).toHaveLength(1);
  });
});
