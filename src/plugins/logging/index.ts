import fs from 'node:fs';
import path from 'node:path';
import {
  Service,
  type Context,
  type LoggerService,
  type LogLevel,
  type PluginConfigSchema,
  type PluginLogger,
} from '../../contracts.ts';
import { writeJsonAtomic } from '../../plugin-kit.ts';

export const name = 'logging';
export const inject: string[] = [];

export const schema: PluginConfigSchema = {
  title: '日志与级别',
  fields: {
    defaultLevel: {
      type: 'select',
      label: '默认日志级别',
      options: ['debug', 'info', 'warn', 'error'],
      default: 'info',
    },
    logFileEnable: {
      type: 'boolean',
      label: '附加文件日志',
      default: false,
      help: '在按日 JSONL 日志之外，再写入一个可配置路径的轮转文本文件。',
    },
    logFilePath: {
      type: 'string',
      label: '文件日志路径',
      default: 'logs/kenshio.log',
      help: '相对 data 目录；不允许越出 data 目录。',
      advanced: true,
    },
    logFileMaxMb: {
      type: 'number',
      label: '单个文件日志上限（MB）',
      default: 20,
      slider: { min: 1, max: 512, step: 1 },
      advanced: true,
    },
  },
};

export interface LoggingPluginConfig {
  dataDir?: string;
  defaultLevel?: LogLevel;
  logFileEnable?: boolean;
  logFilePath?: string;
  logFileMaxMb?: number;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];
const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_APP_LOG_FILE = 'logs/kenshio.log';
const DEFAULT_APP_LOG_MAX_MB = 20;
const LOG_RETENTION_DAYS = 14;
const DAY_MS = 24 * 60 * 60_000;
const LOG_FILE_RE = /^kenshio-(\d{4})-(\d{2})-(\d{2})(?:\.\d+)?\.jsonl$/;
const REDACTED = '[REDACTED]';

export interface RecentLogEntry {
  ts: string;
  level: LogLevel;
  message: string;
  plugin?: string;
}

/**
 * 统一日志脱敏：终端、事件流与落盘内容必须使用同一份结果，避免某一路泄露密钥。
 * 覆盖常见 Bearer/API key、敏感键值对以及 URL 查询串参数。
 */
