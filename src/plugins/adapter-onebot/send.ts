import fs from 'node:fs';
import path from 'node:path';
import type {
  ForwardNode,
  MessageSegment,
  OutboundMessage,
  ReplyContent,
  RichMessageParts,
} from '../../contracts.ts';

function normalizeImageFile(img: string): string {
  return /^https?:\/\//i.test(img) || img.startsWith('base64://') || img.startsWith('file://')
    ? img
    : `file://${img}`;
}

/** 超过这个体积仍走 `file://`：4/3 的 base64 膨胀会把 OneBot 报文（及协议端内存）撑爆。 */
const BASE64_INLINE_MAX_BYTES = 8 * 1024 * 1024;
const FILE_SCHEME = 'file://';

/**
 * 允许 base64 内联的受控媒体根目录（v2.1.10）。
 *
 * 出站入参里的图片/语音路径可能来自模型或插件，旧实现只要"文件存在且 < 8MB"
 * 就 `readFileSync` 后 base64 内联，等于把 `data/admins.json`、`data/endpoints*.json`、
 * `/etc/passwd` 等任意宿主机文件打包进 OneBot 报文发出去。
 *
 * 默认只允许仓库内受控的媒体/缓存目录；`mediaRoots` 可由调用方（测试或部署侧）
 * 显式覆盖，但**永远**按 `realpath` 后判断，防止符号链接穿越。
 */
const DEFAULT_MEDIA_ROOTS: readonly string[] = [
  path.resolve('data', 'media'),
  path.resolve('data', 'plugin-data'),
  path.resolve('data', 'cache'),
  // 会话工作区（`data/workspaces/<scopeHash>/`）是 AGENTS.md 红线圈定的受控产物目录：
  // 允许小文件内联/上传，但不等于放开任意宿主机路径。
  path.resolve('data', 'workspaces'),
];

function realpathOrResolved(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    // 不存在/无权限：退回字面 resolve 结果，由后续 existsSync 再判一次。
    return path.resolve(target);
  }
}

function isInsideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** 目标路径是否位于受控媒体根目录内（含防符号链接穿越）。 */
export function isControlledMediaPath(
  target: string,
  roots: readonly string[] = DEFAULT_MEDIA_ROOTS,
): boolean {
  if (!target) return false;
  const realTarget = realpathOrResolved(path.resolve(target));
  return roots.some((root) => isInsideRoot(realpathOrResolved(path.resolve(root)), realTarget));
}

/**
 * 本地媒体 → OneBot 段来源。
 *
 * 协议端常常跑在另一个容器里，读不到 Kenshio 容器内的绝对路径，所以小文件直接内联成
 * `base64://`。任何 IO 异常都必须回退 `file://`（该函数在出站关键路径上，绝不能因转码
 * 失败让整条消息发不出去）。http(s)/base64:// 原样透传，交给协议端自行拉取/解码。
 */
