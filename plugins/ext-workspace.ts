import { definePlugin } from '#kenshio/sdk';
import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  scopeKeyOfEvent,
  workspaceDirOf,
  isToolSpillPath,
  resolveToolSpill,
  pluginLogger,
  type Deliverable,
  type DeliverableKind,
  type PluginConfigSchema,
  type InboundFile,
  type ReplyContent,
  type UnifiedMessageEvent,
  type WebuiService,
  type WebuiResponse,
} from '#kenshio/sdk';

/**
 * ext-workspace — 会话工作区（沙箱文件 + 直接发文件）。
 *
 * 设计（AGENTS.md 红线 4）：
 * - 每个 `scopeKey` 独立落在 `data/workspaces/<scopeHash>/`，目录名由 sha256(scopeKey)
 *   前 16 位决定；不同群/私聊/网络之间物理隔离，互不可见。
 * - 所有路径先归一化为 posix 相对路径，拒绝绝对路径、`..`、NUL、反斜杠与隐藏段；
 *   写入/读取前逐段 lstat 拒绝符号链接，并对已存在目标做 realpath 包含性校验。
 * - 配额（单文件 / 每工作区总量 / 文件数 / 目录深度）默认收敛且可配置。
 * - 4 个工具全部 `resident: false`（不进 System Prompt 稳态前缀，保住 KV-Cache），
 *   只在用户话术命中 `triggers` 时按需暴露给模型。
 */

export const { name, inject, apply, packageId } = definePlugin('ext-workspace', { required: ['pipeline'], optional: ['storage', 'webui'] }, setup);

export const schema: PluginConfigSchema = {
  title: '会话工作区（沙箱文件）',
  fields: {
    enabled: { type: 'boolean', label: '启用工作区工具', default: true },
    studioScopes: { type: 'string[]', label: '允许控制台只读访问的完整会话键', default: [], help: '如 qq:group:1001，逐条精确授权，不支持通配符；空列表拒绝全部。' },
    retentionDays: { type: 'number', label: '未访问或修改的文件保留天数（1–365）', default: 7 },
    maxFileKb: { type: 'number', label: '单文件上限（KB）', default: 2048 },
    maxTotalMb: { type: 'number', label: '每会话工作区上限（MB）', default: 100 },
    maxFiles: { type: 'number', label: '每会话文件数上限', default: 200 },
    maxDepth: { type: 'number', label: '目录深度上限', default: 6 },
    allowMemberGroup: { type: 'boolean', label: '允许普通成员使用群聊工作区', default: true },
    allowMemberPrivate: { type: 'boolean', label: '允许普通成员使用私聊工作区', default: true },
    allowAdminGroup: { type: 'boolean', label: '允许管理员使用群聊工作区', default: true },
    allowAdminPrivate: { type: 'boolean', label: '允许管理员使用私聊工作区', default: true },
  },
};

const WORKSPACE_DIR = 'workspaces';
const MAX_REL_PATH_CHARS = 200;
const MAX_SEGMENT_CHARS = 64;
const MAX_NAME_CHARS = 128;
const MAX_READ_RETURN_CHARS = 60_000;
const MAX_LIST_ENTRIES = 500;
const INBOX_DIR = 'inbox';
const INBOX_MAX_FILE_BYTES = 20 * 1024 * 1024;
const INBOX_MAX_FILES_PER_MESSAGE = 8;
const INBOX_ALLOWED_EXT = new Set(['.csv', '.xlsx', '.pdf', '.txt', '.md', '.json', '.html']);
const WORKSPACE_GC_INTERVAL_MS = 6 * 60 * 60_000;
const DAY_MS = 86_400_000;
const ARTIFACT_MAX_BYTES = 20 * 1024 * 1024;
const ARTIFACT_HEADER_BYTES = 32;

const IMAGE_MIME_BY_EXT = new Map<string, string>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
]);

const OFFICE_MIME_BY_EXT = new Map<string, string>([
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.epub', 'application/epub+zip'],
]);

const TEXT_MIME_BY_EXT = new Map<string, string>([
  ['.json', 'application/json'],
  ['.jsonl', 'application/x-ndjson'],
  ['.html', 'text/html'],
  ['.htm', 'text/html'],
  ['.xml', 'application/xml'],
  ['.css', 'text/css'],
  ['.js', 'text/javascript'],
  ['.mjs', 'text/javascript'],
  ['.cjs', 'text/javascript'],
  ['.csv', 'text/csv'],
  ['.tsv', 'text/tab-separated-values'],
  ['.yaml', 'application/yaml'],
  ['.yml', 'application/yaml'],
  ['.toml', 'application/toml'],
  ['.md', 'text/markdown'],
  ['.markdown', 'text/markdown'],
]);

