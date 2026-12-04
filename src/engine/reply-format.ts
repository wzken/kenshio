import type { ReplyContent, RichMessageParts } from '../contracts.ts';
import type { ReferenceLimits } from './reference-context.ts';
import { createDeadline, raceWithSignal, timeoutOf } from './timeout.ts';

/**
 * 流水线（v2 `PipelineService`）仍在使用的纯工具函数。
 *
 * v2.1.11 清理后只保留「工具结果格式化 / 超时 / 配置」三件事：
 * 分段发送、历史裁剪、decider 链、提示词拼装等 v1 执行链逻辑随
 * `llm-loop.ts` / `session-queue.ts` 一并删除，回复装饰改由
 * `src/engine/nodes/decorate-effects.ts` 与 `reason-loop.ts` 负责。
 */

export interface PipelineRuntimeConfig {
  /** 钩子/守卫/回合规则的统一超时（毫秒）。 */
  hookTimeoutMs: number;
  /** 无权限指令是否回一句提示。 */
  noPermissionReply: boolean;
  /** v2 SafetyGate 拦截词；在全部守卫之前执行，任何插件都不能绕过。 */
  blockedWords: readonly string[];
  safetyReplyText: string;
  /** 同人连发碎句合并窗（毫秒，0 = 关闭）。 */
  debounceMs: number;
  maxToolTurns: number;
  llmTimeoutMs: number;
  toolResultMaxChars: number;
  /** 指令及聊天唤醒的起始前缀。 */
  wakePrefixes: readonly string[];
  /** 选填，接在唤醒前缀后才能发起普通聊天。 */
  chatWakePrefix: string;
  /** 私聊和网页私聊是否要求唤醒前缀。 */
  privateWakePrefixRequired: boolean;
  /** 群聊中无需 @ 即可唤醒 Bot 的名字/短语。 */
  wakeWords: readonly string[];
  /** 群聊唤醒冷却（毫秒，0 = 关闭）。 */
  cooldownMs: number;
  replyPrefix: string;
  segmentedReply: boolean;
  forwardThreshold: number;
  replyWithMention: boolean;
  displayReasoningText: boolean;
  showToolUseStatus: boolean;
  /** 工具结束后向前端附带脱敏、截断后的结果摘要。 */
  showToolCallResult: boolean;
  emptyReplyFallback: string;
  /** 群聊中是否忽略 @全体成员 唤醒。 */
  ignoreAtAll: boolean;
  /** 群聊内部会话是否按 platform:group:groupId:userId 隔离。 */
  uniqueSession: boolean;
  /** 群聊空 @Bot 后是否开启同发送者接续窗口。 */
  emptyMentionWaiting: boolean;
  /** 空 @Bot 建立等待窗口时是否发送一条等待提示。 */
  emptyMentionWaitingNeedReply: boolean;
  /** 出站正文是否复用同一份 blockedWords 策略。 */
  alsoUseInResponse: boolean;
  /** 引用/合并转发展开护栏。 */
  reference: ReferenceLimits;
  /** Segment 4 当前刺激的裁剪选项；S1 永远不会读取这些字段。 */
  segment4: Segment4RuntimeConfig;
}

export interface Segment4RuntimeConfig {
  datetimeSystemPrompt: boolean;
  identifier: boolean;
  groupNameDisplay: boolean;
  promptPrefix: string;
}

export interface StageTimer {
  name: string;
  ms: number;
  note?: string;
}

/** withTimeout 超时专用错误：调用方据此区分「超时降级」与「监听器自身抛错」。 */
export class HookTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`Hook "${label}" timed out after ${timeoutMs}ms`);
    this.name = 'HookTimeoutError';
  }
}

export function withTimeout<T>(
  label: string,
  timeoutMs: number,
  fn: () => T | Promise<T>,
): Promise<T> {
  const deadline = createDeadline(undefined, timeoutMs, 'HOOK');
  return raceWithSignal(Promise.resolve().then(fn), deadline.signal)
    .catch((error: unknown) => {
      if (timeoutOf(deadline.signal, 'HOOK')) throw new HookTimeoutError(label, timeoutMs);
      throw error;
    })
    .finally(deadline.dispose);
}

export function clampToolResult(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…（结果过长已截断）`;
}

/** 回复正文（含合并转发节点文本）；工具结果只需自然语言，不回灌路径/JSON。 */
function extractReplyText(reply: ReplyContent): string {
  if (typeof reply === 'string') return reply;
  const parts: string[] = [];
  if (reply.text) parts.push(reply.text);
  for (const node of reply.forwardNodes ?? []) {
    const nodeText = node.text?.trim();
    if (!nodeText) continue;
    const label = node.name?.trim();
    parts.push(label ? `[${label}]: ${nodeText}` : nodeText);
  }
  return parts.join('\n');
}

/** 是否包含文字/图片/视频之外的富消息段。 */
function hasRichParts(reply: ReplyContent): boolean {
  if (typeof reply === 'string') return false;
  const rich = (obj: RichMessageParts): boolean =>
    (obj.ats?.length ?? 0) > 0 || (obj.faces?.length ?? 0) > 0 || (obj.records?.length ?? 0) > 0
    || (obj.files?.length ?? 0) > 0 || (obj.jsonCards?.length ?? 0) > 0
    || (obj.shares?.length ?? 0) > 0;
  return rich(reply) || (reply.forwardNodes ?? []).some(rich);
}

export function formatToolResultForLlm(result: string | ReplyContent): {
  content: string;
  images: string[];
} {
  if (typeof result === 'string') {
    return { content: result, images: [] };
  }
  const nodeImages = (result.forwardNodes ?? []).flatMap((n) => n.images ?? []);
  const images = [...(Array.isArray(result.images) ? result.images : []), ...nodeImages];
  // 视频同样算作"工具有产出"，避免只返回视频时被当成空结果丢弃
  const hasVideos =
    (Array.isArray(result.videos) && result.videos.length > 0) ||
    (result.forwardNodes ?? []).some((n) => (n.videos?.length ?? 0) > 0);
  const extracted = extractReplyText(result);
  const text =
    extracted ||
    (images.length > 0 ? `[工具已生成 ${images.length} 张图片]` : '') ||
    (hasVideos ? '[工具已生成视频]' : '') ||
    (hasRichParts(result) ? '[工具已发送富消息（表情/语音/文件/卡片）]' : '');
  return { content: text, images };
}
