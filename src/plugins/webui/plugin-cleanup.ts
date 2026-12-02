import fs from 'node:fs';
import path from 'node:path';

/**
 * 启动期清扫历史热重载副本：只处理 plugins/.copy-* 目录，且跳过最近 60s
 * 内创建的目录，避免误删当前进程正在使用的副本。
 */
export function cleanupLegacyCopyDirs(
  pluginsDir: string,
  options: { now?: number; minAgeMs?: number } = {},
): number {
  const now = options.now ?? Date.now();
  const minAgeMs = Math.max(0, options.minAgeMs ?? 60_000);
  let removed = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.name.startsWith('.copy-') || !entry.isDirectory()) continue;
    const target = path.join(pluginsDir, entry.name);
    try {
      const stat = fs.statSync(target);
      if (now - stat.mtimeMs < minAgeMs) continue;
      fs.rmSync(target, { recursive: true, force: true });
      removed += 1;
    } catch {
      // 目录可能刚被其他进程删除/权限变化：启动清扫失败不应阻断插件管理器。
    }
  }
  return removed;
}
