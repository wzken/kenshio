import path from 'node:path';
import type { ChatMsg } from './history.ts';
import {
  isIpLiteral,
  isPrivateAddress,
  resolveHostAddresses,
  type InboundFile,
  type InboundMedia,
  type QuotedMessage,
} from '#kenshio/sdk';

const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_AUDIO_BYTES = 3.5 * 1024 * 1024;
const MAX_UPLOAD_TOTAL_BYTES = 3.5 * 1024 * 1024;
const MAX_IMAGE_UPLOADS = 4;
const MAX_AUDIO_UPLOADS = 2;
const MAX_TRANSCRIBE_BYTES = 5 * 1024 * 1024;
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

export async function decodeUploads(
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
export function decodeTranscribeAudio(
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

/** 历史版本引用与直接上传共用类型、内容和配额检查。引用只能由服务端解析。 */
export function decodeFiles(value: unknown, resolve: (cursor: unknown, file: string, sha256: unknown) => Buffer): { items: Array<InboundFile & { bytes: number }>; error?: string } {
  if (!Array.isArray(value)) return { items: [] };
  const items: Array<InboundFile & { bytes: number }> = [];
  if (value.length > MAX_FILE_UPLOADS) return { items, error: '每次最多发送 6 个文件' };
  let total = 0;
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return { items, error: '附件格式不正确' };
    const item = raw as { name?: unknown; data?: unknown; delivery?: { path?: unknown; cursor?: unknown; sha256?: unknown } };
    const ref = item.delivery;
    if (ref !== undefined && (!ref || typeof ref.path !== 'string' || item.data !== undefined || item.name !== undefined)) return { items, error: '交付引用格式不正确' };
    const name = path.basename(String(ref ? ref.path : item.name ?? '').trim()).slice(0, 120);
    const ext = path.extname(name).toLowerCase();
    const mime = INBOX_FILE_MIME[ext];
    if (!name || !mime) return { items, error: `仅支持 csv / xlsx / pdf / txt / md / json / html 文件（收到 ${name || '未命名'}）` };
    let bytes: Buffer;
    if (ref && typeof ref.path === 'string') {
      try { bytes = resolve(ref.cursor, ref.path, ref.sha256); }
      catch { return { items, error: '交付版本已清理或无法核实，请移除附件后重试。' }; }
    } else {
      const dataUrl = typeof item.data === 'string' ? item.data.trim() : '';
      const match = dataUrl.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
      if (!match) return { items, error: `${name}：只支持 data URL 上传` };
      bytes = Buffer.from(match[2]!.replace(/\s+/g, ''), 'base64');
    }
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
export function decodeQuoted(value: unknown): QuotedMessage | undefined {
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
export function compactMediaForStorage(message: ChatMsg): ChatMsg {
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
