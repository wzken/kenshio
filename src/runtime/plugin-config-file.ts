import fs from 'node:fs';
import { findReservedKey } from '../plugin-kit.ts';

export interface SavedPluginConfig {
  enabled?: boolean;
  config?: Record<string, unknown>;
}

function isConfigObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Missing files are valid on first boot. All other read and validation failures stop the caller. */
export function readSavedPluginConfigs(file: string): Record<string, SavedPluginConfig> | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`无法读取 ${file}`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A parser error can echo part of a config containing credentials.
    throw new Error(`${file} 包含无效 JSON`);
  }
  if (!isConfigObject(parsed) || findReservedKey(parsed) || !Object.values(parsed).every((entry) =>
    isConfigObject(entry) && (!Object.hasOwn(entry, 'enabled') || typeof entry.enabled === 'boolean')
    && (!Object.hasOwn(entry, 'config') || isConfigObject(entry.config)))) {
    throw new Error(`${file} 的插件配置格式无效`);
  }
  return parsed as Record<string, SavedPluginConfig>;
}
