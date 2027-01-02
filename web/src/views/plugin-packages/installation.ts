import { api } from '../../lib/utils.ts';
import { removalAction, type PluginModule } from './packages.ts';

export interface PluginImpact {
  currentVersion?: string;
  addedPermissions: string[];
  removedPermissions: string[];
  provides: string[];
  requires: string[];
  consumers: { name: string; services: string[]; loading: boolean }[];
}

function validImpact(value: PluginImpact, needsVersion: boolean) {
  const text = (item: unknown) => typeof item === 'string' && Boolean(item.trim());
  const names = (items: unknown) => Array.isArray(items) && items.every(text);
  return value && (needsVersion ? text(value.currentVersion) : value.currentVersion === undefined)
    && [value.addedPermissions, value.removedPermissions, value.provides, value.requires].every(names)
    && Array.isArray(value.consumers) && value.consumers.every(user => user && text(user.name)
      && names(user.services) && user.services.length > 0 && typeof user.loading === 'boolean');
}

export interface PackagePreview {
  token: string;
  sha256: string;
  id: string;
  version: string;
  author: string;
  description: string;
  permissions: string[];
  source: string;
  files: number;
  bytes: number;
  update: boolean;
  enabled: boolean;
  hasConfig: boolean;
  expiresAt: number;
  reuseConfig?: boolean;
  impact?: PluginImpact;
}

export type PackageOperation = 'reinstall' | 'change-source';
export type PackageSource = { source: 'github'; repo: string; commit: string } | { source: 'zip'; file: File | null };

const githubRepo = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_-][a-z0-9._-]{0,99}$/i;

export function installedGitHub(source?: string) {
  const match = typeof source === 'string' && /^github:([^@]+)@([a-f0-9]{40})$/i.exec(source);
  return match && githubRepo.test(match[1]) ? { repo: match[1], commit: match[2] } : undefined;
}

/** Untrusted package metadata is only an editable hint. Never fetch it as a URL. */
export function suggestedRepo(raw?: string) {
  const candidate = raw?.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '') ?? '';
  return githubRepo.test(candidate) ? candidate : '';
}

export function sourceError(input: PackageSource) {
  if (input.source === 'zip') {
    if (!input.file || !input.file.size || input.file.size > 8 * 1024 * 1024) return '请选择不超过 8 MiB 的 ZIP 文件';
  } else {
    if (!githubRepo.test(input.repo)) return '请填写 GitHub 仓库名，格式为 owner/repo';
    if (!/^[a-f0-9]{40}$/i.test(input.commit)) return '请填写完整的 40 位提交 SHA';
  }
  return '';
}

function readZip(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reader.onabort = () => reject(new Error('无法读取 ZIP 文件'));
    reader.onload = () => {
      const base64 = String(reader.result).split(',')[1];
      if (base64) resolve(base64);
      else reject(new Error('无法读取 ZIP 文件'));
    };
    reader.readAsDataURL(file);
  });
}

export async function inspectPackage(input: PackageSource, updateId?: string, operation?: PackageOperation) {
  if (operation && !updateId) throw new Error('请选择已安装的插件');
  const invalid = sourceError(input);
  if (invalid) throw new Error(invalid);
  const body = input.source === 'zip' ? { source: 'zip', base64: await readZip(input.file!) } : input;
  const preview = await api<PackagePreview>('POST', '/api/plugins/inspect', operation ? { ...body, targetId: updateId, operation } : body);
  const source = input.source === 'zip' ? 'zip' : `github:${input.repo}@${input.commit.toLowerCase()}`;
  if (!preview || preview.source !== source || ![preview.token, preview.id, preview.author, preview.description, preview.version].every((value) => typeof value === 'string' && value.trim())
    || typeof preview.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(preview.sha256)
    || !Array.isArray(preview.permissions) || !preview.permissions.every((permission) => typeof permission === 'string' && permission.trim())
    || ![preview.update, preview.enabled, preview.hasConfig].every((flag) => typeof flag === 'boolean') || (!preview.update && preview.enabled)
    || (preview.reuseConfig !== undefined && typeof preview.reuseConfig !== 'boolean') || (preview.reuseConfig && preview.update)
    || (preview.impact !== undefined && (!preview.update || !validImpact(preview.impact, true)))
    || ![preview.files, preview.bytes, preview.expiresAt].every((count) => Number.isSafeInteger(count) && count > 0)
    || preview.expiresAt <= Date.now()) {
    throw new Error('预审结果不完整、来源不符或已过期');
  }
  if (updateId !== undefined && (!preview.update || preview.id !== updateId)) {
    throw new Error(`更新目标不符：请选择已安装插件 ${updateId} 的同名发行包`);
  }
  return preview;
}

