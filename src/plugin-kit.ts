import fs from 'node:fs';
import path from 'node:path';
import { parseActionCard } from './engine/action-card.ts';
import type {
  ActionCard,
  ActionCardAction,
  Context,
  Deliverable,
  DeliverableKind,
  PluginLogger,
  SchemaField,
} from './contracts.ts';

/** 脱敏哨兵。GET 用它替换密钥，PUT 收到它时保留已保存的值。 */
export const SECRET_PLACEHOLDER = '__KENSHIO_KEEP__';

const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_JSON_SCAN_NODES = 200_000;

/** Returns the first prototype-polluting key found anywhere in a parsed JSON value (iterative, bounded). */
export function findReservedKey(root: unknown): string | undefined {
  const stack: unknown[] = [root];
  for (let seen = 0; stack.length > 0; seen++) {
    if (seen > MAX_JSON_SCAN_NODES) return '<too-many-nodes>';
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    for (const key of Object.keys(cur)) {
      if (RESERVED_OBJECT_KEYS.has(key)) return key;
      stack.push((cur as Record<string, unknown>)[key]);
    }
  }
  return undefined;
}

/**
 * 插件可用的安全工具函数（经 `src/contracts.ts` 统一导出，插件仍只依赖 contracts）。
 *
 * `writeJsonAtomic`：同目录临时文件 + rename 原子替换。
 * 业务插件（任务、人格、规则、会话）此前直接 `fs.writeFileSync`，断电/崩溃会留下半截 JSON，
 * 而加载侧多为 `catch {}`，等于静默清空用户数据。原子写保证读到的文件要么是旧版、要么是新版。
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  writeTextAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function writeTextAtomic(filePath: string, text: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    fs.writeFileSync(tmpPath, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') fs.rmSync(tmpPath, { force: true });
    } catch {
      // 清理失败不掩盖原始错误
    }
    throw err;
  }
}

export interface PluginJsonStoreOptions<T> {
  /** 仅文件不存在时返回的新值；每次都会重新调用并做深拷贝。 */
  defaultValue: () => T;
  /** 可选的结构校验；失败时拒绝读写。 */
  validate?: (value: unknown) => boolean;
  /** 单测隔离用数据根目录；仅在缺少 `storage` 服务时生效。 */
  dataDir?: string;
}

export interface PluginJsonStore<T> {
  readonly filePath: string;
  load(): T;
  save(value: T): void;
  update(mutator: (current: T) => T): T;
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const WINDOWS_RESERVED_STEM_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function assertSafePathSegment(raw: string, label: string): string {
  if (typeof raw !== 'string' || !raw) {
    throw new Error(`${label} 不能为空`);
  }
  if (raw === '.' || raw === '..' || raw.includes('..')) {
    throw new Error(`${label} 不能包含路径穿越片段 ".."`);
  }
  if (raw.includes('/') || raw.includes('\\')) {
    throw new Error(`${label} 必须是单段路径，不能包含目录分隔符`);
  }
  if (/[<>:"|?*]/.test(raw)) {
    throw new Error(`${label} 不能包含 Windows 非法字符`);
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new Error(`${label} 不能包含控制字符`);
  }
  if (raw !== raw.trim() || raw.endsWith('.')) {
    throw new Error(`${label} 不能以空格或 "." 结尾`);
  }
  const stem = raw.split('.', 1)[0] ?? '';
  if (WINDOWS_RESERVED_STEM_RE.test(stem)) {
    throw new Error(`${label} 不能使用 Windows 保留名 "${stem}"`);
  }
  return raw;
}

function assertScopedPath(baseDir: string, fileName: string): string {
  const base = path.resolve(baseDir);
  const target = path.resolve(base, fileName);
  const relative = path.relative(base, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`文件路径越出插件数据目录: "${fileName}"`);
  }
  return target;
}

function assertNotSymlink(filePath: string): void {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`拒绝通过符号链接读写插件数据: "${filePath}"`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}

/**
 * 创建插件私有 JSON 存储。
 *
 * 路径优先使用 `ctx.storage.pluginDataDir(pluginName)`；无 storage 时退回
 * `<dataDir|data>/plugin-data/<pluginName>`。文件名只允许单段安全名称，
 * 写入始终走 `writeJsonAtomic`，损坏文件与不符合契约的数据均不覆盖。
 */
export function createPluginJsonStore<T>(
  ctx: Context,
  pluginName: string,
  fileName: string,
  options: PluginJsonStoreOptions<T>,
): PluginJsonStore<T> {
  const safePluginName = assertSafePathSegment(pluginName, 'pluginName');
  const safeFileName = assertSafePathSegment(fileName, 'fileName');
  const storage = typeof ctx?.get === 'function' ? ctx.get('storage') : undefined;
  const baseDir = storage
    ? path.resolve(storage.pluginDataDir(safePluginName))
    : path.resolve(options.dataDir ?? 'data', 'plugin-data', safePluginName);
  fs.mkdirSync(baseDir, { recursive: true });
  const filePath = assertScopedPath(baseDir, safeFileName);
  const checked = (value: unknown): T => {
    if (options.validate && !options.validate(value)) throw new Error(`插件数据格式无效：${safePluginName}/${safeFileName}`);
    return value as T;
  };
  const load = (): T => {
    assertNotSymlink(filePath);
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return checked(structuredClone(options.defaultValue()));
      throw error;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error(`插件数据 JSON 无效：${safePluginName}/${safeFileName}`); }
    return checked(parsed);
  };
  const save = (value: T): void => {
    assertNotSymlink(filePath);
    assertScopedPath(baseDir, safeFileName);
    load(); // Refuse to overwrite a malformed or externally replaced file.
    writeJsonAtomic(filePath, checked(value));
  };

