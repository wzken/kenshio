import fs from 'node:fs';
import type { ChatRequest, ChatResult, LlmUsage, ModelTaskRole } from '../../contracts.ts';
import { TimeoutReason } from '../../engine/timeout.ts';
import { callAnthropicChat } from './anthropic-driver.ts';
import {
  detectQuirkFrom400,
  mergeModelCallParams,
  splitModelUid,
  type EndpointConfig,
  type EndpointsFileConfig,
  type ModelCapabilities,
  type ModelCatalogEntry,
  type ModelOverrideEntry,
  type ModelQuirks,
  type QuirkPatch,
  type RoleRouteConfig,
} from './catalog.ts';
import { callGeminiChat } from './gemini-driver.ts';
import type { CandidateHealth } from './health.ts';
import { callOllamaChat } from './ollama-driver.ts';
import {
  callOpenAiChat,
  HttpStatusError,
  isAbortLike,
  LLM_ERROR_CODES,
  LlmRequestError,
  MAX_RETRY_DELAY_MS,
  UpstreamStreamError,
  type LlmErrorCode,
  type OpenAiChatCallOptions,
} from './openai-driver.ts';
import { buildSanitizedOpenAiMessages, type ImageResizerFn } from './sanitize.ts';

const MAX_L3_QUIRK_HEAL_STEPS = 3;

/** 缺省归因：显式 callerId 优先，其次按 task/session 的稳定特征推导。 */
export function resolveCallerId(
  req: Pick<ChatRequest, 'callerId' | 'task' | 'sessionId'>,
): string {
  if (req.callerId?.trim()) return req.callerId.trim();
  if (req.task === 'distill' || req.sessionId.startsWith('distill:')) return 'distill';
  if (req.task === 'judge' || req.sessionId === 'sys:judge') return 'proactive';
  if (req.task === 'coding' || req.sessionId.startsWith('research:') || req.sessionId.startsWith('ext-research:')) {
    return 'ext-research';
  }
  return 'chat';
}

function dispatchChatByProtocol(opts: OpenAiChatCallOptions): Promise<ChatResult> {
  switch (opts.endpoint.protocol) {
    case 'openai':
      return callOpenAiChat(opts);
    case 'gemini':
      return callGeminiChat(opts);
    case 'anthropic':
      return callAnthropicChat(opts);
    case 'ollama':
      return callOllamaChat(opts);
    default:
      throw new Error(`Protocol "${opts.endpoint.protocol}" does not support chat`);
  }
}

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isAbortError(err: unknown): boolean {
  return err instanceof TimeoutReason || isAbortLike(err);
}

export type LlmErrorDisposition = 'retry' | 'fallback' | 'stop';

export interface LlmErrorClassification {
  code: LlmErrorCode;
  disposition: LlmErrorDisposition;
  retryAfterMs?: number;
  sawEffectiveFrame: boolean;
}

/**
 * 统一错误分类入口：routing 决定同模退避，fallback 路由决定是否切换候选。
 * `sawEffectiveFrame` 一旦为真，任何错误都立即终止，避免重复扣费与两段拼接。
 */
