import type {
  InboundMedia,
  MessageSegment,
  PlatformNoticeEvent,
  QuotedMessage,
  ReplyContent,
  ResolvedForwardNode,
  ResolvedReplyMessage,
  UnifiedMessageEvent,
} from '../../contracts.ts';
import { botInstanceRoute } from '../../engine/scope.ts';

const MAX_IMAGES_PER_MESSAGE = 8;
export const MAX_AUDIO_PER_MESSAGE = 2;
const MAX_AUDIO_REF_BYTES = 15 * 1024 * 1024;

const AUDIO_EXT_BY_MIME: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/ogg': 'ogg',
  'audio/oga': 'oga',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/amr': 'amr',
  'audio/x-amr': 'amr',
  'audio/silk': 'silk',
  'audio/x-silk': 'silk',
};

export interface OneBotRawMessage {
  post_type?: string;
  message_type?: 'group' | 'private';
  self_id?: number | string;
  user_id?: number | string;
  group_id?: number | string;
  group_name?: string;
  message_id?: number | string;
  message?: string | Array<{ type?: string; data?: Record<string, unknown> }>;
  raw_message?: string;
  sender?: {
    user_id?: number | string;
    nickname?: string;
    card?: string;
    role?: string;
  };
  [key: string]: unknown;
}

export interface OneBotRawEvent extends OneBotRawMessage {
  notice_type?: string;
  sub_type?: string;
  request_type?: string;
  target_id?: number | string;
  operator_id?: number | string;
}

function unescapeCq(value: string): string {
  return value
    .replace(/&#44;/g, ',')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&amp;/g, '&');
}

export function parseSegments(
  message: OneBotRawMessage['message'],
  rawFallback?: string,
): MessageSegment[] {
  if (Array.isArray(message)) {
    return message
      .filter((seg): seg is { type: string; data?: Record<string, unknown> } =>
        Boolean(seg && typeof seg.type === 'string'),
      )
      .map((seg) => ({
        type: seg.type,
        data: seg.data && typeof seg.data === 'object' ? { ...seg.data } : {},
      }));
  }

  const text = typeof message === 'string' ? message : (rawFallback ?? '');
  if (!text) return [];

  const segments: MessageSegment[] = [];
  const regex = /\[CQ:([a-zA-Z0-9_-]+)((?:,[^,=\]]+=[^,\]]*)*)\]/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        type: 'text',
        data: { text: unescapeCq(text.slice(lastIndex, match.index)) },
      });
    }
    const segType = match[1];
    const paramsRaw = match[2] ?? '';
    const data: Record<string, unknown> = {};
    if (paramsRaw) {
      for (const pair of paramsRaw.slice(1).split(',')) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx > 0) {
          data[pair.slice(0, eqIdx)] = unescapeCq(pair.slice(eqIdx + 1));
        }
      }
    }
    segments.push({ type: segType, data });
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    segments.push({
      type: 'text',
      data: { text: unescapeCq(text.slice(lastIndex)) },
    });
  }

  return segments;
}

function extractTextFromSegments(segments: MessageSegment[]): string {
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.type === 'text' && typeof seg.data.text === 'string') {
      parts.push(seg.data.text);
    }
  }
  return parts.join('').trim();
}

