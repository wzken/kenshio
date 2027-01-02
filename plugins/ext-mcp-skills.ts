import { definePlugin } from '#kenshio/sdk';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import {
  Context,
  fetchPublicHttp,
  isIpLiteral,
  isPrivateAddress,
  pluginLogger,
  PublicHttpBlockedError,
  resolveHostAddresses,
  writeJsonAtomic,
  type JsonSchema,
  type PluginConfigSchema,
  type ToolSpec,
  type WebuiRequest,
  type WebuiResponse,
} from '#kenshio/sdk';

export const { name, inject, apply, packageId } = definePlugin('ext-mcp-skills', { required: ['pipeline', 'webui'], optional: ['storage'] }, setup);

export const schema: PluginConfigSchema = {
  title: '远程 MCP 与 Agent Skills 扩展桥',
  fields: {
    mcpTimeoutMs: { type: 'number', label: 'MCP 调用超时 (ms)', default: 12000 },
    maxSkillChars: { type: 'number', label: '单次加载技能最大字符数', default: 6000 },
    mcpAllowPrivateHosts: {
      type: 'string[]',
      label: '允许访问的内网 MCP 主机白名单（如 127.0.0.1 / mcp-sidecar；留空拒绝私网与链路本地地址）',
      default: [],
    },
  },
};

export interface McpToolConfig {
  name: string;
  description?: string;
  inputSchema?: JsonSchema;
  enabled?: boolean;
  triggers?: string[];
  resident?: boolean;
  scope?: 'all' | 'group' | 'private';
  adminOnly?: boolean;
  pending?: 'added' | 'changed';
  reviewId?: string;
  previousSignature?: string;
  signature?: string;
  changedFields?: string[];
  outputSchema?: JsonSchema;
  annotations?: JsonSchema;
}

export interface McpServerConfig {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  headers?: Record<string, string>;
  tools: McpToolConfig[];
  autoEnableFirstSync?: true;
  lastSyncAt?: number;
  lastCheckedAt?: number;
  lastOperation?: 'sync' | 'ping' | 'call';
  protocolVersion?: string;
  diff?: { added: string[]; changed: string[]; removed: string[]; truncated: boolean };
  lastError?: string;
  lastPingAt?: number;
  lastLatencyMs?: number;
  transport: 'http' | 'sse' | 'streamable-http';
}

export interface SkillEntry {
  id: string;
  name: string;
  description: string;
  content: string;
  body: string;
  enabled: boolean;
  source: 'webui' | 'disk';
  filePath?: string;
  updatedAt?: number;
  revision?: number;
  version?: string;
  fingerprint?: string;
  changes?: string[];
}

/** 路由/工具层可以安全回传给用户/模型的校验错误；其余异常统一脱敏。 */
class McpInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpInputError';
  }
}

const ALLOWED_TRANSPORTS = new Set(['http', 'sse', 'streamable-http']);
const MAX_MCP_RESPONSE_BYTES = 1024 * 1024;
const MAX_LIST_PAGES = 64;
const MAX_REDIRECT_HOPS = 4;
const MAX_SKILL_CONTENT_CHARS = 1_000_000;
const MAX_SKILL_FILE_BYTES = 64 * 1024;
const MAX_SKILL_PACKAGE_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_PACKAGE_FILES = 32;
const MAX_SKILL_UPLOAD_BODY_BYTES = Math.ceil(MAX_SKILL_PACKAGE_BYTES / 3) * 4 + 4096;
const MAX_NAME_CHARS = 100;
const MAX_MCP_RESULT_CHARS = 32 * 1024;
const MAX_TOOLS_PER_SERVER = 64;
const MAX_TOOL_DESCRIPTION_CHARS = 1000;
const MAX_SERVERS = 50;
const MAX_MANAGED_SKILLS = 100;
const SKILLS_CACHE_TTL_MS = 10_000;
const SENSITIVE_HEADER_RE = /(?:auth|token|secret|key|cookie)/i;

const safeId = (value: string): string =>
  value.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'item';

const truncate = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max)}…` : value);

// ---------------------------------------------------------------------------
// URL / 主机安全（SSRF、DNS rebinding、逐跳重定向）
// ---------------------------------------------------------------------------

export function validateMcpUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(raw || '').trim());
  } catch {
    throw new McpInputError('无效的 MCP 服务 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new McpInputError(`仅允许 http/https 远程 MCP 协议，拒绝: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) throw new McpInputError('MCP URL 不能包含用户名或密码');
  if (!parsed.hostname || /[\s%\x00-\x1f]/.test(parsed.hostname)) throw new McpInputError('MCP URL 主机名非法');
  return parsed.toString();
}

