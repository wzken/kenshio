import { createDeadline, raceWithSignal } from '../../engine/timeout.ts';
import { detectMediaFormat } from '../../runtime/media-ingest.ts';
import { isIpLiteral, isPrivateAddress, readResponseBytesBounded, resolveHostAddresses } from '../../runtime/net-guard.ts';

export const TELEGRAM_API_BASE_URL = 'https://api.telegram.org';
export const TELEGRAM_MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_API_RESPONSE_BYTES = 4 * 1024 * 1024;
const PHOTO_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

const ERROR_MESSAGES = {
  'invalid-api-base': 'Telegram apiBaseUrl must use public HTTPS or HTTP on localhost or 127.0.0.1, without credentials, query or fragment.',
  'blocked-host': 'Telegram apiBaseUrl resolves to a prohibited address.',
  'invalid-token': 'Telegram botToken is missing or malformed.',
  'network': 'Could not reach the Telegram Bot API.',
  'timeout': 'Telegram Bot API request timed out.',
  'aborted': 'Telegram Bot API request was cancelled.',
  'unauthorized': 'Telegram Bot API returned 401 Unauthorized. Check the bot token.',
  'conflict': 'Telegram Bot API returned 409 Conflict. Check for another poller or an active webhook.',
  'api-error': 'Telegram Bot API rejected the request.',
  'invalid-response': 'Telegram Bot API returned an invalid or oversized response.',
  'invalid-photo': 'Telegram photo failed the path, size or image type checks.',
  'update-handler': 'Telegram update could not be processed.',
  'already-running': 'Telegram polling is already running.',
};

export class TelegramTransportError extends Error {
  readonly code: keyof typeof ERROR_MESSAGES;
  readonly status?: number;

  constructor(code: keyof typeof ERROR_MESSAGES, status?: number) {
    super(ERROR_MESSAGES[code]);
    this.name = 'TelegramTransportError';
    this.code = code;
    this.status = status;
  }
}

export interface TelegramBotIdentity {
  botId: string;
  botUsername: string;
  firstName: string;
}

export interface TelegramTransportOptions {
  botToken: string;
  apiBaseUrl: string;
  pollTimeoutSec?: number;
  fetch?: typeof fetch;
  resolveHostAddresses?: typeof resolveHostAddresses;
  requestTimeoutMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  conflictRetryMs?: number;
}

interface TelegramPollCallbacks {
  onReady: (identity: TelegramBotIdentity) => void;
  onPoll: (at: number) => void;
  onUpdate: (update: unknown) => Promise<void> | void;
  onError: (error: TelegramTransportError, retrying: boolean) => void;
  onUpdateError?: (error: TelegramTransportError) => void;
}

type TelegramSendMethod = 'sendMessage' | 'sendPhoto' | 'setMessageReaction';
type TelegramMethod = 'getMe' | 'getUpdates' | 'getFile' | TelegramSendMethod;
type TelegramPayload = Record<string, unknown> | FormData;

export interface TelegramPhoto {
  bytes: Uint8Array;
  mimeType: string;
  extension: string;
}

