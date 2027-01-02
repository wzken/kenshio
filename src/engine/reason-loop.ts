import type {
  ChatMessage,
  ChatRequest,
  ChatResult,
  Deliverable,
  LlmService,
  LlmUsage,
  ModelSlotValue,
  PipelineService,
  ReplyContent,
  ToolSpec,
  UnifiedMessageEvent,
} from '../contracts.ts';
import { sanitizeActionCards } from './action-card.ts';
import { clampToolResult } from './reply-format.ts';
import type { SteerInjection } from './actor.ts';
import type { GenerationSteer } from './generation-steer.ts';
import { RepeatToolGuard, softLandingReminder } from './repeat-tool-guard.ts';
import { estimateChatTokens, estimateTextTokens } from './token-estimate.ts';
import { beginActionTurn, hasActionTurn, runActionCall } from './action-receipts.ts';
import { randomUUID } from 'node:crypto';
import { createDeadline, raceWithSignal, timeoutOf } from './timeout.ts';
import {
  DEFAULT_CONTEXT_RESERVED_TOKENS,
  DEFAULT_TOOL_RESULT_MAX_CHARS,
  isContextOverflowError,
  pruneContextForLlm,
  spillToolOutput,
} from './tool-spill.ts';
import { redactLogText } from '../plugins/logging/index.ts';
import { externalMemoryContext, recheckTurnImages } from './builtin-tools.ts';

const EXTERNAL_CONTEXT_TOOLS = new Set(['web_search', 'web_fetch', 'image_search', 'deep_research', 'search_knowledge_base', 'read_inbound_file']);

/**
 * v2 主线推理循环。
 *
 * 与 v1 `llm-loop` 的差别只有两点（其余语义——超时、取消、工具轮次上限、
 * 工具权限链、错误提示——保持一致）：
 * 1. S1 由 4 段式工作记忆的 `segment1` 提供，跨轮逐字节不变；
 * 2. S2 作为第一条 user 历史，S3/S4 紧随其后，绝不制造第二条 `system` 消息，
 *    否则 Anthropic/Gemini 会把它们合并到顶部、直接击穿前缀缓存。
 */

export interface ReasonLoopOptions {
  onFirstChatRequest?: () => void;
  llm: LlmService;
  pipeline: PipelineService;
  event: UnifiedMessageEvent;
  /** Turn-owned presentation callback. Tool calls always retain the original event. */
  onProgress?: UnifiedMessageEvent['onProgress'];
  /** 内部会话键；群聊 uniqueSession 开启时与投递 sessionId 分离。 */
  sessionId?: string;
  systemPrompt: string;
  /** 与 systemPrompt 同源的真实系统块；Anthropic 按块打缓存断点。 */
  systemBlocks?: readonly { text: string; cache?: boolean }[];
  /** Segment 2 历史窗，作为独立首条 user 消息。 */
  historyText?: string;
  /** 动态上下文 + 当前刺激，合并为一条 user 消息。 */
  userText: string;
  /** Explicit S4 boundary, never parsed from untrusted user text. */
  currentText?: string;
  tools: readonly ToolSpec[];
  /** A turn-local veto must not perturb the resident schema. */
  disabledNames?: ReadonlySet<string>;
  onToolProposal?: (name: string) => void;
  /** Revalidate volatile evidence at each wire, tool and return boundary. */
  mayContinue?: () => boolean;
  signal?: AbortSignal;
  /** decider 覆盖的模型（ext-session-rules 等），缺省走 llm-router 的 task 路由。 */
  model?: ModelSlotValue;
  maxToolTurns?: number;
  llmTimeoutMs?: number;
  toolResultMaxChars?: number;
  /** 是否向前端推送模型思考增量，默认 false。 */
  displayReasoningText?: boolean;
  /** 是否向前端推送工具开始/结束状态，默认 true。 */
  showToolUseStatus?: boolean;
  /** 工具完成时是否附带脱敏、截断后的结果摘要，默认 false。 */
  showToolCallResult?: boolean;
  /** 目标模型上下文窗口；缺省按 128k 估算。 */
  contextWindow?: number;
  /** 为输出/协议开销预留的 token；缺省 1024。 */
  reservedTokens?: number;
  /** 核心 data 根目录；提供后超长工具输出会落到 data/cache/tool-spill。 */
  dataDir?: string;
  scopeKey?: string;
  /** 轮询/等待类工具，同名同参重复不计入连续重复提醒。 */
  pollingTools?: readonly string[];
  /**
   * 引用/转发里解析出的图片（最多 3 张）：仅在目标模型支持 vision 时作为续轮消息注入。
   * 只接受 http(s) URL，路径猜测一律拒绝。
   */
  referenceImages?: readonly string[];
  /** Same-author amendments may replace a still-private pre-tool generation. */
  generationSteer?: GenerationSteer;
  /** 工具批次安全边界的受控 steer 抽取；返回项会先落 atoms 再注入下一步。 */
  drainSteer?: () => readonly SteerInjection[];
  onToolProgress?: (kind: 'tool_start' | 'tool_end', tool: string, text?: string) => void;
}

