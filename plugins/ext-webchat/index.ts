import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  isIpLiteral,
  isPrivateAddress,
  resolveHostAddresses,
  isToolSpillPath,
  resolveToolSpill,
  type AdapterCapabilities,
  type DeliveryTarget,
  type Deliverable,
  type OutboundMessage,
  type PlatformAdapter,
  type PluginConfigSchema,
  type InboundFile,
  type InboundMedia,
  type PipelineRequest,
  type ProgressEvent,
  type QuotedMessage,
  type ReplyContent,
  type TurnMeta,
  type UnifiedMessageEvent,
  type WebuiResponse,
  type WebuiService,
  writeJsonAtomic,
} from '#kenshio/sdk';

export const name = 'ext-webchat';
export const inject = { required: ['pipeline', 'webui'] };

export const schema: PluginConfigSchema = {
  title: '网页聊天测试台',
  fields: {
    defaultMode: {
      type: 'select',
      label: '默认测试模式',
      options: ['private', 'group'],
      labels: ['模拟私聊', '模拟群聊'],
      default: 'private',
    },
    mockGroupId: { type: 'string', label: '模拟群号', default: 'webchat-test-group' },
    mockUserId: { type: 'string', label: '模拟管理员测试 UID', default: 'web-admin' },
    allowObserveMemory: {
      type: 'boolean',
      label: '允许写入记忆（开启将旁听写入 L1/Iris）',
      default: false,
    },
    mockAsAdmin: { type: 'boolean', label: '以管理员测试身份发消息（需登记于 admins.json）', default: false },
  },
};

// ---------------------------------------------------------------------------
// 平台适配器（PlatformManager 契约，network=web）
// ---------------------------------------------------------------------------

interface WebChatReplyPayload {
  text: string;
  images?: string[];
  audios?: string[];
  files?: ChatMsg['files'];
  deliverables?: Deliverable[];
  reasoning?: string;
  telemetry?: ChatTelemetry;
  atomId?: string;
  ts?: string;
}

const webChatTurn = Symbol('webchat-turn');
interface WebChatTurn {
  sessionId: string;
  turnId?: string;
  signal: AbortSignal;
  reasoning: string;
  replies: ChatMsg[];
  telemetry?: ChatTelemetry;
}

interface WebChatActiveTurn {
  turnId: string;
  startedAt: number;
  text: string;
  reasoning: string;
  tools: string[];
  seq: number;
}

interface WebChatAdapterOptions {
  /** 先写 JSONL（并回填 atomId/telemetry），再交给 publish 推 SSE。 */
  persistReply: (sessionId: string, payload: WebChatReplyPayload) => ChatMsg;
  publish: (sessionId: string, message: ChatMsg, turnId?: string) => void;
  /** 原生流式增量（仅 sendStream 使用）；终态仍由 persistReply + publish 落盘。 */
  publishDelta?: (sessionId: string, text: string) => void;
  /** 把受控本地语音路径映射成当前 WebChat 的鉴权播放 URL，绝不把宿主绝对路径下发前端。 */
  resolveAudio?: (rawPath: string, sessionId: string) => string | undefined;
}

const WEB_CHAT_CAPABILITIES: AdapterCapabilities = {
  streaming: true,
  quote: true,
  forward: true,
  segmentedReply: true,
  richSegments: true,
  actions: [],
};

function sessionIdOf(target: DeliveryTarget): string {
  return `${target.chatType}:${target.targetId}`;
}

function outboundText(content: OutboundMessage): string {
  if (content.text) return content.text;
  if (content.segments?.length) return content.segments.join('');
  if (content.forwardNodes?.length) return content.forwardNodes.map((node) => node.text ?? '').join('\n');
  return '';
}

export function createWebChatPlatformAdapter(options: WebChatAdapterOptions): PlatformAdapter {
  return {
    id: 'webchat',
    network: 'web',
    capabilities: WEB_CHAT_CAPABILITIES,
    async send(target, content) {
      const sessionId = sessionIdOf(target);
      const turn = (content as OutboundMessage & { [webChatTurn]?: WebChatTurn })[webChatTurn];
      const current = turn?.sessionId === sessionId ? turn : undefined;
      if (current?.signal.aborted) return;
      const message = options.persistReply(sessionId, {
        text: outboundText(content),
        ...(content.images?.length ? { images: [...content.images] } : {}),
        ...(content.records?.length
          ? {
              audios: content.records
                .map((record) => options.resolveAudio?.(record, sessionId))
                .filter((audio): audio is string => Boolean(audio)),
            }
          : {}),
        ...(content.files?.length ? { files: content.files.map((file) => ({ ...file })) } : {}),
        ...(content.deliverables?.length ? { deliverables: [...content.deliverables] } : {}),
        ...(current?.reasoning ? { reasoning: current.reasoning } : {}),
        ...(current?.telemetry ? { telemetry: current.telemetry } : {}),
      });
      current?.replies.push(message);
      if (current?.turnId) options.publish(sessionId, message, current.turnId);
      else options.publish(sessionId, message);
    },
    async sendStream(target, chunks) {
      const sessionId = sessionIdOf(target);
      let text = '';
      for await (const chunk of chunks) {
        if (!chunk) continue;
        text += chunk;
        options.publishDelta?.(sessionId, chunk);
      }
      if (!text) return;
      const message = options.persistReply(sessionId, { text });
      options.publish(sessionId, message);
    },
  };
}

function registerWebChatPlatformAdapter(
  ctx: { get(name: string): unknown },
  options: WebChatAdapterOptions,
): (() => void) | undefined {
  const platform = ctx.get('platform') as
    | { registerAdapter(adapter: PlatformAdapter): () => void }
    | undefined;
  if (!platform) return undefined;
  return platform.registerAdapter(createWebChatPlatformAdapter(options));
}

// ---------------------------------------------------------------------------
// 会话存储（元数据 + 每会话 JSONL，避免每条消息全量读写）
// ---------------------------------------------------------------------------

interface ChatTelemetry {
  route: string;
  compileMs: number;
  reasonMs: number;
  totalMs: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  cacheHitRate: number;
  tools: string[];
}

interface ChatMsg {
  role: 'user' | 'assistant';
  text: string;
  /** 前端消息锚点：用户消息使用入站 messageId，助手消息在落盘时生成。 */
  atomId?: string;
  images?: string[];
  audios?: string[];
  /** 工作区产物投递（绝对路径只用于服务端校验，前端按文件名展示）。 */
  files?: { name?: string; file?: string; url?: string }[];
  /** P4.1 显式交稿；WebChat 右侧产物抽屉消费。 */
  deliverables?: Deliverable[];
  reasoning?: string;
  telemetry?: ChatTelemetry;
  ts: string;
}

interface ChatSession {
  id: string;
  chatType: 'private' | 'group';
  title: string;
  updatedAt: string;
  messages: ChatMsg[];
}
interface SessionMeta {
  id: string;
  chatType: 'private' | 'group';
  title: string;
  updatedAt: string;
}