export function detectTelegramImage(bytes: Uint8Array): Omit<TelegramPhoto, 'bytes'> | undefined {
  const format = detectMediaFormat(bytes);
  return format?.kind === 'image' && PHOTO_MIME_TYPES.has(format.mime)
    ? { mimeType: format.mime, extension: format.ext }
    : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function localHostname(host: string): boolean {
  const canonical = host.replace(/\.$/, '');
  return canonical === 'localhost' || canonical.endsWith('.localhost');
}

export function validateTelegramApiBaseUrl(raw: string): URL {
  const value = raw.trim();
  try {
    const url = new URL(value);
    const authority = /^https?:\/\/([^/]+)/i.exec(value)?.[1];
    const isHttps = url.protocol === 'https:';
    const isLocalHttp = /^http:\/\/(?:localhost|127\.0\.0\.1)(?=[:/]|$)/i.test(value);
    if ((isHttps || isLocalHttp) && authority && !authority.includes('@') && !/[\s\\?#]/.test(value)) {
      if (isHttps && (localHostname(url.hostname) || isPrivateAddress(url.hostname))) {
        throw new TelegramTransportError('blocked-host');
      }
      return url;
    }
  } catch (error) {
    if (error instanceof TelegramTransportError) throw error;
  }
  throw new TelegramTransportError('invalid-api-base');
}

function apiError(status: number): TelegramTransportError {
  if (status === 401) return new TelegramTransportError('unauthorized', status);
  if (status === 409) return new TelegramTransportError('conflict', status);
  return new TelegramTransportError('api-error', status);
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

export function telegramTransportTiming(options: Partial<TelegramTransportOptions>) {
  return {
    requestTimeoutMs: positiveInteger(options.requestTimeoutMs, 10_000),
    pollTimeoutSec: Math.min(50, Math.max(5, positiveInteger(options.pollTimeoutSec, 25))),
    retryBaseMs: positiveInteger(options.retryBaseMs, 1_000),
    retryMaxMs: positiveInteger(options.retryMaxMs, 30_000),
    conflictRetryMs: positiveInteger(options.conflictRetryMs, 60_000),
  };
}

async function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const delay = new Promise<void>((resolve) => { timer = setTimeout(resolve, delayMs); });
  try {
    await raceWithSignal(delay, signal);
  } finally {
    clearTimeout(timer);
  }
}

export class TelegramTransport {
  readonly #token: string;
  readonly #base: URL;
  readonly #fetch: typeof fetch;
  readonly #resolveHostAddresses: typeof resolveHostAddresses;
  readonly #timeoutMs: number;
  readonly #pollTimeoutSec: number;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  readonly #conflictRetryMs: number;
  readonly #controller = new AbortController();
  #running = false;
  #offset = 0;

  constructor(options: TelegramTransportOptions) {
    this.#base = validateTelegramApiBaseUrl(options.apiBaseUrl);
    this.#token = options.botToken.trim();
    if (!/^[A-Za-z0-9_:-]{1,256}$/.test(this.#token)) throw new TelegramTransportError('invalid-token');
    this.#fetch = options.fetch ?? fetch;
    this.#resolveHostAddresses = options.resolveHostAddresses ?? resolveHostAddresses;
    const timing = telegramTransportTiming(options);
    this.#timeoutMs = timing.requestTimeoutMs;
    this.#pollTimeoutSec = timing.pollTimeoutSec;
    this.#retryBaseMs = timing.retryBaseMs;
    this.#retryMaxMs = timing.retryMaxMs;
    this.#conflictRetryMs = timing.conflictRetryMs;
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  dispose(): void {
    this.#controller.abort();
  }

  async getMe(signal?: AbortSignal): Promise<TelegramBotIdentity> {
    const user = record(await this.#call('getMe', {}, signal));
    if (typeof user?.id !== 'number' || !Number.isSafeInteger(user.id) || user.id <= 0 || user.is_bot !== true
        || typeof user.username !== 'string' || !/^[A-Za-z0-9_]{1,32}$/.test(user.username)
        || typeof user.first_name !== 'string') {
      throw new TelegramTransportError('invalid-response');
    }
    return {
      botId: String(user.id),
      botUsername: this.#redactIdentityField(user.username),
      firstName: this.#redactIdentityField(user.first_name).slice(0, 128),
    };
  }

  call(method: TelegramSendMethod, payload: TelegramPayload, signal?: AbortSignal): Promise<unknown> {
    return this.#call(method, payload, signal);
  }

  async downloadPhoto(fileId: string, signal?: AbortSignal): Promise<TelegramPhoto> {
    const file = record(await this.#call('getFile', { file_id: fileId }, signal));
    const filePath = file?.file_path;
    if (typeof filePath !== 'string' || filePath.length > 1024 || /[^A-Za-z0-9._/-]/.test(filePath)
        || !filePath.split('/').every((segment) => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(segment))
        || (typeof file?.file_size === 'number' && file.file_size > TELEGRAM_MAX_PHOTO_BYTES)) {
      throw new TelegramTransportError('invalid-photo');
    }

    return this.#request(`file/bot${this.#token}/${filePath}`, { method: 'GET' }, signal, this.#timeoutMs, async (response, requestSignal) => {
      const bytes = await this.#readBytes(response, TELEGRAM_MAX_PHOTO_BYTES, 'invalid-photo', requestSignal);
      const format = detectTelegramImage(bytes);
      const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      if (!format || (mime && mime !== 'application/octet-stream' && mime !== format.mimeType)) {
        throw new TelegramTransportError('invalid-photo');
      }
      return { bytes, ...format };
    });
  }

  async run(callbacks: TelegramPollCallbacks, probeImmediately = false): Promise<void> {
    if (this.#running) throw new TelegramTransportError('already-running');
    this.#running = true;
    let ready = false;
    let attempts = 0;
    try {
      while (!this.signal.aborted) {
        let updates: unknown;
        try {
          if (!ready) {
            const identity = await this.getMe();
            if (this.signal.aborted) return;
            callbacks.onReady(identity);
            ready = true;
            attempts = 0;
          }
          const timeout = probeImmediately ? 0 : this.#pollTimeoutSec;
          updates = await this.#call('getUpdates', {
            timeout,
            offset: this.#offset,
            allowed_updates: ['message'],
          }, undefined, this.#timeoutMs + timeout * 1000);
          if (!Array.isArray(updates)) throw new TelegramTransportError('invalid-response');
          probeImmediately = false;
        } catch (error) {
          if (this.signal.aborted) return;
          const failure = error instanceof TelegramTransportError ? error : new TelegramTransportError('update-handler');
          const retrying = failure.code !== 'unauthorized' && failure.code !== 'blocked-host';
          callbacks.onError(failure, retrying);
          if (!retrying) {
            this.dispose();
            return;
          }
          const retryDelay = Math.min(this.#retryMaxMs, this.#retryBaseMs * 2 ** Math.min(attempts++, 16));
          const delay = failure.code === 'conflict' ? Math.max(this.#conflictRetryMs, retryDelay) : retryDelay;
          await waitForRetry(delay, this.signal);
          continue;
        }

        if (this.signal.aborted) return;
        callbacks.onPoll(Date.now());
        attempts = 0;
        const batch = updates.flatMap((update: unknown) => {
          const id = record(update)?.update_id;
          return typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 && id < Number.MAX_SAFE_INTEGER
            ? [{ id, update }]
            : [];
        }).sort((a, b) => a.id - b.id);
        for (const { id, update } of batch) {
          if (this.signal.aborted) return;
          if (id < this.#offset) continue;
          this.#offset = id + 1;
          try {
            await raceWithSignal(Promise.resolve(callbacks.onUpdate(update)), this.signal);
          } catch {
            if (!this.signal.aborted) callbacks.onUpdateError?.(new TelegramTransportError('update-handler'));
          }
        }
      }
    } catch {
      if (!this.signal.aborted) throw new TelegramTransportError('update-handler');
    } finally {
      this.#running = false;
    }
  }

  #redactIdentityField(value: string): string {
    const encodedToken = encodeURIComponent(this.#token);
    return value.replaceAll(this.#token, '[redacted]').replaceAll(encodedToken, '[redacted]');
  }

  async #call(method: TelegramMethod, payload: TelegramPayload, signal?: AbortSignal, timeoutMs = this.#timeoutMs): Promise<unknown> {
    const init: RequestInit = { method: 'POST' };
    if (payload instanceof FormData) init.body = payload;
    else {
      init.headers = { 'Content-Type': 'application/json' };
      try {
        init.body = JSON.stringify(payload);
      } catch {
        throw new TelegramTransportError('api-error');
      }
    }
    return this.#request(`bot${this.#token}/${method}`, init, signal, timeoutMs, async (response, requestSignal) => {
      const bytes = await this.#readBytes(response, MAX_API_RESPONSE_BYTES, 'invalid-response', requestSignal);
      let envelope: Record<string, unknown> | undefined;
      try {
        envelope = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
      } catch {
        throw new TelegramTransportError('invalid-response');
      }
      if (envelope?.ok === false) {
        const code = envelope.error_code;
        // Only Telegram's structured status code is trusted for retry decisions.
        if (typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599) throw apiError(code);
        throw new TelegramTransportError('api-error');
      }
      if (envelope?.ok !== true || !Object.hasOwn(envelope, 'result')) throw new TelegramTransportError('invalid-response');
      return envelope.result;
    });
  }

  async #readBytes(response: Response, maxBytes: number, errorCode: 'invalid-photo' | 'invalid-response', signal: AbortSignal): Promise<Uint8Array> {
    try {
      return await readResponseBytesBounded(response, maxBytes, signal);
    } catch {
      throw new TelegramTransportError(errorCode);
    }
  }

  async #assertSafeHost(signal: AbortSignal): Promise<void> {
    const host = this.#base.hostname;
    if (this.#base.protocol === 'http:' || isIpLiteral(host)) return;
    const addresses = await raceWithSignal(this.#resolveHostAddresses(host), signal);
    if (!addresses.length) throw new TelegramTransportError('network');
    if (addresses.some((address) => !isIpLiteral(address) || isPrivateAddress(address))) {
      throw new TelegramTransportError('blocked-host');
    }
  }

  async #request<T>(endpoint: string, init: RequestInit, signal: AbortSignal | undefined, timeoutMs: number,
    read: (response: Response, requestSignal: AbortSignal) => Promise<T>): Promise<T> {
    const upstream = signal ? AbortSignal.any([this.signal, signal]) : this.signal;
    const deadline = createDeadline(upstream, timeoutMs, 'telegram-api');
    let response: Response | undefined;
    try {
      deadline.signal.throwIfAborted();
      await this.#assertSafeHost(deadline.signal);
      deadline.signal.throwIfAborted();
      const url = new URL(this.#base);
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/${endpoint}`;
      response = await raceWithSignal(this.#fetch(url, { ...init, signal: deadline.signal, redirect: 'error' }), deadline.signal);
      if (!response.ok || response.redirected) throw apiError(response.status);
      return await read(response, deadline.signal);
    } catch (error) {
      if (upstream.aborted) throw new TelegramTransportError('aborted');
      if (deadline.signal.aborted) throw new TelegramTransportError('timeout');
      if (error instanceof TelegramTransportError) throw error;
      throw new TelegramTransportError('network');
    } finally {
      deadline.dispose();
      if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {});
    }
  }
}
