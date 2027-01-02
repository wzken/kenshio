import path from 'node:path';
import { routeObserver } from '../../engine/turn-route.ts';
import { checkRouterInputs, readModelFiles, storePaths, validCatalog } from './models/store.ts';
import { registerModelApi } from './webui-routes.ts';
export { MODEL_API_ROUTES as studioRoutes } from './webui-routes.ts';
import {
  Context,
  Service,
  pluginLogger,
  writeJsonAtomic,
  type ChatRequest,
  type ChatResult,
  type ContentPart,
  type EmbedProfile,
  type EmbedRequest,
  type EmbedResult,
  type JudgeAnswer,
  type JudgeRequest,
  type LlmService,
  type LlmTranscribeRequest,
  type LlmTranscribeResult,
  type ModelInfo,
  type PluginConfigSchema,
  type PluginLogger,
} from '../../contracts.ts';
import {
  inferModelCatalogEntry,
  ModelStoreError,
  mergeModelCallParams,
  splitModelUid,
  type EndpointConfig,
  type EndpointsFileConfig,
  type ModelCapabilities,
  type ModelCatalogEntry,
  type ModelOverrideEntry,
  type ModelQuirks,
  type RoleRouteConfig,
} from './catalog.ts';
import {
  DEFAULT_EMBED_TIMEOUT_MS,
  resolveEmbedProfile,
  runEmbedRequest,
  type BuiltinEmbedderProvider,
} from './embed.ts';
import { createChatPriorityGate } from './priority-gate.ts';
import { RouteHealth, type Candidate } from './health.ts';
import { isDecisionModel, callDecisionModel } from './decisions-driver.ts';
import { buildJudgePrompt, parseJudgeResponse } from './judge.ts';
import { discoverFromSource } from './models/discovery.ts';
import { LLM_ERROR_CODES, LlmRequestError } from './openai-driver.ts';
import { DEFAULT_ASR_TIMEOUT_MS, transcribeWithFallback } from './asr.ts';
import {
  classifyLlmError,
  executeCandidateWithHealing,
  readFileSignature,
  resolveRoleCandidates,
  type RetryBudget,
} from './routing.ts';
import { DEFAULT_MAX_IMAGE_BYTES, type ImageResizerFn } from './sanitize.ts';
import { configureSystemProxy, systemProxyFetch } from '../../runtime/proxy.ts';

export const name = 'llm-router';
export const inject: string[] = [];

export const schema: PluginConfigSchema = {
  title: '多协议模型路由器',
  fields: {
    retryCount: {
      type: 'number',
      label: '网络/限流/5xx 重试次数',
      default: 2,
      slider: { min: 0, max: 5, step: 1 },
    },
    retryBaseDelayMs: {
      type: 'number',
      label: '重试基础退避（毫秒）',
      default: 300,
      slider: { min: 0, max: 10_000, step: 100 },
      advanced: true,
    },
    maxImageEdge: {
      type: 'number',
      label: '输入图片最大边长（像素）',
      default: 1280,
      slider: { min: 256, max: 4096, step: 64 },
    },
    maxImageBytes: {
      type: 'number',
      label: '输入图片字节上限',
      default: DEFAULT_MAX_IMAGE_BYTES,
      slider: { min: 64 * 1024, max: 50 * 1024 * 1024, step: 64 * 1024 },
      advanced: true,
    },
    allowedImageDirs: {
      type: 'string[]',
      label: '允许读取的图片目录',
      default: [],
      advanced: true,
      help: '留空时使用 data/media/blobs、data/media-cache 与 data/cache。',
    },
    embedTimeoutMs: {
      type: 'number',
      label: 'Embedding 请求超时（毫秒，0 = 不限）',
      default: 30_000,
      slider: { min: 0, max: 120_000, step: 1_000 },
    },
    asrTimeoutMs: {
      type: 'number',
      label: 'ASR 语音转写超时（毫秒）',
      default: 60_000,
      slider: { min: 1_000, max: 300_000, step: 1_000 },
    },
    imageCaption: {
      type: 'boolean',
      label: '非视觉模型识图回退',
      default: false,
      advanced: true,
      help: '目标模型不支持图片输入时，先调用视觉模型生成中文描述，再继续原请求。',
    },
    defaultImageCaptionProviderId: {
      type: 'string',
      label: '识图回退模型 UID（留空使用视觉角色路由）',
      default: '',
      advanced: true,
    },
    imageCaptionPrompt: {
      type: 'textarea',
      label: '识图提示词',
      default: 'Please describe the image using Chinese.',
      advanced: true,
    },
  },
};

