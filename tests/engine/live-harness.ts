import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { Context } from '../../src/contracts.ts';
import type {
  ChatRequest,
  ChatResult,
  EmbedProfile,
  LlmService,
  LlmTranscribeRequest,
  LlmTranscribeResult,
  PlatformAdapter,
  ReplyContent,
  ResolvedForwardNode,
  ResolvedReplyMessage,
  UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as approvalPlugin from '../../src/plugins/approval/index.ts';
import * as authPlugin from '../../src/plugins/auth.ts';
import * as lifecyclePlugin from '../../src/plugins/lifecycle.ts';
import * as loggingPlugin from '../../src/plugins/logging/index.ts';
import * as storageSqlitePlugin from '../../src/plugins/storage-sqlite/index.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as governancePlugin from '../../src/plugins/governance/index.ts';
import type { TurnRunnerConfig } from '../../src/engine/turn-runner.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { installLongTermProvider } from '../../src/plugins/memory-system.ts';
import { initLedgerSchema } from '../../src/ledger/schema.ts';
import { createWorkingMemoryAssembler } from '../../src/ledger/working-memory.ts';
import { createRecentHistoryService } from '../../src/ledger/recent-history.ts';
import { startAccessLifecycle } from '../../src/ledger/access-lifecycle.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { queryEmbeddingForRecall } from '../../src/engine/recall-embedding.ts';
import { ensureVectorIndex } from '../../src/ledger/indexes.ts';
import { startEmbeddingBackfill, type EmbeddingBackfill } from '../../src/ledger/embedding-backfill.ts';
import { createPlatformManager } from '../../src/runtime/platform-manager.ts';
import { createMediaVault } from '../../src/runtime/media-vault.ts';
import { installMemeSharing } from '../../src/runtime/meme-sharing.ts';
import { createAsrEnricher, createInboundEnricher } from '../../src/runtime/media-ingest.ts';
import { createExplicitStateGraph } from '../../src/engine/graph.ts';
import { createActorScheduler } from '../../src/engine/actor.ts';
import { installConversationBoundary } from '../../src/engine/conversation-boundary.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { createBuiltinToolRegistry } from '../../src/engine/builtin-tools.ts';
import { createTurnRunner, type TurnRunner } from '../../src/engine/turn-runner.ts';
import { createIngress, type Ingress } from '../../src/engine/ingress.ts';
import { registerPersonaSlash } from '../../src/engine/persona-command.ts';
import { registerMemoryCommand } from '../../src/engine/memory-command.ts';
import { createWebChatPlatformAdapter } from '../../plugins/ext-webchat/index.ts';

/**
 * 活体闭环测试台：真实装配 storage/账本/平台/媒体/actor/8 节点 runner/ingress，
 * 只把 LLM 与网络换成可控替身（不打真实模型、不写真实 data/）。
 */

export interface DeliveredMessage {
  adapterId: string;
  scopeKey: string;
  content: ReplyContent | { text?: string; images?: string[]; segments?: readonly string[] };
}

export interface FakeLlm {
  calls: ChatRequest[];
  transcribeCalls: LlmTranscribeRequest[];
  controller: {
    reply: string;
    failChat: boolean;
    failNext: boolean;
    visionReply: string;
    transcriptReply: string;
    failTranscribe: boolean;
    asrUnconfigured: boolean;
    /** 让 `embed()` 抛错：验证主链召回安全降级纯 FTS。 */
    failEmbed: boolean;
    /**
     * 脚本化工具调用队列：每轮 chat 从队首取一组 toolCalls 返回（空数组=不调用更工具）。
     * 仅用于 `task === 'chat'`，vision/distill 走同一 service 但不受影响。
     */
    toolCallsQueue: Array<Array<{ id: string; name: string; args: Record<string, unknown> }>>;
  };
  service: LlmService;
}

export function createFakeLlm(overrides: Partial<FakeLlm['controller']> = {}): FakeLlm {
  const calls: ChatRequest[] = [];
  const transcribeCalls: LlmTranscribeRequest[] = [];
  const controller: FakeLlm['controller'] = {
    reply: '收到啦',
    failChat: false,
    failNext: false,
    visionReply: '{"caption":"一只橘猫","moodTags":["可爱"]}',
    transcriptReply: '明天下午三点开会',
    failTranscribe: false,
    asrUnconfigured: false,
    failEmbed: false,
    toolCallsQueue: [],
    ...overrides,
  };
  const profile: EmbedProfile = {
    id: 'fake-embed',
    modality: 'text',
    modelUid: 'fake/embed',
    dim: 4,
    mrl: false,
    hotDim: 4,
    coldDim: 4,
    coldType: 'float',
    queryPrefix: '',
    docPrefix: '',
    maxTokens: 512,
  };
  const service: LlmService = {
    async chat(req: ChatRequest): Promise<ChatResult> {
      calls.push(req);
      if (controller.failChat) throw new Error('upstream 500');
      if (controller.failNext) {
        controller.failNext = false;
        throw new Error('upstream 500 once');
      }
      const scripted = req.task === 'chat' ? controller.toolCallsQueue.shift() : undefined;
      if (scripted && scripted.length > 0) {
        return {
          text: '',
          toolCalls: scripted,
          usage: {
            modelUid: 'fake/chat',
            task: req.task,
            sessionId: req.sessionId,
            promptTokens: 100,
            cachedTokens: 40,
            completionTokens: 10,
            latencyMs: 1,
          },
        };
      }
      return {
        text: req.task === 'vision' ? controller.visionReply : controller.reply,
        usage: {
          modelUid: 'fake/chat',
          task: req.task,
          sessionId: req.sessionId,
          promptTokens: 100,
          cachedTokens: 40,
          completionTokens: 10,
          latencyMs: 1,
        },
      };
    },
    resolveModelInfo(_task, model) {
      return {
        uid: model ?? 'fake/chat',
        contextWindow: 128_000,
        maxTokens: 2048,
        capabilities: {
          vision: true,
          tools: true,
          jsonMode: true,
          reasoning: false,
          embedding: false,
        },
      };
    },
    async judge() {
      return {};
    },
    async embed(req) {
      if (controller.failEmbed) throw new Error('embedding gateway 503');
      return { vectors: req.texts.map(() => new Float32Array([1, 0, 0, 0])), profile };
    },
    embedProfile(modality) {
      return modality === undefined || modality === 'text' ? profile : undefined;
    },
    async transcribe(req: LlmTranscribeRequest): Promise<LlmTranscribeResult> {
      transcribeCalls.push(req);
      if (controller.asrUnconfigured) {
        throw Object.assign(new Error('ASR 未配置'), {
          code: 'ERR_LLM_ASR_NOT_CONFIGURED',
          name: 'AsrNotConfiguredError',
        });
      }
      if (controller.failTranscribe) throw new Error('asr upstream 500');
      return { text: controller.transcriptReply, model: req.model ?? 'fake/asr' };
    },
  };
  return { calls, transcribeCalls, controller, service };
}

export interface ReferenceFixture {
  replies?: Record<string, ResolvedReplyMessage>;
  forwards?: Record<string, readonly ResolvedForwardNode[]>;
  failReply?: boolean;
  failForward?: boolean;
  delayMs?: number;
}

export interface ReferenceCalls {
  reply: number;
  forward: number;
}

export interface LiveHarnessOptions {
  blockedWords?: readonly string[];
  references?: ReferenceFixture;
  llm?: FakeLlm;
  /** 注册可控 vision 富化器（返回固定 caption，不依赖网络/模型）。 */
  visionEnricher?: (asset: { sha256: string }) => Promise<{ caption: string; moodTags?: readonly string[] }>;
  /** 覆盖 ASR 富化器；缺省注册真实 createAsrEnricher（底层用 FakeLlm.transcribe）。 */
  asrEnricher?: (
    asset: { sha256: string },
    data: Uint8Array,
  ) => Promise<{ transcript: string; enrichedText?: string }>;
  /** 入站媒体下载替身：默认返回 1×1 PNG 字节。 */
  fetchImpl?: typeof fetch;
  /** 建立 vec0 表并启动回填（场景 5）。 */
  vector?: boolean;
  /** 覆盖真实治理插件配置（未指定时不限制无关测试的流量）。 */
  governance?: { strangerMaxRepliesPerDay?: number; defaultRateLimitPerMin?: number };
  /** 覆盖 TurnRunner 配置（如 recallEmbedTimeoutMs / scope 级限流）。 */
  runnerConfig?: TurnRunnerConfig;
  /** 模拟内核每轮回读流水线配置快照；用于验证保存后热生效。 */
  runnerGetConfig?: () => TurnRunnerConfig;
  timezone?: () => string | undefined;
  /** Actor 防抖窗；默认 0 以便单测立即执行，P3.4 合并场景可显式调大。 */
  actorDebounceMs?: number;
  /** 是否预注册 WebChat 平台适配器（加载真实 ext-webchat 插件时应置 false，避免重复注册）。 */
  registerWebchatAdapter?: boolean;
  admins?: readonly (string | { platform: string; uid: string })[];
}

export interface LiveHarness {
  ctx: Context;
  db: Database.Database;
  platform: ReturnType<typeof createPlatformManager>;
  media: ReturnType<typeof createMediaVault>;
  runner: TurnRunner;
  ingress: Ingress;
  llm: FakeLlm;
  delivered: DeliveredMessage[];
  /** 真实 WebChat PlatformAdapter 的 SSE 输出（证明回包走 deliver 回到会话流）。 */
  webEvents: Array<{ sessionId: string; event: string; data: unknown }>;
  backfill?: EmbeddingBackfill;
  access: ReturnType<typeof startAccessLifecycle>;
  referenceCalls: ReferenceCalls;
  root: string;
  send(event: UnifiedMessageEvent): Promise<void>;
  /** 轮询直到条件成立（默认 2s 超时）。 */
  waitFor(check: () => boolean, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const WAV_BYTES = Uint8Array.from([
  ...Array.from(new TextEncoder().encode('RIFF')),
  0x24, 0x00, 0x00, 0x00,
  ...Array.from(new TextEncoder().encode('WAVEfmt ')),
  0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
  0x40, 0x1f, 0x00, 0x00, 0x80, 0x3e, 0x00, 0x00,
  0x02, 0x00, 0x10, 0x00,
  ...Array.from(new TextEncoder().encode('data')),
  0x00, 0x00, 0x00, 0x00,
]);
const SILK_BYTES = Uint8Array.from([...Array.from(new TextEncoder().encode('#!SILK_V3')), 1, 2, 3, 4]);

export async function createLiveHarness(options: LiveHarnessOptions = {}): Promise<LiveHarness> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-live-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'admins.json'), JSON.stringify((options.admins ?? []).map((entry) => (
    typeof entry === 'string' ? { platform: 'onebot', uid: entry } : entry
  ))));

  const ctx = new Context();
  await ctx.plugin(lifecyclePlugin, { dataDir, safeMode: false, registerSignalHandlers: false });
  await ctx.plugin(loggingPlugin, { dataDir });
  await ctx.plugin(approvalPlugin, {});
  await ctx.plugin(authPlugin, { adminsPath: path.join(dataDir, 'admins.json') });
  await ctx.plugin(storageSqlitePlugin, { dataDir });
  const storage = ctx.get('storage');
  if (!storage) throw new Error('storage plugin not ready');
  const db = storage.db;
  initLedgerSchema(db);
  installConversationBoundary(ctx);

  const llm = options.llm ?? createFakeLlm();
  ctx.provide('llm', llm.service);

  const delivered: DeliveredMessage[] = [];
  const referenceCalls: ReferenceCalls = { reply: 0, forward: 0 };
  const references = options.references;
  const platform = createPlatformManager();
  ctx.provide('platform', platform);
  const fakeAdapter = (id: string, network: string): PlatformAdapter => ({
    id,
    network,
    capabilities: {
      streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true, actions: [],
    },
    async send(target, content) {
      delivered.push({ adapterId: id, scopeKey: target.scopeKey, content: content as DeliveredMessage['content'] });
    },
    async resolveReplyMessage(messageId) {
      referenceCalls.reply += 1;
      if (references?.delayMs) await new Promise((resolve) => setTimeout(resolve, references.delayMs));
      if (references?.failReply) throw new Error('get_msg timeout');
      return references?.replies?.[messageId];
    },
    async resolveForwardMessage(forwardId) {
      referenceCalls.forward += 1;
      if (references?.delayMs) await new Promise((resolve) => setTimeout(resolve, references.delayMs));
      if (references?.failForward) throw new Error('get_forward_msg expired');
      return references?.forwards?.[forwardId];
    },
  });
  platform.registerAdapter(fakeAdapter('onebot', 'qq'));
  const webEvents: LiveHarness['webEvents'] = [];
  if (options.registerWebchatAdapter !== false) {
    let webAtomSeq = 0;
    platform.registerAdapter(createWebChatPlatformAdapter({
      persistReply: (sessionId, payload) => {
        webAtomSeq += 1;
        return {
          role: 'assistant',
          atomId: payload.atomId ?? `web-atom-${webAtomSeq}`,
          text: payload.text,
          ...(payload.images?.length ? { images: payload.images } : {}),
          ...(payload.files?.length ? { files: payload.files } : {}),
          ...(payload.deliverables?.length ? { deliverables: payload.deliverables } : {}),
          ts: payload.ts ?? new Date().toISOString(),
        };
      },
      publish: (sessionId, message) => {
        for (const deliverable of message.deliverables ?? []) {
          webEvents.push({ sessionId, event: 'deliverable', data: { deliverable } });
        }
        webEvents.push({ sessionId, event: 'reply', data: message });
        webEvents.push({
          sessionId,
          event: 'message_saved',
          data: { atomId: message.atomId, role: message.role, ts: message.ts },
        });
      },
      publishDelta: (sessionId, text) => webEvents.push({ sessionId, event: 'delta', data: { text } }),
    }));
  }

  const cognitive = createCognitiveLedger(db, () => ctx.get('longTermMemory')?.mode ?? 'off');
  ctx.provide('cognitive', cognitive);
  ctx.provide('sessionAccess', cognitive);
  installLongTermProvider(ctx, db, 'full');
  installMemeSharing(ctx.storage);
  const media = createMediaVault({ db, dataDir, privacy: cognitive.privacy });
  ctx.provide('media', media);
  if (options.visionEnricher) {
    const vision = options.visionEnricher;
    media.registerEnricher('vision', async (input) => vision({ sha256: input.asset.sha256 }));
  }
  if (options.asrEnricher) {
    const asr = options.asrEnricher;
    media.registerEnricher('asr', async (input) => asr({ sha256: input.asset.sha256 }, input.data));
  } else {
    media.registerEnricher('asr', createAsrEnricher(() => llm.service));
  }
  const recentHistory = createRecentHistoryService(db);
  ctx.provide('recentHistory', recentHistory);
  const workingMemory = createWorkingMemoryAssembler(db, { recentHistory, getLongTerm: () => ctx.get('longTermMemory') });
  const access = startAccessLifecycle({ db });
  const recall = { ...createRecallService(db), recordAutoAccess: access.record, queryEmbedding: (text: string, signal: AbortSignal, timeoutMs?: number) => queryEmbeddingForRecall({ llm: llm.service, db, text, signal, timeoutMs, log: { warn: (message, detail) => console.warn(message, detail) } }) };
  ctx.provide('workingMemory', workingMemory);
  ctx.provide('recall', recall);
  const graph = createExplicitStateGraph();
  ctx.provide('graph', graph);
  const actor = createActorScheduler({ debounceMs: options.actorDebounceMs ?? 0 });
  ctx.provide('actor', actor);
  const effects = createEffectDispatcher({ db, platform, personas: cognitive.personas });
  const tools = createBuiltinToolRegistry({
    personas: cognitive.personas,
    db, privacy: cognitive.privacy, recall, media, platform, onMemoryAccess: access.record,
    auth: ctx.get('auth'), approval: ctx.get('approval'),
  });

  await ctx.plugin(pipelinePlugin, options.blockedWords ? { blockedWords: [...options.blockedWords] } : {});
  for (const spec of tools.tools) {
    ctx.pipeline.registerTool({
      ...spec,
      async execute(args, call) {
        const outcome = await tools.execute(spec.name, (args ?? {}) as Record<string, unknown>, {
          ...(call.event ? { event: call.event } : {}),
          signal: call.signal,
        });
        if (!outcome.ok) throw new Error(outcome.reason ?? '工具执行失败');
        return outcome.content ?? '';
      },
    });
  }
  registerPersonaSlash(ctx, cognitive.personas);
  registerMemoryCommand(ctx);

  await ctx.plugin(governancePlugin, {
    dataDir,
    defaultRateLimitPerMin: options.governance ? 12 : 0,
    strangerMaxRepliesPerDay: options.governance ? 5 : 0,
    strangerNotifyAdmins: false,
    ...options.governance,
  });

  const fetchImpl = options.fetchImpl ?? ((async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input.url ?? '');
    if (/\.silk(?:\?|$)/i.test(url)) {
      return new Response(SILK_BYTES, {
        status: 200,
        headers: { 'content-type': 'audio/silk', 'content-length': String(SILK_BYTES.byteLength) },
      });
    }
    if (/\.wav(?:\?|$)/i.test(url) || url.includes('voice')) {
      return new Response(WAV_BYTES, {
        status: 200,
        headers: { 'content-type': 'audio/wav', 'content-length': String(WAV_BYTES.byteLength) },
      });
    }
    return new Response(PNG_BYTES, {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': String(PNG_BYTES.byteLength) },
    });
  }) as unknown as typeof fetch);

  const runner = createTurnRunner({
    ctx, db, graph, actor, effects, platform, media,
    pipeline: ctx.pipeline,
    governance: ctx.governance,
    llm: llm.service,
    timezone: options.timezone,
    enricher: createInboundEnricher({ media, fetchImpl, timeoutMs: 2000 }),
    ...(options.runnerConfig ? { config: options.runnerConfig } : {}),
    ...(options.runnerGetConfig ? { getConfig: options.runnerGetConfig } : {}),
  });
  const ingress = createIngress({
    ctx, platform, pipeline: ctx.pipeline, runner,
  });
  ctx.provide('ingress', ingress);
  platform.onInbound((message) => ingress.deliver(message));
  platform.onNotice((notice) => { cognitive.privacy.handleNotice(notice); });

  let backfill: EmbeddingBackfill | undefined;
  if (options.vector) {
    sqliteVec.load(db);
    ensureVectorIndex({ db, dimension: 4, modelId: 'fake/embed' });
    backfill = startEmbeddingBackfill({
      db,
      embed: async (texts) => (await llm.service.embed({ texts, kind: 'document' })).vectors,
      intervalMs: 60_000,
    });
  }

  return {
    ctx, db, platform, media, runner, ingress, llm, delivered, webEvents, referenceCalls, root, access,
    ...(backfill ? { backfill } : {}),
    async send(event) {
      await ingress.submit(event);
    },
    async waitFor(check, timeoutMs = 3000) {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        if (check()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('waitFor timeout');
    },
    async close() {
      backfill?.stop();
      await runner.shutdown();
      access.stop();
      await ctx.root.fiber.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** 标准 OneBot 群消息事件（可覆写任意字段）。 */
export function groupEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'group:100',
    groupId: '100',
    messageId: `m-${Math.random().toString(36).slice(2, 10)}`,
    senderId: 'u1',
    senderName: 'Alice',
    isAtBot: true,
    isReplyToBot: false,
    text: '在吗',
    reply: async () => {},
    ...overrides,
  };
}

export function privateEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'private',
    sessionId: 'private:u1',
    messageId: `m-${Math.random().toString(36).slice(2, 10)}`,
    senderId: 'u1',
    senderName: 'Alice',
    isAtBot: true,
    isReplyToBot: false,
    text: '你好',
    reply: async () => {},
    ...overrides,
  };
}

export function webchatEvent(overrides: Partial<UnifiedMessageEvent> = {}): UnifiedMessageEvent {
  return {
    platform: 'webchat',
    chatType: 'private',
    sessionId: 'private:web-guest',
    senderId: 'web-guest',
    senderName: 'WebGuest',
    isAtBot: true,
    isReplyToBot: false,
    text: '网页测试',
    skipMemory: false,
    synthetic: true,
    reply: async () => {},
    ...overrides,
  };
}

export function atomRows(db: Database.Database, scopeKey?: string): Array<{ id: string; kind: string; content: string }> {
  const rows = scopeKey
    ? db.prepare('SELECT id, kind, content FROM atoms WHERE scope_key = ? ORDER BY seq').all(scopeKey)
    : db.prepare('SELECT id, kind, content FROM atoms ORDER BY seq').all();
  return rows as Array<{ id: string; kind: string; content: string }>;
}

export function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name));
}

export function countRows(db: Database.Database, table: string): number {
  if (!tableExists(db, table)) return 0;
  return Number((db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c);
}
