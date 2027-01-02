// Read-only. No host directory, key, shell, or update execution capability here.
import { createDeadline, raceWithSignal } from '../engine/timeout.ts';
import { versionChannel, type UpdateBuild, type UpdateChannel, type UpdateTarget } from '../shared/update.ts';
import { fetchPublicHttp, readResponseBytesBounded } from './net-guard.ts';

const repo = 'wzken/kenshio';
const api = `https://api.github.com/repos/${repo}`;
const web = `https://github.com/${repo}`;
const MiB = 1024 * 1024;
const validRevision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const validEtag = (value: unknown): value is string => typeof value === 'string' && /^(?:W\/)?"[!#-~]{1,128}"$/.test(value);

interface Transport { signal?: AbortSignal; fetchImpl?: typeof fetch }
interface DiscoveryOptions extends Transport {
  channel: UpdateChannel;
  current: Pick<UpdateBuild, 'version' | 'revision'>;
  etag?: string;
}
export interface DiscoveryResult {
  state: 'current' | 'available' | 'unchanged' | 'diverged' | 'blocked';
  etag?: string;
  target?: Omit<UpdateTarget, 'id'>;
  reason?: string;
}

function assetRedirect(location: string | null): string {
  if (location && location.length <= 8192 && location.startsWith('https://release-assets.githubusercontent.com/')) {
    const url = new URL(location);
    if (url.origin === 'https://release-assets.githubusercontent.com' && !url.username && !url.password && !url.hash
      && /^\/github-production-release-asset\/\d+\/[\w.-]+$/.test(url.pathname)) return url.href;
  }
  throw new Error('更新资源重定向不受信任');
}

// The first URL is always constructed locally. Never follow API/asset URLs in
// provider JSON, nor pass headers, cookies or signed CDN URLs to other hosts.
async function request(url: string, transport: Transport, limit: number, asset = false, etag?: string) {
  const deadline = createDeadline(transport.signal, limit > 4 * MiB ? 120_000 : 12_000, '检查更新');
  const { signal } = deadline;
  try {
    for (let hop = 0; ; hop++) {
      signal.throwIfAborted();
      const headers: Record<string, string> = {
        'User-Agent': 'Kenshio-Updater', 'Accept-Encoding': 'identity',
        Accept: asset ? 'application/octet-stream' : 'application/vnd.github+json',
      };
      if (validEtag(etag)) headers['If-None-Match'] = etag;
      const init = { method: 'GET', credentials: 'omit', redirect: 'manual', referrerPolicy: 'no-referrer', headers, signal } as const;
      const fetcher = transport.fetchImpl ?? fetchPublicHttp;
      const response = await raceWithSignal(fetcher(url, init), signal);
      try {
        if (response.redirected || (response.url && response.url !== url)) throw new Error('更新地址不一致');
        if (asset && hop === 0 && [301, 302, 303, 307, 308].includes(response.status)) {
          url = assetRedirect(response.headers.get('location'));
          continue;
        }
        if (response.status === 304 && validEtag(etag)) return { etag, bytes: null };
        if (response.status !== 200 || !response.body) throw new Error('更新资源不可用');
        const declared = response.headers.get('content-length');
        if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new Error('响应过大');
        const bytes = await raceWithSignal(readResponseBytesBounded(response, limit, signal), signal);
        if (declared !== null && Number(declared) !== bytes.length) throw new Error('响应长度不符');
        const tag = response.headers.get('etag');
        return { etag: validEtag(tag) ? tag : undefined, bytes };
      } finally {
        if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
      }
    }
  } catch {
    // Network errors can contain temporary CDN query signatures. Never relay them.
    throw new Error(signal.aborted ? '更新请求已取消或超时' : '无法安全读取 GitHub 更新资源，请稍后重试');
  } finally {
    deadline.dispose();
  }
}

function json(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('GitHub 更新信息无效');
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('GitHub 更新字段无效');
  return value as Record<string, unknown>;
}

async function detail(route: string, transport: Transport) {
  const { bytes } = await request(api + route, transport, MiB);
  if (!bytes) throw new Error('GitHub 更新信息缺失');
  return object(json(bytes));
}

/** Resolve the tag itself, not target_commitish (often just "main"). */
export async function resolveReleaseRevision(version: string, transport: Transport): Promise<string> {
  if (typeof version !== 'string' || !versionChannel(version)) throw new Error('无效的版本标签');
  const tag = `v${version}`;
  const ref = await detail(`/git/ref/tags/${tag}`, transport);
  if (ref.ref !== `refs/tags/${tag}`) throw new Error('版本标签不匹配');
  let target = object(ref.object);
  if (target.type === 'tag' && validRevision(target.sha)) {
    const annotated = await detail(`/git/tags/${target.sha}`, transport);
    if (annotated.tag !== tag || annotated.sha !== target.sha) throw new Error('附注标签不匹配');
    target = object(annotated.object);
  }
  if (target.type !== 'commit' || !validRevision(target.sha)) throw new Error('版本提交无效');
  return target.sha;
}