/** 未为当前任务配置任何可用模型时的错误码：上层据此给配置引导，而不是"服务不可用"。 */
export const NO_MODEL_CONFIGURED_CODE = 'ERR_LLM_NO_MODEL_CONFIGURED';

/**
 * 没有可用模型 ≠ 上游故障：前者需要引导用户去控制台配端点/指定「主力对话」，
 * 后者才是超时/断连。跨模块用 `instanceof` 或 `code === NO_MODEL_CONFIGURED_CODE` 判定。
 */
export class NoModelConfiguredError extends Error {
  readonly code = NO_MODEL_CONFIGURED_CODE;
  readonly task: string;

  constructor(task: string) {
    super(`No model configured for task "${task}"`);
    this.name = 'NoModelConfiguredError';
    this.task = task;
  }
}

export interface LlmRouterConfig {
  dataDir?: string;
  retryCount?: number;
  retryBaseDelayMs?: number;
  /** 每次 embedding attempt 的应用层超时（毫秒，0 = 不限）。默认 30s。 */
  embedTimeoutMs?: number;
  /** 语音转写请求的应用层超时；默认 60s。 */
  asrTimeoutMs?: number;
  maxImageEdge?: number;
  maxImageBytes?: number;
  allowedImageDirs?: string[];
  imageCaption?: boolean;
  defaultImageCaptionProviderId?: string;
  imageCaptionPrompt?: string;
  httpProxy?: string;
  noProxy?: string[];
  endpointsConfig?: EndpointsFileConfig;
  catalog?: Record<string, ModelCatalogEntry>;
  fetchImpl?: typeof fetch;
  imageResizer?: ImageResizerFn;
}

export class LlmRouterService extends Service implements LlmService {
  private readonly ownerCtx: Context;
  private readonly runWithPriority = createChatPriorityGate();
  private readonly health = new RouteHealth();
  private readonly log: PluginLogger;
  private readonly dataDir?: string;
  private retryCount = 2;
  private retryBaseDelayMs = 300;
  private embedTimeoutMs = DEFAULT_EMBED_TIMEOUT_MS;
  private asrTimeoutMs = DEFAULT_ASR_TIMEOUT_MS;
  private maxImageEdge = 1280;
  private maxImageBytes = DEFAULT_MAX_IMAGE_BYTES;
  private allowedImageDirs: string[] = [];
  private imageCaption = false;
  private defaultImageCaptionProviderId = '';
  private imageCaptionPrompt = 'Please describe the image using Chinese.';
  private readonly fetchImpl: typeof fetch;
  private readonly imageResizer?: ImageResizerFn;
  private readonly useDiskEndpoints: boolean;
  private readonly useDiskCatalog: boolean;

  private endpointsConfig: EndpointsFileConfig;
  /**
   * 运行期目录视图：磁盘 catalog 的快照 + 本次运行期 L3 自愈/探测结果。
   * 写回时必须与磁盘最新内容合并，避免覆盖 Studio 的并发编辑。
   */
  private catalog: Record<string, ModelCatalogEntry>;
  private endpointsSig = 'missing';
  private catalogSig = 'missing';
  private readonly builtinEmbedders = new Map<'text' | 'vision', BuiltinEmbedderProvider>();

