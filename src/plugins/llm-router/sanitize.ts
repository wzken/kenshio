import fs from 'node:fs';
import path from 'node:path';
import type { ChatMessage, ContentPart, ToolCall } from '../../contracts.ts';
import type { EndpointProtocol, ModelCapabilities } from './catalog.ts';

export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export type ImageResizerFn = (
  input: { buffer: Buffer; mimeType: string; maxEdge: number },
) => Promise<{ buffer: Buffer; mimeType: string }>;

// A symbol cannot accidentally be serialized as an OpenAI tool field.
export const geminiIdFromProvider = Symbol('geminiIdFromProvider');

export function isGeminiCallId(value: unknown): value is string {
  return typeof value === 'string' && /^[!-~]+$/.test(value);
}

export interface OpenAiToolCallWire {
  [geminiIdFromProvider]?: true;
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAiWireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content:
    | string
    | Array<
        | { type: 'text'; text: string }
        | { type: 'image_url'; image_url: { url: string } }
      >;
  tool_call_id?: string;
  name?: string;
  tool_calls?: OpenAiToolCallWire[];
  /** 同轮 assistant 思考内容；仅由 OpenAI 驱动按 capabilities.reasoning 决定是否回传。 */
  reasoning?: string;
}

interface ImageSanitizeOptions {
  maxImageEdge: number;
  maxImageBytes: number;
  allowedPrefixes: string[];
  imageResizer?: ImageResizerFn;
}

function detectImageMimeFromMagic(buf: Buffer): string | undefined {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return undefined;
}

function resolveAllowedPrefixes(allowedImageDirs?: string[]): string[] {
  if (!Array.isArray(allowedImageDirs) || allowedImageDirs.length === 0) return [];
  const prefixes: string[] = [];
  for (const dir of allowedImageDirs) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    try {
      const realDir = fs.realpathSync(dir);
      const prefix = realDir.endsWith(path.sep) ? realDir : `${realDir}${path.sep}`;
      if (!prefixes.includes(prefix)) prefixes.push(prefix);
    } catch {
      // Directory does not exist yet; cannot contain any existing realpath
    }
  }
  return prefixes;
}

function readValidatedLocalImage(
  rawPath: string,
  allowedPrefixes: string[],
  maxImageBytes: number,
): { buffer: Buffer; mimeType: string } | undefined {
  if (allowedPrefixes.length === 0) return undefined;
  let fd: number | undefined;
  try {
    const realFile = fs.realpathSync(rawPath);
    if (!allowedPrefixes.some((prefix) => realFile.startsWith(prefix))) {
      return undefined;
    }

    fd = fs.openSync(realFile, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxImageBytes) {
      return undefined;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(stat.size, 64 * 1024));
    while (true) {
      const bytesRead = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxImageBytes) return undefined;
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }

    const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    const mimeType = detectImageMimeFromMagic(buffer);
    if (!mimeType) return undefined;
    return { buffer, mimeType };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isBlockedRemoteImageHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0].replace(/\.+$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (isPrivateIpv4(host)) return true;
  if (host.includes(':')) {
    return (
      host === '::' ||
      host === '::1' ||
      host.startsWith('::ffff:') ||
      host.startsWith('0:0:0:0:0:ffff:') ||
      /^f[cd][0-9a-f]{2}:/.test(host) ||
      /^fe[89ab][0-9a-f]:/.test(host) ||
      /^0+:0+:0+:0+:0+:0+:0+:[01]$/.test(host)
    );
  }
  return false;
}

function sanitizeRemoteImageUrl(candidate?: string): string | undefined {
  if (typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(trimmed)) {
    return trimmed;
  }
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    if (isBlockedRemoteImageHost(parsed.hostname)) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

async function resolveImageUrl(
  part: { path?: string; url?: string },
  opts: ImageSanitizeOptions,
): Promise<string | undefined> {
  if (part.path) {
    const loaded = readValidatedLocalImage(part.path, opts.allowedPrefixes, opts.maxImageBytes);
    if (!loaded) return undefined;
    let { buffer, mimeType } = loaded;
    if (opts.imageResizer && opts.maxImageEdge > 0) {
      try {
        const resized = await opts.imageResizer({
          buffer,
          mimeType,
          maxEdge: opts.maxImageEdge,
        });
        buffer = resized.buffer;
        mimeType = resized.mimeType;
      } catch {
        return undefined;
      }
    }
    return `data:${mimeType};base64,${buffer.toString('base64')}`;
  }
  return sanitizeRemoteImageUrl(part.url);
}

function flattenContentToText(content: string | ContentPart[]): string {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text) parts.push(part.text);
    } else if (part.type === 'image') {
      parts.push('[图片]');
    }
  }
  return parts.join('\n').trim();
}

