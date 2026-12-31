import fs from 'node:fs';
import crypto from 'node:crypto';
import type { Deliverable } from '#kenshio/sdk';

export interface ChatTelemetry {
  route: string;
  compileMs: number;
  reasonMs: number;
  totalMs: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  cacheHitRate: number;
  tools: string[];
}

export interface ChatMsg {
  role: 'user' | 'assistant';
  text: string;
  /** 前端消息锚点：用户消息使用入站 messageId，助手消息在落盘时生成。 */
  atomId: string;
  cursor?: number;
  snapshot?: boolean;
  images?: string[];
  audios?: string[];
  /** 工作区产物投递（绝对路径只用于服务端校验，前端按文件名展示）。 */
  files?: { name?: string; file?: string; url?: string }[];
  /** P4.1 显式交稿；WebChat 右侧产物抽屉消费。 */
  deliverables?: Deliverable[];
  reasoning?: string;
  telemetry?: ChatTelemetry;
  ts: string;
}

const BLOCK = 64 * 1024;

function bytes(fd: number, start: number, length: number) {
  const data = Buffer.allocUnsafe(length);
  if (fs.readSync(fd, data, 0, length, start) !== length) throw new Error('读取历史失败');
  return data;
}

// 首次变更或文件被外部改动时逐块核验原文件；连续写入不重复扫描。
export function verifyHistory(file: string | number, previous?: fs.Stats) {
  const stat = typeof file === 'number' ? fs.fstatSync(file) : fs.statSync(file);
  if (previous && previous.ino === stat.ino && previous.size === stat.size && previous.ctimeMs === stat.ctimeMs) return;
  for (const _row of backwards(file)) { /* 校验全部行，不缓存正文 */ }
}

// 新会话独占建档，已索引会话不得重建丢失文件。
export function appendLine(file: string, message: ChatMsg, previous: fs.Stats | undefined | 'new') {
  const fd = fs.openSync(file, previous === 'new' ? 'ax+' : fs.constants.O_APPEND | fs.constants.O_RDWR);
  let appended = false;
  try {
    if (previous !== 'new') verifyHistory(fd, previous);
    fs.appendFileSync(fd, `${JSON.stringify(message)}\n`);
    appended = true;
    return fs.fstatSync(fd);
  } finally {
    fs.closeSync(fd);
    if (previous === 'new' && !appended) fs.rmSync(file, { force: true });
  }
}

// 先拼原始字节，再解码 UTF-8。每块让出一次控制权，全文检索可在块间调度其他请求。
function* backwards(file: string | number, end?: number): Generator<ChatMsg | null> {
  const fd = typeof file === 'number' ? file : fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let pos = end ?? size;
    if (!Number.isSafeInteger(pos) || pos <= 0 || (end !== undefined && (pos >= size || bytes(fd, pos, 1)[0] !== 10))) {
      throw new Error('无效历史位置');
    }
    let cursor = pos;
    const parts: Buffer[] = [];
    while (pos > 0) {
      const length = Math.min(pos, BLOCK);
      pos -= length;
      const chunk = bytes(fd, pos, length);
      let stop = length;
      if (cursor === size) {
        if (chunk[length - 1] !== 10) throw new Error('网页聊天历史缺少行结束符');
        cursor--;
        stop--;
      }
      while (stop > 0) {
        const lf = chunk.lastIndexOf(10, stop - 1);
        parts.push(chunk.subarray(lf + 1, stop));
        if (lf < 0 && pos > 0) break;
        const raw = parts.length === 1 ? parts[0]! : Buffer.concat(parts.reverse());
        parts.length = 0;
        yield parseLine(raw, cursor);
        cursor = pos + lf;
        stop = lf;
      }
      yield null;
    }
    if (cursor !== -1) throw new Error('网页聊天历史包含空行');
  } finally {
    if (typeof file === 'string') fs.closeSync(fd);
  }
}

function parseLine(raw: Buffer, cursor: number): ChatMsg {
  const msg = JSON.parse(raw.toString('utf8')) as ChatMsg;
  if ((msg?.role !== 'assistant' && msg?.role !== 'user') || typeof msg.text !== 'string' || typeof msg.ts !== 'string'
    || typeof msg.atomId !== 'string' || !msg.atomId.trim()) throw new Error('网页聊天消息格式无效');
  msg.cursor = cursor;
  return msg;
}

export function readPage(file: string, limit: number, end?: number) {
  const messages: ChatMsg[] = [];
  let before: number | undefined;
  for (const msg of backwards(file, end)) {
    if (!msg) continue;
    if (messages.length === limit) {
      before = msg.cursor;
      break;
    }
    messages.push(msg);
  }
  return { messages: messages.reverse(), before };
}

export function published(file: string, predicate: (message: ChatMsg) => boolean, cursor?: number) {
  try {
    for (const msg of backwards(file, cursor)) {
      if (!msg) continue;
      if (cursor !== undefined) return msg.cursor === cursor && msg.role === 'assistant' && predicate(msg);
      if (msg.role === 'assistant' && predicate(msg)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function searchHistory(file: string, query: string, end: number | undefined, current: () => boolean) {
  const needle = query.toLowerCase();
  const hits = [];
  for (const msg of backwards(file, end)) {
    if (!msg) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!current()) throw new Error('会话已失效');
      continue;
    }
    const offset = msg.text.toLowerCase().indexOf(needle);
    if (offset < 0) continue;
    if (hits.length === 20) return { hits, before: msg.cursor };
    hits.push({ atomId: msg.atomId, cursor: msg.cursor, role: msg.role, ts: msg.ts,
      excerpt: msg.text.slice(Math.max(0, offset - 40), offset + needle.length + 40) });
  }
  return { hits };
}

export function branchSnapshot(file: string, cursor: number, atomId: unknown) {
  const { messages } = readPage(file, 50, cursor);
  const anchor = messages.at(-1);
  if (!anchor || anchor.cursor !== cursor || anchor.atomId !== atomId) throw new Error('无效分支位置');
  // 白名单快照：不继承源附件、工作区、思考、工具结果或可执行交互状态。
  return messages.map(({ role, ts, text }) => ({
    role, ts, text: text.slice(0, 8000), atomId: crypto.randomUUID(), snapshot: true,
  }));
}
