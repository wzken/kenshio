import { api } from '../../lib/utils.ts';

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
}

export type PackageSource = { source: 'github'; repo: string; commit: string } | { source: 'zip'; file: File | null };

const githubRepo = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_-][a-z0-9._-]{0,99}$/i;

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

export async function inspectPackage(input: PackageSource, updateId?: string) {
  const invalid = sourceError(input);
  if (invalid) throw new Error(invalid);
  const body = input.source === 'zip' ? { source: 'zip', base64: await readZip(input.file!) } : input;
  const preview = await api<PackagePreview>('POST', '/api/plugins/inspect', body);
  const source = input.source === 'zip' ? 'zip' : `github:${input.repo}@${input.commit.toLowerCase()}`;
  if (!preview || preview.source !== source || ![preview.token, preview.id, preview.author, preview.description, preview.version].every((value) => typeof value === 'string' && value.trim())
    || typeof preview.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(preview.sha256)
    || !Array.isArray(preview.permissions) || !preview.permissions.every((permission) => typeof permission === 'string' && permission.trim())
    || ![preview.update, preview.enabled, preview.hasConfig].every((flag) => typeof flag === 'boolean') || (!preview.update && preview.enabled)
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
export async function confirmPackage(preview: PackagePreview, trusted: boolean) {
  if (trusted !== true || !(Date.now() < preview.expiresAt)) throw new Error('请重新预审并确认信任此插件');
  const { token, sha256, permissions } = preview;
  const result = await api<{ ok: boolean; id: string; enabled: boolean }>('POST', '/api/plugins/install', {
    token, sha256, permissions, trustInProcess: true,
  });
  if (result?.ok !== true || result.id !== preview.id || result.enabled !== preview.enabled) throw new Error('请刷新插件列表核对安装结果');
  return result;
}
