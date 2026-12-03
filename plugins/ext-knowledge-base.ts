import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildFtsMatchQuery,
  Context,
  isIpLiteral,
  isPrivateAddress,
  pluginLogger,
  resolveHostAddresses,
  rrfFuse,
  sandboxSidecarEndpoint,
  SAFE_SCOPE_KEY_RE,
  selectSandboxDriver,
  type EmbedProfile,
  type LocalSandboxService,
  type PipelineRequest,
  type PluginConfigSchema,
  type ScopeKey,
  type UnifiedMessageEvent,
  type WebuiRequest,
} from '#kenshio/sdk';

export const name = 'ext-knowledge-base';
export const inject = { required: ['pipeline', 'webui', 'llm', 'storage'], optional: ['localSandbox'] };

export const schema: PluginConfigSchema = {
  title: '轻量知识库 RAG 工作台',
  fields: {
    chunkSize: { type: 'number', label: '分块大小（字）', default: 500, slider: { min: 100, max: 2000, step: 50 } },
    chunkOverlap: { type: 'number', label: '分块重叠（字）', default: 80, slider: { min: 0, max: 400, step: 20 } },
    topK: { type: 'number', label: '召回片段数（Top-K）', default: 4, slider: { min: 1, max: 12, step: 1 } },
    rerankBaseUrl: {
      type: 'string',
      label: 'Rerank 端点',
      default: '',
      help: '可选 OpenAI/Jina/Cohere 风格 rerank HTTP 端点；留空则只返回 RRF 融合结果。',
    },
    rerankApiKey: {
      type: 'string',
      label: 'Rerank API Key',
      default: '',
      secret: true,
      help: '仅保存在插件配置中；日志不会输出密钥或 URL query。',
    },
    rerankModel: {
      type: 'string',
      label: 'Rerank 模型',
      default: '',
      help: '请求体中的 model 字段；留空时由服务端默认模型处理。',
    },
    injectMode: {
      type: 'select',
      label: '上下文注入模式',
      options: ['tool_only', 'auto_slot'],
      labels: ['按需工具查询', '自动槽位注入'],
      default: 'tool_only',
    },
  },
};

// ---------------------------------------------------------------------------
// 数据形状
// ---------------------------------------------------------------------------

const ALLOWED_VISIBILITIES = new Set(['public', 'group_shared', 'private']);
const SUPPORTED_UPLOAD_EXT = /\.(md|txt|json|csv|html|pdf|docx|xlsx|epub)$/i;
const FETCH_BUDGET_MS = 15_000;
const MAX_FETCH_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_HTML_CHARS = 500_000;
const EMBED_BATCH_SIZE = 32;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const AUTO_SLOT_TIMEOUT_MS = 3000;
const RERANK_TIMEOUT_MS = 10_000;
const MAX_RERANK_BYTES = 512 * 1024;
const RERANK_BREAKER_DELAYS_MS = [300_000, 600_000, 1_200_000, 1_800_000] as const;
const CHUNK_SEPARATORS = ['\n\n', '\n', '。', '！', '？', '，', '. ', ', ', ' ', ''] as const;

interface KbBaseRow {
  id: number;
  scope_key: string;
  visibility: string;
  name?: string;
  description?: string;
  chunk_size?: number | null;
  chunk_overlap?: number | null;
  top_k?: number | null;
  [key: string]: unknown;
}

interface KbChunkRow {
  id: number;
  base_id: number;
  base_name: string;
  doc_id: number;
  doc_title: string;
  source: string;
  visibility: string;
  scope_key: string;
  content: string;
  vec_status?: string;
}

interface KbHit {
  id: number;
  score: number;
  rrfScore?: number;
  content?: string;
  [key: string]: unknown;
}

interface EmbedItem {
  id: number;
  content: string;
}

interface RankedId {
  id: number;
  score: number;
}

interface ScoreCandidate {
  id: number;
  baseId: number;
  score: number;
}

interface RerankConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

interface RerankRuntime {
  hits: KbHit[];
  applied: boolean;
  circuitOpen: boolean;
}

type SandboxFormat = 'pdf' | 'docx' | 'xlsx' | 'epub';

/** 路由层可安全回传给前端的参数错误；其余异常一律脱敏成 500。 */
class KbInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KbInputError';
  }
}

class KbNotFoundError extends KbInputError {
  constructor(message = '文档不存在或当前作用域无权查看') {
    super(message);
    this.name = 'KbNotFoundError';
  }
}

// ---------------------------------------------------------------------------
// URL / SSRF 防护（共享 net-guard 地址判定 + DNS 解析 + 逐跳重定向复核）
// ---------------------------------------------------------------------------

/**
 * 校验 URL 只能是「无凭证的 http/https 公网地址」。
 * 直接拿字面量主机做判定；域名留给 `assertPublicUrl` 做 DNS 复核。
 */
export function assertPublicHttpUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw new Error('无效的 URL 地址');
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    throw new Error('仅允许无凭证的 http/https 公网 URL');
  }

  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || /[\s%\x00-\x1f]/.test(host) || host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) {
    throw new Error(`拦截内网/本地地址: ${host}`);
  }

  if (isIpLiteral(host) && isPrivateAddress(host)) throw new Error(`拦截内网/保留 IP: ${host}`);

  return parsed.href;
}

/**
 * 域名先做 DNS 解析，再对每个返回地址做同一套公网判定（防 `nip.io` 类解析绕过），
 * 并给 DNS 查询本身加 3s 上限与整体抓取 deadline。
 */
export async function assertPublicUrl(
  lookupFn: (host: string, opts: { all: true }) => Promise<Array<{ address: string }>>,
  rawUrl: string,
  deadline: number,
): Promise<string> {
  const href = assertPublicHttpUrl(rawUrl);
  const host = new URL(href).hostname.replace(/^\[|\]$/g, '');
  if (isIpLiteral(host)) return href;

  const timeoutMs = Math.min(3000, deadline - Date.now());
  if (timeoutMs <= 0) throw new Error('抓取超时');

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      lookupFn(host, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS 查询超时')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    for (const address of addresses) {
      assertPublicHttpUrl(`http://${address.address.includes(':') ? `[${address.address}]` : address.address}/`);
    }
    return href;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 文本清洗与分块
// ---------------------------------------------------------------------------

const HTML_ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
};

/** 去掉脚本/样式/标签并做实体解码，用于 URL 抓取后的正文提取。 */
export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:p|div|br|h[1-6]|li|tr|section|article|blockquote)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/gi, (entity) => HTML_ENTITIES[entity.toLowerCase()] ?? ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

function sandboxFormatOf(filename: string, rawFormat: unknown): SandboxFormat | undefined {
  const filenameMatch = /\.([a-z0-9]+)$/i.exec(filename);
  const filenameFormat = filenameMatch?.[1]?.toLowerCase();
  const declared = String(rawFormat ?? '').trim().toLowerCase().replace(/^\./, '') || undefined;
  const binary = (value: string | undefined): value is SandboxFormat =>
    value === 'pdf' || value === 'docx' || value === 'xlsx' || value === 'epub';
  if (filenameFormat && declared && binary(filenameFormat) !== binary(declared)) {
    throw new KbInputError('文件扩展名与 format 类型不一致');
  }
  if (binary(filenameFormat) && binary(declared) && filenameFormat !== declared) {
    throw new KbInputError('文件扩展名与 format 不一致');
  }
  if (binary(filenameFormat)) return filenameFormat;
  return binary(declared) ? declared : undefined;
}

function decodeBase64Upload(raw: string): Uint8Array {
  const compact = raw.replace(/\s+/g, '');
  if (!compact || compact.length > Math.ceil(MAX_UPLOAD_BYTES * 4 / 3) + 8) {
    throw new KbInputError('二进制文档不能为空且不能超过 2MB；请拆分后再导入');
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw new KbInputError('文档内容解码失败，请重新选择文件');
  }
  const data = new Uint8Array(Buffer.from(compact, 'base64'));
  if (data.byteLength === 0 || data.byteLength > MAX_UPLOAD_BYTES) {
    throw new KbInputError('二进制文档不能为空且不能超过 2MB；请拆分后再导入');
  }
  return data;
}

function assertBinaryMagic(data: Uint8Array, format: SandboxFormat): void {
  const magic = Buffer.from(data.subarray(0, 4)).toString('latin1');
  if (format === 'pdf' && magic !== '%PDF') throw new KbInputError('文件不是有效的 PDF');
  if (format !== 'pdf' && (data[0] !== 0x50 || data[1] !== 0x4b)) {
    throw new KbInputError(`文件不是有效的 ${format.toUpperCase()}（缺少 ZIP/OOXML 签名）`);
  }
}