export interface ReasonLoopResult {
  text: string;
  usage?: LlmUsage;
  toolTurns: number;
  aborted: boolean;
  error?: string;
  filterStage?: 'input' | 'output' | 'unknown';
  failureCode?: 'CONTEXT_OVERFLOW' | 'ATTEMPT_BUDGET_EXHAUSTED' | 'TOOL_LIMIT' | 'CONTENT_FILTER';
  /**
   * 本轮工具真实产出的本地图片绝对路径（`send_meme` 等）。
   * 由 turn-runner 填进 `OutboundMessage.images`；绝不作为文本喂回模型。
   */
  outboundImages: string[];
  /** A tool's voice reply, including the caption it requests to send. */
  voiceReply?: { record: string; text: string };
  /**
   * 本轮工具声明要投递的文件（工作区产物等），与 `outboundImages` 对称：
   * 由 turn-runner 填进 `OutboundMessage.files`；路径同样绝不喂回模型。
   */
  outboundFiles: Array<{ file: string; name?: string }>;
  /**
   * 本轮工具显式交稿的产物（`present_artifact` 等）。
   * 由 turn-runner 消费并填入 `OutboundMessage.deliverables`；路径同样绝不喂回模型。
   */
  deliverables: Deliverable[];
  /**
   * 本轮已注入视觉自检的图片（至多 1 张）。
   * `images` 仍是盲发队列；只有这里列出的图片进入模型消息。
   */
  reviewImages?: readonly string[];
}

const DELIVERABLE_KINDS = new Set(['markdown', 'code', 'image', 'table', 'file']);
const MAX_TURN_DELIVERABLES = 3;

function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function boundedString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > maxChars || /[\u0000-\u001f\u007f]/.test(text)) return undefined;
  return text;
}

function normalizeDeliverable(value: unknown): Deliverable | undefined {
  const record = recordOf(value);
  if (!record) return undefined;
  const filePath = boundedString(record.path, 4096);
  const kindRaw = record.kind;
  if (!filePath || typeof kindRaw !== 'string' || !DELIVERABLE_KINDS.has(kindRaw)) return undefined;
  const title = boundedString(record.title, 128);
  const mimeRaw = boundedString(record.mime, 160);
  const mime = mimeRaw && /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(mimeRaw) ? mimeRaw : undefined;
  return {
    path: filePath,
    kind: kindRaw as Deliverable['kind'],
    ...(title ? { title } : {}),
    ...(mime ? { mime } : {}),
  };
}

function mergeUsage(total: LlmUsage | undefined, next: LlmUsage | undefined): LlmUsage | undefined {
  if (!next) return total;
  if (!total) return next;
  return {
    ...next,
    promptTokens: total.promptTokens + next.promptTokens,
    cachedTokens: total.cachedTokens + next.cachedTokens,
    completionTokens: total.completionTokens + next.completionTokens,
    latencyMs: total.latencyMs + next.latencyMs,
  };
}

export async function runReasonLoop(options: ReasonLoopOptions): Promise<ReasonLoopResult> {
  if (hasActionTurn(options.event)) return generate(options);
  const release = beginActionTurn(options.event, randomUUID());
  try { return await generate(options); } finally { release(); }
}

