import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { AdapterSendResult, DeliveryTarget, OutboundMessage, ReplyContent, ScopeKey } from '../../contracts.ts';
import { detectMediaFormat } from '../../runtime/media-ingest.ts';
import { detectTelegramImage, TELEGRAM_MAX_PHOTO_BYTES, TelegramTransportError, type TelegramMessageMethod } from './transport.ts';

const MAX_TEXT_LENGTH = 4096;
const MAX_SEGMENT_DELAY_MS = 5000;
const SENT_MESSAGE_LIMIT = 1024;
const MAX_SPEECH_BYTES = 5 * 1024 * 1024;
type MediaKind = 'audio' | 'image';
interface Upload {
  method: Exclude<TelegramMessageMethod, 'sendMessage'>;
  field: 'voice' | 'audio' | 'document' | 'photo';
  blob: Blob;
  filename: string;
}

interface TelegramSenderOptions {
  call: (
    method: TelegramMessageMethod,
    payload: Record<string, unknown> | FormData,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  mediaRoots: (scopeKey: ScopeKey, kind: MediaKind) => readonly string[];
  authorizeMedia?: (scopeKey: ScopeKey, resolvedPath: string, kind: MediaKind) => boolean | Promise<boolean>;
  replyWithQuote?: boolean;
  signal?: AbortSignal;
}

/** Preserve the original text, splitting on a nearby paragraph/line or a safe UTF-16 boundary. */
export function splitTelegramText(text: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (text.length - start > MAX_TEXT_LENGTH) {
    let end = start + MAX_TEXT_LENGTH;
    const boundaryStart = start + (MAX_TEXT_LENGTH / 2);
    const boundaries = text.slice(boundaryStart, end);
    const paragraph = boundaries.lastIndexOf('\n\n');
    const line = boundaries.lastIndexOf('\n');
    if (paragraph >= 0) end = boundaryStart + paragraph + 2;
    else if (line >= 0) end = boundaryStart + line + 1;
    // A high surrogate at the end and a low surrogate after it form one code point.
    else if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff &&
      text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--;
    chunks.push(text.slice(start, end));
    start = end;
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks;
}

function positiveId(value: string | undefined): number | undefined {
  const id = Number(value);
  return value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(id) ? id : undefined;
}

function sentId(result: unknown): string | undefined {
  if (!result || typeof result !== 'object' || !('message_id' in result)) return undefined;
  const id = result.message_id;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? String(id) : undefined;
}

function speechUpload(bytes: Uint8Array<ArrayBuffer>, file: string): Upload | undefined {
  const format = detectMediaFormat(bytes);
  if (format?.kind !== 'audio') return;
  const blob = new Blob([bytes], { type: format.mime });
  if (file.endsWith('.opus') && format.ext === 'ogg' && bytes[4] === 0 && bytes[26] > 0
      && Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('ascii', 27 + bytes[26], 35 + bytes[26]) === 'OpusHead') {
    return { method: 'sendVoice', field: 'voice', filename: 'voice.ogg', blob };
  }
  if (file.endsWith('.mp3') && format.ext === 'mp3' && bytes.length >= 10) {
    return { method: 'sendAudio', field: 'audio', filename: 'speech.mp3', blob };
  }
  // WAV isn't a Telegram voice or audio-player format. Only validated TTS WAV may use this method.
  if (file.endsWith('.wav') && format.ext === 'wav' && bytes.length >= 44) {
    return { method: 'sendDocument', field: 'document', filename: 'speech.wav', blob };
  }
}

async function localUpload(
  source: string,
  kind: MediaKind,
  scopeKey: ScopeKey,
  options: TelegramSenderOptions,
  signal?: AbortSignal,
): Promise<Upload | undefined> {
  try {
    if (kind === 'audio' && !options.authorizeMedia) return undefined;
    const local = source.startsWith('file:') ? fileURLToPath(source) : source;
    if (!path.isAbsolute(local)) return undefined;
    if (local.split(/[\\/]/).includes('..')) return undefined;
    for (const root of options.mediaRoots(scopeKey, kind)) {
      const relative = path.relative(root, local);
      // Check the path before any lookup, including Windows UNC paths and NTFS streams.
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || relative.includes(':')) continue;
      if (path.relative(root, await realpath(root)) !== '') continue;
      let candidate = root;
      for (const part of relative.split(path.sep)) {
        candidate = path.join(candidate, part);
        if ((await lstat(candidate)).isSymbolicLink()) return undefined;
      }
      const resolved = await realpath(candidate);
      if (path.relative(candidate, resolved) !== '') return undefined;
      if (options.authorizeMedia && !await options.authorizeMedia(scopeKey, resolved, kind)) return undefined;
      signal?.throwIfAborted();

      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
      const file = await open(resolved, flags);
      try {
        const stat = await file.stat();
        const limit = kind === 'audio' ? MAX_SPEECH_BYTES : TELEGRAM_MAX_PHOTO_BYTES;
        if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > limit) return undefined;
        if (path.relative(resolved, await realpath(resolved)) !== '') return undefined;
        const current = await lstat(resolved);
        if (current.dev !== stat.dev || current.ino !== stat.ino) return undefined;
        const buffer = new Uint8Array(stat.size + 1);
        let used = 0;
        while (used < buffer.length) {
          signal?.throwIfAborted();
          const { bytesRead } = await file.read(buffer, used, buffer.length - used, used);
          if (bytesRead === 0) break;
          used += bytesRead;
        }
        if (used !== stat.size) return undefined;
        const bytes = buffer.subarray(0, used);
        if (kind === 'audio') return speechUpload(bytes, resolved);
        const image = detectTelegramImage(bytes);
        if (!image) return undefined;
        if (options.authorizeMedia && !await options.authorizeMedia(scopeKey, resolved, kind)) return undefined;
        return { method: 'sendPhoto', field: 'photo', blob: new Blob([bytes], { type: image.mimeType }), filename: `photo.${image.extension}` };
      } finally {
        await file.close();
      }
    }
  } catch {
    signal?.throwIfAborted();
  }
  return undefined;
}

