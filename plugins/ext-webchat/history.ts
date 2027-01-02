import fs from 'node:fs';
import crypto from 'node:crypto';
import { containsLinkCode, type Deliverable, type UnifiedMessageEvent } from '#kenshio/sdk';

export interface Version { path: string; sha256: string; bytes: number; archived: boolean }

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

type Completion = Parameters<NonNullable<UnifiedMessageEvent['onToolSettled']>>[0];
type ToolFact = Pick<Completion, 'toolName' | 'executed' | 'durationMs' | 'outcome' | 'actionStatus'>;
export interface RunDetails {
  tools: ToolFact[];
  omitted?: true;
  /** 仅在当前进程给原用户行补充，不改写原请求或伪造助手消息。 */
  issue?: 'rejected' | 'blocked' | 'aborted' | 'failed' | 'unavailable';
  delivered?: true;
}

export function toolLabel(value: unknown): string {
  return typeof value === 'string' && /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(value)
    && !containsLinkCode(value) && !/^(?:sk-|gh[pousr]_|github_pat_|Bearer_)/i.test(value) ? value : '工具';
}

// 回调和旧文件都按同一白名单投影；不拷贝工具参数、原始结果、错误详情或操作标识。
export function recordTool(run: RunDetails, fact: ToolFact): void {
  if (run.tools.length >= 24) { run.omitted = true; return; }
  if (!fact || typeof fact.executed !== 'boolean' || !Number.isFinite(fact.durationMs) || fact.durationMs < 0
    || !Number.isSafeInteger(Math.round(fact.durationMs))
    || !['success', 'error', 'denied', 'timeout', 'cancelled'].includes(fact.outcome)
    || (!fact.executed && fact.outcome === 'success')) return;
  const { executed, outcome, actionStatus } = fact;
  run.tools.push({ toolName: toolLabel(fact.toolName), executed, outcome, durationMs: Math.round(fact.durationMs),
    ...(executed && (actionStatus === 'unknown' || (outcome === 'success'
      && (actionStatus === 'confirmed' || actionStatus === 'rejected'))) ? { actionStatus } : {}) });
}

export interface ChatMsg {
  role: 'user' | 'assistant';
  text: string;
  /** 前端消息锚点：用户消息使用入站 messageId，助手消息在落盘时生成。 */
  atomId: string;
  cursor?: number;
  requestId?: string;
  /** 仅供服务端校验同号请求，不能通过回执、SSE 或历史下发。 */
  requestHash?: string;
  snapshot?: boolean;
  images?: string[];
  audios?: string[];
  /** 工作区产物投递（绝对路径只用于服务端校验，前端按文件名展示）。 */
  files?: { name?: string; file?: string; url?: string }[];
  /** P4.1 显式交稿；WebChat 右侧产物抽屉消费。 */
  deliverables?: Deliverable[];
  versions?: Version[];
  reasoning?: string;
  telemetry?: ChatTelemetry;
  run?: RunDetails;
  ts: string;
}

const BLOCK = 64 * 1024;

function bytes(fd: number, start: number, length: number) {
  const data = Buffer.allocUnsafe(length);
  if (fs.readSync(fd, data, 0, length, start) !== length) throw new Error('读取历史失败');
  return data;
}

export function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(value);
}

export interface HistoryIndex {
  stat: fs.Stats;
  requests: Map<string, number>;
}

// 首次变更或文件被外部改动时，逐块重建本会话的位置索引，不缓存正文或附件。
export function verifyHistory(file: string | number, previous?: HistoryIndex): HistoryIndex {
  const stat = typeof file === 'number' ? fs.fstatSync(file) : fs.statSync(file);
  if (previous && previous.stat.ino === stat.ino && previous.stat.size === stat.size && previous.stat.ctimeMs === stat.ctimeMs) return previous;
  const requests = new Map<string, number>();
  for (const row of backwards(file)) {
    if (!row?.requestId) continue;
    if (requests.has(row.requestId)) throw new Error('历史请求编号重复');
    requests.set(row.requestId, row.cursor!);
  }
  return { stat, requests };
}

// 新会话独占建档，已索引会话不得重建丢失文件。
export function appendLine(file: string, message: ChatMsg, previous: HistoryIndex | undefined | 'new'): HistoryIndex {
  const fd = fs.openSync(file, previous === 'new' ? 'ax+' : fs.constants.O_APPEND | fs.constants.O_RDWR);
  let appended = false;
  try {
    const requests = previous === 'new' ? new Map<string, number>() : verifyHistory(fd, previous).requests;
    if (message.requestId && requests.has(message.requestId)) throw new Error('请求已收到');
    fs.appendFileSync(fd, `${JSON.stringify(message)}\n`);
    appended = true;
    const stat = fs.fstatSync(fd);
    if (message.requestId) requests.set(message.requestId, stat.size - 1);
    return { stat, requests };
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
  if ((msg.requestId !== undefined || msg.requestHash !== undefined) && (msg.role !== 'user' || msg.snapshot
    || !validRequestId(msg.requestId) || typeof msg.requestHash !== 'string' || !/^[0-9a-f]{64}$/.test(msg.requestHash))) {
    throw new Error('网页聊天请求记录无效');
  }
  if (msg.versions !== undefined && (msg.role !== 'assistant' || msg.snapshot || !Array.isArray(msg.versions)
    || msg.versions.some(item => typeof item?.path !== 'string' || typeof item.sha256 !== 'string'
      || !/^[0-9a-f]{64}$/.test(item.sha256) || !Number.isSafeInteger(item.bytes) || item.bytes < 0
      || typeof item.archived !== 'boolean'))) throw new Error('网页聊天交付记录无效');
  if (msg.run !== undefined) {
    const run: RunDetails = { tools: [] };
    if (msg.role === 'assistant' && !msg.snapshot && Array.isArray(msg.run?.tools)) {
      for (const fact of msg.run.tools.slice(0, 25)) recordTool(run, fact);
      if (msg.run.omitted === true) run.omitted = true;
    }
    if (run.tools.length) msg.run = run;
    else delete msg.run;
  }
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
