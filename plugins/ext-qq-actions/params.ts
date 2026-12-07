import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isIpLiteral,
  isPrivateAddress,
  parseScopeKey,
  resolveHostAddresses,
  type Context,
  type UnifiedMessageEvent,
} from '#kenshio/sdk';
import { scopeKeyOfEvent, workspaceDirOf } from '../ext-workspace.ts';
import { pagedRequestCount, reqId, toInt32, toNum, type Dialect } from './defs.ts';

// ---------------------------------------------------------------------------
// 消息段构造（纯函数，供参数构造器复用）
// ---------------------------------------------------------------------------

const MEDIA_SEGMENT_TYPES = new Set(['image', 'record', 'video', 'file']);
const LINK_SEGMENT_TYPES = new Set(['share', 'music', 'link']);
/** 普通成员在当前会话可自主发送的安全结构化段。 */
export const SAFE_SEND_SEGMENT_TYPES = new Set(['dice', 'rps', 'face', 'share', 'music']);

export type HostAddressResolver = (host: string) => Promise<readonly string[]>;

function asRow(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isInsideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function eventWorkspace(dataDir: string, event: UnifiedMessageEvent | undefined): string | undefined {
  if (!event) return undefined;
  const scopeKey = scopeKeyOfEvent(event);
  const scope = parseScopeKey(scopeKey);
  if (!scope || scope.targetId === 'unknown') return undefined;
  return workspaceDirOf(dataDir, scopeKey);
}

function protocolFileId(value: unknown): string {
  const id = String(reqId(value, 'file'));
  if (!/^[A-Za-z0-9_-]{1,240}(?:\.[A-Za-z0-9]{1,12})?$/.test(id)) {
    throw new Error('图片或语音查询必须使用协议文件 ID');
  }
  return id;
}

async function isPublicHttpUrl(raw: string, resolveHosts: HostAddressResolver): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const hostname = url.hostname.toLowerCase();
  const bareHost = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (!bareHost) return false;
  if (bareHost === 'localhost' || bareHost === '0.0.0.0') return false;
  if (bareHost.endsWith('.localhost') || bareHost.endsWith('.local') || bareHost.endsWith('.internal')) {
    return false;
  }
  if (isIpLiteral(bareHost)) {
    if (isPrivateAddress(bareHost)) return false;
    if (bareHost.includes(':')) return true;
    // OneBot receives the original URL. Require canonical IPv4 to avoid
    // disagreements with its URL parser over octal or short IPv4 forms.
    const originalHost = /^https?:\/\/([\d.]+)(?=[:/?#]|$)/i.exec(raw)?.[1];
    return originalHost === bareHost;
  }
  if (!bareHost.includes('.')) return false;
  let addresses: readonly string[];
  try {
    addresses = await resolveHosts(bareHost);
  } catch {
    return false;
  }
  if (addresses.length === 0) return false;
  return addresses.every((address) => isIpLiteral(address) && !isPrivateAddress(address));
}

async function assertPublicUrl(raw: string, resolveHosts: HostAddressResolver): Promise<string> {
  if (!(await isPublicHttpUrl(raw, resolveHosts))) {
    throw new Error(`URL 未通过公开地址校验：${raw.slice(0, 120)}`);
  }
  return raw;
}

/**
 * 本地媒体只接受当前会话工作区内的普通文件。也支持内联 base64 与公网 URL。
 */
export async function assertControlledMedia(
  value: unknown,
  workspace: string | undefined,
  resolveHosts: HostAddressResolver = resolveHostAddresses,
): Promise<string> {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) throw new Error('缺少受控媒体路径或 URL');
  if (raw.startsWith('base64://')) {
    if (raw.length <= 'base64://'.length) throw new Error('base64 媒体内容为空');
    return raw;
  }
  if (/^https?:\/\//i.test(raw)) return assertPublicUrl(raw, resolveHosts);

  const local = /^file:\/\//i.test(raw) ? fileURLToPath(raw) : raw;
  if (!path.isAbsolute(local)) {
    throw new Error('本地媒体必须使用受控目录内的绝对路径');
  }
  if (!workspace || !isInsideRoot(workspace, path.resolve(local))) {
    throw new Error('媒体路径不在工作区内，已拒绝');
  }
  const parent = path.dirname(workspace);
  let target: string;
  try {
    const expectedRoot = path.join(fs.realpathSync(path.dirname(parent)), path.basename(parent), path.basename(workspace));
    const realRoot = fs.realpathSync(workspace);
    target = fs.realpathSync(local);
    if (path.relative(expectedRoot, realRoot) || !isInsideRoot(realRoot, target) || !fs.statSync(target).isFile()) {
      throw new Error('Invalid workspace file');
    }
  } catch {
    throw new Error('无法确认工作区媒体文件归属，已拒绝');
  }
  return target;
}

async function normalizeSegmentMedia(
  segment: unknown,
  workspace: string | undefined,
  resolveHosts: HostAddressResolver,
): Promise<unknown> {
  const row = asRow(segment);
  if (!row) return segment;
  const type = String(row.type ?? '');
  const data = asRow(row.data) ?? {};
  if (MEDIA_SEGMENT_TYPES.has(type)) {
    const normalized = { ...data };
    for (const key of ['file', 'path'] as const) {
      if (key in data) normalized[key] = await assertControlledMedia(data[key], workspace, resolveHosts);
    }
    if ('url' in data) normalized.url = await assertPublicUrl(String(data.url), resolveHosts);
    return { ...row, data: normalized };
  }
  if (LINK_SEGMENT_TYPES.has(type)) {
    const url = data.url;
    if (url !== undefined && String(url).trim()) await assertPublicUrl(String(url), resolveHosts);
  }
  return segment;
}

async function buildForwardNodes(
  raw: unknown,
  workspace: string | undefined,
  resolveHosts: HostAddressResolver,
): Promise<unknown[]> {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('nodes 必须是非空的合并转发节点数组');
  if (raw.length > 100) throw new Error('单次合并转发最多 100 个节点');
  const nodes: unknown[] = [];
  for (const node of raw) {
    const row = asRow(node);
    const data = asRow(row?.data);
    if (row?.type !== 'node' || !data) throw new Error('合并转发节点格式无效');
    if (!('content' in data)) {
      nodes.push(node);
      continue;
    }
    if (!Array.isArray(data.content) || data.content.length === 0) {
      throw new Error('合并转发节点的 content 必须是非空消息段数组');
    }
    const content = await buildMessage({ message: data.content }, workspace, resolveHosts);
    nodes.push({ ...row, data: { ...data, content } });
  }
  return nodes;
}

/** 主动发送：文本 + 可选图片，拼成 OneBot 消息段数组。 */
export async function buildMessage(
  args: Record<string, unknown>,
  workspace?: string,
  resolveHosts: HostAddressResolver = resolveHostAddresses,
): Promise<unknown[]> {
  if (Array.isArray(args.message) && args.message.length > 0) {
    if (args.message.length > 100) throw new Error('单次消息最多 100 个段');
    const segments: unknown[] = [];
    for (const segment of args.message) {
      const row = asRow(segment);
      if (!row || typeof row.type !== 'string' || row.type === 'node') throw new Error('消息段格式无效');
      segments.push(await normalizeSegmentMedia(segment, workspace, resolveHosts));
    }
    return segments;
  }

  const segments: unknown[] = [];
  const text = typeof args.text === 'string' ? args.text : '';
  if (text) segments.push({ type: 'text', data: { text } });
  const image = typeof args.image === 'string' ? args.image.trim() : '';
  if (image) segments.push({ type: 'image', data: { file: await assertControlledMedia(image, workspace, resolveHosts) } });
  if (segments.length === 0) throw new Error('至少需要 text 或 image');
  return segments;
}

/** 供权限层判断普通成员可用的安全结构化段（不触碰受控媒体）。 */
export function isSafeStructuredMessage(args: Record<string, unknown>): boolean {
  if (!Array.isArray(args.message) || args.message.length === 0) return false;
  return args.message.every((segment) => {
    const row = asRow(segment);
    return Boolean(row && SAFE_SEND_SEGMENT_TYPES.has(String(row.type ?? '')));
  });
}

const ONLINE_STATUS: Record<string, number> = {
  online: 10,
  qme: 11,
  leave: 20,
  busy: 30,
  dont_disturb: 40,
  invisible: 50,
};

function onlineStatus(value: unknown): number {
  const text = String(value ?? '').trim().toLowerCase();
  if (text && ONLINE_STATUS[text] !== undefined) return ONLINE_STATUS[text];
  const numeric = toNum(text);
  if (numeric !== undefined) return numeric;
  throw new Error(`不支持在线状态 ${String(value ?? '')}（可用：online/qme/leave/busy/dont_disturb/invisible）`);
}

// ---------------------------------------------------------------------------
// OneBot 参数构造
// ---------------------------------------------------------------------------

/**
 * OneBot 参数构造：把工具入参 + 事件上下文补成协议端需要的 params。
 *
 * 难点是 `get_group_msg_history` 的锚点字段各实现不一致
 * （NapCat 用 `message_seq`，SnowLuma/Lucky 用有符号 int32 `message_id`），
 * 所以先探测一次协议端方言并缓存，失败则按字段形状保守推断。
 */
export function createParamBuilder(
  ctx: Context,
  onDialectReset: (reset: () => void) => void,
  options: { dataDir?: string; resolveHosts?: HostAddressResolver } = {},
) {
  let cachedDialect: Dialect | undefined;
  const dataDir = options.dataDir ?? 'data';
  const resolveHosts = options.resolveHosts ?? resolveHostAddresses;

  const detectDialect = async (): Promise<Dialect> => {
    if (cachedDialect) return cachedDialect;
    try {
      const platform = ctx.get('platform');
      const adapterId = platform?.listAdapters().find((item) => item.network === 'qq')?.id;
      if (!platform || !adapterId) throw new Error('QQ 平台适配器未注册，无法探测协议端方言');
      const info = (await platform.callRawAction(adapterId, 'get_version_info', {})) as
        | Record<string, unknown>
        | undefined;
      if (info && typeof info === 'object') {
        const appName = String(info.app_name ?? info.appName ?? '').toLowerCase();
        if (appName.includes('napcat')) cachedDialect = 'napcat';
        else if (appName.includes('snowluma') || appName.includes('llonebot') || appName.includes('lucky')) {
          cachedDialect = 'snowluma';
        } else {
          cachedDialect = 'unknown';
        }
        return cachedDialect;
      }
    } catch {
      // 未连接/不支持的实现：保持 unknown，由字段形状决定
    }
    return 'unknown';
  };

  const buildParams = async (
    action: string,
    args: Record<string, unknown>,
    event?: UnifiedMessageEvent,
  ): Promise<Record<string, unknown>> => {
    const groupId = () => reqId(args.group_id ?? event?.groupId, 'group_id');
    const userId = () => reqId(args.user_id, 'user_id');
    const messageId = () => reqId(args.message_id, 'message_id');
    const workspace = eventWorkspace(dataDir, event);
    const media = () => assertControlledMedia(reqId(args.file, 'file'), workspace, resolveHosts);

    if (action === 'get_group_msg_history') {
      const dialect = await detectDialect();
      const params: Record<string, unknown> = {
        group_id: groupId(),
        count: pagedRequestCount(args),
      };
      const anchor = args.anchor ?? args.message_seq ?? args.message_id;
      if (anchor !== undefined && anchor !== '') {
        const prefersMessageId =
          dialect === 'snowluma' ||
          (dialect === 'unknown' && args.message_id !== undefined && args.message_seq === undefined);
        if (prefersMessageId) {
          const value = toInt32(anchor);
          if (value !== undefined) params.message_id = value;
        } else {
          const value = toNum(anchor);
          if (value !== undefined) params.message_seq = value;
        }
      }
      return params;
    }

    if (action === 'get_friend_msg_history') {
      const dialect = await detectDialect();
      const params: Record<string, unknown> = {
        user_id: reqId(
          args.user_id ?? (event?.chatType === 'private' ? event.senderId : undefined),
          'user_id',
        ),
        count: pagedRequestCount(args),
      };
      const anchor = args.anchor ?? args.message_seq ?? args.message_id;
      if (anchor !== undefined && anchor !== '') {
        const prefersMessageId =
          dialect === 'snowluma' ||
          (dialect === 'unknown' && args.message_id !== undefined && args.message_seq === undefined);
        if (prefersMessageId) {
          const value = toInt32(anchor);
          if (value !== undefined) params.message_id = value;
        } else {
          const value = toNum(anchor);
          if (value !== undefined) params.message_seq = value;
        }
      }
      return params;
    }

    const builders: Record<string, () => Record<string, unknown> | Promise<Record<string, unknown>>> = {
      // --- status 包（只读探测）---
      get_login_info: () => ({}),
      get_version_info: () => ({}),
      get_status: () => ({}),
      get_group_list: () => ({}),
      get_group_member_list: () => ({
        group_id: groupId(),
        ...(args.no_cache !== undefined ? { no_cache: Boolean(args.no_cache) } : {}),
      }),
      get_group_member_info: () => ({
        group_id: groupId(),
        user_id: userId(),
        ...(args.no_cache !== undefined ? { no_cache: Boolean(args.no_cache) } : {}),
      }),
      get_stranger_info: () => ({
        user_id: userId(),
        ...(args.no_cache !== undefined ? { no_cache: Boolean(args.no_cache) } : {}),
      }),
      get_friend_list: () => ({}),
      can_send_image: () => ({}),
      can_send_record: () => ({}),
      get_group_at_all_remain: () => ({ group_id: groupId() }),
      get_group_honor_info: () => ({ group_id: groupId(), type: String(args.type ?? 'all') }),
      get_essence_msg_list: () => ({ group_id: groupId() }),
      get_group_shut_list: () => ({ group_id: groupId() }),
      get_recent_contact: () => ({ count: Math.min(100, Math.max(1, toNum(args.count) ?? 20)) }),
      get_group_info_ex: () => ({ group_id: groupId() }),

      // --- message 包补充（合并转发发送 / 已读 / 公告读取）---
      send_group_forward_msg: async () => ({ group_id: groupId(), messages: await buildForwardNodes(args.nodes, workspace, resolveHosts) }),
      send_private_forward_msg: async () => ({ user_id: userId(), messages: await buildForwardNodes(args.nodes, workspace, resolveHosts) }),
      mark_msg_as_read: () => ({ message_id: messageId() }),
      _get_group_notice: () => ({ group_id: groupId() }),
      get_group_system_msg: () => ({}),

      // --- file 包（只读 + 上传/删除，写操作走审批）---
      get_group_file_system_info: () => ({ group_id: groupId() }),
      get_group_root_files: () => ({ group_id: groupId() }),
      get_group_files_by_folder: () => ({
        group_id: groupId(),
        folder_id: String(reqId(args.folder_id, 'folder_id')),
      }),
      get_group_file_url: () => ({
        group_id: groupId(),
        file_id: String(reqId(args.file_id, 'file_id')),
        ...(args.busid !== undefined ? { busid: Math.max(0, toNum(args.busid) ?? 0) } : {}),
      }),
      upload_group_file: async () => ({
        group_id: groupId(),
        file: await media(),
        name: String(args.name ?? ''),
        ...(args.folder ? { folder: String(args.folder) } : {}),
      }),
      delete_group_file: () => ({
        group_id: groupId(),
        file_id: String(reqId(args.file_id, 'file_id')),
        ...(args.busid !== undefined ? { busid: Math.max(0, toNum(args.busid) ?? 0) } : {}),
      }),
      upload_private_file: async () => ({
        user_id: userId(),
        file: await media(),
        name: String(args.name ?? ''),
      }),
      get_private_file_url: () => ({ user_id: userId(), file_id: String(reqId(args.file_id, 'file_id')) }),
      create_group_file_folder: () => ({
        group_id: groupId(),
        name: String(reqId(args.name, 'name')),
        ...(args.parent_id !== undefined ? { parent_id: String(args.parent_id) } : {}),
      }),
      delete_group_folder: () => ({
        group_id: groupId(),
        folder_id: String(reqId(args.folder_id, 'folder_id')),
      }),
      move_group_file: () => ({
        group_id: groupId(),
        file_id: String(reqId(args.file_id, 'file_id')),
        current_parent_directory: String(args.current_parent_directory ?? '/'),
        target_parent_directory: String(reqId(args.target_parent_directory, 'target_parent_directory')),
      }),
      rename_group_file: () => ({
        group_id: groupId(),
        file_id: String(reqId(args.file_id, 'file_id')),
        current_parent_directory: String(args.current_parent_directory ?? '/'),
        new_name: String(reqId(args.new_name, 'new_name')),
      }),

      // --- 账号资料 ---
      set_qq_profile: () => ({
        ...(args.nickname ? { nickname: String(args.nickname) } : {}),
        ...(args.personal_note ? { personal_note: String(args.personal_note) } : {}),
        ...(args.sex ? { sex: String(args.sex) } : {}),
      }),
      set_qq_avatar: async () => ({
        file: await media(),
      }),
      set_online_status: () => ({
        status: onlineStatus(reqId(args.status, 'status')),
        ...(args.ext_status ? { ext_status: String(args.ext_status) } : {}),
        ...(args.battery_status !== undefined ? { battery_status: Math.max(0, Math.min(100, toNum(args.battery_status) ?? 100)) } : {}),
      }),
      get_image: () => ({ file: protocolFileId(args.file) }),
      get_record: () => ({ file: protocolFileId(args.file), out_format: String(args.out_format ?? 'mp3') }),
      send_like: () => ({ user_id: userId(), times: Math.min(10, Math.max(1, toNum(args.times) ?? 1)) }),
      set_friend_remark: () => ({ user_id: userId(), remark: String(args.remark ?? '') }),

      // --- group 包补充（身份/头衔/公告）---
      set_group_admin: () => ({ group_id: groupId(), user_id: userId(), enable: args.enable !== false }),
      set_group_special_title: () => ({
        group_id: groupId(),
        user_id: userId(),
        special_title: String(args.special_title ?? ''),
      }),
      set_group_portrait: async () => ({
        group_id: groupId(),
        file: await media(),
      }),
      set_group_sign: () => ({ group_id: groupId() }),
      _del_group_notice: () => ({
        group_id: groupId(),
        notice_id: String(reqId(args.notice_id, 'notice_id')),
      }),

      // --- send 包（管理员主动发送）---
      send_group_msg: async () => ({
        group_id: groupId(),
        message: await buildMessage(args, workspace, resolveHosts),
      }),
      send_private_msg: async () => ({
        user_id: String(reqId(
          args.user_id ?? (event?.chatType === 'private' ? event.senderId : undefined),
          'user_id',
        )),
        message: await buildMessage(args, workspace, resolveHosts),
      }),
      friend_poke: () => ({
        user_id: userId(),
        ...((args.group_id ?? event?.groupId) ? { group_id: groupId() } : {}),
      }),
      send_poke: () => ({
        user_id: userId(),
        ...((args.group_id ?? event?.groupId) ? { group_id: groupId() } : {}),
      }),
      group_poke: () => ({ group_id: groupId(), user_id: userId() }),
      set_msg_emoji_like: () => ({
        message_id: messageId(),
        emoji_id: String(reqId(args.emoji_id, 'emoji_id')),
        ...(args.set !== undefined ? { set: Boolean(args.set) } : {}),
      }),
      get_msg: () => ({ message_id: messageId() }),
      delete_msg: () => ({ message_id: messageId() }),
      set_essence_msg: () => ({ message_id: messageId() }),
      delete_essence_msg: () => ({ message_id: messageId() }),
      get_forward_msg: () => ({
        message_id: String(reqId(args.id ?? args.res_id ?? args.message_id, 'id')),
      }),
      get_group_info: () => ({ group_id: groupId() }),
      delete_friend: () => ({ user_id: userId() }),
      _send_group_notice: () => ({ group_id: groupId(), content: String(args.content ?? '') }),
      set_group_card: () => ({ group_id: groupId(), user_id: userId(), card: String(args.card ?? '') }),
      set_group_kick: () => ({
        group_id: groupId(),
        user_id: userId(),
        ...(args.reject_add_request !== undefined ? { reject_add_request: Boolean(args.reject_add_request) } : {}),
      }),
      set_group_ban: () => ({ group_id: groupId(), user_id: userId(), duration: Math.max(0, toNum(args.duration) ?? 600) }),
      set_group_whole_ban: () => ({ group_id: groupId(), enable: args.enable !== false }),
      set_group_name: () => ({ group_id: groupId(), group_name: String(reqId(args.group_name, 'group_name')) }),
      set_group_leave: () => ({
        group_id: groupId(),
        ...(args.is_dismiss !== undefined ? { is_dismiss: Boolean(args.is_dismiss) } : {}),
      }),
      set_friend_add_request: () => ({
        flag: String(reqId(args.flag, 'flag')),
        approve: Boolean(args.approve),
        ...(args.remark ? { remark: String(args.remark) } : {}),
      }),
      set_group_add_request: () => ({
        flag: String(reqId(args.flag, 'flag')),
        sub_type: String(args.sub_type ?? 'add'),
        approve: Boolean(args.approve),
        ...(args.reason ? { reason: String(args.reason) } : {}),
      }),
    };

    const build = builders[action];
    if (!build) throw new Error(`不支持的动作: ${action}`);
    return await build();
  };

  onDialectReset(() => {
    cachedDialect = undefined;
  });
  return buildParams;
}
