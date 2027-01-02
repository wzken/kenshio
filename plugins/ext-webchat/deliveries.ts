import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isToolSpillPath, resolveToolSpill, workspaceDirOf } from '#kenshio/sdk';
import { readPage, type ChatMsg, type Version } from './history.ts';

const MiB = 1024 * 1024;
const MAX_BYTES = 32 * MiB;
const RETENTION_MS = 7 * 24 * 3600_000;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const invalid = () => new Error('无法核实交付版本');

// 只接受本会话普通文件，不跟随目录或文件链接，也不从客户端路径推导其它工作区。
function readBytes(file: string): Buffer {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES || path.relative(file, fs.realpathSync(file))) throw invalid();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.ctimeMs !== stat.ctimeMs
      || opened.size !== stat.size || path.relative(file, fs.realpathSync(file))) throw invalid();
    const data = Buffer.allocUnsafe(stat.size);
    if (fs.readSync(fd, data, 0, stat.size, 0) !== stat.size || fs.fstatSync(fd).ctimeMs !== stat.ctimeMs) throw invalid();
    return data;
  } finally { fs.closeSync(fd); }
}

function relativePath(dataRoot: string, id: string, raw: string): string | undefined {
  if (typeof raw !== 'string' || !raw || /[\u0000-\u001f\u007f]/.test(raw) || raw.includes('://')
    || raw.split(/[\\/]/).includes('..')) return;
  if (isToolSpillPath(dataRoot, raw)) {
    const file = resolveToolSpill(dataRoot, raw, `web:${id}`);
    return file ? `data/cache/tool-spill/${path.basename(file)}` : undefined;
  }
  const scope = `web:${id}`;
  const root = workspaceDirOf(dataRoot, scope);
  let local = path.relative(root, path.resolve(root, raw));
  // 工作区交稿可返回真实绝对路径。仅解析配置根，保留根下各段供 readBytes 拒绝链接。
  if (path.isAbsolute(raw) && (local.startsWith(`..${path.sep}`) || path.isAbsolute(local))) {
    try { local = path.relative(workspaceDirOf(fs.realpathSync(dataRoot), scope), raw); }
    catch { return; }
  }
  const relative = local.split(path.sep).join('/');
  if (!relative || relative.length > 200 || path.isAbsolute(relative) || /[:\\]/.test(relative)
    || relative.split('/').some(part => part.startsWith('.')) || isToolSpillPath(dataRoot, relative)) return;
  return relative;
}

/** 旧记录也只向网页给相对路径。不对旧文件补算摘要。 */
export function projectAttachments(dataRoot: string, id: string, message: ChatMsg): ChatMsg {
  if (message.role !== 'assistant' || message.snapshot) return message;
  const result = { ...message };
  if (message.files) result.files = message.files.flatMap(item => {
    if (!item.file) return item.url && /^https?:\/\//i.test(item.url) ? [item] : [];
    const file = relativePath(dataRoot, id, item.file);
    if (file && isToolSpillPath(dataRoot, file) && !message.deliverables?.some(d => relativePath(dataRoot, id, d.path) === file)) return [];
    return file ? [{ name: item.name, file }] : [];
  });
  if (message.deliverables) result.deliverables = message.deliverables.flatMap(item => {
    const file = relativePath(dataRoot, id, item.path);
    return file ? [{ ...item, path: file }] : [];
  });
  return result;
}

export function deliveredPaths(message: ChatMsg) {
  const paths = new Set<string>();
  if (message.role === 'assistant' && !message.snapshot) {
    for (const item of message.deliverables ?? []) paths.add(item.path);
    for (const item of message.files ?? []) if (item.file) paths.add(item.file);
  }
  return paths;
}

// 缓存与插件历史、可浏览工作区分离，不随插件备份导出。只清理本插件创建的固定格式文件。
function cacheRoot(dataRoot: string, create: boolean) {
  let dir = fs.realpathSync(dataRoot);
  for (const segment of ['cache', 'ext-webchat']) {
    dir = path.join(dir, segment);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) {
      if (!create) return;
      fs.mkdirSync(dir, { mode: 0o700 });
    } else if (!stat.isDirectory()) throw invalid();
    if (path.relative(dir, fs.realpathSync(dir))) throw invalid();
  }
  return dir;
}