/** 确认只携带本次预审的凭据与权限，不重发源码或重新下载。 */
export async function confirmPackage(preview: PackagePreview, trusted: boolean, reuseConfig = false) {
  if (trusted !== true || !(Date.now() < preview.expiresAt)) throw new Error('请重新预审并确认信任此插件');
  if (preview.reuseConfig && reuseConfig !== true) throw new Error('请确认是否沿用保留的配置和密钥');
  const { token, sha256, permissions } = preview;
  const result = await api<{ ok: boolean; id: string; enabled: boolean }>('POST', '/api/plugins/install', {
    token, sha256, permissions, trustInProcess: true, ...(preview.reuseConfig ? { reuseConfig: true } : {}),
  });
  if (result?.ok !== true || result.id !== preview.id || result.enabled !== preview.enabled) throw new Error('请刷新插件列表核对安装结果');
  return result;
}

export type RemovalOptions = { deleteConfig: boolean; deleteData: boolean; deleteSnapshots: boolean };
export type RemovalPreview = {
  id: string; action: 'uninstall' | 'reset'; token: string; expiresAt: number;
  enabled: boolean; canClearData: boolean; dataPaths: string[];
  impact?: PluginImpact;
};

export async function previewRemoval(target: PluginModule) {
  const action = removalAction(target);
  if (!action) throw new Error('此插件不支持清理');
  const plan = await api<RemovalPreview>('POST', `/api/plugins/${encodeURIComponent(target.id)}/removal-preview`, {});
  if (!plan || plan.id !== target.id || plan.action !== action || plan.enabled !== target.enabled
    || typeof plan.token !== 'string' || !plan.token.trim() || !Number.isSafeInteger(plan.expiresAt) || plan.expiresAt <= Date.now()
    || typeof plan.canClearData !== 'boolean' || (plan.canClearData && !target.lifecycle?.canClearData)
    || (plan.impact !== undefined && !validImpact(plan.impact, action === 'uninstall'))
    || !Array.isArray(plan.dataPaths) || !plan.dataPaths.every(item => typeof item === 'string' && item.trim())) {
    throw new Error('插件或清理范围已变化，请刷新列表后重试');
  }
  return plan;
}

export async function confirmRemoval(plan: RemovalPreview, options: RemovalOptions) {
  const { action, id, token } = plan;
  const { deleteConfig, deleteData, deleteSnapshots } = options;
  if (!token || !(Date.now() < plan.expiresAt)) throw new Error('确认已过期，请重新检查');
  if (deleteData && !plan.canClearData) throw new Error('此插件的数据受保护');
  if (action === 'reset' && !deleteConfig && !deleteData && !deleteSnapshots) throw new Error('请至少选择一项清理内容');
  const result = await api<{ ok: boolean; id: string; action: RemovalPreview['action']; warning?: string }>(
    'POST', `/api/plugins/${encodeURIComponent(id)}/uninstall`, { action, token, confirmId: id, deleteConfig, deleteData, deleteSnapshots },
  );
  if (result?.ok !== true || result.id !== id || result.action !== action || (result.warning !== undefined && typeof result.warning !== 'string')) {
    throw new Error('请刷新列表核对操作结果');
  }
  return result;
}
