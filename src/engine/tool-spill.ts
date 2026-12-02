import fs from 'node:fs';
import path from 'node:path';
import type { ChatMessage, ContentPart } from '../contracts.ts';
import { estimateChatTokens } from './token-estimate.ts';

export const DEFAULT_TOOL_RESULT_MAX_CHARS = 8000;
export const DEFAULT_CONTEXT_RESERVED_TOKENS = 1024;
export const DEFAULT_CONTEXT_PRUNE_RATIO = 0.78;
export const TOOL_RESULT_PRUNE_HEAD_CHARS = 600;
export const TOOL_RESULT_PRUNE_TAIL_CHARS = 400;

const SPILL_DIR = ['cache', 'tool-spill'] as const;
const SPILL_HINT_PREFIX = 'data/cache/tool-spill';

function sanitizeFileSegment(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  return cleaned.slice(0, 80) || 'unknown';
}

function omittedLineCount(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (const char of text) {
    if (char === '\n') lines += 1;
  }
  return lines;
}

export interface ToolSpillOptions {
  /** 核心 data 根目录；缺省时只做安全内联降级，不落盘。 */
  dataDir?: string;
  turnId: string;
  callId: string;
  maxChars?: number;
}

/**
 * 超长工具输出落盘，内联只保留首 60% + 尾 40%。
 * 写盘失败时返回不含任何路径的安全降级文本。
 */
export function spillToolOutput(text: string, options: ToolSpillOptions): string {
  const maxChars = Math.floor(options.maxChars ?? DEFAULT_TOOL_RESULT_MAX_CHARS);
  if (maxChars <= 0 || text.length <= maxChars) return text;

  const headLength = Math.max(0, Math.floor(maxChars * 0.6));
  const tailLength = Math.max(0, maxChars - headLength);
  const head = text.slice(0, headLength);
  const tail = tailLength > 0 ? text.slice(text.length - tailLength) : '';
  const omitted = text.slice(headLength, text.length - tailLength);
  const omittedLines = omittedLineCount(omitted);

  let locationHint = '完整内容暂不可用';
  if (options.dataDir) {
    const fileName = `${sanitizeFileSegment(options.turnId)}-${sanitizeFileSegment(options.callId)}.txt`;
    const dir = path.join(options.dataDir, ...SPILL_DIR);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, fileName), text, 'utf8');
      locationHint = `完整内容已保存至 ${SPILL_HINT_PREFIX}/${fileName}`;
    } catch {
      locationHint = '完整内容暂不可用';
    }
  }

  return `${head}\n\n[工具输出过长：已省略 ${omittedLines} 行；${locationHint}]\n\n${tail}`;
}

function cloneMessage(message: ChatMessage): ChatMessage {
  const content = Array.isArray(message.content)
    ? message.content.map((part) => ({ ...part }))
    : message.content;
  return {
    ...message,
    content,
    ...(message.toolCalls ? { toolCalls: message.toolCalls.map((call) => ({ ...call })) } : {}),
  };
}

function contentText(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  const texts: string[] = [];
  for (const part of content) {
    if (part.type === 'text') texts.push(part.text);
    else if (part.type === 'image') texts.push('[图片]');
  }
  return texts.join('\n');
}

function imageRef(part: Extract<ContentPart, { type: 'image' }>): string {
  const raw = part.path?.trim() || part.url?.trim() || 'image';
  if (/^data:/i.test(raw)) return 'inline-image';
  return raw.length > 160 ? `${raw.slice(0, 157)}...` : raw;
}

function latestUserIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === 'user') return index;
  }
  return messages.length;
}

function latestToolRoundStart(messages: readonly ChatMessage[]): number {
  let anchor = messages.length - 1;
  while (anchor >= 0 && messages[anchor]!.role === 'tool') anchor -= 1;
  return anchor >= 0 && messages[anchor]!.role === 'assistant' ? anchor : messages.length;
}

export interface ContextPruneOptions {
  messages: readonly ChatMessage[];
  systemPrompt?: string;
  systemBlocks?: readonly { text: string }[];
  contextWindow: number;
  reservedTokens?: number;
  thresholdRatio?: number;
  /** 400 溢出后的强制裁剪：跳过阈值判断并同时执行 Pass 1 + Pass 2。 */
  force?: boolean;
}

