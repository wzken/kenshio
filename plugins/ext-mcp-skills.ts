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

export const name = 'ext-mcp-skills';
export const inject = { required: ['pipeline', 'webui'], optional: ['storage'] };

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
}

export interface McpServerConfig {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  headers?: Record<string, string>;
  tools: McpToolConfig[];
  lastSyncAt?: number;
  lastError?: string;
  lastPingAt?: number;
  lastLatencyMs?: number;
  transport?: 'http' | 'sse' | 'streamable-http';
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
const MAX_ERROR_BODY_BYTES = 2048;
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
  content?: Array<{ type?: string; text?: unknown }>;
  isError?: boolean;
  [key: string]: unknown;
}

export function parseSseJsonRpc(raw: string, requestId?: number): JsonRpcReply | null {
  let fallback: JsonRpcReply | null = null;
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.replace(/^data: ?/, ''))
      .join('\n');
    if (!data) continue;
    try {
      const parsed = JSON.parse(data) as JsonRpcReply;
      if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
        if (requestId !== undefined && parsed.id === requestId) return parsed;
        fallback = parsed;
      }
    } catch {
      // 单条 data 不是合法 JSON：继续看后续事件
    }
  }
  if (!fallback) throw new McpInputError('SSE 响应中未找到有效 JSON-RPC 结果');
  return fallback;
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

let rpcSequence = 1;

function mcpRequestHeaders(
  server: McpServerConfig,
  initialOrigin: string,
  requestUrl: string,
): Record<string, string> {
  const keepSensitive = new URL(requestUrl).origin === initialOrigin;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  for (const [key, value] of Object.entries(server.headers ?? {})) {
    if (!keepSensitive && SENSITIVE_HEADER_RE.test(key)) continue;
    headers[key] = value;
  }
  return headers;
}

