import { compactMediaForStorage, decodeUploads, decodeTranscribeAudio, decodeFiles, decodeQuoted } from './uploads.ts';
import { readPage, searchHistory, published, appendLine, branchSnapshot, verifyHistory, type ChatMsg, type ChatTelemetry } from './history.ts';
import { definePlugin } from '#kenshio/sdk';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  isToolSpillPath,
  resolveToolSpill,
  workspaceDirOf,
  type AdapterCapabilities,
  type DeliveryTarget,
  type Deliverable,
  type OutboundMessage,
  type PlatformAdapter,
  type PluginConfigSchema,
  type PipelineRequest,
  type ProgressEvent,
  type ReplyContent,
  type TurnMeta,
  type UnifiedMessageEvent,
  type WebuiResponse,
  type WebuiService,
  writeJsonAtomic,
} from '#kenshio/sdk';

export const { name, inject, apply, packageId } = definePlugin('ext-webchat', { required: ['pipeline', 'webui'], optional: ['auth'] }, setup);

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
    mockUserId: { type: 'string', label: '模拟管理员测试 UID', default: 'web-admin' },
    allowObserveMemory: {
      type: 'boolean',
      label: '允许写入记忆',
      help: '开启后，网页聊天可按当前学习模式记录新对话。不会补录之前的消息，也不会开启主动联系。',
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

interface SessionMeta {
  id: string;
  chatType: 'private' | 'group';
  title: string;
  updatedAt: string;
}

function isSessionMeta(value: unknown): value is SessionMeta {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 4) return false;
  const { id, chatType, title, updatedAt } = value as Partial<SessionMeta>;
  return (chatType === 'private' || chatType === 'group') && typeof id === 'string'
    && id.startsWith(`${chatType}:`) && Boolean(id.slice(chatType.length + 1).trim())
    && typeof title === 'string' && typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt));
}

const MAX_SSE_PER_SESSION = 5;
const TRANSCRIBE_TIMEOUT_MS = 60_000;
/** Project only assistant attachments already sent to WebChat. Never walk a
 * directory, include user uploads, follow remote URLs, or return host paths. */
function deliveredPaths(root: string, message: ChatMsg): Set<string> {
  const paths = new Set<string>();
  if (message.role !== 'assistant' || message.snapshot) return paths;
  for (const raw of [...(message.deliverables ?? []).map(d => d.path), ...(message.files ?? []).map(f => f.file)]) {
    if (typeof raw !== 'string' || !raw || /[\u0000-\u001f\u007f]/.test(raw) || raw.includes('://')) continue;
    const relative = path.relative(root, path.resolve(root, raw)).split(path.sep).join('/');
    if (!relative || relative.length > 200 || path.isAbsolute(relative) || relative.includes('\\')
      || relative.split('/').some(part => part.startsWith('.'))) continue;
    paths.add(relative);
  }
  return paths;
}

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

