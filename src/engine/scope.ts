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

/** 平台 → 逻辑记忆域；已知别名共用同一个网络。 */
export function networkOfPlatform(platform: string | undefined): string {
  const normalized = platform?.trim() ?? '';
  if (!normalized) return 'qq';
  if (!/^[A-Za-z0-9_-]+$/.test(normalized)) throw new Error('Invalid platform name');
  const name = normalized.toLowerCase();
  if (name === 'webchat') return 'web';
  if (name === 'onebot') return 'qq';
  if (/^onebot-[a-z][a-z0-9_]{0,23}$/.test(name)) return `qq-${name.slice('onebot-'.length)}`;
  if (name === 'tg') return 'telegram';
  return name;
}

/** 内置适配器只在挂载时确定路由；策略热更新不得改变已注册的身份。 */
export function botInstanceRoute(protocol: 'onebot' | 'telegram', instanceId?: string) {
  if (instanceId !== undefined && (typeof instanceId !== 'string' || !/^[a-z][a-z0-9_]{0,23}$/.test(instanceId))) {
    throw new Error('Invalid bot instanceId');
  }
  const adapterId = instanceId === undefined ? protocol : `${protocol}-${instanceId}`;
  return { adapterId, network: networkOfPlatform(adapterId) } as const;
}

function tailAfterColon(sessionId: string): string | undefined {
  const idx = /^(?:group|private):/.test(sessionId) ? sessionId.indexOf(':') : sessionId.lastIndexOf(':');
  return idx >= 0 && idx < sessionId.length - 1 ? sessionId.slice(idx + 1) : undefined;
}

/** 三段式会话键保留目标，但以事件平台为网络来源。 */
function scopeFromSessionId(sessionId: string | undefined, platform: string | undefined): ScopeKey | undefined {
  if (!sessionId) return undefined;
  const parts = String(sessionId).split(':');
  if (parts.length < 3) return undefined;
  const [network, chatType, ...rest] = parts;
  if (!network || !/^[A-Za-z0-9_-]+$/.test(network)) return undefined;
  if (chatType !== 'group' && chatType !== 'private') return undefined;
  const target = rest.join(':');
  return target ? `${networkOfPlatform(platform || network)}:${chatType}:${target}` : undefined;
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
  const fromSession = /^(?:group|private):/.test(event.sessionId) ? undefined : scopeFromSessionId(event.sessionId, event.platform);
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
  const [network = 'unknown', keyChatType] = scopeKey.split(':');
  const chatType = (keyChatType === 'private' ? 'private' : 'group') as ChatType;
  return {
    scopeKey,
    network,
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
  if (/^(?:qq|telegram)-[a-z][a-z0-9_]{0,23}:/.test(scopeKey)) return scopeKey;
  const parts = String(scopeKey).split(':');
  return parts.length >= 3 ? `${parts[1]}:${parts.slice(2).join(':')}` : String(scopeKey);
}

export function impulseFromEvent(event: UnifiedMessageEvent, now = Date.now()): UnifiedImpulse {
  const { scopeKey, chatType, network } = viewerOf(event, now);
  return {
    id: `impulse-${randomUUID()}`,
    kind: 'message',
    scopeKey,
    chatType,
    network,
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
    meta: {
      origin: event.synthetic !== true || event.humanInput === true ? 'inbound' : 'synthetic',
      ...((event.chatType === 'group' || event.platform?.startsWith('telegram')) && event.threadId ? { threadId: event.threadId } : {}),
      ...(event.replyToId ? { replyToMessageId: event.replyToId } : {}),
    },
  };
}
