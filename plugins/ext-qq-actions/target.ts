import type { UnifiedMessageEvent } from '../../src/contracts.ts';

/**
 * 目标绑定（P0-1 / v2.1.10）：
 *
 * `params.ts` 发给协议端的 `group_id/user_id` 是"入参优先"，而权限校验只看
 * `event.groupId`。模型可控的目标必须在这里再绑定一次：
 *
 * 1. 显式 `group_id` 与当前群不一致：非 Bot 管理员直接拒绝；Bot 管理员还需
 *    `allowCrossGroup === true`（缺失按 false）；
 * 2. 私聊会话类动作（好友历史 / 私聊文件）的 `user_id`：非 Bot 管理员只能是本人
 *    （`event.senderId`），即 `get_friend_msg_history` 至少要求"本人或 Bot 管理员"；
 * 3. **只带 `message_id` 的动作必须反查归属**（v2.1.10）：
 *    - 写动作（撤回 / 设、取消精华 / 贴表情）在执行前调用 `get_msg` 反查
 *      `message_type/group_id/user_id`，与当前会话严格比对；
 *    - 读动作（`get_msg` / `get_forward_msg`）在把结果回给模型前复核；
 *    - 私聊会话只允许当前私聊双方的消息（任何群消息/他人私聊一律拒绝）；
 *    - 群聊会话在 `allowCrossGroup === false` 时要求 `group_id` 严格等于当前群；
 *    - 查不到归属一律 fail-closed（旧实现的"私聊直接放行"短路已删除）。
 */
export interface PermissionTarget {
  groupId?: string;
  userId?: string;
}

export interface TargetBindingInput {
  action: string;
  target: PermissionTarget;
  caller: 'none' | 'group_admin' | 'group_owner' | 'bot_admin';
  event?: UnifiedMessageEvent;
  allowCrossGroup: boolean;
}

export interface TargetBindingResult {
  ok: boolean;
  reason?: string;
  /** 是否走了"跨群"路径（需要 Bot 管理员 + allowCrossGroup） */
  crossSession?: boolean;
}

/** user_id 指向"与 Bot 的私聊对象"的动作；其余带 user_id 的动作是群内成员操作。 */
const PRIVATE_SESSION_ACTIONS = new Set([
  'get_friend_msg_history',
  'get_private_file_url',
  'upload_private_file',
  'send_private_msg',
]);

/** 需要"执行前反查归属"的 message_id 写动作（撤回不可恢复，精华/贴表情同样会改写别的群）。 */
const MESSAGE_WRITE_ACTIONS = new Set([
  'delete_msg',
  'set_essence_msg',
  'delete_essence_msg',
  'set_msg_emoji_like',
]);

/** 需要"返回结果前复核归属"的 message_id 读动作。 */
const MESSAGE_READ_ACTIONS = new Set(['get_msg', 'get_forward_msg']);

export type MessageActionKind = 'read' | 'write';

/** `undefined` = 该动作不以 message_id 为目标（走普通目标绑定）。 */
export function messageActionKind(action: string): MessageActionKind | undefined {
  if (MESSAGE_WRITE_ACTIONS.has(action)) return 'write';
  if (MESSAGE_READ_ACTIONS.has(action)) return 'read';
  return undefined;
}

/** 归属比对用的会话引用：`group:<gid>` / `private:<uid>`。 */
export interface SessionRef {
  chatType: 'group' | 'private';
  id: string;
}

const asId = (value: unknown): string | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim()) return value.trim();
  return undefined;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** 只取工具入参里的显式目标；event 是"当前会话"，不是目标，不做兜底。 */
export function resolveTarget(args: Record<string, unknown>): PermissionTarget {
  const target: PermissionTarget = {};
  const groupId = asId(args.group_id);
  const userId = asId(args.user_id);
  if (groupId) target.groupId = groupId;
  if (userId) target.userId = userId;
  return target;
}

/** 消息 id 类动作的目标 id：`get_forward_msg` 用 `id/res_id`，其余用 `message_id`。 */
export function messageTargetId(action: string, args: Record<string, unknown>): string | undefined {
  if (action === 'get_forward_msg') {
    return asId(args.id) ?? asId(args.res_id) ?? asId(args.message_id);
  }
  return asId(args.message_id);
}

