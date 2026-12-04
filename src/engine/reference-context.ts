import type {
  PlatformManager,
  PlatformReferenceOptions,
  ResolvedForwardNode,
  ResolvedReplyMessage,
} from '../contracts.ts';

/**
 * 引用/合并转发按需展开器（v2.1.1）。
 *
 * 调用契约：只能由 TurnRunner 在 Wake/Governance/Safety 全部通过后调用。
 * 归一化阶段只保留 replyToId / forwardIds，绝不触发网络。
 * 本模块自带四重护栏：深度、环路、节点数、总字数；任何上游异常都降级为中文占位。
 */

export interface ReferenceLimits {
  /** 消息组件链深度上限；默认 4。 */
  maxChainDepth: number;
  /** 合并转发顶层算第 1 层；默认 6。 */
  maxForwardDepth: number;
  /** 单次最多拉取/展开的合并转发节点；默认 32。 */
  maxForwardNodes: number;
  /** 注入模型的引用图片上限；默认 20。 */
  maxImages: number;
  maxExpandedChars: number;
  /** 单次拉取上限；默认 3s。 */
  perFetchTimeoutMs: number;
  /** 整体预算；默认 5s。 */
  overallTimeoutMs: number;
  /** 拉取失败时是否写 warn；默认 false（AstrBot 对齐）。 */
  warnOnActionFailure: boolean;
}

export const DEFAULT_REFERENCE_LIMITS: ReferenceLimits = {
  maxChainDepth: 4,
  maxForwardDepth: 6,
  maxForwardNodes: 32,
  maxImages: 20,
  maxExpandedChars: 4000,
  perFetchTimeoutMs: 3000,
  overallTimeoutMs: 5000,
  warnOnActionFailure: false,
};

export interface ReferenceExpandInput {
  platform: PlatformManager;
  adapterId: string;
  replyToId?: string;
  forwardIds?: readonly string[];
  /** 原始事件/卡片（可选）：`get_forward_msg` 失败时用于解析 `com.tencent.multimsg` 兜底。 */
  raw?: unknown;
  signal?: AbortSignal;
  limits?: Partial<ReferenceLimits>;
  log?: { warn(message: string, error?: unknown): void };
}

export interface ReferenceExpansion {
  readonly text: string;
  /** 已解析出的引用/转发图片 URL；按运行时上限裁剪，供 TurnRunner 透传 vision 续轮。 */
  readonly images: readonly string[];
}

const TRUNCATED = '[...内容过长已截断]';
const UNAVAILABLE_REPLY = '[引用消息不可用]';
const UNAVAILABLE_FORWARD = '[合并转发内容已过期或拉取失败]';
const DEEPER_OMITTED = '[更深层合并转发已省略]';
const CYCLE_OMITTED = '[循环合并转发已省略]';
const NODE_LIMIT = (remaining: number): string => `[合并转发节点数已达上限，剩余 ${remaining} 条已省略]`;
const SPOOFED_TAG_RE = /<\/?\s*(?:qq_verified_components|qq_message_id)\b[^>]*>/gi;

