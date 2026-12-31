import { CONTRACT_VERSION, type PluginManifest } from '../../contracts.ts';
import type { RawPluginModule } from './plugin-utils.ts';

export function assertContractVersion(version: unknown): asserts version is number {
  if (version !== CONTRACT_VERSION) {
    const actual = typeof version === 'number' ? version : '缺失或无效';
    throw new Error(`插件契约版本 minCoreVersion 必须为 ${CONTRACT_VERSION}，实际为 ${actual}`);
  }
}

/** Native TS modules need no manifest. A package's reviewed metadata is authoritative. */
export function moduleManifest(mod: RawPluginModule, reviewed?: PluginManifest): PluginManifest {
  const { version, minCoreVersion, author, repo, description } = mod;
  if (Object.hasOwn(mod, 'minCoreVersion')) assertContractVersion(minCoreVersion);
  return reviewed ?? { version, minCoreVersion, author, repo, description };
}
