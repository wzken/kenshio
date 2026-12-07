/** 只接受 `<network>:(group|private):<id>`。 */
export const SAFE_SCOPE_KEY_RE = /^([A-Za-z0-9_-]+):(group|private):([A-Za-z0-9_.:@-]+)$/;

/** 仅解析真实会话作用域，目标 ID 中的冒号原样保留。 */
export function parseScopeKey(scopeKey: unknown): { network: string; chatType: 'group' | 'private'; targetId: string } | undefined {
  const match = typeof scopeKey === 'string' ? SAFE_SCOPE_KEY_RE.exec(scopeKey) : null;
  if (!match) return undefined;
  const [, network, chatType, targetId] = match;
  if (!network || (chatType !== 'group' && chatType !== 'private') || !targetId) return undefined;
  return { network, chatType, targetId };
}
