import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as tts from '../plugins/ext-tts.ts';
import type { ScopeKey } from '../src/contracts.ts';
import * as telegram from '../src/plugins/adapter-telegram/index.ts';
import { workspaceDirOf } from '../src/shared/workspace.ts';
import { createLiveHarness, privateEvent } from './engine/live-harness.ts';

const scopeKey = 'telegram:private:123';
const audio = {
  opus: Buffer.concat([Buffer.from('OggS'), Buffer.alloc(22), Buffer.from([1, 19]), Buffer.from('OpusHead'), Buffer.alloc(11)]),
  mp3: Buffer.from('49443304000000000000fffb9064', 'hex'),
  wav: Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(36)]),
};
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(format: keyof typeof audio, mode: 'tool' | 'auto', status = 200) {
  const h = await createLiveHarness();
  cleanups.push(() => h.close());
  const dataDir = path.join(h.root, 'data');
  const sends: { method: string; body: FormData | string }[] = [];
  const fetchBot: typeof fetch = async (url, init) => {
    const method = new URL(String(url)).pathname.split('/').pop()!;
    if (method === 'getMe') return Response.json({ ok: true, result: { id: 99, is_bot: true, username: 'tts_test_bot', first_name: 'Test' } });
    if (method === 'getUpdates') return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('cancelled'))));
    sends.push({ method, body: init?.body instanceof FormData ? init.body : String(init?.body) });
    if (method !== 'sendMessage' && status !== 200) return Response.json({ ok: false }, { status });
    return Response.json({ ok: true, result: { message_id: 42 } });
  };
  await h.ctx.plugin(telegram, { enabled: true, dataDir, apiBaseUrl: 'http://127.0.0.1:1234', botToken: 'test:bot',
    replyWithQuote: true, fetch: fetchBot });
  await h.waitFor(() => h.platform.listAdapters().some((item) => item.id === 'telegram'));
  h.ctx.provide('webui', { registerPage() {}, registerRoute() {} } as never);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(Uint8Array.from(audio[format]))));
  await h.ctx.plugin(tts, { enabled: true, baseUrl: 'https://8.8.8.8', mode, format, dualOutput: false, __dataDir: dataDir });
  if (mode === 'tool') h.llm.controller.toolCallsQueue.push([{ id: 'speech', name: 'tts_speak', args: { text: '朗读内容' } }]);
  await h.send(privateEvent({ platform: 'telegram', sessionId: scopeKey, scopeKey, senderId: '123', text: '用语音回复', messageId: '7', threadId: '8' }));
  const cache = path.join(dataDir, 'cache', 'ext-tts');
  expect(fs.readdirSync(cache)).toHaveLength(1);
  return { h, sends, dataDir, file: path.join(cache, fs.readdirSync(cache)[0]!) };
}

it.each([
  ['opus', 'sendVoice', 'voice', 'audio/ogg'], ['mp3', 'sendAudio', 'audio', 'audio/mpeg'], ['wav', 'sendDocument', 'document', 'audio/wav'],
] as const)('delivers scoped %s through real effects and multipart transport once', async (format, method, field, mime) => {
  const { sends } = await setup(format, format === 'mp3' ? 'tool' : 'auto');
  expect(sends.map((call) => call.method)).toEqual([method]);
  const body = sends[0]!.body as FormData;
  expect(body.get('chat_id')).toBe('123');
  expect(body.get('message_thread_id')).toBe('8');
  expect(body.get('reply_parameters')).toBe('{"message_id":7}');
  const blob = body.get(field) as File;
  expect(blob.type).toBe(mime);
  expect(Buffer.from(await blob.arrayBuffer())).toEqual(audio[format]);
});

it('uses reviewed text only after an explicit audio rejection and leaves uncertain sends alone', async () => {
  const rejected = await setup('mp3', 'tool', 400);
  expect(rejected.sends.map((item) => item.method)).toEqual(['sendAudio', 'sendMessage']);
  expect(JSON.parse(String(rejected.sends[1]?.body))).toMatchObject({ text: '朗读内容', reply_parameters: { message_id: 7 } });
  const unknown = await setup('opus', 'auto', 502);
  expect(unknown.sends.map((item) => item.method)).toEqual(['sendVoice']);
});

it('checks the live group grant rather than just a global blob path before sending a Telegram photo', async () => {
  const { h, sends } = await setup('mp3', 'auto');
  const origin = 'qq:group:100';
  const target = 'telegram:group:-500';
  const { sha256 } = await h.media.put({ scopeKey: origin, visibility: 'group_shared', ext: 'png', mime: 'image/png',
    data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X+q0sAAAAASUVORK5CYII=', 'base64') });
  h.media.registerEnricher('vision', async () => ({ caption: '猫咪笑哭', isMeme: true, memeConfidence: 0.99 }));
  await h.media.enrich({ sha256, scopeKey: origin, kind: 'vision' });
  const content = { images: [h.media.blobPath(sha256, 'png')] };
  const send = (destination: ScopeKey) => h.platform.deliver({ scopeKey: destination, content });
  expect((await send(target)).ok).toBe(false);
  h.media.changeSharing(sha256, origin, 'publish', h.media.sharing(sha256, origin)!.version);
  expect((await send(scopeKey)).ok).toBe(false);
  expect((await send(target)).ok).toBe(true);
  h.media.changeSharing(sha256, origin, 'withdraw', h.media.sharing(sha256, origin)!.version);
  expect((await send(target)).ok).toBe(false);
  expect(sends.map(item => item.method)).toEqual(['sendAudio', 'sendPhoto']);
});

it('blocks cross-chat, unscoped, linked, oversized, mislabeled and workspace audio but still sends scoped images', async () => {
  const { h, sends, dataDir, file } = await setup('mp3', 'auto');
  const workspace = workspaceDirOf(dataDir, scopeKey);
  fs.mkdirSync(workspace, { recursive: true });
  const photo = path.join(workspace, 'photo.png');
  fs.writeFileSync(photo, Buffer.from('89504e470d0a1a0a', 'hex'));
  await expect(h.platform.deliver({ scopeKey, content: { images: [photo] } })).resolves.toMatchObject({ ok: true, degraded: [] });
  const other = path.join(workspace, 'speech.mp3');
  fs.writeFileSync(other, audio.mp3);
  const legacy = path.join(path.dirname(file), path.basename(file).slice(17));
  fs.writeFileSync(legacy, audio.mp3);
  const rejected = async (source: string, target: ScopeKey = scopeKey) => {
    expect(await h.platform.deliver({ scopeKey: target, content: { records: [source] } }))
      .toMatchObject({ ok: false, error: 'Telegram audio was rejected' });
  };
  await rejected(file, 'telegram:private:124');
  for (const source of [legacy, other, 'https://example.org/speech.mp3']) await rejected(source);
  fs.unlinkSync(file);
  fs.symlinkSync(other, file);
  await rejected(file);
  fs.unlinkSync(file);
  fs.linkSync(other, file);
  await rejected(file);
  fs.unlinkSync(file);
  fs.writeFileSync(file, audio.wav);
  await rejected(file);
  fs.writeFileSync(file, audio.mp3);
  fs.truncateSync(file, 5 * 1024 * 1024 + 1);
  await rejected(file);
  expect(sends.map((item) => item.method)).toEqual(['sendAudio', 'sendPhoto']);
});
