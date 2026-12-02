/** 动作元数据、高危集合与参数工具（无副作用，便于单测与复用）。 */
export type Dialect = 'napcat' | 'snowluma' | 'unknown';
export interface PendingOp {
  id: string;
  action: string;
  params: Record<string, unknown>;
  sessionId: string;
  requesterId: string;
  /** 原始事件对应的适配器 id；高危动作重放时用它还原平台，而不是硬编码 onebot。 */
  adapterId?: string;
  /**
   * 请求阶段已由"Bot 管理员 + allowCrossGroup"放行的跨群路径（v2.1.10）。
   * 只有它为 true 时，审批重放的 message_id 归属校验才允许跨群。
   */
  allowCrossSession?: boolean;
  createdAt: number;
  expiresAt: number;
  /** 已被 /qq confirm 或后台续体处理，防止双执行 */
  settled?: boolean;
}
export interface AuditEntry {
  ts: string;
  id: string;
  action: string;
  params: Record<string, unknown>;
  sessionId: string;
  requesterId: string;
  actorId: string;
  status: 'executed' | 'failed' | 'cancelled';
  error?: string;
}

export const DEFAULT_PACKS = ['status', 'interact', 'message', 'group', 'request', 'send', 'friend'];
export const HIGH_RISK = new Set([
  'set_group_kick', 'set_group_ban', 'set_group_whole_ban', 'set_group_name', 'set_group_leave',
  'delete_friend', 'set_friend_add_request', 'set_group_add_request',
  // 消息销毁不可恢复：撤回也必须走审批（P0-1）
  'delete_msg',
  // 身份/权限/资料类：可逆但不该由模型自作主张（NapCat 标准动作）
  'set_group_admin', 'set_group_special_title', 'set_friend_remark',
  'set_qq_profile', 'set_qq_avatar', 'set_online_status', 'set_group_portrait', 'set_group_sign',
  'upload_group_file', 'delete_group_file', 'delete_group_folder', 'move_group_file', 'rename_group_file',
  'upload_private_file',
  // 群公告删除不可恢复，且此前漏判为普通动作（v2.1.5）
  '_del_group_notice',
]);
/**
 * 保留导出名供权限模块引用；群管动作的权限口径统一由 permissions.ts 的
 * ACTION_ROLE 决定，不再用“ADMIN_DIRECT 额外再卡一层 Bot 管理员”造成表与执行矛盾。
 * 这里刻意留空，后续若新增真正只允许 Bot 管理员直通的动作再登记。
 */
export const ADMIN_DIRECT = new Set<string>();

const S = { type: 'string' }, N = { type: 'number' }, B = { type: 'boolean' };
export interface PackDef {
  pack: string;
  tool: string;
  description: string;
  actions: string[];
  props: Record<string, unknown>;
  /** 整个工具仅 Bot 管理员可用（如主动发消息给任意会话） */
  adminOnly?: boolean;
}

