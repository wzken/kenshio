import type { Database } from 'better-sqlite3';
import { assertPublicHttpUrl, isIpLiteral, isPrivateAddress, resolveHostAddresses } from './net-guard.ts';
import type {
  AdapterCapabilities,
  AdapterInfo,
  ChatType,
  DeliveryReceipt,
  DeliveryRequest,
  DeliveryTarget,
  Endpoint,
  EndpointParts,
  InboundMedia,
  InboundMessage,
  InboundMessageInput,
  InboundNoticeInput,
  InboundOutcome,
  InboundRejectReason,
  MediaKind,
  OutboundMessage,
  PlatformAdapter,
  PlatformCapability,
  PlatformError,
  PlatformErrorCode,
  PlatformManager,
  PlatformManagerOptions,
  PlatformNotice,
  PlatformNoticeKind,
  PlatformReferenceOptions,
  ResolvedForwardNode,
  ResolvedReplyMessage,
  ScopeKey,
  ScopeParts,
} from '../contracts.ts';

/**
 * 统一接入枢纽。
 *
 * - `endpoint`（`<adapterId>:<chatType>:<targetId>`）与 `scopeKey`
 *   （`<network>:<chatType>:<targetId>`）双轨解耦；
 * - 投递按 `AdapterCapabilities` 自动降级并统一返回 `DeliveryReceipt`（失败不抛）；
 * - 入站公共防护：以适配器、会话和消息 ID 作为 LRU 幂等键，防自回环、10MB/magic bytes/防 SSRF、
 *   notice 归一化、`callRawAction` 超时与断连清理。
 */

const DEFAULT_DEDUPE_LIMIT = 2048;
/** 与 `inbound_dedupe` 后台裁剪 TTL 对齐：重启后仍拒绝 7 天内的重复消息。 */
const DEFAULT_DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_ACTION_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
const SAFE_NETWORK_RE = /^[A-Za-z0-9_-]+$/;

interface PlatformManagerExtras {
  /** 提供后启用 `inbound_dedupe` 持久化；未提供时保持纯内存 LRU。 */
  db?: Database;
  dedupeTtlMs?: number;
  maxInboundFileBytes?: number;
  log?: { warn(message: string, error?: unknown): void };
}

type InboundMediaLike = InboundMedia & {
  name?: string;
  kind?: MediaKind;
};

function platformError(code: PlatformErrorCode, message: string): PlatformError {
  return Object.assign(new Error(message), { name: 'PlatformError', code }) as PlatformError;
}

function parseEndpoint(endpoint: Endpoint): EndpointParts | undefined {
  const parts = parseThreePart(endpoint);
  if (!parts) return undefined;
  return { adapterId: parts.head, chatType: parts.chatType, targetId: parts.targetId };
}

function parseScopeKey(scopeKey: ScopeKey): ScopeParts | undefined {
  const parts = parseThreePart(scopeKey);
  if (!parts) return undefined;
  if (!SAFE_NETWORK_RE.test(parts.head)) return undefined;
  return { network: parts.head, chatType: parts.chatType, targetId: parts.targetId };
}

interface ThreePart {
  head: string;
  chatType: ChatType;
  targetId: string;
}

function parseThreePart(value: string): ThreePart | undefined {
  const first = value.indexOf(':');
  if (first <= 0) return undefined;
  const second = value.indexOf(':', first + 1);
  if (second <= first + 1) return undefined;
  const head = value.slice(0, first);
  const chatType = value.slice(first + 1, second);
  const targetId = value.slice(second + 1);
  if (!head || !targetId) return undefined;
  if (chatType !== 'group' && chatType !== 'private') return undefined;
  return { head, chatType, targetId };
}

// ---------- 入站媒体：magic bytes + SSRF ----------