async function generate(options: ReasonLoopOptions): Promise<ReasonLoopResult> {
  const {
    llm, pipeline, event, systemPrompt, systemBlocks, historyText, userText, tools,
    signal, maxToolTurns = 8, llmTimeoutMs = 120_000,
    toolResultMaxChars = DEFAULT_TOOL_RESULT_MAX_CHARS,
    displayReasoningText = false,
    showToolUseStatus = true,
    showToolCallResult = false,
    contextWindow = 128_000,
    reservedTokens = DEFAULT_CONTEXT_RESERVED_TOKENS,
    dataDir,
    pollingTools,
    onToolProgress,
    onProgress = event.onProgress,
  } = options;

  let messages: ChatMessage[] = [];
  const auxiliaryUsers = new WeakSet<ChatMessage>();
  const pushAuxiliaryUser = (content: ChatMessage['content']): void => {
    const message: ChatMessage = { role: 'user', content };
    auxiliaryUsers.add(message);
    messages.push(message);
  };
  let hasHistory = !!historyText?.trim();
  if (hasHistory) messages.push({ role: 'user', content: historyText! });
  messages.push({ role: 'user', content: userText });
  const toolSchemas = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
  const emitProgress = onToolProgress ?? ((kind: 'tool_start' | 'tool_end', tool: string, text?: string) => {
    onProgress?.({ kind, tool, ...(text ? { text } : {}) });
  });
  const progress = showToolUseStatus ? emitProgress : () => {};
  const repeatGuard = new RepeatToolGuard(pollingTools?.length ? { pollingTools } : {});
  // One wire budget for the whole turn, not a fresh retry allowance for each
  // tool round or model. Allow one generation per step plus bounded recovery.
  let remaining = maxToolTurns + 5;
  // The configured timeout covers model time across the whole turn, including
  // router queues and backoff. Never charge approval or tool execution time.
  let remainingMs = llmTimeoutMs;
  const attemptBudget = { take() {
    if (options.mayContinue?.() === false) throw new Error('当前回合授权已失效');
    if (remaining-- <= 0) throw Object.assign(new Error('本轮模型请求已达上限'), { code: 'ATTEMPT_BUDGET_EXHAUSTED' });
  } };
  const schemaTokens = toolSchemas.length ? estimateTextTokens(JSON.stringify(toolSchemas)) : 0;
  let remainingTools = Math.min(40, Math.max(4, maxToolTurns * 5));
  const internalSessionId = options.sessionId || event.sessionId;
  const spillTurnId = event.messageId?.trim() || `${internalSessionId}-${Date.now().toString(36)}`;

  let usage: LlmUsage | undefined;
  let toolTurns = 0;
  const buffered: string[] = [];
  const outboundImages: string[] = [];
  let voiceReply: ReasonLoopResult['voiceReply'];
  const outboundFiles: Array<{ file: string; name?: string }> = [];
  const deliverables: Deliverable[] = [];
  const pendingReviewImages: string[] = [];
  const reviewImages: string[] = [];
  let reviewImageInjected = false;
  let visionSupported: boolean | undefined;
  /** 单轮最多附带 1 张图：多张图会直接把一轮对话变成刷屏。 */
  const MAX_TURN_IMAGES = 1;
  /** 文件同理有上限：一次投递过多附件既刷屏又拖慢平台上传。 */
  const MAX_TURN_FILES = 3;

  const finish = (text: string, aborted: boolean, error?: string): ReasonLoopResult => ({
    text: sanitizeActionCards(text),
    ...(usage ? { usage } : {}),
    toolTurns,
    aborted,
    ...(error ? { error } : {}),
    // A tool call can be followed by another model request before the final
    // reply. Do not expose a withdrawn image even to reply decoration hooks.
    outboundImages: recheckTurnImages(event, outboundImages),
    ...(voiceReply ? { voiceReply } : {}),
    outboundFiles: [...outboundFiles],
    deliverables: [...deliverables],
    ...(reviewImages.length > 0 ? { reviewImages: [...reviewImages] } : {}),
  });

  const supportsVision = (): boolean => {
    if (visionSupported !== undefined) return visionSupported;
    try {
      visionSupported = llm.resolveModelInfo('chat', options.model?.uid).capabilities.vision === true;
    } catch {
      visionSupported = false;
    }
    return visionSupported;
  };

  const referenceImages = [...new Set(
    (options.referenceImages ?? [])
      .map((item) => item.trim())
      .filter((item) => /^https?:\/\//i.test(item)),
  )].slice(0, 3);
  if (referenceImages.length > 0 && supportsVision()) {
    messages.push({
      role: 'user',
      content: [
        {
          type: 'text',
          text: `（引用图片 ${referenceImages.length} 张，请结合图片内容理解引用上下文，不要臆造看不清的文字。）`,
        },
        ...referenceImages.map((url) => ({ type: 'image' as const, url })),
      ],
    });
  }

  let onFirstChatRequest = options.onFirstChatRequest;
  let overflowRetried = false;
  // Only remove optional, explicitly identified segments. Never split the
  // current question, an assistant/tool pair, or a quoted instruction in half.
  function trimDynamic(force: boolean) {
    const tokens = () => estimateChatTokens({ systemPrompt, systemBlocks, messages }) + schemaTokens;
    const limit = Math.max(0, contextWindow - reservedTokens);
    if (!force && tokens() <= limit) return;
    if (hasHistory) {
      messages = messages.slice(1);
      hasHistory = false;
      if (force || tokens() <= limit) return;
    }
    if (options.currentText && userText.endsWith(options.currentText) && messages[0]?.content === userText) {
      messages = [{ role: 'user', content: options.currentText }, ...messages.slice(1)];
    }
  }
  for (let turn = 0; turn <= maxToolTurns; turn += 1) {
    if (signal?.aborted) return finish(buffered.join('\n'), true);
    const softLanding = softLandingReminder(maxToolTurns, turn);
    if (softLanding) pushAuxiliaryUser(softLanding);
    const isFinalTurn = turn === maxToolTurns;
    if (isFinalTurn && toolTurns > 0) {
      pushAuxiliaryUser('（工具调用轮次已达上限，请直接基于现有信息作答，不要再调用工具。）');
    }
    const allowTools = !isFinalTurn && toolSchemas.length > 0;
    const hasToolSchemas = toolSchemas.length > 0;

    let result: ChatResult | undefined;
    let overflowTokens: number | undefined;

    while (!result) {
      if (options.mayContinue?.() === false) return finish('', true);
      const pruned = pruneContextForLlm({
        messages,
        auxiliaryUsers,
        systemPrompt,
        ...(systemBlocks ? { systemBlocks } : {}),
        contextWindow,
        reservedTokens,
        force: overflowTokens !== undefined,
      });
      messages = pruned.messages;
      trimDynamic(overflowTokens !== undefined && pruned.estimatedTokens >= overflowTokens);
      if (overflowTokens !== undefined && estimateChatTokens({ systemPrompt, systemBlocks, messages }) >= overflowTokens) {
        return { ...finish('', false, 'context_overflow'), failureCode: 'CONTEXT_OVERFLOW' };
      }
      let emitted = false;
      if (llmTimeoutMs > 0 && remainingMs <= 0) return finish('', false, `timeout:${llmTimeoutMs}ms`);
      const callStarted = performance.now();
      const deadline = createDeadline(signal, Math.ceil(remainingMs), 'LLM_CALL');
      let open = true;
      try {
        deadline.signal.throwIfAborted();
        onFirstChatRequest?.();
        onFirstChatRequest = undefined;
        const request: ChatRequest & { signal: AbortSignal } = {
          task: 'chat',
          attemptBudget,
          ...(options.model ? { model: options.model } : {}),
          sessionId: internalSessionId,
          systemPrompt,
          ...(systemBlocks ? { systemBlocks } : {}),
          messages: [...messages],
          ...(hasToolSchemas
            ? {
                tools: toolSchemas,
                ...(isFinalTurn ? { toolChoice: 'none' as const } : {}),
              }
            : {}),
          signal: deadline.signal,
          ...(onProgress
            ? { onDelta: (chunk: { text?: string; reasoning?: string }) => {
                if (!open || deadline.signal.aborted) return;
                if (chunk.text || chunk.reasoning) emitted = true;
                if (chunk.reasoning && displayReasoningText) {
                  onProgress({ kind: 'reasoning', text: chunk.reasoning });
                }
                if (chunk.text) onProgress({ kind: 'delta', text: chunk.text });
              } }
            : {}),
        };
        const attempt = !toolTurns && options.generationSteer
          ? await options.generationSteer.chat(llm, request, llmTimeoutMs > 0 ? callStarted + remainingMs : Infinity,
            () => remaining > 0, pushAuxiliaryUser)
          : { result: await raceWithSignal(llm.chat(request), deadline.signal) };
        if ('superseded' in attempt) {
          // Restart this step, not the turn: no fresh attempts, time, tool
          // allowance, access recording, or overflow recovery.
          usage = mergeUsage(usage, attempt.usage);
          overflowTokens = undefined;
          continue;
        }
        result = attempt.result;
        if (result.finishReason === 'content_filter') {
          return { ...finish('', false, 'content_filter:output'), failureCode: 'CONTENT_FILTER', filterStage: 'output' };
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (signal?.aborted) return finish(buffered.join('\n'), true);
        const fault = err as { code?: unknown; filterStage?: unknown; sawEffectiveFrame?: unknown } | undefined;
        if (fault?.code === 'CONTENT_FILTER') {
          const stage = fault.filterStage === 'input' || fault.filterStage === 'output' ? fault.filterStage : 'unknown';
          return { ...finish('', false, `content_filter:${stage}`), failureCode: 'CONTENT_FILTER', filterStage: stage };
        }
        if (fault?.code === 'ATTEMPT_BUDGET_EXHAUSTED') {
          return { ...finish('', false, 'attempt_budget_exhausted'), failureCode: 'ATTEMPT_BUDGET_EXHAUSTED' };
        }
        if (isContextOverflowError(err)) {
          if (overflowRetried || emitted || fault?.sawEffectiveFrame === true || deadline.signal.aborted) {
            return { ...finish('', false, 'context_overflow'), failureCode: 'CONTEXT_OVERFLOW' };
          }
          overflowRetried = true;
          overflowTokens = estimateChatTokens({ systemPrompt, systemBlocks, messages });
          continue;
        }
        return finish(
          buffered.join('\n'),
          false,
          timeoutOf(deadline.signal, 'LLM_CALL') ? `timeout:${llmTimeoutMs}ms` : message,
        );
      } finally {
        open = false;
        if (llmTimeoutMs > 0) remainingMs -= Math.max(0, performance.now() - callStarted);
        deadline.dispose();
      }
    }

    if (signal?.aborted || options.mayContinue?.() === false) return finish('', true);
    usage = mergeUsage(usage, result.usage);
    const calls = result.finishReason === 'length' ? [] : (result.toolCalls?.length ? result.toolCalls : []);
    if (isFinalTurn) {
      if (result.text) buffered.push(result.text);
      break;
    }
    if (!allowTools) {
      if (result.text) buffered.push(result.text);
      break;
    }
    if (calls.length === 0) {
      if (result.text) buffered.push(result.text);
      break;
    }
    // Refuse an oversized batch before its first side effect, not halfway through.
    if (calls.length > remainingTools) return { ...finish('', false, 'tool_limit'), failureCode: 'TOOL_LIMIT' };
    remainingTools -= calls.length;
    if (result.text?.trim()) buffered.push(result.text.trim());
    messages.push({
      role: 'assistant',
      content: result.text || '',
      ...(result.reasoning ? { reasoning: result.reasoning } : {}),
      toolCalls: calls.map((call) => ({
        id: call.id,
        ...(call.geminiCallId ? { geminiCallId: call.geminiCallId } : {}),
        name: call.name,
        args: call.args,
        ...(call.parseError ? { parseError: call.parseError } : {}),
      })),
    });
    toolTurns += 1;

    for (const call of calls) {
      if (signal?.aborted || options.mayContinue?.() === false) return finish('', true);
      options.onToolProposal?.(call.name);
      progress('tool_start', call.name);
      let output: string;
      let reminder: string | undefined;
      if (options.disabledNames?.has(call.name) || !tools.some((tool) => tool.name === call.name)) {
        output = `拒绝执行工具 "${call.name}"：该工具未在本轮授权白名单中。`;
      } else if (call.parseError) {
        output = `工具 "${call.name}" 的参数无法解析（${call.parseError}）。本次调用未执行；请重新发起该工具调用，参数必须是合法 JSON 对象。`;
      } else {
        reminder = repeatGuard.record(call.name, call.args).reminder;
        try {
          const raw = await runActionCall(event, call.name, call.id, () => pipeline.runTool(call.name, call.args, event, signal));
          if (EXTERNAL_CONTEXT_TOOLS.has(call.name)) externalMemoryContext.add(event);
          if (typeof raw === 'string') {
            output = raw;
          } else {
            // 工具产出的图片是"待投递副作用"，不是上下文内容：
            // 收进本轮发送队列，只把自然语言确认喂回模型（路径/JSON 对模型毫无意义且会诱发复读）。
            const images = Array.isArray(raw.images) ? raw.images.filter((item) => typeof item === 'string') : [];
            for (const image of images) {
              if (outboundImages.length >= MAX_TURN_IMAGES) break;
              if (!outboundImages.includes(image)) outboundImages.push(image);
            }
            // At most one voice message per turn. Keep storage paths out of model context.
            if (!voiceReply && Array.isArray(raw.records)) {
              const record = raw.records.find((item) => typeof item === 'string' && item.trim());
              if (record) {
                voiceReply = { record: record.trim(), text: raw.text?.trim() ?? '' };
              }
            }
            // 文件投递同样是"待投递副作用"：只收声明，不把路径/元数据喂回模型。
            const files = Array.isArray(raw.files) ? raw.files : [];
            for (const item of files) {
              if (outboundFiles.length >= MAX_TURN_FILES) break;
              const file = typeof item?.file === 'string' ? item.file.trim() : '';
              if (!file || outboundFiles.some((entry) => entry.file === file)) continue;
              outboundFiles.push({ file, ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}) });
            }
            // 显式交稿：只收结构化声明，路径同样不进入模型上下文。
            const declaredDeliverables: unknown = raw.deliverables;
            if (Array.isArray(declaredDeliverables)) {
              for (const item of declaredDeliverables) {
                if (deliverables.length >= MAX_TURN_DELIVERABLES) break;
                const deliverable = normalizeDeliverable(item);
                if (!deliverable || deliverables.some((entry) => entry.path === deliverable.path)) continue;
                deliverables.push(deliverable);
              }
            }
            // 生成图视觉自检：只有支持 vision 的模型才收；至多 1 张，绝不混入盲发图片队列。
            const declaredReviewImages: unknown = raw.reviewImages;
            if (Array.isArray(declaredReviewImages) && supportsVision()) {
              for (const item of declaredReviewImages) {
                if (pendingReviewImages.length >= MAX_TURN_IMAGES) break;
                const image = typeof item === 'string' ? item.trim() : '';
                if (!image || pendingReviewImages.includes(image)) continue;
                pendingReviewImages.push(image);
              }
            }
            output = String(raw.text ?? '').trim() || '已完成。';
          }
        } catch (err) {
          if (signal?.aborted) return finish(buffered.join('\n'), true);
          output = `工具 "${call.name}" 执行失败: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      if (signal?.aborted) return finish(buffered.join('\n'), true);
      output = spillToolOutput(output, {
        ...(dataDir ? { dataDir } : {}),
        ...(options.scopeKey ? { scopeKey: options.scopeKey } : {}),
        turnId: spillTurnId,
        callId: call.id,
        maxChars: toolResultMaxChars,
      });
      if (reminder) output = `${output}\n\n${reminder}`;
      messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: output });
      progress(
        'tool_end',
        call.name,
        showToolCallResult
          ? clampToolResult(redactLogText(output).replace(/\s+/g, ' ').trim(), 200)
          : undefined,
      );
      if (signal?.aborted) return finish(buffered.join('\n'), true);
    }

    // 紧随工具结果注入单张自检图：llm-router 的 sanitize 会按配置缩至 1280px 并做路径/magic 校验。
    if (!reviewImageInjected && pendingReviewImages.length > 0 && supportsVision()) {
      reviewImageInjected = true;
      reviewImages.push(pendingReviewImages[0]!);
      pushAuxiliaryUser([
        {
          type: 'text',
          text: '（视觉自检）请检查这张刚生成图片的清晰度、内容与裁切是否正确；不合格就修正后重新生成，合格后再用 present_artifact 交稿。',
        },
        { type: 'image', path: pendingReviewImages[0]! },
      ]);
    }

    // 工具已开始后只在批次结束时插话：此时当前批次的所有副作用与 tool 消息都已落链，
    // 先落 atoms，再以一条新的 user 消息进入下一步推理；失败则放弃 steer 转 followup。
    const steers = options.drainSteer?.() ?? [];
    for (const steer of steers) {
      try {
        if (signal?.aborted) continue;
        await raceWithSignal(Promise.resolve(steer.commit(signal, (isAdmin) => {
          const label = isAdmin ? '[管理员插话]' : '[同用户追问]';
          pushAuxiliaryUser(`${label} ${JSON.stringify(steer.text)}`);
          steer.resolve(true);
        })), signal);
      } catch {
        // 取消或校验失败后交回普通队列。
      } finally {
        steer.resolve(false);
      }
    }
  }

  return finish(buffered.join('\n').trim(), signal?.aborted === true);
}

/** 供 turn-runner 复用：把工具结果统一收敛成纯文本（ReplyContent 走 JSON）。 */
export function textOfReply(content: string | ReplyContent): string {
  if (typeof content === 'string') return content;
  return content.text ?? '';
}