export const PACK_DEFS: PackDef[] = [
  {
    pack: 'status',
    tool: 'qq_status',
    description: 'QQ 账号与协议端只读状态（登录账号、版本、在线状态、群列表、群成员）',
    actions: [
      'get_login_info', 'get_version_info', 'get_status', 'get_group_list', 'get_group_member_list',
      'get_group_member_info', 'get_stranger_info', 'get_friend_list', 'can_send_image', 'can_send_record',
      'get_group_at_all_remain', 'get_group_honor_info', 'get_essence_msg_list', 'get_group_shut_list',
      'get_recent_contact', 'get_group_info_ex',
    ],
    props: {
      group_id: S, user_id: S, no_cache: B,
      type: S, start: N, count: N, cursor: S, page_size: N,
    },
  },
  {
    pack: 'send',
    tool: 'qq_send',
    description: '向当前会话发送安全结构化段（dice/rps/face/share/music）；跨会话主动发送文本/图片仅限 Bot 管理员',
    actions: ['send_group_msg', 'send_private_msg'],
    props: {
      group_id: S, user_id: S, text: S, image: S, message: { type: 'array' },
    },
  },
  {
    pack: 'file',
    tool: 'qq_files',
    description: 'QQ 文件：群文件只读查询与目录创建；上传/删除/移动/重命名与私聊文件需审批',
    actions: [
      'get_group_file_system_info', 'get_group_root_files', 'get_group_files_by_folder', 'get_group_file_url',
      'upload_group_file', 'delete_group_file', 'upload_private_file', 'get_private_file_url',
      'create_group_file_folder', 'delete_group_folder', 'move_group_file', 'rename_group_file',
    ],
    props: {
      group_id: S, folder_id: S, file_id: S, busid: N, file: S, name: S, folder: S,
      user_id: S, parent_id: S, current_parent_directory: S, target_parent_directory: S, new_name: S,
    },
  },
  {
    pack: 'account',
    tool: 'qq_account',
    adminOnly: true,
    description: '修改 Bot 自身资料/头像/在线状态（仅 Bot 管理员，需审批）',
    actions: ['set_qq_profile', 'set_qq_avatar', 'set_online_status'],
    props: { nickname: S, personal_note: S, sex: S, file: S, status: S, ext_status: S, battery_status: N },
  },
  {
    pack: 'media',
    tool: 'qq_media',
    description: 'QQ 媒体只读信息（图片文件信息、语音文件）',
    actions: ['get_image', 'get_record'],
    props: { file: S, out_format: S },
  },
  {
    pack: 'friend',
    tool: 'qq_friend',
    description: 'QQ 好友互动（点赞、改备注——改备注属高危需审批）',
    actions: ['send_like', 'set_friend_remark'],
    props: { user_id: S, times: N, remark: S },
  },
  {
    pack: 'interact',
    tool: 'qq_interact',
    description: 'QQ 互动（好友/群戳一戳、贴表情回应）',
    actions: ['friend_poke', 'send_poke', 'group_poke', 'set_msg_emoji_like'],
    props: { user_id: S, group_id: S, message_id: S, emoji_id: S, set: B },
  },
  {
    pack: 'message',
    tool: 'qq_message',
    description: 'QQ 消息读取、撤回、合并转发发送与群公告读取',
    actions: [
      'get_msg', 'get_forward_msg', 'get_group_msg_history', 'get_friend_msg_history', 'delete_msg',
      'send_group_forward_msg', 'send_private_forward_msg', 'mark_msg_as_read', '_get_group_notice', 'get_group_system_msg',
    ],
    props: {
      message_id: S, id: S, res_id: S, group_id: S, user_id: S, count: N, anchor: S,
      message_seq: N, cursor: S, page_size: N, nodes: { type: 'array' },
    },
  },
  {
    pack: 'group',
    tool: 'qq_group',
    description: 'QQ 群管（读/轻互动直通；踢人/禁言/群名/退群/管理员/头衔须审批）',
    actions: [
      'get_group_info', 'set_essence_msg', 'delete_essence_msg', '_send_group_notice', '_del_group_notice',
      'set_group_card', 'set_group_kick', 'set_group_ban', 'set_group_whole_ban', 'set_group_name', 'set_group_leave',
      'set_group_admin', 'set_group_special_title', 'set_group_portrait', 'set_group_sign',
    ],
    props: {
      group_id: S, user_id: S, message_id: S, card: S, content: S, duration: N, enable: B,
      group_name: S, reject_add_request: B, is_dismiss: B, special_title: S, notice_id: S,
      file: S,
    },
  },
  { pack: 'request', tool: 'qq_request', description: 'QQ 好友与入群申请处理（高危动作，须审批）', actions: ['delete_friend', 'set_friend_add_request', 'set_group_add_request'], props: { user_id: S, flag: S, sub_type: S, approve: B, remark: S, reason: S } },
];

export const toNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v)
    ? v
    : typeof v === 'string' && /^-?\d+$/.test(v.trim())
      ? Number(v.trim())
      : undefined;
export const toInt32 = (v: unknown): number | undefined => {
  const n = toNum(v);
  return n === undefined ? undefined : n | 0;
};
export const reqId = (v: unknown, k: string): number | string => {
  const n = toNum(v);
  if (n !== undefined) return n;
  const s = typeof v === 'string' ? v.trim() : '';
  if (s) return s;
  throw new Error(`缺少必填参数 ${k}`);
};
export const fmtRes = (r: unknown): string => {
  if (r == null) return '执行成功';
  const s = typeof r === 'string' ? r : JSON.stringify(r);
  return s.length > 2000 ? `${s.slice(0, 2000)}…` : s;
};

/** 列表/历史类动作：用紧凑摘要 + cursor/page_size 分页，避免 2000 字腰斩。 */
export const PAGED_ACTIONS = new Set([
  'get_group_member_list',
  'get_group_msg_history',
  'get_friend_msg_history',
  'get_friend_list',
  'get_group_list',
]);

const PAGE_DEFAULT = 20;
const PAGE_MAX = 50;

type Row = Record<string, unknown>;

function asRow(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : undefined;
}

function clampPage(value: unknown, fallback: number, max: number): number {
  const n = toNum(value);
  if (n === undefined) return fallback;
  return Math.min(max, Math.max(1, Math.floor(n)));
}

function clampCursor(value: unknown): number {
  const n = toNum(value);
  if (n === undefined) return 0;
  return Math.max(0, Math.floor(n));
}

