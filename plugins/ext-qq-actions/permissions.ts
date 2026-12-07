import type { Context, UnifiedMessageEvent } from '#kenshio/sdk';
import { ADMIN_DIRECT, HIGH_RISK } from './defs.ts';
import { isSafeStructuredMessage } from './params.ts';
import { checkTargetBinding, type PermissionTarget } from './target.ts';

/**
 * 权限模型（对齐 AstrBot `qq_enhance` 的"权限与确认机制"）：
 *
 * | 身份 | 可做什么 |
 * | :--- | :--- |
 * | 普通用户 | 只读查询、当前会话内的轻互动与安全结构化段 |
 * | 当前群管理员 | 配置允许时，管理**本群**的群管动作（禁言/踢人/改名片/公告/文件） |
 * | 当前群群主 | 同上，另含要求群主身份的动作（设置管理员、改头衔） |
 * | Bot 管理员 | 全局动作（好友申请、跨群、删除好友、主动发消息） |
 *
 * 三条硬规则：
 * 1. **调用者要有权限，机器人自己也要在该群有对应权限**（否则协议端会拒绝，提前拦下更清晰）；
 * 2. 群管动作默认只能作用于**当前会话所在的群**，跨群必须由 Bot 管理员发起且开启 `allowCrossGroup`；
 * 3. 权限校验发生在**审批之前**：无权限者连审批机会都没有。
 */

export type ActionRole = 'none' | 'group_admin' | 'group_owner' | 'bot_admin' | 'unknown';

export const ROLE_WEIGHT: Record<ActionRole, number> = {
  none: 0,
  group_admin: 1,
  group_owner: 2,
  bot_admin: 3,
  // 未登记动作没有身份可以满足它（fail-closed），权重必须低于任何真实身份。
  unknown: -1,
};

/** 每个动作要求的最低身份。 */
const ACTION_ROLE: Record<string, ActionRole> = {
  set_group_ban: 'group_admin',
  set_group_kick: 'group_admin',
  set_group_card: 'group_admin',
  set_group_whole_ban: 'group_admin',
  set_group_name: 'group_admin',
  set_group_admin: 'group_owner',
  set_group_special_title: 'group_owner',
  set_essence_msg: 'group_admin',
  delete_essence_msg: 'group_admin',
  delete_msg: 'group_admin',
  _send_group_notice: 'group_admin',
  _del_group_notice: 'group_admin',
  set_group_leave: 'bot_admin',
  set_qq_profile: 'bot_admin',
  set_qq_avatar: 'bot_admin',
  set_online_status: 'bot_admin',
  upload_private_file: 'bot_admin',
  upload_group_file: 'group_admin',
  delete_group_file: 'group_admin',
  set_group_portrait: 'group_admin',
  set_group_sign: 'group_admin',
  create_group_file_folder: 'group_admin',
  delete_group_folder: 'group_admin',
  move_group_file: 'group_admin',
  rename_group_file: 'group_admin',
  get_friend_list: 'bot_admin',
  get_group_list: 'bot_admin',
  get_recent_contact: 'bot_admin',
  get_stranger_info: 'bot_admin',
  delete_friend: 'bot_admin',
  set_friend_add_request: 'bot_admin',
  set_group_add_request: 'bot_admin',
  set_friend_remark: 'bot_admin',
  send_like: 'bot_admin',
  send_group_msg: 'none',
  send_private_msg: 'none',
  send_group_forward_msg: 'bot_admin',
  send_private_forward_msg: 'bot_admin',
  mark_msg_as_read: 'bot_admin',
  get_group_system_msg: 'bot_admin',
};

/**
 * 显式登记的"普通成员即可调用"动作（只读查询 + 戳一戳/贴表情这类低风险互动）。
 *
 * v2.1.10 起 `roleOf()` 不再对**未登记**动作默认返回 `'none'` 放行：
 * 未出现在 `ACTION_ROLE` / 本集合 / `HIGH_RISK` / `ADMIN_DIRECT` 的动作一律
 * `'unknown'`，由 `checkPermission()` fail-closed 拒绝。新增动作必须显式登记。
 */