function compactText(value: unknown, maxChars = 160): string {
  if (value === undefined || value === null) return '';
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function atMentionText(data: MessageSegment['data']): string {
  const qq = data.qq === undefined || data.qq === null ? '' : String(data.qq).trim();
  if (qq === 'all') return '@全体成员';
  const name = compactText(data.name ?? data.card ?? data.nickname, 60);
  if (name && qq) return `@${name}(${qq})`;
  if (name) return `@${name}`;
  return qq ? `@${qq}` : '@某人';
}

interface JsonCardSummary {
  title?: string;
  description?: string;
  url?: string;
}

function jsonCardSummary(value: unknown): JsonCardSummary | undefined {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const root = parsed as Record<string, unknown>;
  const meta = root.meta && typeof root.meta === 'object'
    ? root.meta as Record<string, unknown>
    : root;
  const card = [
    meta.detail_1,
    meta.news,
    meta.detail,
    root.detail_1,
    root.news,
  ].find((item) => item && typeof item === 'object') as Record<string, unknown> | undefined;
  if (!card) {
    const title = compactText(root.prompt ?? root.title ?? root.desc);
    return title ? { title } : undefined;
  }
  const title = compactText(card.title ?? card.desc ?? card.summary ?? card.app);
  const description = compactText(card.desc ?? card.summary ?? card.content);
  const url = compactText(
    card.qqdocurl ?? card.jumpUrl ?? card.jump_url ?? card.url ?? root.url,
    500,
  );
  if (!title && !description && !url) return undefined;
  return {
    ...(title ? { title } : {}),
    ...(description && description !== title ? { description } : {}),
    ...(url && /^https?:\/\//i.test(url) ? { url } : {}),
  };
}

function formatJsonCard(seg: MessageSegment): string {
  const summary = jsonCardSummary(seg.data.data ?? seg.data);
  if (!summary) return '[卡片]';
  const detail = [summary.title, summary.description, summary.url].filter(Boolean).join(' | ');
  return `[分享卡片] ${detail || '未命名'}`;
}

/**
 * 合并转发占位：`forward` 段通常是 `{ id }`（部分协议端给 `res_id`），`node` 段则是
 * 展开的转发节点。两者都要转成可读占位，否则纯转发消息的 `event.text` 为空，
 * 模型/记忆只能看到「[图片]」以外的空气。有节点数时一并带上。
 */
function formatForwardPlaceholder(seg: MessageSegment, siblingNodeCount: number): string {
  const rawId = seg.data.id ?? seg.data.res_id ?? seg.data.resId;
  const id = rawId !== undefined && rawId !== null && String(rawId).trim() ? String(rawId).trim() : '';
  const inlineNodes = Array.isArray(seg.data.content)
    ? seg.data.content.length
    : Array.isArray(seg.data.messages)
      ? seg.data.messages.length
      : 0;
  const nodes = Math.max(inlineNodes, seg.type === 'node' ? siblingNodeCount : 0);
  if (id) return nodes > 0 ? `[合并转发:${id}]（${nodes}个节点）` : `[合并转发:${id}]`;
  if (nodes > 0) return `[合并转发:${nodes}个节点]`;
  return '[合并转发]';
}

/** 把非文本消息段转成可读占位，避免模型只看到空文本。 */
function extractRichTextFromSegments(segments: MessageSegment[], selfId = ''): string {
  const parts: string[] = [];
  const siblingNodeCount = segments.filter((seg) => seg.type === 'node').length;
  for (const seg of segments) {
    if (seg.type === 'text') {
      continue;
    } else if (seg.type === 'at') {
      const qq = seg.data.qq === undefined || seg.data.qq === null ? '' : String(seg.data.qq);
      if (selfId && qq === selfId) continue;
      parts.push(atMentionText(seg.data));
    } else if (seg.type === 'forward' || seg.type === 'node') {
      parts.push(formatForwardPlaceholder(seg, siblingNodeCount));
    } else if (seg.type === 'face') {
      const id = seg.data.id ?? seg.data.face_id;
      if (id !== undefined && id !== '') parts.push(`[表情:${String(id)}]`);
    } else if (seg.type === 'mface') {
      parts.push(`[表情:${String(seg.data.summary ?? seg.data.emoji_id ?? '商城表情')}]`);
    } else if (seg.type === 'video') {
      parts.push('[视频]');
    } else if (seg.type === 'record') {
      parts.push('[语音]');
    } else if (seg.type === 'file') {
      const name = seg.data.name ?? seg.data.file;
      parts.push(`[文件:${String(name ?? '未命名')}]`);
    } else if (seg.type === 'json') {
      parts.push(formatJsonCard(seg));
    } else if (seg.type === 'share') {
      const title = seg.data.title ?? seg.data.url;
      parts.push(`[分享:${String(title ?? '链接')}]`);
    }
  }
  return parts.join(' ');
}

function extractHttpImageUrl(candidate: unknown): string | undefined {
  if (typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function audioExtOf(ref: string): string | undefined {
  const clean = ref.split(/[?#]/)[0] ?? ref;
  const match = clean.match(/\.([a-z0-9]{2,5})$/i);
  return match?.[1]?.toLowerCase();
}

function decodeBase64Audio(raw: string, mime?: string): InboundMedia | undefined {
  const compact = raw.replace(/\s+/g, '');
  if (!compact) return undefined;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(compact, 'base64');
  } catch {
    return undefined;
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_AUDIO_REF_BYTES) return undefined;
  const ext = mime ? AUDIO_EXT_BY_MIME[mime] : undefined;
  return {
    data: new Uint8Array(bytes),
    ...(mime ? { mime } : {}),
    ...(ext ? { ext } : {}),
  };
}

/** 把 record 段/get_record 返回的引用归一成 InboundMedia；本地路径不读取，交给上层降级。 */
function audioFromRef(ref: string | undefined): InboundMedia | undefined {
  const value = String(ref ?? '').trim();
  if (!value) return undefined;

  const directUrl = extractHttpImageUrl(value);
  if (directUrl) {
    const ext = audioExtOf(directUrl);
    return { url: directUrl, ...(ext ? { ext } : {}) };
  }

  if (value.startsWith('base64://')) return decodeBase64Audio(value.slice('base64://'.length));

  if (value.startsWith('data:audio/')) {
    const match = /^data:(audio\/[^;,]+)?(?:;[^,]*)?;base64,(.*)$/s.exec(value);
    if (!match) return undefined;
    return decodeBase64Audio(match[2] ?? '', match[1]?.toLowerCase());
  }

  return undefined;
}

function getRecordRef(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ['url', 'file', 'data', 'base64'] as const) {
    const raw = record[key];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const text = raw.trim();
    if ((key === 'base64' || key === 'data') && !text.startsWith('base64://') && !text.startsWith('data:')) {
      return `base64://${text}`;
    }
    return text;
  }
  return undefined;
}

/**
 * OneBot record 段 → 入站语音：
 * 1. 有 http(s) 直链且不是 .silk/.amr 时直接使用；
 * 2. 无直链或为 QQ 原生 SILK/AMR 时，延迟到回合门控通过后调用 `get_record` 转码；
 * 3. 转码失败回退原链接，由媒体层识别编码后决定跳过转写（绝不阻断入站）。
 */
function collectAudioMedia(
  segments: MessageSegment[],
  getRecord?: (file: string, signal: AbortSignal) => Promise<unknown>,
): InboundMedia[] {
  const audios: InboundMedia[] = [];
  for (const seg of segments) {
    if (audios.length >= MAX_AUDIO_PER_MESSAGE) break;
    if (seg.type !== 'record') continue;

    const fileRef = typeof seg.data.file === 'string' ? seg.data.file : '';
    const urlRef = typeof seg.data.url === 'string' ? seg.data.url : typeof seg.data.path === 'string' ? seg.data.path : '';
    const directUrl = extractHttpImageUrl(urlRef) ?? extractHttpImageUrl(fileRef);
    const ext = audioExtOf(directUrl ?? fileRef ?? urlRef);
    const needsConversion = !directUrl || ext === 'silk' || ext === 'amr';

    const original = directUrl ? { url: directUrl, ...(ext ? { ext } : {}) } : audioFromRef(fileRef) ?? audioFromRef(urlRef);
    const sourceRef = fileRef || urlRef;
    if (needsConversion && getRecord && sourceRef && !original?.data) {
      audios.push({
        ...(original ?? { ext: 'mp3' }),
        async resolve(signal) {
          signal.throwIfAborted();
          try {
            const converted = await getRecord(sourceRef, signal);
            signal.throwIfAborted();
            return audioFromRef(getRecordRef(converted));
          } catch {
            signal.throwIfAborted();
            return undefined;
          }
        },
      });
    } else if (original) {
      audios.push(original);
    }
  }
  return audios;
}

/** 入站图片候选：在 `{url,path}` 之上保留协议端的表情包线索。 */
interface InboundImageRef {
  url?: string;
  path?: string;
  isAnimatedMeme?: boolean;
  summary?: string;
  sourceKind?: 'image' | 'qq_meme' | 'qq_mface';
}

/**
 * QQ 表情包线索：`sub_type === '1'`（v11 定义为"动画表情"）或 `summary` 含「表情」。
 * 只读协议端已给出的字段，不做任何猜测性推断。
 */
function qqMemeHint(data: MessageSegment['data']): { isAnimatedMeme: true; summary?: string } | undefined {
  const subType = data.subType ?? data.sub_type;
  const summary = typeof data.summary === 'string' && data.summary.trim() ? data.summary.trim() : undefined;
  const subTypeText = subType === undefined || subType === null ? '' : String(subType).trim();
  const looksMeme = subTypeText === '1' || (summary ? summary.includes('表情') : false);
  if (!looksMeme) return undefined;
  return { isAnimatedMeme: true, ...(summary ? { summary } : {}) };
}

function extractImagesFromSegments(
  segments: MessageSegment[],
  remainingSlots: number,
): InboundImageRef[] {
  const images: InboundImageRef[] = [];
  if (remainingSlots <= 0) return images;

  for (const seg of segments) {
    if (images.length >= remainingSlots) break;
    // 商城表情（mface）：文本占位之外，若带合法 http(s) 图片则一并纳入入站候选。
    if (seg.type === 'mface') {
      const urlVal = extractHttpImageUrl(seg.data.url) ?? extractHttpImageUrl(seg.data.file);
      if (!urlVal) continue;
      const summary =
        typeof seg.data.summary === 'string' && seg.data.summary.trim()
          ? seg.data.summary.trim()
          : undefined;
      images.push({
        url: urlVal,
        isAnimatedMeme: true,
        ...(summary ? { summary } : {}),
        sourceKind: 'qq_mface',
      });
      continue;
    }
    if (seg.type !== 'image') continue;
    const urlVal = extractHttpImageUrl(seg.data.url) ?? extractHttpImageUrl(seg.data.file);
    if (urlVal) {
      const hint = qqMemeHint(seg.data);
      images.push({
        url: urlVal,
        ...(hint ? { isAnimatedMeme: true } : {}),
        ...(hint?.summary ? { summary: hint.summary } : {}),
        // 普通图片不写 `sourceKind`：缺省即 `image`，避免给所有历史断言凭空加字段。
        ...(hint ? { sourceKind: 'qq_meme' as const } : {}),
      });
    }
  }
  return images;
}

function extractReferenceImages(segments: MessageSegment[], limit: number): string[] {
  const images: string[] = [];
  for (const { type, data } of segments) {
    if (type !== 'image' && type !== 'mface') continue;
    const url = extractHttpImageUrl(data.url) ?? extractHttpImageUrl(data.file);
    if (url) {
      images.push(url);
    } else if (type === 'image' && typeof data.file === 'string') {
      const file = data.file.trim();
      // 仅将不含路径分隔符、URI 语法或转义字符的 ID 传给 get_image。
      if (/^[A-Za-z0-9_-]{1,240}(?:\.[A-Za-z0-9]{1,12})?$/.test(file)) images.push(file);
    }
    if (images.length >= limit) break;
  }
  return images;
}

function normalizeSenderRole(role?: string): 'owner' | 'admin' | 'member' | undefined {
  if (role === 'owner' || role === 'admin' || role === 'member') return role;
  return undefined;
}

export async function normalizeOneBotMessage(params: {
  raw: OneBotRawMessage;
  route?: ReturnType<typeof botInstanceRoute>;
  selfId?: string;
  /** 仅本地缓存判定：回复的 message_id 是否是 Bot 自己发出的消息。严禁在此拉取 get_msg。 */
  isBotMessageId?: (messageId: string) => boolean;
  getGroupName?: (groupId: string) => Promise<string | undefined>;
  /** OneBot 扩展动作 get_record（out_format: mp3）；用于 SILK/AMR 转码。 */
  getRecord?: (file: string, signal: AbortSignal) => Promise<unknown>;
  replyFn: (content: ReplyContent) => Promise<void>;
}): Promise<UnifiedMessageEvent> {
  const { raw, getGroupName, replyFn } = params;
  const selfId = params.selfId || (raw.self_id !== undefined ? String(raw.self_id) : '');
  const chatType = raw.message_type === 'group' ? 'group' : 'private';
  const senderId = raw.user_id !== undefined ? String(raw.user_id) : 'unknown';
  const groupId =
    chatType === 'group' && raw.group_id !== undefined ? String(raw.group_id) : undefined;
  const { adapterId, network } = params.route ?? botInstanceRoute('onebot');
  const sessionId = `${chatType}:${chatType === 'group' ? groupId ?? 'unknown' : senderId}` as const;
  const scopeKey = `${network}:${sessionId}` as const;
  const messageId = raw.message_id !== undefined ? String(raw.message_id) : undefined;

  const senderName =
    chatType === 'group'
      ? raw.sender?.card?.trim() || raw.sender?.nickname?.trim() || senderId
      : raw.sender?.nickname?.trim() || senderId;

  let groupName = typeof raw.group_name === 'string' && raw.group_name.trim() ? raw.group_name.trim() : undefined;
  if (chatType === 'group' && !groupName && groupId && getGroupName) {
    try {
      groupName = await getGroupName(groupId);
    } catch {
      // Ignore group name lookup failures
    }
  }

  const segments = parseSegments(raw.message, raw.raw_message);
  const text = [extractTextFromSegments(segments), extractRichTextFromSegments(segments, selfId)]
    .filter(Boolean)
    .join(' ');
  const images = extractImagesFromSegments(segments, MAX_IMAGES_PER_MESSAGE);
  const audios = collectAudioMedia(segments, params.getRecord);
  const mentionsAll = segments.some(
    (seg) => seg.type === 'at' && String(seg.data.qq ?? '').trim() === 'all',
  );
  const isAtBot = Boolean(
    selfId &&
      segments.some((seg) => seg.type === 'at' && String(seg.data.qq ?? '') === selfId),
  );

  let isReplyToBot = false;
  let quoted: QuotedMessage | undefined;
  let replyToId: string | undefined;

  const replySeg = segments.find((s) => s.type === 'reply' && s.data.id !== undefined);
  if (replySeg) {
    // 归一化阶段零网络：只记录 ID。正文由 TurnRunner 在 Wake/Governance/Safety 之后按需拉取。
    replyToId = String(replySeg.data.id);
    quoted = { messageId: replyToId };
    const inlineSender = replySeg.data.user_id ?? replySeg.data.sender_id ?? replySeg.data.qq;
    if (selfId && inlineSender !== undefined && String(inlineSender) === selfId) {
      isReplyToBot = true;
    } else if (params.isBotMessageId?.(replyToId) === true) {
      isReplyToBot = true;
    }
  }

  const forwardIds: string[] = [];
  for (const seg of segments) {
    if (seg.type !== 'forward' && seg.type !== 'node') continue;
    const rawId = seg.data.id ?? seg.data.res_id ?? seg.data.resId;
    if (rawId === undefined || rawId === null) continue;
    const id = String(rawId).trim();
    if (id && !forwardIds.includes(id)) forwardIds.push(id);
  }

  return {
    platform: adapterId,
    chatType,
    ...(adapterId === 'onebot' ? { sessionId } : { sessionId: scopeKey, scopeKey }),
    groupId,
    groupName,
    messageId,
    senderId,
    senderName,
    senderRole: chatType === 'group' ? normalizeSenderRole(raw.sender?.role) : undefined,
    isAtBot,
    ...(selfId ? { botUid: selfId } : {}),
    isReplyToBot,
    ...(mentionsAll ? { mentionsAll: true } : {}),
    text,
    ...(replyToId ? { replyToId } : {}),
    ...(forwardIds.length > 0 ? { forwardIds } : {}),
    images: images.length > 0 ? images : undefined,
    ...(audios.length > 0 ? { audios } : {}),
    quoted,
    segments,
    raw,
    ...(selfId && senderId === selfId ? { synthetic: true } : {}),
    reply: replyFn,
  };
}

/** get_msg 返回体 → TurnRunner 可消费的引用摘要；纯函数，不发请求。 */
export function resolveReplyFromRaw(
  raw: OneBotRawMessage,
  fallbackId = '',
): ResolvedReplyMessage {
  const segments = parseSegments(raw.message, raw.raw_message);
  const text = [extractTextFromSegments(segments), extractRichTextFromSegments(segments)]
    .filter(Boolean)
    .join(' ')
    .trim();
  const images = extractReferenceImages(segments, 2);
  const flags: string[] = [];
  if (segments.some((seg) => seg.type === 'record')) flags.push('语音');
  if (segments.some((seg) => seg.type === 'file')) flags.push('文件');
  const senderId = raw.sender?.user_id !== undefined
    ? String(raw.sender.user_id)
    : raw.user_id !== undefined
      ? String(raw.user_id)
      : undefined;
  const senderName = raw.sender?.card?.trim() || raw.sender?.nickname?.trim() || senderId;
  return {
    messageId: raw.message_id !== undefined ? String(raw.message_id) : fallbackId,
    ...(senderId ? { senderId } : {}),
    ...(senderName ? { senderName } : {}),
    ...(text ? { text } : {}),
    ...(images.length ? { images } : {}),
    ...(flags.length ? { flags } : {}),
  };
}

function nodeSegments(value: unknown, rawFallback?: string): MessageSegment[] {
  if (Array.isArray(value)) return parseSegments(value as OneBotRawMessage['message'], rawFallback);
  if (typeof value === 'string') return parseSegments(value, rawFallback);
  return [];
}

function forwardNodeOf(input: unknown): ResolvedForwardNode | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  const data = record.data && typeof record.data === 'object'
    ? record.data as Record<string, unknown>
    : record;
  const segments = nodeSegments(
    record.message ?? data.message ?? data.content ?? record.content,
    typeof record.raw_message === 'string' ? record.raw_message : undefined,
  );
  const nested = segments
    .filter((seg) => seg.type === 'forward' || seg.type === 'node')
    .map((seg) => seg.data.id ?? seg.data.res_id ?? seg.data.resId)
    .filter((id): id is string => id !== undefined && id !== null && String(id).trim() !== '')
    .map(String);
  const text = [extractTextFromSegments(segments), extractRichTextFromSegments(segments)]
    .filter(Boolean)
    .join(' ')
    .trim();
  const sender = data.sender && typeof data.sender === 'object'
    ? data.sender as Record<string, unknown>
    : undefined;
  const senderName = String(
    sender?.card ?? sender?.nickname ?? data.nickname ?? data.name ?? sender?.user_id ?? data.user_id ?? '',
  ).trim() || undefined;
  const images = extractReferenceImages(segments, 2);
  const flags: string[] = [];
  if (segments.some((seg) => seg.type === 'record')) flags.push('语音');
  if (segments.some((seg) => seg.type === 'file')) flags.push('文件');
  if (!text && !nested.length && !images.length) return undefined;
  return {
    ...(senderName ? { senderName } : {}),
    ...(text ? { text } : {}),
    ...(images.length ? { images } : {}),
    ...(flags.length ? { flags } : {}),
    ...(nested.length === 1 ? { forwardId: nested[0] } : {}),
    ...(nested.length > 1 ? { forwardIds: nested } : {}),
  };
}

/** get_forward_msg 返回体 → 单层节点摘要；嵌套 ID 交给 TurnRunner 继续解析。 */
export function resolveForwardFromRaw(raw: unknown): ResolvedForwardNode[] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const candidates: unknown[] = [];
  if (Array.isArray(record.messages)) candidates.push(...record.messages);
  else if (Array.isArray(record.message)) {
    const message = record.message as Array<Record<string, unknown>>;
    if (message.length > 0 && message.every((item) => item?.type === 'node')) {
      candidates.push(...message.map((item) => item.data ?? item));
    } else {
      candidates.push(record);
    }
  } else if (record.data && typeof record.data === 'object') {
    const data = record.data as Record<string, unknown>;
    if (Array.isArray(data.messages)) candidates.push(...data.messages);
    else if (Array.isArray(data.message)) candidates.push(...data.message);
    else candidates.push(data);
  } else {
    candidates.push(record);
  }
  const nodes = candidates
    .map((item) => forwardNodeOf(item))
    .filter((item): item is ResolvedForwardNode => Boolean(item));
  return nodes.length > 0 ? nodes : undefined;
}

export function normalizeOneBotNotice(raw: OneBotRawEvent, route = botInstanceRoute('onebot')): PlatformNoticeEvent | undefined {
  if (raw.post_type !== 'notice' && raw.post_type !== 'request') return undefined;

  // 只保留协议标识。部分桥会把原消息、附件甚至嵌套转发附在撤回通知里。
  if (raw.post_type === 'notice' && (raw.notice_type === 'group_recall' || raw.notice_type === 'friend_recall')) {
    const group = raw.notice_type === 'group_recall';
    const userId = qqId(raw.user_id);
    const groupId = qqId(raw.group_id);
    const messageId = typeof raw.message_id === 'string' || Number.isSafeInteger(raw.message_id) ? String(raw.message_id) : '';
    if (!userId || (group ? !groupId : raw.group_id !== undefined) || !/^[\w-]{1,128}$/.test(messageId)) return;
    const session = group ? `group:${groupId}` : `private:${userId}`;
    return {
      platform: route.adapterId, kind: 'recall', userId, groupId, messageId,
      sessionId: route.adapterId === 'onebot' ? session : `${route.network}:${session}`,
      raw: {
        post_type: 'notice', notice_type: raw.notice_type, self_id: qqId(raw.self_id),
        operator_id: qqId(raw.operator_id), user_id: userId, group_id: groupId, message_id: messageId,
      },
    };
  }

  let kind: string;
  if (raw.post_type === 'notice') {
    if (raw.notice_type === 'notify') {
      kind = raw.sub_type === 'poke'
        ? 'poke'
        : raw.sub_type || 'notify';
    } else if (raw.notice_type === 'online_file') {
      kind = raw.sub_type === 'send' ? 'online_file_send' : 'online_file_receive';
    } else if (raw.notice_type === 'group_msg_emoji_like') {
      kind = 'emoji_like';
    } else {
      kind = raw.notice_type || 'notice';
    }
  } else {
    kind = raw.request_type === 'friend'
      ? 'friend_request'
      : raw.request_type === 'group'
        ? 'group_request'
        : `${raw.request_type || 'unknown'}_request`;
  }

  const groupId = raw.group_id !== undefined ? String(raw.group_id) : undefined;
  const senderId = raw.sender_id !== undefined ? String(raw.sender_id) : undefined;
  const operatorId = raw.operator_id !== undefined ? String(raw.operator_id) : undefined;
  const rawUserId = raw.user_id !== undefined ? String(raw.user_id) : undefined;
  const userId = kind === 'profile_like'
    ? operatorId ?? rawUserId ?? senderId
    : kind === 'poke' && !groupId
      ? senderId ?? rawUserId ?? operatorId
      : rawUserId ?? operatorId ?? senderId;
  const targetId = raw.target_id !== undefined ? String(raw.target_id) : undefined;
  const messageId = raw.message_id !== undefined ? String(raw.message_id) : undefined;
  const sessionId = groupId
    ? `group:${groupId}`
    : userId
      ? `private:${userId}`
      : undefined;

  return {
    platform: route.adapterId,
    kind,
    sessionId: sessionId && route.adapterId !== 'onebot' ? `${route.network}:${sessionId}` : sessionId,
    groupId,
    userId,
    targetId,
    messageId,
    raw,
  };
}

export function qqId(value: unknown): string | undefined {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return;
  return /^[1-9]\d{0,19}$/.test(String(value)) ? String(value) : undefined;
}

export {
  buildOneBotFileUploadRequests,
  buildOneBotSendPlan,
  buildOneBotSendRequest,
  waitForSegmentDelay,
} from './send.ts';
