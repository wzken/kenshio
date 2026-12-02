import { describe, expect, it } from 'vitest';
import { defaultClaimVisibility } from '../../web/src/lib/claim-visibility.ts';

/**
 * 私聊写事实不可见的回归护栏：
 * 隐私墙对私聊 viewer 只放行 `public` 与"同作用域 private"，
 * 所以 `qq:private:*` 作用域下新建 claim 的默认可见性必须是 private。
 */
describe('STUDIO-02 Space Lens 事实默认可见性', () => {
  it('STUDIO-02: 私聊作用域默认 private（作者本人能读回）', () => {
    expect(defaultClaimVisibility('qq:private:10086')).toBe('private');
    expect(defaultClaimVisibility('web:private:u1')).toBe('private');
    expect(defaultClaimVisibility('milky:private:abcdef')).toBe('private');
  });

  it('STUDIO-02: 群聊作用域默认 group_shared', () => {
    expect(defaultClaimVisibility('qq:group:100')).toBe('group_shared');
    expect(defaultClaimVisibility('web:group:200')).toBe('group_shared');
    expect(defaultClaimVisibility('milky:group:987654321')).toBe('group_shared');
  });

  it('STUDIO-02: 空串与非法作用域一律回落 private，绝不默认群内共享', () => {
    expect(defaultClaimVisibility('')).toBe('private');
    expect(defaultClaimVisibility('   ')).toBe('private');
    expect(defaultClaimVisibility('garbage')).toBe('private');
    expect(defaultClaimVisibility('qq:channel:1')).toBe('private');
    // 两种关键字同时出现时以私聊为准（宁可少共享，不可误共享）
    expect(defaultClaimVisibility('qq:private:x:group:y')).toBe('private');
  });
});