type LegacySession = Omit<ChatSession, 'messages'> & { messages?: ChatMsg[] };

const MAX_MESSAGES_IN_MEMORY = 200;
const MAX_MESSAGES_PER_SESSION = 100;
const MAX_ACTIVE_SESSIONS = 50;
const MAX_SSE_PER_SESSION = 5;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_AUDIO_BYTES = 3.5 * 1024 * 1024;
const MAX_UPLOAD_TOTAL_BYTES = 3.5 * 1024 * 1024;
const MAX_IMAGE_UPLOADS = 4;
const MAX_AUDIO_UPLOADS = 2;
const MAX_TRANSCRIBE_BYTES = 5 * 1024 * 1024;
const TRANSCRIBE_TIMEOUT_MS = 60_000;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILE_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_FILE_UPLOADS = 6;
const INBOX_FILE_MIME: Record<string, string> = {
  '.csv': 'text/csv',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.html': 'text/html',
};
const MAX_INLINE_MEDIA_CHARS = 300_000;
const OMITTED_MEDIA_PREFIX = 'kenshio:omitted:';
/** 工作区文件下载上限：与工作区配额同量级，避免一次下载把控制台内存打满。 */
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;
const DOWNLOAD_MIME: Record<string, string> = {
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
};
const TTS_AUDIO_MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.opus': 'audio/ogg',
};

const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const AUDIO_MIME = new Set([
  'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/flac',
  'audio/mp4', 'audio/x-m4a', 'audio/amr', 'audio/silk', 'audio/x-silk',
]);
const TRANSCRIBE_MIME: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
};
const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
  'audio/amr': 'amr', 'audio/silk': 'silk', 'audio/x-silk': 'silk',
};

interface DecodedUpload {
  display: string;
  media: InboundMedia;
  bytes: number;
}

async function assertPublicMediaUrl(raw: string): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) return false;
  if (isIpLiteral(host)) return !isPrivateAddress(host);
  try {
    const addresses = await resolveHostAddresses(host);
    if (!addresses.length) return false;
    return addresses.every((address) => isIpLiteral(address) && !isPrivateAddress(address));
  } catch {
    return false;
  }
}

function hasValidMagic(bytes: Buffer, mime: string): boolean {
  const hex = bytes.subarray(0, 12).toString('hex');
  if (mime === 'image/png') return hex.startsWith('89504e470d0a1a0a');
  if (mime === 'image/jpeg') return hex.startsWith('ffd8ff');
  if (mime === 'image/gif') return hex.startsWith('47494638');
  if (mime === 'image/webp') return hex.startsWith('52494646') && hex.slice(16, 24) === '57454250';
  if (mime === 'audio/wav' || mime === 'audio/x-wav') return hex.startsWith('52494646') && hex.slice(16, 24) === '57415645';
  if (mime === 'audio/ogg') return hex.startsWith('4f676753');
  if (mime === 'audio/flac') return hex.startsWith('664c6143');
  if (mime === 'audio/amr') return hex.startsWith('2321414d52');
  if (mime === 'audio/silk' || mime === 'audio/x-silk') return hex.startsWith('232153494c4b');
  if (mime === 'audio/mp4' || mime === 'audio/x-m4a') return hex.slice(8, 16) === '66747970';
  if (mime === 'audio/mpeg' || mime === 'audio/mp3') {
    return hex.startsWith('494433') || /^ff(f|e|d)[0-9a-f]/.test(hex);
  }
  return true;
}

function hasValidTranscribeMagic(bytes: Buffer, mimeType: string): boolean {
  if (mimeType === 'audio/webm') {
    return bytes.length >= 4
      && bytes[0] === 0x1a
      && bytes[1] === 0x45
      && bytes[2] === 0xdf
      && bytes[3] === 0xa3;
  }
  if (mimeType === 'audio/ogg') return bytes.subarray(0, 4).toString('latin1') === 'OggS';
  if (mimeType === 'audio/wav' || mimeType === 'audio/x-wav' || mimeType === 'audio/wave') {
    return bytes.length >= 12
      && bytes.subarray(0, 4).toString('latin1') === 'RIFF'
      && bytes.subarray(8, 12).toString('latin1') === 'WAVE';
  }
  if (mimeType === 'audio/mp4' || mimeType === 'audio/m4a' || mimeType === 'audio/x-m4a') {
    return bytes.length >= 8 && bytes.subarray(4, 8).toString('latin1') === 'ftyp';
  }
  if (mimeType === 'audio/mpeg' || mimeType === 'audio/mp3') {
    return bytes.subarray(0, 3).toString('latin1') === 'ID3'
      || (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0);
  }
  return false;
}

/** 前端上传只允许 data URL 或公网 http(s)；绝不接受本地路径/file://。 */
async function decodeUpload(raw: unknown, kind: 'image' | 'audio'): Promise<DecodedUpload | string> {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return '空上传';
  if (/^https?:\/\//i.test(value)) {
    if (!(await assertPublicMediaUrl(value))) return '媒体地址必须是可公开访问的 http(s) 地址，不能指向本机/私网';
    return { display: value, media: { url: value }, bytes: 0 };
  }
  const match = value.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
  if (!match) return '只支持 data URL 或 http(s) 媒体地址（拒绝本地路径）';
  const mime = match[1]!.toLowerCase();
  const allowed = kind === 'image' ? IMAGE_MIME : AUDIO_MIME;
  if (!allowed.has(mime)) return kind === 'image' ? '图片类型仅支持 png/jpeg/webp/gif' : '音频类型不受支持';
  let bytes: Buffer;
  try {
    bytes = Buffer.from(match[2]!.replace(/\s+/g, ''), 'base64');
  } catch {
    return 'base64 解码失败';
  }
  if (bytes.byteLength === 0) return '媒体内容为空';
  const max = kind === 'image' ? MAX_IMAGE_BYTES : MAX_AUDIO_BYTES;
  if (bytes.byteLength > max) return kind === 'image' ? '单张图片不能超过 3MB' : '单个音频不能超过 3.5MB';
  if (!hasValidMagic(bytes, mime)) return kind === 'image' ? '图片内容与 MIME 类型不匹配' : '音频内容与 MIME 类型不匹配';
  return {
    display: value,
    bytes: bytes.byteLength,
    media: {
      data: new Uint8Array(bytes),
      mime,
      ...(EXT_BY_MIME[mime] ? { ext: EXT_BY_MIME[mime] } : {}),
    },
  };
}

async function decodeUploads(
  value: unknown,
  kind: 'image' | 'audio',
  alreadyBytes = 0,
): Promise<{ items: DecodedUpload[]; error?: string }> {
  if (!Array.isArray(value)) return { items: [] };
  const cap = kind === 'image' ? MAX_IMAGE_UPLOADS : MAX_AUDIO_UPLOADS;
  const items: DecodedUpload[] = [];
  let total = alreadyBytes;
  for (const raw of value.slice(0, cap)) {
    const decoded = await decodeUpload(raw, kind);
    if (typeof decoded === 'string') return { items, error: decoded };
    total += decoded.bytes;
    if (total > MAX_UPLOAD_TOTAL_BYTES) return { items, error: '单次上传附件合计不能超过 3.5MB' };
    items.push(decoded);
  }
  return { items };
}