const OPEN_ACTIONS: ReadonlySet<string> = new Set([
  // status 包
  'get_login_info', 'get_version_info', 'get_status', 'get_group_member_list',
  'get_group_member_info', 'can_send_image', 'can_send_record',
  'get_group_at_all_remain', 'get_group_honor_info', 'get_essence_msg_list', 'get_group_shut_list',
  'get_group_info_ex', 'get_group_info',
  // file / media 只读
  'get_group_file_system_info', 'get_group_root_files', 'get_group_files_by_folder', 'get_group_file_url',
  'get_private_file_url', 'get_image', 'get_record',
  // message 只读
  'get_msg', 'get_forward_msg', 'get_group_msg_history', 'get_friend_msg_history', '_get_group_notice',
  // 低风险互动（贴表情 / 戳一戳 / 打卡）
  'set_msg_emoji_like', 'friend_poke', 'send_poke', 'group_poke',
]);

export function roleOf(action: string): ActionRole {
  const declared = ACTION_ROLE[action];
  if (declared) return declared;
  if (OPEN_ACTIONS.has(action)) return 'none';
  if (HIGH_RISK.has(action) || ADMIN_DIRECT.has(action)) return 'group_admin';
  // 未登记动作：不再按 'none' 静默放行。
  return 'unknown';
}

export function describe(role: ActionRole): string {
  if (role === 'bot_admin') return 'Bot 管理员';
  if (role === 'group_owner') return '群主';
  if (role === 'group_admin') return '群管理员';
  if (role === 'unknown') return '未登记动作';
  return '普通成员';
}

export interface PermissionConfig {
  allowGroupAdmin: boolean;
  allowGroupOwner: boolean;
  allowCrossGroup: boolean;
}

export interface PermissionResult {
  ok: boolean;
  reason?: string;
  /** 是否走了"跨群/跨会话"路径（需要 Bot 管理员） */
  crossSession?: boolean;
}

/** 调用者身份（永远不是 `unknown`：未注册的调用者只是 `none`）。 */
export type CallerRole = Exclude<ActionRole, 'unknown'>;

/** 调用者身份：index.ts 在 message_id 归属校验里复用同一口径。 */
export function resolveCallerRole(ctx: Context, event: UnifiedMessageEvent | undefined): CallerRole {
  if (!event) return 'none';
  if (ctx.get('auth')?.isAdmin(event)) return 'bot_admin';
  if (event.chatType === 'group' && event.synthetic !== true) {
    if (event.senderRole === 'owner') return 'group_owner';
    if (event.senderRole === 'admin') return 'group_admin';
  }
  return 'none';
}

/**
 * 解析机器人自身在目标群的权限（缓存 5 分钟）。
 * 查询失败返回 `undefined`：无法判断时**不阻断**，但高危动作仍会走审批兜底。
 */
