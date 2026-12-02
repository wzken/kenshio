import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../src/contracts.ts';
import {
  AUDIO_TOKEN_ESTIMATE,
  IMAGE_TOKEN_ESTIMATE,
  estimateChatTokens,
  estimateContentTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateTextTokens,
  estimateTokens,
} from '../../src/engine/token-estimate.ts';

describe('IM-aware token estimate', () => {
  it('按 CJK 0.6 / Emoji 2 / 其它 0.3 估算并向上取整', () => {
    expect(estimateTextTokens('你好')).toBe(2);
    expect(estimateTextTokens('hello')).toBe(2);
    expect(estimateTextTokens('😀')).toBe(2);
    expect(estimateTextTokens('你a😀')).toBe(3);
  });

  it('图片与音频按固定 token 计数', () => {
    expect(estimateTokens({ images: 2 })).toBe(IMAGE_TOKEN_ESTIMATE * 2);
    expect(estimateTokens({ audios: 1 })).toBe(AUDIO_TOKEN_ESTIMATE);
    expect(estimateContentTokens([
      { type: 'text', text: 'hi' },
      { type: 'image', path: '/tmp/a.png' },
    ])).toBe(IMAGE_TOKEN_ESTIMATE + 1);
  });

  it('toolCalls JSON 计入估算', () => {
    const toolCalls = [{ id: 'c1', name: 'calc', args: { beta: 2, alpha: 1 } }];
    expect(estimateTokens({ toolCalls })).toBe(estimateTextTokens(JSON.stringify(toolCalls)));

    const message: ChatMessage = {
      role: 'assistant',
      content: '',
      reasoning: 'think',
      toolCalls,
    };
    expect(estimateMessageTokens(message)).toBe(
      estimateTextTokens('think') + estimateTextTokens(JSON.stringify(toolCalls)),
    );
  });

  it('聚合 system 与 messages', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: 'hello' },
    ];
    expect(estimateMessagesTokens(messages)).toBe(4);
    expect(estimateChatTokens({
      systemPrompt: 'sys',
      messages,
    })).toBe(estimateTextTokens('sys') + 4);
    expect(estimateChatTokens({
      systemBlocks: [{ text: 'sys' }, { text: 'stem' }],
      messages,
    })).toBe(estimateTextTokens('sys\nstem') + 4);
  });
});