interface MagicType {
  kind: MediaKind;
  mimes: readonly string[];
  exts: readonly string[];
  matches(bytes: Uint8Array): boolean;
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

const MAGIC_TYPES: readonly MagicType[] = [
  {
    kind: 'image',
    mimes: ['image/png'],
    exts: ['png'],
    matches: (bytes) => startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  },
  {
    kind: 'image',
    mimes: ['image/jpeg', 'image/jpg'],
    exts: ['jpg', 'jpeg', 'jpe'],
    matches: (bytes) => startsWithBytes(bytes, [0xff, 0xd8, 0xff]),
  },
  {
    kind: 'image',
    mimes: ['image/gif'],
    exts: ['gif'],
    matches: (bytes) => asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a'),
  },
  {
    kind: 'image',
    mimes: ['image/webp'],
    exts: ['webp'],
    matches: (bytes) => asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP'),
  },
  {
    kind: 'audio',
    mimes: ['audio/wav', 'audio/x-wav', 'audio/wave'],
    exts: ['wav'],
    matches: (bytes) => asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WAVE'),
  },
  {
    kind: 'audio',
    mimes: ['audio/mpeg', 'audio/mp3'],
    exts: ['mp3'],
    matches: (bytes) =>
      asciiAt(bytes, 0, 'ID3') ||
      (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0),
  },
  {
    kind: 'audio',
    mimes: ['audio/ogg', 'audio/oga', 'application/ogg'],
    exts: ['ogg', 'oga'],
    matches: (bytes) => asciiAt(bytes, 0, 'OggS'),
  },
  {
    kind: 'audio',
    mimes: ['audio/silk', 'audio/x-silk'],
    exts: ['silk'],
    matches: (bytes) =>
      (bytes.length > 0 && bytes[0] === 0x02 && asciiAt(bytes, 1, '#!SILK_V3')) ||
      asciiAt(bytes, 0, '#!SILK_V3'),
  },
  {
    kind: 'audio',
    mimes: ['audio/amr', 'audio/x-amr'],
    exts: ['amr'],
    matches: (bytes) => asciiAt(bytes, 0, '#!AMR'),
  },
  {
    kind: 'audio',
    mimes: ['audio/mp4', 'audio/m4a', 'audio/x-m4a'],
    exts: ['m4a', 'mp4'],
    matches: (bytes) => asciiAt(bytes, 4, 'ftyp'),
  },
  {
    kind: 'audio',
    mimes: ['audio/flac', 'audio/x-flac'],
    exts: ['flac'],
    matches: (bytes) => asciiAt(bytes, 0, 'fLaC'),
  },
  {
    kind: 'file',
    mimes: ['application/pdf'],
    exts: ['pdf'],
    matches: (bytes) => asciiAt(bytes, 0, '%PDF-'),
  },
  {
    kind: 'file',
    mimes: [
      'application/zip',
      'application/x-zip-compressed',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ],
    exts: ['zip', 'docx', 'xlsx', 'pptx'],
    matches: (bytes) =>
      startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
      startsWithBytes(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
      startsWithBytes(bytes, [0x50, 0x4b, 0x07, 0x08]),
  },
];

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'amr', 'silk']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'mkv']);

function mediaKindHint(media: InboundMediaLike): MediaKind {
  if (media.kind === 'image' || media.kind === 'audio' || media.kind === 'video' || media.kind === 'file') {
    return media.kind;
  }
  const mime = media.mime?.trim().toLowerCase() ?? '';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  const ext = media.ext?.trim().toLowerCase().replace(/^\./, '') ?? '';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (VIDEO_EXTS.has(ext)) return 'video';
  return 'file';
}

function detectMagic(media: InboundMedia): MagicType | undefined {
  const data = media.data;
  if (!data || data.byteLength === 0) return undefined;
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  return MAGIC_TYPES.find((type) => type.matches(bytes));
}


function normalizeCapabilities(capabilities: AdapterCapabilities): AdapterCapabilities {
  return {
    streaming: capabilities.streaming === true,
    quote: capabilities.quote === true,
    forward: capabilities.forward === true,
    segmentedReply: capabilities.segmentedReply === true,
    richSegments: capabilities.richSegments === true,
    ...(capabilities.nativeImages === true ? { nativeImages: true } : {}),
    ...(capabilities.nativeRecords === true ? { nativeRecords: true } : {}),
    actions: [...(capabilities.actions ?? [])],
  };
}

function needsRichFallback(content: OutboundMessage, capabilities: AdapterCapabilities): boolean {
  return Boolean(
    (!capabilities.nativeImages && content.images?.length) ||
      content.videos?.length ||
      (!capabilities.nativeRecords && content.records?.length) ||
      content.files?.length ||
      content.faces?.length ||
      content.ats?.length ||
      content.jsonCards?.length ||
      content.shares?.length,
  );
}

