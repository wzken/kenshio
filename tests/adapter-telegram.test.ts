import { lstat, mkdir, mkdtemp, readFile, realpath, rmdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { DeliveryTarget } from '../src/contracts.ts';
import { normalizeTelegramMessage, writeTelegramPhoto } from '../src/plugins/adapter-telegram/normalize.ts';
import { createTelegramSender, splitTelegramText } from '../src/plugins/adapter-telegram/send.ts';

const BOT_ID = '42';
const BOT_USERNAME = 'KenshioBot';
const TOKEN = '424242:placeholder_test_token';
const CHAT_ID = -1001234567890;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2aoAAAAASUVORK5CYII=', 'base64');

function message(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { chat: { type: 'group', id: -15 }, from: { id: 11, first_name: 'Tao', last_name: 'Lin' }, message_id: 72, text: 'hello', ...extra };
}

function normalize(raw: unknown, options: Partial<Parameters<typeof normalizeTelegramMessage>[0]> = {}) {
  return normalizeTelegramMessage({ raw, botId: BOT_ID, botUsername: BOT_USERNAME, reply: async () => {}, ...options })?.event;
}

const groupTarget: DeliveryTarget = {
  adapterId: 'telegram',
  endpoint: `telegram:group:${CHAT_ID}`,
  scopeKey: `telegram:group:${CHAT_ID}`,
  chatType: 'group',
  targetId: String(CHAT_ID),
};

type TelegramCall = Parameters<typeof createTelegramSender>[0]['call'];

describe('Telegram message normalization', () => {
  it('uses Telegram-private and Telegram-group identity and detects text mentions', async () => {
    const direct = await normalize(message({ chat: { type: 'private', id: 11 } }));
    expect(direct).toMatchObject({
      platform: 'telegram', chatType: 'private', scopeKey: 'telegram:private:11', sessionId: 'telegram:private:11',
      senderId: '11', senderName: 'Tao Lin', isAtBot: true, isReplyToBot: false, text: 'hello',
    });
    expect(direct?.groupId).toBeUndefined();
    expect(await normalize(message({ text: 'hi, @KENSHIOBOT!' }))).toMatchObject({
      chatType: 'group', groupId: '-15', scopeKey: 'telegram:group:-15', sessionId: 'telegram:group:-15', isAtBot: true,
    });
    expect((await normalize(message({ text: 'hello @KenshioBotOther and x@KenshioBot' })))?.isAtBot).toBe(false);
  });

  it('matches UTF-16 mention entities and normalizes commands addressed to this bot', async () => {
    expect(await normalize(message({
      text: '🌻x@KenshioBot', entities: [{ type: 'mention', offset: 3, length: 11 }],
    }))).toMatchObject({ isAtBot: true });
    expect(await normalize(message({ text: '/status@KENSHIOBOT arg' })))
      .toMatchObject({ isAtBot: true, text: '/status arg' });
    expect(await normalize(message({ text: '/status@OtherBot arg' })))
      .toMatchObject({ isAtBot: false, text: '/status@OtherBot arg' });
  });

  it('uses the configured wake prefix for commands addressed to the bot', () => {
    const options = { wakePrefixes: ['!'] };
    expect(normalize(message({ text: '!status@KenshioBot arg' }), options))
      .toMatchObject({ isAtBot: true, text: '!status arg' });
    expect(normalize(message({ text: '@KenshioBot !chat 你好' }), options))
      .toMatchObject({ isAtBot: true, text: '!chat 你好' });
    expect(normalize(message({ text: '/status@KenshioBot arg' }), options))
      .toMatchObject({ isAtBot: false, text: '/status@KenshioBot arg' });
  });

  it('keeps a supergroup topic on immediate replies with a single chat-level scope', async () => {
    const reply = vi.fn(async () => {});
    const event = await normalize(message({
      chat: { type: 'supergroup', id: CHAT_ID, title: 'Forum' }, is_topic_message: true, message_thread_id: 12,
      reply_to_message: { message_id: 9, from: { id: 42, first_name: 'Kenshio' }, caption: 'earlier caption' },
    }), { reply });
    expect(event).toMatchObject({
      scopeKey: `telegram:group:${CHAT_ID}`, sessionId: `telegram:group:${CHAT_ID}`, groupId: String(CHAT_ID),
      groupName: 'Forum', threadId: '12', replyToId: '9', isReplyToBot: true,
      quoted: { messageId: '9', senderId: BOT_ID, senderName: 'Kenshio', text: 'earlier caption' },
    });
    await event?.reply({ text: 'response', quote: true });
    expect(reply).toHaveBeenCalledWith({ chatId: String(CHAT_ID), chatType: 'group', messageId: '72', threadId: '12' }, { text: 'response', quote: true });
  });

  it('preserves private bot topics on messages, edits and immediate replies without guessing malformed IDs', async () => {
    const reply = vi.fn(async () => {});
    const chat = { type: 'private', id: 11 };
    const raw = message({ chat, is_topic_message: true, message_thread_id: 18, from: { id: 11, is_bot: false } });
    const input = normalize(raw, { reply });
    expect(input).toMatchObject({ chatType: 'private', sessionId: 'telegram:private:11', threadId: '18', botUid: BOT_ID });
    await input?.reply('ok');
    expect(reply).toHaveBeenCalledWith({ chatId: '11', chatType: 'private', messageId: '72', threadId: '18' }, 'ok');
    expect(normalize(raw, { edited: true })).toMatchObject({ threadId: '18' });
    expect(normalize(message({ chat, message_thread_id: 19 }))?.threadId).toBe('19');
    expect(normalize(message({ chat }))?.threadId).toBeUndefined();
    for (const id of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '18', null]) {
      expect(normalize({ ...raw, message_thread_id: id })).toBeUndefined();
    }
    expect(normalize(message({ chat, message_thread_id: -1 }))).toBeUndefined();
  });

  it('uses the sent-message cache with the current chat ID', async () => {
    const isBotMessage = vi.fn((chatId: string, messageId: string) => chatId === '-15' && messageId === '9');
    const raw = { reply_to_message: { message_id: 9, text: 'earlier text' } };
    expect((await normalize(message(raw), { isBotMessage }))?.isReplyToBot).toBe(true);
    expect((await normalize(message({ ...raw, chat: { type: 'group', id: -16 } }), { isBotMessage }))?.isReplyToBot).toBe(false);
    expect(isBotMessage.mock.calls).toEqual([['-15', '9'], ['-16', '9']]);
  });

  it('ignores own messages, channels, blocked groups and non-allowlisted chats', async () => {
    expect(await normalize(message({ from: { id: Number(BOT_ID), is_bot: true } }))).toBeUndefined();
    expect(await normalize(message({ chat: { type: 'channel', id: -10001 } }))).toBeUndefined();
    expect(await normalize(message(), { allowGroups: false })).toBeUndefined();
    expect(await normalize(message(), { allowedChatIds: new Set(['-11']) })).toBeUndefined();
    expect(await normalize(message(), { allowedChatIds: new Set(['-15']) })).toBeDefined();
  });

  it('marks Telegram bot sender accounts as synthetic', () => {
    expect(normalize(message({ from: { id: 11, is_bot: true } }))).toMatchObject({ synthetic: true });
  });

  it('preserves a forward or relay veto without copying origin metadata or bypassing governance', () => {
    for (const source of [
      { forward_origin: { type: 'hidden_user', sender_user_name: 'Original Name' } },
      { forward_from: { id: 99 } }, { forward_date: 1700000000 }, { forward_sender_name: 'Original Name' },
      { forward_from_chat: { id: -99 } }, { is_automatic_forward: true }, { via_bot: { id: 99 } },
      { sender_chat: { id: -99 } }, { sender_business_bot: { id: 99 } },
    ]) {
      const event = normalize(message({ ...source, text: '@KenshioBot 确认相处 ABCD1234' }));
      expect(event).toMatchObject({ forwarded: true, senderId: '11', text: '确认相处 ABCD1234', isAtBot: true });
      expect(event?.synthetic).toBeUndefined();
      expect(event?.forwardIds).toBeUndefined();
      expect(JSON.stringify(event)).not.toMatch(/Original Name|forward_origin|forward_from|sender_chat/);
    }
    expect(normalize(message({ text: 'forward_origin', is_automatic_forward: false }))?.forwarded).toBeUndefined();
  });

  it('selects the largest photo without doing I/O at admission', () => {
    const raw = message({ text: undefined, caption: '🌻 @KenshioBot', photo: [
      { file_id: 'large', width: 300, height: 300 }, { file_id: 'small', width: 100, height: 100 },
    ] });
    const normalized = normalizeTelegramMessage({ raw, botId: BOT_ID, botUsername: BOT_USERNAME, reply: async () => {} });
    expect(normalized).toMatchObject({ photoFileId: 'large', event: { text: '🌻 @KenshioBot', isAtBot: true } });
    expect(normalized?.event.images).toBeUndefined();
  });

  it('uses a private photo path and removes the staged bytes on cleanup', async () => {
    const staging = await writeTelegramPhoto({ bytes: PNG, mimeType: 'image/png', extension: 'png' });
    try {
      expect(await readFile(staging.image.path)).toEqual(PNG);
    } finally {
      await staging.cleanup();
    }
    await expect(lstat(staging.image.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('redacts reflected text and captions', () => {
    const event = normalize(message({
      text: undefined, caption: `replay ${TOKEN}`, photo: [{ file_id: 'picture', width: 200, height: 200 }],
      reply_to_message: { message_id: 9, text: `earlier ${TOKEN}` },
    }), {
      sanitize: (text) => text.replaceAll(TOKEN, '[redacted]'),
    });
    expect(event).toMatchObject({ text: 'replay [redacted]', quoted: { text: 'earlier [redacted]' } });
    expect(JSON.stringify(event)).not.toContain(TOKEN);
  });
});

describe('Telegram delivery', () => {
  it('preserves long text and splits on paragraphs without breaking surrogate pairs', async () => {
    const paragraph = `${'a'.repeat(3500)}\n\n`;
    const second = `${'b'.repeat(4095)}🌿余り`;
    const call = vi.fn<TelegramCall>().mockResolvedValue({ message_id: 100 });
    const sender = createTelegramSender({ call, mediaRoots: () => [] });
    await expect(sender.send(groupTarget, paragraph + second)).resolves.toEqual({ messageId: '100' });
    const parts = call.mock.calls.map(([, value]) => 'text' in value ? String(value.text) : '');
    expect(parts).toEqual([paragraph, 'b'.repeat(4095), '🌿余り']);
    expect(parts.join('')).toBe(paragraph + second);
    expect(splitTelegramText('a'.repeat(4096))).toHaveLength(1);
    expect(sender.isBotMessage(String(CHAT_ID), '100')).toBe(true);
    expect(sender.isBotMessage('-15', '100')).toBe(false);
  });

  it('sends every segment to the forum topic and quotes only the first message', async () => {
    const call = vi.fn<TelegramCall>().mockResolvedValue({ message_id: 100 });
    const sender = createTelegramSender({ call, mediaRoots: () => [], replyWithQuote: true });
    const target = { ...groupTarget, threadId: '12', replyToMessageId: '72' };
    await sender.send(target, { text: 'fallback text', segments: ['first ', 'second'], quote: '51' });
    await sender.send(target, 'default quote');
    await sender.send(target, { text: 'no quote', quote: false });
    const destination = { chat_id: CHAT_ID, message_thread_id: 12 };
    expect(call.mock.calls.map(([method, payload]) => [method, payload])).toEqual([
      ['sendMessage', { ...destination, text: 'first ', reply_parameters: { message_id: 51 } }],
      ['sendMessage', { ...destination, text: 'second' }],
      ['sendMessage', { ...destination, text: 'default quote', reply_parameters: { message_id: 72 } }],
      ['sendMessage', { ...destination, text: 'no quote' }],
    ]);
  });

  it('does not silently send a private topic reply into the main chat', async () => {
    const call = vi.fn<TelegramCall>().mockResolvedValue({ message_id: 101 });
    const sender = createTelegramSender({ call, mediaRoots: () => [] });
    const target: DeliveryTarget = { adapterId: 'telegram', chatType: 'private', targetId: '11',
      endpoint: 'telegram:private:11', scopeKey: 'telegram:private:11' };
    for (const threadId of ['', '0', '-1', '1.5', '1e3', '9007199254740992']) {
      await expect(sender.send({ ...target, threadId }, 'test')).resolves.toEqual({ notSent: 'Invalid Telegram topic ID' });
    }
    expect(call).not.toHaveBeenCalled();
    await sender.send({ ...target, threadId: '18' }, { segments: ['first', 'second'] });
    expect(call.mock.calls.map(([, payload]) => payload)).toEqual(['first', 'second'].map(text => ({
      text, chat_id: 11, message_thread_id: 18,
    })));
  });

  it('returns notSent when already cancelled and stops a pending request on shutdown', async () => {
    const lifecycle = new AbortController();
    const call = vi.fn<TelegramCall>(async (_method, _payload, signal) => new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const sender = createTelegramSender({ call, signal: lifecycle.signal, mediaRoots: () => [] });
    const local = new AbortController();
    local.abort();
    await expect(sender.send({ ...groupTarget, signal: local.signal }, 'cancelled')).resolves.toEqual({ notSent: 'delivery_cancelled' });
    expect(call).not.toHaveBeenCalled();
    const pending = sender.send(groupTarget, { segments: ['one', 'two'] });
    expect(call).toHaveBeenCalledTimes(1);
    lifecycle.abort(new Error(TOKEN));
    await expect(pending).rejects.toThrow('Telegram delivery cancelled after dispatch');
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('uploads a scoped local image as multipart and rejects unauthorized paths', async () => {
    const temporary = await mkdtemp(path.join(await realpath(tmpdir()), 'kenshio-telegram-test-'));
    const file = path.join(temporary, 'private.png');
    const target = { ...groupTarget, threadId: '12', replyToMessageId: '72' };
    const call = vi.fn<TelegramCall>().mockResolvedValue({ message_id: 101 });
    const authorizeMedia = vi.fn((scopeKey: string) => scopeKey === groupTarget.scopeKey);
    const sender = createTelegramSender({ call, mediaRoots: () => [temporary], authorizeMedia });
    try {
      await writeFile(file, PNG);
      await expect(sender.send(target, { images: [pathToFileURL(file).href], quote: true })).resolves.toEqual({ messageId: '101' });
      const body = call.mock.calls[0]?.[1];
      expect(call.mock.calls[0]?.[0]).toBe('sendPhoto');
      expect(body).toBeInstanceOf(FormData);
      if (!(body instanceof FormData)) throw new Error('Expected multipart body');
      expect(body.get('chat_id')).toBe(String(CHAT_ID));
      expect(body.get('message_thread_id')).toBe('12');
      expect(body.get('reply_parameters')).toBe('{"message_id":72}');
      const image = body.get('photo');
      expect(image).toBeInstanceOf(Blob);
      if (!(image instanceof Blob)) throw new Error('Expected image blob');
      expect(image.type).toBe('image/png');
      expect(Buffer.from(await image.arrayBuffer())).toEqual(PNG);
      expect(authorizeMedia).toHaveBeenCalledWith(groupTarget.scopeKey, await realpath(file), 'image');
      await expect(sender.send({ ...target, scopeKey: 'telegram:group:-15' }, { images: [file] }))
        .resolves.toEqual({ notSent: 'Telegram image was rejected' });
      await expect(sender.send(target, { images: [`https://api.telegram.org/file/bot${TOKEN}/photos/x.png`] }))
        .resolves.toEqual({ notSent: 'Telegram image was rejected' });
      expect(call).toHaveBeenCalledTimes(1);
    } finally {
      await rm(file, { force: true });
      await rmdir(temporary);
    }
  });

  it('rejects path traversal into another workspace and within the current workspace', async () => {
    const temporary = await mkdtemp(path.join(await realpath(tmpdir()), 'kenshio-telegram-test-'));
    const workspace = path.join(temporary, 'workspace');
    const other = path.join(temporary, 'other');
    const file = path.join(other, 'image.png');
    const currentFile = path.join(workspace, 'image.png');
    const call = vi.fn<TelegramCall>();
    const sender = createTelegramSender({ call, mediaRoots: () => [workspace] });
    try {
      await mkdir(workspace);
      await mkdir(other);
      await writeFile(file, PNG);
      await writeFile(currentFile, PNG);
      await expect(sender.send(groupTarget, { images: [`${workspace}${path.sep}..${path.sep}other${path.sep}image.png`] }))
        .resolves.toEqual({ notSent: 'Telegram image was rejected' });
      await expect(sender.send(groupTarget, { images: [`${workspace}${path.sep}..${path.sep}workspace${path.sep}image.png`] }))
        .resolves.toEqual({ notSent: 'Telegram image was rejected' });
      expect(call).not.toHaveBeenCalled();
    } finally {
      await rm(currentFile, { force: true });
      await rm(file, { force: true });
      await rmdir(other);
      await rmdir(workspace);
      await rmdir(temporary);
    }
  });
});
