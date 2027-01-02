// External host only. The running application imports update-discovery, never
// this module. Neither a release body nor the Bot supplies a URL, key or path.
import { createPublicKey, verify } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readReleaseAsset, resolveReleaseRevision } from '../../src/runtime/update-discovery.ts';
import { versionChannel } from '../../src/shared/update.ts';
import { extractArchive, readJson, sha256 } from './download-archive.mjs';
import { checkSpace, directory as inspectDirectory, readChunks, record, stat } from './inspect-files.mjs';

export { discover } from '../../src/runtime/update-discovery.ts';

const MANIFEST = 'kenshio-update.json';
const SIGNATURE = `${MANIFEST}.sig`;
const repo = 'wzken/kenshio';
const MiB = 1024 * 1024;
const revisionOk = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const hashOk = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const releaseOk = ({ version, revision, channel }) => typeof version === 'string' && revisionOk(revision)
  && (channel === 'stable' || channel === 'beta') && versionChannel(version) === channel;
const hashes = files => record(files) && Object.keys(files).length > 0 && Object.keys(files).length <= 10_000
  && Object.entries(files).every(([key, value]) => key.length <= 512 && !key.includes('\\')
    && key.split('/').every(part => part && !part.startsWith('.') && !part.includes(':')) && hashOk(value));

function trustedKey(pem) {
  if (typeof pem === 'string' && pem.length <= 1024
    && /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----$/.test(pem.trim())) {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType === 'ed25519') return key;
  }
  throw new Error('请在宿主配置受信的 Ed25519 发布公钥');
}

/** Verify the exact bytes (including whitespace/newline) before parsing JSON. */
export function verifyManifest(raw, signature, publicKey) {
  const key = trustedKey(publicKey);
  const text = typeof signature === 'string' && signature.length <= 256 ? signature.trim() : '';
  const bytes = Buffer.from(text, 'base64');
  if (!(raw instanceof Uint8Array) || raw.length > 2 * MiB || bytes.length !== 64 || bytes.toString('base64') !== text
    || !verify(null, raw, key, bytes)) throw new Error('更新清单签名无效');
  const manifest = readJson(raw);
  const { build, archive, images } = manifest ?? {};
  if (manifest?.formatVersion !== 1 || manifest.repository !== repo || !record(build) || !releaseOk(build)
    || build.formatVersion !== 1 || build.distribution !== 'archive' || !Number.isSafeInteger(build.ledgerSchema)
    || build.ledgerSchema < 1 || !Number.isSafeInteger(build.pluginContract) || build.pluginContract < 1
    || typeof build.nodeMinimum !== 'string' || versionChannel(build.nodeMinimum) !== 'stable'
    || !hashes(build.files) || !hashes(build.bundledFiles) || !record(archive)
    || archive.name !== `Kenshio-v${build.version}-full.zip` || !hashOk(archive.sha256)
    || !Number.isSafeInteger(archive.bytes) || archive.bytes <= 0 || archive.bytes > 128 * MiB
    || (images !== undefined && (!record(images) || Object.entries(images).some(([name, image]) =>
      !['slim', 'full'].includes(name) || typeof image !== 'string' || !/^ghcr\.io\/wzken\/kenshio@sha256:[a-f0-9]{64}$/.test(image))))) {
    throw new Error('更新清单格式、来源或资产无效');
  }
  return manifest;
}

// A host-owned pin survives deletion of individual candidates. A concurrent
// first writer can win, but a second writer can never replace its identity.
function pin(parent, manifest, commit) {
  const { version, revision } = manifest.build;
  const file = path.join(parent, `.kenshio-v${version}.pin`);
  const expected = `${revision} ${manifest.archive.sha256}\n`;
  if (commit) {
    try {
      writeFileSync(file, expected, { flag: 'wx', mode: 0o600, flush: true });
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const entry = stat(file);
  if (!entry && !commit) return;
  if (!entry?.isFile() || entry.nlink !== 1n || entry.size !== BigInt(expected.length)) throw new Error('本地版本记录不安全');
  let content = '';
  readChunks(file, entry, bytes => { content += bytes.toString('utf8'); });
  if (content !== expected) throw new Error('同一版本的提交或安装包已改变');
}

function checkDirectory(pathname, expected) {
  const entry = inspectDirectory(pathname);
  if (entry.dev !== expected.dev || entry.ino !== expected.ino) throw new Error('候选目录已变更');
}

/** Caller has just matched the requested identity to a fresh available result.
 * directory is a NEW direct child of the persistent, host-private state dir.
 * @param {{target: Pick<import('../../src/shared/update.ts').UpdateTarget, 'version'|'revision'|'url'|'channel'>,
 *   publicKey: string, directory: string, signal?: AbortSignal, fetchImpl?: typeof fetch}} options
 */
export async function stage({ target, publicKey, directory, signal, fetchImpl }) {
  trustedKey(publicKey);
  if (!record(target) || !releaseOk(target)) throw new Error('仅可暂存正式版或测试版');
  const { version, revision, channel } = target;
  if (target.url !== `https://github.com/${repo}/releases/tag/v${version}`) throw new Error('非官方发布地址');
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory) throw new Error('候选路径无效');
  const parent = path.dirname(directory);
  const before = inspectDirectory(parent);
  if (stat(directory)) throw new Error('候选目录已存在');

  const transport = { signal, fetchImpl };
  if (await resolveReleaseRevision(version, transport) !== revision) throw new Error('发布标签已移动，请重新检查');
  const raw = await readReleaseAsset(version, MANIFEST, transport);
  const signature = await readReleaseAsset(version, SIGNATURE, transport);
  const manifest = verifyManifest(raw, signature.toString('utf8'), publicKey);
  const { build, archive } = manifest;
  if (build.version !== version || build.revision !== revision || build.channel !== channel) {
    throw new Error('签名清单与所选版本或提交不一致');
  }
  checkDirectory(parent, before);
  pin(parent, manifest, false);
  checkSpace(parent, BigInt(archive.bytes + 256 * MiB));
  const zip = await readReleaseAsset(version, archive.name, transport, archive.bytes);
  if (zip.length !== archive.bytes || sha256(zip) !== archive.sha256) throw new Error('完整包大小或 SHA-256 不匹配');

  signal?.throwIfAborted();
  checkDirectory(parent, before);
  mkdirSync(directory, { mode: 0o700 });
  const created = inspectDirectory(directory);
  const root = path.join(directory, 'kenshio');
  try {
    for (const [name, data] of [[MANIFEST, raw], [SIGNATURE, signature], [archive.name, zip]]) {
      writeFileSync(path.join(directory, name), data, { flag: 'wx', mode: 0o600 });
    }
    extractArchive(zip, root, build, signal);
    pin(parent, manifest, true);
    return { manifest, digest: sha256(raw), root };
  } catch (error) {
    checkDirectory(directory, created);
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