/**
 * 录音转写只接受浏览器直接产生的音频 data URL。
 * MediaRecorder 常带 `;codecs=opus` 参数，且 WebM 不在普通音频附件白名单里，因此单独校验。
 */
function decodeTranscribeAudio(
  raw: unknown,
  rawFilename: unknown,
): { audio: Uint8Array; mimeType: string; filename: string } | { error: string } {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { error: '录音内容为空，请重新录制。' };
  const match = value.match(/^data:(audio\/[a-z0-9.+-]+(?:;[a-z0-9.+-]+=[^;,]*)*);base64,([\s\S]+)$/i);
  if (!match) return { error: '录音格式不正确，请重新录制。' };
  const mimeType = match[1]!.split(';', 1)[0]!.trim().toLowerCase();
  const extension = TRANSCRIBE_MIME[mimeType];
  if (!extension) return { error: '录音格式不受支持，请改用 WebM、Ogg、MP4、WAV 或 MP3 重新录制。' };
  const base64 = match[2]!.replace(/\s+/g, '');
  if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    return { error: '录音内容损坏，请重新录制。' };
  }
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.byteLength) return { error: '录音内容为空，请重新录制。' };
  if (bytes.byteLength > MAX_TRANSCRIBE_BYTES) {
    return { error: '录音不能超过 5MB，请缩短录音后重试。' };
  }
  if (!hasValidTranscribeMagic(bytes, mimeType)) {
    return { error: '录音格式不正确，请重新录制。' };
  }
  const requested = typeof rawFilename === 'string' ? path.basename(rawFilename.trim()) : '';
  const safeName = requested.replace(/[^\w.-]+/g, '_').slice(0, 120);
  return {
    audio: new Uint8Array(bytes),
    mimeType,
    filename: safeName || `recording.${extension}`,
  };
}

/** WebChat 数据文件上传：只收 data URL，按扩展名限定类型，单文件 ≤20MB / 单次 ≤24MB。 */
function decodeFiles(value: unknown): { items: Array<InboundFile & { bytes: number }>; error?: string } {
  if (!Array.isArray(value)) return { items: [] };
  const items: Array<InboundFile & { bytes: number }> = [];
  let total = 0;
  for (const raw of value.slice(0, MAX_FILE_UPLOADS)) {
    if (!raw || typeof raw !== 'object') return { items, error: '附件格式不正确' };
    const item = raw as { name?: unknown; data?: unknown };
    const name = path.basename(String(item.name ?? '').trim()).slice(0, 120);
    const ext = path.extname(name).toLowerCase();
    const mime = INBOX_FILE_MIME[ext];
    if (!name || !mime) return { items, error: `仅支持 csv / xlsx / pdf / txt / md / json / html 文件（收到 ${name || '未命名'}）` };
    const dataUrl = typeof item.data === 'string' ? item.data.trim() : '';
    const match = dataUrl.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
    if (!match) return { items, error: `${name}：只支持 data URL 上传` };
    const bytes = Buffer.from(match[2]!.replace(/\s+/g, ''), 'base64');
    if (bytes.byteLength === 0) return { items, error: `${name} 内容为空` };
    if (bytes.byteLength > MAX_FILE_BYTES) return { items, error: `${name} 超过单文件 20MB 上限` };
    total += bytes.byteLength;
    if (total > MAX_FILE_TOTAL_BYTES) return { items, error: '单次上传附件合计不能超过 24MB' };
    if (ext === '.pdf' && bytes.subarray(0, 4).toString('latin1') !== '%PDF') {
      return { items, error: `${name} 不是有效的 PDF` };
    }
    if (ext === '.xlsx' && bytes.subarray(0, 2).toString('latin1') !== 'PK') {
      return { items, error: `${name} 不是有效的 xlsx` };
    }
    items.push({ name, mime, data: new Uint8Array(bytes), bytes: bytes.byteLength });
  }
  return { items };
}

/** 引用只接受前端展示过的短文本锚点；绝不把任意对象透传给模型上下文。 */
function decodeQuoted(value: unknown): QuotedMessage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const text = typeof record.text === 'string' ? record.text.trim().slice(0, 4000) : '';
  const messageId = typeof record.messageId === 'string' ? record.messageId.trim().slice(0, 120) : '';
  if (!text && !messageId) return undefined;
  return {
    ...(messageId ? { messageId } : {}),
    ...(text ? { text } : {}),
    ...(typeof record.senderName === 'string' && record.senderName.trim()
      ? { senderName: record.senderName.trim().slice(0, 80) }
      : {}),
  };
}