  return {
    filePath,
    load,
    save,
    update(mutator: (current: T) => T): T {
      const next = mutator(load());
      save(next);
      return next;
    },
  };
}

/** 服务端配置归一化：新选择器只放行约定类型，其余字段保持原有宽松策略。 */
export function isSchemaFieldValueValid(field: SchemaField, value: unknown): boolean {
  if (field.type === 'json') {
    return isJsonValue(value, new Set());
  }
  if (field.type === 'persona') {
    return typeof value === 'string' && value.length <= 128;
  }
  if (field.type === 'scope') {
    if (field.multiple === true) {
      return Array.isArray(value) && value.every((item) => typeof item === 'string');
    }
    return typeof value === 'string';
  }
  return true;
}

function isJsonValue(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.every((item) => isJsonValue(item, seen));
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    return Object.values(value as Record<string, unknown>).every((item) => isJsonValue(item, seen));
  } finally {
    seen.delete(value);
  }
}

const DELIVERABLE_KINDS = new Set<DeliverableKind>([
  'markdown',
  'code',
  'image',
  'table',
  'file',
]);

function stripControlChars(value: string, keepWhitespace: boolean): string {
  return value.replace(
    keepWhitespace
      ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g
      : /[\u0000-\u001f\u007f-\u009f]/g,
    '',
  );
}

function requiredCardText(value: unknown, label: string, keepWhitespace: boolean): string {
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`);
  const text = stripControlChars(value, keepWhitespace).trim();
  if (!text) throw new Error(`${label} 不能为空`);
  return text;
}

/**
 * 构造可直接交给 WebChat 渲染的 `action-card` Markdown 块。
 * 复用服务端 action-card 解析器，确保标题、按钮数量与 Studio 路由全部通过同一闸门。
 */
export function createActionCardBlock(card: ActionCard): string {
  if (!card || typeof card !== 'object' || !Array.isArray(card.actions)) {
    throw new Error('动作卡片必须包含 actions 数组');
  }
  const title = requiredCardText(card.title, '动作卡片标题', false);
  const description =
    card.description === undefined
      ? undefined
      : requiredCardText(card.description, '动作卡片描述', false);
  const actions = card.actions.map((action: ActionCardAction): ActionCardAction => {
    if (!action || typeof action !== 'object') {
      throw new Error('动作卡片按钮必须是对象');
    }
    const label = requiredCardText(action.label, '动作卡片按钮标题', false);
    if (action.kind === 'prompt') {
      return {
        label,
        kind: 'prompt',
        prompt: requiredCardText(action.prompt, '动作卡片 prompt', true),
      };
    }
    if (action.kind === 'navigate') {
      return {
        label,
        kind: 'navigate',
        route: requiredCardText(action.route, '动作卡片 route', false),
      };
    }
    if (action.kind === 'approval') {
      return { label, kind: 'approval', requestId: action.requestId, allow: action.allow };
    }
    throw new Error('未知的动作卡片按钮类型');
  });
  const normalized = parseActionCard({
    title,
    ...(description !== undefined ? { description } : {}),
    actions,
  });
  if (!normalized) {
    throw new Error('动作卡片不合法：标题/按钮数量/按钮内容或路由超出限制');
  }
  return `\`\`\`action-card\n${JSON.stringify(normalized)}\n\`\`\``;
}