function degradeContent(
  content: OutboundMessage,
  capabilities: AdapterCapabilities,
): { content: OutboundMessage; degraded: PlatformCapability[] } {
  const degraded: PlatformCapability[] = [];
  const out: OutboundMessage = { ...content };
  let text = content.text ?? '';
  const append = (part: string): void => {
    if (!part) return;
    text = text ? `${text}\n${part}` : part;
  };

  if (content.quote && !capabilities.quote) {
    delete out.quote;
    degraded.push('quote');
  }

  if ((content.forward || content.forwardNodes?.length) && !capabilities.forward) {
    for (const node of content.forwardNodes ?? []) {
      append([node.name, node.text].filter((part) => Boolean(part)).join(': '));
    }
    delete out.forward;
    delete out.forwardNodes;
    degraded.push('forward');
  }

  if (content.segments?.length && !capabilities.segmentedReply) {
    append(content.segments.join('\n'));
    delete out.segments;
    degraded.push('segmentedReply');
  }

  if (!capabilities.richSegments && needsRichFallback(content, capabilities)) {
    if (!capabilities.nativeImages) {
      for (const url of content.images ?? []) append(url);
      delete out.images;
    }
    for (const url of content.videos ?? []) append(/^https?:\/\//i.test(url) ? url : '[视频]');
    if (!capabilities.nativeRecords) {
      for (const source of content.records ?? []) {
        append(/^https?:\/\//i.test(source) ? source : '[语音]');
      }
      delete out.records;
    }
    for (const file of content.files ?? []) {
      const url = file.url ?? file.file ?? '';
      append(/^https?:\/\//i.test(url) ? url : '[文件]');
    }
    for (const card of content.jsonCards ?? []) append(card);
    for (const share of content.shares ?? []) append(share.url);
    if (content.faces?.length) append(`[表情:${content.faces.join(',')}]`);
    if (content.ats?.length) append(content.ats.map((id) => `@${id}`).join(' '));
    delete out.videos;
    delete out.files;
    delete out.faces;
    delete out.ats;
    delete out.jsonCards;
    delete out.shares;
    degraded.push('richSegments');
  }

  if (content.stream && !capabilities.streaming) {
    delete out.stream;
    degraded.push('streaming');
  }

  if (text !== (content.text ?? '')) out.text = text;
  return { content: out, degraded };
}

interface PendingAction {
  adapterId: string;
  abort(error: PlatformError): void;
}

export function createPlatformManager(
  options: PlatformManagerOptions & PlatformManagerExtras = {},
): PlatformManager {
  const now = options.now ?? (() => Date.now());
  const dedupeLimit = Math.max(1, Math.floor(options.dedupeLimit ?? DEFAULT_DEDUPE_LIMIT));
  const dedupeTtlMs = Math.max(0, Math.floor(options.dedupeTtlMs ?? DEFAULT_DEDUPE_TTL_MS));
  const maxMediaBytes = Math.max(1, Math.floor(options.maxInboundMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES));
  const maxAudioBytes = Math.max(1, Math.floor(options.maxInboundAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES));
  const maxFileBytes = Math.max(1, Math.floor(options.maxInboundFileBytes ?? DEFAULT_MAX_FILE_BYTES));
  const actionTimeoutMs = Math.max(1, Math.floor(options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS));
  const warn = (message: string, error?: unknown): void =>
    options.log?.warn(message, error) ?? console.warn(`[platform] ${message}`, error ?? '');

  const adapters = new Map<string, PlatformAdapter>();
  const inboundHandlers = new Set<(message: InboundMessage) => void | Promise<void>>();
  const noticeHandlers = new Set<(notice: PlatformNotice) => void | Promise<void>>();
  const dedupe = new Map<string, true>();
  const validatingMessages = new Set<string>();
  const pendingActions = new Set<PendingAction>();

  /** 启动时把 7 天内仍在 TTL 内的幂等键预热进 LRU，避免重启后重复消费同一条消息。 */
  function hydrateDedupe(): void {
    if (!options.db) return;
    try {
      const cutoff = now() - dedupeTtlMs;
      const rows = options.db
        .prepare(
          `SELECT adapter_id, message_id FROM inbound_dedupe
           WHERE received_at >= ? ORDER BY received_at DESC LIMIT ?`,
        )
        .all(cutoff, dedupeLimit) as Array<{ adapter_id: string; message_id: string }>;
      for (const row of rows.reverse()) dedupe.set(`${row.adapter_id}:${row.message_id}`, true);
    } catch (error) {
      // 纯内存库/尚未建表时保持可用；持久化是增强，不是入站硬依赖。
      warn('inbound_dedupe 预热失败（降级为内存 LRU）', error);
    }
  }
  hydrateDedupe();

  if (options.onInbound) inboundHandlers.add(options.onInbound);
  if (options.onNotice) noticeHandlers.add(options.onNotice);

  function getAdapter(adapterId: string): PlatformAdapter {
    const adapter = adapters.get(adapterId);
    if (!adapter) throw platformError('ADAPTER_UNKNOWN', `Unknown adapter: ${adapterId}`);
    return adapter;
  }

  function rememberMessage(key: string, adapterId?: string, messageId?: string): void {
    dedupe.delete(key);
    dedupe.set(key, true);
    while (dedupe.size > dedupeLimit) {
      const oldest = dedupe.keys().next().value;
      if (oldest === undefined) break;
      dedupe.delete(oldest);
    }
    if (!options.db || !adapterId || !messageId) return;
    try {
      options.db
        .prepare(
          `INSERT INTO inbound_dedupe (adapter_id, message_id, received_at) VALUES (?, ?, ?)
           ON CONFLICT(adapter_id, message_id) DO UPDATE SET received_at = excluded.received_at`,
        )
        .run(adapterId, messageId, now());
    } catch (error) {
      warn('inbound_dedupe 写入失败（本进程内仍已去重）', error);
    }
  }

  function abortPending(adapterId: string): void {
    for (const entry of [...pendingActions]) {
      if (entry.adapterId === adapterId) {
        entry.abort(platformError('ADAPTER_DISCONNECTED', `Adapter disconnected: ${adapterId}`));
      }
    }
  }

  function deliveryFailure(
    adapterId: string,
    endpoint: Endpoint,
    scopeKey: ScopeKey,
    error: string,
  ): DeliveryReceipt {
    return { ok: false, adapterId, endpoint, scopeKey, degraded: [], latencyMs: 0, error };
  }

  class PlatformManagerImpl implements PlatformManager {
    registerAdapter(adapter: PlatformAdapter): () => void {
      if (!adapter || typeof adapter.id !== 'string' || !adapter.id.trim()) {
        throw platformError('ENDPOINT_INVALID', 'adapter.id must not be empty');
      }
      if (!adapter.network || !SAFE_NETWORK_RE.test(adapter.network)) {
        throw platformError('SCOPE_INVALID', `Invalid adapter network: ${adapter.network}`);
      }
      if (adapters.has(adapter.id)) {
        throw platformError('ADAPTER_DUPLICATE', `Adapter already registered: ${adapter.id}`);
      }
      const normalized: PlatformAdapter = {
        id: adapter.id,
        network: adapter.network,
        ...(adapter.selfId ? { selfId: adapter.selfId } : {}),
        capabilities: normalizeCapabilities(adapter.capabilities),
        send: (target, content) => adapter.send(target, content),
        ...(adapter.callRawAction
          ? { callRawAction: (action: string, params?: Record<string, unknown>) => adapter.callRawAction!(action, params) }
          : {}),
        ...(adapter.fetchVoiceTranscript
          ? { fetchVoiceTranscript: (messageId: string, signal: AbortSignal) => adapter.fetchVoiceTranscript!(messageId, signal) }
          : {}),
        ...(adapter.resolveReplyMessage
          ? { resolveReplyMessage: (messageId: string, options?: PlatformReferenceOptions) => adapter.resolveReplyMessage!(messageId, options) }
          : {}),
        ...(adapter.resolveForwardMessage
          ? { resolveForwardMessage: (forwardId: string, options?: PlatformReferenceOptions) => adapter.resolveForwardMessage!(forwardId, options) }
          : {}),
        ...(adapter.close ? { close: () => adapter.close!() } : {}),
      };
      adapters.set(adapter.id, normalized);
      return () => {
        // A delayed cleanup must not remove a replacement registered under the same id.
        if (adapters.get(normalized.id) === normalized) void this.removeAdapter(normalized.id);
      };
    }

    async removeAdapter(adapterId: string): Promise<void> {
      const adapter = adapters.get(adapterId);
      if (!adapter) return;
      adapters.delete(adapterId);
      abortPending(adapterId);
      try {
        await adapter.close?.();
      } catch {
        // 断连清理优先：close 失败不影响状态移除与在途请求 reject。
      }
    }

    listAdapters(): readonly AdapterInfo[] {
      return [...adapters.values()].map((adapter) => ({
        id: adapter.id,
        network: adapter.network,
        ...(adapter.selfId ? { selfId: adapter.selfId } : {}),
        capabilities: adapter.capabilities,
      }));
    }

    scopeKeyFor(adapterId: string, endpoint: Endpoint): ScopeKey {
      const adapter = getAdapter(adapterId);
      const parts = parseEndpoint(endpoint);
      if (!parts || parts.adapterId !== adapterId) {
        throw platformError('ENDPOINT_INVALID', `Invalid endpoint: ${endpoint}`);
      }
      return `${adapter.network}:${parts.chatType}:${parts.targetId}` as ScopeKey;
    }

    endpointFor(adapterId: string, scopeKey: ScopeKey): Endpoint {
      const adapter = getAdapter(adapterId);
      const parts = parseScopeKey(scopeKey);
      if (!parts) throw platformError('SCOPE_INVALID', `Invalid scopeKey: ${scopeKey}`);
      if (parts.network !== adapter.network) {
        throw platformError('SCOPE_INVALID', `Scope network ${parts.network} != adapter ${adapter.network}`);
      }
      return `${adapterId}:${parts.chatType}:${parts.targetId}` as Endpoint;
    }

    endpointsFor(scopeKey: ScopeKey): readonly Endpoint[] {
      const parts = parseScopeKey(scopeKey);
      if (!parts) return [];
      return [...adapters.values()]
        .filter((adapter) => adapter.network === parts.network)
        .map((adapter) => `${adapter.id}:${parts.chatType}:${parts.targetId}` as Endpoint);
    }

    onInbound(handler: (message: InboundMessage) => void | Promise<void>): () => void {
      inboundHandlers.add(handler);
      return () => inboundHandlers.delete(handler);
    }

    onNotice(handler: (notice: PlatformNotice) => void | Promise<void>): () => void {
      noticeHandlers.add(handler);
      return () => noticeHandlers.delete(handler);
    }

    private async validateMedia(
      media: InboundMediaLike,
    ): Promise<InboundRejectReason | undefined> {
      const kindHint = mediaKindHint(media);
      if (media.data) {
        const magic = detectMagic(media);
        const effectiveKind = magic?.kind ?? kindHint;
        const limit =
          effectiveKind === 'audio'
            ? maxAudioBytes
            : effectiveKind === 'file' || effectiveKind === 'video'
              ? maxFileBytes
              : maxMediaBytes;
        if (media.data.byteLength > limit) return 'media-too-large';
        if (!magic) {
          // 通用文件不强制 magic；但声明为图片/音频/视频时必须由字节证明，防伪造扩展名。
          return kindHint === 'file' ? undefined : 'media-magic-mismatch';
        }
        if (kindHint !== 'file' && kindHint !== magic.kind) return 'media-magic-mismatch';
        const mime = media.mime?.trim().toLowerCase();
        if (mime && magic.kind !== 'file' && !magic.mimes.includes(mime)) {
          return 'media-magic-mismatch';
        }
        const ext = media.ext?.trim().toLowerCase().replace(/^\./, '');
        if (ext && magic.kind !== 'file' && !magic.exts.includes(ext)) {
          return 'media-magic-mismatch';
        }
        return undefined;
      }

      if (!media.url) return kindHint === 'audio' && typeof media.resolve === 'function' ? undefined : 'media-magic-mismatch';
      try {
        const host = new URL(assertPublicHttpUrl(media.url)).hostname;
        if (isIpLiteral(host)) return undefined;
        const addresses = await resolveHostAddresses(host, undefined, options.resolveHostAddresses);
        return !addresses.length || addresses.some(isPrivateAddress) ? 'ssrf-blocked' : undefined;
      } catch {
        return 'ssrf-blocked';
      }
    }

    async ingest(input: InboundMessageInput): Promise<InboundOutcome> {
      const adapter = adapters.get(input.adapterId);
      if (!adapter) return { accepted: false, reason: 'adapter-unknown' };
      if (!input.targetId || !input.messageId || !input.senderId) {
        return { accepted: false, reason: 'invalid-endpoint' };
      }

      // Some protocols (such as Telegram) assign message IDs within each chat.
      const chatMessageId = JSON.stringify([input.chatType, input.targetId, input.messageId]);
      const dedupeKey = `${input.adapterId}:${chatMessageId}`;
      if (dedupe.has(dedupeKey)) {
        rememberMessage(dedupeKey);
        return { accepted: false, reason: 'duplicate' };
      }
      if (validatingMessages.has(dedupeKey)) return { accepted: false, reason: 'duplicate' };
      if (adapter.selfId && input.senderId === adapter.selfId) {
        return { accepted: false, reason: 'self-loop' };
      }

      const media: InboundMedia[] = [];
      validatingMessages.add(dedupeKey);
      try {
        for (const item of input.media ?? []) {
          const reason = await this.validateMedia(item);
          if (reason) {
            const name = (item as InboundMediaLike).name?.trim() || item.url || item.ext || '附件';
            warn(`入站附件已跳过（${reason}）: ${name}`);
            continue;
          }
          media.push(item);
        }
        if (adapters.get(input.adapterId) !== adapter) return { accepted: false, reason: 'adapter-unknown' };
        rememberMessage(dedupeKey, input.adapterId, chatMessageId);
      } finally {
        validatingMessages.delete(dedupeKey);
      }
      const message: InboundMessage = {
        adapterId: input.adapterId,
        endpoint: `${input.adapterId}:${input.chatType}:${input.targetId}` as Endpoint,
        scopeKey: `${adapter.network}:${input.chatType}:${input.targetId}` as ScopeKey,
        chatType: input.chatType,
        targetId: input.targetId,
        messageId: input.messageId,
        senderId: input.senderId,
        ...(input.senderName ? { senderName: input.senderName } : {}),
        ...(input.senderRole ? { senderRole: input.senderRole } : {}),
        text: typeof input.text === 'string' ? input.text : '',
        media,
        ...(input.replyToId ? { replyToId: input.replyToId } : {}),
        ...(input.forwardIds?.length ? { forwardIds: [...input.forwardIds] } : {}),
        receivedAt: input.receivedAt ?? now(),
        ...(input.raw !== undefined ? { raw: input.raw } : {}),
      };

      for (const handler of inboundHandlers) {
        await handler(message);
      }
      return { accepted: true, message };
    }

    ingestNotice(input: InboundNoticeInput): PlatformNotice {
      const adapter = getAdapter(input.adapterId);
      const raw =
        input.raw && typeof input.raw === 'object'
          ? (input.raw as Record<string, unknown>)
          : {};
      const stringId = (value: unknown): string | undefined =>
        typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;

      const rawKind =
        typeof raw.notice_type === 'string'
          ? raw.notice_type
          : typeof raw.post_type === 'string' && raw.post_type !== 'notice'
            ? raw.post_type
            : 'unknown';
      const known: PlatformNoticeKind[] = [
        'group_increase',
        'group_decrease',
        'group_admin',
        'group_recall',
        'group_mute',
        'friend_add',
        'friend_remove',
      ];
      const kind: PlatformNoticeKind = (known as string[]).includes(rawKind)
        ? (rawKind as PlatformNoticeKind)
        : 'unknown';

      const groupId = stringId(input.groupId ?? raw.group_id);
      const userId = stringId(input.userId ?? raw.user_id);
      const chatType: ChatType | undefined =
        input.chatType ?? (groupId ? 'group' : userId ? 'private' : undefined);
      const targetId = input.targetId ?? (chatType === 'group' ? groupId : userId);
      if (!chatType || !targetId) {
        throw platformError('SCOPE_INVALID', 'notice cannot be normalized without group/user id');
      }

      const scopeKey = `${adapter.network}:${chatType}:${targetId}` as ScopeKey;
      const notice: PlatformNotice = {
        adapterId: input.adapterId,
        kind,
        rawKind,
        scopeKey,
        endpoint: `${input.adapterId}:${chatType}:${targetId}` as Endpoint,
        ...(groupId ? { groupId } : {}),
        ...(kind === 'group_decrease'
          ? { actorId: userId }
          : { actorId: stringId(raw.operator_id) ?? userId }),
        ...(userId ? { userId } : {}),
        receivedAt: input.receivedAt ?? now(),
        raw: input.raw,
      };

      for (const handler of noticeHandlers) {
        const result = handler(notice);
        void Promise.resolve(result).catch(() => {
          // notice 处理器失败不得影响后续通知与主链路。
        });
      }
      return notice;
    }

    async deliver(request: DeliveryRequest): Promise<DeliveryReceipt> {
      const parts = parseScopeKey(request.scopeKey);
      if (!parts) {
        return deliveryFailure(
          request.adapterId ?? 'unknown',
          '' as Endpoint,
          request.scopeKey,
          `Invalid scopeKey: ${request.scopeKey}`,
        );
      }

      const candidates = [...adapters.values()].filter(
        (adapter) => adapter.network === parts.network,
      );
      let adapter: PlatformAdapter | undefined;
      if (request.adapterId) {
        adapter = candidates.find((item) => item.id === request.adapterId);
      } else {
        let bestScore = -1;
        for (const candidate of candidates) {
          const score = (request.require ?? []).filter((capability) =>
            capability === 'actions'
              ? candidate.capabilities.actions.length > 0
              : candidate.capabilities[capability],
          ).length;
          if (score > bestScore) {
            bestScore = score;
            adapter = candidate;
          }
        }
      }
      if (!adapter) {
        return deliveryFailure(
          request.adapterId ?? 'unknown',
          '' as Endpoint,
          request.scopeKey,
          request.adapterId
            ? `Adapter not registered for network ${parts.network}: ${request.adapterId}`
            : `No adapter registered for network ${parts.network}`,
        );
      }

      const target: DeliveryTarget = {
        adapterId: adapter.id,
        endpoint: `${adapter.id}:${parts.chatType}:${parts.targetId}` as Endpoint,
        scopeKey: request.scopeKey,
        chatType: parts.chatType,
        targetId: parts.targetId,
        ...(request.threadId ? { threadId: request.threadId } : {}),
        ...(request.replyToMessageId ? { replyToMessageId: request.replyToMessageId } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      };
      const { content, degraded } = degradeContent(request.content, adapter.capabilities);
      // require 是调用方显式声明的最低能力；即便内容暂未使用，也如实记录降级。
      for (const capability of request.require ?? []) {
        const supported =
          capability === 'actions'
            ? adapter.capabilities.actions.length > 0
            : adapter.capabilities[capability];
        if (!supported && !degraded.includes(capability)) degraded.push(capability);
      }
      if (request.signal?.aborted) {
        return deliveryFailure(adapter.id, target.endpoint, request.scopeKey, 'delivery_cancelled');
      }
      const startedAt = now();
      try {
        const result = await adapter.send(target, content);
        if (result && 'notSent' in result) {
          return {
            ...deliveryFailure(adapter.id, target.endpoint, request.scopeKey, result.notSent),
            degraded,
            latencyMs: Math.max(0, now() - startedAt),
          };
        }
        return {
          ok: true,
          adapterId: adapter.id,
          endpoint: target.endpoint,
          scopeKey: request.scopeKey,
          ...(result?.messageId ? { messageId: result.messageId } : {}),
          degraded,
          latencyMs: Math.max(0, now() - startedAt),
        };
      } catch (err) {
        return {
          ok: false,
          adapterId: adapter.id,
          endpoint: target.endpoint,
          scopeKey: request.scopeKey,
          degraded,
          latencyMs: Math.max(0, now() - startedAt),
          error: err instanceof Error ? err.message : String(err),
          deliveryUnknown: true,
        };
      }
    }

    scopeKeyForSession(adapterId: string, sessionId: string): ScopeKey {
      const adapter = getAdapter(adapterId);
      const raw = String(sessionId ?? '').trim();
      if (!raw) {
        throw platformError('ENDPOINT_INVALID', 'sessionId must not be empty');
      }
      // 三段式 scopeKey（`qq:group:100` / `web:private:u1`）直接复用；
      // 其余按 `<chatType>:<targetId>` 补上适配器网络，交给统一 deliver 寻址。
      const asScope = parseScopeKey(raw as ScopeKey);
      if (asScope) {
        if (asScope.network === adapter.network) {
          return raw as ScopeKey;
        }
        // 存量插件（ext-cron 等）把 `target.sessionId` 存成 `<adapterId>:<chatType>:<targetId>`：
        // 首段是适配器 ID 而不是网络名，这里按适配器网络重写后投递，绝不因格式差异丢消息。
        if (asScope.network === adapter.id) {
          return `${adapter.network}:${asScope.chatType}:${asScope.targetId}` as ScopeKey;
        }
        throw platformError(
          'SCOPE_INVALID',
          `Scope network ${asScope.network} != adapter ${adapter.id} network ${adapter.network}`,
        );
      }
      const sep = raw.indexOf(':');
      const chatType = sep > 0 ? raw.slice(0, sep) : '';
      const targetId = sep > 0 ? raw.slice(sep + 1) : '';
      if ((chatType !== 'group' && chatType !== 'private') || !targetId) {
        throw platformError('ENDPOINT_INVALID', `Invalid sessionId: ${raw}`);
      }
      return `${adapter.network}:${chatType}:${targetId}` as ScopeKey;
    }

    async deliverToSession(
      adapterId: string,
      sessionId: string,
      content: OutboundMessage | string,
    ): Promise<DeliveryReceipt> {
      const scopeKey = this.scopeKeyForSession(adapterId, sessionId);
      return this.deliver({ scopeKey, content: typeof content === 'string' ? { text: content } : content, adapterId });
    }

    callRawAction(
      adapterId: string,
      action: string,
      params?: Record<string, unknown>,
      callOptions?: { timeoutMs?: number; signal?: AbortSignal },
    ): Promise<unknown> {
      let adapter: PlatformAdapter;
      try {
        adapter = getAdapter(adapterId);
      } catch (err) {
        return Promise.reject(err);
      }
      if (!adapter.capabilities.actions.includes(action) || !adapter.callRawAction) {
        return Promise.reject(
          platformError('ACTION_UNSUPPORTED', `Action not supported by ${adapterId}: ${action}`),
        );
      }

      const timeoutMs = Math.max(1, Math.floor(callOptions?.timeoutMs ?? actionTimeoutMs));
      return new Promise<unknown>((resolve, reject) => {
        let settled = false;
        const timerState: { timer?: ReturnType<typeof setTimeout> } = {};
        const finish = (): boolean => {
          if (settled) return false;
          settled = true;
          if (timerState.timer) clearTimeout(timerState.timer);
          pendingActions.delete(entry);
          callOptions?.signal?.removeEventListener('abort', onAbort);
          return true;
        };
        const entry: PendingAction = {
          adapterId,
          abort: (error: PlatformError): void => {
            if (finish()) reject(error);
          },
        };
        const onAbort = (): void => {
          if (finish()) reject(platformError('ACTION_TIMEOUT', `Action aborted: ${action}`));
        };
        pendingActions.add(entry);

        if (callOptions?.signal?.aborted) {
          onAbort();
          return;
        }
        callOptions?.signal?.addEventListener('abort', onAbort, { once: true });
        timerState.timer = setTimeout(() => {
          if (finish()) {
            reject(platformError('ACTION_TIMEOUT', `Action timed out after ${timeoutMs}ms: ${action}`));
          }
        }, timeoutMs);

        adapter.callRawAction!(action, params).then(
          (value: unknown) => {
            if (finish()) resolve(value);
          },
          (err: unknown) => {
            if (finish()) reject(err);
          },
        );
      });
    }

    fetchVoiceTranscript(adapterId: string, messageId: string, signal: AbortSignal): Promise<string | undefined> {
      const adapter = adapters.get(adapterId);
      if (!adapter?.fetchVoiceTranscript || !messageId.trim() || signal.aborted) return Promise.resolve(undefined);
      return adapter.fetchVoiceTranscript(messageId, signal);
    }

    resolveReplyMessage(
      adapterId: string,
      messageId: string,
      options: PlatformReferenceOptions = {},
    ): Promise<ResolvedReplyMessage | undefined> {
      const adapter = adapters.get(adapterId);
      if (!adapter?.resolveReplyMessage || !messageId.trim()) return Promise.resolve(undefined);
      return this.runReference(
        () => adapter.resolveReplyMessage!(messageId, options),
        options,
      );
    }

    resolveForwardMessage(
      adapterId: string,
      forwardId: string,
      options: PlatformReferenceOptions = {},
    ): Promise<readonly ResolvedForwardNode[] | undefined> {
      const adapter = adapters.get(adapterId);
      if (!adapter?.resolveForwardMessage || !forwardId.trim()) return Promise.resolve(undefined);
      return this.runReference(
        () => adapter.resolveForwardMessage!(forwardId, options),
        options,
      );
    }

    /** 引用解析专用：超时/取消/异常一律降级为 undefined，绝不让协议端故障打穿主链。 */
    private runReference<T>(
      task: () => Promise<T | undefined>,
      options: PlatformReferenceOptions,
    ): Promise<T | undefined> {
      const timeoutMs = Math.max(1, Math.min(10_000, Math.floor(options.timeoutMs ?? 3000)));
      return new Promise<T | undefined>((resolve) => {
        let settled = false;
        const finish = (value: T | undefined): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          resolve(value);
        };
        const onAbort = (): void => finish(undefined);
        const timer = setTimeout(() => finish(undefined), timeoutMs);
        timer.unref?.();
        if (options.signal?.aborted) {
          finish(undefined);
          return;
        }
        options.signal?.addEventListener('abort', onAbort, { once: true });
        Promise.resolve()
          .then(task)
          .then((value) => finish(value), () => finish(undefined));
      });
    }

    async close(): Promise<void> {
      const current = [...adapters.values()];
      adapters.clear();
      for (const entry of [...pendingActions]) {
        entry.abort(platformError('ADAPTER_DISCONNECTED', 'PlatformManager closed'));
      }
      for (const adapter of current) {
        try {
          await adapter.close?.();
        } catch {
          // 关闭失败不阻塞其余适配器。
        }
      }
      inboundHandlers.clear();
      noticeHandlers.clear();
      dedupe.clear();
    }
  }

  return new PlatformManagerImpl();
}