/** 流式读取并在超过上限时取消 reader，避免远端超大 body 进内存。 */
async function readResponseTextCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        const sizeLabel = maxBytes >= 1024 * 1024
          ? `${(maxBytes / 1024 / 1024).toFixed(0)}MB`
          : `${Math.ceil(maxBytes / 1024)}KB`;
        throw new KbInputError(`内容超过 ${sizeLabel} 上限`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

/** 只负责构造沙箱内的 Office/EPUB/PDF 抽取脚本，不在主容器解析二进制。 */
function sandboxExtractionCode(format: SandboxFormat, filename: string): string {
  if (format === 'pdf') {
    return [
      'from pypdf import PdfReader',
      `reader = PdfReader(${JSON.stringify(filename)})`,
      'parts = []',
      'for page in reader.pages:',
      '    parts.append(page.extract_text() or "")',
      'print("\\n".join(parts))',
    ].join('\n');
  }
  if (format === 'docx') {
    return [
      'from docx import Document',
      `doc = Document(${JSON.stringify(filename)})`,
      'parts = []',
      'for paragraph in doc.paragraphs:',
      '    text = paragraph.text.strip()',
      '    if text:',
      '        parts.append(text)',
      'for table in doc.tables:',
      '    for row in table.rows:',
      '        cells = [cell.text.replace("\\n", " ").strip() for cell in row.cells]',
      '        if any(cells):',
      '            parts.append("| " + " | ".join(cells) + " |")',
      'print("\\n\\n".join(parts))',
    ].join('\n');
  }
  if (format === 'xlsx') {
    return [
      'from openpyxl import load_workbook',
      `workbook = load_workbook(${JSON.stringify(filename)}, read_only=True, data_only=True)`,
      'sections = []',
      'for sheet in workbook.worksheets:',
      '    rows = []',
      '    for row in sheet.iter_rows(values_only=True):',
      '        values = ["" if value is None else str(value).replace("|", "\\\\|").replace("\\n", " ") for value in row]',
      '        if any(value.strip() for value in values):',
      '            rows.append("| " + " | ".join(values) + " |")',
      '    if rows:',
      '        sections.append("## " + sheet.title + "\\n\\n" + "\\n".join(rows))',
      'print("\\n\\n".join(sections))',
    ].join('\n');
  }
  return [
    'from html.parser import HTMLParser',
    'import ebooklib',
    'from ebooklib import epub',
    'class TextParser(HTMLParser):',
    '    def __init__(self):',
    '        super().__init__()',
    '        self.parts = []',
    '        self.skip = 0',
    '    def handle_data(self, data):',
    '        if self.skip:',
    '            return',
    '        text = data.strip()',
    '        if text:',
    '            self.parts.append(text)',
    '    def handle_starttag(self, tag, attrs):',
    '        if tag in {"script", "style", "noscript", "svg"}:',
    '            self.skip += 1',
    '            return',
    '        if tag in {"p", "div", "br", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tr"}:',
    '            self.parts.append("\\n")',
    '    def handle_endtag(self, tag):',
    '        if tag in {"script", "style", "noscript", "svg"} and self.skip:',
    '            self.skip -= 1',
    '    def text(self):',
    '        return " ".join(self.parts).replace(" \\n ", "\\n").strip()',
    `book = epub.read_epub(${JSON.stringify(filename)})`,
    'sections = []',
    'for item in book.get_items():',
    '    if item.get_type() != ebooklib.ITEM_DOCUMENT:',
    '        continue',
    '    parser = TextParser()',
    '    parser.feed(item.get_content().decode("utf-8", errors="replace"))',
    '    text = parser.text()',
    '    if text:',
    '        sections.append(text)',
    'print("\\n\\n".join(sections))',
  ].join('\n');
}

function sandboxInbox(dataDir: string, scopeHash: string): string {
  let directory = fs.realpathSync(dataDir);
  for (const segment of ['workspaces', scopeHash, 'inbox']) {
    directory = path.join(directory, segment);
    if (!fs.lstatSync(directory, { throwIfNoEntry: false })) {
      try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
    if (!fs.lstatSync(directory).isDirectory() || path.relative(directory, fs.realpathSync(directory)) !== '') {
      throw new KbInputError('文档解析工作区路径无效。');
    }
  }
  return directory;
}

/** PDF/Office/EPUB 的解析只在隔离沙箱执行。 */
async function extractSandboxText(
  data: Uint8Array,
  format: SandboxFormat,
  scopeKey: string,
  dataDir: string,
  local: LocalSandboxService | undefined,
): Promise<string> {
  const mode = selectSandboxDriver('auto');
  const sidecar = mode === 'sidecar-http' ? sandboxSidecarEndpoint('exec') : undefined;
  if (mode === 'sidecar-http' && !sidecar) {
    throw new KbInputError('文档解析需要有效的独立沙箱地址和访问令牌。');
  }
  if (!sidecar && !local) throw new KbInputError('文档解析需要隔离沙箱，请启用内置沙箱或配置独立沙箱。');

  const scopeHash = crypto.createHash('sha256').update(scopeKey).digest('hex').slice(0, 16);
  const filename = `kb-import-${crypto.randomUUID()}.${format}`;
  let fd: number | undefined;
  let staged = false;
  try {
    const file = path.join(sandboxInbox(dataDir, scopeHash), filename);
    fd = fs.openSync(file, 'wx', 0o600);
    const opened = fs.fstatSync(fd);
    const entry = fs.lstatSync(file);
    if (!opened.isFile() || !entry.isFile() || path.relative(file, fs.realpathSync(file)) !== ''
      || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      throw new KbInputError('文档解析工作区路径无效。');
    }
    staged = true;
    fs.writeFileSync(fd, data);

    const code = sandboxExtractionCode(format, `inbox/${filename}`);
    const request = { scopeHash, language: 'python' as const, timeoutSec: 30, code };
    const signal = AbortSignal.timeout(45_000);
    let payload: { ok?: boolean; stdout?: string } | undefined;
    if (sidecar) {
      const resp = await fetch(sidecar.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sidecar.token}` },
        body: JSON.stringify(request),
        redirect: 'error',
        signal,
      });
      if (resp.ok) {
        const json = await readResponseTextCapped(resp, MAX_UPLOAD_BYTES);
        try { payload = JSON.parse(json) ?? undefined; } catch { /* invalid response */ }
      } else await resp.body?.cancel().catch(() => {});
    } else if (local) {
      payload = await local.execute({ ...request, signal });
    }
    if (payload?.ok !== true || typeof payload.stdout !== 'string') {
      throw new KbInputError(`${format.toUpperCase()} 解析失败：沙箱无法读取该文件。可先转成文本后再上传。`);
    }
    const text = payload.stdout.trim();
    if (!text) throw new KbInputError(`${format.toUpperCase()} 没有可抽取的文本；请先转成文本或 OCR 后再上传。`);
    return text;
  } catch (err) {
    if (err instanceof KbInputError) throw err;
    throw new KbInputError('文档解析服务暂时不可用，请检查沙箱配置后重试。');
  } finally {
    // 通过暂存时打开的描述符清空，交由工作区 GC 回收空文件。
    if (fd !== undefined) {
      if (staged) {
        try { fs.ftruncateSync(fd, 0); } catch { /* best effort */ }
      }
      fs.closeSync(fd);
    }
  }
}

/** 按分隔符切开并把分隔符粘在前一段末尾，保证句号/问号等语义标记不丢。 */
function splitKeepingSeparator(text: string, separator: string): string[] {
  if (!separator) return [text];
  const parts: string[] = [];
  let start = 0;
  for (;;) {
    const index = text.indexOf(separator, start);
    if (index < 0) {
      if (start < text.length) parts.push(text.slice(start));
      break;
    }
    const end = index + separator.length;
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

/** 递归到最细的可用分隔符；任何单段都不超过 chunkSize。 */
function recursivePieces(text: string, max: number, separatorIndex = 0): string[] {
  if (text.length <= max) return text.trim() ? [text] : [];
  if (separatorIndex >= CHUNK_SEPARATORS.length) {
    const pieces: string[] = [];
    for (let start = 0; start < text.length; start += max) pieces.push(text.slice(start, start + max));
    return pieces;
  }

  const separator = CHUNK_SEPARATORS[separatorIndex]!;
  if (!separator) {
    const pieces: string[] = [];
    for (let start = 0; start < text.length; start += max) pieces.push(text.slice(start, start + max));
    return pieces;
  }

  const parts = splitKeepingSeparator(text, separator);
  if (parts.length <= 1) return recursivePieces(text, max, separatorIndex + 1);
  return parts.flatMap((part) => recursivePieces(part, max, separatorIndex + 1));
}

function overlapTail(text: string, overlap: number, available: number): string {
  const length = Math.min(overlap, available, text.length);
  return length > 0 ? text.slice(text.length - length) : '';
}

/**
 * 中文优先递归分块：优先段落、换行、中英文句末标点、逗号、空格，最后才按字符硬切。
 * overlap 从上一块末尾复制，不改变原文中的标点位置。
 */
export function chunkText(raw: string, size = 500, overlap = 80): string[] {
  const text = raw.replace(/\r\n/g, '\n').trim();
  const max = Math.max(10, Math.floor(size));
  const safeOverlap = Math.min(Math.max(0, Math.floor(overlap)), max - 1);
  if (!text) return [];

  const pieces = recursivePieces(text, max);
  const chunks: string[] = [];
  let current = '';

  for (const piece of pieces) {
    if (!piece.trim()) continue;
    if (!current) {
      current = piece;
      continue;
    }
    if (current.length + piece.length <= max) {
      current += piece;
      continue;
    }

    chunks.push(current.trim());
    const tail = overlapTail(current, safeOverlap, Math.max(0, max - piece.length));
    current = `${tail}${piece}`;
  }
  if (current.trim()) chunks.push(current.trim());

  return chunks.filter(Boolean);
}

// ---------------------------------------------------------------------------
// 向量 / 校准 / RRF / Rerank 工具
// ---------------------------------------------------------------------------

/** 按 profile 的最热维度截断并做 L2 归一化，写入 sqlite-vec 的 float blob。 */
function toVectorBytes(vector: Float32Array, dimension: number): Uint8Array {
  const out = new Float32Array(dimension);
  const count = Math.min(vector.length, dimension);
  let sumSquares = 0;
  for (let i = 0; i < count; i++) {
    out[i] = vector[i];
    sumSquares += vector[i] * vector[i];
  }
  const norm = Math.sqrt(sumSquares);
  if (norm > 0) {
    for (let i = 0; i < count; i++) out[i] /= norm;
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/**
 * BM25 每库量纲不同：先在每个 base 内 min-max，再跨库比较。
 * 单条或完全同分时统一记 1，避免把“只有一条命中”的库误判为低相关。
 */
export function calibratePerBase(candidates: ScoreCandidate[]): RankedId[] {
  const groups = new Map<number, ScoreCandidate[]>();
  for (const candidate of candidates) {
    const group = groups.get(candidate.baseId) ?? [];
    group.push(candidate);
    groups.set(candidate.baseId, group);
  }

  const calibrated: Array<RankedId & { baseId: number; rawScore: number }> = [];
  for (const [baseId, group] of groups) {
    const scores = group.map((candidate) => candidate.score);
    const min = Math.min(...scores);
    const max = Math.max(...scores);
    const span = max - min;
    for (const candidate of group) {
      calibrated.push({
        id: candidate.id,
        score: span > 0 ? (candidate.score - min) / span : 1,
        baseId,
        rawScore: candidate.score,
      });
    }
  }

  return calibrated
    .sort((a, b) => b.score - a.score || b.rawScore - a.rawScore || a.baseId - b.baseId || a.id - b.id)
    .map(({ id, score }) => ({ id, score }));
}

/** 稠密分全局 min-max；NaN/Infinity 在入口已被过滤。 */
export function calibrateGlobal(candidates: ScoreCandidate[]): RankedId[] {
  if (!candidates.length) return [];
  const scores = candidates.map((candidate) => candidate.score);
  const min = Math.min(...scores);
  const max = Math.max(...scores);
  const span = max - min;
  return candidates
    .map((candidate) => ({
      id: candidate.id,
      score: span > 0 ? (candidate.score - min) / span : 1,
      rawScore: candidate.score,
    }))
    .sort((a, b) => b.score - a.score || b.rawScore - a.rawScore || a.id - b.id)
    .map(({ id, score }) => ({ id, score }));
}

/** 内容哈希去重：调用方应先按相关度排序，保留每个正文哈希的最高分命中。 */
export function dedupeByContent<T extends { content: string }>(hits: T[]): T[] {
  const seen = new Set<string>();
  const deduped: T[] = [];
  for (const hit of hits) {
    const normalized = hit.content.replace(/\s+/g, ' ').trim();
    const digest = crypto.createHash('sha256').update(normalized).digest('hex');
    if (seen.has(digest)) continue;
    seen.add(digest);
    deduped.push(hit);
  }
  return deduped;
}

/** 只保留协议、主机与路径；query/fragment 与 userinfo 永不进日志。 */
export function redactUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

/** 防止第三方错误文本把 API Key 或完整 query 带回日志。 */
export function redactRerankError(error: unknown, apiKey: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  const withoutQuery = raw.replace(/https?:\/\/[^\s]+/gi, (url) => redactUrlForLog(url));
  return apiKey ? withoutQuery.split(apiKey).join('[redacted]') : withoutQuery;
}

export class RerankCircuitBreaker {
  private fingerprint = '';
  private failures = 0;
  private openUntil = 0;

  private syncFingerprint(fingerprint: string): void {
    if (this.fingerprint === fingerprint) return;
    this.fingerprint = fingerprint;
    this.failures = 0;
    this.openUntil = 0;
  }

  isOpen(fingerprint: string, now = Date.now()): boolean {
    this.syncFingerprint(fingerprint);
    return now < this.openUntil;
  }

  recordSuccess(fingerprint: string): void {
    this.syncFingerprint(fingerprint);
    this.failures = 0;
    this.openUntil = 0;
  }

  recordFailure(fingerprint: string, now = Date.now()): number {
    this.syncFingerprint(fingerprint);
    this.failures += 1;
    const delay = RERANK_BREAKER_DELAYS_MS[Math.min(this.failures - 1, RERANK_BREAKER_DELAYS_MS.length - 1)]!;
    this.openUntil = now + delay;
    return this.openUntil;
  }

  snapshot(fingerprint: string, now = Date.now()): { open: boolean; failures: number; retryAt: number } {
    this.syncFingerprint(fingerprint);
    return { open: now < this.openUntil, failures: this.failures, retryAt: this.openUntil };
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 兼容 `results[]`（Jina/Cohere）与 `data[]`（OpenAI-compatible）两种 rerank 返回。 */
export function parseRerankScores(payload: unknown, count: number): Map<number, number> {
  const root = asRecord(payload);
  if (!root) return new Map();
  const rawEntries = Array.isArray(root.results) ? root.results : Array.isArray(root.data) ? root.data : [];
  const scores = new Map<number, number>();
  for (const rawEntry of rawEntries) {
    const entry = asRecord(rawEntry);
    if (!entry) continue;
    const index = Number(entry.index);
    const score = Number(entry.relevance_score ?? entry.score);
    if (!Number.isInteger(index) || index < 0 || index >= count || !Number.isFinite(score)) continue;
    scores.set(index, score);
  }
  return scores;
}

function rerankFingerprint(config: RerankConfig): string {
  const keyHash = crypto.createHash('sha256').update(config.apiKey).digest('hex');
  return crypto.createHash('sha256').update(`${config.baseUrl}\n${keyHash}`).digest('hex');
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

/** WebUI 检索测试台传入的 scopeKey → 受隐私墙保护的合成事件。 */
function eventForScope(scopeKey: string): UnifiedMessageEvent {
  const raw = String(scopeKey || '').trim();
  if (!SAFE_SCOPE_KEY_RE.test(raw)) {
    throw new KbInputError('scopeKey 必须形如 qq:group:123 或 web:private:uid');
  }
  const [network, kind, ...target] = raw.split(':');
  const chatType = kind as 'group' | 'private';
  const targetId = target.join(':');
  return {
    platform: network === 'web' ? 'webchat' : 'onebot',
    chatType,
    scopeKey: raw as ScopeKey,
    sessionId: chatType === 'group' ? `group:${targetId}` : `private:${targetId}`,
    ...(chatType === 'group' ? { groupId: targetId } : {}),
    senderId: chatType === 'private' ? targetId : 'web-test',
    senderName: chatType === 'private' ? targetId : 'web-test',
    isAtBot: true,
    isReplyToBot: false,
    text: '',
    reply: async () => {},
  };
}

function normalizeKbScope(visibility: string, raw: string): string {
  const value = raw.trim();
  if (visibility === 'public') return 'global';
  if (!SAFE_SCOPE_KEY_RE.test(value)) return '';
  const expected = visibility === 'group_shared' ? 'group' : 'private';
  return value.split(':')[1] === expected ? value : '';
}

function hasValidKbScope(base: { visibility: string; scope_key: string }): boolean {
  return ALLOWED_VISIBILITIES.has(base.visibility)
    && normalizeKbScope(base.visibility, base.scope_key) === base.scope_key;
}

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  const log = pluginLogger(ctx, name);
  const lookupImpl =
    typeof config.lookupImpl === 'function'
      ? (config.lookupImpl as (host: string, opts: { all: true }) => Promise<Array<{ address: string }>>)
      : async (host: string) => (await resolveHostAddresses(host)).map((address) => ({ address }));
  const db = ctx.storage.db;
  const vectorState = ctx.storage as unknown as { vecAvailable?: boolean };
  const chunkSize = Math.max(10, Number(config.chunkSize) || 500);
  const chunkOverlap = Math.max(0, Number(config.chunkOverlap ?? 80));
  const defaultTopK = Math.max(1, Number(config.topK) || 4);
  const injectMode = config.injectMode === 'auto_slot' ? 'auto_slot' : 'tool_only';
  const rerankConfig: RerankConfig = {
    baseUrl: String(config.rerankBaseUrl ?? '').trim(),
    apiKey: String(config.rerankApiKey ?? '').trim(),
    model: String(config.rerankModel ?? '').trim(),
  };
  const rerankEnabled = Boolean(rerankConfig.baseUrl && rerankConfig.apiKey);
  const rerankCircuit = new RerankCircuitBreaker();
  const rerankNow = typeof config.rerankNowImpl === 'function' ? (config.rerankNowImpl as () => number) : Date.now;

  ctx.storage.migrate(name, 1, [
    `CREATE TABLE IF NOT EXISTS kb_bases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('public','group_shared','private')),
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS kb_docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      base_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'upload',
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS kb_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      base_id INTEGER NOT NULL,
      doc_id INTEGER NOT NULL,
      scope_key TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('public','group_shared','private')),
      content TEXT NOT NULL,
      vec_status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_kb_chunks_scope ON kb_chunks (visibility, scope_key, base_id)`,
    `CREATE VIRTUAL TABLE IF NOT EXISTS fts_kb USING fts5(content_seg, tokenize='unicode61')`,
  ]);
  ctx.storage.migrate(name, 2, [
    'ALTER TABLE kb_docs ADD COLUMN content_hash TEXT',
  ]);
  ctx.storage.migrate(name, 3, [
    "ALTER TABLE kb_bases ADD COLUMN description TEXT NOT NULL DEFAULT ''",
    'ALTER TABLE kb_bases ADD COLUMN chunk_size INTEGER',
    'ALTER TABLE kb_bases ADD COLUMN chunk_overlap INTEGER',
    'ALTER TABLE kb_bases ADD COLUMN top_k INTEGER',
  ]);

  const baseParams = (base: KbBaseRow) => ({
    chunkSize: base.chunk_size ?? chunkSize,
    chunkOverlap: base.chunk_overlap ?? chunkOverlap,
    topK: base.top_k ?? defaultTopK,
  });

  const baseView = (base: KbBaseRow) => ({ ...base, scopeKey: base.scope_key, params: baseParams(base) });

  const editableBase = (req: WebuiRequest, id: number): KbBaseRow => {
    const requestedScope = req.query?.scopeKey ?? req.body?.scopeKey;
    let condition = '';
    const params: unknown[] = [id];
    if (requestedScope !== undefined) {
      if (requestedScope === 'global') {
        condition = " AND b.visibility='public'";
      } else {
        try {
          const privacy = ctx.storage.privacyClause(eventForScope(String(requestedScope)), 'b');
          condition = ` AND ${privacy.sql}`;
          params.push(...privacy.params);
        } catch {
          throw new KbNotFoundError('Knowledge base not found or inaccessible');
        }
      }
    }
    const base = db.prepare(`SELECT b.* FROM kb_bases b WHERE b.id=?${condition}`).get(...params) as KbBaseRow | undefined;
    if (!base || !hasValidKbScope(base)) throw new KbNotFoundError('Knowledge base not found or inaccessible');
    return base;
  };

  let disposed = false;
  let rebuilding = false;
  let activeVectorSignature = '';
  const activeControllers = new Set<AbortController>();
  const disposers: Array<() => void> = [];

  ctx.effect(() => () => {
    disposed = true;
    for (const controller of activeControllers) controller.abort();
    activeControllers.clear();
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // 单个 disposer 失败不影响其余清理
      }
    }
  });

  const tableSql = (table: string): string | undefined =>
    (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as { sql?: string } | undefined)?.sql;

  const getMeta = (key: string): string | undefined => {
    try {
      return (db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value?: string } | undefined)?.value;
    } catch {
      return undefined;
    }
  };

  const setMeta = (key: string, value: string): void => {
    try {
      db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
    } catch {
      // meta 表异常不应阻断知识库主流程
    }
  };

  const rerankEndpoint = (): string => {
    const url = new URL(rerankConfig.baseUrl);
    if (url.pathname === '/' || !url.pathname) url.pathname = '/rerank';
    return url.href;
  };

  const rerankHits = async (
    query: string,
    hits: KbHit[],
    signal?: AbortSignal,
  ): Promise<RerankRuntime> => {
    if (!rerankEnabled || hits.length < 2) return { hits, applied: false, circuitOpen: false };
    if (signal?.aborted) return { hits, applied: false, circuitOpen: false };
    const fingerprint = rerankFingerprint(rerankConfig);
    if (rerankCircuit.isOpen(fingerprint, rerankNow())) return { hits, applied: false, circuitOpen: true };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Rerank 超时')), RERANK_TIMEOUT_MS);
    timer.unref?.();
    const forwardAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener('abort', forwardAbort, { once: true });

    try {
      const deadline = rerankNow() + RERANK_TIMEOUT_MS;
      const endpoint = await assertPublicUrl(lookupImpl, rerankEndpoint(), deadline);
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rerankConfig.apiKey}`,
        },
        body: JSON.stringify({
          ...(rerankConfig.model ? { model: rerankConfig.model } : {}),
          query,
          documents: hits.map((hit) => String(hit.content ?? '')),
        }),
      });

      if (response.status === 401 || response.status === 402 || response.status === 403) {
        if (response.body) await response.body.cancel().catch(() => {});
        const retryAt = rerankCircuit.recordFailure(fingerprint, rerankNow());
        log.warn(
          `知识库 Rerank 熔断：HTTP ${response.status} @ ${redactUrlForLog(endpoint)}，${Math.ceil(
            (retryAt - rerankNow()) / 1000,
          )}s 后重试`,
        );
        return { hits, applied: false, circuitOpen: true };
      }
      if (!response.ok) {
        if (response.body) await response.body.cancel().catch(() => {});
        log.warn(`知识库 Rerank 暂时失败：HTTP ${response.status} @ ${redactUrlForLog(endpoint)}，已降级为 RRF`);
        return { hits, applied: false, circuitOpen: false };
      }

      const text = await readResponseTextCapped(response, MAX_RERANK_BYTES);
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        log.warn(`知识库 Rerank 返回非 JSON @ ${redactUrlForLog(endpoint)}，已降级为 RRF`);
        return { hits, applied: false, circuitOpen: false };
      }
      const scores = parseRerankScores(payload, hits.length);
      if (!scores.size) {
        log.warn(`知识库 Rerank 返回无有效分数 @ ${redactUrlForLog(endpoint)}，已降级为 RRF`);
        return { hits, applied: false, circuitOpen: false };
      }

      rerankCircuit.recordSuccess(fingerprint);
      const reranked = hits
        .map((hit, index) => ({
          ...hit,
          rrfScore: hit.rrfScore ?? hit.score,
          score: Number((scores.get(index) ?? 0).toFixed(6)),
          contentHash: crypto
            .createHash('sha256')
            .update(String(hit.content ?? '').replace(/\s+/g, ' ').trim())
            .digest('hex'),
        }))
        .sort(
          (a, b) =>
            b.score - a.score ||
            (b.rrfScore ?? 0) - (a.rrfScore ?? 0) ||
            a.contentHash.localeCompare(b.contentHash),
        )
        .map(({ contentHash: _contentHash, ...hit }) => hit);
      return { hits: reranked, applied: true, circuitOpen: false };
    } catch (error) {
      if (signal?.aborted) return { hits, applied: false, circuitOpen: false };
      log.warn(`知识库 Rerank 调用失败，已降级为 RRF：${redactRerankError(error, rerankConfig.apiKey)}`);
      return { hits, applied: false, circuitOpen: false };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forwardAbort);
    }
  };

  const embedItems = async (items: EmbedItem[], dimension: number, signal?: AbortSignal): Promise<number> => {
    let embedded = 0;
    for (let offset = 0; offset < items.length && !disposed && !signal?.aborted; offset += EMBED_BATCH_SIZE) {
      const batch = items.slice(offset, offset + EMBED_BATCH_SIZE);
      const { vectors } = await ctx.llm.embed({
        texts: batch.map((item) => item.content),
        kind: 'document',
        modality: 'text',
        signal,
      });
      if (disposed || signal?.aborted) break;
      for (let index = 0; index < batch.length; index++) {
        const vector = vectors[index];
        if (!vector?.length) continue;
        const id = batch[index]!.id;
        db.prepare('DELETE FROM vec_kb WHERE rowid = CAST(? AS INTEGER)').run(id);
        db.prepare('INSERT INTO vec_kb(rowid, embedding) VALUES (CAST(? AS INTEGER), ?)').run(
          id,
          toVectorBytes(vector, dimension),
        );
        db.prepare("UPDATE kb_chunks SET vec_status='done' WHERE id=?").run(id);
        embedded++;
      }
    }
    return embedded;
  };

  const backfillPending = async (dimension: number, signal: AbortSignal): Promise<void> => {
    let guard = 0;
    while (!disposed && !signal.aborted && guard < 2000) {
      guard += 1;
      const pending = db
        .prepare("SELECT id, content FROM kb_chunks WHERE vec_status='pending' LIMIT 100")
        .all() as EmbedItem[];
      if (!pending.length) break;
      const embedded = await embedItems(pending, dimension, signal);
      if (embedded === 0) break;
    }
  };

  const startBackfill = (dimension: number): void => {
    if (rebuilding || disposed) return;
    rebuilding = true;
    const controller = new AbortController();
    activeControllers.add(controller);
    void backfillPending(dimension, controller.signal)
      .catch((error) => log.warn('知识库向量回填中断，保留 FTS5 召回', error))
      .finally(() => {
        activeControllers.delete(controller);
        rebuilding = false;
      });
  };

  /**
   * 确保 `vec_kb` 与当前 embedding profile 的维度一致。
   * 维度切换时重建向量表，并在后台线程式地（异步）回填历史分块；失败降级为纯 FTS。
   */
  const ensureVectorIndex = (): { profile: EmbedProfile; dimension: number } | null => {
    const profile = ctx.llm.embedProfile('text');
    if (!profile || vectorState.vecAvailable === false) return null;

    const dimension = Math.max(1, Math.floor(profile.hotDim || profile.dim));
    const signature = `${profile.id}:${dimension}`;
    const ddl = tableSql('vec_kb');
    const previousSignature = getMeta('kb_vec_profile') || activeVectorSignature;
    if (ddl && previousSignature === signature && ddl.includes(`float[${dimension}]`)) {
      return { profile, dimension };
    }

    const switched = Boolean(ddl || (previousSignature && previousSignature !== signature));
    try {
      if (ddl) db.exec('DROP TABLE IF EXISTS vec_kb');
      ctx.storage.createVectorTable('vec_kb', dimension, 'float');
      activeVectorSignature = signature;
      setMeta('kb_vec_profile', signature);

      if (switched) {
        db.prepare("UPDATE kb_chunks SET vec_status='pending'").run();
        startBackfill(dimension);
      }
      return { profile, dimension };
    } catch (error) {
      log.warn('知识库向量索引初始化失败，降级为 FTS5', error);
      return null;
    }
  };

  ensureVectorIndex();

  const ingestDocument = async (baseId: number, title: string, source: string, text: string) => {
    const base =
      Number.isInteger(baseId) && baseId > 0
        ? (db.prepare('SELECT * FROM kb_bases WHERE id=?').get(baseId) as KbBaseRow | undefined)
        : null;
    if (!base) throw new KbInputError(`知识库 #${baseId} 不存在`);
    if (!hasValidKbScope(base)) throw new KbInputError('知识库作用域无效，请重新创建知识库');

    const contentHash = crypto.createHash('sha256').update(text).digest('hex');
    const duplicate = db
      .prepare('SELECT id FROM kb_docs WHERE base_id=? AND content_hash=? LIMIT 1')
      .get(baseId, contentHash) as { id?: number } | undefined;
    if (duplicate?.id) throw new KbInputError(`该知识库已存在完全相同内容的文档（#${duplicate.id}）`);

    const settings = baseParams(base);
    const parts = chunkText(text, settings.chunkSize, settings.chunkOverlap);
    if (!parts.length) throw new KbInputError('文档内容为空');

    const now = Date.now();
    const items: EmbedItem[] = [];
    const docId = db.transaction(() => {
      const insertedDocId = Number(
        db.prepare('INSERT INTO kb_docs(base_id,title,source,created_at,content_hash) VALUES(?,?,?,?,?)')
          .run(baseId, title, source, now, contentHash)
          .lastInsertRowid,
      );
      for (const content of parts) {
        const chunkId = Number(
          db
            .prepare(
              "INSERT INTO kb_chunks(base_id,doc_id,scope_key,visibility,content,vec_status,created_at) VALUES(?,?,?,?,?,'pending',?)",
            )
            .run(baseId, insertedDocId, base.scope_key, base.visibility, content, now).lastInsertRowid,
        );
        const segmented = ctx.storage.segment(content);
        if (segmented) {
          db.prepare('INSERT INTO fts_kb(rowid, content_seg) VALUES (CAST(? AS INTEGER), ?)').run(chunkId, segmented);
        }
        items.push({ id: chunkId, content });
      }
      return insertedDocId;
    })();

    let embeddedCount = 0;
    const vector = ensureVectorIndex();
    if (vector && !rebuilding) {
      try {
        embeddedCount = await embedItems(items, vector.dimension);
      } catch (error) {
        log.warn(`知识库文档 #${docId} 向量化失败，保留 pending 待回填`, error);
      }
    }

    return {
      ok: true,
      docId,
      baseId,
      title,
      chunkCount: items.length,
      embeddedCount,
      pendingCount: items.length - embeddedCount,
    };
  };

  const searchKnowledgeBase = async (
    event: UnifiedMessageEvent | undefined,
    query: string,
    topK: number | undefined = undefined,
    baseId?: number,
    signal?: AbortSignal,
    publicOnly = false,
  ) => {
    const trimmed = query.trim();
    const base = baseId ? db.prepare('SELECT * FROM kb_bases WHERE id=?').get(baseId) as KbBaseRow | undefined : undefined;
    const limit = Math.max(1, Math.min(20, Math.floor(topK || (base ? baseParams(base).topK : defaultTopK))));
    if (!trimmed) {
      return { query: trimmed, usedVector: false, reranked: false, rerankCircuitOpen: false, hits: [] as KbHit[] };
    }

    // 所有召回路径都必须拼隐私墙（visibility + scope_key），不能只依赖 FTS/向量结果。
    const clause = publicOnly
      ? { sql: "(c.visibility='public' AND c.scope_key='global')", params: [] }
      : event ? ctx.storage.privacyClause(event, 'c') : { sql: '1 = 0', params: [] };
    const privacy = {
      sql: `${clause.sql} AND EXISTS (SELECT 1 FROM kb_bases owner WHERE owner.id=c.base_id
        AND owner.scope_key=c.scope_key AND owner.visibility=c.visibility
        AND (owner.visibility<>'public' OR owner.scope_key='global'))`,
      params: clause.params,
    };
    const baseFilterSql = baseId ? ' AND c.base_id=?' : '';
    const baseFilterParams = baseId ? [baseId] : [];
    const candidateLimit = Math.max(limit * 4, 24);

    const ftsExpression = buildFtsMatchQuery(trimmed);

    let ftsRanked: RankedId[] = [];
    let vectorRanked: RankedId[] = [];
    let usedVector = false;

    if (ftsExpression) {
      try {
        const baseRows = db
          .prepare(
            `SELECT DISTINCT c.base_id FROM kb_chunks c
             WHERE ${privacy.sql}${baseFilterSql}
             ORDER BY c.base_id LIMIT 65`,
          )
          .all(...privacy.params, ...baseFilterParams) as Array<{ base_id: number }>;
        if (baseRows.length > 64) {
          log.warn('知识库可见库数量超过单次检索上限 64，已截断低优先级库');
        }
        const ftsCandidates: ScoreCandidate[] = [];
        for (const { base_id: candidateBaseId } of baseRows.slice(0, 64)) {
          const rows = db
            .prepare(
              `SELECT c.id, c.base_id, -bm25(fts_kb) AS raw_score
               FROM fts_kb f JOIN kb_chunks c ON c.id=f.rowid
               WHERE f.content_seg MATCH ? AND ${privacy.sql} AND c.base_id=?
               ORDER BY raw_score DESC LIMIT ?`,
            )
            .all(ftsExpression, ...privacy.params, Number(candidateBaseId), candidateLimit) as Array<{
            id: number;
            base_id: number;
            raw_score: number;
          }>;
          ftsCandidates.push(
            ...rows.map((row) => ({
              id: Number(row.id),
              baseId: Number(row.base_id),
              score: Number(row.raw_score),
            })),
          );
        }
        ftsRanked = calibratePerBase(ftsCandidates);
      } catch (error) {
        log.warn('知识库 FTS5 召回失败，继续尝试向量召回', error);
      }
    }

    const vector = ensureVectorIndex();
    if (vector && !rebuilding && tableSql('vec_kb')) {
      try {
        const result = await ctx.llm.embed({ texts: [trimmed], kind: 'query', modality: 'text', signal });
        if (result.vectors[0]?.length) {
          const raw = db
            .prepare(
              'SELECT rowid, distance FROM vec_kb WHERE embedding MATCH ? AND k = CAST(? AS INTEGER) ORDER BY distance ASC',
            )
            .all(toVectorBytes(result.vectors[0], vector.dimension), Math.max(limit * 8, 64)) as Array<{
              rowid: number;
              distance: number;
            }>;
          if (raw.length) {
            const ids = raw.map((row) => Number(row.rowid));
            const placeholders = ids.map(() => '?').join(',');
            const allowed = new Set(
              (
                db
                  .prepare(
                    `SELECT c.id FROM kb_chunks c WHERE c.id IN (${placeholders}) AND ${privacy.sql}${baseFilterSql}`,
                  )
                  .all(...ids, ...privacy.params, ...baseFilterParams) as Array<{ id: number }>
              ).map((row) => Number(row.id)),
            );
            const distances = new Map(raw.map((row) => [Number(row.rowid), Number(row.distance)]));
            vectorRanked = calibrateGlobal(
              ids
                .filter((id) => allowed.has(id))
                .map((id) => ({ id, baseId: 0, score: 1 - (distances.get(id) ?? 2) }))
                .filter((candidate) => Number.isFinite(candidate.score)),
            );
          }
          usedVector = true;
        }
      } catch (error) {
        log.warn('知识库向量召回失败，降级为 FTS5', error);
      }
    }

    const ranked = rrfFuse(
      [
        { weight: 1.0, items: ftsRanked },
        { weight: 1.2, items: vectorRanked },
      ],
      60,
    ).slice(0, candidateLimit);
    if (!ranked.length) {
      return { query: trimmed, usedVector, reranked: false, rerankCircuitOpen: false, hits: [] as KbHit[] };
    }

    const scoreById = new Map(ranked.map((item) => [item.id, item.score]));
    const placeholders = ranked.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT c.id, c.base_id, b.name AS base_name, c.doc_id, d.title AS doc_title, d.source,
                c.visibility, c.scope_key, c.content
         FROM kb_chunks c
         JOIN kb_docs d ON d.id=c.doc_id
         JOIN kb_bases b ON b.id=c.base_id
         WHERE c.id IN (${placeholders}) AND ${privacy.sql}${baseFilterSql}`,
      )
      .all(...ranked.map((item) => item.id), ...privacy.params, ...baseFilterParams) as KbChunkRow[];

    const fusedHits = rows
      .map((row) => {
        const content = String(row.content);
        return {
          id: Number(row.id),
          baseId: Number(row.base_id),
          baseName: String(row.base_name),
          docId: Number(row.doc_id),
          docTitle: String(row.doc_title),
          source: String(row.source),
          visibility: String(row.visibility),
          scopeKey: String(row.scope_key),
          content,
          score: Number((scoreById.get(Number(row.id)) ?? 0).toFixed(6)),
          contentHash: crypto.createHash('sha256').update(content.replace(/\s+/g, ' ').trim()).digest('hex'),
        };
      })
      .sort((a, b) => b.score - a.score || a.contentHash.localeCompare(b.contentHash))
      .map(({ contentHash: _contentHash, ...hit }) => hit);
    const deduped = dedupeByContent(fusedHits);
    const rerankResult = await rerankHits(trimmed, deduped, signal);

    return {
      query: trimmed,
      usedVector,
      reranked: rerankResult.applied,
      rerankCircuitOpen: rerankResult.circuitOpen,
      hits: rerankResult.hits.slice(0, limit) as KbHit[],
    };
  };

  disposers.push(
    ctx.pipeline.registerTool({
      name: 'search_knowledge_base',
      triggers: ['文档', '手册', '知识库', '查资料', '规则'],
      scope: 'all',
      description: '检索知识库文档与规则手册（遵循隐私隔离）',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          topK: { type: 'number' },
        },
        required: ['query'],
      },
      async execute(args, { event, signal }) {
        const query = String(args?.query ?? '').trim();
        if (!query) return '请提供要检索的关键词或问题。';
        if (!event) return '知识库检索需要有效的会话作用域。';
        const { hits } = await searchKnowledgeBase(
          event,
          query,
          Number(args?.topK) || defaultTopK,
          undefined,
          signal,
        );
        return hits.length
          ? hits
              .map(
                (hit, index) =>
                  `[${index + 1}] 《${hit.docTitle}》(${hit.baseName} · score=${hit.score.toFixed(4)})\n${hit.content}`,
              )
              .join('\n\n')
          : '知识库中未找到相关内容。';
      },
    }),
  );

  if (injectMode === 'auto_slot') {
    ctx.on('bot/prepare-context', async (req: PipelineRequest) => {
      const query = `${req.event.text} ${req.event.quoted?.text ?? ''}`.trim();
      if (!query) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('知识库自动注入超时')), AUTO_SLOT_TIMEOUT_MS);
      timer.unref?.();
      let hits: KbHit[] = [];
      try {
        ({ hits } = await searchKnowledgeBase(req.event, query, defaultTopK, undefined, controller.signal));
      } catch (error) {
        log.warn('知识库自动注入失败，本轮跳过', error);
      } finally {
        clearTimeout(timer);
      }
      if (hits.length) {
        req.contextSlots[name] =
          `<knowledge_base>\n${hits
            .map((hit) => `[来源: ${hit.docTitle} | score=${hit.score.toFixed(4)}] ${hit.content}`)
            .join('\n')}\n</knowledge_base>`;
      }
    });
  }

  /**
   * 路由包装：参数错误回 400 并保留可操作提示；内部异常只记服务端日志，
   * 对客户端统一返回脱敏文案，绝不泄漏 SQL / 堆栈 / 文件路径。
   */
  const route = (method: string, subPath: string, handler: (req: WebuiRequest) => unknown): void => {
    disposers.push(
      ctx.webui.registerRoute(name, method, subPath, async (req, res) => {
        try {
          return await handler(req);
        } catch (error) {
          const notFound = error instanceof KbNotFoundError;
          const validationError = error instanceof KbInputError;
          if (validationError) log.warn(`参数校验失败: ${error.message}`);
          else log.error('知识库路由执行失败', error);
          const status = notFound ? 404 : validationError ? 400 : 500;
          const message = validationError
            ? error.message
            : '知识库操作失败，请稍后重试；若持续失败请查看服务端日志。';
          if (res?.writeHead) {
            res.writeHead?.(status, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end?.(JSON.stringify({ ok: false, error: message }));
            return;
          }
          throw error;
        }
      }),
    );
  };

  disposers.push(
    ctx.webui.registerPage({
      pluginName: name,
      title: '知识库',
      group: 'extension',
      icon: '📚',
      tooltip: '轻量知识库 RAG、文档上传、URL 抓取与召回测试台',
      view: 'knowledge-base',
    }),
  );

  route('GET', '/bases', () => ({
    bases: (
      db
        .prepare(
          `SELECT b.*,
                  (SELECT COUNT(*) FROM kb_docs d WHERE d.base_id=b.id) AS docCount,
                  (SELECT COUNT(*) FROM kb_chunks c WHERE c.base_id=b.id) AS chunkCount,
                  (SELECT COUNT(*) FROM kb_chunks c WHERE c.base_id=b.id AND c.vec_status='pending') AS pendingCount
           FROM kb_bases b ORDER BY b.id DESC`,
        )
        .all() as Array<KbBaseRow & { scope_key: string }>
    ).map(baseView),
    docs: db
      .prepare(
        `SELECT d.*,
                (SELECT COUNT(*) FROM kb_chunks c WHERE c.doc_id=d.id) AS chunkCount
         FROM kb_docs d ORDER BY d.id DESC LIMIT 100`,
      )
      .all(),
    stats: {
      docs: Number((db.prepare('SELECT COUNT(*) AS c FROM kb_docs').get() as { c: number }).c),
      chunks: Number((db.prepare('SELECT COUNT(*) AS c FROM kb_chunks').get() as { c: number }).c),
      scopes: db
        .prepare(
          `SELECT c.scope_key AS scopeKey, COUNT(DISTINCT c.doc_id) AS docs, COUNT(*) AS chunks
           FROM kb_chunks c GROUP BY c.scope_key ORDER BY chunks DESC LIMIT 12`,
        )
        .all(),
    },
    embedProfile: ctx.llm.embedProfile('text') ?? null,
    vecAvailable: vectorState.vecAvailable !== false,
    rebuilding,
    config: { chunkSize, chunkOverlap, topK: defaultTopK, injectMode },
  }));

  route('POST', '/bases', (req) => {
    const body = req.body ?? {};
    const title = String(body.name ?? '').trim();
    const visibility = String(body.visibility || 'public');
    if (!title || !ALLOWED_VISIBILITIES.has(visibility)) {
      throw new KbInputError('名称不能为空且 visibility 仅限 public/group_shared/private');
    }

    const rawScope = String(body.scopeKey ?? '').trim();

    let scope = '';
    if (visibility === 'public') {
      if (rawScope && rawScope !== 'global') throw new KbInputError('公共知识库的 scopeKey 必须为 global');
      scope = 'global';
    } else {
      if (!rawScope) throw new KbInputError(`${visibility} 必须指定 scopeKey`);
      const normalized = normalizeKbScope(visibility, rawScope);
      if (!normalized) throw new KbInputError('scopeKey 必须为 v2 作用域且 group/private 类型与 visibility 一致');
      scope = normalized;
    }

    const createdAt = Date.now();
    const id = Number(
      db
        .prepare('INSERT INTO kb_bases(name,scope_key,visibility,created_at) VALUES(?,?,?,?)')
        .run(title, scope, visibility, createdAt).lastInsertRowid,
    );
    return {
      ok: true,
      id,
      base: { id, name: title, scope_key: scope, scopeKey: scope, visibility, created_at: createdAt },
    };
  });

  route('PATCH', '/kbs/:id', (req) => {
    const id = Number(req.params?.id);
    if (!Number.isInteger(id) || id <= 0) throw new KbInputError('Invalid knowledge base ID');
    const base = editableBase(req, id);
    const body = req.body ?? {};
    const title = body.name === undefined ? base.name : body.name;
    const description = body.description === undefined ? base.description : body.description;
    if (typeof title !== 'string' || !title.trim()) throw new KbInputError('Name must be a nonempty string');
    if (typeof description !== 'string') throw new KbInputError('description must be a string');
    if (body.params !== undefined && (body.params === null || typeof body.params !== 'object' || Array.isArray(body.params))) {
      throw new KbInputError('params must be an object');
    }
    const updates = (body.params ?? {}) as Record<string, unknown>;
    if (Object.keys(updates).some((key) => !['chunkSize', 'chunkOverlap', 'topK'].includes(key))) {
      throw new KbInputError('params contains unsupported fields');
    }
    const settings = { ...baseParams(base), ...updates };
    const validInteger = (value: unknown, min: number, max: number): value is number =>
      typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
    if (!validInteger(settings.chunkSize, 100, 2000)
      || !validInteger(settings.chunkOverlap, 0, Math.min(400, Number(settings.chunkSize) - 1))
      || !validInteger(settings.topK, 1, 12)) {
      throw new KbInputError('chunkSize must be an integer in 100..2000, chunkOverlap in 0..400 and below chunkSize, topK in 1..12');
    }
    db.prepare('UPDATE kb_bases SET name=?,description=?,chunk_size=?,chunk_overlap=?,top_k=? WHERE id=?')
      .run(title.trim(), description, settings.chunkSize, settings.chunkOverlap, settings.topK, id);
    return { ok: true, id, base: baseView(editableBase(req, id)) };
  });

  route('DELETE', '/kbs/:id/chunks/:chunkId', (req) => {
    const id = Number(req.params?.id);
    const chunkId = Number(req.params?.chunkId);
    if (!Number.isInteger(id) || id <= 0) throw new KbInputError('Invalid knowledge base ID');
    if (!Number.isInteger(chunkId) || chunkId <= 0) throw new KbInputError('Invalid chunk ID');
    const hasVectorTable = Boolean(tableSql('vec_kb'));
    db.transaction(() => {
      editableBase(req, id);
      const chunk = db.prepare('SELECT id FROM kb_chunks WHERE id=? AND base_id=?').get(chunkId, id);
      if (!chunk) throw new KbNotFoundError('Chunk not found or inaccessible');
      db.prepare('DELETE FROM fts_kb WHERE rowid = CAST(? AS INTEGER)').run(chunkId);
      if (hasVectorTable) db.prepare('DELETE FROM vec_kb WHERE rowid = CAST(? AS INTEGER)').run(chunkId);
      db.prepare('DELETE FROM kb_chunks WHERE id=? AND base_id=?').run(chunkId, id);
    })();
    return { ok: true, id, chunkId, deleted: true };
  });

  route('DELETE', '/bases/:id', (req) => {
    const id = Number(req.params?.id);
    if (!Number.isInteger(id) || id <= 0) throw new KbInputError('无效的知识库 ID');

    const hasVectorTable = Boolean(tableSql('vec_kb'));
    const result = db.transaction(() => {
      const chunkIds = (db.prepare('SELECT id FROM kb_chunks WHERE base_id=?').all(id) as Array<{ id: number }>).map(
        (row) => Number(row.id),
      );
      for (const chunkId of chunkIds) {
        db.prepare('DELETE FROM fts_kb WHERE rowid = CAST(? AS INTEGER)').run(chunkId);
        if (hasVectorTable) {
          try {
            db.prepare('DELETE FROM vec_kb WHERE rowid = CAST(? AS INTEGER)').run(chunkId);
          } catch {
            // 向量表可能正被重建：忽略单条删除失败
          }
        }
      }
      db.prepare('DELETE FROM kb_chunks WHERE base_id=?').run(id);
      db.prepare('DELETE FROM kb_docs WHERE base_id=?').run(id);
      return {
        deleted: db.prepare('DELETE FROM kb_bases WHERE id=?').run(id).changes > 0,
        deletedChunks: chunkIds.length,
      };
    })();

    return { ok: true, id, ...result };
  });

  route('POST', '/upload', async (req) => {
    const body = req.body ?? {};
    const filename = String(body.filename ?? '').trim();
    const raw = String(body.content ?? '');
    const declaredFormat = String(body.format ?? '').trim().toLowerCase().replace(/^\./, '');
    const binaryFormat = sandboxFormatOf(filename, declaredFormat);
    if (!binaryFormat && Buffer.byteLength(raw, 'utf8') > MAX_UPLOAD_BYTES) {
      throw new KbInputError('单篇文档不能超过 2MB；请拆分后再导入');
    }
    if (filename && !SUPPORTED_UPLOAD_EXT.test(filename)) {
      throw new KbInputError('仅支持 .md / .txt / .json / .csv / .html / .pdf / .docx / .xlsx / .epub 文件');
    }
    const baseId = Number(body.baseId);
    const baseRow = db.prepare('SELECT scope_key, visibility FROM kb_bases WHERE id=?').get(baseId) as
      Pick<KbBaseRow, 'scope_key' | 'visibility'> | undefined;
    if (!baseRow) throw new KbInputError('知识库不存在，请刷新后重新选择');
    if (!hasValidKbScope(baseRow)) throw new KbInputError('知识库作用域无效，请重新创建知识库');

    let text = raw;
    if (binaryFormat) {
      const data = decodeBase64Upload(String(body.dataBase64 ?? ''));
      assertBinaryMagic(data, binaryFormat);
      text = await extractSandboxText(data, binaryFormat, baseRow.scope_key, ctx.storage.dataDir, ctx.get('localSandbox'));
    } else if (declaredFormat === 'json' || /\.json$/i.test(filename)) {
      try {
        text = JSON.stringify(JSON.parse(raw), null, 2);
      } catch {
        // JSON 格式不合法时按原文入库，交给上层检索/人工修正
      }
    } else if (declaredFormat === 'html' || /\.html?$/i.test(filename)) {
      text = stripHtml(raw);
    } else if (declaredFormat === 'csv' || /\.csv$/i.test(filename)) {
      text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_UPLOAD_BYTES) {
      throw new KbInputError('解析后的文本超过 2MB；请拆分后再导入');
    }
    if (!text.trim()) throw new KbInputError('文档没有可入库的文本；请换一个文件或先转成文本。');

    return ingestDocument(baseId, String(body.title || filename || '未命名文档').trim(), filename || 'upload', text);
  });

  route('POST', '/import-url', async (req) => {
    const body = req.body ?? {};
    const baseId = Number(body.baseId);
    const deadline = Date.now() + FETCH_BUDGET_MS;

    let currentUrl: string;
    try {
      currentUrl = await assertPublicUrl(lookupImpl, String(body.url ?? ''), deadline);
    } catch (error) {
      throw new KbInputError(error instanceof Error ? error.message : 'URL 无效');
    }

    if (!Number.isInteger(baseId) || baseId <= 0 || !db.prepare('SELECT 1 FROM kb_bases WHERE id=?').get(baseId)) {
      throw new KbInputError(`知识库 #${baseId} 不存在`);
    }

    const controller = new AbortController();
    activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
    timer.unref?.();

    try {
      for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
        if (Date.now() >= deadline) throw new Error('抓取超时（15s 预算）');

        const response = await fetch(currentUrl, {
          redirect: 'manual',
          signal: controller.signal,
          headers: { 'user-agent': 'KenshioKB/1.0' },
        });
        if (response.url) assertPublicHttpUrl(response.url);

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) throw new KbInputError('重定向缺少 Location');
          try {
            currentUrl = await assertPublicUrl(lookupImpl, new URL(location, currentUrl).href, deadline);
          } catch (error) {
            throw new KbInputError(error instanceof Error ? error.message : '重定向 URL 无效');
          }
          continue;
        }

        if (!response.ok) throw new Error(`抓取失败: HTTP ${response.status}`);

        const html = (await readResponseTextCapped(response, MAX_FETCH_BYTES)).slice(0, MAX_HTML_CHARS);
        const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const title = String(body.title || (titleMatch ? stripHtml(titleMatch[1]) : '') || currentUrl)
          .trim()
          .slice(0, 120);
        return {
          ...(await ingestDocument(baseId, title, currentUrl, stripHtml(html))),
          url: currentUrl,
        };
      }
      throw new KbInputError('URL 重定向次数超过上限');
    } finally {
      clearTimeout(timer);
      activeControllers.delete(controller);
    }
  });

  const searchRoute = async (req: WebuiRequest) => {
    const body = req.body ?? {};
    const scopeKey = String(body.scopeKey ?? '').trim();
    const query = String(body.query ?? '').trim();
    if (!scopeKey) throw new KbInputError('请提供 scopeKey');
    if (!query) throw new KbInputError('请输入检索关键词');
    const event = scopeKey === 'global' ? undefined : eventForScope(scopeKey);
    const result = await searchKnowledgeBase(
      event,
      query,
      Number(body.topK) || undefined,
      body.baseId ? Number(body.baseId) : undefined,
      undefined,
      scopeKey === 'global',
    );
    return { ok: true, scopeKey, ...result };
  };
  route('POST', '/test-search', searchRoute);
  route('POST', '/search', searchRoute);

  route('GET', '/docs', (req) => {
    const q = String(req.query?.q ?? '').trim();
    const baseId = Number(req.query?.baseId) || 0;
    const limit = Math.max(1, Math.min(50, Number(req.query?.limit) || 20));
    const offset = Math.max(0, Number(req.query?.offset) || 0);
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (q) {
      clauses.push('(d.title LIKE ? OR d.source LIKE ?)');
      params.push(`%${q}%`, `%${q}%`);
    }
    if (baseId > 0) {
      clauses.push('d.base_id=?');
      params.push(baseId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = Number((db.prepare(`SELECT COUNT(*) AS c FROM kb_docs d ${where}`).get(...params) as { c: number }).c);
    const docs = db
      .prepare(
        `SELECT d.*, (SELECT COUNT(*) FROM kb_chunks c WHERE c.doc_id=d.id) AS chunkCount
         FROM kb_docs d ${where} ORDER BY d.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);
    return { ok: true, docs, total, limit, offset };
  });

  route('DELETE', '/docs/:id', (req) => {
    const id = Number(req.params?.id);
    if (!Number.isInteger(id) || id <= 0) throw new KbInputError('无效的文档 ID');
    const doc = db.prepare('SELECT id FROM kb_docs WHERE id=?').get(id) as { id?: number } | undefined;
    if (!doc?.id) throw new KbNotFoundError();
    const hasVectorTable = Boolean(tableSql('vec_kb'));
    const result = db.transaction(() => {
      const chunkIds = (db.prepare('SELECT id FROM kb_chunks WHERE doc_id=?').all(id) as Array<{ id: number }>)
        .map((row) => Number(row.id));
      for (const chunkId of chunkIds) {
        db.prepare('DELETE FROM fts_kb WHERE rowid = CAST(? AS INTEGER)').run(chunkId);
        if (hasVectorTable) {
          try {
            db.prepare('DELETE FROM vec_kb WHERE rowid = CAST(? AS INTEGER)').run(chunkId);
          } catch {
            // 向量表重建中，忽略单条删除失败
          }
        }
      }
      db.prepare('DELETE FROM kb_chunks WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM kb_docs WHERE id=?').run(id);
      return { deletedChunks: chunkIds.length };
    })();
    return { ok: true, id, ...result };
  });

  route('POST', '/docs/:id/reindex', (req) => {
    const id = Number(req.params?.id);
    if (!Number.isInteger(id) || id <= 0) throw new KbInputError('无效的文档 ID');
    const doc = db.prepare('SELECT id FROM kb_docs WHERE id=?').get(id) as { id?: number } | undefined;
    if (!doc?.id) throw new KbNotFoundError();
    const updated = db.prepare("UPDATE kb_chunks SET vec_status='pending' WHERE doc_id=?").run(id).changes;
    const vector = ensureVectorIndex();
    if (!vector) throw new KbInputError('当前没有可用的语义索引，已标记 pending，可稍后重试');
    startBackfill(vector.dimension);
    return { ok: true, id, pending: updated, rebuilding };
  });

  route('GET', '/docs/:id/chunks', (req) => {
    const id = Number(req.params?.id);
    if (!Number.isInteger(id) || id <= 0) throw new KbInputError('无效的文档 ID');
    const doc = db
      .prepare(
        `SELECT d.id, d.title, d.source, d.base_id, b.name AS base_name, b.scope_key, b.visibility
         FROM kb_docs d JOIN kb_bases b ON b.id=d.base_id WHERE d.id=?`,
      )
      .get(id) as
      | { id: number; title: string; source: string; base_id: number; base_name: string; scope_key: string; visibility: string }
      | undefined;
    if (!doc || !hasValidKbScope(doc)) throw new KbNotFoundError();

    const requestedScope = String(req.query?.scopeKey ?? '').trim();
    if (!requestedScope) throw new KbInputError('必须提供 scopeKey（公共库使用 global）');
    let rows = db
      .prepare('SELECT id, content, vec_status, created_at FROM kb_chunks WHERE doc_id=? AND base_id=? AND scope_key=? AND visibility=? ORDER BY id ASC')
      .all(id, doc.base_id, doc.scope_key, doc.visibility) as Array<{ id: number; content: string; vec_status: string; created_at: number }>;
    if (requestedScope === 'global') {
      if (doc.visibility !== 'public') throw new KbNotFoundError();
    } else {
      let event: UnifiedMessageEvent;
      try {
        event = eventForScope(requestedScope);
      } catch {
        throw new KbNotFoundError();
      }
      const privacy = ctx.storage.privacyClause(event, 'c');
      const placeholders = rows.map(() => '?').join(',');
      const allowed = new Set(
        rows.length
          ? (db
              .prepare(`SELECT c.id FROM kb_chunks c WHERE c.id IN (${placeholders}) AND ${privacy.sql}`)
              .all(...rows.map((row) => row.id), ...privacy.params) as Array<{ id: number }>).map((row) => Number(row.id))
          : [],
      );
      if (allowed.size === 0) throw new KbNotFoundError();
      rows = rows.filter((row) => allowed.has(row.id));
    }

    return {
      ok: true,
      doc: {
        id: doc.id,
        title: doc.title,
        source: doc.source,
        baseId: doc.base_id,
        baseName: doc.base_name,
        scopeKey: doc.scope_key,
        visibility: doc.visibility,
      },
      chunks: rows.map((row, index) => ({
        id: Number(row.id),
        index: index + 1,
        content: String(row.content),
        vecStatus: String(row.vec_status),
        createdAt: Number(row.created_at),
      })),
    };
  });
}
