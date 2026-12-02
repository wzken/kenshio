import { describe, expect, it } from 'vitest';
import { checkShadowReply } from '../../src/eval/shadow-rules.ts';

describe('shadow rules', () => {
  it('passes a short natural reply and flags nothing', () => {
    const result = checkShadowReply('行啊，今晚一起？', '今晚有人一起打本吗？');
    expect(result).toEqual({ flags: [], score: 5, hardFail: false });
  });

  it('hard-fails empty, too short, customer-service tone and markdown', () => {
    expect(checkShadowReply('', '你好')).toMatchObject({ hardFail: true });
    expect(checkShadowReply('喂', '你好')).toMatchObject({ hardFail: true, flags: ['too_short'] });
    expect(checkShadowReply('您好，请问有什么可以帮您的吗？', '在吗')).toMatchObject({ hardFail: true, flags: ['customer_service'] });
    expect(checkShadowReply('## 标题\n- 列表', '帮我整理')).toMatchObject({ hardFail: true, flags: ['markdown'] });
  });

  it('records soft flags for long replies and echoing the user', () => {
    const long = checkShadowReply('这是一段很长的回复。'.repeat(50), '随便聊聊');
    expect(long.flags).toContain('too_long');
    expect(long.hardFail).toBe(false);
    const echo = checkShadowReply('今晚有人一起打本吗缺个奶妈，算我一个', '今晚有人一起打本吗缺个奶妈');
    expect(echo.flags).toContain('echo_user');
    expect(echo.hardFail).toBe(false);
  });
});