/** JSONL 只保留小附件原文；大 base64 落盘时降级为可识别占位，避免单会话文件膨胀。 */
function compactMediaForStorage(message: ChatMsg): ChatMsg {
  const compact = (value: string, kind: 'image' | 'audio'): string => {
    if (!value.startsWith('data:') || value.length <= MAX_INLINE_MEDIA_CHARS) return value;
    return `${OMITTED_MEDIA_PREFIX}${kind}:${value.length}`;
  };
  return {
    ...message,
    ...(message.images ? { images: message.images.map((item) => compact(item, 'image')) } : {}),
    ...(message.audios ? { audios: message.audios.map((item) => compact(item, 'audio')) } : {}),
  };
}

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  const dataRoot = typeof config.__dataDir === 'string' ? config.__dataDir : path.resolve('data');
  const storeDir = path.join(dataRoot, 'plugin-data', name);
  const storePath = path.join(storeDir, 'sessions.json');
  const messageDir = path.join(storeDir, 'messages');
  const ttsAudioRoot = path.join(path.resolve(dataRoot), 'cache', 'ext-tts');
  const mockUserId = String(config.mockUserId || 'web-admin');
  let adminUids = new Set<string>();
  try {
    const admins = JSON.parse(fs.readFileSync(path.join(dataRoot, 'admins.json'), 'utf8')) as unknown;
    if (Array.isArray(admins)) {
      adminUids = new Set(admins
        .filter((item): item is { uid: string } => Boolean(item && typeof item === 'object' && typeof (item as { uid?: unknown }).uid === 'string'))
        .map((item) => item.uid));
    }
  } catch {
    // 没有 admins.json 时 mockAsAdmin 一律降级为普通测试身份
  }
  const effectiveMockAdmin = Boolean(config.mockAsAdmin) && adminUids.has(mockUserId);

  const resolveControlledTtsAudio = (rawPath: string): string | undefined => {
    const ext = path.extname(rawPath).toLowerCase();
    if (!TTS_AUDIO_MIME[ext]) return undefined;
    try {
      const realRoot = fs.realpathSync(ttsAudioRoot);
      const candidate = path.resolve(rawPath);
      const realFile = fs.realpathSync(candidate);
      const relative = path.relative(realRoot, realFile);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 5 * 1024 * 1024) return undefined;
      return realFile;
    } catch {
      return undefined;
    }
  };

  const ttsAudioUrl = (rawPath: string, sessionId: string): string | undefined => {
    const file = resolveControlledTtsAudio(rawPath);
    if (!file) return undefined;
    return `/api/ext/ext-webchat/audio?sessionId=${encodeURIComponent(sessionId)}&name=${encodeURIComponent(path.basename(file))}`;
  };

  const sseClients = new Map<string, Set<WebuiResponse>>();
  const activeTurns = new Map<string, AbortController>();
  const activeControls = new Map<string, AbortController>();
  const activeTurnStates = new Map<string, WebChatActiveTurn>();
  const sessions = new Map<string, ChatSession>();
  const sessionIndex = new Map<string, SessionMeta>();
  const turns = new WeakMap<NonNullable<UnifiedMessageEvent['onProgress']>, WebChatTurn>();
  let metaTimer: ReturnType<typeof setTimeout> | undefined;

  const pipelineConfig = () => {
    try {
      return ctx.pipeline.getConfig?.();
    } catch {
      return undefined;
    }
  };

  /** 历史会话也按当前展示策略过滤，避免关闭思考展示后旧记录继续泄露。 */
  const visibleMessages = (messages: readonly ChatMsg[]): ChatMsg[] => {
    if (pipelineConfig()?.displayReasoningText === true) return [...messages];
    return messages.map((message) => {
      if (!message.reasoning) return message;
      const visible = { ...message };
      delete visible.reasoning;
      return visible;
    });
  };

  /** base64url 可读且文件名安全；超长 sessionId 退回 sha256，避免 ENAMETOOLONG。 */
  const fileKey = (sessionId: string): string => {
    const encoded = Buffer.from(sessionId).toString('base64url');
    return encoded.length <= 180 ? encoded : `sha256-${crypto.createHash('sha256').update(sessionId).digest('hex')}`;
  };

  const messageFile = (sessionId: string): string => path.join(messageDir, `${fileKey(sessionId)}.jsonl`);

  const readMessages = (sessionId: string): ChatMsg[] => {
    try {
      return fs
        .readFileSync(messageFile(sessionId), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ChatMsg);
    } catch {
      return [];
    }
  };

  const saveMeta = (): void => {
    metaTimer = undefined;
    const meta = [...sessionIndex.values()]
      .map((session) => ({
        id: session.id,
        chatType: session.chatType,
        title: session.title,
        updatedAt: session.updatedAt,
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    writeJsonAtomic(storePath, meta);
  };

  const touchSession = (session: ChatSession): void => {
    sessions.delete(session.id);
    sessions.set(session.id, session);
    while (sessions.size > MAX_ACTIVE_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
  };

  const hydrateSession = (sessionId: string): ChatSession | undefined => {
    const cached = sessions.get(sessionId);
    if (cached) {
      touchSession(cached);
      return cached;
    }
    const meta = sessionIndex.get(sessionId);
    if (!meta) return undefined;
    const session: ChatSession = {
      ...meta,
      messages: readMessages(sessionId).slice(-MAX_MESSAGES_PER_SESSION),
    };
    sessions.set(sessionId, session);
    touchSession(session);
    return session;
  };


  const scheduleMeta = (): void => {
    if (metaTimer) return;
    metaTimer = setTimeout(() => {
      try {
        saveMeta();
      } catch {
        // 元数据落盘失败不阻塞消息
      }
    }, 500);
    metaTimer.unref?.();
  };

  // 旧格式（sessions.json 内嵌 messages）一次性迁移为每会话 JSONL；只保留元数据索引。
  try {
    const legacySessions = JSON.parse(fs.readFileSync(storePath, 'utf8')) as LegacySession[];
    for (const legacy of legacySessions) {
      if (Array.isArray(legacy.messages) && legacy.messages.length) {
        fs.mkdirSync(messageDir, { recursive: true });
        const tail = legacy.messages.slice(-MAX_MESSAGES_PER_SESSION);
        fs.appendFileSync(messageFile(legacy.id), tail.map((message) => `${JSON.stringify(message)}\n`).join(''));
      }
      sessionIndex.set(legacy.id, {
        id: legacy.id,
        chatType: legacy.chatType,
        title: legacy.title,
        updatedAt: legacy.updatedAt,
      });
    }
    if (sessionIndex.size) saveMeta();
  } catch {
    // 首次启动/文件损坏：按空会话启动
  }

  const sseFrame = (event: string, data: unknown): string =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  const pushSse = (sessionId: string, event: string, data: unknown): void => {
    const clients = sseClients.get(sessionId);
    if (!clients) return;
    const frame = sseFrame(event, data);
    for (const response of [...clients]) {
      if (response.writableEnded || response.destroyed) {
        clients.delete(response);
        continue;
      }
      try {
        response.write?.(frame);
      } catch {
        clients.delete(response);
        try {
          response.end?.();
        } catch {
          // 连接已断开
        }
      }
    }
    if (!clients.size) sseClients.delete(sessionId);
  };

  const activeTurnPayload = (sessionId: string, state: WebChatActiveTurn): Record<string, unknown> => {
    const config = pipelineConfig();
    return {
      sessionId,
      active: true,
      turnId: state.turnId,
      startedAt: state.startedAt,
      elapsedMs: Math.max(0, Date.now() - state.startedAt),
      text: state.text,
      reasoning: config?.displayReasoningText === true ? state.reasoning : '',
      tools: config?.showToolUseStatus === false ? [] : [...state.tools],
      seq: state.seq,
    };
  };

  const appendMessage = (sessionId: string, chatType: 'private' | 'group', message: ChatMsg): void => {
    let session = hydrateSession(sessionId);
    const persisted = compactMediaForStorage(message);
    fs.mkdirSync(messageDir, { recursive: true });
    fs.appendFileSync(messageFile(sessionId), `${JSON.stringify(persisted)}\n`);
    if (!session) {
      session = { id: sessionId, chatType, title: sessionId, updatedAt: message.ts, messages: [] };
      sessions.set(sessionId, session);
      sessionIndex.set(sessionId, {
        id: sessionId, chatType, title: sessionId, updatedAt: message.ts,
      });
      touchSession(session);
    }
    session.messages.push(message);
    session.updatedAt = message.ts;
    sessionIndex.set(sessionId, {
      id: session.id, chatType: session.chatType, title: session.title, updatedAt: session.updatedAt,
    });
    if (session.messages.length > MAX_MESSAGES_IN_MEMORY) {
      session.messages = session.messages.slice(-MAX_MESSAGES_PER_SESSION);
      try {
        fs.writeFileSync(
          messageFile(sessionId),
          session.messages.map((item) => `${JSON.stringify(compactMediaForStorage(item))}\n`).join(''),
        );
      } catch {
        // 压缩失败留待下次
      }
    }
    touchSession(session);
    scheduleMeta();
  };

  /** `GET /sessions?limit=&offset=`：默认最多 100 个会话，limit 上限 100，更早会话用 offset 翻页。 */
  const pageInt = (raw: unknown, fallback: number, max: number): number => {
    const value = Math.floor(Number(raw));
    return Number.isFinite(value) && value >= 0 ? Math.min(max, value) : fallback;
  };

  const listSessions = (limit: number, offset: number, query = '') => {
    const keyword = query.trim().toLowerCase();
    return [...sessionIndex.values()]
      .filter((meta) => !keyword || `${meta.id} ${meta.title}`.toLowerCase().includes(keyword))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(offset, offset + limit)
      .map((meta) => {
        const session = hydrateSession(meta.id);
        return {
          ...meta,
          messages: visibleMessages((session?.messages ?? []).slice(-MAX_MESSAGES_PER_SESSION)),
        };
      });
  };

  const deleteSession = (sessionId: string): void => {
    abortTurn(sessionId);
    activeControls.get(sessionId)?.abort();
    activeControls.delete(sessionId);
    sessions.delete(sessionId);
    sessionIndex.delete(sessionId);
    try {
      fs.writeFileSync(messageFile(sessionId), '');
    } catch {
      // 文件可能从未存在
    }
    scheduleMeta();
  };

  const renameSession = (sessionId: string, title: string): boolean => {
    const meta = sessionIndex.get(sessionId);
    if (!meta) return false;
    meta.title = title;
    meta.updatedAt = new Date().toISOString();
    const cached = sessions.get(sessionId);
    if (cached) {
      cached.title = title;
      cached.updatedAt = meta.updatedAt;
      touchSession(cached);
    }
    scheduleMeta();
    return true;
  };

  const normalizeReply = (
    content: ReplyContent,
    sessionId: string,
  ): { text: string; images?: string[]; audios?: string[]; files?: ChatMsg['files']; deliverables?: Deliverable[] } => {
    if (typeof content === 'string') return { text: content };

    const parts: string[] = [];
    const images: string[] = [...(content.images ?? [])];
    const audios = (content.records ?? [])
      .map((record) => ttsAudioUrl(record, sessionId))
      .filter((audio): audio is string => Boolean(audio));
    // 网页端没有视频播放器的通用能力，统一降级为可点击链接（附在文本末尾）
    for (const video of content.videos ?? []) {
      if (video) parts.push(`🎬 ${video}`);
    }
    if (content.text) parts.push(content.text);
    for (const node of content.forwardNodes ?? []) {
      const text = node.text?.trim();
      if (text) parts.push(`[${node.name?.trim() || 'Kenshio'}]: ${text}`);
      if (node.images?.length) images.push(...node.images);
    }
    return {
      text: parts.join('\n'),
      ...(images.length ? { images } : {}),
      ...(audios.length ? { audios } : {}),
      ...(content.files?.length ? { files: content.files } : {}),
      ...(content.deliverables?.length ? { deliverables: content.deliverables } : {}),
    };
  };

  const chatTypeOf = (sessionId: string): 'private' | 'group' =>
    sessionId.startsWith('group:') ? 'group' : 'private';

  /** 统一持久化助手消息：JSONL 追加成功后才允许 publish，保证重开页面可见。 */
  const persistAssistantReply = (sessionId: string, payload: WebChatReplyPayload): ChatMsg => {
    const showReasoning = pipelineConfig()?.displayReasoningText === true;
    const message: ChatMsg = {
      role: 'assistant',
      atomId: payload.atomId ?? crypto.randomUUID(),
      text: payload.text,
      ...(payload.images?.length ? { images: payload.images } : {}),
      ...(payload.audios?.length ? { audios: payload.audios } : {}),
      ...(payload.files?.length ? { files: payload.files } : {}),
      ...(payload.deliverables?.length ? { deliverables: payload.deliverables } : {}),
      ...(showReasoning && payload.reasoning ? { reasoning: payload.reasoning } : {}),
      ...(payload.telemetry ? { telemetry: payload.telemetry } : {}),
      ts: payload.ts ?? new Date().toISOString(),
    };
    appendMessage(sessionId, chatTypeOf(sessionId), message);
    return message;
  };

  const publishStoredMessage = (sessionId: string, message: ChatMsg, turnId?: string): void => {
    if (message.role === 'assistant' && turnId) {
      const state = activeTurnStates.get(sessionId);
      if (state?.turnId === turnId) state.text = '';
    }
    for (const deliverable of message.deliverables ?? []) {
      pushSse(sessionId, 'deliverable', {
        sessionId,
        atomId: message.atomId,
        deliverable,
        ...(turnId ? { turnId } : {}),
      });
    }
    pushSse(sessionId, 'reply', message);
    pushSse(sessionId, 'message_saved', {
      sessionId,
      message,
      ...(turnId ? { turnId } : {}),
    });
  };

  // v2 平台适配器：send() 先落盘，再推 deliverable / reply / message_saved。
  const disposePlatformAdapter = registerWebChatPlatformAdapter(ctx, {
    persistReply: persistAssistantReply,
    publish: publishStoredMessage,
    publishDelta: (sessionId, text) => {
      const state = activeTurnStates.get(sessionId);
      if (!state) {
        pushSse(sessionId, 'delta', { text });
        return;
      }
      state.text += text;
      state.seq += 1;
      pushSse(sessionId, 'delta', {
        text,
        sessionId,
        turnId: state.turnId,
        seq: state.seq,
      });
    },
    resolveAudio: ttsAudioUrl,
  });
  if (disposePlatformAdapter) ctx.effect(() => disposePlatformAdapter);

  ctx.on('bot/after-llm', (req: PipelineRequest, reply: ReplyContent, meta?: TurnMeta) => {
    // The actor copies the event when forming a batch but keeps the lead event's progress callback.
    const turn = req.event.onProgress && turns.get(req.event.onProgress);
    if (!turn) return;
    const usage = meta?.usage;
    const promptTokens = usage?.promptTokens ?? 0;
    if (meta) turn.telemetry = {
      route: `${req.event.chatType === 'group' ? '群聊' : '私聊'} / ${req.event.isAtBot ? '对话' : '旁听'}`,
      compileMs: meta.timings?.compileMs ?? 0,
      reasonMs: meta.timings?.reasonMs ?? 0,
      totalMs: meta.timings?.totalMs ?? 0,
      promptTokens,
      cachedTokens: usage?.cachedTokens ?? 0,
      completionTokens: usage?.completionTokens ?? 0,
      cacheHitRate: promptTokens > 0 ? Number(((usage?.cachedTokens ?? 0) / promptTokens).toFixed(4)) : 0,
      tools: req.tools.map((tool) => tool.name),
    };
    // PlatformManager copies outbound fields. The private symbol follows this reply only.
    return typeof reply === 'string'
      ? { text: reply, [webChatTurn]: turn }
      : { ...reply, [webChatTurn]: turn };
  });

  ctx.webui.registerRoute(name, 'GET', '/sessions', (req) => {
    const limit = pageInt(req.query?.limit, 100, 100);
    const offset = pageInt(req.query?.offset, 0, Number.MAX_SAFE_INTEGER);
    const query = String(req.query?.q ?? '');
    const page = listSessions(limit, offset, query);
    const defaults = {
      defaultMode: config.defaultMode ?? 'private',
      mockGroupId: config.mockGroupId ?? 'webchat-test-group',
      senderId: effectiveMockAdmin ? mockUserId : 'web-guest',
      mockAsAdmin: effectiveMockAdmin,
      allowObserveMemory: Boolean(config.allowObserveMemory),
    };
    return {
      sessions: page,
      total: query
        ? [...sessionIndex.values()].filter((meta) => `${meta.id} ${meta.title}`.toLowerCase().includes(query.trim().toLowerCase())).length
        : sessionIndex.size,
      limit,
      offset,
      truncated: offset + page.length < (query
        ? [...sessionIndex.values()].filter((meta) => `${meta.id} ${meta.title}`.toLowerCase().includes(query.trim().toLowerCase())).length
        : sessionIndex.size),
      defaults,
    };
  });

  const abortTurn = (sessionId: string, turnId?: string): boolean => {
    const activeState = activeTurnStates.get(sessionId);
    if (turnId !== undefined && activeState?.turnId !== turnId) return false;
    const controller = activeTurns.get(sessionId);
    if (!controller) return false;
    const terminalTurnId = activeState?.turnId;
    activeTurns.delete(sessionId);
    activeTurnStates.delete(sessionId);
    controller.abort();
    pushSse(sessionId, 'done', {
      sessionId,
      aborted: true,
      ...(terminalTurnId ? { turnId: terminalTurnId } : {}),
    });
    return true;
  };

  ctx.webui.registerRoute(name, 'POST', '/sessions/:id/abort', (req) => {
    const turnId = typeof req.body?.turnId === 'string' ? req.body.turnId : '';
    return { ok: true, aborted: turnId ? abortTurn(req.params?.id ?? '', turnId) : false };
  });

  ctx.webui.registerRoute(name, 'DELETE', '/sessions/:id', (req) => {
    const sessionId = req.params?.id ?? '';
    deleteSession(sessionId);
    ctx.emit('bot/session-reset', sessionId);
    return { ok: true };
  });

  ctx.webui.registerRoute(name, 'PATCH', '/sessions/:id', (req) => {
    const sessionId = req.params?.id ?? '';
    const title = String(req.body?.title ?? '').trim();
    if (!title || title.length > 80) return { ok: false, error: '会话标题不能为空且不超过 80 字。' };
    if (!renameSession(sessionId, title)) return { ok: false, error: '会话不存在。' };
    return { ok: true, session: sessionIndex.get(sessionId) };
  });

  /**
   * 下载当前工作区文件，或已经向该会话交稿的同域工具输出。
   */
  ctx.webui.registerRoute(name, 'GET', '/file', (req, res) => {
    const fail = (status: number, error: string): undefined => {
      try {
        res.writeHead?.(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end?.(JSON.stringify({ ok: false, error }));
      } catch {
        /* 客户端已断开 */
      }
      return undefined;
    };
    const sessionId = String(req.query?.sessionId ?? '');
    if (!/^(?:private|group):[A-Za-z0-9_.:@-]{1,128}$/.test(sessionId)) return fail(400, '非法 sessionId');
    const rawPath = String(req.query?.path ?? '');
    if (!rawPath || rawPath.length > 512 || rawPath.includes('\0')) return fail(400, '非法文件路径');
    const normalized = rawPath.replace(/\\/g, '/');
    if (normalized.split('/').includes('..')) return fail(404, '文件不存在');

    const scopeKey = `web:${sessionId}`;
    const scopeHash = crypto.createHash('sha256').update(scopeKey).digest('hex').slice(0, 16);
    try {
      let realFile: string;
      if (isToolSpillPath(dataRoot, rawPath)) {
        const spill = resolveToolSpill(dataRoot, rawPath, scopeKey);
        const published = spill && hydrateSession(sessionId)?.messages.some((message) =>
          message.role === 'assistant' && message.deliverables?.some(({ path: deliveredPath }) =>
            deliveredPath === spill || deliveredPath === rawPath,
          ),
        );
        if (!spill || !published) return fail(404, '文件不存在');
        realFile = spill;
      } else {
        const workspaceDir = path.join(fs.realpathSync(dataRoot), 'workspaces', scopeHash);
        if (path.relative(workspaceDir, fs.realpathSync(workspaceDir))) return fail(404, '文件不存在');
        const candidate = path.resolve(workspaceDir, normalized);
        const rel = path.relative(workspaceDir, candidate);
        if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return fail(404, '文件不存在');
        realFile = fs.realpathSync(candidate);
        if (path.relative(candidate, realFile) || !fs.lstatSync(candidate).isFile()) return fail(404, '文件不存在');
      }
      const stat = fs.statSync(realFile);
      if (!stat.isFile() || stat.size > MAX_DOWNLOAD_BYTES) return fail(404, '文件不存在或超出下载上限');
      const requestedName = String(req.query?.name ?? '').replace(/[\r\n"\\/]/g, '').trim();
      const name = (requestedName || path.basename(realFile)).slice(0, 128) || 'download';
      const mime = DOWNLOAD_MIME[path.extname(realFile).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead?.(200, {
        'Content-Type': mime,
        'Content-Length': String(stat.size),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Cache-Control': 'no-store',
      });
      res.end?.(fs.readFileSync(realFile));
    } catch {
      return fail(404, '文件不存在');
    }
    return undefined;
  });

  /** ext-tts 的受控播放路由：只允许 data/cache/ext-tts 内真实文件，前端不接触宿主绝对路径。 */
  ctx.webui.registerRoute(name, 'GET', '/audio', (req, res) => {
    const fail = (status: number): undefined => {
      try {
        res.writeHead?.(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end?.(JSON.stringify({ ok: false, error: '音频不存在' }));
      } catch {
        // 客户端已断开
      }
      return undefined;
    };
    const sessionId = String(req.query?.sessionId ?? '');
    const audioName = String(req.query?.name ?? '');
    if (!/^(?:private|group):[A-Za-z0-9_.@-]{1,128}$/.test(sessionId)) return fail(400);
    if (!/^[0-9a-f-]{36}\.(?:mp3|wav|opus)$/i.test(audioName)) return fail(404);
    const file = resolveControlledTtsAudio(path.join(ttsAudioRoot, audioName));
    if (!file) return fail(404);
    const expectedUrl = `/api/ext/ext-webchat/audio?sessionId=${encodeURIComponent(sessionId)}&name=${encodeURIComponent(audioName)}`;
    const published = hydrateSession(sessionId)?.messages.some((message) => message.audios?.includes(expectedUrl));
    if (!published) return fail(404);
    try {
      const stat = fs.statSync(file);
      const mime = TTS_AUDIO_MIME[path.extname(file).toLowerCase()];
      if (!mime || stat.size > 5 * 1024 * 1024) return fail(404);
      res.writeHead?.(200, {
        'Content-Type': mime,
        'Content-Length': String(stat.size),
        'Content-Disposition': `inline; filename="${audioName}"`,
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end?.(fs.readFileSync(file));
      return undefined;
    } catch {
      return fail(404);
    }
  });

  ctx.webui.registerRoute(name, 'POST', '/transcribe', async (req) => {
    const webui = ctx.get('webui') as WebuiService | undefined;
    if (webui?.isAuthDisabled?.()) {
      return { ok: false, error: '当前处于无鉴权模式，已禁止录音转写。' };
    }
    const decoded = decodeTranscribeAudio(req.body?.audio, req.body?.filename);
    if ('error' in decoded) return { ok: false, error: decoded.error };
    const llm = ctx.get('llm') as Context['llm'] | undefined;
    if (!llm) {
      return { ok: false, error: '语音转写尚未配置，请前往「模型与路由」为语音转写绑定模型后再试。' };
    }
    try {
      const result = await llm.transcribe({
        audio: decoded.audio,
        mimeType: decoded.mimeType,
        filename: decoded.filename,
        timeoutMs: TRANSCRIBE_TIMEOUT_MS,
      });
      const text = result.text.trim();
      if (!text) {
        return { ok: false, error: '没有识别到语音内容，请靠近麦克风重试或直接输入文字。' };
      }
      return {
        ok: true,
        text,
        ...(result.language ? { language: result.language } : {}),
        ...(result.durationSec !== undefined ? { durationSec: result.durationSec } : {}),
        model: result.model,
      };
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code ?? '')
        : '';
      if (code === 'ERR_LLM_ASR_NOT_CONFIGURED') {
        return { ok: false, error: '语音转写尚未配置，请前往「模型与路由」为语音转写绑定模型后再试。' };
      }
      const message = error instanceof Error ? error.message : '';
      if (message.includes('空转写')) {
        return { ok: false, error: '没有识别到语音内容，请靠近麦克风重试或直接输入文字。' };
      }
      return { ok: false, error: '语音转写失败，请检查语音模型配置后重试。' };
    }
  }, { maxBodyBytes: 8 * 1024 * 1024 });

  ctx.webui.registerRoute(name, 'GET', '/stream/:sessionId', async (req, res) => {
    const sessionId = req.params?.sessionId ?? '';
    const clients = sseClients.get(sessionId) ?? new Set<WebuiResponse>();
    sseClients.set(sessionId, clients);
    while (clients.size >= MAX_SSE_PER_SESSION) {
      const oldest = clients.values().next().value;
      if (!oldest) break;
      clients.delete(oldest);
      try {
        oldest.end?.();
      } catch {
        // 旧连接已断开
      }
    }

    let settle: () => void = () => {};
    const timers: { heartbeat?: ReturnType<typeof setInterval> } = {};
    let closed = false;

    // 幂等收尾：摘定时器、摘客户端、结束响应并 resolve handler。先挂监听再写帧：
    // 若断开发生在挂监听之前，旧实现会永远 pending 并把死连接留在 Set 里（窄窗口泄漏）。
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (timers.heartbeat) clearInterval(timers.heartbeat);
      clients.delete(res);
      if (!clients.size && sseClients.get(sessionId) === clients) sseClients.delete(sessionId);
      req.off?.('error', cleanup);
      res.off?.('close', cleanup);
      res.off?.('error', cleanup);
      try {
        if (!res.writableEnded) res.end?.();
      } catch {
        // 已断开
      }
      settle();
    };

    const pending = new Promise<void>((resolve) => {
      settle = resolve;
      req.on?.('error', cleanup);
      res.once?.('error', cleanup);
      res.once?.('close', cleanup);
    });

    // 监听挂上后立即复查：连接早已断开时直接 done，不再等心跳/close 事件。
    const destroyed = (req as { destroyed?: boolean }).destroyed;
    if (closed || destroyed || res.destroyed || res.writableEnded) {
      cleanup();
      return;
    }

    clients.add(res);
    try {
      res.writeHead?.(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      const active = activeTurnStates.get(sessionId);
      res.write?.(sseFrame('ready', {
        sessionId,
        ...(active ? { turnId: active.turnId } : {}),
      }));
      if (active) {
        res.write?.(sseFrame('resume', activeTurnPayload(sessionId, active)));
      } else {
        res.write?.(sseFrame('state', { sessionId, active: false }));
      }
    } catch (error) {
      cleanup();
      throw error;
    }
    if (closed) return;

    // 心跳注释帧防代理/宿主 fetch 空闲超时；对端已消失但 close 未派发时靠心跳自清理。
    timers.heartbeat = setInterval(() => {
      if (res.destroyed || res.writableEnded) cleanup();
      else {
        try {
          res.write?.(': ping\n\n');
        } catch {
          cleanup();
        }
      }
    }, 15_000);
    timers.heartbeat.unref?.();

    await pending;
  });

  ctx.webui.registerRoute(name, 'POST', '/send', async (req) => {
    const body = req.body ?? {};
    const chatType: 'private' | 'group' = body.chatType === 'group' ? 'group' : 'private';
    const senderId = effectiveMockAdmin ? mockUserId : 'web-guest';
    const sessionId = String(body.sessionId || (chatType === 'group'
      ? `group:${body.groupId || config.mockGroupId || 'webchat-test-group'}`
      : `private:${senderId}`));
    if (!/^(?:private|group):[A-Za-z0-9_.@-]{1,128}$/.test(sessionId) || !sessionId.startsWith(`${chatType}:`)) {
      return { ok: false, error: '非法 sessionId' };
    }
    const groupId = chatType === 'group' ? sessionId.slice('group:'.length) : undefined;
    const text = String(body.text ?? '').trim();
    const decodedImages = await decodeUploads(body.images, 'image');
    if (decodedImages.error) return { ok: false, error: decodedImages.error };
    const decodedAudios = await decodeUploads(
      body.audios,
      'audio',
      decodedImages.items.reduce((sum, item) => sum + item.bytes, 0),
    );
    if (decodedAudios.error) return { ok: false, error: decodedAudios.error };
    const decodedFiles = decodeFiles(body.files);
    if (decodedFiles.error) return { ok: false, error: decodedFiles.error };
    const quoted = decodeQuoted(body.quoted);
    if (!text && decodedImages.items.length === 0 && decodedAudios.items.length === 0 && decodedFiles.items.length === 0) {
      return { ok: false, error: '消息内容不能为空' };
    }
    const isAtBot = body.isAtBot !== false;
    const slashOnly = ctx.pipeline.isSlashOnlyCommand(text, chatType, isAtBot);
    const concurrentControl = activeTurnStates.has(sessionId) || activeTurns.has(sessionId);
    if (concurrentControl && (!slashOnly || activeControls.has(sessionId))) {
      return { ok: false, error: '本会话正在执行，请等待完成或中止本轮。' };
    }
    const displayImages = decodedImages.items.map((item) => item.display);
    const displayAudios = decodedAudios.items.map((item) => item.display);
    const userAtomId = crypto.randomUUID();
    const userTs = new Date().toISOString();
    const skipMemory = config.allowObserveMemory === false
      ? true
      : body.skipMemory === true
        ? true
        : body.writeMemory === true
          ? false
          : !config.allowObserveMemory;

    const userMessage: ChatMsg = {
      role: 'user',
      atomId: userAtomId,
      // Slash arguments can include a sensitive decision reason. Keep only the command in history.
      text: slashOnly ? text.split(/\s/, 1)[0] : text,
      images: displayImages.length ? displayImages : undefined,
      audios: displayAudios.length ? displayAudios : undefined,
      files: decodedFiles.items.length ? decodedFiles.items.map((item) => ({ name: item.name })) : undefined,
      ts: userTs,
    };
    const controller = new AbortController();
    const requests = concurrentControl ? activeControls : activeTurns;
    requests.set(sessionId, controller);
    const activeState: WebChatActiveTurn | undefined = concurrentControl
      ? undefined
      : {
          turnId: crypto.randomUUID(),
          startedAt: Date.now(),
          text: '',
          reasoning: '',
          tools: [],
          seq: 0,
        };
    if (activeState) {
      activeTurnStates.set(sessionId, activeState);
      pushSse(sessionId, 'state', activeTurnPayload(sessionId, activeState));
    }
    const turn: WebChatTurn = {
      sessionId,
      signal: controller.signal,
      reasoning: '',
      replies: [],
      ...(activeState ? { turnId: activeState.turnId } : {}),
    };

    const event: UnifiedMessageEvent = {
      platform: 'webchat',
      chatType,
      sessionId,
      groupId,
      groupName: chatType === 'group' ? String(body.groupName || 'WebChat 测试群') : undefined,
      messageId: userAtomId,
      senderId,
      senderName: String(body.senderName || (effectiveMockAdmin ? 'WebAdmin' : 'WebGuest')),
      isAtBot,
      isReplyToBot: Boolean(body.isReplyToBot),
      text,
      images: decodedImages.items.length ? decodedImages.items.map((item) => item.media) : undefined,
      ...(decodedAudios.items.length ? { audios: decodedAudios.items.map((item) => item.media) } : {}),
      ...(decodedFiles.items.length
        ? {
            files: decodedFiles.items.map((item) => ({
              name: item.name,
              mime: item.mime,
              data: item.data,
            })),
          }
        : {}),
      ...(quoted ? { quoted } : {}),
      synthetic: true,
      // /send is reachable only through the central authenticated WebUI write gate.
      humanInput: true,
      skipMemory,
      onProgress: (progress: ProgressEvent) => {
        if (controller.signal.aborted || concurrentControl) return;
        const snapshot = activeTurnStates.get(sessionId);
        if (!activeState || snapshot !== activeState) return;
        const config = pipelineConfig();
        if (progress.kind === 'reasoning') {
          if (config?.displayReasoningText !== true) return;
          if (progress.text) {
            turn.reasoning += progress.text;
            snapshot.reasoning += progress.text;
          }
        }
        if ((progress.kind === 'tool_start' || progress.kind === 'tool_end') && config?.showToolUseStatus === false) {
          return;
        }
        if (progress.kind === 'delta' && progress.text) snapshot.text += progress.text;
        if ((progress.kind === 'tool_start' || progress.kind === 'tool_end') && progress.tool) {
          snapshot.tools.push(progress.kind === 'tool_end' ? `${progress.tool} ✓` : progress.tool);
        }
        snapshot.seq += 1;
        pushSse(sessionId, progress.kind, {
          ...progress,
          sessionId,
          turnId: snapshot.turnId,
          seq: snapshot.seq,
        });
      },
      reply: async (content) => {
        if (controller.signal.aborted) return;
        const normalized = normalizeReply(content, sessionId);
        const message = persistAssistantReply(sessionId, {
          ...normalized,
          ...(turn.reasoning ? { reasoning: turn.reasoning } : {}),
        });
        turn.replies.push(message);
        publishStoredMessage(sessionId, message, activeState?.turnId);
      },
    };

    turns.set(event.onProgress!, turn);
    let savedMessage: ChatMsg | undefined;
    const fail = (error: string) => {
      const ownsActiveState = activeState !== undefined && activeTurnStates.get(sessionId) === activeState;
      if (ownsActiveState) activeTurnStates.delete(sessionId);
      // ext-bridge reserves the SSE event name `error` for transport errors.
      if (!controller.signal.aborted && !concurrentControl && (activeState === undefined || ownsActiveState)) {
        pushSse(sessionId, 'failed', {
          sessionId,
          message: error,
          ...(activeState ? { turnId: activeState.turnId } : {}),
        });
      }
      return { ok: false, sessionId, message: savedMessage, replies: turn.replies, error };
    };
    try {
      appendMessage(sessionId, chatType, userMessage);
      savedMessage = userMessage;
      pushSse(sessionId, 'message_saved', { sessionId, message: userMessage });
      const ingress = ctx.get('ingress') as Context['ingress'] | undefined;
      if (!ingress) return fail('本轮执行失败，请稍后重试。');
      const receipt = await ingress.submit(event, controller.signal, { controlOnly: slashOnly });
      if (controller.signal.aborted) return fail('本轮已中止。');
      if (receipt.kind === 'rejected') return fail('消息未被接收，请稍后重试。');
      if (receipt.kind === 'turn') {
        const { status, outcome } = receipt.result;
        if (status === 'aborted' || outcome === 'aborted') return fail('本轮已中止。');
        if (status === 'failed' || outcome === 'failed') return fail('本轮执行失败，请稍后重试。');
      }
      // Session SSE terminal events belong only to the ordinary turn that still owns the session.
      const ownsActiveState = activeState !== undefined && activeTurnStates.get(sessionId) === activeState;
      if (ownsActiveState) activeTurnStates.delete(sessionId);
      if (!concurrentControl && activeState && ownsActiveState) {
        pushSse(sessionId, 'done', {
          sessionId,
          replyCount: turn.replies.length,
          turnId: activeState.turnId,
        });
      }
      return { ok: true, sessionId, message: userMessage, replies: turn.replies };
    } catch {
      if (controller.signal.aborted) return fail('本轮已中止。');
      return fail(savedMessage ? '本轮执行失败，请稍后重试。' : '消息保存失败，请稍后重试。');
    } finally {
      if (requests.get(sessionId) === controller) {
        const stillRunning = activeState !== undefined && activeTurnStates.get(sessionId) === activeState;
        if (!stillRunning) requests.delete(sessionId);
      }
    }
  }, { maxBodyBytes: 32 * 1024 * 1024 });

  ctx.effect(() => () => {
    for (const sessionId of activeTurns.keys()) abortTurn(sessionId);
    activeTurnStates.clear();
    for (const controller of activeControls.values()) controller.abort();
    activeControls.clear();
    for (const clients of sseClients.values()) {
      for (const response of clients) {
        try {
          response.end?.();
        } catch {
          // 忽略关闭失败
        }
      }
    }
    sseClients.clear();
    if (metaTimer) clearTimeout(metaTimer);
    try {
      saveMeta();
    } catch {
      // 卸载时忽略
    }
  });
}
