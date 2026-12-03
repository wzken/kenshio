import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  Service,
  pluginLogger,
  type ChatRequest,
  type ChatResult,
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
import { discoverAnthropicModels } from './anthropic-driver.ts';
import {
  discoverOpenAiModels,
  inferModelCatalogEntry,
  mergeModelCallParams,
  migrateLegacyModelStoreFiles,
  normalizeCatalogMap,
  normalizeEndpointsFileConfig,
  readJsonSafe,
  splitModelUid,
  writeJsonAtomic,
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
import { isDecisionModel, callDecisionModel } from './decisions-driver.ts';
import { discoverGeminiModels } from './gemini-driver.ts';
import { buildJudgePrompt, parseJudgeResponse } from './judge.ts';
import { discoverOllamaModels } from './ollama-driver.ts';
import { LLM_ERROR_CODES, LlmRequestError } from './openai-driver.ts';
import { DEFAULT_ASR_TIMEOUT_MS, transcribeWithFallback } from './asr.ts';
import {
  classifyLlmError,
  executeCandidateWithHealing,
  readFileSignature,
  resolveRoleCandidates,
} from './routing.ts';
import { DEFAULT_MAX_IMAGE_BYTES, type ImageResizerFn } from './sanitize.ts';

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
    maxImageEdge: {
      type: 'number',
      label: '输入图片最大边长（像素）',
      default: 1280,
      slider: { min: 256, max: 4096, step: 64 },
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
  endpointsConfig?: EndpointsFileConfig;
  catalog?: Record<string, ModelCatalogEntry>;
  overrides?: Record<string, ModelOverrideEntry>;
  fetchImpl?: typeof fetch;
  imageResizer?: ImageResizerFn;
}

export class LlmRouterService extends Service implements LlmService {
  private readonly ownerCtx: Context;
  private readonly log: PluginLogger;
  private readonly dataDir?: string;
  private readonly retryCount: number;
  private readonly retryBaseDelayMs: number;
  private readonly embedTimeoutMs: number;
  private readonly asrTimeoutMs: number;
  private readonly maxImageEdge: number;
  private readonly maxImageBytes: number;
  private readonly allowedImageDirs: string[];
  private readonly fetchImpl: typeof fetch;
  private readonly imageResizer?: ImageResizerFn;
  private readonly useDiskEndpoints: boolean;
  private readonly useDiskCatalog: boolean;

  private endpointsConfig: EndpointsFileConfig;
  /**
   * 运行期目录视图：磁盘 catalog 的快照 + 本次运行期 L3 自愈/探测结果。
   * 写回时必须与磁盘最新内容合并（见 `persistCatalog`），否则 WebUI 新接口
   * （models-store 直接写 model-catalog.json）的条目会被旧的完整快照覆盖掉。
   */
  private catalog: Record<string, ModelCatalogEntry>;
  private overrides: Record<string, ModelOverrideEntry>;
  private endpointsSig = 'missing';
  private catalogSig = 'missing';
  private readonly builtinEmbedders = new Map<'text' | 'vision', BuiltinEmbedderProvider>();

  constructor(ctx: Context, config: LlmRouterConfig) {
    super(ctx, 'llm');
    this.ownerCtx = ctx;
    this.log = pluginLogger(ctx, 'llm-router');
    this.dataDir = config.dataDir;
    this.retryCount = Math.max(0, Math.floor(config.retryCount ?? 2));
    this.retryBaseDelayMs = Math.max(0, Math.floor(config.retryBaseDelayMs ?? 300));
    this.embedTimeoutMs = Math.max(0, Math.floor(config.embedTimeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS));
    this.asrTimeoutMs = Math.max(1000, Math.min(300_000, Math.floor(config.asrTimeoutMs ?? DEFAULT_ASR_TIMEOUT_MS)));
    this.maxImageEdge = Math.max(64, Math.floor(config.maxImageEdge ?? 1280));
    this.maxImageBytes = Math.max(1, Math.floor(config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES));
    this.allowedImageDirs =
      config.allowedImageDirs ??
      (this.dataDir
        ? [
            path.join(this.dataDir, 'media', 'blobs'),
            path.join(this.dataDir, 'media-cache'),
            path.join(this.dataDir, 'cache'),
          ]
        : []);
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.imageResizer = config.imageResizer;
    this.useDiskEndpoints = !config.endpointsConfig && Boolean(this.dataDir);
    this.useDiskCatalog = !config.catalog && Boolean(this.dataDir);

    const endpointsPath = this.dataDir ? path.join(this.dataDir, 'endpoints.json') : undefined;
    const catalogPath = this.dataDir ? path.join(this.dataDir, 'model-catalog.json') : undefined;
    if (this.dataDir) migrateLegacyModelStoreFiles(this.dataDir);

    this.endpointsConfig = normalizeEndpointsFileConfig(
      config.endpointsConfig ??
        (endpointsPath ? readJsonSafe<unknown>(endpointsPath, { endpoints: [] }) : { endpoints: [] }),
    );
    this.catalog = normalizeCatalogMap(
      config.catalog ?? (catalogPath ? readJsonSafe<unknown>(catalogPath, {}) : {}),
    );
    this.overrides = config.overrides ?? this.endpointsConfig.overrides ?? {};

    if (endpointsPath) this.endpointsSig = readFileSignature(endpointsPath);
    if (catalogPath) this.catalogSig = readFileSignature(catalogPath);
  }

  reloadConfig(): void {
    if (!this.dataDir) return;
    const endpointsPath = path.join(this.dataDir, 'endpoints.json');

    if (this.useDiskEndpoints || fs.existsSync(endpointsPath)) {
      this.endpointsConfig = normalizeEndpointsFileConfig(
        readJsonSafe<unknown>(endpointsPath, { endpoints: [] }),
      );
      this.overrides = this.endpointsConfig.overrides ?? {};
      this.endpointsSig = readFileSignature(endpointsPath);
    }
    this.reloadCatalogFromDisk(true);
  }

  /**
   * 从磁盘重载 model-catalog.json（WebUI 新模型接口的写入口在本进程之外直接落盘）。
   * 只有「磁盘是目录来源」（构造时未注入 config.catalog）时才覆盖内存视图。
   */
  private reloadCatalogFromDisk(force = false): void {
    if (!this.dataDir || !this.useDiskCatalog) return;
    const catalogPath = path.join(this.dataDir, 'model-catalog.json');
    const sig = readFileSignature(catalogPath);
    if (!force && sig === this.catalogSig) return;
    this.catalog = normalizeCatalogMap(readJsonSafe<unknown>(catalogPath, {}));
    this.catalogSig = sig;
  }

  private syncConfigFromDisk(): void {
    if (!this.dataDir) return;
    if (this.useDiskEndpoints) {
      const endpointsPath = path.join(this.dataDir, 'endpoints.json');
      const sig = readFileSignature(endpointsPath);
      if (sig !== this.endpointsSig) {
        this.endpointsConfig = normalizeEndpointsFileConfig(
          readJsonSafe<unknown>(endpointsPath, { endpoints: [] }),
        );
        this.overrides = this.endpointsConfig.overrides ?? {};
        this.endpointsSig = sig;
      }
    }
    this.reloadCatalogFromDisk();
  }

  async refreshEndpointCatalog(endpointId: string, signal?: AbortSignal): Promise<ModelCatalogEntry[]> {
    this.syncConfigFromDisk();
    const endpoint = this.findEndpoint(endpointId);
    if (!endpoint) throw new Error(`Endpoint "${endpointId}" not found`);
    let discovered: ModelCatalogEntry[];
    if (endpoint.protocol === 'openai') {
      discovered = await discoverOpenAiModels(endpoint, this.fetchImpl, signal);
    } else if (endpoint.protocol === 'gemini') {
      discovered = await discoverGeminiModels(endpoint, this.fetchImpl, signal);
    } else if (endpoint.protocol === 'anthropic') {
      discovered = await discoverAnthropicModels(endpoint, this.fetchImpl, signal);
    } else if (endpoint.protocol === 'ollama') {
      discovered = await discoverOllamaModels(endpoint, this.fetchImpl, signal);
    } else {
      throw new Error(`Protocol "${endpoint.protocol}" does not support model discovery`);
    }
    const ignored = new Set(this.endpointsConfig.ignoredUids ?? []);
    const touched: ModelCatalogEntry[] = [];
    for (const entry of discovered) {
      if (ignored.has(entry.uid)) continue;
      const existing = this.catalog[entry.uid];
      const merged: ModelCatalogEntry = {
        ...entry,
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
   * 写入前必须先读磁盘最新内容：同一进程内的 WebUI 模型接口（`models-store`）会直接
   * 写这份文件（新增 manual 条目、探测 prune、重命名/删除 source），而 llm-router 的
   * 内存目录只是启动快照；直接整表写回会把人家刚写的条目/删除结果覆盖掉（P0）。
   * 因此以磁盘内容为底，只把调用方显式传入的「本次变更条目」合并上去。
   */
  private persistCatalog(entries: ModelCatalogEntry[]): void {
    if (!this.dataDir) return;
    const catalogPath = path.join(this.dataDir, 'model-catalog.json');
    try {
      const diskState = this.readCatalogForWrite(catalogPath);
      if (!diskState.ok) {
        // 损坏文件绝不能被"内存整表"覆盖：保留现场，等人工修复/恢复 .bak。
        this.log.error('model-catalog.json is corrupted; skip persisting catalog to avoid clobbering it');
        return;
      }
      const next: Record<string, ModelCatalogEntry> = { ...diskState.entries };
      const ignored = new Set(this.endpointsConfig.ignoredUids ?? []);
      for (const uid of ignored) {
        const entry = next[uid] as (ModelCatalogEntry & { manual?: boolean }) | undefined;
        if (entry && entry.manual !== true) delete next[uid];
      }
      for (const entry of entries) {
        if (!entry || !entry.uid) continue;
        if (ignored.has(entry.uid)) continue;
        const onDisk = next[entry.uid];
        next[entry.uid] = onDisk
          ? {
              ...onDisk,
              ...entry,
              quirks: { ...(onDisk.quirks ?? {}), ...(entry.quirks ?? {}) },
              capabilities: entry.capabilities ?? onDisk.capabilities,
            }
          : entry;
      }
      writeJsonAtomic(catalogPath, next);
      this.catalog = next;
      this.catalogSig = readFileSignature(catalogPath);
    } catch (err) {
      this.log.error('failed to persist model-catalog.json', err);
    }
  }

  /** 写前严格读取：区分「文件不存在」与「JSON 损坏」，损坏时拒绝覆盖。 */
  private readCatalogForWrite(
    catalogPath: string,
  ): { ok: true; entries: Record<string, ModelCatalogEntry> } | { ok: false } {
    if (!fs.existsSync(catalogPath)) return { ok: true, entries: {} };
    try {
      const raw = fs.readFileSync(catalogPath, 'utf8');
      if (!raw.trim()) return { ok: true, entries: {} };
      return { ok: true, entries: normalizeCatalogMap(JSON.parse(raw)) };
    } catch {
      return { ok: false };
    }
  }

  private findEndpoint(endpointId: string): EndpointConfig | undefined {
    return this.endpointsConfig.endpoints.find(
      (ep) => ep.id === endpointId && ep.enabled !== false,
    );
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

  private getEffectiveMeta(uid: string): {
    entry: ModelCatalogEntry;
    override?: ModelOverrideEntry;
    capabilities: ModelCapabilities;
    quirks: ModelQuirks;
  } {
    const entry = this.ensureCatalogEntry(uid);
    const override = this.overrides[uid];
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
    const { uids, roleConfig } = resolveRoleCandidates(
      this.endpointsConfig,
      req.task,
      req.model?.uid,
    );
    if (uids.length === 0) throw new NoModelConfiguredError(req.task);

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
    for (const uid of uids) {
      try {
        return await this.chatCandidate(uid, effectiveReq, roleConfig, extra, streamState);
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
  private chatCandidate(
    uid: string,
    req: ChatRequest,
    roleConfig: RoleRouteConfig | undefined,
    extra: { responseFormatJson?: boolean },
    streamState: { emittedDelta: boolean },
  ): Promise<ChatResult> {
    const blockText = req.systemBlocks?.map((block) => block.text).join('\n\n');
    const request: ChatRequest = blockText ? { ...req, systemPrompt: blockText } : req;
    return executeCandidateWithHealing({
      uid,
      req: request,
      roleConfig,
      responseFormatJson: extra.responseFormatJson,
      streamState,
      retryCount: this.retryCount,
      retryBaseDelayMs: this.retryBaseDelayMs,
      maxImageEdge: this.maxImageEdge,
      maxImageBytes: this.maxImageBytes,
      allowedImageDirs: this.allowedImageDirs,
      fetchImpl: this.fetchImpl,
      imageResizer: this.imageResizer,
      findEndpoint: (id) => this.findEndpoint(id),
      getEffectiveMeta: (modelUid) => this.getEffectiveMeta(modelUid),
      persistCatalog: (entries) => this.persistCatalog(entries),
      onUsage: (usage) => this.ownerCtx.emit('llm/usage', usage),
    });
  }

  chat(req: ChatRequest): Promise<ChatResult> {
    return this.runChatWithFallback(req, {});
  }

  resolveModelInfo(task: ChatRequest['task'], model?: string): ModelInfo {
    this.syncConfigFromDisk();
    const { uids, roleConfig } = resolveRoleCandidates(this.endpointsConfig, task, model);
    const uid = uids[0];
    if (!uid) throw new NoModelConfiguredError(task);
    const parts = splitModelUid(uid);
    if (!parts) throw new Error(`Invalid model uid "${uid}"`);
    if (!this.findEndpoint(parts.endpointId)) {
      throw new Error(`Endpoint "${parts.endpointId}" not found or disabled`);
    }
    const meta = this.getEffectiveMeta(uid);
    const params = mergeModelCallParams(
      meta.entry.defaultParams,
      roleConfig?.params,
      meta.override?.defaultParams,
      undefined,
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

  async judge(req: JudgeRequest): Promise<Record<string, JudgeAnswer>> {
    this.syncConfigFromDisk();
    const { uids, roleConfig } = resolveRoleCandidates(this.endpointsConfig, 'judge', req.model?.uid);
    if (uids.length === 0) throw new NoModelConfiguredError('judge');

    // judge 的主/备链可以混排「普通 LLM」与「决策模型」：
    // - 决策模型（Jev / gemini-decision / capabilities.decision）走 /decisions；
    // - 普通 LLM 走 judge.ts 的结构化 JSON Prompt；
    // 任一候选失败（含决策接口 4xx/5xx）按顺序回退到下一个。
    const streamState = { emittedDelta: false };
    const { systemPrompt, userPrompt } = buildJudgePrompt(req);
    let lastError: unknown;

    for (const uid of uids) {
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
        try {
          return await callDecisionModel({
            endpoint,
            protocol: endpoint.protocol,
            modelId: parts.modelId,
            modelUid: uid,
            request: req,
            fetchImpl: this.fetchImpl,
            onUsage: (usage) => this.ownerCtx.emit('llm/usage', usage),
          });
        } catch (err) {
          lastError = err;
          if (classifyLlmError(err, { signal: req.signal }).disposition === 'stop') throw err;
          continue;
        }
      }

      try {
        const res = await this.chatCandidate(
          uid,
          {
            model: { ...(req.model ?? {}), uid },
            task: 'judge',
            sessionId: 'sys:judge',
            systemPrompt,
            messages: [{ role: 'user', content: userPrompt }],
            signal: req.signal,
          },
          roleConfig,
          { responseFormatJson: true },
          streamState,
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
  new LlmRouterService(ctx, config);
}
