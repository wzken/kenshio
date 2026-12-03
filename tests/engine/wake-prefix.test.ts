import { describe, expect, it } from 'vitest';
import { executeSlashCommand, parseSlashCommand } from '../../src/engine/slash.ts';
import {
  matchChatWakePrefix,
  matchCommandPrefix,
  normalizeWakePrefixes,
  stripLeadingBotMention,
} from '../../src/engine/wake-prefix.ts';

describe('wake prefixes', () => {
  it('trims and deduplicates prefixes, sorts longest first, and defaults to slash', () => {
    expect(normalizeWakePrefixes([' ! ', '', '.', '!!', '！', '!', ' . '])).toEqual(['!!', '!', '.', '！']);
    expect(normalizeWakePrefixes([' '])).toEqual(['/']);
    expect(normalizeWakePrefixes()).toEqual(['/']);
    expect(matchCommandPrefix('  !!人格 参数', ['!', '!!'])).toEqual({ prefix: '!!', rest: '人格 参数' });
    expect(matchCommandPrefix('/人格', ['!'])).toBeUndefined();
    expect(matchCommandPrefix('  /人格')).toEqual({ prefix: '/', rest: '人格' });
  });

  it('strips only a known leading bot mention', () => {
    expect(stripLeadingBotMention('  @MyBot\t  !chat 你好', 'mybot')).toBe('!chat 你好');
    expect(stripLeadingBotMention('@MyBot', 'mybot')).toBe('');
    expect(stripLeadingBotMention('@Someone !chat 你好', 'mybot')).toBe('@Someone !chat 你好');
    expect(stripLeadingBotMention('@MyBot2 !chat 你好', 'mybot')).toBe('@MyBot2 !chat 你好');
    expect(stripLeadingBotMention('@MyBot !chat 你好')).toBe('@MyBot !chat 你好');
  });

  it.each([
    ['/chat  你好 ', '你好'],
    ['/chat你好', '你好'],
    ['/chat，继续', '，继续'],
    ['/chat\n 你好', '你好'],
    ['/chat', ''],
  ])('matches %s at an ASCII word boundary', (text, expected) => {
    expect(matchChatWakePrefix(text, undefined, ' chat ')).toEqual({ matched: true, strippedText: expected });
  });

  it.each([' /chatbot 你好', '/chat2 你好', '/chat_more 你好', '!chat 你好'])('rejects %s', (text) => {
    expect(matchChatWakePrefix(text, undefined, 'chat')).toEqual({ matched: false, strippedText: text });
  });

  it('accepts custom prefixes, gives precedence to the longest combination, and honors disabled chat wake', () => {
    expect(matchChatWakePrefix('  @Bot !!chat 你好', ['!', '!!'], 'chat', 'Bot'))
      .toEqual({ matched: true, strippedText: '你好' });
    expect(matchChatWakePrefix('!!!你', ['!', '!!'], '!'))
      .toEqual({ matched: true, strippedText: '你' });
    expect(matchChatWakePrefix('!问hello', ['!'], '问')).toEqual({ matched: true, strippedText: 'hello' });
    expect(matchChatWakePrefix(' /chat 你好 ', ['/'], ' ')).toEqual({ matched: false, strippedText: ' /chat 你好 ' });
  });

  it('retains structured command arguments and skip flags with a custom prefix', async () => {
    expect(parseSlashCommand('!!demo "two words" --count=2 --ready', ['!', '!!'])).toEqual({
      name: 'demo', _raw: '"two words" --count=2 --ready', args: { _0: 'two words', count: 2, ready: true },
    });
    expect(parseSlashCommand('/demo', ['!'])).toBeUndefined();
    await expect(executeSlashCommand('!demo', { demo: () => 'ok' }, ['!']))
      .resolves.toMatchObject({ result: 'ok', skipMemory: true, skipLlm: true });
  });
});