export function createBotRoleResolver(ctx: Context) {
  const cache = new Map<string, { role: ActionRole; at: number }>();
  const memberCache = new Map<string, { role: ActionRole; at: number }>();
  let selfId = '';
  const TTL_MS = 5 * 60_000;
  const MEMBER_TTL_MS = 60_000;
  const MAX_CACHE = 500;

  const adapterFor = (): string | undefined =>
    ctx.get('platform')?.listAdapters().find((item) => item.network === 'qq')?.id;

  const loadSelfId = async (): Promise<string> => {
    if (selfId) return selfId;
    const platform = ctx.get('platform');
    const adapterId = adapterFor();
    if (!platform || !adapterId) return '';
    const login = (await platform.callRawAction(adapterId, 'get_login_info', {})) as
      | { user_id?: unknown }
      | undefined;
    selfId = String(login?.user_id ?? '');
    return selfId;
  };

  const roleOfRaw = (raw: unknown): ActionRole | undefined => {
    const value = String(raw ?? '');
    if (value === 'owner') return 'group_owner';
    if (value === 'admin') return 'group_admin';
    if (value === 'member') return 'none';
    return undefined;
  };

  const botRoleIn = async (groupId: string): Promise<ActionRole | undefined> => {
    const hit = cache.get(groupId);
    if (hit && Date.now() - hit.at < TTL_MS) {
      // LRU：命中后移到队尾
      cache.delete(groupId);
      cache.set(groupId, hit);
      return hit.role;
    }
    try {
      const platform = ctx.get('platform');
      const adapterId = adapterFor();
      if (!platform || !adapterId) return undefined;
      await loadSelfId();
      if (!selfId) return undefined;
      const info = (await platform.callRawAction(adapterId, 'get_group_member_info', {
        group_id: Number(groupId) || groupId,
        user_id: Number(selfId) || selfId,
        no_cache: false,
      })) as { role?: unknown } | undefined;
      // 查不到 role 字段视为“无法判断”，不阻断（高危动作仍有审批兜底）。
      const role = roleOfRaw(info?.role);
      if (!role) return undefined;
      if (cache.size >= MAX_CACHE && !cache.has(groupId)) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(groupId, { role, at: Date.now() });
      return role;
    } catch {
      return undefined;
    }
  };

  /**
   * 目标成员身份：用于防止群管踢/禁言同级或群主。
   * 缺失 role 按普通成员处理；查询抛错返回 undefined，由调用方 fail-closed。
   */
  const memberRoleIn = async (groupId: string, userId: string, freshAdapterId?: string): Promise<ActionRole | undefined> => {
    const adapterId = freshAdapterId ?? adapterFor();
    const key = `${adapterId}:${groupId}:${userId}`;
    const hit = memberCache.get(key);
    if (!freshAdapterId && hit && Date.now() - hit.at < MEMBER_TTL_MS) return hit.role;
    try {
      const platform = ctx.get('platform');
      if (!platform || !adapterId) return undefined;
      const info = (await platform.callRawAction(adapterId, 'get_group_member_info', {
        group_id: Number(groupId) || groupId,
        user_id: Number(userId) || userId,
        no_cache: true,
      })) as { role?: unknown } | undefined;
      if (!info || typeof info !== 'object') return undefined;
      const role = roleOfRaw(info.role);
      if (!role) return undefined;
      if (memberCache.size >= MAX_CACHE && !memberCache.has(key)) {
        const oldest = memberCache.keys().next().value;
        if (oldest !== undefined) memberCache.delete(oldest);
      }
      memberCache.set(key, { role, at: Date.now() });
      return role;
    } catch {
      return undefined;
    }
  };

  return { botRoleIn, memberRoleIn };
}

const TARGET_MEMBER_ACTIONS = new Set([
  'set_group_ban',
  'set_group_kick',
  'set_group_card',
  'set_group_special_title',
]);

function checkStructuredSend(params: {
  action: string;
  caller: CallerRole;
  event?: UnifiedMessageEvent;
  target?: PermissionTarget;
  args?: Record<string, unknown>;
}): PermissionResult | undefined {
  const { action, caller, event, target, args } = params;
  if (action !== 'send_group_msg' && action !== 'send_private_msg') return undefined;
  if (caller === 'bot_admin') return undefined;
  const sameSession = action === 'send_group_msg'
    ? event?.chatType === 'group' && Boolean(event.groupId) && (target?.groupId ?? event.groupId) === event.groupId
    : event?.chatType === 'private' && Boolean(event.senderId) && (target?.userId ?? event.senderId) === event.senderId;
  if (!sameSession) {
    return { ok: false, reason: `${action} 跨会话主动发送仅限 Bot 管理员。` };
  }
  if (!args || !isSafeStructuredMessage(args)) {
    return {
      ok: false,
      reason: `${action} 普通成员仅可发送 dice/rps/face/share/music 安全结构化段；文本与媒体请用普通回复。`,
    };
  }
  return { ok: true };
}

