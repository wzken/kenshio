import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fetchPublicHttp, readResponseBytesBounded } from '../../runtime/net-guard.ts';
import { assertSafePluginFile } from '../../runtime/plugin-targets.ts';
import { MAX_ARCHIVE, readPluginArchive } from './plugin-archive.ts';
import { parsePackageFiles } from './plugin-package-schema.ts';

export interface PackagePreview {
  token: string;
  expiresAt: number;
  sha256: string;
  id: string;
  version: string;
  author: string;
  description: string;
  permissions: string[];
  source: string;
  files: number;
  bytes: number;
  hasConfig: boolean;
  update: boolean;
  enabled: boolean;
}

export interface PackageTarget {
  revision?: string;
  enabled: boolean;
}

const TTL = 5 * 60_000;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function receive(request: Record<string, unknown>, shutdown: AbortSignal) {
  if (request.source === 'zip') {
    const { base64 } = request;
    if (typeof base64 !== 'string' || !base64 || base64.length > 4 * Math.ceil(MAX_ARCHIVE / 3)) throw new Error('请提供不超过 8 MiB 的 ZIP');
    const archive = Buffer.from(base64, 'base64');
    if (archive.length > MAX_ARCHIVE || archive.toString('base64') !== base64) throw new Error('无效的 ZIP Base64');
    return { archive, source: 'zip' };
  }
  const { repo, commit } = request;
  if (request.source !== 'github' || typeof repo !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,99}$/.test(repo)
    || typeof commit !== 'string' || !/^[0-9a-fA-F]{40}$/.test(commit)) throw new Error('需要 GitHub owner/repo 与完整的 40 位提交 SHA');
  const sha = commit.toLowerCase();
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(15_000)]);
  const response = await fetchPublicHttp(`https://codeload.github.com/${repo}/zip/${sha}`, { signal, redirect: 'error' });
  try {
    if (response.status !== 200) throw new Error(`GitHub 归档下载失败（HTTP ${response.status}）`);
    const archive = await readResponseBytesBounded(response, MAX_ARCHIVE, signal);
    return { archive, source: `github:${repo}@${sha}` };
  } finally {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
  }
}

/** Per-manager, bounded, one-shot previews. Never extract to a discoverable directory
 * or fetch a second copy between review and confirmation. */
export class PackageReviews {
  private readonly pending = new Map<string, { preview: PackagePreview; archive: Uint8Array; target: PackageTarget; timer: NodeJS.Timeout }>();
  private readonly shutdown = new AbortController();

  dispose(): void {
    this.shutdown.abort();
    for (const item of this.pending.values()) clearTimeout(item.timer);
    this.pending.clear();
  }

  async inspect(request: Record<string, unknown>, getTarget: (id: string) => PackageTarget): Promise<PackagePreview> {
    const { archive, source } = await receive(request, this.shutdown.signal);
    this.shutdown.signal.throwIfAborted();
    const { entries, bytes } = readPluginArchive(archive);
    const { manifest, schema } = parsePackageFiles(entries);
    const { id, author, description, version, permissions } = manifest;
    const target = getTarget(id);
    const token = randomBytes(24).toString('hex');
    const preview = {
      id, author, description, version, permissions, token, source, files: entries.size, bytes,
      sha256: digest(archive), expiresAt: Date.now() + TTL, hasConfig: !!schema,
      update: target.revision !== undefined, enabled: target.enabled,
    };
    if (this.pending.size >= 4) this.take(this.pending.keys().next().value!);
    const timer = setTimeout(() => this.pending.delete(token), TTL).unref();
    this.pending.set(token, { preview, archive, target, timer });
    return structuredClone(preview);
  }

  private take(token: string) {
    const item = this.pending.get(token);
    if (!item) throw new Error('请重新预审插件');
    clearTimeout(item.timer);
    this.pending.delete(token);
    return item;
  }

  confirm(request: Record<string, unknown>) {
    const { preview, target, archive } = this.take(typeof request.token === 'string' ? request.token : '');
    if (Date.now() >= preview.expiresAt || request.trustInProcess !== true || request.sha256 !== preview.sha256
      || digest(archive) !== preview.sha256 || !isDeepStrictEqual(request.permissions, preview.permissions)) {
      throw new Error('请重新预审并确认制品、权限及可信进程内运行风险');
    }
    const { entries } = readPluginArchive(archive);
    return { entries, preview, target, ...parsePackageFiles(entries) };
  }
}

/** Same-filesystem publication, keeping the old directory intact until activation
 * succeeds. Discovery ignores the hidden staging root even after an abrupt stop. */
export async function publishPackage(
  pluginsDir: string, id: string, entries: Map<string, Uint8Array>, update: boolean, activate: () => Promise<void>,
): Promise<void> {
  if (assertSafePluginFile(`${id}/index.ts`) !== `${id}/index.ts`) throw new Error('插件目录名无效');
  fs.mkdirSync(pluginsDir, { recursive: true });
  const target = path.join(pluginsDir, id);
  const stage = fs.mkdtempSync(path.join(pluginsDir, '.install-'));
  const next = path.join(stage, 'next');
  const original = path.join(stage, 'original');
  let preserve = false;
  try {
    for (const [name, bytes] of entries) {
      const file = path.resolve(next, name);
      if (!file.startsWith(path.resolve(next) + path.sep)) throw new Error('插件文件路径越界');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    }
    if (update) fs.renameSync(target, original);
    else if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error('插件目录已存在');
    let published = false;
    try {
      fs.renameSync(next, target);
      published = true;
      await activate();
    } catch (error) {
      try {
        if (published) fs.renameSync(target, next);
        if (update) fs.renameSync(original, target);
      } catch (restoreError) {
        preserve = true;
        throw new Error(`插件目录还原失败，请手动检查暂存目录 ${stage}`, { cause: restoreError });
      }
      throw error;
    }
  } finally {
    if (!preserve) {
      try { fs.rmSync(stage, { recursive: true, force: true }); }
      catch { console.warn(`[pluginManager] 请清理插件暂存目录 ${stage}`); }
    }
  }
}