export function redactLogText(raw: unknown): string {
  let text = String(raw ?? '');
  text = text.replace(
    /("(?:api[_-]?key|apikey|access[_-]?token|accesstoken|refresh[_-]?token|refreshtoken|token|password|passwd|secret|authorization)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
    (_match, prefix: string) => `${prefix}"${REDACTED}"`,
  );
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`);
  text = text.replace(
    /(\b(?:api[_-]?key|apikey|access[_-]?token|accesstoken|refresh[_-]?token|refreshtoken|token|password|passwd|secret|authorization)\b\s*[:=]\s*)(["']?)[^\s"',;&}]+\2/gi,
    (_match, prefix: string, quote: string) => `${prefix}${quote}${REDACTED}${quote}`,
  );
  text = text.replace(/([?&](?:token|access_token|refresh_token|api_key|apikey|key|password|secret|auth)=)[^&#\s]+/gi, `$1${REDACTED}`);
  text = text.replace(/\bsk-[A-Za-z0-9][A-Za-z0-9_-]{4,}\b/g, `sk-${REDACTED}`);
  return text;
}

function terminalLine(level: LogLevel, line: string): string {
  return `[${new Date().toISOString()}] [${level.toUpperCase()}] ${line}`;
}

function writeConsole(level: LogLevel, line: string): void {
  const formatted = terminalLine(level, line);
  if (level === 'error') console.error(formatted);
  else if (level === 'warn') console.warn(formatted);
  else console.log(formatted);
}

function localDayKey(date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function dayStartMs(dayKey: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!match) return Number.NaN;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
}

function readLogDirectory(logDir: string, limit: number, sinceMs?: number): RecentLogEntry[] {
  const cappedLimit = Math.max(1, Math.min(500_000, Math.floor(limit)));
  let names: string[];
  try {
    names = fs.readdirSync(logDir).filter((name) => LOG_FILE_RE.test(name));
  } catch {
    return [];
  }
  const files = names
    .flatMap((name) => {
      const filePath = path.join(logDir, name);
      try {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile() || stat.isSymbolicLink()) return [];
        return [{ filePath, mtimeMs: stat.mtimeMs }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.mtimeMs - b.mtimeMs);

  const entries: RecentLogEntry[] = [];
  for (const file of files) {
    let raw = '';
    try {
      raw = fs.readFileSync(file.filePath, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Partial<RecentLogEntry>;
        if (
          typeof parsed.ts !== 'string' ||
          typeof parsed.message !== 'string' ||
          !isLevel(parsed.level)
        ) continue;
        const tsMs = Date.parse(parsed.ts);
        if (sinceMs !== undefined && Number.isFinite(tsMs) && tsMs < sinceMs) continue;
        entries.push({
          ts: parsed.ts,
          level: parsed.level,
          message: redactLogText(parsed.message),
          ...(typeof parsed.plugin === 'string' && parsed.plugin ? { plugin: parsed.plugin } : {}),
        });
        if (entries.length > cappedLimit) entries.shift();
      } catch {
        // 半截/损坏行跳过，不能让一条坏日志堵住整个历史读取
      }
    }
  }
  return entries;
}

function isLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (LEVELS as string[]).includes(value);
}

/** 把附加参数转成单行可读文本，避免日志里出现 `[object Object]`。 */
function formatExtra(rest: unknown[]): string {
  if (rest.length === 0) return '';
  return ` ${rest
    .map((item) => {
      if (item instanceof Error) return `${item.name}: ${item.message}`;
      if (typeof item === 'string') return item;
      try {
        return JSON.stringify(item);
      } catch {
        return String(item);
      }
    })
    .join(' ')}`;
}

class LoggerServiceImpl extends Service implements LoggerService {
  private currentDefaultLevel: LogLevel;
  private readonly ownerCtx: Context;
  private readonly levelsPath?: string;
  private readonly dataDir?: string;
  private readonly logDir?: string;
  private readonly levels = new Map<string, LogLevel>();
  private logFileEnable = false;
  private logFilePath = DEFAULT_APP_LOG_FILE;
  private logFileMaxBytes = DEFAULT_APP_LOG_MAX_MB * 1024 * 1024;
  private activeDay = '';

  constructor(ctx: Context, config: LoggingPluginConfig = {}) {
    super(ctx, 'logs');
    this.ownerCtx = ctx;
    this.currentDefaultLevel = isLevel(config.defaultLevel) ? config.defaultLevel : 'info';
    this.updateConfig(config as unknown as Record<string, unknown>);
    if (config.dataDir) {
      this.dataDir = path.resolve(config.dataDir);
      this.logDir = path.join(this.dataDir, 'logs');
      this.levelsPath = path.join(config.dataDir, 'log-levels.json');
      this.cleanupExpiredLogs();
      try {
        if (fs.existsSync(this.levelsPath)) {
          const raw = JSON.parse(fs.readFileSync(this.levelsPath, 'utf8')) as Record<string, unknown>;
          for (const [key, value] of Object.entries(raw)) {
            if (isLevel(value)) this.levels.set(key, value);
          }
        }
      } catch {
        // 损坏的级别文件按默认处理，不阻断启动
      }
    }
  }

  get defaultLevel(): LogLevel {
    return this.currentDefaultLevel;
  }

  updateConfig(config: Record<string, unknown>): void {
    if (isLevel(config.defaultLevel)) this.currentDefaultLevel = config.defaultLevel;
    if (typeof config.logFileEnable === 'boolean') this.logFileEnable = config.logFileEnable;
    if (typeof config.logFilePath === 'string' && config.logFilePath.trim()) {
      this.logFilePath = config.logFilePath.trim();
    }
    const maxMb = Number(config.logFileMaxMb);
    if (Number.isFinite(maxMb)) {
      this.logFileMaxBytes = Math.max(1, Math.min(512, Math.floor(maxMb))) * 1024 * 1024;
    }
  }

  forPlugin(rawName: string): PluginLogger {
    const plugin = String(rawName ?? '').trim().slice(0, 64) || 'anonymous';
    // 嵌套 emit 用箭头函数捕获 this 会让长方法更绕，这里保留别名
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const service = this;
    const emit = (level: LogLevel, message: string, rest: unknown[]) => {
      if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[service.effectiveLevel(plugin)]) return;
      const line = redactLogText(`[plugin:${plugin}] ${String(message)}${formatExtra(rest)}`);
      service.appendPersisted(level, plugin, line);
      service.appendConfiguredFile(level, line);
      // 统一出口：事件供 WebUI 实时流消费，控制台供容器日志排查；两路均已脱敏。
      try {
        service.ownerCtx.emit('log/entry', { level, plugin, message: line, ts: Date.now() });
      } catch {
        // 事件监听器抛错不影响业务
      }
      writeConsole(level, line);
    };
    return {
      get level() {
        return service.effectiveLevel(plugin);
      },
      debug: (message, ...rest) => emit('debug', message, rest),
      info: (message, ...rest) => emit('info', message, rest),
      warn: (message, ...rest) => emit('warn', message, rest),
      error: (message, ...rest) => emit('error', message, rest),
    };
  }

  setLevel(name: string, level: LogLevel | null): void {
    const plugin = String(name ?? '').trim();
    if (!plugin) return;
    if (level === null) this.levels.delete(plugin);
    else this.levels.set(plugin, level);
    this.persist();
  }

  listLevels(): Record<string, LogLevel> {
    return Object.fromEntries(this.levels);
  }

  readRecentLogs(limit: number, sinceMs?: number): RecentLogEntry[] {
    if (!this.logDir) return [];
    try {
      return readLogDirectory(this.ensureLogDir(), limit, sinceMs);
    } catch (error) {
      writeConsole('warn', `[logging] 读取日志目录失败: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  private effectiveLevel(plugin: string): LogLevel {
    return this.levels.get(plugin) ?? this.currentDefaultLevel;
  }

  private persist(): void {
    if (!this.levelsPath) return;
    try {
      writeJsonAtomic(this.levelsPath, this.listLevels());
    } catch (err) {
      writeConsole('warn', `[logging] 保存日志级别失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private ensureLogDir(): string {
    if (!this.dataDir || !this.logDir) throw new Error('日志目录未配置');
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
    const realDataDir = fs.realpathSync(this.dataDir);
    const realLogDir = fs.realpathSync(this.logDir);
    if (!realLogDir.startsWith(realDataDir + path.sep)) {
      throw new Error('日志目录越出 dataDir');
    }
    return realLogDir;
  }

  private rotateIfNeeded(filePath: string, incomingBytes: number): void {
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('日志文件不是普通文件');
      if (stat.size + incomingBytes <= MAX_LOG_FILE_BYTES) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return;
    }
    const logDir = path.dirname(filePath);
    const stem = path.basename(filePath, '.jsonl');
    let index = 1;
    while (fs.existsSync(path.join(logDir, `${stem}.${index}.jsonl`))) index += 1;
    fs.renameSync(filePath, path.join(logDir, `${stem}.${index}.jsonl`));
  }

  private appendPersisted(level: LogLevel, plugin: string, message: string): void {
    if (!this.logDir) return;
    try {
      const day = localDayKey();
      if (day !== this.activeDay) {
        this.activeDay = day;
        this.cleanupExpiredLogs();
      }
      const logDir = this.ensureLogDir();
      const filePath = path.join(logDir, `kenshio-${day}.jsonl`);
      const entry: RecentLogEntry = {
        ts: new Date().toISOString(),
        level,
        message,
        plugin,
      };
      const payload = `${JSON.stringify(entry)}\n`;
      this.rotateIfNeeded(filePath, Buffer.byteLength(payload, 'utf8'));
      fs.appendFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      writeConsole('warn', `[logging] 写入日志文件失败（业务继续）: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private configuredFilePath(): string | undefined {
    if (!this.dataDir || !this.logFileEnable) return undefined;
    const root = path.resolve(this.dataDir);
    const target = path.isAbsolute(this.logFilePath)
      ? path.resolve(this.logFilePath)
      : path.resolve(root, this.logFilePath);
    const relative = path.relative(root, target);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return undefined;
    }
    return target;
  }

  private rotateConfiguredIfNeeded(filePath: string, incomingBytes: number): void {
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('日志文件不是普通文件');
      if (stat.size + incomingBytes <= this.logFileMaxBytes) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return;
    }
    let index = 1;
    while (fs.existsSync(`${filePath}.${index}`)) index += 1;
    fs.renameSync(filePath, `${filePath}.${index}`);
  }

  private appendConfiguredFile(level: LogLevel, message: string): void {
    const filePath = this.configuredFilePath();
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const realRoot = fs.realpathSync(path.resolve(this.dataDir!));
      const realParent = fs.realpathSync(path.dirname(filePath));
      const relative = path.relative(realRoot, realParent);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error('日志文件目录越出 dataDir');
      }
      const payload = `${terminalLine(level, message)}\n`;
      this.rotateConfiguredIfNeeded(filePath, Buffer.byteLength(payload, 'utf8'));
      fs.appendFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      writeConsole('warn', `[logging] 写入附加日志文件失败（业务继续）: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private cleanupExpiredLogs(now = new Date()): void {
    if (!this.logDir) return;
    try {
      const logDir = this.ensureLogDir();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const cutoff = today - (LOG_RETENTION_DAYS - 1) * DAY_MS;
      for (const name of fs.readdirSync(logDir)) {
        const match = LOG_FILE_RE.exec(name);
        if (!match) continue;
        const dayMs = dayStartMs(`${match[1]}-${match[2]}-${match[3]}`);
        if (!Number.isFinite(dayMs) || dayMs >= cutoff) continue;
        try {
          fs.unlinkSync(path.join(logDir, name));
        } catch (error) {
          writeConsole('warn', `[logging] 清理过期日志失败 ${name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) {
      writeConsole('warn', `[logging] 清理日志目录失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export function apply(ctx: Context, config: LoggingPluginConfig = {}): void {
  new LoggerServiceImpl(ctx, config);
}
