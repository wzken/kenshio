import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TELEGRAM_MAX_PHOTO_BYTES,
  TelegramTransport,
  TelegramTransportError,
  type TelegramTransportOptions,
} from '../src/plugins/adapter-telegram/transport.ts';

const token = '123456:test-token_only';
const bot = { id: 123456, is_bot: true, username: 'example_bot', first_name: 'Example' };
const identity = { botId: '123456', botUsername: 'example_bot', firstName: 'Example' };
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

function success(result: unknown): Response {
  return Response.json({ ok: true, result });
}

function transport(fetchMock: typeof fetch, options: Partial<TelegramTransportOptions> = {}): TelegramTransport {
  return new TelegramTransport({
    botToken: token,
    apiBaseUrl: 'http://127.0.0.1:8123/proxy/',
    fetch: fetchMock,
    ...options,
  });
}

function callbacks() {
  return {
    onReady: vi.fn(), onPoll: vi.fn(), onUpdate: vi.fn(), onUpdateError: vi.fn(), onError: vi.fn(),
  };
}

afterEach(() => { vi.useRealTimers(); });

describe('Telegram transport polling', () => {
  it('verifies bot identity, requests message updates, and advances past a failed update', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(success(bot))
      .mockResolvedValueOnce(success([{ update_id: 11 }, { update_id: 10 }, { update_id: 10 }, { update_id: 'bad' }]))
      .mockResolvedValueOnce(success([{ update_id: 11 }, { update_id: 12 }]));
    const client = transport(fetchMock);
    const observers = callbacks();
    observers.onUpdate.mockImplementation(({ update_id }) => {
      if (update_id === 10) throw new Error(`upstream ${token}`);
      if (update_id === 12) client.dispose();
    });

    await client.run(observers);
    expect(observers.onReady).toHaveBeenCalledExactlyOnceWith(identity);
    expect(observers.onPoll).toHaveBeenCalledTimes(2);
    expect(observers.onUpdate.mock.calls.map(([update]) => update.update_id)).toEqual([10, 11, 12]);
    expect(observers.onUpdateError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'update-handler' }));
    expect(observers.onUpdateError.mock.calls[0]![0].stack).not.toContain(token);
    expect(observers.onError).not.toHaveBeenCalled();

    const url = (method: string) => `http://127.0.0.1:8123/proxy/bot${token}/${method}`;
    expect(fetchMock.mock.calls.map(([target]) => String(target))).toEqual([url('getMe'), url('getUpdates'), url('getUpdates')]);
    const requests = fetchMock.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init?.body)));
    expect(requests).toEqual([0, 12].map((offset) => ({ timeout: 25, offset, allowed_updates: ['message', 'edited_message'] })));
  });

  it('backs off transient failures, waits longer after 409, and stops after 401', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(success(bot))
      .mockRejectedValueOnce(new Error(`upstream bot${token}`))
      .mockResolvedValueOnce(new Response(token, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ok: false, error_code: 409, description: token }))
      .mockResolvedValueOnce(new Response(token, { status: 401 }));
    const client = transport(fetchMock, { retryBaseMs: 10, retryMaxMs: 100, conflictRetryMs: 70 });
    const observers = callbacks();
    const polling = client.run(observers);

    for (const [calls, delay] of [[2, 10], [3, 20], [4, 70]]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(fetchMock).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(calls + 1);
    }
    await polling;

    expect(observers.onError.mock.calls.map(([error, retrying]) => [error.code, retrying])).toEqual([
      ['network', true], ['api-error', true], ['conflict', true], ['unauthorized', false],
    ]);
    for (const [error] of observers.onError.mock.calls) expect(error.stack).not.toContain(token);
    expect(client.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops on a rejected getMe before any poll', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: false, error_code: 401, description: token }));
    const observers = callbacks();
    await transport(fetchMock).run(observers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(observers.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'unauthorized' }), false);
    expect(observers.onReady).not.toHaveBeenCalled();
  });

  it('aborts in-flight sends and long polls and clears their deadlines', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(success(bot)).mockImplementation(() => new Promise(() => {}));
    const client = transport(fetchMock);
    const observers = callbacks();
    const polling = client.run(observers);
    await vi.advanceTimersByTimeAsync(0);
    const sending = expect(client.call('sendMessage', { text: 'example' })).rejects.toMatchObject({ code: 'aborted' });
    await vi.advanceTimersByTimeAsync(0);
    const signals = fetchMock.mock.calls.slice(1).map(([, init]) => init?.signal);
    expect(signals).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(2);

    client.dispose();
    await Promise.all([polling, sending]);
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
    expect(observers.onError).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts a pending retry promptly', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 409 }));
    const client = transport(fetchMock);
    const polling = client.run(callbacks());
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    client.dispose();
    await polling;
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('Telegram transport security and limits', () => {
  it.each([
    'http://api.example.test', 'http://localhost.evil.test', 'http://127.1', 'http://127.0.0.2',
    'https://127.0.0.1', 'https://[::1]', 'https://localhost.', 'https://api.localhost',
    'https://me:secret@api.example.test', 'https://@api.example.test', 'https:///api.example.test',
    'https://api.example.test?key=value', 'https://api.example.test/#item', 'https://api.example.test\\path',
  ])('rejects invalid or prohibited apiBaseUrl %s', (apiBaseUrl) => {
    const fetchMock = vi.fn<typeof fetch>();
    expect(() => transport(fetchMock, { apiBaseUrl })).toThrow(TelegramTransportError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a private DNS answer before fetching', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const resolveHostAddresses = vi.fn().mockResolvedValue(['93.184.216.34', '10.0.0.42']);
    const client = transport(fetchMock, { apiBaseUrl: 'https://api.example.test', resolveHostAddresses });
    await expect(client.getMe()).rejects.toMatchObject({ code: 'blocked-host' });
    expect(resolveHostAddresses).toHaveBeenCalledExactlyOnceWith('api.example.test');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses HTTPS for a public DNS answer and redacts a token echoed in bot identity', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(success({ ...bot, first_name: `token ${token}` }));
    const resolveHostAddresses = vi.fn().mockResolvedValue(['93.184.216.34']);
    const client = transport(fetchMock, { apiBaseUrl: 'https://api.example.test', resolveHostAddresses });
    await expect(client.getMe()).resolves.toEqual({ ...identity, firstName: 'token [redacted]' });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`https://api.example.test/bot${token}/getMe`);
    expect(JSON.stringify(client)).not.toContain(token);
  });

  it('rejects redirects and cancels their unconsumed response body', async () => {
    const cancel = vi.fn();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({ cancel }), {
      status: 302, headers: { Location: `https://api.example.test/bot${token}` },
    }));
    const client = transport(fetchMock);
    await expect(client.getMe()).rejects.toMatchObject({ code: 'api-error', status: 302 });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(expect.any(URL), expect.objectContaining({ redirect: 'error' }));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('times out a stalled body read', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const stream = new ReadableStream({ cancel });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(stream));
    const client = transport(fetchMock, { requestTimeoutMs: 10 });
    const result = expect(client.getMe()).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(10);
    await result;
    expect(fetchMock.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects an oversized API response and unrelated upstream error descriptions', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(token, { headers: { 'content-length': String(5 * 1024 * 1024) } }))
      .mockResolvedValueOnce(Response.json({ ok: false, error_code: 400, description: token }));
    const client = transport(fetchMock);
    await expect(client.getMe()).rejects.toMatchObject({ code: 'invalid-response' });
    await expect(client.getMe()).rejects.toMatchObject({ code: 'api-error', message: 'Telegram Bot API rejected the request.' });
  });
});