function textOf(value: unknown, max = 120): string {
  const text = typeof value === 'string'
    ? value
    : value === undefined || value === null
      ? ''
      : JSON.stringify(value);
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function segmentText(segment: unknown): string {
  const row = asRow(segment);
  if (!row) return textOf(segment);
  const type = String(row.type ?? '');
  const data = asRow(row.data) ?? {};
  if (type === 'text') return String(data.text ?? '');
  if (type === 'image') return '[图片]';
  if (type === 'record') return '[语音]';
  if (type === 'video') return '[视频]';
  if (type === 'file') return `[文件 ${textOf(data.name ?? data.file, 40)}]`;
  if (type === 'at') return `@${String(data.qq ?? data.name ?? '')}`;
  if (type === 'face') return `[表情 ${String(data.id ?? '')}]`;
  if (type === 'dice') return `[骰子${data.result !== undefined ? `:${String(data.result)}` : ''}]`;
  if (type === 'rps') return `[猜拳${data.result !== undefined ? `:${String(data.result)}` : ''}]`;
  return `[${type || '段'}]`;
}

function summarizeMessage(row: Row): string {
  const raw = typeof row.raw_message === 'string' ? row.raw_message : '';
  const message = row.message;
  let body = raw;
  if (Array.isArray(message)) body = message.map(segmentText).join('');
  else if (typeof message === 'string') body = message;
  if (!body) body = String(row.content ?? row.text ?? '');
  const sender = asRow(row.sender);
  const who = textOf(row.sender_name ?? sender?.card ?? sender?.nickname ?? row.user_id ?? sender?.user_id, 32);
  const id = row.message_id === undefined ? '' : `#${String(row.message_id)} `;
  return `${id}${who ? `${who}: ` : ''}${textOf(body, 160)}`;
}

function summarizeItem(action: string, item: unknown): string {
  const row = asRow(item);
  if (!row) return textOf(item, 160);
  if (action === 'get_group_member_list') {
    const name = textOf(row.card || row.nickname || row.user_id, 48);
    return `${name} (${String(row.user_id ?? '?')}) 角色=${String(row.role ?? 'member')}`;
  }
  if (action === 'get_friend_list') {
    const name = textOf(row.remark || row.nickname || row.user_id, 48);
    return `${name} (${String(row.user_id ?? '?')})`;
  }
  if (action === 'get_group_list') {
    const count = row.member_count === undefined ? '' : ` 成员=${String(row.member_count)}`;
    return `${textOf(row.group_name ?? row.group_id, 48)} (${String(row.group_id ?? '?')})${count}`;
  }
  return summarizeMessage(row);
}

function collectionOf(action: string, result: unknown): unknown[] | undefined {
  const record = asRow(result);
  const data = record ? asRow(record.data) ?? record : undefined;
  if (Array.isArray(result)) return result;
  if (Array.isArray(data)) return data;
  if (!data) return undefined;
  if (action === 'get_group_msg_history' || action === 'get_friend_msg_history') {
    return Array.isArray(data.messages) ? data.messages : undefined;
  }
  return undefined;
}

export function pagedRequestCount(args: Record<string, unknown>): number {
  if (args.cursor === undefined && args.page_size === undefined) {
    return Math.min(100, Math.max(1, toNum(args.count) ?? PAGE_DEFAULT));
  }
  const offset = clampCursor(args.cursor);
  const size = clampPage(args.page_size, PAGE_DEFAULT, PAGE_MAX);
  return Math.min(100, Math.max(1, offset + size));
}

/** 返回 undefined 表示该动作不走分页摘要，由调用方回退 fmtRes。 */
export function formatPagedResult(
  action: string,
  result: unknown,
  args: Record<string, unknown>,
): string | undefined {
  const items = collectionOf(action, result);
  if (!items) return undefined;
  const offset = clampCursor(args.cursor);
  const size = clampPage(args.page_size, toNum(args.count) ?? PAGE_DEFAULT, PAGE_MAX);
  const page = items.slice(offset, offset + size);
  const isHistory = action.endsWith('_msg_history');
  // 历史结果是按 count 截断的窗口：满页即可能还有下一页；完整列表则按剩余条数判断。
  const hasNext = isHistory ? page.length === size : offset + page.length < items.length;
  const next = hasNext ? String(offset + page.length) : '';
  const lines = page.map((item, index) => `${offset + index + 1}. ${summarizeItem(action, item)}`);
  const header = `${action} 共 ${items.length} 条（cursor=${offset}，page_size=${size}）`;
  const body = lines.length > 0 ? lines.join('\n') : '（本页无数据）';
  return `${header}\n${body}\nnext_cursor=${next}`;
}