export function createTelegramSender(options: TelegramSenderOptions): {
  send(target: DeliveryTarget, content: ReplyContent | OutboundMessage): Promise<AdapterSendResult>;
  isBotMessage(chatId: string, messageId: string): boolean;
} {
  const sentMessages = new Set<string>();
  const remember = (chatId: string, messageId: string): void => {
    const key = `${chatId}:${messageId}`;
    sentMessages.delete(key);
    sentMessages.add(key);
    if (sentMessages.size > SENT_MESSAGE_LIMIT) {
      const oldest = sentMessages.values().next().value;
      if (oldest !== undefined) sentMessages.delete(oldest);
    }
  };
  return {
    isBotMessage(chatId, messageId) {
      if (!sentMessages.has(`${chatId}:${messageId}`)) return false;
      remember(chatId, messageId);
      return true;
    },
    async send(target, input) {
      const signal = options.signal && target.signal
        ? AbortSignal.any([options.signal, target.signal])
        : options.signal ?? target.signal;
      if (signal?.aborted) return { notSent: 'delivery_cancelled' };
      const chatId = Number(target.targetId);
      if (!/^-?[1-9]\d*$/.test(target.targetId) || !Number.isSafeInteger(chatId)) {
        return { notSent: 'Invalid Telegram chat ID' };
      }
      const content: OutboundMessage = typeof input === 'string' ? { text: input } : input;
      const threadId = positiveId(target.threadId);
      if (target.threadId !== undefined && !threadId) return { notSent: 'Invalid Telegram topic ID' };
      const quote = typeof content.quote === 'string'
        ? content.quote.trim()
        : (content.quote ?? options.replyWithQuote) ? target.replyToMessageId : undefined;
      const quoteId = positiveId(quote);
      let started = false;
      let messageId: string | undefined;
      const destination = (): Record<string, unknown> => ({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        ...(!started && quoteId ? { reply_parameters: { message_id: quoteId } } : {}),
      });
      const send = async (method: TelegramMessageMethod, payload: Record<string, unknown> | FormData): Promise<void> => {
        signal?.throwIfAborted();
        started = true;
        const id = sentId(await options.call(method, payload, signal));
        if (id) {
          remember(target.targetId, id);
          messageId ??= id;
        }
      };

      const upload = async (item: Upload) => {
        const body = new FormData();
        for (const [key, value] of Object.entries(destination())) {
          body.set(key, typeof value === 'number' ? String(value) : JSON.stringify(value));
        }
        body.set(item.field, item.blob, item.filename);
        await send(item.method, body);
      };
      const sendText = async () => {
        const segments = content.segments?.some((segment) => segment.trim()) ? content.segments : [content.text ?? ''];
        for (const [index, segment] of segments.entries()) {
          if (!segment.trim()) continue;
          const waitMs = content.segmentDelaysMs?.[index];
          if (started && waitMs && Number.isFinite(waitMs) && waitMs > 0) {
            await delay(Math.min(waitMs, MAX_SEGMENT_DELAY_MS), undefined, { signal });
          }
          for (const text of splitTelegramText(segment)) {
            await send('sendMessage', { ...destination(), text });
          }
        }
      };
      try {
        const fallback = content.textAsVoiceFallback === true && content.records?.length === 1;
        if (!fallback) await sendText();
        for (const source of content.records ?? []) {
          signal?.throwIfAborted();
          const audio = await localUpload(source, 'audio', target.scopeKey, options, signal);
          signal?.throwIfAborted();
          if (audio) {
            const previous: boolean = started;
            try {
              await upload(audio);
              continue;
            } catch (error) {
              // Only an explicit format rejection is safe to replace. Never retry uncertain sends.
              if (!(error instanceof TelegramTransportError && error.code === 'api-error' && error.status === 400)) throw error;
              started = previous;
            }
          }
          if (fallback) await sendText();
          if (!started) return { notSent: 'Telegram audio was rejected' };
        }
        let rejectedPhoto = false;
        for (const source of content.images ?? []) {
          signal?.throwIfAborted();
          const photo = await localUpload(source, 'image', target.scopeKey, options, signal);
          if (!photo) {
            rejectedPhoto = true;
            continue;
          }
          await upload(photo);
        }
        if (!started) return { notSent: rejectedPhoto ? 'Telegram image was rejected' : 'Empty Telegram message' };
        if (rejectedPhoto) throw new Error('Telegram image was rejected');
        return messageId ? { messageId } : {};
      } catch (error) {
        if (signal?.aborted) {
          if (!started) return { notSent: 'delivery_cancelled' };
          // The request may already have reached Telegram; do not report a provably unsent delivery.
          throw new Error('Telegram delivery cancelled after dispatch');
        }
        throw error;
      }
    },
  };
}