describe('Telegram transport photo downloads', () => {
  it('returns verified bytes and a safe image type without the download URL', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(success({ file_path: 'photos/file_1.jpg', file_size: jpeg.length }))
      .mockResolvedValueOnce(new Response(jpeg, { headers: { 'content-type': 'application/octet-stream' } }));
    const photo = await transport(fetchMock).downloadPhoto('some-file-id');
    expect(photo).toEqual({ bytes: jpeg, mimeType: 'image/jpeg', extension: 'jpg' });
    expect(String(fetchMock.mock.calls[1]![0])).toBe(`http://127.0.0.1:8123/proxy/file/bot${token}/photos/file_1.jpg`);
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: 'GET', redirect: 'error' });
    expect(JSON.stringify(photo)).not.toContain(token);
  });

  it.each(['../outside.jpg', '%2e%2e/outside.jpg', '/var/lib/bot/outside.jpg', 'C:/photo.jpg', 'https://evil.test/file.jpg',
    'photos\\file.jpg', 'photos/file.jpg?secret=one', 'photos/file.jpg\n'])(
    'rejects an unsafe upstream file path %j', async (filePath) => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(success({ file_path: filePath }));
      await expect(transport(fetchMock).downloadPhoto('unknown')).rejects.toMatchObject({ code: 'invalid-photo' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects invalid magic and a MIME header that contradicts the magic', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(success({ file_path: 'photos/file.jpg' }))
      .mockResolvedValueOnce(new Response(token, { headers: { 'content-type': 'image/jpeg' } }))
      .mockResolvedValueOnce(success({ file_path: 'photos/file.jpg' }))
      .mockResolvedValueOnce(new Response(jpeg, { headers: { 'content-type': 'image/png' } }));
    const client = transport(fetchMock);
    await expect(client.downloadPhoto('file1')).rejects.toMatchObject({ code: 'invalid-photo' });
    await expect(client.downloadPhoto('file2')).rejects.toMatchObject({ code: 'invalid-photo' });
  });

  it('cancels an oversized photo streamed without a declared size', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(TELEGRAM_MAX_PHOTO_BYTES + 1)); }, cancel,
    });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(success({ file_path: 'photos/file.jpg' }))
      .mockResolvedValueOnce(new Response(stream, { headers: { 'content-type': 'image/jpeg' } }));
    await expect(transport(fetchMock).downloadPhoto('large')).rejects.toMatchObject({ code: 'invalid-photo' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });
});
