export type ClaimVisibility = 'private' | 'group_shared' | 'public';

/**
 * 新建事实的默认可见性。
 *
 * 隐私墙（`src/ledger/privacy.ts`）对私聊 viewer 只放行 `public` 与"同作用域的 private"，
 * 因此 `qq:private:*` 作用域里写 `group_shared` 的 claim 连作者自己都读不回来。
 * 这里按作用域给出安全默认值：私聊 → private，群聊 → group_shared。
 * 非法/空作用域一律回落 private（宁可少共享，不可误共享）。
 */
export function defaultClaimVisibility(scopeKey: string): ClaimVisibility {
  const key = String(scopeKey ?? '');
  if (!key) return 'private';
  if (key.includes(':private:')) return 'private';
  if (key.includes(':group:')) return 'group_shared';
  return 'private';
}