  constructor(ctx: Context, config: LlmRouterConfig) {
    super(ctx, 'llm');
    this.ownerCtx = ctx;
    this.log = pluginLogger(ctx, 'llm-router');
    this.dataDir = config.dataDir;
    this.allowedImageDirs =
      config.allowedImageDirs ??
      (this.dataDir
        ? [
            path.join(this.dataDir, 'media', 'blobs'),
            path.join(this.dataDir, 'media-cache'),
            path.join(this.dataDir, 'cache'),
          ]
        : []);
    this.fetchImpl = config.fetchImpl ?? systemProxyFetch;
    this.imageResizer = config.imageResizer;
    const injected = (config as Record<string, unknown>).__systemSettings;
    const systemSettings = injected && typeof injected === 'object' && !Array.isArray(injected)
      ? injected as Record<string, unknown>
      : {};
    configureSystemProxy({
      ...(typeof config.httpProxy === 'string'
        ? { httpProxy: config.httpProxy }
        : typeof systemSettings.httpProxy === 'string' ? { httpProxy: systemSettings.httpProxy } : {}),
      ...(Array.isArray(config.noProxy)
        ? { noProxy: config.noProxy }
        : Array.isArray(systemSettings.noProxy) ? { noProxy: systemSettings.noProxy as string[] } : {}),
    });
    this.useDiskEndpoints = !config.endpointsConfig && Boolean(this.dataDir);
    this.useDiskCatalog = !config.catalog && Boolean(this.dataDir);

    checkRouterInputs(config.endpointsConfig, config.catalog);
    this.endpointsConfig = config.endpointsConfig ?? { endpoints: [] };
    this.catalog = config.catalog ?? {};
    this.reloadConfig();

    this.updateConfig(config as Record<string, unknown>);
  }

