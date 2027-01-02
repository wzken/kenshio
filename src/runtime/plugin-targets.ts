import fs from 'node:fs';
import path from 'node:path';

export const SAFE_PLUGIN_FILE_RE = /^[a-zA-Z0-9._-]+\.ts$/;
/** 插件 id：文件名去 `.ts`，或目录名。禁止路径分隔符、`..`、前导点。 */
export const SAFE_PLUGIN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export type PluginTarget = { id: string; kind: 'file' | 'dir'; relPath: string };

/** 普通目录没有 index.ts 时忽略；发行目录缺少入口或使用链接则拒绝装配。 */
export function listPluginTargets(pluginsDir: string, options?: { bundled: true }): PluginTarget[] {
  if (!options?.bundled && !fs.existsSync(pluginsDir)) return [];
  const targets: PluginTarget[] = [];
  for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    // A damaged release must not silently grant a mounted namesake ownership.
    if (options?.bundled && entry.isSymbolicLink()) throw new Error(`官方插件不接受符号链接：${entry.name}`);
    if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && SAFE_PLUGIN_FILE_RE.test(entry.name)) {
      targets.push({ id: entry.name.slice(0, -3), kind: 'file', relPath: entry.name });
      continue;
    }
    if (entry.isDirectory() && SAFE_PLUGIN_ID_RE.test(entry.name)) {
      const indexRel = path.join(entry.name, 'index.ts');
      const index = path.join(pluginsDir, indexRel);
      if (options?.bundled && !fs.lstatSync(index, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`官方插件缺少有效入口：${indexRel}`);
      }
      if (options?.bundled || fs.existsSync(index)) {
        targets.push({ id: entry.name, kind: 'dir', relPath: indexRel.split(path.sep).join('/') });
      }
    }
  }
  return targets.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 校验插件标识并返回相对 `plugins/` 的受控路径。
 * 支持两种形态：`<id>.ts`（单文件）与 `<id>/index.ts`（目录形态）。
 */
export function assertSafePluginFile(file: string): string {
  const original = String(file ?? '').trim().replace(/\\/g, '/');
  if (!original || original.startsWith('/') || original.includes('..')) {
    throw new Error(`Invalid plugin filename "${file}"`);
  }
  const raw = original.replace(/^\/+/, '');
  if (raw.startsWith('.')) throw new Error(`Invalid plugin filename "${file}"`);
  const parts = raw.split('/');
  if (parts.length === 2) {
    // 目录形态：<id>/index.ts
    const [id, leaf] = parts;
    if (leaf !== 'index.ts' || !SAFE_PLUGIN_ID_RE.test(id) || id.endsWith('.d')) {
      throw new Error(`Invalid plugin filename "${file}"`);
    }
    return `${id}/${leaf}`;
  }
  if (parts.length !== 1) throw new Error(`Invalid plugin filename "${file}"`);
  const normalized = raw.endsWith('.ts') ? raw : `${raw}.ts`;
  if (!SAFE_PLUGIN_FILE_RE.test(normalized) || normalized.endsWith('.d.ts')) {
    throw new Error(`Invalid plugin filename "${file}"`);
  }
  return normalized;
}

/** 由受控路径推导插件 id（`x.ts` 与 `x/index.ts` 均得到 `x`）。 */
export function pluginIdOfSafeFile(safeFile: string): string {
  return safeFile.endsWith('/index.ts') ? safeFile.slice(0, -'/index.ts'.length) : safeFile.replace(/\.ts$/, '');
}