function setup(ctx: Context, config: Record<string, unknown> = {}): void {
  const dataRoot = typeof config.__dataDir === 'string' ? config.__dataDir : path.resolve('data');
  const storeDir = path.join(dataRoot, 'plugin-data', name);
  const storePath = path.join(storeDir, 'sessions.json');
  const messageDir = path.join(storeDir, 'messages');
  const ttsAudioRoot = path.join(path.resolve(dataRoot), 'cache', 'ext-tts');
  const mockUserId = String(config.mockUserId || 'web-admin');
  const isMockAdmin = () => Boolean(config.mockAsAdmin)
    && ctx.get('auth')?.isAdmin({ platform: 'webchat', senderId: mockUserId }) === true;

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
  let disposed = false;
  const sessionIndex = new Map<string, SessionMeta>();
  const verified = new WeakMap<SessionMeta, fs.Stats>();
  const turns = new WeakMap<NonNullable<UnifiedMessageEvent['onProgress']>, WebChatTurn>();
  let metaTimer: ReturnType<typeof setTimeout> | undefined;
  let metaDirty = false;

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
    metaDirty = false;
  };

  const scheduleMeta = (): void => {
    metaDirty = true;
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

  if (fs.existsSync(storePath)) {
    const sessions: unknown = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    if (!Array.isArray(sessions)) throw new Error('网页聊天会话索引格式无效');
    for (const meta of sessions) {
      if (!isSessionMeta(meta) || sessionIndex.has(meta.id)) throw new Error('网页聊天会话元数据格式无效或重复');
      sessionIndex.set(meta.id, meta);
    }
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
    fs.mkdirSync(messageDir, { recursive: true });
    const meta = sessionIndex.get(sessionId);
    const stat = appendLine(messageFile(sessionId), compactMediaForStorage(message), meta ? verified.get(meta) : 'new');
    message.cursor = stat.size - 1;
    const session = meta ?? { id: sessionId, chatType, title: sessionId, updatedAt: message.ts };
    if (meta) meta.updatedAt = message.ts;
    else sessionIndex.set(sessionId, session);
    verified.set(session, stat);
    scheduleMeta();
  };

  /** `GET /sessions?limit=&offset=`：默认最多 100 个会话，limit 上限 100，更早会话用 offset 翻页。 */
  const pageInt = (raw: unknown, fallback: number, max: number): number => {
    const value = Math.floor(Number(raw));
    return Number.isFinite(value) && value >= 0 ? Math.min(max, value) : fallback;
  };

  const deleteSession = (sessionId: string): void => {
    const meta = sessionIndex.get(sessionId);
    if (!meta) throw new Error('会话不存在');
    const file = messageFile(sessionId);
    verifyHistory(file, verified.get(meta));
    fs.rmSync(file);
    abortTurn(sessionId);
    activeControls.get(sessionId)?.abort();
    activeControls.delete(sessionId);
    sessionIndex.delete(sessionId);
    scheduleMeta();
  };

  const renameSession = (sessionId: string, title: string): boolean => {
    const meta = sessionIndex.get(sessionId);
    if (!meta) return false;
    meta.title = title;
    meta.updatedAt = new Date().toISOString();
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

  // The guide needs the running switch, not session titles, identities or transcript metadata.
  ctx.webui.registerRoute(name, 'GET', '/memory-status', () => ({ allowObserveMemory: config.allowObserveMemory === true }));

  ctx.webui.registerRoute(name, 'GET', '/sessions', (req) => {
    const limit = pageInt(req.query?.limit, 100, 100);
    const offset = pageInt(req.query?.offset, 0, Number.MAX_SAFE_INTEGER);
    const keyword = String(req.query?.q ?? '').trim().toLowerCase();
    const matches = [...sessionIndex.values()]
      .filter((meta) => !keyword || `${meta.id} ${meta.title}`.toLowerCase().includes(keyword))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const page = matches.slice(offset, offset + limit).map((meta) => ({ ...meta }));
    const effectiveMockAdmin = isMockAdmin();
    const defaults = {
      defaultMode: config.defaultMode ?? 'private',
      senderId: effectiveMockAdmin ? mockUserId : 'web-guest',
      mockAsAdmin: effectiveMockAdmin,
      allowObserveMemory: Boolean(config.allowObserveMemory),
    };
    return {
      sessions: page,
      total: matches.length,
      limit,
      offset,
      truncated: offset + page.length < matches.length,
      defaults,
    };
  });

  const unavailable = { ok: false, error: '无法读取这段历史，请刷新后重试。' };
  const position = (raw: unknown) => {
    if (raw === undefined) return undefined;
    if ((typeof raw !== 'string' && typeof raw !== 'number') || !/^[1-9]\d{0,15}$/.test(String(raw))) throw new Error('无效位置');
    return Number(raw);
  };

  ctx.webui.registerRoute(name, 'GET', '/sessions/:id/messages', (req) => {
    const id = req.params?.id ?? '';
    if (!sessionIndex.has(id)) return unavailable;
    try {
      const limit = Math.max(1, pageInt(req.query?.limit, 50, 100));
      const page = readPage(messageFile(id), limit, position(req.query?.before));
      return { ok: true, ...page, messages: visibleMessages(page.messages), showReasoning: pipelineConfig()?.displayReasoningText === true };
    } catch {
      return unavailable;
    }
  });

  ctx.webui.registerRoute(name, 'GET', '/sessions/:id/deliveries', (req, res) => {
    const id = req.params?.id ?? '';
    if (ctx.webui.isAuthDisabled() !== false || !sessionIndex.has(id) || !/^(?:private|group):[A-Za-z0-9_.@-]{1,128}$/.test(id)) return unavailable;
    try {
      const root = workspaceDirOf(dataRoot, `web:${id}`);
      const { messages, before } = readPage(messageFile(id), 50, position(req.query?.before));
      const files = new Map<string, { path: string; cursor: number; ts: string }>();
      for (const message of messages.reverse()) {
        for (const relative of deliveredPaths(root, message)) {
          if (!files.has(relative)) files.set(relative, { path: relative, cursor: message.cursor!, ts: message.ts });
        }
      }
      const result = { ok: true, files: [...files.values()], before };
      if (!res?.writeHead) return result;
      res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' });
      res.end?.(JSON.stringify(result));
    } catch { return unavailable; }
  });

  ctx.webui.registerRoute(name, 'POST', '/sessions/:id/search', async (req) => {
    const id = req.params?.id ?? '';
    const meta = sessionIndex.get(id);
    const query = typeof req.body?.q === 'string' ? req.body.q.trim() : '';
    if (!meta || !query || query.length > 100) return unavailable;
    try {
      const current = () => !disposed && sessionIndex.get(id) === meta;
      const result = await searchHistory(messageFile(id), query, position(req.body?.before), current);
      return current() ? { ok: true, ...result } : unavailable;
    } catch {
      return unavailable;
    }
  });

  ctx.webui.registerRoute(name, 'POST', '/sessions/:id/branch', (req) => {
    const source = sessionIndex.get(req.params?.id ?? '');
    if (!source || !['private', 'group'].includes(source.chatType)) return unavailable;
    try {
      const cursor = position(req.body?.cursor);
      if (!cursor) return unavailable;
      const snapshot = branchSnapshot(messageFile(source.id), cursor, req.body?.atomId);
      const id = `${source.chatType}:${crypto.randomUUID()}`;
      const session = { id, chatType: source.chatType, title: `分支 · ${source.title}`.slice(0, 80), updatedAt: new Date().toISOString() };
      const file = messageFile(id);
      fs.writeFileSync(file, snapshot.map((msg) => `${JSON.stringify(msg)}\n`).join(''), { flag: 'wx' });
      sessionIndex.set(id, session);
      try {
        if (metaTimer) clearTimeout(metaTimer);
        saveMeta();
      } catch {
        sessionIndex.delete(id);
        fs.rmSync(file, { force: true });
        scheduleMeta();
        return unavailable;
      }
      return { ok: true, session };
    } catch {
      return unavailable;
    }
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
    try {
      deleteSession(sessionId);
    } catch {
      return { ok: false, error: '无法校验或删除会话历史。' };
    }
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
      if (req.query?.delivery !== undefined) {
        const cursor = position(req.query.delivery);
        if (!cursor || ctx.webui.isAuthDisabled() !== false || !sessionIndex.has(sessionId)
          || !published(messageFile(sessionId), message => deliveredPaths(workspaceDirOf(dataRoot, scopeKey), message).has(rawPath), cursor)) {
          return fail(404, '交付记录不可用');
        }
      }
      let realFile: string;
      if (isToolSpillPath(dataRoot, rawPath)) {
        const spill = resolveToolSpill(dataRoot, rawPath, scopeKey);
        const allowed = spill && sessionIndex.has(sessionId) && published(messageFile(sessionId), (message) =>
          message.role === 'assistant' && message.deliverables?.some(({ path: deliveredPath }) =>
            deliveredPath === spill || deliveredPath === rawPath,
          ) === true,
        );
        if (!spill || !allowed) return fail(404, '文件不存在');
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
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_DOWNLOAD_BYTES) return fail(404, '文件不存在或超出下载上限');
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
    try {
      const cursor = position(req.query?.cursor);
      const allowed = cursor !== undefined && sessionIndex.has(sessionId) && published(messageFile(sessionId),
        (message) => message.audios?.includes(expectedUrl) === true, cursor);
      if (!allowed) return fail(404);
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
    const effectiveMockAdmin = isMockAdmin();
    const senderId = effectiveMockAdmin ? mockUserId : 'web-guest';
    const sessionId = body.sessionId;
    if (typeof sessionId !== 'string' || !/^(?:private|group):[A-Za-z0-9_.@-]{1,128}$/.test(sessionId) || !sessionId.startsWith(`${chatType}:`)) {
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
      return { ok: false, sessionId, message: savedMessage, replies: visibleMessages(turn.replies), error };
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
      return { ok: true, sessionId, message: userMessage, replies: visibleMessages(turn.replies) };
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
    disposed = true;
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
    if (!metaDirty) return;
    try {
      saveMeta();
    } catch {
      // 卸载时忽略
    }
  });
}