/** 合并转发来源必须来自本轮入站的 forwardIds，避免任意 res_id 读取跨会话内容。 */
export function isForwardSourceTrusted(action: string, args: Record<string, unknown>, event?: UnifiedMessageEvent): boolean {
  if (action !== 'get_forward_msg') return false;
  const targetId = messageTargetId(action, args);
  if (!targetId) return false;
  return (event?.forwardIds ?? []).some((id) => String(id).trim() === targetId);
}

export function sessionRefOf(event?: UnifiedMessageEvent): SessionRef | undefined {
  if (!event) return undefined;
  const sessionId = String(event.sessionId ?? '');
  if (sessionId.startsWith('group:')) {
    const id = asId(event.groupId) ?? sessionId.slice('group:'.length);
    return id ? { chatType: 'group', id } : undefined;
  }
  if (sessionId.startsWith('private:')) {
    const id = asId(event.senderId) ?? sessionId.slice('private:'.length);
    return id ? { chatType: 'private', id } : undefined;
  }
  // OneBot 标准 sessionId 之外（如 webchat）没有可验证的会话归属 → 不猜，交给调用方拒绝。
  if (event.chatType === 'group') {
    const id = asId(event.groupId);
    return id ? { chatType: 'group', id } : undefined;
  }
  return undefined;
}

export function sessionRefOfSessionId(sessionId: string): SessionRef | undefined {
  const raw = String(sessionId ?? '');
  const match = raw.match(/^(group|private):(.+)$/);
  if (!match) return undefined;
  const id = asId(match[2]);
  return id ? { chatType: match[1] as 'group' | 'private', id } : undefined;
}

/** 协议端 `get_msg` / 转发节点里可用的归属字段。 */
export interface MessageOwnership {
  messageType: 'group' | 'private' | 'unknown';
  groupId?: string;
  /** 群消息的发送者 / 私聊消息的会话对端（OneBot 的 `user_id`）。 */
  senderId?: string;
}

function ownershipOfPayload(value: unknown): MessageOwnership | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const data = asRecord(record.data) ?? record;
  const groupId = asId(data.group_id);
  const rawType = typeof data.message_type === 'string' ? data.message_type : '';
  const sender = asRecord(data.sender);
  const senderId = asId(data.user_id) ?? (sender ? asId(sender.user_id) : undefined);
  const messageType: MessageOwnership['messageType'] =
    rawType === 'group' || rawType === 'private' ? rawType : groupId ? 'group' : 'unknown';
  if (messageType === 'unknown' && !groupId && !senderId) return undefined;
  return {
    messageType,
    ...(groupId ? { groupId } : {}),
    ...(senderId ? { senderId } : {}),
  };
}

/** 从单条消息结果中取归属（`get_msg` 与写动作反查共用）。 */
export function ownershipOfMessageResult(result: unknown): MessageOwnership | undefined {
  return ownershipOfPayload(result);
}

/** 从 `get_forward_msg` 结果里收集每个节点可用的归属。 */
export function ownershipsOfForwardResult(result: unknown): MessageOwnership[] {
  const record = asRecord(result);
  if (!record) return [];
  const data = asRecord(record.data) ?? record;
  const nodes: unknown[] = [];
  const pushNodes = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    for (const item of value) {
      const itemRecord = asRecord(item);
      if (!itemRecord) continue;
      // 合并转发节点可能是 `{ type:'node', data:{...} }`，也可能是裸消息对象。
      nodes.push(asRecord(itemRecord.data) ?? itemRecord);
    }
  };
  pushNodes(data.messages);
  pushNodes(data.message);
  if (data !== record) pushNodes(record.messages);
  const out: MessageOwnership[] = [];
  for (const node of nodes) {
    const ownership = ownershipOfPayload(node);
    // 节点没有任何 group_id/类型证据时保留一个 unknown 占位；
    // 仅当调用方已证明转发来源属于本轮入站 forwardIds 时才可放行。
    out.push(ownership ?? { messageType: 'unknown' });
  }
  return out;
}

export interface OwnershipCheckInput {
  action: string;
  ownerships: readonly MessageOwnership[];
  session: SessionRef | undefined;
  allowCrossGroup: boolean;
  /** 请求阶段已由 Bot 管理员 + allowCrossGroup 放行的跨群路径（仅审批重放使用）。 */
  allowCrossSession?: boolean;
  /**
   * 合并转发节点常缺少 group_id；仅当调用方已证明来源属于本轮入站 forwardIds
   * 时允许这类节点，明确的跨群/私聊归属仍会被拦截。
   */
  allowUnownedNodes?: boolean;
}

