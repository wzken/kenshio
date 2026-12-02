import { randomUUID } from 'node:crypto';
import type {
  ChatType,
  PrivacyViewer,
  ScopeKey,
  UnifiedImpulse,
  UnifiedMessageEvent,
  Visibility,
} from '../contracts.ts';

/**
 * `sessionId` → `scopeKey` 的唯一派生点。
 *
 * 全仓只有这里允许"从事件猜作用域"。其它模块一律接收现成的 `ScopeKey`：
 * 账本、媒体、隐私墙都要求 `<network>:<chatType>:<targetId>` 三段式，
 * 把 `group:123` 直接当 scopeKey 传进去会被隐私墙 fail-closed（`1 = 0`）。
 */

/** 平台 → 逻辑记忆域。`webchat` 只作为适配器 ID，不进 scopeKey。 */
export function networkOfPlatform(platform: string | undefined): string {
  if (!platform) return 'qq';
  const normalized = platform.trim().toLowerCase();
  if (normalized === 'webchat' || normalized === 'web') return 'web';
  return 'qq';
}

function tailAfterColon(sessionId: string): string | undefined {
  const idx = sessionId.lastIndexOf(':');
  return idx >= 0 && idx < sessionId.length - 1 ? sessionId.slice(idx + 1) : undefined;
}

/** 已经是三段式（`qq:group:1` / `web:private:u1`）的会话键可直接作为 scopeKey。 */
function scopeFromSessionId(sessionId: string | undefined): ScopeKey | undefined {
  if (!sessionId) return undefined;
  const parts = String(sessionId).split(':');
  if (parts.length < 3) return undefined;
  const [network, chatType, ...rest] = parts;
  if (!network || !/^[A-Za-z0-9_-]+$/.test(network)) return undefined;
  if (chatType !== 'group' && chatType !== 'private') return undefined;
  const target = rest.join(':');
  return target ? (`${network}:${chatType}:${target}` as ScopeKey) : undefined;
}

function chatTypeOf(event: UnifiedMessageEvent): ChatType {
  if (event.chatType === 'group' || event.chatType === 'private') return event.chatType;
  const sessionId = String(event.sessionId ?? '');
  if (sessionId.startsWith('private:')) return 'private';
  if (sessionId.startsWith('group:')) return 'group';
  return 'group';
}

export function scopeKeyOf(event: UnifiedMessageEvent): ScopeKey {
  if (event.scopeKey) return event.scopeKey;
  // 适配器/测试可能已经给了三段式 sessionId（如 `qq:group:1`），直接用。
  const fromSession = scopeFromSessionId(event.sessionId);
  if (fromSession) return fromSession;
  const network = networkOfPlatform(event.platform);
  const chatType = chatTypeOf(event);
  // 私聊优先用 sessionId 尾段：WebChat 测试台的 sessionId 与 senderId 可以不同，
  // 回包必须回到"客户端正在监听的那个会话"，否则网页对话收不到回复。
  const target = chatType === 'group'
    ? event.groupId ?? tailAfterColon(event.sessionId) ?? 'unknown'
    : tailAfterColon(event.sessionId) || event.senderId || 'unknown';
  return `${network}:${chatType}:${target}` as ScopeKey;
}

export function viewerOf(event: UnifiedMessageEvent, now = Date.now()): PrivacyViewer {
  const scopeKey = scopeKeyOf(event);
  const [network, keyChatType] = scopeKey.split(':');
  const chatType = (keyChatType === 'private' ? 'private' : 'group') as ChatType;
  return {
    scopeKey,
    network: network ?? 'qq',
    chatType,
    ...(chatType === 'private' ? { uid: event.senderId } : {}),
    now,
  };
}

export function visibilityOfChat(chatType: ChatType): Visibility {
  return chatType === 'group' ? 'group_shared' : 'private';
}

/** 会话键（`group:<gid>`）——只给仍以 sessionId 为键的插件/历史使用。 */
export function sessionIdOfScope(scopeKey: ScopeKey): string {
  const parts = String(scopeKey).split(':');
  return parts.length >= 3 ? `${parts[1]}:${parts.slice(2).join(':')}` : String(scopeKey);
}

export function impulseFromEvent(event: UnifiedMessageEvent, now = Date.now()): UnifiedImpulse {
  const scopeKey = scopeKeyOf(event);
  const chatType = (scopeKey.split(':')[1] === 'private' ? 'private' : 'group') as ChatType;
  return {
    id: `impulse-${randomUUID()}`,
    kind: 'message',
    scopeKey,
    chatType,
    network: scopeKey.split(':')[0] ?? 'qq',
    ...(event.platform ? { adapterId: event.platform } : {}),
    ...(event.messageId ? { messageId: event.messageId } : {}),
    senderId: event.senderId,
    senderName: event.senderName,
    ...(event.senderRole ? { senderRole: event.senderRole } : {}),
    text: event.text,
    isAtBot: event.isAtBot === true,
    isReplyToBot: event.isReplyToBot === true,
    ...(event.observeOnly === true ? { observeOnly: true } : {}),
    ...(event.images?.length
      ? { images: event.images.map((image) => ({ ...(image.url ? { url: image.url } : {}), ...(image.path ? { path: image.path } : {}) })) }
      : {}),
    ...(event.quoted ? { quoted: event.quoted } : {}),
    receivedAt: now,
    ...(event.skipMemory === true ? { skipMemory: true } : {}),
  };
}
