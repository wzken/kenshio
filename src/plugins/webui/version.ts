import fs from 'node:fs';
import path from 'node:path';
import { CONTRACT_VERSION } from '../../contracts.ts';
import { LEDGER_SCHEMA_VERSION } from '../../ledger/schema.ts';
import { versionChannel, type UpdateBuild } from '../../shared/update.ts';

const FALLBACK_VERSION = '0.1.0';

/** 读取源码检出（或镜像内）的 package.json 版本；缺失/损坏时回落到 `0.1.0`。 */
export function readPackageVersion(rootDir: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' && pkg.version.trim()
      ? pkg.version.trim()
      : FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

/** The retired core/current pointer is not an execution path in boot.mjs. */
export const readCurrentVersion = readPackageVersion;

function localFile(base: string, relative: string, limit: number) {
  const file = path.join(base, relative);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > limit || fs.realpathSync(file) !== file) throw new Error('无法核实构建标识');
  return fs.readFileSync(file, 'utf8').trim();
}

/** Display-only: never execute Git in the kernel, follow a worktree pointer
 * outside the project, or use this hint as proof of local file integrity. */
function sourceRevision(root: string): string | null {
  try {
    const head = localFile(root, '.git/HEAD', 512);
    const name = /^ref: (refs\/heads\/[\w./-]+)$/u.exec(head)?.[1];
    if (name && name.split('/').some(part => !part || part.startsWith('.'))) return null;
    const id = name ? localFile(root, `.git/${name}`, 128) : head;
    return /^[a-f0-9]{40}$/u.test(id) ? id : null;
  } catch { return null; }
}

export function readUpdateBuild(rootDir: string): UpdateBuild {
  const version = readPackageVersion(rootDir);
  const channel = versionChannel(version);
  const fallback: UpdateBuild = { version, revision: null, channel: channel ?? 'dev', ledgerSchema: LEDGER_SCHEMA_VERSION,
    pluginContract: CONTRACT_VERSION, distribution: 'unknown' };
  if (!channel) return fallback;
  try {
    const root = fs.realpathSync(rootDir);
    if (!fs.lstatSync(path.join(root, 'build-info.json'), { throwIfNoEntry: false })) {
      const revision = sourceRevision(root);
      return revision ? { ...fallback, revision, distribution: 'source' } : fallback;
    }
    const info = JSON.parse(localFile(root, 'build-info.json', 512 * 1024));
    if (info?.formatVersion !== 1 || info.version !== version || info.channel !== channel
      || info.ledgerSchema !== LEDGER_SCHEMA_VERSION || info.pluginContract !== CONTRACT_VERSION
      || !['docker', 'archive'].includes(info.distribution)
      || !(info.distribution === 'docker' && info.revision === null) && !(typeof info.revision === 'string'
        && /^[a-f0-9]{40}$/u.test(info.revision) && !/^0+$/u.test(info.revision))) return fallback;
    return { ...fallback, revision: info.revision, distribution: info.distribution };
  } catch { return fallback; }
}
