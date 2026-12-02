import fs from 'node:fs';
import path from 'node:path';
import type { Context, PluginLogger } from './contracts.ts';

/**
 * 插件可用的安全工具函数（经 `src/contracts.ts` 统一导出，插件仍只依赖 contracts）。
 *
 * `writeJsonAtomic`：同目录临时文件 + rename 原子替换。
 * 业务插件（任务、人格、规则、会话）此前直接 `fs.writeFileSync`，断电/崩溃会留下半截 JSON，
 * 而加载侧多为 `catch {}`，等于静默清空用户数据。原子写保证读到的文件要么是旧版、要么是新版。
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 清理失败不掩盖原始错误
    }
    throw err;
  }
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