const CODE_EXT = new Set([
  '.md', '.markdown', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.json', '.jsonl',
  '.html', '.htm', '.css', '.scss', '.sh', '.bash', '.sql', '.yaml', '.yml', '.toml', '.xml',
  '.rs', '.go', '.java', '.kt', '.c', '.h', '.cpp', '.hpp', '.cs', '.rb', '.php', '.lua',
  '.vue', '.svelte', '.txt', '.log', '.ini', '.conf',
]);

const BINARY_MIME_BY_EXT = new Map<string, string>([
  ['.pdf', 'application/pdf'],
  ['.zip', 'application/zip'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.m4a', 'audio/mp4'],
  ['.doc', 'application/msword'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.7z', 'application/x-7z-compressed'],
  ['.rar', 'application/vnd.rar'],
]);

export interface WorkspaceLimits {
  maxFileBytes: number;
  maxTotalBytes: number;
  maxFiles: number;
  maxDepth: number;
}

export interface WorkspacePermissionMatrix {
  admin: { group: boolean; private: boolean };
  member: { group: boolean; private: boolean };
}

export function resolveWorkspacePermissions(config: Record<string, unknown>): WorkspacePermissionMatrix {
  return {
    admin: {
      group: config.allowAdminGroup !== false,
      private: config.allowAdminPrivate !== false,
    },
    member: {
      group: config.allowMemberGroup !== false,
      private: config.allowMemberPrivate !== false,
    },
  };
}

function positiveNumber(raw: unknown, fallback: number): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 配置归一化：任何非法值回退默认，避免 0/NaN 让配额失效。 */
export function resolveLimits(config: Record<string, unknown> = {}): WorkspaceLimits {
  const maxFileKb = Math.min(positiveNumber(config.maxFileKb, 2048), 16 * 1024);
  const maxTotalMb = Math.min(positiveNumber(config.maxTotalMb, 100), 512);
  return {
    maxFileBytes: Math.floor(maxFileKb * 1024),
    maxTotalBytes: Math.floor(maxTotalMb * 1024 * 1024),
    maxFiles: Math.floor(Math.min(positiveNumber(config.maxFiles, 200), 2000)),
    maxDepth: Math.floor(Math.min(positiveNumber(config.maxDepth, 6), 12)),
  };
}

export { scopeHashOf, scopeKeyOfEvent, workspaceDirOf } from '#kenshio/sdk';

/** 归一化工作区相对路径；非法（绝对路径/`..`/反斜杠/NUL/隐藏段/超深）返回 null。 */
export function normalizeWorkspacePath(raw: unknown, maxDepth = 6): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > MAX_REL_PATH_CHARS) return null;
  if (value.includes('\0') || value.includes('\\')) return null;
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value) || path.posix.isAbsolute(value)) return null;
  if (path.posix.normalize(value) !== value) return null;
  const segments = value.split('/');
  if (segments.length === 0 || segments.length > Math.max(1, maxDepth)) return null;
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return null;
    if (segment.length > MAX_SEGMENT_CHARS) return null;
    if (segment.startsWith('.')) return null;
    if (/[\u0000-\u001f]/.test(segment)) return null;
  }
  return segments.join('/');
}

export interface WorkspacePathFailure {
  ok: false;
  error: string;
}

/** 解析并保证目标位于工作区内：拒绝祖先/目标符号链接与非普通文件。 */
export function resolveWorkspacePath(
  rootDir: string,
  rawPath: unknown,
  limits: WorkspaceLimits,
): { ok: true; absPath: string; relPath: string } | WorkspacePathFailure {
  const relPath = normalizeWorkspacePath(rawPath, limits.maxDepth);
  if (!relPath) return { ok: false, error: `非法文件路径：${String(rawPath ?? '')}` };
  const root = path.resolve(rootDir);
  const absPath = path.resolve(root, relPath);
  const relative = path.relative(root, absPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return { ok: false, error: '路径越出会话工作区' };
  }
  // 逐段检查符号链接：即使目标尚未创建，祖先目录被换成链接也会被这里拦下。
  const segments = relPath.split('/');
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]!);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      break; // 尚未创建：后续由 mkdir 创建，最终写前还会再做 realpath 校验
    }
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) return { ok: false, error: '拒绝通过符号链接或硬链接访问工作区路径' };
    if (index < segments.length - 1 && !stat.isDirectory()) {
      return { ok: false, error: '路径中的父级不是目录' };
    }
  }
  try {
    const realRoot = fs.realpathSync(root);
    const realTarget = fs.realpathSync(absPath);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      return { ok: false, error: '路径越出会话工作区' };
    }
  } catch {
    /* 目标不存在：由写入路径创建后再校验 */
  }
  return { ok: true, absPath, relPath };
}

