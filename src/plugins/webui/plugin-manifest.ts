import fs from 'node:fs';
import path from 'node:path';
import {
  CONTRACT_VERSION,
  type PluginManifest,
} from '../../contracts.ts';
import type { RawPluginModule } from './plugin-utils.ts';

/**
 * 读取目录形态插件同目录的 `plugin.json` 清单元信息。
 * 只接受白名单字段，非法类型被忽略（不因元数据问题阻止插件加载）。
 */
export function readPluginManifest(pluginsDir: string, id: string): PluginManifest {
  const candidates = [path.join(pluginsDir, id, 'plugin.json')];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      const manifest: PluginManifest = {};
      if (typeof raw.version === 'string' && raw.version.trim()) manifest.version = raw.version.trim().slice(0, 64);
      if (typeof raw.minCoreVersion === 'number' && Number.isFinite(raw.minCoreVersion)) {
        manifest.minCoreVersion = Math.max(0, Math.floor(raw.minCoreVersion));
      }
      if (typeof raw.author === 'string') manifest.author = raw.author.slice(0, 120);
      if (typeof raw.repo === 'string') manifest.repo = raw.repo.slice(0, 300);
      if (typeof raw.description === 'string') manifest.description = raw.description.slice(0, 500);
      return manifest;
    } catch {
      // 损坏的 plugin.json 视为"无清单"，不阻断加载
      return {};
    }
  }
  return {};
}

/** 合并代码内声明与 `plugin.json`：代码内声明优先。 */
export function mergeManifest(fromModule: RawPluginModule, fromFile: PluginManifest): PluginManifest {
  return {
    version: fromModule.version?.trim() || fromFile.version,
    minCoreVersion: fromModule.minCoreVersion ?? fromFile.minCoreVersion,
    author: fromModule.author || fromFile.author,
    repo: fromModule.repo || fromFile.repo,
    description: fromModule.description || fromFile.description,
  };
}

/**
 * 契约版本门禁：插件声明了 `minCoreVersion` 且高于当前 `CONTRACT_VERSION` 时拒绝加载，
 * 并给出可读原因（而不是让插件在运行时因缺 API 神秘崩溃）。
 */
export function checkContractCompatibility(
  manifest: PluginManifest,
  contractVersion = CONTRACT_VERSION,
): { ok: true } | { ok: false; reason: string } {
  const required = Math.max(0, Math.floor(manifest.minCoreVersion ?? 0));
  if (required <= contractVersion) return { ok: true };
  return {
    ok: false,
    reason: `插件要求契约版本 ≥ ${required}，当前核心为 ${contractVersion}；请升级本体（镜像）或安装兼容版本插件`,
  };
}