/** 私网 / 环回 / 链路本地 / 云元数据地址判定：DNS 解析后逐地址检查，防 DNS rebinding。 */
export function isPrivateMcpAddress(address: string): boolean {
  const value = String(address ?? '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0] ?? '';
  return isPrivateAddress(value);
}

/** 逐跳校验 MCP 目标：字面量 IP 直接判定，域名先 DNS 解析并对每个地址判定；白名单主机显式放行。 */
export async function assertMcpHostAllowed(rawUrl: string, allow: Set<string>): Promise<void> {
  const host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (allow.has(host)) return;

  let addresses: string[];
  if (isIpLiteral(host)) {
    addresses = [host];
  } else {
    try {
      addresses = [...(await resolveHostAddresses(host))];
    } catch {
      throw new McpInputError(`无法解析 MCP 主机: ${host}`);
    }
  }

  if (!addresses.length || addresses.some(isPrivateMcpAddress)) {
    throw new McpInputError(`拒绝访问私网/链路本地 MCP 主机: ${host}`);
  }
}

// ---------------------------------------------------------------------------
// HTTP / JSON-RPC / SSE
// ---------------------------------------------------------------------------

/** 读取响应体并强制大小上限：远端不可信，避免超大数据把内存/上下文打爆。 */
async function readCappedBody(response: Response, max: number): Promise<string> {
  if (!response.body) return (await response.text()).slice(0, max);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        await reader.cancel().catch(() => {});
        throw new McpInputError(`MCP 响应超过大小上限 (${max} bytes)`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    reader.releaseLock();
  }
}

interface JsonRpcReply {
  id?: number | string;
  result?: unknown;
  error?: unknown;
  [key: string]: unknown;
}

interface McpToolPayload {
  content?: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

function eventData(block: string) {
  const lines = block.split(/\r?\n/);
  return {
    event: lines.find(line => line.startsWith('event:'))?.slice(6).trim(),
    data: lines.filter(line => line.startsWith('data:')).map(line => line.replace(/^data: ?/, '')).join('\n'),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function matchingReply(raw: string, id?: number): JsonRpcReply | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return; }
  return (Array.isArray(parsed) ? parsed : [parsed]).find((item: unknown) => isRecord(item)
    && (id === undefined || item.id === id) && (('result' in item) !== ('error' in item))) as JsonRpcReply | undefined;
}

export function parseSseJsonRpc(raw: string, requestId?: number): JsonRpcReply | null {
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const reply = matchingReply(eventData(block).data, requestId);
    if (reply) return reply;
  }
  throw new McpInputError('SSE 响应中未找到匹配的 JSON-RPC 结果');
}

// Each awaited reply (including unrelated events and comments) has its own byte budget.
async function* events(response: Response): AsyncGenerator<ReturnType<typeof eventData>, void, boolean> {
  const reader = response.body?.getReader();
  if (!reader) throw new McpInputError('MCP 事件流为空');
  const decoder = new TextDecoder();
  let buffer = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Disconnected('MCP 事件流已断开');
      bytes += value.byteLength;
      if (bytes > MAX_MCP_RESPONSE_BYTES) throw new McpInputError('MCP 响应超过大小上限');
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const separator = /\r?\n\r?\n/.exec(buffer);
        if (!separator) break;
        const event = eventData(buffer.slice(0, separator.index));
        buffer = buffer.slice(separator.index + separator[0].length);
        if (event.data && (yield event)) bytes = Buffer.byteLength(buffer);
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function sanitizeSkillLabel(value: unknown, fallback: string, maxChars: number): string {
  const cleaned = String(value ?? '')
    .replace(/[`\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
  return cleaned || fallback;
}

export function parseSkillMd(
  raw: string,
  fallbackName = '',
): { name: string; description: string; body: string } {
  const match = String(raw || '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const safeFallback = sanitizeSkillLabel(fallbackName, '', MAX_NAME_CHARS);
  if (!match) return { name: safeFallback, description: '', body: String(raw || '').trim() };

  let skillName = safeFallback;
  let description = '';
  for (const line of match[1]!.split(/\r?\n/)) {
    const entry = line.match(/^\s*([a-zA-Z0-9_-]+)\s*:\s*(.*)\s*$/);
    if (!entry) continue;
    const value = entry[2]!.replace(/^(['"])(.*)\1$/, '$2').trim();
    if (entry[1] === 'name' && value) skillName = sanitizeSkillLabel(value, skillName, MAX_NAME_CHARS);
    else if (entry[1] === 'description' && value) description = sanitizeSkillLabel(value, '', 500);
  }
  return { name: skillName, description, body: match[2]!.trim() };
}

function validateSkillPackagePath(filename: string): void {
  const segments = filename.replace(/\/$/, '').split('/');
  if (!filename || filename.includes('\\') || segments.some((segment) =>
    !segment || segment === '.' || segment === '..' || /[\x00-\x1f<>:"|?*]/.test(segment)
    || /[. ]$/.test(segment) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))) {
    throw new McpInputError('技能包包含不安全的文件路径');
  }
}

function readSkillPackage(filename: string, bytes: Buffer): { directory: string; files: Record<string, Uint8Array> } {
  validateSkillPackagePath(filename);
  if (filename.includes('/') || !/\.(?:md|zip)$/i.test(filename)) throw new McpInputError('仅支持 .md 或 .zip 技能包');
  if (!bytes.length || bytes.length > MAX_SKILL_PACKAGE_BYTES) throw new McpInputError('技能包必须在 2MB 以内且不能为空');
  let files: Record<string, Uint8Array>;
  if (/\.md$/i.test(filename)) {
    files = { 'SKILL.md': bytes };
  } else {
    let end = bytes.length - 22;
    const minimum = Math.max(0, end - 65535);
    while (end >= minimum && (bytes.readUInt32LE(end) !== 0x06054b50 || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length)) end--;
    if (end < minimum) throw new McpInputError('无效的 ZIP 技能包');
    const count = bytes.readUInt16LE(end + 10);
    if (bytes.readUInt32LE(end + 4) !== 0 || bytes.readUInt16LE(end + 8) !== count || count > MAX_SKILL_PACKAGE_FILES * 2) {
      throw new McpInputError('技能包最多包含 32 个文件，且不支持分卷 ZIP');
    }
    let offset = bytes.readUInt32LE(end + 16);
    const centralEnd = offset + bytes.readUInt32LE(end + 12);
    if (centralEnd !== end) throw new McpInputError('无效的 ZIP 目录');
    let total = 0;
    let fileCount = 0;
    let directoryCount = 0;
    const paths = new Set<string>();
    for (let index = 0; index < count; index++) {
      if (offset + 46 > centralEnd || bytes.readUInt32LE(offset) !== 0x02014b50) throw new McpInputError('无效的 ZIP 文件记录');
      const nameLength = bytes.readUInt16LE(offset + 28);
      const next = offset + 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
      if (next > centralEnd) throw new McpInputError('无效的 ZIP 文件记录');
      const entryName = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
      validateSkillPackagePath(entryName);
      const mode = (bytes.readUInt32LE(offset + 38) >>> 16) & 0xf000;
      if ((mode && mode !== 0x8000 && mode !== 0x4000) || (bytes.readUInt16LE(offset + 8) & 1)) {
        throw new McpInputError('技能包不允许符号链接、特殊文件或加密文件');
      }
      const key = entryName.replace(/\/$/, '').toLowerCase();
      if (paths.has(key)) throw new McpInputError('技能包包含重复文件路径');
      paths.add(key);
      if (entryName.endsWith('/')) {
        if (++directoryCount > MAX_SKILL_PACKAGE_FILES) throw new McpInputError('技能包目录数量超过 32 个');
      } else if (++fileCount > MAX_SKILL_PACKAGE_FILES) {
        throw new McpInputError('技能包最多包含 32 个文件');
      }
      total += bytes.readUInt32LE(offset + 24);
      if (total > MAX_SKILL_PACKAGE_BYTES) throw new McpInputError('解压后的技能包超过 2MB');
      offset = next;
    }
    if (offset !== centralEnd) throw new McpInputError('无效的 ZIP 目录');
    files = unzipSync(bytes, { filter: (file) => {
      validateSkillPackagePath(file.name);
      if (file.originalSize > MAX_SKILL_PACKAGE_BYTES) throw new McpInputError('解压后的技能包超过 2MB');
      return !file.name.endsWith('/');
    } });
  }
  const entries = Object.entries(files);
  if (entries.length > MAX_SKILL_PACKAGE_FILES || entries.reduce((total, [, data]) => total + data.length, 0) > MAX_SKILL_PACKAGE_BYTES) {
    throw new McpInputError('技能包超过文件数量或 2MB 大小上限');
  }
  const manuals = entries.filter(([entryName]) => entryName === 'SKILL.md' || entryName.endsWith('/SKILL.md'));
  if (manuals.length !== 1) throw new McpInputError('技能包必须包含且仅包含一个 SKILL.md');
  const [manualPath, manualBytes] = manuals[0]!;
  if (manualBytes.length > MAX_SKILL_FILE_BYTES) throw new McpInputError('SKILL.md 超过 64KB');
  const content = new TextDecoder('utf-8', { fatal: true }).decode(manualBytes);
  const frontMatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  const declaredName = frontMatter?.[1]?.match(/^name:\s*(['"]?)([a-z0-9]+(?:-[a-z0-9]+)*)\1\s*$/m)?.[2];
  const parsed = parseSkillMd(content);
  if (!declaredName || declaredName.length > 64 || parsed.name !== declaredName || !parsed.body) {
    throw new McpInputError('SKILL.md 需要有效的 front matter、名称和正文');
  }
  const prefix = manualPath.slice(0, -'SKILL.md'.length);
  if (prefix && entries.some(([entryName]) => !entryName.startsWith(prefix))) {
    throw new McpInputError('技能包只能包含一个技能目录');
  }
  return { directory: declaredName, files: Object.fromEntries(entries.map(([entryName, data]) => [entryName.slice(prefix.length), data])) };
}

function normalizeTriggers(value: unknown, fallback: string[] = []): string[] {
  const source = Array.isArray(value) ? value : fallback;
  return [...new Set(source
    .map((trigger) => String(trigger).trim())
    .filter((trigger) => trigger.length >= 2))];
}

function normalizeToolConfig(tool: McpToolConfig): McpToolConfig {
  const name = String(tool.name ?? '').trim();
  const description = String(tool.description ?? '').trim().slice(0, MAX_TOOL_DESCRIPTION_CHARS);
  return {
    ...tool,
    name,
    ...(description ? { description } : {}),
    triggers: normalizeTriggers(tool.triggers),
    resident: tool.resident === true,
  };
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_key, item: unknown) => isRecord(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item) ?? 'undefined').digest('hex');
}

const signatureFields = ['description', 'inputSchema', 'outputSchema', 'annotations'] as const;
function signature(tool: McpToolConfig) {
  return digest(signatureFields.map(key => key === 'description' ? tool.description ?? '' : tool[key]));
}

function compareTools(previous: McpToolConfig[], remote: Record<string, unknown>[], truncated: boolean, enableFirst: boolean) {
  const old = new Map(previous.map(tool => [tool.name, tool]));
  const names = new Set<string>();
  const added: string[] = [];
  const changed: string[] = [];
  const tools = remote.map(item => {
    const name = String(item.name).trim();
    if (names.has(safeId(name))) throw new McpInputError('MCP 工具名称重复或冲突');
    names.add(safeId(name));
    const prior = old.get(name);
    old.delete(name);
    const tool: McpToolConfig = {
      name, description: String(item.description ?? '').trim().slice(0, MAX_TOOL_DESCRIPTION_CHARS),
      inputSchema: item.inputSchema as JsonSchema | undefined,
      outputSchema: isRecord(item.outputSchema) ? item.outputSchema : undefined,
      annotations: isRecord(item.annotations) ? item.annotations : undefined,
      resident: prior?.resident === true, adminOnly: prior?.adminOnly, scope: prior?.scope,
      triggers: normalizeTriggers(prior?.triggers, [name, name.replace(/_/g, ' ')]),
    };
    tool.signature = signature(tool);
    if (prior && signature(prior) === tool.signature) return { ...prior, ...tool };
    (prior ? changed : added).push(name);
    if (enableFirst && !prior) return { ...tool, enabled: true };
    tool.enabled = false;
    tool.pending = prior ? 'changed' : 'added';
    tool.reviewId = randomUUID();
    if (prior) {
      tool.previousSignature = signature(prior);
      tool.changedFields = signatureFields.filter(key => digest(prior[key]) !== digest(tool[key]));
    }
    return tool;
  });
  return { tools, diff: { added, changed, removed: [...old.keys()], truncated } };
}

let rpcSequence = 1;

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
class Disconnected extends McpInputError {}

/** One serialized channel per server. The legacy SSE stream outlives individual POST requests. */
class McpChannel {
  server: McpServerConfig;
  allow: Set<string>;
  version?: string;
  session?: string;
  endpoint: string;
  stream?: ReturnType<typeof events>;
  lifetime = new AbortController();
  tail = Promise.resolve();

  constructor(server: McpServerConfig, allow: Set<string>) {
    this.server = server;
    this.allow = allow;
    this.endpoint = server.url;
  }

  async request(method: 'POST' | 'GET' | 'DELETE', signal: AbortSignal, payload?: Record<string, unknown>) {
    let url = validateMcpUrl(this.endpoint);
    const origin = new URL(this.server.url).origin;
    for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
      signal.throwIfAborted();
      const target = new URL(url);
      const sameOrigin = target.origin === origin;
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(this.server.headers ?? {})) {
        if (/^(?:mcp-session-id|mcp-protocol-version|host|content-length|transfer-encoding|accept|content-type)$/i.test(key)) continue;
        if (sameOrigin || !SENSITIVE_HEADER_RE.test(key)) headers[key] = value;
      }
      headers.accept = method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream';
      if (payload) headers['content-type'] = 'application/json';
      if (this.session && sameOrigin) headers['mcp-session-id'] = this.session;
      if (this.version) headers['mcp-protocol-version'] = this.version;
      const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const send = this.allow.has(host) ? fetch : fetchPublicHttp;
      const response = await send(url, {
        method, signal, redirect: 'manual', headers, body: payload ? JSON.stringify(payload) : undefined,
      }).catch((error: unknown) => {
        if (error instanceof PublicHttpBlockedError) throw new McpInputError('拒绝访问私网/链路本地 MCP 主机');
        if (error instanceof TypeError) throw new Disconnected('MCP 网络连接失败');
        throw error;
      });
      if (response.ok) return { response, url };
      void response.body?.cancel().catch(() => {});
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        // Reposting a call can repeat a side effect. Session traffic must also stay on origin.
        if (payload?.method === 'tools/call' || method === 'DELETE') throw new McpInputError('拒绝重定向 MCP 调用');
        url = validateMcpUrl(new URL(location, url).href);
        if (this.server.transport !== 'http' && new URL(url).origin !== origin) {
          throw new McpInputError('拒绝跨源重定向 MCP 会话');
        }
        continue;
      }
      if (this.version && (response.status === 404 || response.status === 410)) {
        throw new Disconnected(`MCP 会话失效（HTTP ${response.status}）`);
      }
      throw new McpInputError(`MCP 服务返回 HTTP ${response.status}`);
    }
    throw new McpInputError('MCP 重定向次数过多');
  }

  async rpc(method: string, params: Record<string, unknown>, signal: AbortSignal) {
    const id = rpcSequence++;
    const notification = method === 'notifications/initialized';
    const { response, url } = await this.request('POST', signal, {
      jsonrpc: '2.0', id: notification ? undefined : id, method, params,
    });
    if (notification) {
      void response.body?.cancel().catch(() => {});
      if (response.status !== 202 && response.status !== 204) throw new McpInputError('MCP 初始化通知未被接受');
      return {};
    }
    if (method === 'initialize' && !this.stream) {
      this.endpoint = url;
      const session = response.headers.get('mcp-session-id');
      if (session !== null && !/^[!-~]{1,1024}$/.test(session)) {
        void response.body?.cancel().catch(() => {});
        throw new McpInputError('无效的 MCP 会话标识');
      }
      this.session = session ?? undefined;
    }
    let reply: JsonRpcReply | undefined;
    if (this.stream || response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
      if (this.stream) void response.body?.cancel().catch(() => {});
      const stream = this.stream ?? events(response);
      try {
        let reset = true;
        while (!reply) {
          const event = await stream.next(reset);
          reset = false;
          if (event.done) throw new Disconnected('MCP 事件流已关闭');
          reply = matchingReply(event.value.data, id);
        }
      } finally {
        if (!this.stream) await stream.return();
      }
    } else {
      reply = matchingReply(await readCappedBody(response, MAX_MCP_RESPONSE_BYTES), id);
    }
    if (!reply || (reply.jsonrpc !== '2.0' && this.server.transport !== 'http')) {
      throw new McpInputError('无效或不匹配的 MCP JSON-RPC 响应');
    }
    if ('error' in reply) {
      const code = isRecord(reply.error) ? reply.error.code : undefined;
      throw new McpInputError(`MCP 调用失败${Number.isInteger(code) ? `（${code}）` : ''}`);
    }
    return reply.result;
  }

  async initialize(signal: AbortSignal) {
    if (this.version || this.server.transport === 'http') return;
    if (this.server.transport === 'sse') {
      const { response, url } = await this.request('GET', this.lifetime.signal);
      if (!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
        void response.body?.cancel().catch(() => {});
        throw new McpInputError('需要旧版 SSE 事件流；直接 POST 请选 HTTP');
      }
      this.stream = events(response);
      const first = await this.stream.next();
      if (first.done || first.value.event !== 'endpoint') throw new McpInputError('SSE 未提供消息端点');
      this.endpoint = validateMcpUrl(new URL(first.value.data, url).href);
      if (new URL(this.endpoint).origin !== new URL(url).origin) throw new McpInputError('拒绝跨源 SSE 消息端点');
    }
    const init = await this.rpc('initialize', {
      protocolVersion: this.stream ? '2024-11-05' : PROTOCOLS[0], capabilities: {},
      clientInfo: { name: 'kenshio', version: '2.3' },
    }, signal);
    if (!isRecord(init) || typeof init.protocolVersion !== 'string' || !PROTOCOLS.includes(init.protocolVersion)) {
      throw new McpInputError('MCP 协议版本不兼容');
    }
    if (!isRecord(init.capabilities) || !isRecord(init.capabilities.tools)) throw new McpInputError('服务未声明 MCP 工具能力');
    this.version = init.protocolVersion;
    await this.rpc('notifications/initialized', {}, signal);
  }

  async list(signal: AbortSignal) {
    const tools: Record<string, unknown>[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let bytes = 0;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const result = await this.rpc('tools/list', cursor ? { cursor } : {}, signal);
      if (!isRecord(result) || !Array.isArray(result.tools)) throw new McpInputError('无效的 MCP 工具列表');
      bytes += Buffer.byteLength(JSON.stringify(result));
      if (bytes > MAX_MCP_RESPONSE_BYTES) throw new McpInputError('工具列表超过大小上限');
      for (const tool of result.tools) {
        if (tools.length === MAX_TOOLS_PER_SERVER) return { tools, truncated: true };
        if (!isRecord(tool) || typeof tool.name !== 'string' || !tool.name.trim()
          || (tool.inputSchema !== undefined && !isRecord(tool.inputSchema))
          || (this.version && !isRecord(tool.inputSchema))) throw new McpInputError('无效的 MCP 工具声明');
        tools.push(tool);
      }
      if (result.nextCursor === undefined || result.nextCursor === null) return { tools, truncated: false };
      if (typeof result.nextCursor !== 'string' || !result.nextCursor || cursors.has(result.nextCursor)) {
        throw new McpInputError('MCP 分页游标无效或重复');
      }
      if (tools.length === MAX_TOOLS_PER_SERVER) return { tools, truncated: true };
      cursor = result.nextCursor;
      cursors.add(cursor);
    }
    throw new McpInputError('MCP 分页次数超过上限');
  }

  async reset() {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    void this.stream?.return().catch(() => {});
    this.stream = undefined;
    const closing = this.session ? this.request('DELETE', AbortSignal.timeout(1500)) : undefined;
    this.session = undefined;
    this.version = undefined;
    this.endpoint = this.server.url;
    if (closing) await closing.then(({ response }) => response.body?.cancel()).catch(() => {});
  }
}

function mcpBlockText(block: unknown): string | undefined {
  if (!isRecord(block)) return;
  const nonEmpty = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim());
  switch (block.type) {
    case 'text': return nonEmpty(block.text) ? block.text : undefined;
    case 'image':
    case 'audio': return nonEmpty(block.data) && nonEmpty(block.mimeType) ? JSON.stringify(block) : undefined;
    case 'resource_link': return nonEmpty(block.uri) && nonEmpty(block.name) ? JSON.stringify(block) : undefined;
    case 'resource': {
      const resource = block.resource;
      if (isRecord(resource) && nonEmpty(resource.uri) && (nonEmpty(resource.text) || nonEmpty(resource.blob))) {
        return JSON.stringify(block);
      }
    }
  }
}

export function formatMcpResult(result: McpToolPayload | string | null | undefined): string {
  const clip = (value: string): string => value.length > MAX_MCP_RESULT_CHARS
    ? `${value.slice(0, MAX_MCP_RESULT_CHARS)}\n...(truncated)`
    : value;
  if (typeof result === 'string') return clip(result);
  const prefix = result?.isError ? 'MCP Error: ' : '';
  const blocks = Array.isArray(result?.content) ? result.content.map(mcpBlockText).filter(Boolean) : undefined;
  if (blocks?.length) return clip(prefix + blocks.join('\n'));
  if (result?.structuredContent != null) return clip(prefix + JSON.stringify(result.structuredContent));
  return clip(prefix + (blocks ? '' : JSON.stringify(result ?? '')));
}

function maskHeaderValue(value: string): string {
  const text = String(value ?? '');
  return text ? `***${text.length > 4 ? text.slice(-4) : ''}` : '';
}

function publicServer(server: McpServerConfig): McpServerConfig & { headersMasked?: boolean } {
  if (!server.headers || !Object.keys(server.headers).length) return server;
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(server.headers)) {
    headers[key] = maskHeaderValue(value);
  }
  return { ...server, headers, headersMasked: true };
}

function isPathWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

function setup(ctx: Context, config: Record<string, unknown> = {}): void {
  const log = pluginLogger(ctx, name);
  const mcpTimeoutMs = Math.min(120_000, Math.max(500, Number(config.mcpTimeoutMs) || 12_000));
  const maxSkillChars = Math.max(100, Number(config.maxSkillChars) || 6000);
  const privateAllow = new Set(
    (Array.isArray(config.mcpAllowPrivateHosts) ? config.mcpAllowPrivateHosts : [])
      .map((host) => String(host).trim().toLowerCase())
      .filter(Boolean),
  );

  const configText = (key: string): string => (typeof config[key] === 'string' ? String(config[key]) : '');
  const storage = ctx.get('storage');
  const hostDataDir = configText('__dataDir') || storage?.dataDir || path.resolve('data');
  const dataDir =
    configText('dataDir') ||
    configText('__dataDir') ||
    storage?.pluginDataDir(name) ||
    path.join(hostDataDir, 'plugin-data', name);
  const diskSkillsDir = configText('__skillsDir') || configText('skillsDir') || path.join(hostDataDir, 'skills');

  const mcpFile = path.join(dataDir, 'mcp-servers.json');
  const skillsFile = path.join(dataDir, 'skills.json');

  const persisted = new Map<string, string | undefined>();
  function readFile(file: string) {
    try { return fs.readFileSync(file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
  function readArray<T extends { id: string }>(file: string, max: number, valid: (item: T) => boolean): T[] {
    const raw = readFile(file);
    persisted.set(file, raw);
    if (raw === undefined) return [];
    try {
      const items: unknown = JSON.parse(raw);
      if (Array.isArray(items) && items.length <= max && items.every(item => isRecord(item)
        && typeof item.id === 'string' && item.id && valid(item as T))
        && new Set(items.map(item => item.id)).size === items.length) return items;
    } catch { /* never echo raw credentials */ }
    throw new Error(`${path.basename(file)} 格式无效，已拒绝加载`);
  }
  const writeJson = (file: string, value: unknown): void => {
    if (readFile(file) !== persisted.get(file)) throw new Error(`${path.basename(file)} 已变化，拒绝覆盖`);
    writeJsonAtomic(file, value);
    persisted.set(file, readFile(file));
  };

  const servers = readArray<McpServerConfig>(mcpFile, MAX_SERVERS, server =>
    typeof server.name === 'string' && typeof server.url === 'string' && typeof server.enabled === 'boolean'
    && ALLOWED_TRANSPORTS.has(server.transport) && Array.isArray(server.tools) && server.tools.length <= MAX_TOOLS_PER_SERVER
    && (server.autoEnableFirstSync === undefined || (server.enabled && server.autoEnableFirstSync === true
      && !server.tools.length && server.lastSyncAt === undefined && server.diff === undefined))
    && (server.headers === undefined || (isRecord(server.headers) && Object.values(server.headers).every(v => typeof v === 'string')))
    && server.tools.every(tool => typeof tool?.name === 'string' && tool.name && typeof tool.enabled === 'boolean'
      && tool.signature === signature(tool) && typeof tool.resident === 'boolean' && Array.isArray(tool.triggers)
      && tool.triggers.every(t => typeof t === 'string') && (tool.adminOnly === undefined || typeof tool.adminOnly === 'boolean')
      && (tool.scope === undefined || ['all', 'group', 'private'].includes(tool.scope))
      && (tool.pending === undefined ? tool.reviewId === undefined : (tool.pending === 'added' || tool.pending === 'changed')
        && !tool.enabled && typeof tool.reviewId === 'string' && tool.reviewId.length > 0)));
  const managedSkills = readArray<SkillEntry & { revision: number }>(skillsFile, MAX_MANAGED_SKILLS, skill =>
    skill.source === 'webui' && typeof skill.name === 'string' && typeof skill.description === 'string'
    && typeof skill.content === 'string' && typeof skill.body === 'string' && typeof skill.enabled === 'boolean'
    && Number.isSafeInteger(skill.updatedAt) && Number.isSafeInteger(skill.revision) && skill.revision > 0
    && Array.isArray(skill.changes) && skill.changes.every(key => typeof key === 'string'));
  const mcpDisposers: Array<() => void> = [];
  const registered = new WeakMap<McpToolConfig, ToolSpec>();
  const channels = new Map<McpServerConfig, McpChannel>();
  const stopping = new Set<Promise<void>>();
  let disposed = false;

  function retire(server: McpServerConfig) {
    const channel = channels.get(server);
    if (!channel) return;
    channels.delete(server);
    channel.lifetime.abort();
    const closed = channel.tail.then(() => channel.reset());
    stopping.add(closed);
    void closed.finally(() => stopping.delete(closed));
  }

  async function run<T>(server: McpServerConfig, operation: 'call' | 'sync' | 'ping',
    task: (channel: McpChannel, signal: AbortSignal) => Promise<T>, caller?: AbortSignal) {
    if (disposed || !servers.includes(server)) throw new McpInputError('服务已更新或移除');
    const channel = channels.get(server) ?? new McpChannel(server, privateAllow);
    channels.set(server, channel);
    const started = Date.now();
    const timeout = AbortSignal.timeout(Math.floor(mcpTimeoutMs));
    const signal = caller ? AbortSignal.any([timeout, caller]) : timeout;
    const work = channel.tail.then(async () => {
      if (channels.get(server) !== channel || signal.aborted) throw new McpInputError('MCP 请求已取消或排队超时');
      server.lastOperation = operation;
      try {
        for (let attempt = 0; ; attempt++) {
          const lifetime = channel.lifetime;
          const abort = () => lifetime.abort();
          signal.addEventListener('abort', abort, { once: true });
          try {
            await channel.initialize(lifetime.signal);
            const result = await task(channel, lifetime.signal);
            lifetime.signal.throwIfAborted();
            server.protocolVersion = channel.version;
            server.lastError = undefined;
            return result;
          } catch (error) {
            const retry = !lifetime.signal.aborted && operation !== 'call' && attempt === 0
              && server.transport !== 'http' && (error instanceof Disconnected || error instanceof TypeError);
            await channel.reset();
            if (signal.aborted || channels.get(server) !== channel) throw new McpInputError('MCP 调用超时或已取消');
            if (!retry) throw error;
          } finally {
            signal.removeEventListener('abort', abort);
          }
        }
      } catch (error) {
        server.lastError = error instanceof McpInputError ? error.message : 'MCP 通信失败，请检查服务地址和鉴权';
        throw new McpInputError(server.lastError);
      } finally {
        server.lastCheckedAt = Date.now();
        server.lastLatencyMs = server.lastCheckedAt - started;
        if (operation === 'ping') server.lastPingAt = server.lastCheckedAt;
      }
    });
    channel.tail = work.then(() => {}, () => {});
    return work;
  }

  function call(server: McpServerConfig, tool: McpToolConfig, args: Record<string, unknown>, caller?: AbortSignal) {
    return run(server, 'call', async (channel, signal) => {
      if (!server.enabled || !server.tools.includes(tool) || tool.pending || tool.enabled === false) {
        throw new McpInputError('工具已更新或尚未确认');
      }
      const result = await channel.rpc('tools/call', { name: tool.name, arguments: args }, signal);
      return formatMcpResult(result as McpToolPayload | string | null);
    }, caller);
  }

  const disposeMcpTools = (): void => {
    while (mcpDisposers.length) mcpDisposers.pop()?.();
  };

  const rebuildMcpTools = (): void => {
    disposeMcpTools();
    for (const server of servers) {
      if (!server.enabled) continue;
      const configuredTools = (Array.isArray(server.tools) ? server.tools : [])
        .slice(0, MAX_TOOLS_PER_SERVER);
      for (const tool of configuredTools) {
        if (!tool || tool.pending || tool.enabled === false || !tool.name) continue;
        const spec: ToolSpec = {
          name: `mcp_${safeId(server.id)}_${safeId(tool.name)}`,
          description: truncate(tool.description || `MCP(${server.name}): ${tool.name}`, MAX_TOOL_DESCRIPTION_CHARS),
          parameters:
            tool.inputSchema && typeof tool.inputSchema === 'object'
              ? tool.inputSchema
              : { type: 'object', properties: {} },
          triggers: normalizeTriggers(tool.triggers),
          resident: tool.resident === true,
          scope: tool.scope ?? 'all',
          adminOnly: Boolean(tool.adminOnly),
          timeoutMs: mcpTimeoutMs,
          execute: (args, { signal }) => call(server, tool, args ?? {}, signal),
        };
        mcpDisposers.push(ctx.pipeline.registerTool(spec));
        registered.set(tool, spec);
      }
    }
  };

  function skillMetadata(content: string) {
    const front = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
    const version = front?.match(/^\s*version:[ \t]*([^\r\n]+)/m)?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2');
    return { version: sanitizeSkillLabel(version, '', 64), fingerprint: digest(content).slice(0, 12) };
  }

  let skillsCache: { at: number; items: SkillEntry[] } | undefined;
  const invalidateSkillsCache = (): void => { skillsCache = undefined; };

  const getAllSkills = (): SkillEntry[] => {
    if (skillsCache && Date.now() - skillsCache.at < SKILLS_CACHE_TTL_MS) return skillsCache.items;
    const byName = new Map<string, SkillEntry>();
    if (fs.existsSync(diskSkillsDir)) {
      const rootReal = fs.realpathSync(diskSkillsDir);
      for (const entry of fs.readdirSync(diskSkillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const skillDir = path.join(rootReal, entry.name);
        try {
          validateSkillPackagePath(entry.name);
          const directoryReal = fs.realpathSync(skillDir);
          if (directoryReal === rootReal || !isPathWithin(rootReal, directoryReal)) {
            log.warn(`磁盘技能目录越界，已跳过: ${entry.name}`);
            continue;
          }
          const skillFile = path.join(directoryReal, 'SKILL.md');
          const stat = fs.lstatSync(skillFile);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            log.warn(`磁盘技能 SKILL.md 必须是普通文件，已跳过: ${entry.name}`);
            continue;
          }
          const fileReal = fs.realpathSync(skillFile);
          if (!isPathWithin(directoryReal, fileReal)) {
            log.warn(`磁盘技能文件越界，已跳过: ${entry.name}`);
            continue;
          }
          if (stat.size > MAX_SKILL_FILE_BYTES) {
            log.warn(`磁盘技能超过 ${MAX_SKILL_FILE_BYTES} 字节，已跳过: ${entry.name}`);
            continue;
          }
          const content = fs.readFileSync(fileReal, 'utf8');
          if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_FILE_BYTES) {
            log.warn(`磁盘技能超过 ${MAX_SKILL_FILE_BYTES} 字节，已跳过: ${entry.name}`);
            continue;
          }
          const parsed = parseSkillMd(content, entry.name);
          if (!parsed.name) {
            log.warn(`磁盘技能名称为空，已跳过: ${entry.name}`);
            continue;
          }
          byName.set(parsed.name.toLowerCase(), {
            id: `disk:${entry.name}`,
            name: parsed.name,
            description: parsed.description,
            content,
            body: parsed.body,
            enabled: true,
            source: 'disk',
            updatedAt: stat.mtimeMs,
            ...skillMetadata(content),
            filePath: `data/skills/${entry.name}/SKILL.md`,
          });
        } catch (error) {
          log.warn(`读取磁盘技能 ${entry.name} 失败，已跳过`, error);
        }
      }
    }
    for (const skill of managedSkills) {
      const skillName = sanitizeSkillLabel(skill.name, skill.id, MAX_NAME_CHARS);
      byName.set(skillName.toLowerCase(), {
        id: skill.id,
        name: skillName,
        description: sanitizeSkillLabel(skill.description, '', 500),
        content: String(skill.content ?? ''),
        body: String(skill.body ?? ''),
        enabled: skill.enabled !== false,
        source: 'webui',
        updatedAt: skill.updatedAt,
        revision: skill.revision,
        changes: skill.changes,
        ...skillMetadata(String(skill.content ?? '')),
      });
    }
    const items = [...byName.values()];
    skillsCache = { at: Date.now(), items };
    return items;
  };

  rebuildMcpTools();

  const disposeLoadSkill = ctx.pipeline.registerTool({
    name: 'load_skill',
    resident: true,
    scope: 'all',
    description: '按名称懒加载指定 Agent Skill (SKILL.md) 正文手册',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
    async execute({ name: requestedName }) {
      const query = sanitizeSkillLabel(requestedName, '', MAX_NAME_CHARS);
      if (!query) return '请提供要加载的技能名称。';

      const skills = getAllSkills().filter((skill) => skill.enabled !== false);
      const normalized = query.toLowerCase();
      const found = skills.find(
        (skill) => skill.name.toLowerCase() === normalized || skill.id.toLowerCase() === normalized,
      );
      if (!found) return `未找到技能 "${query}"，可用: ${skills.map((skill) => skill.name).join(', ') || '无'}`;

      const body = found.body || found.content;
      const suffix = '\n...(truncated)';
      return body.length > maxSkillChars
        ? body.slice(0, Math.max(0, maxSkillChars - suffix.length)) + suffix
        : body;
    },
  });

  ctx.effect(() => async () => {
    disposed = true;
    disposeMcpTools();
    disposeLoadSkill();
    for (const server of servers) retire(server);
    await Promise.allSettled([...stopping]);
  });

  ctx.on('bot/prepare-context', (req) => {
    const active = getAllSkills().filter((skill) => skill.enabled !== false);
    if (!active.length) return;
    req.contextSlots[name] = `可用技能(按需调 load_skill):\n${active
      .map((skill) => `- ${skill.name}: ${(skill.description || '无描述').slice(0, 60)}`)
      .join('\n')}`;
  });

  /** 内部异常只进服务端日志；对前端统一返回脱敏中文提示。 */
  const publicError = (error: unknown, fallback: string): string => {
    if (error instanceof McpInputError) return error.message;
    log.error('MCP/技能操作失败', error);
    return fallback;
  };

  const deleteMcp = (req: WebuiRequest) => {
    const id = req.params?.id;
    const index = servers.findIndex((server) => server.id === id);
    if (index < 0) return { ok: false, error: '未找到 MCP 服务' };
    retire(servers[index]!);
    servers.splice(index, 1);
    writeJson(mcpFile, servers);
    rebuildMcpTools();
    return { ok: true };
  };

  const deleteSkill = (req: WebuiRequest) => {
    const index = managedSkills.findIndex(skill => skill.id === req.params?.id);
    if (index < 0) return { ok: false, error: '未找到可删除的托管技能（磁盘只读技能不可删除）' };
    managedSkills.splice(index, 1);
    writeJson(skillsFile, managedSkills);
    invalidateSkillsCache();
    return { ok: true };
  };


  ctx.webui.registerRoute(name, 'GET', '/mcp', () => ({
    servers: servers.map((server) => publicServer(server)),
    mcpTimeoutMs,
    mcpAllowPrivateHosts: [...privateAllow],
  }));

  ctx.webui.registerRoute(name, 'POST', '/mcp', async (req) => {
    const body = req.body ?? {};
    if (body.autoEnableFirstSync !== undefined && typeof body.autoEnableFirstSync !== 'boolean') {
      return { ok: false, error: '首次同步后启用全部工具必须为布尔值' };
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return { ok: false, error: '服务启用状态必须为布尔值' };
    }
    if (typeof body.transport !== 'string' || !ALLOWED_TRANSPORTS.has(body.transport)) {
      return { ok: false, error: '仅支持远程 HTTP/SSE/Streamable HTTP 协议' };
    }

    let url: string;
    try {
      url = validateMcpUrl(String(body.url ?? ''));
      await assertMcpHostAllowed(url, privateAllow);
    } catch (error) {
      return { ok: false, error: publicError(error, 'MCP 服务地址校验失败。') };
    }

    const label = String(body.name || '').trim();
    // Distinct non-Latin names must not all map to the same "item" tool prefix.
    const generated = /[^a-zA-Z0-9_-]/.test(label) ? `${safeId(label).slice(0, 24)}_${digest(label).slice(0, 10)}` : label;
    const id = safeId(String(body.id || generated || `mcp_${Date.now()}`));
    const previous = servers.find((server) => server.id === id);
    if (previous && !body.id) return { ok: false, error: '服务标识已存在，请更换名称或编辑原服务' };
    const index = servers.findIndex((server) => server.id === id);
    if (index < 0 && servers.length >= MAX_SERVERS) {
      return { ok: false, error: `MCP 服务数量已达上限 (${MAX_SERVERS})` };
    }

    if (disposed) return { ok: false, error: '插件已停止' };
    const sameTarget = previous?.url === url;
    const transport = body.transport as McpServerConfig['transport'];
    // 入参边界：headers 只接受字符串键值；tools 只保留结构合法的条目。
    const incomingHeaders =
      body.headers && typeof body.headers === 'object'
        ? Object.fromEntries(
            Object.entries(body.headers as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string',
            ),
          )
        : sameTarget ? previous?.headers : undefined;
    const headers = incomingHeaders
      ? Object.fromEntries(Object.entries(incomingHeaders).flatMap(([key, value]) => {
          if (String(value).startsWith('***')) {
            const original = sameTarget ? previous?.headers?.[key] : undefined;
            return original ? [[key, original]] : [];
          }
          return [[key, value]];
        }))
      : undefined;
    const sameConnection = sameTarget && previous?.transport === transport
      && digest(headers ?? {}) === digest(previous?.headers ?? {});
    // A normal settings save cannot approve a discovery, reintroduce a removed tool or replace its schema.
    const oldTools = previous?.tools ?? [];
    const edits = new Map<string, Record<string, unknown>>((Array.isArray(body.tools) ? body.tools : []).filter(isRecord)
      .map(item => [String(item.name ?? '').trim(), item] as const));
    let tools: McpToolConfig[] = oldTools.map(tool => {
      const edit = edits.get(tool.name);
      if (!edit) return tool;
      const updated = { ...tool };
      // Only the signature-checked confirmation route can re-enable a disabled tool.
      if (!tool.pending && edit.enabled === false) updated.enabled = false;
      if (typeof edit.adminOnly === 'boolean') updated.adminOnly = edit.adminOnly;
      if (typeof edit.resident === 'boolean') updated.resident = edit.resident;
      if (edit.scope === 'group' || edit.scope === 'private' || edit.scope === 'all') updated.scope = edit.scope;
      if (Array.isArray(edit.triggers)) updated.triggers = normalizeTriggers(edit.triggers);
      return updated;
    });
    if (!previous && edits.size) {
      // Explicit manual definitions are also reviewed before first use.
      tools = [...edits].filter(([name]) => name).slice(0, MAX_TOOLS_PER_SERVER).map(([name, item]) => {
        const tool = normalizeToolConfig({ ...item, name } as McpToolConfig);
        return { ...tool, enabled: false, pending: 'added', reviewId: randomUUID(), signature: signature(tool) };
      });
    } else if (previous && !sameConnection) {
      tools = tools.map(tool => ({ ...tool, enabled: false, pending: 'changed', changedFields: ['connection'], reviewId: randomUUID() }));
    }

    // Never infer trust from an empty list. Only a fresh connection without manual
    // definitions can opt in; a failed attempt keeps that grant for an explicit retry.
    const enableFirst = body.autoEnableFirstSync !== false && body.enabled !== false
      && (body.tools === undefined || (Array.isArray(body.tools) && !body.tools.length))
      && (!previous || (sameConnection && previous.autoEnableFirstSync === true));
    const server: McpServerConfig = {
      id,
      name: String(body.name || id).slice(0, 64),
      url,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : previous?.enabled ?? true,
      headers,
      tools,
      transport,
      ...(enableFirst ? { autoEnableFirstSync: true } : {}),
      ...(sameConnection && previous ? {
        lastSyncAt: previous.lastSyncAt, lastPingAt: previous.lastPingAt, lastLatencyMs: previous.lastLatencyMs,
        lastCheckedAt: previous.lastCheckedAt, lastOperation: previous.lastOperation, protocolVersion: previous.protocolVersion,
        lastError: previous.lastError, diff: previous.diff,
      } : {}),
    };

    writeJson(mcpFile, previous ? servers.map(item => item === previous ? server : item) : [...servers, server]);
    if (previous) retire(previous);
    if (index >= 0) servers[index] = server;
    else servers.push(server);
    if (!previous && enableFirst) {
      const result = await inspect({ params: { id } }, 'sync');
      if (disposed || !servers.includes(server)) return { ok: false, error: '服务已更新或移除' };
      return { ok: true, server: publicServer(server), initialSync: { ok: result.ok, error: result.error } };
    }
    rebuildMcpTools();
    return { ok: true, server: publicServer(server) };
  });

  ctx.webui.registerRoute(name, 'DELETE', '/mcp/:id', deleteMcp);

  const inspect = async (req: WebuiRequest, operation: 'sync' | 'ping') => {
    const server = servers.find(item => item.id === req.params?.id);
    if (!server) return { ok: false, error: '未找到 MCP 服务' };
    try {
      const { count, update } = await run(server, operation, async (channel, signal) => {
        const page = await channel.list(signal);
        signal.throwIfAborted();
        return { count: page.tools.length, update: operation === 'sync'
          ? compareTools(server.tools, page.tools, page.truncated, server.autoEnableFirstSync === true) : undefined };
      });
      if (disposed || !servers.includes(server)) throw new McpInputError('服务已更新或移除');
      const next = update ? { ...server, ...update, autoEnableFirstSync: undefined, lastSyncAt: Date.now() } : server;
      try {
        writeJson(mcpFile, servers.map(item => item === server ? next : item));
      } catch {
        server.lastError = '无法保存 MCP 检查结果，请核对配置文件及写入权限后重试';
        return { ok: false, error: server.lastError, server: publicServer(server) };
      }
      if (update) {
        Object.assign(server, next);
        rebuildMcpTools();
      }
      const diff = operation === 'sync' ? server.diff : undefined;
      return { ok: true, server: publicServer(server), latencyMs: server.lastLatencyMs, toolCount: count, toolsCount: count,
        added: diff?.added.length, changed: diff?.changed.length, removed: diff?.removed.length, diff };
    } catch (error) {
      if (!disposed && servers.includes(server)) {
        try { writeJson(mcpFile, servers); }
        catch { return { ok: false, error: 'MCP 检查失败且无法保存状态，请核对配置文件', server: publicServer(server) }; }
      }
      return { ok: false, error: publicError(error, 'MCP 检查失败'), latencyMs: server.lastLatencyMs, server: publicServer(server) };
    }
  };
  ctx.webui.registerRoute(name, 'POST', '/mcp/:id/sync', req => inspect(req, 'sync'));
  ctx.webui.registerRoute(name, 'POST', '/servers/:id/ping', req => inspect(req, 'ping'));
  ctx.webui.registerRoute(name, 'POST', '/mcp/:id/confirm', req => {
    const server = servers.find(item => item.id === req.params?.id);
    const tool = server?.tools.find(item => item.name === req.body?.name);
    if (disposed || !server || !tool || typeof req.body?.enabled !== 'boolean'
      || (tool.pending ? !tool.reviewId || tool.reviewId !== req.body.reviewId
        : !tool.signature || tool.signature !== req.body.signature || req.body.reviewId !== undefined)) {
      return { ok: false, error: '工具已变更，请刷新后重新核对' };
    }
    const tools = server.tools.map(item => item !== tool ? item : {
      ...item, enabled: req.body?.enabled === true, pending: undefined, reviewId: undefined,
    });
    writeJson(mcpFile, servers.map(item => item !== server ? item : { ...server, tools }));
    server.tools = tools;
    rebuildMcpTools();
    return { ok: true, server: publicServer(server) };
  });

  ctx.webui.registerRoute(name, 'POST', '/tools/test', async (req, res: WebuiResponse | undefined) => {
    const body = req.body ?? {};
    const badRequest = (message: string) => {
      if (res?.writeHead) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end?.(JSON.stringify({ ok: false, error: message }));
        return;
      }
      return { ok: false, error: message };
    };
    const server = servers.find((item) => item.id === String(body.serverId ?? '').trim());
    if (!server) return { ok: false, error: '未找到 MCP 服务' };
    if (!server.enabled) return { ok: false, error: '该 MCP 服务已停用，请先启用再试调' };
    const toolName = String(body.toolName ?? '').trim();
    const tool = (Array.isArray(server.tools) ? server.tools : []).find((item) => item.name === toolName);
    if (!tool || tool.pending || tool.enabled === false) return { ok: false, error: '未找到该服务下已挂载的工具' };
    let args: Record<string, unknown> = {};
    if (body.args !== undefined && body.args !== null && body.args !== '') {
      if (typeof body.args === 'string') {
        try {
          const parsed = JSON.parse(body.args) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return badRequest('工具参数必须是 JSON 对象');
          }
          args = parsed as Record<string, unknown>;
        } catch {
          return badRequest('工具参数 JSON 语法有误，请修正后重试');
        }
      } else if (typeof body.args === 'object' && !Array.isArray(body.args)) {
        args = body.args as Record<string, unknown>;
      } else {
        return badRequest('工具参数必须是 JSON 对象');
      }
    }
    const started = Date.now();
    try {
      // Use the registry's exposed name (including conflict aliases) and the same permission gates as a turn.
      const spec = registered.get(tool);
      const mounted = spec && ctx.pipeline.listTools().find(item => item.spec.execute === spec.execute);
      if (!mounted) throw new McpInputError('工具已卸载，请刷新后重试');
      const result = await ctx.pipeline.invokeTool(mounted.name, args);
      return { ok: true, latencyMs: Date.now() - started, result };
    } catch (error) {
      return { ok: false, error: error instanceof McpInputError ? error.message : '试调失败，请检查工具权限、适用会话和服务状态', latencyMs: Date.now() - started };
    }
  });

  ctx.webui.registerRoute(name, 'GET', '/skills', () => ({ skills: getAllSkills(), maxSkillChars }));

  const skillRouteError = (res: WebuiResponse | undefined, error: unknown): unknown => {
    const payload = {
      ok: false,
      status: 400,
      error: error instanceof McpInputError ? error.message : '技能包处理失败，请检查文件格式与内容',
    };
    if (res?.writeHead && typeof res.end === 'function' && !res.headersSent && !res.writableEnded) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end?.(JSON.stringify(payload));
      return undefined;
    }
    return payload;
  };

  const skillsRoot = (): string => {
    fs.mkdirSync(diskSkillsDir, { recursive: true });
    if (fs.lstatSync(diskSkillsDir).isSymbolicLink()) throw new McpInputError('技能目录不能是符号链接');
    return fs.realpathSync(diskSkillsDir);
  };

  ctx.webui.registerRoute(name, 'POST', '/skills/upload', (req, res) => {
    let staging: string | undefined;
    try {
      let body = req.body ?? {};
      let bytes: Buffer | undefined;
      if (typeof body.uploadPath === 'string') {
        const dataRoot = fs.realpathSync(hostDataDir);
        const uploads = fs.realpathSync(path.join(dataRoot, 'cache', 'webui-uploads'));
        if (uploads === dataRoot || !isPathWithin(dataRoot, uploads)) throw new McpInputError('无效的上传目录');
        const uploadStat = fs.lstatSync(body.uploadPath);
        if (!uploadStat.isFile() || uploadStat.isSymbolicLink() || !isPathWithin(uploads, fs.realpathSync(body.uploadPath))) {
          throw new McpInputError('无效的上传文件');
        }
        if (uploadStat.size > MAX_SKILL_UPLOAD_BODY_BYTES) throw new McpInputError('上传内容超过大小上限');
        bytes = fs.readFileSync(body.uploadPath);
        if (String(req.headers?.['content-type'] ?? '').toLowerCase().includes('application/json')) {
          const parsed: unknown = JSON.parse(bytes.toString('utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new McpInputError('上传请求必须为 JSON 对象');
          body = parsed as Record<string, unknown>;
          bytes = undefined;
        }
      }
      const filename = String(body.filename ?? req.query?.filename ?? req.headers?.['x-filename'] ?? req.headers?.['x-file-name'] ?? '');
      if (!bytes) {
        const encoded = body.contentBase64;
        if (typeof encoded !== 'string' || encoded.length > Math.ceil(MAX_SKILL_PACKAGE_BYTES / 3) * 4
          || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
          throw new McpInputError('无效或超过 2MB 的 Base64 技能包');
        }
        bytes = Buffer.from(encoded, 'base64');
      }
      const skillPackage = readSkillPackage(filename, bytes);
      validateSkillPackagePath(skillPackage.directory);
      const root = skillsRoot();
      const destination = path.join(root, skillPackage.directory);
      invalidateSkillsCache();
      if (fs.existsSync(destination) || getAllSkills().some((skill) => skill.name.toLowerCase() === skillPackage.directory)) {
        throw new McpInputError('同名技能已存在');
      }
      staging = fs.mkdtempSync(path.join(root, '.upload-'));
      for (const [relative, data] of Object.entries(skillPackage.files)) {
        const target = path.resolve(staging, relative);
        if (!isPathWithin(staging, target)) throw new McpInputError('技能文件路径越界');
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, data, { flag: 'wx' });
      }
      fs.renameSync(staging, destination);
      staging = undefined;
      invalidateSkillsCache();
      return { ok: true, skill: getAllSkills().find((skill) => skill.id === `disk:${skillPackage.directory}`) };
    } catch (error) {
      return skillRouteError(res, error);
    } finally {
      if (staging) fs.rmSync(staging, { recursive: true, force: true });
    }
  }, { streamUpload: true, maxBodyBytes: MAX_SKILL_UPLOAD_BODY_BYTES });

  ctx.webui.registerRoute(name, 'GET', '/skills/:id/export', (req, res) => {
    try {
      const skill = getAllSkills().find((item) => item.id === req.params?.id);
      if (!skill) throw new McpInputError('技能不存在');
      const files: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
      if (skill.source === 'disk') {
        const directory = skill.id.slice('disk:'.length);
        validateSkillPackagePath(directory);
        if (directory.includes('/')) throw new McpInputError('技能目录无效');
        const root = skillsRoot();
        const skillDirectory = path.join(root, directory);
        if (fs.lstatSync(skillDirectory).isSymbolicLink() || !isPathWithin(root, fs.realpathSync(skillDirectory))) {
          throw new McpInputError('技能目录越界');
        }
        let total = 0;
        let fileCount = 0;
        let directoryCount = 0;
        const collect = (directoryPath: string, prefix = ''): void => {
          for (const entry of fs.readdirSync(directoryPath, { withFileTypes: true })) {
            const relative = prefix + entry.name;
            validateSkillPackagePath(relative);
            const target = path.join(directoryPath, entry.name);
            const stat = fs.lstatSync(target);
            if (stat.isSymbolicLink() || !isPathWithin(skillDirectory, fs.realpathSync(target))) throw new McpInputError('技能包包含不安全的链接');
            if (stat.isDirectory()) {
              if (++directoryCount > MAX_SKILL_PACKAGE_FILES) throw new McpInputError('技能包目录数量超过 32 个');
              collect(target, `${relative}/`);
            } else if (stat.isFile()) {
              if (++fileCount > MAX_SKILL_PACKAGE_FILES) throw new McpInputError('技能包最多包含 32 个文件');
              total += stat.size;
              if (total > MAX_SKILL_PACKAGE_BYTES) throw new McpInputError('技能包超过 2MB');
              files[relative] = fs.readFileSync(target);
            } else throw new McpInputError('技能包包含特殊文件');
          }
        };
        collect(skillDirectory);
      } else files['SKILL.md'] = Buffer.from(skill.content, 'utf8');
      const markdown = Object.keys(files).length === 1 && files['SKILL.md'] && req.query?.format !== 'zip';
      const extension = markdown ? 'md' : 'zip';
      const downloadName = `${safeId(skill.name)}.${extension}`;
      const data = markdown ? files['SKILL.md']! : zipSync(files);
      res.writeHead?.(200, {
        'Content-Type': markdown ? 'text/markdown; charset=utf-8' : 'application/zip',
        'Content-Disposition': `attachment; filename="${downloadName}"`,
        'Content-Length': data.length,
      });
      res.end?.(data);
      return undefined;
    } catch (error) {
      return skillRouteError(res, error);
    }
  });

  ctx.webui.registerRoute(name, 'POST', '/skills', (req) => {
    const body = req.body ?? {};
    const rawContent = String(body.content ?? '');
    if (!rawContent.trim()) return { ok: false, error: '技能内容不能为空' };
    if (rawContent.length > MAX_SKILL_CONTENT_CHARS) {
      return { ok: false, error: `技能内容过长（上限 ${MAX_SKILL_CONTENT_CHARS} 字符）` };
    }

    const hasFrontMatter = /^---\r?\n/.test(rawContent);
    const parsed = parseSkillMd(rawContent, String(body.name || '').trim());
    const skillName = sanitizeSkillLabel(body.name || parsed.name, '', MAX_NAME_CHARS);
    if (!skillName) return { ok: false, error: '技能名称不能为空' };

    const id = safeId(String(body.id || skillName));
    const description = sanitizeSkillLabel(body.description || parsed.description, '', 500);
    const content = hasFrontMatter
      ? rawContent
      : `---\nname: ${skillName}\ndescription: ${description}\n---\n${rawContent}`;
    const entry: SkillEntry & { revision: number } = {
      revision: 1, id,
      name: skillName,
      description,
      content,
      body: hasFrontMatter ? parsed.body : rawContent.trim(),
      enabled: body.enabled !== false,
      source: 'webui',
      updatedAt: Date.now(),
    };

    const index = managedSkills.findIndex(
      (skill) => skill.id === id || skill.name.toLowerCase() === skillName.toLowerCase(),
    );
    if (index < 0 && managedSkills.length >= MAX_MANAGED_SKILLS) {
      return { ok: false, error: `托管技能数量已达上限 (${MAX_MANAGED_SKILLS})` };
    }
    const previous = managedSkills[index];
    const changes = (['name', 'description', 'content', 'enabled'] as const).filter(key => previous?.[key] !== entry[key]);
    if (previous && !changes.length) return { ok: true, skill: { ...entry, ...skillMetadata(content),
      updatedAt: previous.updatedAt, revision: previous.revision, changes: previous.changes } };
    entry.revision = previous ? previous.revision + 1 : 1;
    entry.changes = previous ? changes : ['created'];
    if (index >= 0) managedSkills[index] = entry;
    else managedSkills.push(entry);
    writeJson(skillsFile, managedSkills);
    invalidateSkillsCache();
    return { ok: true, skill: { ...entry, ...skillMetadata(content) } };
  });

  ctx.webui.registerRoute(name, 'DELETE', '/skills/:id', deleteSkill);
}