interface WorkspaceUsage {
  bytes: number;
  files: number;
}

/** 统计工作区占用（只跟随真实目录，不跟随符号链接，防止配额绕过）。 */
export function measureWorkspace(rootDir: string): WorkspaceUsage {
  const usage: WorkspaceUsage = { bytes: 0, files: 0 };
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      usage.files += 1;
      try {
        usage.bytes += fs.statSync(abs).size;
      } catch {
        /* 并发删除：忽略该文件 */
      }
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return usage;
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/**
 * 工作区内写入：父目录已逐段校验无符号链接，mkdir 后再用 realpath 复核父目录
 * 仍落在工作区根内（防并发替换目录），最后确认目标不是链接/目录。
 */
function writeWorkspaceFile(rootDir: string, absPath: string, content: string | Buffer, flag: 'w' | 'wx' = 'w'): void {
  ensureDir(path.dirname(absPath));
  const realRoot = fs.realpathSync(rootDir);
  const realParent = fs.realpathSync(path.dirname(absPath));
  const relParent = path.relative(realRoot, realParent);
  if (relParent.startsWith('..') || path.isAbsolute(relParent)) {
    throw new Error('写入路径越出会话工作区');
  }
  const existing = fs.existsSync(absPath) ? fs.lstatSync(absPath) : undefined;
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error('目标不是普通文件');
  }
  fs.writeFileSync(absPath, content, { encoding: typeof content === 'string' ? 'utf8' : undefined, mode: 0o600, flag });
}

function safeInboxName(raw: string): string | undefined {
  const base = path.basename(String(raw ?? '').trim()).replace(/[\u0000-\u001f\u007f]/g, '');
  if (!base) return undefined;
  const normalized = base.replace(/[^A-Za-z0-9.\-_\u4e00-\u9fff]/g, '_').replace(/^\.+/, '');
  if (!normalized) return undefined;
  const ext = path.extname(normalized).toLowerCase();
  if (!INBOX_ALLOWED_EXT.has(ext)) return undefined;
  return normalized.slice(0, 100);
}

/** 把消息附件写入 `<workspace>/inbox/`；返回实际落盘的相对路径。 */
function syncInboundFiles(root: string, files: readonly InboundFile[], limits: WorkspaceLimits): string[] {
  if (files.length === 0) return [];
  ensureDir(root);
  const realRoot = fs.realpathSync(root);
  const usage = measureWorkspace(root);
  let bytesUsed = usage.bytes;
  let filesUsed = usage.files;
  const saved: string[] = [];
  for (const file of files.slice(0, INBOX_MAX_FILES_PER_MESSAGE)) {
    const name = safeInboxName(file.name);
    if (!name || !file.data || file.data.byteLength === 0) continue;
    if (file.data.byteLength > INBOX_MAX_FILE_BYTES) continue;
    if (bytesUsed + file.data.byteLength > limits.maxTotalBytes) break;
    if (filesUsed + 1 > limits.maxFiles) break;
    const ext = path.posix.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    // 唯一命名：从 stem.ext 开始逐步加 -1/-2/...，最多 100 次；全部重名则跳过，
    // 绝不在最后一个候选上静默覆盖已有文件，也不再为未落盘文件累加配额。
    let written = false;
    for (let index = 0; index < 100 && !written; index += 1) {
      const rel = index === 0 ? `${INBOX_DIR}/${name}` : `${INBOX_DIR}/${stem}-${index}${ext}`;
      const resolved = resolveWorkspacePath(root, rel, limits);
      if (!resolved.ok) break;
      try {
        ensureDir(path.dirname(resolved.absPath));
        const realParent = fs.realpathSync(path.dirname(resolved.absPath));
        const inside = path.relative(realRoot, realParent);
        if (inside.startsWith('..') || path.isAbsolute(inside)) break;
        writeWorkspaceFile(root, resolved.absPath, Buffer.from(file.data), 'wx');
        bytesUsed += file.data.byteLength;
        filesUsed += 1;
        saved.push(resolved.relPath);
        written = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
        break;
      }
    }
  }
  return saved;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function realControlledRoot(dataDir: string, root: string): string | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(root);
  } catch {
    return undefined;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
  try {
    const realRoot = fs.realpathSync(root);
    const realData = fs.realpathSync(dataDir);
    return isInside(realData, realRoot) ? realRoot : undefined;
  } catch {
    return undefined;
  }
}