function sweep(root: string, forget?: string) {
  let bytes = 0;
  const files = new Map<string, number>();
  for (const key of fs.readdirSync(root)) {
    if (!/^[a-f0-9]{64}-[a-f0-9]{64}$/.test(key)) continue;
    if (forget && key.slice(0, 64) !== forget) continue;
    const file = path.join(root, key);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) continue;
    if (forget || Date.now() - stat.mtimeMs >= RETENTION_MS) {
      fs.unlinkSync(file);
      continue;
    }
    bytes += stat.size;
    files.set(key, stat.size);
  }
  return { files, bytes };
}

export function cleanVersions(dataRoot: string, id?: string) {
  const root = cacheRoot(dataRoot, false);
  if (root) sweep(root, id && digest(`web:${id}`));
}

function archive(dataRoot: string, id: string, sha256: string, data: Buffer): boolean {
  const root = cacheRoot(dataRoot, true)!;
  const scope = digest(`web:${id}`);
  const key = `${scope}-${sha256}`;
  const { files, bytes } = sweep(root);
  const file = path.join(root, key);
  if (files.has(key)) {
    if (!readBytes(file).equals(data)) throw invalid();
    const now = new Date();
    fs.utimesSync(file, now, now);
    return true;
  }
  const own = [...files].filter(([name]) => name.startsWith(scope));
  if (files.size >= 1024 || bytes + data.length > 512 * MiB || own.length >= 128
    || own.reduce((sum, [, size]) => sum + size, data.length) > 100 * MiB) return false;
  fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
  return true;
}

function original(dataRoot: string, id: string, relative: string) {
  const scope = `web:${id}`;
  if (isToolSpillPath(dataRoot, relative)) {
    const spill = resolveToolSpill(dataRoot, relative, scope);
    if (!spill) throw invalid();
    return readBytes(spill);
  }
  return readBytes(path.join(workspaceDirOf(fs.realpathSync(dataRoot), scope), relative));
}

export function bindVersions(dataRoot: string, id: string, raw: ChatMsg) {
  const message = projectAttachments(dataRoot, id, raw);
  const versions: Version[] = [];
  for (const file of deliveredPaths(message)) {
    try {
      const data = original(dataRoot, id, file);
      const sha256 = digest(data);
      const version = { path: file, sha256, bytes: data.length, archived: false };
      versions.push(version);
      // 工具溢出保持原受控缓存寿命，绝不复制到交付缓存。
      if (!isToolSpillPath(dataRoot, file)) version.archived = archive(dataRoot, id, sha256, data);
    } catch { /* 不阻塞文字回复；无摘要时绝不下载，有摘要仍可校验原件。 */ }
  }
  if (versions.length) message.versions = versions;
  return message;
}

export function readVersion(dataRoot: string, id: string, history: string, cursor: number, file: string, sha256: unknown) {
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || relativePath(dataRoot, id, file) !== file) throw invalid();
  const [row] = readPage(history, 1, cursor).messages;
  if (row?.cursor !== cursor || !deliveredPaths(row).has(file)) throw invalid();
  if (isToolSpillPath(dataRoot, file) && !row.deliverables?.some(d => d.path === file)) throw invalid();
  const version = row.versions?.find(item => item.path === file && item.sha256 === sha256);
  if (!version) throw invalid();
  let data: Buffer | undefined;
  if (version.archived && !isToolSpillPath(dataRoot, file)) {
    const root = cacheRoot(dataRoot, false);
    if (root) {
      const snapshot = path.join(root, `${digest(`web:${id}`)}-${sha256}`);
      const stat = fs.lstatSync(snapshot, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs < RETENTION_MS) data = readBytes(snapshot);
    }
  }
  data ??= original(dataRoot, id, file);
  if (data.length !== version.bytes || digest(data) !== sha256) throw invalid();
  return data;
}