async function convertContentForOpenAi(
  content: string | ContentPart[],
  supportsVision: boolean,
  imageOpts: ImageSanitizeOptions,
): Promise<OpenAiWireMessage['content']> {
  if (typeof content === 'string') return content;
  if (!supportsVision) {
    return flattenContentToText(content);
  }

  const out: Array<
    { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
  > = [];

  for (const part of content) {
    if (part.type === 'text') {
      if (part.text) out.push({ type: 'text', text: part.text });
    } else if (part.type === 'image') {
      const url = await resolveImageUrl(part, imageOpts);
      if (url) {
        out.push({ type: 'image_url', image_url: { url } });
      } else {
        out.push({ type: 'text', text: '[图片]' });
      }
    }
  }

  if (out.length === 0) return '';
  if (out.every((p) => p.type === 'text')) {
    return out.map((p) => (p as { type: 'text'; text: string }).text).join('\n');
  }
  return out;
}

function serializeToolArgs(args: unknown): string {
  if (args === undefined) return '{}';
  try {
    return JSON.stringify(args) ?? '{}';
  } catch {
    return '{}';
  }
}

/** 在 wire content 末尾追加一段文本（保留已有文本/图片块顺序）。 */
function appendTextToWireContent(
  content: OpenAiWireMessage['content'],
  text: string,
): OpenAiWireMessage['content'] {
  if (typeof content === 'string') return content.trim() ? `${content}\n${text}` : text;
  return [...content, { type: 'text', text }];
}

/**
 * Capability-aware message sanitization for OpenAI-compatible endpoints:
 * - Enforces realpath whitelist, byte limit, and magic-byte validation on local image paths.
 * - Downgrades image blocks to "[图片]" when target model does not support vision or file is invalid.
 * - Uses only actual assistant.toolCalls; never invents a call to match a result.
 * - Flattens tool messages to user text when target model does not support tools or when orphaned.
 * - Downgrades dangling assistant.toolCalls (no matching tool result right after) to text markers,
 *   mirroring the Anthropic/Gemini drivers so interrupted/trimmed history never triggers HTTP 400.
 */
export async function buildSanitizedOpenAiMessages(params: {
  systemPrompt?: string;
  messages: ChatMessage[];
  capabilities: ModelCapabilities;
  maxImageEdge: number;
  maxImageBytes?: number;
  allowedImageDirs?: string[];
  imageResizer?: ImageResizerFn;
  /**
   * 目标协议：Anthropic/Gemini 驱动自己会把悬空 tool_calls 降级成文本块，
   * 因此只有 OpenAI 兼容端点（与未指定协议的直接调用）在这里清理，避免重复降级。
   */
  protocol?: EndpointProtocol;
}): Promise<OpenAiWireMessage[]> {
  const { systemPrompt, messages, capabilities, maxImageEdge, imageResizer } = params;
  const flattenDanglingToolCalls = params.protocol === undefined || params.protocol === 'openai';
  const imageOpts: ImageSanitizeOptions = {
    maxImageEdge,
    maxImageBytes: Math.max(1, Math.floor(params.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES)),
    allowedPrefixes: resolveAllowedPrefixes(params.allowedImageDirs),
    imageResizer,
  };
  const wire: OpenAiWireMessage[] = [];

  if (systemPrompt?.trim()) {
    wire.push({ role: 'system', content: systemPrompt });
  }

  for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
    const msg = messages[msgIdx];
    if (msg.role === 'tool') {
      const textBody = flattenContentToText(msg.content);
      const label = msg.name ? `工具 ${msg.name}` : '工具';

      if (!capabilities.tools) {
        wire.push({ role: 'user', content: `[${label}返回]\n${textBody}` });
        continue;
      }

      // Walk backwards past consecutive tool messages to check if preceded by an assistant turn
      let anchorIdx = wire.length - 1;
      while (anchorIdx >= 0 && wire[anchorIdx].role === 'tool') {
        anchorIdx--;
      }

      if (anchorIdx < 0 || wire[anchorIdx].role !== 'assistant') {
        // Orphan tool message: flatten safely so upstream never throws HTTP 400
        wire.push({ role: 'user', content: `[历史${label}返回]\n${textBody}` });
        continue;
      }

      const callId = msg.toolCallId;
      const call = wire[anchorIdx].tool_calls?.find(tc => tc.id === callId);
      if (!callId || !call || (msg.name && msg.name !== call.function.name)) throw new Error('工具结果与助手调用不匹配');

      wire.push({
        role: 'tool',
        tool_call_id: callId,
        name: call.function.name,
        content: textBody,
      });
      continue;
    }

    const content = await convertContentForOpenAi(msg.content, capabilities.vision, imageOpts);
    const wireMsg: OpenAiWireMessage = {
      role: msg.role,
      content,
    };
    if (msg.role === 'assistant' && typeof msg.reasoning === 'string' && msg.reasoning.trim()) {
      wireMsg.reasoning = msg.reasoning;
    }

    if (
      msg.role === 'assistant' &&
      !capabilities.tools &&
      Array.isArray(msg.toolCalls) &&
      msg.toolCalls.length > 0
    ) {
      const marker = msg.toolCalls
        .map((tc) => `[调用工具 ${tc.name || 'tool'}(${serializeToolArgs(tc.args)})]`)
        .join('\n');
      wireMsg.content = appendTextToWireContent(wireMsg.content, marker);
    }

    if (
      msg.role === 'assistant' &&
      capabilities.tools &&
      Array.isArray(msg.toolCalls) &&
      msg.toolCalls.length > 0
    ) {
      const toWireCall = (tc: ToolCall): OpenAiToolCallWire => ({
        id: tc.id,
        ...(params.protocol === 'gemini' && tc.geminiCallId === tc.id && isGeminiCallId(tc.id)
          ? { [geminiIdFromProvider]: true as const } : {}),
        type: 'function',
        function: {
          name: tc.name || 'tool',
          arguments: serializeToolArgs(tc.args),
        },
      });
      if (!flattenDanglingToolCalls) {
        // Anthropic/Gemini 驱动自己会把悬空 tool_calls 降级成文本块，这里保持原样透传。
        wireMsg.tool_calls = msg.toolCalls.map(toWireCall);
      } else {
        // OpenAI 兼容端点要求 tool_calls 后紧跟对应 tool 结果，否则直接 400。
        // 只有紧跟此 assistant 的 tool 消息才算合法配对；悬空调用降级为文本标记，
        // 保留"曾请求过工具"的上下文（与 Anthropic/Gemini 的既有做法一致）。
        const answeredCallIds = new Set<string>();
        for (let j = msgIdx + 1; j < messages.length && messages[j].role === 'tool'; j++) {
          const id = messages[j].toolCallId;
          if (id) answeredCallIds.add(id);
        }
        const keptCalls: OpenAiToolCallWire[] = [];
        const danglingCalls: OpenAiToolCallWire[] = [];
        for (const tc of msg.toolCalls) {
          const wireCall = toWireCall(tc);
          if (tc.id && answeredCallIds.has(tc.id)) keptCalls.push(wireCall);
          else danglingCalls.push(wireCall);
        }
        if (keptCalls.length > 0) wireMsg.tool_calls = keptCalls;
        if (danglingCalls.length > 0) {
          const marker = danglingCalls
            .map((tc) => `[调用工具 ${tc.function.name}(${tc.function.arguments})]`)
            .join('\n');
          wireMsg.content = appendTextToWireContent(wireMsg.content, marker);
        }
      }
    }

    wire.push(wireMsg);
  }

  return wire;
}