function localMediaToSegmentSource(source: string, mediaRoots: readonly string[]): string {
  if (/^https?:\/\//i.test(source) || source.startsWith('base64://')) return source;
  // 复用旧的前缀归一化：`file://` 原样保留，裸路径补成 `file://...`，随后只在本地绝对路径上尝试内联。
  const fallback = normalizeImageFile(source);
  const localPath = fallback.startsWith(FILE_SCHEME) ? fallback.slice(FILE_SCHEME.length) : fallback;
  try {
    // 非绝对路径（相对路径）不保证是 Kenshio 容器内的文件，保持旧行为交给协议端解析。
    if (!path.isAbsolute(localPath)) return fallback;
    // 只允许受控媒体/缓存根目录：拒绝 data/admins.json、data/endpoints*.json、/etc/* 等。
    if (!isControlledMediaPath(localPath, mediaRoots)) return fallback;
    if (!fs.existsSync(localPath)) return fallback;
    const stat = fs.statSync(localPath);
    if (!stat.isFile() || stat.size > BASE64_INLINE_MAX_BYTES) return fallback;
    return `base64://${fs.readFileSync(localPath).toString('base64')}`;
  } catch {
    return fallback;
  }
}

function buildMediaSegments(
  text?: string,
  images?: readonly string[],
  videos?: readonly string[],
  rich: RichMessageParts = {},
  mediaRoots: readonly string[] = DEFAULT_MEDIA_ROOTS,
): MessageSegment[] {
  const segments: MessageSegment[] = [];
  for (const qq of rich.ats ?? []) {
    if (qq) segments.push({ type: 'at', data: { qq: String(qq) } });
  }
  if (text) {
    segments.push({ type: 'text', data: { text } });
  }
  for (const img of images ?? []) {
    if (!img) continue;
    segments.push({ type: 'image', data: { file: localMediaToSegmentSource(img, mediaRoots) } });
  }
  for (const video of videos ?? []) {
    if (!video) continue;
    // OneBot v11 的 video 段：协议端支持时直接发送，不支持则由协议端自身降级
    segments.push({ type: 'video', data: { file: localMediaToSegmentSource(video, mediaRoots) } });
  }
  for (const id of rich.faces ?? []) {
    if (!Number.isFinite(id)) continue;
    segments.push({ type: 'face', data: { id: String(id) } });
  }
  for (const record of rich.records ?? []) {
    if (!record) continue;
    segments.push({ type: 'record', data: { file: localMediaToSegmentSource(record, mediaRoots) } });
  }
  for (const file of rich.files ?? []) {
    const source = file?.file || file?.url;
    if (!source) continue;
    segments.push({
      type: 'file',
      data: { file: normalizeImageFile(source), ...(file.name ? { name: file.name } : {}) },
    });
  }
  for (const card of rich.jsonCards ?? []) {
    if (card) segments.push({ type: 'json', data: { data: card } });
  }
  for (const share of rich.shares ?? []) {
    if (!share?.url) continue;
    segments.push({
      type: 'share',
      data: {
        url: share.url,
        ...(share.title ? { title: share.title } : {}),
        ...(share.content ? { content: share.content } : {}),
        ...(share.image ? { image: share.image } : {}),
      },
    });
  }
  return segments;
}

function buildForwardNode(params: {
  name?: string;
  uin?: string;
  defaultUin: string;
  content: MessageSegment[];
}): { type: 'node'; data: { name: string; uin: string; content: MessageSegment[] } } {
  const { name, uin, defaultUin, content } = params;
  return {
    type: 'node',
    data: {
      name: name || 'Kenshio',
      uin: uin && /^\d+$/.test(uin) ? uin : defaultUin,
      content,
    },
  };
}

function buildForwardNodes(
  topText: string,
  topImages: readonly string[],
  forwardNodes: ForwardNode[],
  defaultUin: string,
  topVideos: readonly string[] = [],
  topRich: RichMessageParts = {},
  mediaRoots: readonly string[] = DEFAULT_MEDIA_ROOTS,
): Array<{ type: 'node'; data: { name: string; uin: string; content: MessageSegment[] } }> {
  const nodes: Array<{
    type: 'node';
    data: { name: string; uin: string; content: MessageSegment[] };
  }> = [];

  const topSegments = buildMediaSegments(topText, topImages, topVideos, topRich, mediaRoots);
  if (topSegments.length > 0) {
    nodes.push(buildForwardNode({ name: 'Kenshio', uin: defaultUin, defaultUin, content: topSegments }));
  }

  for (const node of forwardNodes) {
    if (!node) continue;
    const segments = buildMediaSegments(node.text, node.images, node.videos, node, mediaRoots);
    if (segments.length === 0) continue;
    nodes.push(buildForwardNode({ name: node.name, uin: node.uin, defaultUin, content: segments }));
  }

  return nodes;
}

export interface OneBotSendRequest {
  action: string;
  params: Record<string, unknown>;
}

export interface OneBotSendPlan {
  requests: OneBotSendRequest[];
  /** 与 requests 对齐；首元素恒为 0，后续元素为发送前一泡前的等待时间。 */
  delaysMs: readonly number[];
}

const MAX_SEGMENT_DELAY_MS = 5000;

export function clampSegmentDelay(value: unknown): number {
  const delay = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return Math.min(MAX_SEGMENT_DELAY_MS, Math.max(0, Math.round(delay)));
}

/** 可取消的泡间等待；返回 false 表示发送已被取消，调用方必须停止后续发泡。 */
export function waitForSegmentDelay(
  delayMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const delay = clampSegmentDelay(delayMs);
  if (delay === 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, delay);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function quoteIdOf(
  content: OutboundMessage,
  replyToMessageId: string | undefined,
): string | undefined {
  if (typeof content.quote === 'string' && content.quote.trim()) return content.quote.trim();
  return content.quote === true ? replyToMessageId : undefined;
}

function targetOf(sessionId: string): {
  isGroup: boolean;
  numericId: number | string;
} {
  const isGroup = sessionId.startsWith('group:');
  const targetIdRaw = sessionId.replace(/^(group|private):/, '');
  return {
    isGroup,
    numericId: /^\d+$/.test(targetIdRaw) ? Number(targetIdRaw) : targetIdRaw,
  };
}

function sendAction(isGroup: boolean): string {
  return isGroup ? 'send_group_msg' : 'send_private_msg';
}

function singleSendRequest(params: {
  sessionId: string;
  content: OutboundMessage;
  replyToMessageId?: string;
  selfId?: string;
  forwardThresholdChars?: number;
  /** 允许 base64 内联的受控媒体根目录；缺省为 data/{media,plugin-data,cache}。 */
  mediaRoots?: readonly string[];
}): OneBotSendRequest | undefined {
  const { sessionId, content, replyToMessageId, selfId, forwardThresholdChars = 1500 } = params;
  const mediaRoots = params.mediaRoots ?? DEFAULT_MEDIA_ROOTS;
  const { isGroup, numericId } = targetOf(sessionId);
  const defaultUin = selfId && /^\d+$/.test(selfId) ? selfId : '10000';

  const text = content.text ?? '';
  const images = content.images ?? [];
  const videos = content.videos ?? [];
  // 顶层文件不走消息段：统一由 `buildOneBotFileUploadRequests()` 用
  // `upload_group_file` / `upload_private_file` 投递，避免同一文件被发两次。
  // 合并转发的 node 内仍保留 `file` 段（转发节点不支持上传动作）。
  const rich: RichMessageParts = {
    ...(content.ats?.length ? { ats: [...content.ats] } : {}),
    ...(content.faces?.length ? { faces: [...content.faces] } : {}),
    ...(content.records?.length ? { records: [...content.records] } : {}),
    ...(content.jsonCards?.length ? { jsonCards: [...content.jsonCards] } : {}),
    ...(content.shares?.length ? { shares: content.shares.map((share) => ({ ...share })) } : {}),
  };
  const rawForwardNodes = Array.isArray(content.forwardNodes) ? content.forwardNodes : [];

  if (rawForwardNodes.length > 0) {
    const nodes = buildForwardNodes(text, images, rawForwardNodes, defaultUin, videos, rich, mediaRoots);
    if (nodes.length > 0) {
      return isGroup
        ? { action: 'send_group_forward_msg', params: { group_id: numericId, messages: nodes } }
        : { action: 'send_private_forward_msg', params: { user_id: numericId, messages: nodes } };
    }
  }

  const useForward =
    content.forward === true ||
    (isGroup &&
      content.forward !== false &&
      forwardThresholdChars > 0 &&
      text.length >= forwardThresholdChars);

  const segments: MessageSegment[] = [];
  const mediaSegments = buildMediaSegments(text, images, videos, rich, mediaRoots);
  if (mediaSegments.length === 0) return undefined;
  const quoteId = quoteIdOf(content, replyToMessageId);
  if (!useForward && quoteId) {
    segments.push({ type: 'reply', data: { id: quoteId } });
  }
  segments.push(...mediaSegments);

  if (useForward) {
    const node = buildForwardNode({ name: 'Kenshio', uin: defaultUin, defaultUin, content: segments });
    return isGroup
      ? { action: 'send_group_forward_msg', params: { group_id: numericId, messages: [node] } }
      : { action: 'send_private_forward_msg', params: { user_id: numericId, messages: [node] } };
  }

  return isGroup
    ? { action: 'send_group_msg', params: { group_id: numericId, message: segments } }
    : { action: 'send_private_msg', params: { user_id: numericId, message: segments } };
}

export function buildOneBotSendPlan(params: {
  sessionId: string;
  content: ReplyContent | OutboundMessage;
  replyToMessageId?: string;
  selfId?: string;
  forwardThresholdChars?: number;
  mediaRoots?: readonly string[];
}): OneBotSendPlan {
  const content: OutboundMessage = typeof params.content === 'string'
    ? { text: params.content }
    : params.content;
  const mediaRoots = params.mediaRoots ?? DEFAULT_MEDIA_ROOTS;
  const { isGroup, numericId } = targetOf(params.sessionId);
  const rawSegments = content.segments ?? [];
  const segments = rawSegments
    .map((segment, index) => ({ text: segment.trim(), delayMs: content.segmentDelaysMs?.[index] }))
    .filter((segment) => segment.text.length > 0);
  const hasNonTextContent = Boolean(
    content.images?.length ||
      content.videos?.length ||
      content.records?.length ||
      content.files?.length ||
      content.jsonCards?.length ||
      content.shares?.length ||
      content.forward ||
      content.forwardNodes?.length,
  );
  if (segments.length <= 1 || hasNonTextContent) {
    const text = segments.length === 1
      ? segments[0]!.text
      : content.text || segments.map((segment) => segment.text).join('\n');
    const request = singleSendRequest({ ...params, content: { ...content, text } });
    return request ? { requests: [request], delaysMs: [0] } : { requests: [], delaysMs: [] };
  }

  const quoteId = quoteIdOf(content, params.replyToMessageId);
  const delaysMs = segments.map((segment, index) => {
    if (index === 0) return 0;
    return clampSegmentDelay(segment.delayMs);
  });
  const requests = segments.map((segment, index) => {
    const message = index === 0
      ? buildMediaSegments(segment.text, undefined, undefined, {
          ...(content.ats?.length ? { ats: [...content.ats] } : {}),
          ...(content.faces?.length ? { faces: [...content.faces] } : {}),
        }, mediaRoots)
      : buildMediaSegments(segment.text, undefined, undefined, {}, mediaRoots);
    if (index === 0 && quoteId) {
      message.unshift({ type: 'reply', data: { id: quoteId } });
    }
    return {
      action: sendAction(isGroup),
      params: isGroup
        ? { group_id: numericId, message }
        : { user_id: numericId, message },
    };
  });
  return { requests, delaysMs };
}

export function buildOneBotSendRequest(params: {
  sessionId: string;
  content: ReplyContent | OutboundMessage;
  replyToMessageId?: string;
  selfId?: string;
  forwardThresholdChars?: number;
  /** 允许 base64 内联的受控媒体根目录；缺省为 data/{media,plugin-data,cache}。 */
  mediaRoots?: readonly string[];
}): OneBotSendRequest {
  const request = buildOneBotSendPlan(params).requests[0];
  if (!request) throw new Error('Empty OneBot message');
  return request;
}


export interface OneBotFileUploadRequest {
  action: 'upload_group_file' | 'upload_private_file';
  params: Record<string, unknown>;
}

/**
 * 顶层文件上传请求：支持本地路径 / `file://` / `base64://` / `http(s)`。
 *
 * - 本地文件必须位于受控媒体/工作区根目录内（realpath 后判定，防符号链接穿越）；
 * - ≤8MB 的小文件内联成 `base64://`，兼容协议端与 Bot 不在同一容器的部署；
 * - 大文件保留绝对路径，交给同宿主机协议端读取（与图片的既有策略一致）。
 * - 非法路径/读不到内容直接跳过（由调用方决定是否降级为文本提示），绝不因单个附件失败中断整条回复。
 */
export function buildOneBotFileUploadRequests(params: {
  sessionId: string;
  files?: readonly { name?: string; file?: string; url?: string }[];
  mediaRoots?: readonly string[];
}): OneBotFileUploadRequest[] {
  const files = params.files ?? [];
  if (files.length === 0) return [];
  const mediaRoots = params.mediaRoots ?? DEFAULT_MEDIA_ROOTS;
  const isGroup = params.sessionId.startsWith('group:');
  const targetIdRaw = params.sessionId.replace(/^(group|private):/, '');
  const numericId = /^\d+$/.test(targetIdRaw) ? Number(targetIdRaw) : targetIdRaw;

  const requests: OneBotFileUploadRequest[] = [];
  for (const file of files) {
    const raw = typeof file?.file === 'string' && file.file.trim()
      ? file.file.trim()
      : typeof file?.url === 'string'
        ? file.url.trim()
        : '';
    const source = normalizeUploadFileSource(raw, mediaRoots);
    if (!source) continue;
    // 名称优先取调用方声明；否则回退原始路径的 basename（base64 源没有可读文件名）。
    const fallbackName = path.basename(raw.startsWith(FILE_SCHEME) ? raw.slice(FILE_SCHEME.length) : raw);
    const name = typeof file?.name === 'string' && file.name.trim()
      ? file.name.trim()
      : (fallbackName || 'file');
    requests.push(
      isGroup
        ? { action: 'upload_group_file', params: { group_id: numericId, file: source, name } }
        : { action: 'upload_private_file', params: { user_id: numericId, file: source, name } },
    );
  }
  return requests;
}

/** 上传源归一化：受控本地文件 → base64://（小文件）或绝对路径；远程/已编码原样透传。 */
function normalizeUploadFileSource(raw: string, mediaRoots: readonly string[]): string | undefined {
  if (!raw) return undefined;
  if (/^https?:\/\//i.test(raw) || raw.startsWith('base64://')) return raw;
  const local = raw.startsWith(FILE_SCHEME) ? raw.slice(FILE_SCHEME.length) : raw;
  try {
    // 相对路径无法证明归属于受控目录：直接拒绝，避免把宿主 cwd 下的敏感文件交给协议端解析。
    if (!path.isAbsolute(local)) return undefined;
    if (!isControlledMediaPath(local, mediaRoots)) return undefined;
    if (!fs.existsSync(local)) return undefined;
    const stat = fs.statSync(local);
    if (!stat.isFile()) return undefined;
    if (stat.size <= BASE64_INLINE_MAX_BYTES) {
      return `base64://${fs.readFileSync(local).toString('base64')}`;
    }
    return local;
  } catch {
    return undefined;
  }
}