/**
 * 归属比对（fail-closed）。返回非空文案表示拒绝，该文案直接回给用户/模型。
 *
 * - 私聊：**任何**一条归属不是"本私聊对端"的消息都拒绝；查不到归属拒绝；
 * - 群聊：`allowCrossGroup=false` 时要求 `group_id === 当前群`；私聊消息与其他群
 *   消息一律拒绝；没有任何归属证据同样拒绝（不能凭空相信 res_id）。
 */
export function checkMessageOwnership(input: OwnershipCheckInput): string | undefined {
  const { action, ownerships, session, allowCrossGroup, allowCrossSession, allowUnownedNodes } = input;
  if (!session) return `拒绝 ${action}：当前会话缺少可验证的会话归属。`;
  if (ownerships.length === 0) return `拒绝 ${action}：无法确认目标消息的归属，已按 fail-closed 拒绝。`;

  if (session.chatType === 'private') {
    for (const ownership of ownerships) {
      if (ownership.messageType !== 'private') {
        return `拒绝 ${action}：私聊会话不得读取或操作群消息/他人私聊消息。`;
      }
      if (!ownership.senderId || ownership.senderId !== session.id) {
        return `拒绝 ${action}：目标消息不属于当前私聊会话。`;
      }
    }
    return undefined;
  }

  let verified = 0;
  let unowned = 0;
  for (const ownership of ownerships) {
    if (ownership.messageType === 'private') {
      return `拒绝 ${action}：群聊会话不得读取或操作私聊消息。`;
    }
    if (!ownership.groupId) {
      if (allowUnownedNodes === true) {
        unowned += 1;
        continue;
      }
      continue;
    }
    if (ownership.groupId !== session.id && !(allowCrossGroup === true && allowCrossSession === true)) {
      return `拒绝 ${action}：目标消息属于其他群（${ownership.groupId}），仅限当前群会话。`;
    }
    verified += 1;
  }
  if (verified === 0 && !(allowUnownedNodes === true && unowned > 0)) {
    return `拒绝 ${action}：无法确认目标消息属于当前群，已按 fail-closed 拒绝。`;
  }
  return undefined;
}

export function checkTargetBinding(input: TargetBindingInput): TargetBindingResult {
  const { action, target, caller, event, allowCrossGroup } = input;
  const isBotAdmin = caller === 'bot_admin';
  const currentGroup = event?.chatType === 'group' ? asId(event.groupId) : undefined;
  let crossSession = false;

  if (target.groupId && target.groupId !== currentGroup) {
    if (!isBotAdmin) return { ok: false, reason: `${action} 只能作用于当前群会话。` };
    if (allowCrossGroup !== true) {
      return { ok: false, reason: `${action} 跨群操作需要 Bot 管理员并开启 allowCrossGroup。` };
    }
    crossSession = true;
  }

  if (target.userId && PRIVATE_SESSION_ACTIONS.has(action) && !isBotAdmin && target.userId !== asId(event?.senderId)) {
    return { ok: false, reason: `${action} 只能读取/操作自己的会话。` };
  }

  return crossSession ? { ok: true, crossSession } : { ok: true };
}

/**
 * 兼容旧调用点的结果复核入口：只处理 message_id 类**读**动作。
 * 私聊不再短路放行（旧实现的 `event?.chatType !== 'group'` 直接 return 已删除）。
 */
export function verifyResultBinding(
  action: string,
  result: unknown,
  event?: UnifiedMessageEvent,
  options: { allowCrossGroup?: boolean; allowUnownedNodes?: boolean } = {},
): string | undefined {
  if (messageActionKind(action) !== 'read') return undefined;
  const ownerships =
    action === 'get_forward_msg'
      ? ownershipsOfForwardResult(result)
      : (() => {
          const single = ownershipOfMessageResult(result);
          return single ? [single] : [];
        })();
  const session = sessionRefOf(event);
  return checkMessageOwnership({
    action,
    ownerships,
    session,
    allowCrossGroup: options.allowCrossGroup === true,
    allowCrossSession: options.allowCrossGroup === true,
    allowUnownedNodes: action === 'get_forward_msg' && options.allowUnownedNodes === true,
  });
}