/** 引用/转发原文同样可能携带用户手打的伪造标签：展开后必须与正文同一清洗边界。 */
function stripSpoofedTags(value: string): string {
  SPOOFED_TAG_RE.lastIndex = 0;
  return value.replace(SPOOFED_TAG_RE, '');
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

export function normalizeReferenceLimits(input?: Partial<ReferenceLimits>): ReferenceLimits {
  return {
    maxChainDepth: clampInt(input?.maxChainDepth, DEFAULT_REFERENCE_LIMITS.maxChainDepth, 1, 8),
    maxForwardDepth: clampInt(input?.maxForwardDepth, DEFAULT_REFERENCE_LIMITS.maxForwardDepth, 1, 8),
    maxForwardNodes: clampInt(input?.maxForwardNodes, DEFAULT_REFERENCE_LIMITS.maxForwardNodes, 1, 100),
    maxImages: clampInt(input?.maxImages, DEFAULT_REFERENCE_LIMITS.maxImages, 0, 100),
    maxExpandedChars: clampInt(input?.maxExpandedChars, DEFAULT_REFERENCE_LIMITS.maxExpandedChars, 100, 20_000),
    perFetchTimeoutMs: clampInt(input?.perFetchTimeoutMs, DEFAULT_REFERENCE_LIMITS.perFetchTimeoutMs, 50, 10_000),
    overallTimeoutMs: clampInt(input?.overallTimeoutMs, DEFAULT_REFERENCE_LIMITS.overallTimeoutMs, 50, 30_000),
    warnOnActionFailure: input?.warnOnActionFailure === true,
  };
}

function mediaSuffix(images?: readonly string[], flags?: readonly string[]): string {
  const parts: string[] = [];
  if (images?.length) parts.push(`[图片×${images.length}]`);
  for (const flag of flags ?? []) parts.push(`[${flag}]`);
  return parts.length ? ` ${parts.join(' ')}` : '';
}

function replyLine(reply: ResolvedReplyMessage): string {
  const sender = stripSpoofedTags(reply.senderName ?? reply.senderId ?? '未知');
  const text = formatReferenceText(reply.text ?? '');
  const suffix = mediaSuffix(reply.images, reply.flags);
  if (!text && !suffix) return `[引用消息] ${sender}：${UNAVAILABLE_REPLY}`;
  return `[引用消息] ${sender}：${text}${suffix}`;
}

function forwardLine(node: ResolvedForwardNode, index: number): string {
  const sender = stripSpoofedTags(node.senderName ?? '匿名');
  const text = formatReferenceText(node.text ?? '');
  const suffix = mediaSuffix(node.images, node.flags);
  return `${index}. ${sender}：${text || '[非文本内容]'}${suffix}`;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function compact(value: unknown, maxChars = 300): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function decodeCqValue(value: string): string {
  return value
    .replace(/&#91;/gi, '[')
    .replace(/&#93;/gi, ']')
    .replace(/&#44;/gi, ',')
    .replace(/&amp;/gi, '&');
}

function extractCqJsonPayloads(value: string): string[] {
  const payloads: string[] = [];
  for (const match of value.matchAll(/\[CQ:json,([^\]]*)\]/gi)) {
    const args = match[1] ?? '';
    const dataIndex = args.toLowerCase().indexOf('data=');
    if (dataIndex < 0) continue;
    const payload = decodeCqValue(args.slice(dataIndex + 5)).trim();
    if (payload) payloads.push(payload);
  }
  return payloads;
}

function collectJsonCardCandidates(value: unknown, output: unknown[], depth = 0): void {
  if (depth > 5 || value === undefined || value === null) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{')) {
      try {
        collectJsonCardCandidates(JSON.parse(trimmed), output, depth + 1);
      } catch {}
    }
    for (const payload of extractCqJsonPayloads(trimmed)) {
      collectJsonCardCandidates(payload, output, depth + 1);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 50)) {
      collectJsonCardCandidates(item, output, depth + 1);
    }
    return;
  }
  const record = recordOf(value);
  if (!record) return;
  if (record.app !== undefined || record.prompt !== undefined || record.meta !== undefined) {
    output.push(record);
    return;
  }
  if (record.type === 'json') {
    const data = recordOf(record.data);
    collectJsonCardCandidates(data?.data ?? record.data, output, depth + 1);
    return;
  }
  if (record.message !== undefined) {
    collectJsonCardCandidates(record.message, output, depth + 1);
  }
  if (record.data !== undefined) {
    collectJsonCardCandidates(record.data, output, depth + 1);
  }
}

/**
 * QQ 合并转发 JSON 卡片兜底：部分客户端（尤其移动端/多消息合并）在 `get_forward_msg`
 * 失败时仍会把 `com.tencent.multimsg` 塞进 JSON 段，至少能给出可读摘要而不是空气。
 */
export function extractMultimsgSummary(raw: unknown): string | undefined {
  const candidates: unknown[] = [];
  collectJsonCardCandidates(raw, candidates);
  for (const candidate of candidates) {
    const root = recordOf(candidate);
    if (!root) continue;
    const app = compact(root.app);
    const prompt = compact(root.prompt);
    const meta = recordOf(root.meta) ?? recordOf(root.data);
    const detail = meta ? recordOf(meta.detail_1) ?? recordOf(meta.detail) ?? recordOf(meta.news) : undefined;
    const looksLikeMultimsg =
      app === 'com.tencent.multimsg' ||
      (prompt?.includes('[聊天记录]') ?? false) ||
      Boolean(detail && (detail.resid || detail.summary || detail.title));
    if (!looksLikeMultimsg) continue;
    const title = compact(detail?.title) ?? compact(prompt) ?? '聊天记录';
    const summary = compact(detail?.summary) ?? compact(detail?.desc);
    const count = compact(detail?.count);
    const parts = [title, summary, count ? `${count} 条` : undefined].filter(Boolean);
    return stripSpoofedTags(`[合并转发] ${parts.join(' | ')}`).replace(/\s+/g, ' ').trim();
  }
  return undefined;
}

function formatReferenceText(raw: string): string {
  const multimsg = extractMultimsgSummary(raw);
  if (multimsg) return stripSpoofedTags(multimsg);
  return stripSpoofedTags(raw).replace(/\s+/g, ' ').trim();
}

function httpUrlOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const url = value.trim();
  if (!/^https?:\/\//i.test(url)) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

function imageUrlFromAction(value: unknown): string | undefined {
  const root = recordOf(value);
  if (!root) return undefined;
  const data = recordOf(root.data);
  return httpUrlOf(root.url) ?? httpUrlOf(data?.url) ?? httpUrlOf(root.file) ?? httpUrlOf(data?.file);
}

function timeoutPromise<T>(task: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
  });
  return Promise.race([task, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function expandMessageReferences(input: ReferenceExpandInput): Promise<ReferenceExpansion> {
  const { platform, adapterId, replyToId } = input;
  const forwardIds = [...new Set((input.forwardIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
  if ((!replyToId && forwardIds.length === 0) || !platform || !adapterId) return { text: '', images: [] };

  const limits = normalizeReferenceLimits(input.limits);
  const warnFailure = (message: string, error: unknown): void => {
    if (limits.warnOnActionFailure) input.log?.warn(message, error);
  };
  const deadline = Date.now() + limits.overallTimeoutMs;
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(input.signal?.reason);
  if (input.signal?.aborted) controller.abort(input.signal.reason);
  else input.signal?.addEventListener('abort', onAbort, { once: true });
  const overallTimer = setTimeout(() => controller.abort(new Error('reference budget exceeded')), limits.overallTimeoutMs);
  overallTimer.unref?.();

  const lines: string[] = [];
  const images: string[] = [];
  const imageSeen = new Set<string>();
  let usedChars = 0;
  let truncated = false;
  let omittedNodes = 0;
  let imageActionTried = false;

  const collectImages = (candidates: readonly string[] | undefined): void => {
    const hasPendingImageAction =
      !imageActionTried &&
      (candidates ?? []).some((candidate) => {
        const item = candidate.trim();
        return Boolean(item) && !httpUrlOf(item);
      });
    const limit = Math.max(0, limits.maxImages - (hasPendingImageAction ? 1 : 0));
    for (const candidate of candidates ?? []) {
      if (images.length >= limit) return;
      const url = httpUrlOf(candidate);
      if (url && !imageSeen.has(url)) {
        imageSeen.add(url);
        images.push(url);
      }
    }
  };

  /** 仅当解析结果里出现非 http 的图片标识时，按需调一次 get_image；绝不提前跑重型动作。 */
  const resolveImageRefs = async (candidates: readonly string[] | undefined): Promise<void> => {
    if (imageActionTried || images.length >= limits.maxImages) return;
    const pending = (candidates ?? [])
      .map((item) => item.trim())
      .filter((item) => item && !httpUrlOf(item));
    if (pending.length === 0) return;
    imageActionTried = true;
    try {
      const resolved = await timeoutPromise(
        platform.callRawAction(adapterId, 'get_image', { file: pending[0] }, resolveOptions()),
        Math.max(1, Math.min(limits.perFetchTimeoutMs, deadline - Date.now())),
      );
      const url = imageUrlFromAction(resolved);
      if (url && !imageSeen.has(url) && images.length < limits.maxImages) {
        imageSeen.add(url);
        images.push(url);
      }
    } catch (error) {
      warnFailure('引用图片解析失败（已降级）', error);
    }
  };

  const append = (line: string): boolean => {
    if (truncated) return false;
    const cost = line.length + (lines.length > 0 ? 1 : 0);
    if (usedChars + cost > Math.max(0, limits.maxExpandedChars - TRUNCATED.length)) {
      truncated = true;
      return false;
    }
    lines.push(line);
    usedChars += cost;
    return true;
  };

  const resolveOptions = (): PlatformReferenceOptions => ({
    signal: controller.signal,
    timeoutMs: Math.max(1, Math.min(limits.perFetchTimeoutMs, deadline - Date.now())),
  });

  if (replyToId) {
    if (Date.now() >= deadline || controller.signal.aborted) {
      append(UNAVAILABLE_REPLY);
    } else {
      let reply: ResolvedReplyMessage | undefined;
      try {
        reply = await timeoutPromise(
          platform.resolveReplyMessage(adapterId, replyToId, resolveOptions()),
          Math.max(1, Math.min(limits.perFetchTimeoutMs, deadline - Date.now())),
        );
      } catch (error) {
        warnFailure('引用消息展开失败（已降级）', error);
      }
      append(reply ? replyLine(reply) : UNAVAILABLE_REPLY);
      if (reply) {
        collectImages(reply.images);
        await resolveImageRefs(reply.images);
      }
    }
  }

  if (forwardIds.length > 0) {
    const visited = new Set<string>();
    let nodeCount = 0;
    const walk = async (forwardId: string, depth: number): Promise<void> => {
      if (truncated || nodeCount >= limits.maxForwardNodes) {
        omittedNodes += 1;
        return;
      }
      if (visited.has(forwardId)) {
        append(CYCLE_OMITTED);
        return;
      }
      if (depth > limits.maxForwardDepth) {
        append(DEEPER_OMITTED);
        return;
      }
      visited.add(forwardId);

      let nodes: readonly ResolvedForwardNode[] | undefined;
      try {
        nodes = await timeoutPromise(
          platform.resolveForwardMessage(adapterId, forwardId, resolveOptions()),
          Math.max(1, Math.min(limits.perFetchTimeoutMs, deadline - Date.now())),
        );
      } catch (error) {
        warnFailure('合并转发展开失败（已降级）', error);
      }
      if (!nodes || nodes.length === 0) {
        const fallback = extractMultimsgSummary(input.raw);
        append(stripSpoofedTags(fallback ?? UNAVAILABLE_FORWARD));
        return;
      }
      if (depth === 1) append(`[合并转发]`);

      for (const node of nodes) {
        if (nodeCount >= limits.maxForwardNodes) {
          omittedNodes += 1;
          continue;
        }
        nodeCount += 1;
        append(forwardLine(node, nodeCount));
        collectImages(node.images);
        await resolveImageRefs(node.images);
        if (truncated) return;
        const nested = [
          ...(node.forwardId ? [node.forwardId] : []),
          ...(node.forwardIds ?? []),
        ].filter(Boolean);
        for (const child of nested) {
          if (depth >= limits.maxForwardDepth) {
            append(DEEPER_OMITTED);
            break;
          }
          await walk(child, depth + 1);
          if (truncated) return;
        }
      }
    };

    for (const id of forwardIds) {
      await walk(id, 1);
      if (truncated) break;
    }
    if (omittedNodes > 0) append(NODE_LIMIT(omittedNodes));
  }

  clearTimeout(overallTimer);
  input.signal?.removeEventListener('abort', onAbort);
  controller.abort();

  if (truncated) lines.push(TRUNCATED);
  return { text: lines.join('\n'), images };
}
