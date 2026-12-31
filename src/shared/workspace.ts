import crypto from 'node:crypto';
import path from 'node:path';
import type { UnifiedMessageEvent } from '../contracts.ts';

/** `scopeKey` → 工作区目录名（不可逆哈希，跨会话物理隔离）。 */
export function scopeHashOf(scopeKey: string): string {
  return crypto.createHash('sha256').update(String(scopeKey)).digest('hex').slice(0, 16);
}

export function workspaceDirOf(dataDir: string, scopeKey: string): string {
  return path.join(path.resolve(dataDir), 'workspaces', scopeHashOf(scopeKey));
}

/**
 * 与内核 `scopeKeyOf()` 对齐的插件侧推导（业务插件禁止深引 `src/engine/**`）。
 * 规则：显式 `event.scopeKey` > 三段式 `sessionId` > `<network>:<chatType>:<target>`。
 */
export function scopeKeyOfEvent(event: UnifiedMessageEvent): string {
  if (event.scopeKey) return String(event.scopeKey);
  const parts = String(event.sessionId ?? '').split(':');
  if (parts.length >= 3) return parts.join(':');
  const network = event.platform === 'webchat' || event.platform === 'web' ? 'web' : 'qq';
  const chatType = event.chatType === 'private' ? 'private' : 'group';
  const sessionId = String(event.sessionId ?? '');
  const tail = sessionId.slice(sessionId.lastIndexOf(':') + 1);
  const target = chatType === 'group' ? (event.groupId ?? tail) : (tail || event.senderId);
  return `${network}:${chatType}:${target || 'unknown'}`;
}