  updateConfig(config: Record<string, unknown>): void {
    if ('overrides' in config) throw new Error('Model overrides belong in endpointsConfig.overrides');
    const captionUid = config.defaultImageCaptionProviderId;
    if (captionUid !== undefined && (typeof captionUid !== 'string' || (captionUid.trim() && !splitModelUid(captionUid.trim())))) {
      throw new Error('defaultImageCaptionProviderId must be a model UID (endpointId/modelId)');
    }
    const integer = (value: unknown, fallback: number, min: number, max: number): number => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback;
    };
    this.retryCount = integer(config.retryCount, this.retryCount, 0, 20);
    this.retryBaseDelayMs = integer(config.retryBaseDelayMs, this.retryBaseDelayMs, 0, 60_000);
    this.embedTimeoutMs = integer(config.embedTimeoutMs, this.embedTimeoutMs, 0, 600_000);
    this.asrTimeoutMs = integer(config.asrTimeoutMs, this.asrTimeoutMs, 1_000, 300_000);
    this.maxImageEdge = integer(config.maxImageEdge, this.maxImageEdge, 64, 16_384);
    this.maxImageBytes = integer(config.maxImageBytes, this.maxImageBytes, 1, 100 * 1024 * 1024);
    if (Array.isArray(config.allowedImageDirs)) {
      const configured = config.allowedImageDirs
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => path.resolve(item.trim()));
      this.allowedImageDirs = configured.length > 0
        ? configured
        : (this.dataDir
            ? [
                path.join(this.dataDir, 'media', 'blobs'),
                path.join(this.dataDir, 'media-cache'),
                path.join(this.dataDir, 'cache'),
              ]
            : []);
    }
    if (typeof config.imageCaption === 'boolean') this.imageCaption = config.imageCaption;
    if (typeof config.defaultImageCaptionProviderId === 'string') {
      this.defaultImageCaptionProviderId = config.defaultImageCaptionProviderId.trim();
    }
    if (typeof config.imageCaptionPrompt === 'string' && config.imageCaptionPrompt.trim()) {
      this.imageCaptionPrompt = config.imageCaptionPrompt.trim();
    }
    if (Object.prototype.hasOwnProperty.call(config, 'httpProxy')
      || Object.prototype.hasOwnProperty.call(config, 'noProxy')) {
      configureSystemProxy({
        ...(typeof config.httpProxy === 'string' ? { httpProxy: config.httpProxy } : {}),
        ...(Array.isArray(config.noProxy) ? { noProxy: config.noProxy as string[] } : {}),
      });
    }
  }

  reloadConfig(): void {
    this.syncConfigFromDisk(true);
  }

  private syncConfigFromDisk(force = false): void {
    if (!this.dataDir || (!this.useDiskEndpoints && !this.useDiskCatalog)) return;
    const paths = storePaths(this.dataDir);
    const endpointsSig = readFileSignature(paths['endpoints.json']);
    const catalogSig = readFileSignature(paths['model-catalog.json']);
    if (!force && endpointsSig === this.endpointsSig && catalogSig === this.catalogSig) return;
    // Publish neither half of a changed configuration until both files validate.
    const { endpoints, catalog } = readModelFiles(this.dataDir);
    if (this.useDiskEndpoints && (force || endpointsSig !== this.endpointsSig)) {
      this.endpointsConfig = endpoints;
    }
    if (this.useDiskCatalog && (force || catalogSig !== this.catalogSig)) this.catalog = catalog;
    this.endpointsSig = endpointsSig;
    this.catalogSig = catalogSig;
  }

  async refreshEndpointCatalog(endpointId: string, signal?: AbortSignal): Promise<ModelCatalogEntry[]> {
    this.syncConfigFromDisk();
    const endpoint = this.findEndpoint(endpointId);
    if (!endpoint) throw new Error(`Endpoint "${endpointId}" not found`);
    const discovered = await discoverFromSource(endpoint, { fetchImpl: this.fetchImpl, signal });
    const ignored = new Set(this.endpointsConfig.ignoredUids ?? []);
    const touched: ModelCatalogEntry[] = [];
    for (const entry of discovered) {
      if (ignored.has(entry.uid)) continue;
      const existing = this.catalog[entry.uid];
      if (existing?.manual === true) continue;
      const merged: ModelCatalogEntry = {
        ...entry,
        contextWindow: entry.contextWindow ?? existing?.contextWindow,
        maxOutputTokens: entry.maxOutputTokens ?? existing?.maxOutputTokens,
        supportedParameters: entry.supportedParameters ?? existing?.supportedParameters,
        reasoningLevels: entry.reasoningLevels ?? existing?.reasoningLevels,
        modalities: entry.modalities ?? existing?.modalities,
        quirks: { ...entry.quirks, ...(existing?.quirks ?? {}) },
        defaultParams: existing?.defaultParams ?? entry.defaultParams,
      };
      this.catalog[entry.uid] = merged;
      touched.push(merged);
    }
    this.persistCatalog(touched);
    return discovered;
  }

  /**
   * 把本次运行期产生的目录变更合并写回 `model-catalog.json`。
   *
   * 探测期间用户可能添加、删除或重命名模型。重新校验两份配置，以磁盘目录为底，
   * 只合并本次变更，保留手动条目并排除用户已忽略的模型。
   */
  private persistCatalog(entries: ModelCatalogEntry[]): void {
    if (!this.dataDir) return;
    const catalogPath = path.join(this.dataDir, 'model-catalog.json');
    try {
      const disk = readModelFiles(this.dataDir);
      const next: Record<string, ModelCatalogEntry> = disk.catalog;
      const ignored = new Set((this.useDiskEndpoints ? disk.endpoints : this.endpointsConfig).ignoredUids ?? []);
      for (const uid of ignored) {
        const entry = next[uid];
        if (entry && entry.manual !== true) delete next[uid];
      }
      for (const entry of entries) {
        if (!entry || !entry.uid) continue;
        if (ignored.has(entry.uid)) continue;
        const onDisk = next[entry.uid];
        if (onDisk?.manual === true) continue;
        next[entry.uid] = onDisk
          ? {
              ...onDisk,
              ...entry,
              quirks: { ...(onDisk.quirks ?? {}), ...(entry.quirks ?? {}) },
              capabilities: entry.capabilities ?? onDisk.capabilities,
            }
          : entry;
      }
      if (!validCatalog(next)) throw new ModelStoreError(500, 'Invalid model-catalog.json; refusing to write');
      writeJsonAtomic(catalogPath, next);
      this.catalog = next;
      this.catalogSig = readFileSignature(catalogPath);
    } catch (err) {
      if (err instanceof ModelStoreError) throw err;
      this.log.error('failed to persist model-catalog.json', err);
    }
  }

  private findEndpoint(endpointId: string): EndpointConfig | undefined {
    return this.endpointsConfig.endpoints.find(
      (ep) => ep.id === endpointId && ep.enabled !== false,
    );
  }

  private resolveChatCandidates(task: ChatRequest['task'], model?: string) {
    const { uids, roleConfig } = resolveRoleCandidates(this.endpointsConfig, task, model);
    return {
      uids: uids.filter((uid) => {
        const parts = splitModelUid(uid);
        const endpoint = parts && this.findEndpoint(parts.endpointId);
        return endpoint && endpoint.protocol !== 'builtin' && this.endpointsConfig.overrides?.[uid]?.enabled !== false;
      }),
      roleConfig,
    };
  }

  private ensureCatalogEntry(uid: string): ModelCatalogEntry {
    const existing = this.catalog[uid];
    if (existing) return existing;
    const parts = splitModelUid(uid);
    if (!parts) throw new Error(`Invalid model uid "${uid}" (expected "<endpointId>/<modelId>")`);
    const inferred = inferModelCatalogEntry(parts.endpointId, parts.modelId);
    this.catalog[uid] = inferred;
    return inferred;
  }

  private candidates(uids: readonly string[]): Candidate[] {
    return uids.map(uid => {
      const { entry, override, capabilities, quirks } = this.getEffectiveMeta(uid);
      return this.health.candidate(uid, [this.findEndpoint(entry.endpointId), override, capabilities, quirks,
        entry.defaultParams, entry.maxOutputTokens, entry.contextWindow]);
    });
  }

  private getEffectiveMeta(uid: string): {
    entry: ModelCatalogEntry;
    override?: ModelOverrideEntry;
    capabilities: ModelCapabilities;
    quirks: ModelQuirks;
  } {
    const entry = this.ensureCatalogEntry(uid);
    const override = this.endpointsConfig.overrides?.[uid];
    return {
      entry,
      override,
      capabilities: { ...entry.capabilities, ...(override?.capabilities ?? {}) },
      quirks: { ...entry.quirks, ...(override?.quirks ?? {}) },
    };
  }

  private async runChatWithFallback(
    req: ChatRequest,
    extra: { responseFormatJson?: boolean },
  ): Promise<ChatResult> {
    this.syncConfigFromDisk();
    const { uids, roleConfig } = this.resolveChatCandidates(req.task, req.model?.uid);
    const fallback = req.model?.fallbackUid?.trim();
    if (req.model?.uid && fallback && fallback !== uids[0] && this.resolveChatCandidates(req.task, fallback).uids[0] === fallback) {
      const i = uids.indexOf(fallback);
      if (i > 0) uids.splice(i, 1);
      uids.splice(uids[0] === req.model.uid ? 1 : 0, 0, fallback);
    }
    if (uids.length === 0) throw new NoModelConfiguredError(req.task);
    const trace = routeObserver(req);
    trace?.plan(uids[0]);
    const streamState = { emittedDelta: false };
    const effectiveReq: ChatRequest = req.onDelta
      ? {
          ...req,
          onDelta: (chunk) => {
            streamState.emittedDelta = true;
            req.onDelta!(chunk);
          },
        }
      : req;

    let lastError: unknown;
    const budget = { retries: this.retryCount, heals: 0 };
    for (const candidate of this.health.select(this.candidates(uids))) {
      try {
        return await this.chatCandidate(candidate, effectiveReq, roleConfig, extra, streamState, budget, false, trace);
      } catch (err) {
        lastError = err;
        if (
          classifyLlmError(err, {
            emittedDelta: streamState.emittedDelta,
            signal: req.signal,
          }).disposition === 'stop'
        ) {
          throw err;
        }
      }
    }
    throw lastError;
  }

  /** 只跑一个指定候选；judge 需要严格控制主/备顺序时直接复用。 */
  private async chatCandidate(
    { uid, health }: Candidate,
    req: ChatRequest,
    roleConfig: RoleRouteConfig | undefined,
    extra: { responseFormatJson?: boolean },
    streamState: { emittedDelta: boolean },
    budget: RetryBudget,
    skipImageCaption = false,
    trace?: ReturnType<typeof routeObserver>,
  ): Promise<ChatResult> {
    const blockText = req.systemBlocks?.map((block) => block.text).join('\n\n');
    const request: ChatRequest = blockText ? { ...req, systemPrompt: blockText } : req;
    const captionedRequest = skipImageCaption
      ? request
      : await this.captionImagesForNonVisionCandidate(uid, request, budget);
    return executeCandidateWithHealing({
      uid,
      req: captionedRequest,
      roleConfig,
      responseFormatJson: extra.responseFormatJson,
      streamState,
      budget,
      health,
      retryBaseDelayMs: this.retryBaseDelayMs,
      maxImageEdge: this.maxImageEdge,
      maxImageBytes: this.maxImageBytes,
      allowedImageDirs: this.allowedImageDirs,
      fetchImpl: this.fetchImpl,
      imageResizer: this.imageResizer,
      findEndpoint: (id) => this.findEndpoint(id),
      getEffectiveMeta: (modelUid) => this.getEffectiveMeta(modelUid),
      persistCatalog: (entries) => this.persistCatalog(entries),
      onAttempt: attempt => {
        trace?.attempt(attempt);
        this.ownerCtx.emit('llm/attempt', attempt);
      },
      onUsage: (usage) => this.ownerCtx.emit('llm/usage', usage),
    });
  }

  private hasImages(req: ChatRequest): boolean {
    return req.messages.some((message) =>
      Array.isArray(message.content) && message.content.some((part) => part.type === 'image'),
    );
  }

  /**
   * 非视觉目标模型的识图回退：先用视觉模型把图片转成文字，再执行原请求。
   * 常规失败退回 `[图片]`；取消、安全拒绝和预算耗尽不得继续发送主请求。
   */
  private async captionImagesForNonVisionCandidate(
    targetUid: string,
    req: ChatRequest,
    budget: RetryBudget,
  ): Promise<ChatRequest> {
    if (!this.imageCaption || !this.hasImages(req)) return req;
    const target = this.getEffectiveMeta(targetUid);
    if (target.capabilities.vision) return req;

    // An explicitly pinned caption provider is not permission to send images
    // elsewhere. Only the normal vision route can use its configured fallback.
    const pinned = this.defaultImageCaptionProviderId;
    const candidates = (pinned ? [pinned] : this.resolveChatCandidates('vision').uids).filter(uid => {
      const parts = splitModelUid(uid);
      const endpoint = parts && this.findEndpoint(parts.endpointId);
      if (!endpoint || endpoint.protocol === 'builtin' || this.endpointsConfig.overrides?.[uid]?.enabled === false) return false;
      const caps = this.getEffectiveMeta(uid).capabilities;
      return caps.vision && !caps.embedding && !caps.decision;
    });
    if (!candidates.length) return req;

    const messages: ChatRequest['messages'] = [];
    for (const message of req.messages) {
      if (!Array.isArray(message.content)) {
        messages.push(message);
        continue;
      }
      const content: typeof message.content = [];
      for (const part of message.content) {
        if (part.type !== 'image') {
          content.push(part);
          continue;
        }
        const caption = await this.captionOneImage(candidates, part, req, budget);
        content.push({
          type: 'text',
          text: caption ? `[图片描述] ${caption}` : '[图片]',
        });
      }
      messages.push({ ...message, content });
    }
    return { ...req, messages };
  }

  private async captionOneImage(
    candidates: readonly string[],
    image: Extract<ContentPart, { type: 'image' }>,
    { signal, attemptBudget }: ChatRequest,
    budget: RetryBudget,
  ): Promise<string> {
    // select 在所有半开名额被占用时会在首次迭代就抛错，尚未发出描述请求。
    try {
      for (const candidate of this.health.select(this.candidates(candidates))) {
        signal?.throwIfAborted();
        try {
          const result = await this.chatCandidate(candidate, {
            model: { uid: candidate.uid },
            attemptBudget,
            task: 'vision',
            sessionId: 'sys:image-caption',
            messages: [{
              role: 'user',
              content: [
                { type: 'text', text: this.imageCaptionPrompt },
                image,
              ],
            }],
            ...(signal ? { signal } : {}),
          }, undefined, {}, { emittedDelta: false }, budget, true);
          if (result.text.trim()) return result.text.trim();
        } catch (err) {
          if (classifyLlmError(err, { signal }).disposition === 'stop') throw err;
        }
      }
    } catch (err) {
      signal?.throwIfAborted();
      const { code } = classifyLlmError(err, { signal });
      if (code === 'CONTENT_FILTER' || code === 'ABORTED'
        || (err as { code?: string } | null)?.code === 'ATTEMPT_BUDGET_EXHAUSTED') throw err;
    }
    return '';
  }

  chat(req: ChatRequest): Promise<ChatResult> {
    return this.runWithPriority(req, () => this.runChatWithFallback(req, {}));
  }

  resolveModelInfo(task: ChatRequest['task'], model?: string): ModelInfo {
    this.syncConfigFromDisk();
    const { uids, roleConfig } = this.resolveChatCandidates(task, model);
    const uid = this.candidates(uids).find(item => item.health.available)?.uid ?? uids[0];
    if (!uid) throw new NoModelConfiguredError(task);
    const meta = this.getEffectiveMeta(uid);
    const params = mergeModelCallParams(
      meta.entry.defaultParams,
      roleConfig?.params,
      meta.override?.defaultParams,
      undefined,
      meta.entry.maxOutputTokens,
    );
    return {
      uid,
      ...(typeof meta.entry.contextWindow === 'number'
        ? { contextWindow: meta.entry.contextWindow }
        : {}),
      ...(typeof params.maxTokens === 'number' ? { maxTokens: params.maxTokens } : {}),
      capabilities: { ...meta.capabilities },
    };
  }

  judge(req: JudgeRequest): Promise<Record<string, JudgeAnswer>> {
    return this.runWithPriority(req, () => this.runJudge(req));
  }

  private async runJudge(req: JudgeRequest): Promise<Record<string, JudgeAnswer>> {
    this.syncConfigFromDisk();
    const { uids, roleConfig } = this.resolveChatCandidates('judge', req.model?.uid);
    if (uids.length === 0) throw new NoModelConfiguredError('judge');

    // judge 的主/备链可以混排「普通 LLM」与「决策模型」：
    // - 决策模型（Jev / gemini-decision / capabilities.decision）走 /decisions；
    // - 普通 LLM 走 judge.ts 的结构化 JSON Prompt；
    // 仅在分类允许时回退；安全拒绝、取消和预算耗尽立即终止。
    const streamState = { emittedDelta: false };
    const { systemPrompt, userPrompt } = buildJudgePrompt(req);
    let lastError: unknown;

    const budget = { retries: this.retryCount, heals: 0 };
    for (const candidate of this.health.select(this.candidates(uids))) {
      const { uid, health } = candidate;
      const parts = splitModelUid(uid);
      const endpoint = parts ? this.findEndpoint(parts.endpointId) : undefined;
      if (!parts || !endpoint) {
        lastError = new Error(`Model endpoint not found for judge candidate "${uid}"`);
        continue;
      }

      let decision = isDecisionModel(parts.modelId);
      if (!decision) {
        try {
          const meta = this.getEffectiveMeta(uid);
          decision = isDecisionModel(parts.modelId, meta.entry) || meta.capabilities.decision === true;
        } catch {
          // 目录暂不可读时保留名称启发式结果，继续走普通 LLM 分支。
        }
      }

      if (decision) {
        if (endpoint.protocol !== 'gemini' && endpoint.protocol !== 'openai') {
          lastError = new Error(`Decisions API is not supported for protocol "${endpoint.protocol}"`);
          continue;
        }
        let started = false;
        try {
          const answers = await callDecisionModel({
            endpoint,
            protocol: endpoint.protocol,
            modelId: parts.modelId,
            modelUid: uid,
            request: req,
            fetchImpl: this.fetchImpl,
            beforeFetch: () => { req.attemptBudget?.take(); started = true; },
            onUsage: (usage) => this.ownerCtx.emit('llm/usage', usage),
          });
          req.signal?.throwIfAborted();
          health.record();
          return answers;
        } catch (err) {
          lastError = err;
          req.signal?.throwIfAborted();
          const classification = classifyLlmError(err, { signal: req.signal });
          if (started) health.record(classification.code, classification.retryAfterMs);
          if (classification.disposition === 'stop') throw err;
          continue;
        }
      }

      try {
        const res = await this.chatCandidate(
          candidate,
          {
            model: { ...(req.model ?? {}), uid },
            attemptBudget: req.attemptBudget,
            task: 'judge',
            sessionId: 'sys:judge',
            systemPrompt,
            messages: [{ role: 'user', content: userPrompt }],
            signal: req.signal,
          },
          roleConfig,
          { responseFormatJson: true },
          streamState,
          budget,
        );
        try {
          return parseJudgeResponse(res.text, req.questions);
        } catch {
          throw new LlmRequestError('Judge model returned an invalid answer', {
            code: LLM_ERROR_CODES.MALFORMED_RESPONSE,
          });
        }
      } catch (err) {
        lastError = err;
        if (
          classifyLlmError(err, {
            emittedDelta: streamState.emittedDelta,
            signal: req.signal,
          }).disposition === 'stop'
        ) {
          throw err;
        }
      }
    }

    throw lastError ?? new NoModelConfiguredError('judge');
  }

  registerBuiltinEmbedder(provider: BuiltinEmbedderProvider): () => void {
    const modality = provider.profile.modality;
    this.builtinEmbedders.set(modality, provider);
    return () => {
      if (this.builtinEmbedders.get(modality) === provider) {
        this.builtinEmbedders.delete(modality);
      }
    };
  }

  setActiveEmbedProfile(
    modality: 'text' | 'vision',
    profile: EmbedProfile | null,
  ): void {
    this.endpointsConfig.embedProfiles ??= {};
    if (profile === null) {
      delete this.endpointsConfig.embedProfiles[modality];
    } else {
      this.endpointsConfig.embedProfiles[modality] = { ...profile };
    }
  }

  embedProfile(modality: 'text' | 'vision' = 'text'): EmbedProfile | undefined {
    this.syncConfigFromDisk();
    return resolveEmbedProfile(this.endpointsConfig, modality, this.builtinEmbedders.get(modality));
  }

  transcribe(req: LlmTranscribeRequest): Promise<LlmTranscribeResult> {
    this.syncConfigFromDisk();
    return transcribeWithFallback({
      request: req,
      endpointsConfig: this.endpointsConfig,
      findEndpoint: (id) => this.findEndpoint(id),
      fetchImpl: this.fetchImpl,
      retryCount: this.retryCount,
      retryBaseDelayMs: this.retryBaseDelayMs,
      defaultTimeoutMs: this.asrTimeoutMs,
    });
  }

  embed(req: EmbedRequest): Promise<EmbedResult> {
    this.syncConfigFromDisk();
    const modality = req.modality ?? 'text';
    return runEmbedRequest({
      req,
      endpointsConfig: this.endpointsConfig,
      findEndpoint: (id) => this.findEndpoint(id),
      fetchImpl: this.fetchImpl,
      builtin: this.builtinEmbedders.get(modality),
      retryCount: this.retryCount,
      retryBaseDelayMs: this.retryBaseDelayMs,
      embedTimeoutMs: this.embedTimeoutMs,
      maxImageEdge: this.maxImageEdge,
      maxImageBytes: this.maxImageBytes,
      allowedImageDirs: this.allowedImageDirs,
      imageResizer: this.imageResizer,
      log: (message, detail) => this.log.warn(message, detail),
    });
  }
}

export function apply(ctx: Context, config: LlmRouterConfig = {}): void {
  const router = new LlmRouterService(ctx, config);
  if (config.dataDir) {
    const dataDir = config.dataDir;
    void ctx.inject(['webui'], (child) => registerModelApi(child, dataDir, router));
  }
}