function imageMimeFromMagic(header: Buffer): string | undefined {
  if (
    header.length >= 8 &&
    header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
    header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    header.length >= 6 &&
    header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38 &&
    (header[4] === 0x37 || header[4] === 0x39) && header[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    header.length >= 12 &&
    header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 &&
    header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50
  ) {
    return 'image/webp';
  }
  return undefined;
}

function isPdfMagic(header: Buffer): boolean {
  return header.length >= 5
    && header[0] === 0x25 && header[1] === 0x50 && header[2] === 0x44 && header[3] === 0x46 && header[4] === 0x2d;
}

function isZipMagic(header: Buffer): boolean {
  return header.length >= 4
    && header[0] === 0x50 && header[1] === 0x4b
    && (header[2] === 0x03 || header[2] === 0x05 || header[2] === 0x07)
    && (header[3] === 0x04 || header[3] === 0x06 || header[3] === 0x08);
}

function readHeader(absPath: string, size: number): Buffer {
  const length = Math.max(0, Math.min(size, ARTIFACT_HEADER_BYTES));
  if (length === 0) return Buffer.alloc(0);
  const fd = fs.openSync(absPath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

interface ArtifactType {
  mime: string;
  kind: DeliverableKind;
}

/** 后缀决定候选类型，magic bytes 只用于强校验图片/PDF/Office 等二进制格式。 */
function inferArtifactType(fileName: string, header: Buffer): ArtifactType | { error: string } {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.svg' || ext === '.svgz') {
    return { error: '出于安全原因不支持 SVG 产物（可能携带活动内容）' };
  }
  const imageMime = IMAGE_MIME_BY_EXT.get(ext);
  if (imageMime) {
    if (imageMimeFromMagic(header) !== imageMime) {
      return { error: '图片后缀与 magic bytes 不匹配' };
    }
    return { mime: imageMime, kind: 'image' };
  }
  if (ext === '.pdf') {
    if (!isPdfMagic(header)) return { error: 'PDF magic bytes 校验失败' };
    return { mime: 'application/pdf', kind: 'file' };
  }
  const officeMime = OFFICE_MIME_BY_EXT.get(ext);
  if (officeMime) {
    if (!isZipMagic(header)) return { error: 'Office/EPUB 产物不是有效的 ZIP 容器' };
    return { mime: officeMime, kind: 'file' };
  }
  if (ext === '.zip') {
    if (!isZipMagic(header)) return { error: 'ZIP magic bytes 校验失败' };
    return { mime: 'application/zip', kind: 'file' };
  }
  if (ext === '.md' || ext === '.markdown') {
    return { mime: 'text/markdown', kind: 'markdown' };
  }
  if (ext === '.csv' || ext === '.tsv') {
    return { mime: TEXT_MIME_BY_EXT.get(ext)!, kind: 'table' };
  }
  if (CODE_EXT.has(ext)) {
    if (header.includes(0)) return { mime: 'application/octet-stream', kind: 'file' };
    return { mime: TEXT_MIME_BY_EXT.get(ext) ?? 'text/plain', kind: 'code' };
  }
  const binaryMime = BINARY_MIME_BY_EXT.get(ext);
  if (binaryMime) return { mime: binaryMime, kind: 'file' };
  return { mime: 'application/octet-stream', kind: 'file' };
}

type ArtifactTarget =
  | { ok: true; absPath: string; relPath: string }
  | { ok: false; error: string };

function resolveArtifactTarget(
  dataDir: string,
  workspaceRoot: string,
  event: UnifiedMessageEvent,
  rawPath: string,
  limits: WorkspaceLimits,
): ArtifactTarget {
  if (isToolSpillPath(dataDir, rawPath)) {
    const turnId = event.messageId?.trim();
    const spill = turnId && resolveToolSpill(dataDir, rawPath, scopeKeyOfEvent(event), turnId);
    if (!spill) return { ok: false, error: '拒绝交稿其他会话/回合或无法验证的 spill 文件' };
    return { ok: true, absPath: spill, relPath: `data/cache/tool-spill/${path.basename(spill)}` };
  }

  const resolved = resolveWorkspacePath(workspaceRoot, rawPath, limits);
  if (!resolved.ok) return resolved;
  const realRoot = realControlledRoot(dataDir, workspaceRoot);
  if (!realRoot) return { ok: false, error: '会话工作区不存在或不在 data 根内' };
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved.absPath);
  } catch {
    return { ok: false, error: `文件不存在：${resolved.relPath}` };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false, error: '目标不是普通文件，拒绝交稿' };
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(resolved.absPath);
  } catch {
    return { ok: false, error: `文件不存在：${resolved.relPath}` };
  }
  if (!isInside(realRoot, realTarget)) return { ok: false, error: '路径越出会话工作区' };
  return { ok: true, absPath: realTarget, relPath: resolved.relPath };
}

function safeLabel(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return value ? value.slice(0, maxChars) : undefined;
}

function requireEvent(event: UnifiedMessageEvent | undefined): UnifiedMessageEvent {
  if (!event) throw new Error('工作区工具需要会话上下文（event），当前调用缺少 event');
  return event;
}

