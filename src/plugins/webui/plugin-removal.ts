import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SAFE_PLUGIN_ID_RE } from '../../runtime/plugin-targets.ts';
import type { SavedPluginConfig } from '../../runtime/plugin-config-file.ts';
import { bundles } from '../../shared/bundles.ts';
import { serviceReview, type PluginImpact } from './plugin-impact.ts';
import { readInstallSource } from './plugin-install.ts';
import { readPackageDirectory } from './plugin-package-schema.ts';
import { inspectRemovalPath, type RemovalPath, type RemovalRoots } from './plugin-removal-files.ts';
import type { ManagedUserPlugin } from './plugin-utils.ts';

const coreIds = new Set(bundles.flatMap(group => group.core));
// Security policy, 2FA, backups, audit logs and shared host caches are not disposable plugin data.
const protectedData = new Set(['ext-maintenance', 'ext-command-mgr', 'ext-qq-actions', 'tool-ops',
  'tool-spill', 'webui-uploads', 'image-search']);

export interface PluginLifecycle {
  kind: 'package' | 'source' | 'bundled';
  source?: string;
  canClearData: boolean;
}

export interface RemovalPreview {
  token: string;
  expiresAt: number;
  id: string;
  action: 'uninstall' | 'reset';
  enabled: boolean;
  canClearData: boolean;
  dataPaths: string[];
  impact: PluginImpact;
}

export interface RemovalResult {
  ok: true;
  id: string;
  action: RemovalPreview['action'];
  warning?: string;
}

export function lifecycleFor(pluginsDir: string, entry: ManagedUserPlugin): PluginLifecycle | undefined {
  const { id, file } = entry;
  if (!SAFE_PLUGIN_ID_RE.test(id) || id.includes('..') || id.endsWith('.') || id in Object.prototype
    || id === 'prototype' || coreIds.has(id.toLowerCase()) || entry.disposalError) return;
  const packaged = file === `${id}/index.ts` && entry.manifest?.id === id && Array.isArray(entry.manifest.permissions);
  return {
    kind: packaged ? 'package' : 'source',
    source: packaged ? readInstallSource(path.join(pluginsDir, id), id) : undefined,
    canClearData: entry.name === id && !protectedData.has(id.toLowerCase()),
  };
}

function fileIdentity(file: string) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || fs.realpathSync(file) !== file) throw new Error('插件文件路径不安全');
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.size}`;
}

// Re-read metadata at confirmation, not just the cached manifest shown on the card.
function describe(roots: RemovalRoots, entry: ManagedUserPlugin) {
  const lifecycle = lifecycleFor(roots.pluginsDir, entry);
  if (!lifecycle) throw new Error('当前插件不支持清理，或无法确认已安全停止');
  const { id, file, enabled } = entry;
  const dir = path.resolve(roots.pluginsDir, id);
  const revision = [fileIdentity(path.resolve(roots.pluginsDir, file))];
  if (lifecycle.kind === 'package') {
    const identity = inspectRemovalPath(roots, { area: 'code', id });
    if (!identity || !isDeepStrictEqual(readPackageDirectory(dir, id)?.manifest, entry.manifest)) {
      throw new Error('插件清单已变化，请重新检查安装包');
    }
    revision.push(identity, fileIdentity(path.join(dir, 'plugin.json')));
  }
  return { id, file, enabled, revision, lifecycle };
}

type Target = RemovalPath & { identity: string | undefined };
interface Pending {
  preview: RemovalPreview;
  entry: ManagedUserPlugin;
  state: ReturnType<typeof describe>;
  services: ReturnType<typeof serviceReview>;
  config: SavedPluginConfig | undefined;
  paths: Target[];
}

/** Bounded, one-shot reviews. Neither an ID nor a client-provided path grants removal. */
export class RemovalReviews {
  private readonly pending = new Map<string, Pending>();

  invalidate(file?: string) {
    for (const [token, item] of this.pending) {
      if (!file || file === item.entry.file || item.preview.expiresAt <= Date.now()) this.pending.delete(token);
    }
  }

  inspect(roots: RemovalRoots, entry: ManagedUserPlugin, config?: SavedPluginConfig): RemovalPreview {
    const state = describe(roots, entry);
    const { id, enabled, lifecycle: { kind, canClearData } } = state;
    const areas: RemovalPath['area'][] = ['history', 'working'];
    if (kind === 'package') areas.push('code');
    if (canClearData) areas.push('private', 'cache');
    const paths = areas.map(area => ({ area, id, identity: inspectRemovalPath(roots, { area, id }) }));
    const token = randomBytes(24).toString('hex');
    const services = serviceReview(entry.fiber);
    const preview: RemovalPreview = {
      token, expiresAt: Date.now() + 300_000, id, enabled, canClearData,
      action: kind === 'package' ? 'uninstall' : 'reset',
      impact: { ...services.summary, addedPermissions: [],
        ...(kind === 'package' ? { currentVersion: entry.manifest?.version } : {}),
        removedPermissions: kind === 'package' ? [...(entry.manifest?.permissions ?? [])] : [] },
      dataPaths: canClearData ? [`data/plugin-data/${id}/`, `data/cache/${id}/`] : [],
    };
    if (this.pending.size >= 12) this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(token, { preview, entry, state, services, config: structuredClone(config), paths });
    return structuredClone(preview);
  }

  consume(roots: RemovalRoots, entry: ManagedUserPlugin, request: Record<string, unknown>, config?: SavedPluginConfig) {
    const { token, confirmId, action, deleteData, deleteConfig, deleteSnapshots } = request;
    const pending = typeof token === 'string' ? this.pending.get(token) : undefined;
    if (!pending) throw new Error('请重新预览清理范围');
    this.pending.delete(pending.preview.token);
    if (Object.keys(request).length !== 6 || confirmId !== entry.id || pending.entry !== entry
      || pending.preview.action !== action || typeof deleteData !== 'boolean' || typeof deleteConfig !== 'boolean'
      || typeof deleteSnapshots !== 'boolean' || (deleteData && !pending.preview.canClearData)
      || (action === 'reset' && !deleteData && !deleteConfig && !deleteSnapshots)) {
      throw new Error('清理范围无效，请重新确认');
    }
    const paths = pending.paths.filter(({ area }) => area === 'code'
      || ((area === 'history' || area === 'working') ? deleteSnapshots : deleteData));
    const verify = () => {
      if (pending.preview.expiresAt <= Date.now() || !isDeepStrictEqual(describe(roots, entry), pending.state)
        || paths.some(target => inspectRemovalPath(roots, target) !== target.identity)) {
        throw new Error('插件状态已变化或确认已过期，请重新预览');
      }
    };
    if (!isDeepStrictEqual(config, pending.config)) throw new Error('插件配置已变化，请重新预览');
    // Only before unload. The second filesystem check runs after teardown,
    // when the reviewed services and consumers should no longer be live.
    if (!isDeepStrictEqual(serviceReview(entry.fiber), pending.services)) throw new Error('服务依赖已变化，请重新预览');
    verify();
    return { action: pending.preview.action, deleteConfig, deleteData, deleteSnapshots, paths, verify };
  }
}