export function checkPermission(params: {
  ctx: Context;
  action: string;
  event?: UnifiedMessageEvent;
  config: PermissionConfig;
  botRoleIn: (groupId: string) => Promise<ActionRole | undefined>;
  memberRoleIn?: (groupId: string, userId: string) => Promise<ActionRole | undefined>;
  /** 工具入参里的显式目标；只读动作同样必须绑定当前会话 */
  target?: PermissionTarget;
  /** 工具原始入参；用于判断 qq_send 的安全结构化段。 */
  args?: Record<string, unknown>;
}): Promise<PermissionResult> | PermissionResult {
  const { ctx, action, event, config, botRoleIn, memberRoleIn, target, args } = params;
  const caller = resolveCallerRole(ctx, event);

  // 目标绑定先于角色校验：否则 params.ts 的"入参优先"会把动作发到别的群/用户
  const binding = checkTargetBinding({
    action,
    target: target ?? {},
    caller,
    event,
    allowCrossGroup: config.allowCrossGroup,
  });
  if (!binding.ok) return binding;

  // 私聊戳一戳只能作用于当前会话对端；Bot 管理员保留跨会话运营例外。
  // 群聊仍由群绑定与成员校验约束。
  if (
    event?.chatType === 'private' &&
    (action === 'friend_poke' || action === 'send_poke') &&
    caller !== 'bot_admin' &&
    (!target?.userId || target.userId !== event.senderId)
  ) {
    return { ok: false, reason: `${action} 在私聊中只能戳当前会话对象。` };
  }

  // 私聊给自己点赞、查询自己的资料属于普通成员能力；他人仍走 Bot 管理员。
  if (
    action === 'send_like' &&
    event?.chatType === 'private' &&
    target?.userId &&
    target.userId === event.senderId
  ) {
    return binding;
  }
  if (action === 'get_stranger_info' && target?.userId && target.userId === event?.senderId) {
    return binding;
  }

  const structuredSend = checkStructuredSend({ action, caller, event, target, args });
  if (structuredSend) return structuredSend;

  const required = roleOf(action);
  // 未登记动作 fail-closed：既没有最低身份可以对照，也没有"默认放行"的余地。
  if (required === 'unknown') {
    return {
      ok: false,
      reason: `${action} 未登记在权限表中，已按 fail-closed 拒绝（新增动作需在 permissions.ts 显式登记）。`,
    };
  }
  if (required === 'none') return binding;

  if (required === 'bot_admin') {
    return caller === 'bot_admin'
      ? { ok: true }
      : { ok: false, reason: `${action} 仅限 Bot 管理员执行（当前身份：${describe(caller)}）。` };
  }

  // 群管类动作：目标群优先取入参（Bot 管理员跨群时），否则当前群
  const targetGroup = String(target?.groupId ?? event?.groupId ?? '');
  if (!event || !targetGroup) {
    return { ok: false, reason: `${action} 必须在目标群内触发（当前不在群聊）。` };
  }
  // Bot 管理员可从私聊显式指定 group_id 跨群（allowCrossGroup 已由目标绑定校验）。
  if (event.chatType !== 'group' && caller !== 'bot_admin') {
    return { ok: false, reason: `${action} 必须在目标群内触发（当前不在群聊）。` };
  }
  if (caller !== 'bot_admin' && required === 'group_owner' && !config.allowGroupOwner) {
    return { ok: false, reason: `${action} 需要群主身份，且「允许群主管理」已关闭。` };
  }
  if (required === 'group_admin' && !config.allowGroupAdmin && caller !== 'group_owner' && caller !== 'bot_admin') {
    return { ok: false, reason: `${action} 需要群管理员身份，且「允许群管理员操作」已关闭。` };
  }

  if (ROLE_WEIGHT[caller] < ROLE_WEIGHT[required]) {
    return { ok: false, reason: `权限不足：${action} 需要${describe(required)}，当前身份为${describe(caller)}。` };
  }

  return (async (): Promise<PermissionResult> => {
    // 目标成员层级校验：群管不能操作同级或更高身份（群主/管理员）。
    if (caller !== 'bot_admin' && TARGET_MEMBER_ACTIONS.has(action)) {
      const targetUserId = target?.userId;
      if (!targetUserId) return { ok: false, reason: `${action} 缺少目标成员 user_id。` };
      if (!memberRoleIn) return { ok: false, reason: `${action} 无法校验目标成员身份，已按 fail-closed 拒绝。` };
      const targetRole = await memberRoleIn(targetGroup, targetUserId);
      if (!targetRole) {
        return { ok: false, reason: `${action} 无法确认目标成员身份，已按 fail-closed 拒绝。` };
      }
      if (ROLE_WEIGHT[targetRole] >= ROLE_WEIGHT[caller]) {
        return {
          ok: false,
          reason: `拒绝 ${action}：目标成员是${describe(targetRole)}，不能操作同级或更高身份的成员。`,
        };
      }
    }

    // 机器人自己也要有对应权限（查不到就不阻断，交给协议端与审批兜底）
    const botRole = await botRoleIn(targetGroup);
    if (!botRole) return { ok: true };
    if (ROLE_WEIGHT[botRole] < ROLE_WEIGHT[required]) {
      return {
        ok: false,
        reason: `机器人在本群的身份是${describe(botRole)}，不足以执行 ${action}（需要${describe(required)}或更高）。`,
      };
    }
    return { ok: true };
  })();
}