function isAdminEvent(ctx: Context, event: UnifiedMessageEvent): boolean {
  try {
    const auth = ctx.get('auth') as { isAdmin?: (event: UnifiedMessageEvent) => boolean } | undefined;
    return auth?.isAdmin?.(event) === true;
  } catch {
    return false;
  }
}

function studioListing(root: string, limits: WorkspaceLimits) {
  const usage = { files: 0, bytes: 0 };
  const files: Array<{ path: string; bytes: number; modified: number; text: boolean }> = [];
  let visited = 0;
  const walk = (dir: string, prefix: string, depth: number): void => {
    if (depth > 32 || fs.realpathSync(dir) !== dir) throw new Error('目录不可用');
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (++visited > 30_000) throw new Error('目录过大');
      const full = path.join(dir, entry.name);
      const relative = prefix + entry.name;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) walk(full, `${relative}/`, depth + 1);
      if (!stat.isFile()) continue;
      usage.files++;
      usage.bytes += stat.size;
      if (stat.nlink !== 1 || normalizeWorkspacePath(relative, limits.maxDepth) !== relative || files.length >= 2000) continue;
      const ext = path.extname(relative).toLowerCase();
      files.push({ path: relative, bytes: stat.size, modified: stat.mtimeMs, text: CODE_EXT.has(ext) || TEXT_MIME_BY_EXT.has(ext) });
    }
  };
  if (fs.existsSync(root)) walk(root, '', 1);
  return { files, usage };
}

function studioFile(root: string, raw: unknown, limits: WorkspaceLimits, preview: boolean) {
  const target = resolveWorkspacePath(root, raw, limits);
  if (!target.ok || target.relPath !== raw) throw new Error('路径不可用');
  const ext = path.extname(target.relPath).toLowerCase();
  if (preview && !CODE_EXT.has(ext) && !TEXT_MIME_BY_EXT.has(ext)) throw new Error('不支持预览');
  const before = fs.lstatSync(target.absPath);
  if (!before.isFile() || before.nlink !== 1 || fs.realpathSync(target.absPath) !== target.absPath) throw new Error('文件不可用');
  const fd = fs.openSync(target.absPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino ||
        stat.size > limits.maxFileBytes || fs.realpathSync(target.absPath) !== target.absPath) throw new Error('文件不可用');
    const data = Buffer.alloc(preview ? Math.min(65536, stat.size) : stat.size);
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (!count) throw new Error('文件已变化');
      offset += count;
    }
    if (!preview) return data;
    const truncated = data.length < stat.size;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data, { stream: truncated });
    if (text.includes('\0')) throw new Error('非文本');
    return { text, truncated };
  } finally { fs.closeSync(fd); }
}