export interface ContextPruneResult {
  messages: ChatMessage[];
  initialTokens: number;
  estimatedTokens: number;
  prunedImages: number;
  prunedToolMessages: number;
}

export function contextPruneThreshold(
  contextWindow: number,
  reservedTokens = DEFAULT_CONTEXT_RESERVED_TOKENS,
  thresholdRatio = DEFAULT_CONTEXT_PRUNE_RATIO,
): number {
  const usable = Math.max(0, contextWindow - Math.max(0, reservedTokens));
  return Math.floor(usable * thresholdRatio);
}

/**
 * 单轮零成本 Pruner：不调用 LLM 摘要。
 * Pass 1 卸载非最新用户轮的历史图片；Pass 2 从旧到新压缩历史工具输出。
 * 最新一轮的图片与工具输出始终保留完整。
 */
export function pruneContextForLlm(options: ContextPruneOptions): ContextPruneResult {
  const initialTokens = estimateChatTokens({
    ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
    ...(options.systemBlocks ? { systemBlocks: options.systemBlocks } : {}),
    messages: options.messages,
  });
  const threshold = contextPruneThreshold(
    options.contextWindow,
    options.reservedTokens,
    options.thresholdRatio,
  );
  if (!options.force && initialTokens <= threshold) {
    return {
      messages: [...options.messages],
      initialTokens,
      estimatedTokens: initialTokens,
      prunedImages: 0,
      prunedToolMessages: 0,
    };
  }

  const messages = options.messages.map(cloneMessage);
  let prunedImages = 0;
  const lastUser = latestUserIndex(messages);
  for (let index = 0; index < lastUser; index += 1) {
    const message = messages[index]!;
    if (!Array.isArray(message.content)) continue;
    message.content = message.content.map((part) => {
      if (part.type !== 'image') return part;
      prunedImages += 1;
      return { type: 'text', text: `[历史图片已卸载: ${imageRef(part)}]` } as const;
    });
  }

  const tokenCount = (): number =>
    estimateChatTokens({
      ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.systemBlocks ? { systemBlocks: options.systemBlocks } : {}),
      messages,
    });

  let estimatedTokens = tokenCount();
  let prunedToolMessages = 0;
  if (options.force || initialTokens > threshold) {
    const protectedFrom = latestToolRoundStart(messages);
    for (let index = 0; index < protectedFrom; index += 1) {
      const message = messages[index]!;
      if (message.role !== 'tool') continue;
      const text = contentText(message.content);
      if (text.length <= TOOL_RESULT_PRUNE_HEAD_CHARS + TOOL_RESULT_PRUNE_TAIL_CHARS) continue;
      const omitted = text.length - TOOL_RESULT_PRUNE_HEAD_CHARS - TOOL_RESULT_PRUNE_TAIL_CHARS;
      message.content = `${text.slice(0, TOOL_RESULT_PRUNE_HEAD_CHARS)}\n\n[历史工具输出已压缩：省略 ${omitted} 字]\n\n${text.slice(-TOOL_RESULT_PRUNE_TAIL_CHARS)}`;
      prunedToolMessages += 1;
    }
    estimatedTokens = tokenCount();
  }

  return {
    messages,
    initialTokens,
    estimatedTokens,
    prunedImages,
    prunedToolMessages,
  };
}

/** `CONTEXT_OVERFLOW` 或可识别的 400/413 上下文超限错误。 */
export function isContextOverflowError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as {
    code?: unknown;
    status?: unknown;
    body?: unknown;
    message?: unknown;
  };
  if (record.code === 'CONTEXT_OVERFLOW') return true;

  const status = typeof record.status === 'number' ? record.status : undefined;
  const parts = [record.message, record.body].filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  );
  if (parts.length === 0) return false;
  const haystack = parts.join('\n');
  const looksOverflow =
    /context[_ ]length[_ ]exceeded/i.test(haystack) ||
    /maximum context length/i.test(haystack) ||
    /context window/i.test(haystack) ||
    /prompt is too long/i.test(haystack) ||
    /too many tokens/i.test(haystack) ||
    /input (?:is )?too long/i.test(haystack);
  return looksOverflow && (status === undefined || status === 400 || status === 413);
}
