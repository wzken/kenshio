import { expect, it, vi } from 'vitest';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { atomRows, groupEvent, privateEvent } from '../engine/live-harness.ts';
import { createPromptHarness } from './final-prompt-harness.ts';

interface WireRequest {
  messages: Array<{ role: string; content?: string }>;
  tools: unknown[];
}

it.each([
  { chat: '私聊', scopeKey: 'qq:private:u1', visibility: 'private', event: privateEvent },
  { chat: '群聊', scopeKey: 'qq:group:100', visibility: 'group_shared', event: groupEvent },
] as const)('保存 $chat 多轮 OpenAI 请求中的完整 messages', async ({ scopeKey, visibility, event }) => {
  const epoch = Date.UTC(2026, 0, 1);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(epoch);
  let h: Awaited<ReturnType<typeof createPromptHarness>> | undefined;
  const requests: WireRequest[] = [];
  const groupName = scopeKey.includes(':group:') ? '样品测试群' : undefined;
  try {
    h = await createPromptHarness({ baseUrl: 'https://prompt.test/v1' }, async (url, init) => {
      expect(url).toBe('https://prompt.test/v1/chat/completions');
      expect(typeof init?.body).toBe('string');
      requests.push(JSON.parse(String(init?.body)) as WireRequest);
      const message = requests.length === 1
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'fixture-save',
              type: 'function',
              function: {
                name: 'memory_save',
                arguments: JSON.stringify({ content: '样品编号是蓝鲸七号。', subjectKey: '样品编号' }),
              },
            }],
          }
        : { role: 'assistant', content: '已核对样品编号。' };
      return Response.json({ choices: [{ message, finish_reason: 'tool_calls' in message ? 'tool_calls' : 'stop' }] });
    });

    await h.send(event({ groupName, messageId: 'fixture-first', text: '请记住这个样品编号。' }));
    expect(h.delivered).toHaveLength(1);
    expect(atomRows(h.db, scopeKey).map(({ kind }) => kind)).toEqual(['utterance', 'claim', 'utterance']);

    vi.setSystemTime(epoch + 30_000);
    const effects = createEffectDispatcher({ db: h.db, platform: h.platform });
    const [receipt] = await effects.dispatch([
      { type: 'followup.schedule', scopeKey, visibility, dueAt: epoch + 60_000, reason: '调度标记：样品复核。' },
    ]);
    expect(receipt?.ok).toBe(true);

    vi.setSystemTime(epoch + 45_000);
    await h.send(event({
      groupName,
      messageId: 'fixture-second', text: '回顾一下样品编号。', replyToId: 'fixture-quote',
    }));
    expect(h.delivered).toHaveLength(2);
    expect(h.referenceCalls.reply).toBe(1);
    expect(requests).toHaveLength(3);

    const [first, toolReturn, second] = requests as [WireRequest, WireRequest, WireRequest];
    expect(toolReturn.messages.slice(-2).map(({ role }) => role)).toEqual(['assistant', 'tool']);
    for (const request of [toolReturn, second]) {
      expect(request.messages.filter(({ role }) => role === 'system')).toEqual([first.messages[0]]);
      expect(request.tools).toEqual(first.tools);
    }
    const recent = second.messages.find(({ content }) => content?.startsWith('### 近期现场窗'))?.content;
    expect(recent).toContain('Alice: 请记住这个样品编号。');
    expect(recent).toContain('助手: 已核对样品编号。');
    expect(recent).not.toMatch(/蓝鲸七号|调度标记|回顾一下/);
    const dynamic = second.messages.find(({ content }) => content?.startsWith('### 自动工作记忆'))?.content;
    // The user did not supply the number; the tool's assertion is not first-hand evidence.
    expect(dynamic).toContain('〔转述或推断〕样品编号是蓝鲸七号。');
    expect(dynamic).toContain('富化：[引用消息] Bob：先核对样品编号。');
    expect(dynamic).toContain('距上条：45 秒');
    expect(requests.map(({ messages }) => messages)).toMatchSnapshot();
  } finally {
    vi.useRealTimers();
    await h?.close();
  }
});
