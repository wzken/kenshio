import { mkdtemp, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ChatType, QuotedMessage, ReplyContent, UnifiedMessageEvent } from '../../contracts.ts';
import { matchCommandPrefix, stripLeadingBotMention } from '../../engine/wake-prefix.ts';

export interface TelegramReplyRoute {
  chatId: string;
  chatType: ChatType;
  /** The incoming message ID, used by quote:true or replyWithQuote. */
  messageId: string;
  threadId?: string;
}

export interface TelegramInboundPhoto {
  path: string;
  data: Uint8Array;
  mime: string;
  ext: string;
}

interface NormalizeTelegramOptions {
  raw: unknown;
  /** Keep identity even if an edit removed the last piece of supported content. */
  edited?: boolean;
  adapterId?: string;
  botId: string;
  botUsername: string;
  wakePrefixes?: readonly string[];
  allowGroups?: boolean;
  allowedChatIds?: ReadonlySet<string>;
  isBotMessage?: (chatId: string, messageId: string) => boolean;
  sanitize?: (text: string) => string;
  reply: (route: TelegramReplyRoute, content: ReplyContent) => Promise<void>;
}

export interface NormalizedTelegramMessage {
  event: UnifiedMessageEvent;
  photoFileId?: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function numberId(value: unknown, signed = false): string | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return undefined;
  return (signed ? value !== 0 : value > 0) ? String(value) : undefined;
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function messageText(message: Record<string, unknown>): string {
  return stringOf(message.text ?? message.caption);
}

function displayName(user?: Record<string, unknown>): string {
  return [stringOf(user?.first_name).trim(), stringOf(user?.last_name).trim()]
    .filter(Boolean)
    .join(' ') || stringOf(user?.username).trim();
}

function addressedText(message: Record<string, unknown>, username: string, wakePrefixes?: readonly string[]): { text: string; mentioned: boolean } {
  const rawText = messageText(message);
  if (!/^[A-Za-z0-9_]+$/.test(username)) return { text: rawText.trim(), mentioned: false };

  const prefixed = matchCommandPrefix(rawText, wakePrefixes);
  const command = prefixed && new RegExp(`^([^@\\s]+)@${username}(?=\\s|$)`, 'i').exec(prefixed.rest);
  if (prefixed && command) {
    return { text: `${prefixed.prefix}${command[1]}${prefixed.rest.slice(command[0].length)}`.trimEnd(), mentioned: true };
  }

  const entities = typeof message.text === 'string' ? message.entities : message.caption_entities;
  // Telegram's MessageEntity offsets and lengths are expressed in UTF-16 code units.
  const entityMention = Array.isArray(entities) && entities.some((value: unknown) => {
    const entity = record(value);
    const offset = entity?.offset;
    const length = entity?.length;
    return entity?.type === 'mention' && typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 &&
      length === username.length + 1 && rawText.slice(offset, offset + length).toLowerCase() === `@${username.toLowerCase()}`;
  });
  const textMention = new RegExp(`(?:^|[^A-Za-z0-9_@])@${username}(?![A-Za-z0-9_])`, 'i');
  const mentioned = entityMention || textMention.test(rawText);
  return { text: (mentioned ? stripLeadingBotMention(rawText, username) : rawText).trim(), mentioned };
}

function preferredPhoto(photos: unknown): string | undefined {
  if (!Array.isArray(photos)) return undefined;
  let best: { fileId: string; area: number } | undefined;
  for (const value of photos as unknown[]) {
    const photo = record(value);
    const fileId = stringOf(photo?.file_id);
    const width = photo?.width;
    const height = photo?.height;
    if (fileId && typeof width === 'number' && width > 0 && typeof height === 'number' && height > 0) {
      const area = width * height;
      if (Number.isSafeInteger(area) && (!best || area > best.area)) best = { fileId, area };
    }
  }
  return best?.fileId;
}

export function normalizeTelegramMessage(options: NormalizeTelegramOptions): NormalizedTelegramMessage | undefined {
  const message = record(options.raw);
  if (!message) return undefined;
  const chat = record(message.chat);
  const type = chat?.type;
  if (type !== 'private' && type !== 'group' && type !== 'supergroup') return undefined;
  const chatType = type === 'private' ? 'private' : 'group';
  const chatId = numberId(chat?.id, chatType === 'group');
  const from = record(message.from);
  const senderId = numberId(from?.id);
  const messageId = numberId(message.message_id);
  if (!chatId || !senderId || !messageId || senderId === options.botId) return undefined;
  if (chatType === 'group' && options.allowGroups === false) return undefined;
  if (options.allowedChatIds?.size && !options.allowedChatIds.has(chatId)) return undefined;

  const sanitize = options.sanitize ?? ((text: string) => text);
  const { text, mentioned } = addressedText(message, options.botUsername, options.wakePrefixes);
  const photoFileId = preferredPhoto(message.photo);
  if (!text && !photoFileId && !options.edited) return undefined;

  // Bots can also receive forum topics in private chats. Never silently
  // downgrade a malformed topic address to a reply in the main chat.
  const topic = message.is_topic_message === true
    || ((type === 'private' || chat?.is_forum === true) && message.message_thread_id !== undefined);
  const threadId = topic && type !== 'group' ? numberId(message.message_thread_id) : undefined;
  if (topic && !threadId) return undefined;
  const route: TelegramReplyRoute = { chatId, chatType, messageId, ...(threadId ? { threadId } : {}) };
  const original = record(message.reply_to_message);
  const replyToId = numberId(original?.message_id);
  const originalFrom = record(original?.from);
  const originalSenderId = numberId(originalFrom?.id);
  let quoted: QuotedMessage | undefined;
  if (original && replyToId) {
    const originalSenderName = displayName(originalFrom);
    quoted = {
      messageId: replyToId,
      text: sanitize(messageText(original)),
      ...(originalSenderId ? { senderId: originalSenderId } : {}),
      ...(originalSenderName ? { senderName: sanitize(originalSenderName) } : {}),
    };
  }

  const adapterId = options.adapterId ?? 'telegram';
  const sessionId = `${adapterId}:${chatType}:${chatId}` as const;
  const groupName = chatType === 'group' ? stringOf(chat?.title).trim() : '';
  // Keep only the non-authorship bit: a Telegram forward has no OneBot forward
  // node to resolve. Do not propagate identities or text of the original sender.
  const forwarded = message.is_automatic_forward === true || [
    'forward_origin', 'forward_date', 'forward_from', 'forward_from_chat', 'forward_from_message_id',
    'forward_sender_name', 'forward_signature', 'sender_chat', 'via_bot', 'sender_business_bot',
  ].some(field => Object.hasOwn(message, field));
  return {
    ...(photoFileId ? { photoFileId } : {}),
    event: {
      platform: adapterId,
      chatType,
      sessionId,
      scopeKey: sessionId,
      ...(chatType === 'group' ? { groupId: chatId } : {}),
      ...(groupName ? { groupName: sanitize(groupName) } : {}),
      ...(threadId ? { threadId } : {}),
      ...(forwarded ? { forwarded: true } : {}),
      ...(from?.is_bot === false && !forwarded && !options.edited && typeof message.text === 'string'
        && !photoFileId && !original && !message.external_reply && !message.quote ? { botUid: options.botId } : {}),
      messageId,
      senderId,
      senderName: sanitize(displayName(from) || senderId),
      // Telegram attests whether the sender is a bot. Only human users may settle approvals.
      ...(from?.is_bot === true ? { synthetic: true } : {}),
      isAtBot: chatType === 'private' || mentioned,
      isReplyToBot: Boolean(replyToId && (originalSenderId === options.botId || options.isBotMessage?.(chatId, replyToId))),
      text: sanitize(text || (photoFileId ? '[图片]' : '')),
      ...(quoted ? { quoted, replyToId } : {}),
      reply: (content) => options.reply(route, content),
    },
  };
}

/** Stage validated bytes under a private temporary directory until ingress has consumed them. */
export async function writeTelegramPhoto(photo: {
  bytes: Uint8Array;
  mimeType: string;
  extension: string;
}): Promise<{ image: TelegramInboundPhoto; cleanup: () => Promise<void> }> {
  if (!/^(jpg|png|gif|webp)$/.test(photo.extension)) throw new Error('Telegram returned an unsupported image format');
  const directory = await mkdtemp(path.join(await realpath(tmpdir()), 'kenshio-telegram-'));
  const file = path.join(directory, `photo.${photo.extension}`);
  const cleanup = async (): Promise<void> => {
    await rm(file, { force: true });
    await rmdir(directory);
  };
  try {
    await writeFile(file, photo.bytes, { flag: 'wx', mode: 0o600 });
    return {
      image: { path: file, data: photo.bytes, mime: photo.mimeType, ext: photo.extension },
      cleanup,
    };
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}