async function mcpRpc(
  server: McpServerConfig,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  allowPrivateHosts: Set<string>,
  signal?: AbortSignal,
  log?: ReturnType<typeof pluginLogger>,
): Promise<JsonRpcReply | null> {
  const requestId = rpcSequence++;
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason ?? new Error('MCP request aborted'));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  const timer = setTimeout(() => controller.abort(new Error(`MCP timeout after ${timeoutMs}ms`)), timeoutMs);

  try {
    let url = validateMcpUrl(server.url);
    const initialOrigin = new URL(url).origin;
    let response: Response | undefined;

    // 逐跳固定已验证地址，只有管理员显式允许的私网主机可直连。
    for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
      const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const fetchEndpoint = allowPrivateHosts.has(host) ? fetch : fetchPublicHttp;
      response = await fetchEndpoint(url, {
        method: 'POST',
        signal: controller.signal,
        redirect: 'manual',
        headers: mcpRequestHeaders(server, initialOrigin, url),
        body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
      }).catch((error: unknown) => {
        if (error instanceof PublicHttpBlockedError) throw new McpInputError('拒绝访问私网/链路本地 MCP 主机');
        throw error;
      });

      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        void response.body?.cancel().catch(() => {});
        url = validateMcpUrl(new URL(location, url).toString());
        continue;
      }
      break;
    }

    if (!response) throw new McpInputError('MCP 请求未发出');
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      throw new McpInputError('MCP 重定向次数过多');
    }

    if (!response.ok) {
      const body = await readCappedBody(response, MAX_ERROR_BODY_BYTES).catch(() => '');
      log?.warn(`MCP 服务 ${server.id} 返回 HTTP ${response.status}: ${truncate(body, 200)}`);
      throw new McpInputError(`MCP 服务返回 HTTP ${response.status}`);
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const raw = await readCappedBody(response, MAX_MCP_RESPONSE_BYTES);
    let parsed: JsonRpcReply | JsonRpcReply[];
    try {
      parsed = contentType.includes('text/event-stream')
        ? (parseSseJsonRpc(raw, requestId) as JsonRpcReply)
        : (JSON.parse(raw || '{}') as JsonRpcReply | JsonRpcReply[]);
    } catch (error) {
      if (error instanceof McpInputError) throw error;
      throw new McpInputError('无效的 MCP JSON 响应');
    }

    const message = Array.isArray(parsed)
      ? (parsed.find((reply) => reply?.id === requestId) ?? parsed[0])
      : parsed;
    if (!message || typeof message !== 'object') throw new McpInputError('无效的 MCP JSON-RPC 响应');
    if (message.error) {
      const detail =
        typeof message.error === 'object' && message.error && 'message' in message.error
          ? String((message.error as { message?: unknown }).message ?? '')
          : JSON.stringify(message.error);
      throw new McpInputError(`MCP 调用失败: ${truncate(detail, 300)}`);
    }
    return message.result as JsonRpcReply | null;
  } catch (error) {
    if (error instanceof McpInputError) throw error;
    if (controller.signal.aborted) throw new McpInputError(`MCP 调用超时或已取消（${timeoutMs}ms）`);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function formatMcpResult(result: McpToolPayload | string | null | undefined): string {
  const clip = (value: string): string => value.length > MAX_MCP_RESULT_CHARS
    ? `${value.slice(0, MAX_MCP_RESULT_CHARS)}\n...(truncated)`
    : value;
  if (typeof result === 'string') return clip(result);
  if (Array.isArray(result?.content)) {
    const prefix = result.isError ? 'MCP Error: ' : '';
    return clip(`${prefix}${result.content
      .map((item) => (item?.type === 'text' ? String(item.text ?? '') : JSON.stringify(item)))
      .join('\n')}`);
  }
  return clip(JSON.stringify(result ?? ''));
}

function maskHeaderValue(value: string): string {
  const text = String(value ?? '');
  return text ? `***${text.slice(-4)}` : '';
}

function publicServer(server: McpServerConfig): McpServerConfig & { headersMasked?: boolean } {
  if (!server.headers) return server;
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

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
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

  const readArray = <T>(file: string): T[] => {
    try {
      if (!fs.existsSync(file)) return [];
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch (error) {
      log.warn(`读取 ${path.basename(file)} 失败，按空列表启动`, error);
      return [];
    }
  };

  const writeJson = (file: string, value: unknown): void => writeJsonAtomic(file, value);

  // 持久化文件可能被手改/损坏：只接受最小结构合法的条目，避免后续 toLowerCase/push 崩溃。
  const servers: McpServerConfig[] = readArray<McpServerConfig>(mcpFile).filter(
    (server) => server && typeof server.id === 'string' && typeof server.url === 'string',
  ).slice(0, MAX_SERVERS);
  const managedSkills: SkillEntry[] = readArray<SkillEntry>(skillsFile).filter(
    (skill) => skill && typeof skill.name === 'string' && typeof skill.id === 'string',
  ).slice(0, MAX_MANAGED_SKILLS);
  const mcpDisposers: Array<() => void> = [];
  const activeSyncs = new Set<AbortController>();

  const disposeMcpTools = (): void => {
    while (mcpDisposers.length) mcpDisposers.pop()?.();
  };

  const rebuildMcpTools = (): void => {
    disposeMcpTools();
    for (const server of servers) {
      if (!server.enabled) continue;
      const configuredTools = (Array.isArray(server.tools) ? server.tools : [])
        .slice(0, MAX_TOOLS_PER_SERVER)
        .map((tool) => normalizeToolConfig(tool));
      for (const tool of configuredTools) {
        if (tool.enabled === false || !tool.name) continue;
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
          execute: async (args, { signal }) =>
            formatMcpResult(
              await mcpRpc(
                server,
                'tools/call',
                { name: tool.name, arguments: args ?? {} },
                mcpTimeoutMs,
                privateAllow,
                signal,
                log,
              ),
            ),
        };
        mcpDisposers.push(ctx.pipeline.registerTool(spec));
      }
    }
  };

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

  ctx.effect(() => () => {
    disposeMcpTools();
    disposeLoadSkill();
    for (const controller of activeSyncs) controller.abort();
    activeSyncs.clear();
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

  const readMcpId = (req: WebuiRequest): string =>
    String(req.params?.id || req.query?.id || req.body?.id || '');

  const deleteMcp = (req: WebuiRequest) => {
    const id = readMcpId(req);
    const index = servers.findIndex((server) => server.id === id);
    if (index < 0) return { ok: false, error: '未找到 MCP 服务' };
    servers.splice(index, 1);
    writeJson(mcpFile, servers);
    rebuildMcpTools();
    return { ok: true };
  };

  const deleteSkill = (req: WebuiRequest) => {
    const id = String(
      req.params?.id ||
        req.query?.id ||
        req.query?.name ||
        req.body?.id ||
        req.body?.name ||
        '',
    ).trim();
    const index = managedSkills.findIndex((skill) => skill.id === id || skill.name === id);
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
    if (body.transport && !ALLOWED_TRANSPORTS.has(String(body.transport).toLowerCase())) {
      return { ok: false, error: '仅支持远程 HTTP/SSE/Streamable HTTP 协议' };
    }

    let url: string;
    try {
      url = validateMcpUrl(String(body.url ?? ''));
      await assertMcpHostAllowed(url, privateAllow);
    } catch (error) {
      return { ok: false, error: publicError(error, 'MCP 服务地址校验失败。') };
    }

    const id = safeId(String(body.id || body.name || `mcp_${Date.now()}`));
    const previous = servers.find((server) => server.id === id);
    const index = servers.findIndex((server) => server.id === id);
    if (index < 0 && servers.length >= MAX_SERVERS) {
      return { ok: false, error: `MCP 服务数量已达上限 (${MAX_SERVERS})` };
    }

    // 入参边界：headers 只接受字符串键值；tools 只保留结构合法的条目。
    const incomingHeaders =
      body.headers && typeof body.headers === 'object'
        ? Object.fromEntries(
            Object.entries(body.headers as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string',
            ),
          )
        : previous?.headers;
    const headers = incomingHeaders
      ? Object.fromEntries(Object.entries(incomingHeaders).flatMap(([key, value]) => {
          if (String(value).startsWith('***')) {
            const original = previous?.headers?.[key];
            return original ? [[key, original]] : [];
          }
          return [[key, value]];
        }))
      : undefined;
    const tools = Array.isArray(body.tools)
      ? body.tools
          .filter((tool): tool is Record<string, unknown> => Boolean(tool) && typeof tool === 'object')
          .map((tool) => ({ ...tool, name: String(tool.name ?? '').trim() }))
          .filter((tool) => Boolean(tool.name))
          .slice(0, MAX_TOOLS_PER_SERVER)
          .map((tool) => tool as unknown as McpToolConfig)
          .map((tool) => normalizeToolConfig(tool))
      : (previous?.tools ?? []).slice(0, MAX_TOOLS_PER_SERVER).map((tool) => normalizeToolConfig(tool));

    const server: McpServerConfig = {
      id,
      name: String(body.name || id).slice(0, 64),
      url,
      enabled: body.enabled !== false,
      headers,
      tools,
      lastSyncAt: previous?.lastSyncAt,
      lastError: previous?.lastError,
      transport: (String(body.transport || previous?.transport || 'http').toLowerCase() as McpServerConfig['transport']),
    };

    if (index >= 0) servers[index] = server;
    else servers.push(server);
    writeJson(mcpFile, servers);
    rebuildMcpTools();
    return { ok: true, server: publicServer(server) };
  });

  for (const route of ['/mcp', '/mcp/:id']) ctx.webui.registerRoute(name, 'DELETE', route, deleteMcp);

  ctx.webui.registerRoute(name, 'POST', '/mcp/:id/sync', async (req) => {
    const server = servers.find((item) => item.id === req.params?.id);
    if (!server) return { ok: false, error: '未找到 MCP 服务' };

    const controller = new AbortController();
    activeSyncs.add(controller);
    try {
      const result = (await mcpRpc(
        server,
        'tools/list',
        {},
        mcpTimeoutMs,
        privateAllow,
        controller.signal,
        log,
      )) as { tools?: unknown } | null;
      const previousByName = new Map(
        (Array.isArray(server.tools) ? server.tools : []).map((tool) => [tool.name, tool]),
      );
      const previousNames = new Set(previousByName.keys());

      server.tools = (Array.isArray(result?.tools) ? result!.tools : [])
        .filter((tool): tool is Record<string, unknown> => Boolean(tool) && typeof tool === 'object')
        .map((remoteTool) => {
          const toolName = String(remoteTool.name ?? '').trim();
          const previousTool = previousByName.get(toolName);
          return {
            name: toolName,
            description: String(remoteTool.description || '').slice(0, MAX_TOOL_DESCRIPTION_CHARS),
            inputSchema: remoteTool.inputSchema as McpToolConfig['inputSchema'],
            enabled: previousTool?.enabled ?? true,
            triggers: normalizeTriggers(previousTool?.triggers, [toolName, toolName.replace(/_/g, ' ')]),
            resident: previousTool?.resident ?? false,
            scope: previousTool?.scope,
            adminOnly: previousTool?.adminOnly,
          };
        })
        .filter((tool) => Boolean(tool.name))
        .slice(0, MAX_TOOLS_PER_SERVER);
      const currentNames = new Set(server.tools.map((tool) => tool.name));
      const added = [...currentNames].filter((toolName) => !previousNames.has(toolName)).length;
      const removed = [...previousNames].filter((toolName) => !currentNames.has(toolName)).length;

      server.lastSyncAt = Date.now();
      server.lastError = undefined;
      writeJson(mcpFile, servers);
      rebuildMcpTools();
      return {
        ok: true,
        server: publicServer(server),
        toolsCount: server.tools.length,
        added,
        removed,
      };
    } catch (error) {
      const message = publicError(error, 'MCP 服务同步失败，请查看服务端日志。');
      server.lastError = message;
      writeJson(mcpFile, servers);
      return { ok: false, error: message, server: publicServer(server) };
    } finally {
      activeSyncs.delete(controller);
    }
  });

  ctx.webui.registerRoute(name, 'POST', '/servers/:id/ping', async (req) => {
    const server = servers.find((item) => item.id === req.params?.id);
    if (!server) return { ok: false, error: '未找到 MCP 服务' };
    const started = Date.now();
    const controller = new AbortController();
    activeSyncs.add(controller);
    try {
      const result = (await mcpRpc(
        server,
        'tools/list',
        {},
        mcpTimeoutMs,
        privateAllow,
        controller.signal,
        log,
      )) as { tools?: unknown } | null;
      const tools = Array.isArray(result?.tools) ? result.tools : [];
      server.lastPingAt = Date.now();
      server.lastLatencyMs = Date.now() - started;
      server.lastError = undefined;
      writeJson(mcpFile, servers);
      return {
        ok: true,
        latencyMs: server.lastLatencyMs,
        toolCount: tools.length,
        server: publicServer(server),
      };
    } catch (error) {
      const message = publicError(error, 'MCP 探活失败，请检查服务是否可达。');
      server.lastPingAt = Date.now();
      server.lastLatencyMs = Date.now() - started;
      server.lastError = message;
      writeJson(mcpFile, servers);
      return {
        ok: false,
        error: message,
        latencyMs: server.lastLatencyMs,
        server: publicServer(server),
      };
    } finally {
      activeSyncs.delete(controller);
    }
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
    if (!tool || tool.enabled === false) return { ok: false, error: '未找到该服务下已挂载的工具' };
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
    const controller = new AbortController();
    activeSyncs.add(controller);
    try {
      const result = await mcpRpc(
        server,
        'tools/call',
        { name: tool.name, arguments: args },
        mcpTimeoutMs,
        privateAllow,
        controller.signal,
        log,
      );
      return { ok: true, latencyMs: Date.now() - started, result: formatMcpResult(result as McpToolPayload | null) };
    } catch (error) {
      return { ok: false, error: publicError(error, 'MCP 工具试调失败，请检查参数或服务状态。'), latencyMs: Date.now() - started };
    } finally {
      activeSyncs.delete(controller);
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
    const entry: SkillEntry = {
      id,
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
    if (index >= 0) managedSkills[index] = entry;
    else managedSkills.push(entry);
    writeJson(skillsFile, managedSkills);
    invalidateSkillsCache();
    return { ok: true, skill: entry };
  });

  for (const route of ['/skills', '/skills/:id']) ctx.webui.registerRoute(name, 'DELETE', route, deleteSkill);
}
