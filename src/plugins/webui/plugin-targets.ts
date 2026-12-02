import fs from 'node:fs';
import path from 'node:path';

export const SAFE_PLUGIN_FILE_RE = /^[a-zA-Z0-9._-]+\.ts$/;
/** 插件 id：文件名去 `.ts`，或目录名。禁止路径分隔符、`..`、前导点。 */
export const SAFE_PLUGIN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export type PluginTarget = { id: string; kind: 'file' | 'dir'; relPath: string };

/** 把外部传入的 id / 文件名 / `id/index.ts` 归一化为插件 id（不含扩展名）。 */
export function normalizePluginId(raw: string): string {
  const trimmed = String(raw ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!trimmed || trimmed.includes('/') || trimmed.includes('..') || trimmed.startsWith('.')) {
    throw new Error(`Invalid plugin id "${raw}"`);
  }
  const id = trimmed.endsWith('.ts') ? trimmed.slice(0, -3) : trimmed;
  if (!SAFE_PLUGIN_ID_RE.test(id) || id.endsWith('.d')) {
    throw new Error(`Invalid plugin id "${raw}"`);
  }
  return id;
}

/**
 * 解析插件目标形态：`plugins/<id>.ts`（单文件，历史形态）或 `plugins/<id>/index.ts`（目录形态）。
 * 目录形态允许同目录子模块，便于按职责拆分与插件内共享代码。
 */
export function resolvePluginTarget(pluginsDir: string, raw: string): PluginTarget | undefined {
  const id = normalizePluginId(raw);
  const fileRel = `${id}.ts`;
  if (fs.existsSync(path.join(pluginsDir, fileRel)) && fs.statSync(path.join(pluginsDir, fileRel)).isFile()) {
    return { id, kind: 'file', relPath: fileRel };
  }
  const dirPath = path.join(pluginsDir, id);
  const entry = path.join(dirPath, 'index.ts');
  try {
    if (fs.statSync(dirPath).isDirectory() && fs.statSync(entry).isFile()) {
      return { id, kind: 'dir', relPath: `${id}/index.ts` };
    }
  } catch {
    // not a directory plugin
  }
  return undefined;
}

/** 列出目录内所有插件目标；目录形态要求存在 `index.ts`，否则忽略（不当作插件）。 */
export function listPluginTargets(pluginsDir: string): PluginTarget[] {
  if (!fs.existsSync(pluginsDir)) return [];
  const targets: PluginTarget[] = [];
  for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && SAFE_PLUGIN_FILE_RE.test(entry.name)) {
      targets.push({ id: entry.name.slice(0, -3), kind: 'file', relPath: entry.name });
      continue;
    }
    if (entry.isDirectory() && SAFE_PLUGIN_ID_RE.test(entry.name)) {
      const indexRel = path.join(entry.name, 'index.ts');
      if (fs.existsSync(path.join(pluginsDir, indexRel))) {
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