/** Read-only transport shared with the separate host process. No arbitrary URLs. */
export async function readReleaseAsset(version: string, name: string, transport: Transport, size?: number): Promise<Buffer> {
  if (typeof version !== 'string' || !versionChannel(version)) throw new Error('无效的版本标签');
  const limit = name === 'kenshio-update.json' ? 2 * MiB : name === 'kenshio-update.json.sig' ? 256
    : name === `Kenshio-v${version}-full.zip` ? size : undefined;
  if (!limit || !Number.isSafeInteger(limit) || limit < 1 || limit > 128 * MiB) throw new Error('更新资产无效');
  const { bytes } = await request(`${web}/releases/download/v${version}/${name}`, transport, limit, true);
  if (!bytes) throw new Error('更新资产缺失');
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// Inputs already passed versionChannel. No locale ordering, lexicographic
// version comparison, or fallback to a moving branch for malformed tags.
function compare(left: string, right: string): number {
  const parts = (version: string) => {
    const [base, suffix] = version.split('-');
    const [label, index] = suffix?.split('.') ?? ['stable'];
    return [...base.split('.').map(Number), ['dev', 'beta', 'rc', 'stable'].indexOf(label), Number(index ?? -1)];
  };
  const a = parts(left);
  const b = parts(right);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function notes(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, 2000).replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, '').trim() : '';
}

async function releases(options: DiscoveryOptions): Promise<DiscoveryResult> {
  const { current, channel } = options;
  const { bytes, etag } = await request(`${api}/releases?per_page=30`, options, 4 * MiB, false, options.etag);
  if (!bytes) return { state: 'unchanged', etag };
  const list = json(bytes);
  if (!Array.isArray(list) || list.length > 30) throw new Error('发布列表无效');
  let version = '';
  let body = '';
  for (const item of list) {
    const release = object(item);
    if (release.draft !== false || typeof release.tag_name !== 'string' || !release.tag_name.startsWith('v')) continue;
    const candidate = release.tag_name.slice(1);
    const kind = versionChannel(candidate);
    if (!kind || kind === 'dev' || (channel === 'stable' && kind !== 'stable') || release.prerelease !== (kind === 'beta')) continue;
    if (!version || compare(candidate, version) > 0) {
      version = candidate;
      body = notes(release.body);
    }
  }
  if (!version || compare(version, current.version) < 0) return { state: 'current', etag };
  const revision = await resolveReleaseRevision(version, options);
  if (version === current.version) {
    return current.revision && current.revision !== revision
      ? { state: 'diverged', reason: '同一版本对应不同提交，已禁止更新' } : { state: 'current', etag };
  }
  return { state: 'available', etag, target: {
    version, revision, channel: versionChannel(version)!, notes: body, url: `${web}/releases/tag/v${version}`,
  } };
}

async function development(options: DiscoveryOptions): Promise<DiscoveryResult> {
  const { current } = options;
  if (!validRevision(current.revision)) return { state: 'blocked', reason: '当前提交未知，不能确认开发版更新方向' };
  const { bytes, etag } = await request(`${api}/commits/main`, options, MiB, false, options.etag);
  if (!bytes) return { state: 'unchanged', etag };
  const head = object(json(bytes));
  const revision = head.sha;
  if (!validRevision(revision)) throw new Error('开发版提交无效');
  if (revision === current.revision) return { state: 'current', etag };
  const runs = await detail(`/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${revision}&per_page=1`, options);
  const run = Array.isArray(runs.workflow_runs) && runs.workflow_runs.length ? object(runs.workflow_runs[0]) : undefined;
  if (!run || run.head_sha !== revision || run.head_branch !== 'main' || run.event !== 'push'
    || run.status !== 'completed' || run.conclusion !== 'success' || run.path !== '.github/workflows/ci.yml'
    || object(run.head_repository).full_name !== repo) {
    // Don't cache a pending CI result by head ETag: the SHA need not change when CI completes.
    return { state: 'blocked', reason: '开发版当前提交未通过 CI，请稍后再查' };
  }
  const diff = await detail(`/compare/${current.revision}...${revision}?per_page=1`, options);
  if (diff.status !== 'ahead' || object(diff.base_commit).sha !== current.revision
    || object(diff.merge_base_commit).sha !== current.revision) {
    return { state: 'diverged', reason: '开发分支不是当前提交的快进更新' };
  }
  const pkg = await detail(`/contents/package.json?ref=${revision}`, options);
  if (pkg.encoding !== 'base64' || typeof pkg.content !== 'string') throw new Error('开发版信息缺失');
  const { version } = object(json(Buffer.from(pkg.content, 'base64')));
  if (typeof version !== 'string' || !versionChannel(version)) throw new Error('开发版版本号无效');
  if (compare(version, current.version) < 0) return { state: 'blocked', reason: '开发版版本号低于当前版本' };
  return { state: 'available', etag, target: {
    channel: 'dev', version, revision, notes: notes(object(head.commit).message), url: `${web}/commit/${revision}`,
  } };
}

export async function discover(options: DiscoveryOptions): Promise<DiscoveryResult> {
  const { current, channel } = options;
  if (!['stable', 'beta', 'dev'].includes(channel) || typeof current.version !== 'string' || !versionChannel(current.version)
    || (current.revision !== null && !validRevision(current.revision))) throw new Error('更新通道或本地版本无效');
  return channel === 'dev' ? development(options) : releases(options);
}
