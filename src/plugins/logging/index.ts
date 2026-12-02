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
  },
};

export interface LoggingPluginConfig {
  dataDir?: string;
  defaultLevel?: LogLevel;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];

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
  readonly defaultLevel: LogLevel;
  private readonly ownerCtx: Context;
  private readonly levelsPath?: string;
  private readonly levels = new Map<string, LogLevel>();

  constructor(ctx: Context, config: LoggingPluginConfig = {}) {
    super(ctx, 'logs');
    this.ownerCtx = ctx;
    this.defaultLevel = isLevel(config.defaultLevel) ? config.defaultLevel : 'info';
    if (config.dataDir) {
      this.levelsPath = path.join(config.dataDir, 'log-levels.json');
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

  forPlugin(rawName: string): PluginLogger {
    const plugin = String(rawName ?? '').trim().slice(0, 64) || 'anonymous';
    // 嵌套 emit 用箭头函数捕获 this 会让长方法更绕，这里保留别名
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const service = this;
    const emit = (level: LogLevel, message: string, rest: unknown[]) => {
      if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[service.effectiveLevel(plugin)]) return;
      const line = `[plugin:${plugin}] ${String(message)}${formatExtra(rest)}`;
      // 统一出口：先走事件（webui 日志流按插件过滤），再写控制台便于容器日志排查
      try {
        service.ownerCtx.emit('log/entry', { level, plugin, message: line, ts: Date.now() });
      } catch {
        // 事件监听器抛错不影响业务
      }
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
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

  private effectiveLevel(plugin: string): LogLevel {
    return this.levels.get(plugin) ?? this.defaultLevel;
  }

  private persist(): void {
    if (!this.levelsPath) return;
    try {
      writeJsonAtomic(this.levelsPath, this.listLevels());
    } catch (err) {
      console.warn('[logging] 保存日志级别失败:', err instanceof Error ? err.message : err);
    }
  }
}

export function apply(ctx: Context, config: LoggingPluginConfig = {}): void {
  new LoggerServiceImpl(ctx, config);
}