/** 规范化交稿产物；拒绝未知 kind、绝对路径与任何 `..` 路径段。 */
export function createDeliverable(input: Deliverable): Deliverable {
  if (!input || typeof input !== 'object') throw new Error('交稿产物必须是对象');
  if (!DELIVERABLE_KINDS.has(input.kind)) {
    throw new Error(`不支持的交稿产物类型: ${String(input.kind)}`);
  }
  if (typeof input.path !== 'string') throw new Error('交稿产物路径必须是字符串');
  if (CONTROL_CHARS_RE.test(input.path)) throw new Error('交稿产物路径不能包含控制字符');
  const filePath = input.path.trim();
  if (!filePath) throw new Error('交稿产物路径不能为空');
  if (
    path.posix.isAbsolute(filePath) ||
    path.win32.isAbsolute(filePath) ||
    /^[a-z][a-z0-9+.-]*:/i.test(filePath)
  ) {
    throw new Error('交稿产物路径必须是相对路径');
  }
  if (filePath.split(/[\\/]+/).some((segment) => segment === '..')) {
    throw new Error('交稿产物路径不能包含 ".."');
  }
  let title: string | undefined;
  if (input.title !== undefined) {
    if (typeof input.title !== 'string') throw new Error('交稿产物标题必须是字符串');
    title = stripControlChars(input.title, false).trim();
    if (!title) throw new Error('交稿产物标题不能为空');
    if (title.length > 200) throw new Error('交稿产物标题不能超过 200 个字符');
  }
  let mime: string | undefined;
  if (input.mime !== undefined) {
    if (typeof input.mime !== 'string') throw new Error('交稿产物 MIME 必须是字符串');
    mime = stripControlChars(input.mime, false).trim();
    if (!mime) throw new Error('交稿产物 MIME 不能为空');
    if (mime.length > 128) throw new Error('交稿产物 MIME 不能超过 128 个字符');
  }
  return {
    path: filePath,
    kind: input.kind,
    ...(title !== undefined ? { title } : {}),
    ...(mime !== undefined ? { mime } : {}),
  };
}

/**
 * 插件日志入口：优先走 `ctx.logs`（带 `[plugin:<name>]` 前缀、可按插件调级、进 WebUI 日志流），
 * 没有日志服务时（极少数裸内核场景/单测）退回 console，避免插件因日志不可用而报错。
 *
 * 用法：`const log = pluginLogger(ctx, name); log.warn('...')`。
 */
export function pluginLogger(ctx: Context, name: string): PluginLogger {
  // 兼容只提供部分 API 的 ctx（老单测的 mock、极简内核场景）
  const service = typeof ctx?.get === 'function' ? ctx.get('logs') : undefined;
  if (service) return service.forPlugin(name);
  const prefix = `[plugin:${name}]`;
  const emit = (level: 'debug' | 'info' | 'warn' | 'error') => (message: string, ...rest: unknown[]) => {
    const text = rest.length ? `${prefix} ${message} ${rest.map((r) => (r instanceof Error ? r.message : String(r))).join(' ')}` : `${prefix} ${message}`;
    if (level === 'error') console.error(text);
    else if (level === 'warn') console.warn(text);
    else console.log(text);
  };
  return {
    level: 'info',
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
  };
}