export function classifyLlmError(
  err: unknown,
  context: { emittedDelta?: boolean; signal?: AbortSignal } = {},
): LlmErrorClassification {
  const requestError = err instanceof LlmRequestError ? err : undefined;
  const timeout =
    err instanceof TimeoutReason ||
    (err instanceof Error && err.name === 'TimeoutError');
  const aborted = !timeout && (isAbortError(err) || context.signal?.aborted === true);
  const code: LlmErrorCode = requestError
    ? requestError.code
    : timeout
      ? LLM_ERROR_CODES.TIMEOUT
      : aborted
        ? LLM_ERROR_CODES.ABORTED
        : LLM_ERROR_CODES.UNKNOWN;
  const sawEffectiveFrame =
    context.emittedDelta === true || (requestError?.sawEffectiveFrame ?? false);
  const retryAfterMs = requestError?.retryAfterMs;

  if (sawEffectiveFrame) {
    return {
      code,
      disposition: 'stop',
      sawEffectiveFrame,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  if (aborted || context.signal?.aborted) {
    return {
      code,
      disposition: 'stop',
      sawEffectiveFrame: false,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  let disposition: LlmErrorDisposition;
  if (
    code === LLM_ERROR_CODES.RATE_LIMIT ||
    code === LLM_ERROR_CODES.SERVER ||
    code === LLM_ERROR_CODES.TIMEOUT ||
    code === LLM_ERROR_CODES.TRANSPORT ||
    code === LLM_ERROR_CODES.EMPTY_RESPONSE
  ) {
    disposition =
      retryAfterMs !== undefined && retryAfterMs > MAX_RETRY_DELAY_MS ? 'fallback' : 'retry';
  } else if (
    code === LLM_ERROR_CODES.QUOTA ||
    code === LLM_ERROR_CODES.AUTH ||
    code === LLM_ERROR_CODES.MALFORMED_RESPONSE ||
    code === LLM_ERROR_CODES.CONTEXT_OVERFLOW
  ) {
    disposition = 'fallback';
  } else {
    disposition = 'stop';
  }
  return {
    code,
    disposition,
    sawEffectiveFrame: false,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

/** 指数退避 + Retry-After，最终封顶 10s，并加 ±10% jitter。 */
export function computeRetryDelayMs(
  attempt: number,
  baseDelayMs: number,
  retryAfterMs?: number,
  random: () => number = Math.random,
): number {
  const base = retryAfterMs ?? baseDelayMs * Math.pow(2, Math.max(0, attempt));
  const capped = Math.min(MAX_RETRY_DELAY_MS, Math.max(0, base));
  const jittered = capped * (0.9 + Math.min(1, Math.max(0, random())) * 0.2);
  return Math.round(Math.min(MAX_RETRY_DELAY_MS, Math.max(0, jittered)));
}

export function readFileSignature(filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

export function resolveRoleCandidates(
  endpointsConfig: EndpointsFileConfig,
  task: ModelTaskRole,
  explicitUid?: string,
): {
  uids: string[];
  roleConfig?: RoleRouteConfig;
} {
  const roles = endpointsConfig.roles ?? {};
  const directRole = roles[task];
  const uids: string[] = [];
  const pushUnique = (u?: string) => {
    const trimmed = u?.trim();
    if (trimmed && !uids.includes(trimmed)) uids.push(trimmed);
  };

  if (explicitUid?.trim()) pushUnique(explicitUid);
  pushUnique(directRole?.primary);
  pushUnique(directRole?.fallback);
  // 角色自身配置了模型时使用自己的候选链；完全没配时才借用默认链。
  let roleConfig: RoleRouteConfig | undefined = directRole;

  if (uids.length === 0) {
    if (task === 'judge') {
      pushUnique(roles.distill?.primary);
      pushUnique(roles.chat?.primary);
    } else if (task === 'vision' || task === 'distill' || task === 'coding') {
      // 次要任务未单独配置模型时，借用 chat 的 primary + fallback + params。
      // 注意 judge 保持原有独立链，不并入此分支。
      const chatRole = roles.chat;
      if (chatRole) {
        pushUnique(chatRole.primary);
        pushUnique(chatRole.fallback);
        roleConfig = directRole?.params
          ? { ...chatRole, params: directRole.params }
          : chatRole;
      }
    }
  }

  if (task === 'judge') pushUnique(roles.distill?.fallback);
  return { uids, roleConfig };
}

export function applyQuirkPatch(entry: ModelCatalogEntry, patch: QuirkPatch): boolean {
  let changed = false;
  if (patch.quirks) {
    for (const key of Object.keys(patch.quirks) as Array<keyof ModelQuirks>) {
      const val = patch.quirks[key];
      if (val !== undefined && entry.quirks[key] !== val) {
        entry.quirks[key] = val;
        changed = true;
      }
    }
  }
  if (patch.capabilities) {
    for (const key of Object.keys(patch.capabilities) as Array<keyof ModelCapabilities>) {
      const val = patch.capabilities[key];
      if (val !== undefined && entry.capabilities[key] !== val) {
        entry.capabilities[key] = val;
        changed = true;
      }
    }
  }
  return changed;
}

export interface RetryBudget { retries: number; heals: number }

export interface CandidateExecContext {
  uid: string;
  req: ChatRequest;
  roleConfig?: RoleRouteConfig;
  responseFormatJson?: boolean;
  streamState: { emittedDelta: boolean };
  budget: RetryBudget;
  health: CandidateHealth;
  retryBaseDelayMs: number;
  maxImageEdge: number;
  maxImageBytes: number;
  allowedImageDirs: string[];
  fetchImpl: typeof fetch;
  imageResizer?: ImageResizerFn;
  findEndpoint: (id: string) => EndpointConfig | undefined;
  getEffectiveMeta: (uid: string) => {
    entry: ModelCatalogEntry;
    override?: ModelOverrideEntry;
    capabilities: ModelCapabilities;
    quirks: ModelQuirks;
  };
  persistCatalog: (entries: ModelCatalogEntry[]) => void;
  onUsage: (usage: LlmUsage) => void;
  onAttempt?: (attempt: Pick<LlmUsage, 'modelUid' | 'sessionId' | 'callerId' | 'botId' | 'latencyMs' | 'ttftMs'> & {
    success: boolean; code?: LlmErrorCode; filterStage?: 'input' | 'output' | 'unknown';
  }) => void;
}

export async function executeCandidateWithHealing(ctx: CandidateExecContext): Promise<ChatResult> {
  const { uid, req, roleConfig, streamState } = ctx;
  const parts = splitModelUid(uid);
  if (!parts) throw new Error(`Invalid model uid "${uid}"`);
  const endpoint = ctx.findEndpoint(parts.endpointId);
  if (!endpoint) throw new Error(`Endpoint "${parts.endpointId}" not found or disabled`);
  if (
    endpoint.protocol !== 'openai' &&
    endpoint.protocol !== 'gemini' &&
    endpoint.protocol !== 'anthropic' &&
    endpoint.protocol !== 'ollama'
  ) {
    throw new Error(`Protocol "${endpoint.protocol}" does not support chat`);
  }

  const limited = ctx.health.limited;

  while (true) {
    const { entry, override, capabilities, quirks } = ctx.getEffectiveMeta(uid);
    if (override?.enabled === false) {
      throw new Error(`Model "${uid}" is disabled in endpoints.json overrides`);
    }

    const mergedParams = mergeModelCallParams(
      entry.defaultParams,
      roleConfig?.params,
      override?.defaultParams,
      req.model?.params,
      entry.maxOutputTokens,
    );

    const sanitizedMessages = await buildSanitizedOpenAiMessages({
      systemPrompt: req.systemPrompt,
      messages: req.messages,
      capabilities,
      protocol: endpoint.protocol,
      maxImageEdge: ctx.maxImageEdge,
      maxImageBytes: ctx.maxImageBytes,
      allowedImageDirs: ctx.allowedImageDirs,
      imageResizer: ctx.imageResizer,
    });

    let firstDeltaAt: number | undefined;
    let attemptStartedAt = Date.now();
    const originalOnDelta = req.onDelta;
    const onDelta = originalOnDelta
      ? (chunk: { text?: string; reasoning?: string }) => {
          if (firstDeltaAt === undefined) firstDeltaAt = Date.now();
          originalOnDelta(chunk);
        }
      : undefined;

    for (let attempt = 0; ; attempt++) {
      firstDeltaAt = undefined;
      let started = false;
      const report = (success: boolean, code?: LlmErrorCode, filterStage?: 'input' | 'output' | 'unknown') => {
        try {
          ctx.onAttempt?.({ modelUid: uid, sessionId: req.sessionId, callerId: resolveCallerId(req),
            ...(code ? { code } : {}), ...(code === 'CONTENT_FILTER' ? { filterStage: filterStage ?? 'unknown' } : {}),
            ...(req.botId ? { botId: req.botId } : {}), success, latencyMs: Math.max(0, Date.now() - attemptStartedAt),
            ...(firstDeltaAt !== undefined ? { ttftMs: Math.max(0, firstDeltaAt - attemptStartedAt) } : {}) });
        } catch { /* Metrics must not change delivery or trigger a retry. */ }
      };
      try {
        const result = await dispatchChatByProtocol({
          endpoint,
          modelId: parts.modelId,
          modelUid: uid,
          task: req.task,
          sessionId: req.sessionId,
          messages: sanitizedMessages,
          params: mergedParams,
          ...(entry.maxOutputTokens !== undefined ? { maxOutputTokens: entry.maxOutputTokens } : {}),
          quirks,
          capabilities,
          tools: req.tools,
          systemBlocks: req.systemBlocks,
          toolChoice: req.toolChoice,
          responseFormatJson: ctx.responseFormatJson,
          ...(onDelta ? { onDelta } : {}),
          signal: req.signal,
          fetchImpl: ctx.fetchImpl,
          beforeFetch: () => {
            req.attemptBudget?.take();
            attemptStartedAt = Date.now();
            started = true;
          },
        });
        req.signal?.throwIfAborted();
        // 流式 "HTTP 200 + 全流零有效帧" 不是成功：调用方否则会拿到空回答，
        // 既不重试也不 fallback，用户只看到沉默。未发出 delta，因此可安全重试/降级。
        if (!result.text && !result.reasoning && (result.toolCalls?.length ?? 0) === 0) {
          throw new UpstreamStreamError(
            'Upstream response produced no effective content',
            LLM_ERROR_CODES.EMPTY_RESPONSE,
            streamState.emittedDelta,
          );
        }
        ctx.health.record();
        report(true);
        if (!result.usage) return result;
        const usage: LlmUsage = {
          ...result.usage,
          ...(req.botId ? { botId: req.botId } : {}),
          callerId: result.usage.callerId ?? resolveCallerId(req),
          ...(firstDeltaAt !== undefined
            ? { ttftMs: Math.max(0, firstDeltaAt - attemptStartedAt) }
            : {}),
        };
        try { ctx.onUsage(usage); } catch { /* Never retry a successful paid call on a telemetry error. */ }
        return { ...result, usage };
      } catch (err) {
        if (!started) throw err;
        const classification = classifyLlmError(err, {
          emittedDelta: streamState.emittedDelta,
          signal: req.signal,
        });
        const timedOut = req.signal?.aborted && req.signal.reason instanceof TimeoutReason && req.signal.reason.code === 'LLM_CALL';
        report(false, timedOut ? 'TIMEOUT' : req.signal?.aborted ? 'ABORTED' : classification.code,
          err instanceof LlmRequestError ? err.filterStage : undefined);
        if (timedOut) ctx.health.record('TIMEOUT');
        if (req.signal?.aborted && err instanceof LlmRequestError && err.sawEffectiveFrame) throw err;
        req.signal?.throwIfAborted();
        ctx.health.record(classification.code, classification.retryAfterMs);
        if (limited || classification.sawEffectiveFrame) throw err;

        if (
          classification.code === LLM_ERROR_CODES.INVALID_REQUEST &&
          err instanceof HttpStatusError &&
          err.status === 400 &&
          ctx.budget.heals < MAX_L3_QUIRK_HEAL_STEPS
        ) {
          const patch = detectQuirkFrom400(err.body);
          if (patch && applyQuirkPatch(entry, patch)) {
            ctx.budget.heals++;
            // 只把本条被修复的目录条目交给持久化层合并写盘：整表快照会覆盖
            // WebUI 模型接口刚写入的 manual/探测/删除结果（见 LlmRouterService.persistCatalog）。
            ctx.persistCatalog([entry]);
            break;
          }
          throw err;
        }

        if (classification.disposition === 'stop' || classification.disposition === 'fallback') {
          throw err;
        }
        if (ctx.budget.retries <= 0) throw err;
        ctx.budget.retries--;
        await sleepWithSignal(
          computeRetryDelayMs(attempt, ctx.retryBaseDelayMs, classification.retryAfterMs),
          req.signal,
        );
      }
    }
  }
}