function setup(ctx: Context, config: Record<string, unknown> = {}): void {
  const log = pluginLogger(ctx, name);
  const dataDir =
    typeof config.__dataDir === 'string'
      ? path.resolve(config.__dataDir)
      : (ctx.get('storage')?.dataDir ?? path.resolve('data'));
  const limits = resolveLimits(config);
  const enabled = config.enabled !== false;
  const permissions = resolveWorkspacePermissions(config);
  const days = config.retentionDays;
  const retentionDays = typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 365 ? days : 7;

  const dirFor = (event: UnifiedMessageEvent): string => workspaceDirOf(dataDir, scopeKeyOfEvent(event));
  const deniedFor = (event: UnifiedMessageEvent): string | undefined => {
    const admin = isAdminEvent(ctx, event);
    const allowed = admin ? permissions.admin[event.chatType] : permissions.member[event.chatType];
    if (allowed) return undefined;
    return `已拒绝：${admin ? '管理员' : '普通成员'}的${event.chatType === 'group' ? '群聊' : '私聊'}工作区访问已被权限矩阵关闭。`;
  };

  const webui = ctx.get('webui') as WebuiService | undefined;
  if (webui) {
    webui.registerPage?.({ pluginName: name, title: '会话工作区', view: 'workspace' });
    const studioEnabled = config.enabled === undefined || config.enabled === true;
    const scopes = new Set(studioEnabled && Array.isArray(config.studioScopes) ? config.studioScopes.filter((key): key is string => {
      if (typeof key !== 'string' || key.length > 512 || /[\u0000-\u001f\u007f]/.test(key) || !/^[^\s:*]+:(group|private):[^\s:*]+(?::[^\s:*]+)*$/u.test(key)) return false;
      const allowed = key.split(':')[1] === 'private' ? config.allowAdminPrivate : config.allowAdminGroup;
      return allowed === undefined || allowed === true;
    }) : []);
    const json = (res: WebuiResponse, status: number, value: unknown) => {
      if (!res.writeHead) return value;
      res.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' });
      res.end?.(JSON.stringify(value));
    };
    webui.registerRoute(name, 'POST', '/browse', (req, res) => {
      const { scope, action, path: relative } = req.body ?? {};
      if (webui.isAuthDisabled() !== false) return json(res, 403, { error: '需要控制台登录' });
      if (action === 'scopes') return json(res, 200, { scopes: [...scopes], limits, retentionDays, enabled: studioEnabled });
      if (typeof scope !== 'string' || !scopes.has(scope)) return json(res, 403, { error: '会话未授权' });
      try {
        const root = workspaceDirOf(fs.realpathSync(dataDir), scope);
        for (const dir of [path.dirname(root), root]) {
          const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
          if (stat && (!stat.isDirectory() || fs.realpathSync(dir) !== dir)) throw new Error('目录不可用');
        }
        if (action === 'list') return json(res, 200, studioListing(root, limits));
        if ((action !== 'preview' && action !== 'download') || typeof relative !== 'string') return json(res, 400, { error: '请求无效' });
        const result = studioFile(root, relative, limits, action === 'preview');
        if (!Buffer.isBuffer(result)) return json(res, 200, result);
        res.writeHead?.(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(relative))}` });
        res.end?.(result);
      } catch { return json(res, 404, { error: '文件不可用、格式不支持或超过上限' }); }
    }, { maxBodyBytes: 4096 });
    webui.registerRoute(name, 'GET', '/policy', () => ({
      ok: true,
      enabled,
      isolation: 'scopeKey',
      retentionDays,
      limits,
      policy: {
        admin: { group: permissions.admin.group, private: permissions.admin.private },
        member: { group: permissions.member.group, private: permissions.member.private },
      },
    }));
  }

  const writeTool = {
    name: 'workspace_write',
    triggers: ['写文件', '保存文件', '存成文件', '写入文件', '新建文件', '保存到', '生成文件', '文件'],
    scope: 'all' as const,
    description: '把文本写入当前会话的沙箱工作区（支持子目录；带单文件/总量/文件数配额，禁止路径穿越）',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '工作区相对路径，如 notes/todo.md' },
        content: { type: 'string', description: '完整的 UTF-8 文本内容' },
        overwrite: { type: 'boolean', description: '目标已存在时是否覆盖（默认 true）' },
      },
      required: ['path', 'content'],
    },
    async execute(args: Record<string, unknown>, { event }: { event?: UnifiedMessageEvent }) {
      const evt = requireEvent(event);
      const denied = deniedFor(evt);
      if (denied) return denied;
      const root = dirFor(evt);
      const resolved = resolveWorkspacePath(root, args.path, limits);
      if (!resolved.ok) return resolved.error;
      const content = typeof args.content === 'string' ? args.content : '';
      if (!content && args.content !== '') return '内容必须是字符串';
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > limits.maxFileBytes) {
        return `文件过大：${formatBytes(bytes)} 超过单文件上限 ${formatBytes(limits.maxFileBytes)}`;
      }
      const overwrite = args.overwrite !== false;
      const existed = fs.existsSync(resolved.absPath);
      if (existed && !overwrite) return `文件已存在：${resolved.relPath}（如需覆盖请传 overwrite=true）`;
      if (existed) {
        const stat = fs.lstatSync(resolved.absPath);
        if (stat.isSymbolicLink() || !stat.isFile()) return '目标不是普通文件，拒绝写入';
      }
      ensureDir(root);
      const usage = measureWorkspace(root);
      const delta = existed ? Math.max(0, bytes - fs.statSync(resolved.absPath).size) : bytes;
      if (usage.bytes + delta > limits.maxTotalBytes) {
        return `工作区空间不足：已用 ${formatBytes(usage.bytes)}，上限 ${formatBytes(limits.maxTotalBytes)}`;
      }
      if (!existed && usage.files + 1 > limits.maxFiles) {
        return `工作区文件数已达上限 ${limits.maxFiles}，请先清理旧文件`;
      }
      try {
        writeWorkspaceFile(root, resolved.absPath, content);
        log.info?.(`workspace_write ${resolved.relPath} (${formatBytes(bytes)})`);
        return `已写入工作区：${resolved.relPath}（${formatBytes(bytes)}）`;
      } catch (err) {
        return `写入工作区失败：${errorMessage(err)}`;
      }
    },
  };

  const readTool = {
    name: 'workspace_read',
    triggers: ['读取文件', '读文件', '文件内容', '打开文件', '看看文件', '工作区'],
    scope: 'all' as const,
    description: '读取当前会话沙箱工作区中的文本文件（只读普通文件，超出单文件上限拒绝）',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '工作区相对路径' } },
      required: ['path'],
    },
    async execute(args: Record<string, unknown>, { event }: { event?: UnifiedMessageEvent }) {
      const evt = requireEvent(event);
      const denied = deniedFor(evt);
      if (denied) return denied;
      const resolved = resolveWorkspacePath(dirFor(evt), args.path, limits);
      if (!resolved.ok) return resolved.error;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(resolved.absPath);
      } catch {
        return `文件不存在：${resolved.relPath}`;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) return '目标不是普通文件，拒绝读取';
      if (stat.size > limits.maxFileBytes) {
        return `文件过大：${formatBytes(stat.size)} 超过单文件上限 ${formatBytes(limits.maxFileBytes)}`;
      }
      try {
        const text = fs.readFileSync(resolved.absPath, 'utf8');
        if (text.length > MAX_READ_RETURN_CHARS) {
          return `${text.slice(0, MAX_READ_RETURN_CHARS)}\n…（已截断，完整文件 ${formatBytes(stat.size)}）`;
        }
        return text;
      } catch (err) {
        return `读取工作区文件失败：${errorMessage(err)}`;
      }
    },
  };

  const listTool = {
    name: 'workspace_list',
    triggers: ['文件列表', '列出文件', '有哪些文件', '工作区文件', '看看工作区'],
    scope: 'all' as const,
    description: '列出当前会话沙箱工作区中的文件与占用（不读取内容）',
    parameters: { type: 'object', properties: {} },
    async execute(_args: Record<string, unknown>, { event }: { event?: UnifiedMessageEvent }) {
      const evt = requireEvent(event);
      const denied = deniedFor(evt);
      if (denied) return denied;
      const root = dirFor(evt);
      if (!fs.existsSync(root)) return '当前会话工作区为空。';
      const entries: string[] = [];
      const walk = (dir: string, prefix: string, depth: number): void => {
        if (entries.length >= MAX_LIST_ENTRIES || depth > limits.maxDepth) return;
        let dirents: fs.Dirent[];
        try {
          dirents = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of dirents) {
          if (entries.length >= MAX_LIST_ENTRIES) return;
          if (entry.isSymbolicLink()) continue;
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            walk(path.join(dir, entry.name), rel, depth + 1);
          } else if (entry.isFile()) {
            try {
              entries.push(`${rel} (${formatBytes(fs.statSync(path.join(dir, entry.name)).size)})`);
            } catch {
              /* 忽略并发删除 */
            }
          }
        }
      };
      walk(root, '', 1);
      const usage = measureWorkspace(root);
      if (entries.length === 0) return '当前会话工作区为空。';
      const suffix = usage.files > entries.length ? `\n…（仅显示前 ${MAX_LIST_ENTRIES} 项）` : '';
      return `工作区文件（${usage.files} 个 / ${formatBytes(usage.bytes)}）：\n${entries.join('\n')}${suffix}`;
    },
  };

  const sendTool = {
    name: 'workspace_send_file',
    triggers: ['发文件', '发送文件', '把文件发', '发给我', '附件', '传文件', '下载文件'],
    scope: 'all' as const,
    description: '把当前会话工作区里的文件直接投递给用户（作为附件发送，路径不会进入模型上下文）',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '工作区相对路径' },
        name: { type: 'string', description: '可选展示文件名（默认取路径末段）' },
      },
      required: ['path'],
    },
    async execute(args: Record<string, unknown>, { event }: { event?: UnifiedMessageEvent }): Promise<string | ReplyContent> {
      const evt = requireEvent(event);
      const denied = deniedFor(evt);
      if (denied) return denied;
      const resolved = resolveWorkspacePath(dirFor(evt), args.path, limits);
      if (!resolved.ok) return resolved.error;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(resolved.absPath);
      } catch {
        return `文件不存在：${resolved.relPath}`;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) return '目标不是普通文件，拒绝发送';
      if (stat.size > limits.maxFileBytes) {
        return `文件过大：${formatBytes(stat.size)} 超过单文件上限 ${formatBytes(limits.maxFileBytes)}`;
      }
      const rawName = typeof args.name === 'string' ? args.name.trim() : '';
      const name = (rawName || path.posix.basename(resolved.relPath)).slice(0, MAX_NAME_CHARS);
      log.info?.(`workspace_send_file ${resolved.relPath} (${formatBytes(stat.size)})`);
      return {
        text: `已把会话工作区里的「${name}」作为附件发送。`,
        files: [{ file: resolved.absPath, name }],
      };
    },
  };

  const presentTool = {
    name: 'present_artifact',
    triggers: ['交稿', '产物', '成品', '导出文件', '生成好了', '做好了', '报告', '图表', '表格'],
    scope: 'all' as const,
    description: '把当前会话工作区（或本轮受控 spill 目录）里的成品显式交稿：校验真实路径/符号链接/20MB 上限，按后缀与 magic bytes 返回结构化产物与附件',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '工作区相对路径（如 reports/2026.md），或本轮 tool-spill 路径（data/cache/tool-spill/<file>）',
        },
        title: { type: 'string', description: '展示标题（默认取文件名）' },
        summary: { type: 'string', description: '可选的交稿说明' },
      },
      required: ['path'],
    },
    async execute(args: Record<string, unknown>, { event }: { event?: UnifiedMessageEvent }): Promise<string | ReplyContent> {
      const evt = requireEvent(event);
      const denied = deniedFor(evt);
      if (denied) return denied;
      const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
      if (!rawPath) return 'path 不能为空';
      const target = resolveArtifactTarget(dataDir, dirFor(evt), evt, rawPath, limits);
      if (!target.ok) return target.error;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(target.absPath);
      } catch {
        return `文件不存在：${target.relPath}`;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) return '目标不是普通文件，拒绝交稿';
      if (stat.size <= 0) return '文件为空，无法交稿';
      if (stat.size > ARTIFACT_MAX_BYTES) {
        return `文件过大：${formatBytes(stat.size)} 超过交稿上限 ${formatBytes(ARTIFACT_MAX_BYTES)}`;
      }
      let type: ArtifactType;
      try {
        const inferred = inferArtifactType(target.absPath, readHeader(target.absPath, stat.size));
        if ('error' in inferred) return `无法交稿：${inferred.error}`;
        type = inferred;
      } catch (err) {
        return `无法交稿：${errorMessage(err)}`;
      }
      const fileName = path.basename(target.absPath);
      const title = safeLabel(args.title, MAX_NAME_CHARS) ?? fileName.slice(0, MAX_NAME_CHARS);
      const summary = safeLabel(args.summary, 300);
      const deliverable: Deliverable = {
        path: target.absPath,
        title,
        mime: type.mime,
        kind: type.kind,
      };
      log.info?.(`present_artifact ${target.relPath} (${type.kind}/${type.mime}, ${formatBytes(stat.size)})`);
      return {
        text: `已交稿「${title}」（${type.kind} / ${type.mime}，${formatBytes(stat.size)}）。${summary ? `\n${summary}` : ''}`,
        deliverables: [deliverable],
        files: [{ file: target.absPath, name: fileName }],
      };
    },
  };

  // 入站附件同步：只处理消息里显式携带的数据文件；文本提示让模型知道相对路径可读。
  // impulse 在 guard 之前已由 event 快照生成，直接改 event.text 进不了模型上下文；
  // 因此把提示暂存到 WeakMap，交给随后的 `bot/prepare-context` 写入本轮临时槽位。
  const inboundNotes = new WeakMap<UnifiedMessageEvent, string>();
  ctx.on('bot/prepare-context', (req) => {
    const note = inboundNotes.get(req.event);
    if (!note) return;
    req.contextSlots['workspace-inbox'] = note;
    inboundNotes.delete(req.event);
  });
  ctx.pipeline.registerGuard('ext-workspace-inbox', async (event) => {
    if (!enabled || !event.files?.length) return;
    if (deniedFor(event)) return;
    const saved = syncInboundFiles(dirFor(event), event.files, limits);
    if (saved.length === 0) return;
    const note = saved.length === 1
      ? `\n[已接收文件：${saved[0]}，可用 workspace_read 读取或 sandbox_exec 分析]`
      : `\n[已接收 ${saved.length} 个文件：${saved.join('、')}；可用 workspace_list 查看，sandbox_exec 分析]`;
    inboundNotes.set(event, note.trim());
    event.text = `${event.text}${note}`.slice(0, 12_000);
  });

  // 清理仍由 storage 统一执行，不提供手动删除接口。
  const gcTimer = setInterval(() => {
    try {
      const parent = path.join(dataDir, WORKSPACE_DIR);
      if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) return;
      const removed = ctx.get('storage')?.pruneWorkspaces(retentionDays * DAY_MS) ?? 0;
      if (removed > 0) log.info?.(`工作区 GC 清理 ${removed} 个过期文件`);
    } catch (err) {
      log.warn?.(`工作区 GC 失败：${errorMessage(err)}`);
    }
  }, WORKSPACE_GC_INTERVAL_MS);
  gcTimer.unref?.();
  ctx.effect(() => () => clearInterval(gcTimer));

  const tools = [writeTool, readTool, listTool, sendTool, presentTool];
  if (!enabled) {
    log.info?.('会话工作区工具已禁用（config.enabled=false）');
    return;
  }
  for (const tool of tools) {
    ctx.pipeline.registerTool(tool);
  }
  log.info?.(`会话工作区已就绪：${path.join(dataDir, WORKSPACE_DIR)}`);
}
