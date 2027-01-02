import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discover } from '../src/runtime/update-discovery.ts';
import { createReleaseZip } from '../scripts/build-release.mjs';
import { stage, verifyManifest } from '../scripts/update/source.mjs';

const api = 'https://api.github.com/repos/wzken/kenshio';
const web = 'https://github.com/wzken/kenshio';
const version = '2.10.0';
const revision = 'b'.repeat(40);
const target = { version, revision, channel: 'stable', url: `${web}/releases/tag/v${version}`, notes: '' } as const;
const current = { version: '2.9.0', revision: 'a'.repeat(40) };
const ref = { ref: `refs/tags/v${version}`, object: { type: 'commit', sha: revision } };
const listUrl = `${api}/releases?per_page=30`;
const refUrl = `${api}/git/ref/tags/v${version}`;
const assets = `${web}/releases/download/v${version}`;
const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/123/asset-01?sig=secret';
const release = (v: string) => ({ tag_name: `v${v}`, prerelease: v.includes('-'), draft: false, target_commitish: 'main' });

// Every test uses a closed, in-memory transport; unexpected requests cannot
// escape to the public network even if the URLs in a response are hostile.
function mock(routes: Record<string, unknown>) {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer' });
    const headers = new Headers(init?.headers);
    expect(headers.has('authorization') || headers.has('cookie')).toBe(false);
    if (!Object.hasOwn(routes, url)) throw new Error(`Unexpected URL: ${url}`);
    const value = routes[url];
    if (value instanceof Response) return value;
    if (value instanceof Uint8Array) return new Response(new Uint8Array(value));
    if (typeof value === 'string') return new Response(value);
    return Response.json(value);
  };
  return { fetchImpl, calls };
}

describe('read-only GitHub release discovery', () => {
  it('uses exact tags, numeric ordering, ignores drafts, provider URLs and dev, and peels an annotated tag', async () => {
    const annotated = 'f'.repeat(40);
    const list = [release('2.9.9'), release('3.0.0-rc.1'), release('4.0.0-dev'), { ...release('9.0.0'), draft: true },
      { ...release(version), body: 'fix\u0000\u202e!'.padEnd(3000, '+'), html_url: 'https://x.test/', target_commitish: 'other' }];
    const { fetchImpl, calls } = mock({
      [listUrl]: Response.json(list, { headers: { etag: 'W/"tag-1"' } }),
      [refUrl]: { ...ref, object: { type: 'tag', sha: annotated, url: 'https://x.test/' } },
      [`${api}/git/tags/${annotated}`]: { sha: annotated, tag: `v${version}`, object: ref.object },
    });
    const result = await discover({ channel: 'stable', current, fetchImpl });
    expect(result).toMatchObject({ state: 'available', etag: 'W/"tag-1"', target: { ...target, notes: expect.stringMatching(/^fix!\++$/) } });
    expect(result.target?.notes.length).toBeLessThanOrEqual(2000);
    expect(calls).toEqual([listUrl, refUrl, `${api}/git/tags/${annotated}`]);
  });

  it('accepts stable upgrades on beta; compares prerelease indices and rc numerically', async () => {
    for (const v of [version, `${version}-rc.2`, `${version}-beta.10`]) {
      const tag = `v${v}`;
      const { fetchImpl } = mock({ [listUrl]: [release(`${version}-beta.9`), release(v)],
        [`${api}/git/ref/tags/${tag}`]: { ref: `refs/tags/${tag}`, object: ref.object } });
      const result = await discover({ channel: 'beta', current: { ...current, version: `${version}-beta.8` }, fetchImpl });
      expect(result.target).toMatchObject({ version: v, channel: v === version ? 'stable' : 'beta' });
    }
  });

  it('never offers rollback, and reports a moved tag for the current version', async () => {
    const { fetchImpl } = mock({ [listUrl]: [release('2.6.0'), release('02.9.0'), release('3.0.0/../x')] });
    expect(await discover({ channel: 'stable', current: { version: '2.7.0-dev', revision: null }, fetchImpl })).toEqual({ state: 'current' });
    const same = mock({ [listUrl]: [release(version)], [refUrl]: ref });
    expect((await discover({ channel: 'stable', current: { ...current, version }, ...same })).state).toBe('diverged');
    expect((await discover({ channel: 'stable', current: target, ...same })).state).toBe('current');
  });

  it('sends bounded ETags and accepts only conditional 304 responses', async () => {
    const etag = '"abc"';
    const fetchImpl: typeof fetch = async (_input, init) => {
      expect(new Headers(init?.headers).get('if-none-match')).toBe(etag);
      return new Response(null, { status: 304 });
    };
    expect(await discover({ channel: 'beta', current, etag, fetchImpl })).toEqual({ state: 'unchanged', etag });
    const bad = mock({ [listUrl]: new Response(null, { status: 304 }) });
    await expect(discover({ channel: 'beta', current, etag: 'a\nCookie: no', ...bad })).rejects.toThrow();
  });

  it('rejects API redirects, oversized headers/streams, corrupt JSON and rate limits without leaking response text', async () => {
    for (const response of [Response.redirect(cdn), new Response('[]', { headers: { 'content-length': '999999999' } }),
      new Response(new Uint8Array(4 * 1024 * 1024 + 1)), new Response('secret'), new Response('secret', { status: 403 })]) {
      const { fetchImpl, calls } = mock({ [listUrl]: response });
      await expect(discover({ channel: 'stable', current, fetchImpl })).rejects.toThrow(/^((?!secret).)*$/);
      expect(calls).toEqual([listUrl]);
    }
  });

  it('bounds a non-cooperative fetch and cancels outstanding body reads', async () => {
    vi.useFakeTimers();
    try {
      const stopped = vi.fn();
      for (const fetchImpl of [() => new Promise<Response>(() => {}),
        async () => new Response(new ReadableStream({ cancel: stopped }))]) {
        const pending = expect(discover({ channel: 'stable', current, fetchImpl })).rejects.toThrow(/超时/);
        await vi.advanceTimersByTimeAsync(12_001);
        await pending;
      }
      expect(stopped).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});

describe('development previews', () => {
  const run = { status: 'completed', conclusion: 'success', event: 'push', path: '.github/workflows/ci.yml',
    head_sha: revision, head_branch: 'main', head_repository: { full_name: 'wzken/kenshio' } };
  function dev(changes = {}, status = 'ahead') {
    return mock({
      [`${api}/commits/main`]: Response.json({ sha: revision, commit: { message: 'dev' } }, { headers: { etag: '"sha"' } }),
      [`${api}/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${revision}&per_page=1`]: { workflow_runs: [{ ...run, ...changes }] },
      [`${api}/compare/${current.revision}...${revision}?per_page=1`]: { status, base_commit: { sha: current.revision }, merge_base_commit: { sha: current.revision } },
      [`${api}/contents/package.json?ref=${revision}`]: { encoding: 'base64', content: Buffer.from(JSON.stringify({ version })).toString('base64') },
    });
  }
  it('pins package and CI to one concrete fast-forward commit', async () => {
    expect(await discover({ channel: 'dev', current, ...dev() })).toEqual({ state: 'available', etag: '"sha"',
      target: { channel: 'dev', version, revision, notes: 'dev', url: `${web}/commit/${revision}` } });
    expect((await discover({ channel: 'dev', current, ...dev({}, 'behind') })).state).toBe('diverged');
  });
  it('does not cache pending, failed, unrelated or untrusted workflow runs', async () => {
    for (const changes of [{ head_sha: current.revision }, { status: 'queued' }, { conclusion: 'failure' }, { event: 'pull_request' },
      { path: '.github/workflows/not-ci.yml' }, { head_repository: { full_name: 'other/kenshio' } }]) {
      const result = await discover({ channel: 'dev', current, ...dev(changes) });
      expect(result.state).toBe('blocked');
      expect(result.etag).toBeUndefined();
      expect(result.target).toBeUndefined();
    }
    expect((await discover({ channel: 'dev', current: { ...current, revision: null }, ...dev() })).state).toBe('blocked');
  });
});

const { privateKey, publicKey: key } = generateKeyPairSync('ed25519');
const publicKey = key.export({ type: 'spki', format: 'pem' }).toString();
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const encode = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const signature = (bytes: Buffer) => sign(null, bytes, privateKey).toString('base64');
const temporary: string[] = [];
function candidate() {
  const parent = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kenshio-source-'));
  temporary.push(parent);
  return path.join(parent, 'candidate');
}
afterEach(() => {
  for (const parent of temporary.splice(0)) fs.rmSync(parent, { recursive: true, force: true });
});

function fixture(options: { extra?: string; value?: string; modifyZip?: (bytes: Buffer) => void;
  modifyBuild?: (build: Record<string, unknown>) => void; mismatch?: string } = {}) {
  const names = ['tsconfig.json', 'LICENSE', 'README.md', 'CHANGELOG.md', 'boot.mjs', 'boot-state-machine.mjs',
    'src/kernel.ts', 'src/contracts.ts', 'src/sdk.ts', 'src/ledger/schema.ts', 'public/index.html', 'public/theme.css',
    'public/assets/a.js', 'bundled-plugins/demo.ts', 'config-schemas.json', 'specs/v2-manifest.json', 'scripts/update.mjs',
    'scripts/fetch-bge-m3.mjs', 'scripts/pack-plugins.mjs', 'scripts/official-plugin-files.mjs', 'scripts/lock-hash.mjs',
    'docker/sandbox/runner.py', 'docker/sandbox/matplotlibrc'];
  const entries = names.map(name => ({ path: `kenshio/${name}`, data: Buffer.from(options.value ?? 'example') }));
  entries.push({ path: 'kenshio/package.json', data: encode({ version }) },
    { path: 'kenshio/package-lock.json', data: encode({ version, packages: { '': { version: options.mismatch === 'lock' ? '0.0.0' : version } } }) });
  const files = Object.fromEntries(entries.map(entry => [entry.path.slice('kenshio/'.length), sha(entry.data)]));
  if (options.mismatch === 'hash') files['src/kernel.ts'] = '0'.repeat(64);
  const build = { formatVersion: 1, version, revision, channel: 'stable', distribution: 'archive', ledgerSchema: 10,
    pluginContract: 3, nodeMinimum: '22.18.0', files, bundledFiles: { 'demo.ts': files['bundled-plugins/demo.ts'] } };
  entries.push({ path: 'kenshio/build-info.json', data: encode(options.mismatch === 'build' ? { ...build, ledgerSchema: 9 } : build) });
  if (options.extra) entries.push({ path: options.extra, data: Buffer.from('extra') });
  options.modifyBuild?.(build);
  const zip = createReleaseZip(entries);
  options.modifyZip?.(zip);
  const archive = { name: `Kenshio-v${version}-full.zip`, sha256: sha(zip), bytes: zip.length };
  const manifest = { formatVersion: 1, repository: 'wzken/kenshio', build, archive };
  const raw = encode(manifest);
  const routes: Record<string, unknown> = { [refUrl]: ref, [`${assets}/kenshio-update.json`]: raw,
    [`${assets}/kenshio-update.json.sig`]: `${signature(raw)}\n`, [`${assets}/${archive.name}`]: zip };
  return { routes, zip, archive, raw, manifest };
}

describe('signed host staging', () => {
  it('verifies raw bytes, stores the complete ZIP, retains detached metadata and isolates the project', async () => {
    const { routes, raw, zip, archive, manifest } = fixture();
    const directory = candidate();
    routes[`${assets}/${archive.name}`] = Response.redirect(cdn);
    routes[cdn] = zip;
    const { fetchImpl, calls } = mock(routes);
    const result = await stage({ target, directory, publicKey, fetchImpl });
    expect(result).toEqual({ root: path.join(directory, 'kenshio'), digest: sha(raw), manifest });
    expect(calls.at(-1)).toBe(cdn);
    expect(fs.readFileSync(path.join(directory, archive.name))).toEqual(zip);
    expect(verifyManifest(fs.readFileSync(path.join(directory, 'kenshio-update.json')),
      fs.readFileSync(path.join(directory, 'kenshio-update.json.sig'), 'utf8'), publicKey)).toEqual(manifest);
    expect(fs.readFileSync(path.join(result.root, 'src/kernel.ts'), 'utf8')).toBe('example');
    expect(fs.existsSync(path.join(result.root, 'kenshio-update.json'))).toBe(false);
    await expect(stage({ target, directory, publicKey, fetchImpl })).rejects.toThrow(/已存在/);
  });

  it('requires a trusted public key; authenticates the exact manifest including final newline and image digests', () => {
    const { raw, manifest } = fixture();
    const sig = signature(raw);
    expect(() => verifyManifest(raw.subarray(0, -1), sig, publicKey)).toThrow(/签名/);
    expect(() => verifyManifest(raw, `${sig}!`, publicKey)).toThrow(/签名/);
    expect(() => verifyManifest(raw, sig, privateKey.export({ type: 'pkcs8', format: 'pem' }))).toThrow(/公钥/);
    expect(() => verifyManifest(raw, sig, generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }))).toThrow(/签名/);
    for (const changes of [{ images: { full: 'ghcr.io/wzken/kenshio:latest' } }, { repository: 'other/kenshio' },
      { archive: { ...manifest.archive, name: '../bad.zip' } }, { archive: { ...manifest.archive, bytes: 2 ** 30 } }]) {
      const bytes = encode({ ...manifest, ...changes });
      expect(() => verifyManifest(bytes, signature(bytes), publicKey)).toThrow(/清单/);
    }
  });

  it('refuses missing keys, dev activation and untrusted target URLs before fetching', async () => {
    const directory = candidate();
    const transport = mock({});
    for (const input of [{ publicKey: '' }, { target: { ...target, channel: 'dev' as const } }, { target: { ...target, url: 'https://evil.test/' } }]) {
      await expect(stage({ directory, publicKey, target, fetchImpl: transport.fetchImpl, ...input })).rejects.toThrow();
    }
    expect(transport.calls).toEqual([]);
  });

  it('never stages an unsigned, retagged, mismatched, replaced or truncated package', async () => {
    const { routes, archive, zip } = fixture();
    const different = fixture({ modifyBuild: build => { build.revision = current.revision; } });
    for (const changes of [{ [refUrl]: { ...ref, object: { type: 'commit', sha: current.revision } } },
      { [`${assets}/kenshio-update.json.sig`]: new Response(null, { status: 404 }) }, different.routes,
      { [`${assets}/${archive.name}`]: Buffer.alloc(zip.length) }, { [`${assets}/${archive.name}`]: zip.subarray(0, -1) }]) {
      const directory = candidate();
      await expect(stage({ target, publicKey, directory, ...mock({ ...routes, ...changes }) })).rejects.toThrow();
      expect(fs.readdirSync(path.dirname(directory))).toEqual([]);
    }
  });

  it('rejects untrusted redirects, userinfo, wrong origins, downgrade to HTTP, and CDN redirect chains', async () => {
    const { routes } = fixture();
    for (const url of ['https://github.com/other/repo', 'https://evil.test/', cdn.replace('https:', 'http:'),
      cdn.replace('https://', 'https://user:pass@'), cdn.replace('.com/', '.com.evil.test/'), cdn]) {
      const transport = mock({ ...routes, [`${assets}/kenshio-update.json`]: Response.redirect(url), [cdn]: Response.redirect('https://evil.test/') });
      await expect(stage({ target, publicKey, directory: candidate(), ...transport })).rejects.toThrow(/^((?!secret).)*$/);
      expect(transport.calls).toHaveLength(url === cdn ? 3 : 2);
    }
  });

  it('keeps a persistent identity pin across different candidate paths; rejects a linked pin', async () => {
    const directory = candidate();
    const parent = path.dirname(directory);
    const transport = mock(fixture().routes);
    await stage({ target, publicKey, directory, ...transport });
    await stage({ target, publicKey, directory: `${directory}-again`, ...transport });
    const repack = mock(fixture({ value: 'changed' }).routes);
    await expect(stage({ target, publicKey, directory: `${directory}-other`, ...repack })).rejects.toThrow(/改变/);
    expect(repack.calls).toHaveLength(3);
    const other = candidate();
    const name = `.kenshio-v${version}.pin`;
    fs.linkSync(path.join(parent, name), path.join(path.dirname(other), name));
    await expect(stage({ target, publicKey, directory: other, ...transport })).rejects.toThrow(/不安全/);
  });

  it('rejects noncanonical parents and refuses cancellation before disk changes', async () => {
    const directory = candidate();
    const alias = `${directory}-link`;
    fs.symlinkSync(path.dirname(directory), alias, 'junction');
    const transport = mock(fixture().routes);
    await expect(stage({ target, publicKey, directory: path.join(alias, 'other'), ...transport })).rejects.toThrow();
    await expect(stage({ target, publicKey, directory, signal: AbortSignal.abort(), ...transport })).rejects.toThrow();
    expect(transport.calls).toEqual([]);
  });

  it('rejects unsafe or colliding signed paths without writing outside staging', async () => {
    for (const extra of ['kenshio/../../escape', '/etc/passwd', 'kenshio/src/../x.ts', 'kenshio/src/a\\b.ts', 'kenshio/src/a:b.ts',
      'kenshio/src/NUL.ts', 'kenshio/src/KERNEL.ts', 'kenshio/src/kernel.ts', 'kenshio/node_modules/x', 'kenshio/data/x',
      'kenshio/plugins/ext.ts', 'kenshio/src/kernel.ts/child.ts']) {
      const directory = candidate();
      await expect(stage({ target, publicKey, directory, ...mock(fixture({ extra }).routes) })).rejects.toThrow(/ZIP/);
      expect(fs.readdirSync(path.dirname(directory))).toEqual([]);
    }
  });

  it('validates link attributes, flags, central vs local headers, inflated limits, CRC and complete file hashes', async () => {
    const malformed = [
      (bytes: Buffer, central: number) => bytes.writeUInt32LE(0xa1ff0000, central + 38),
      (bytes: Buffer, central: number) => bytes.writeUInt16LE(8, central + 8),
      (bytes: Buffer) => bytes.writeUInt16LE(1, 6),
      (bytes: Buffer) => bytes.writeUInt8(0x78, 30),
      (bytes: Buffer, central: number) => bytes.writeUInt32LE(0x7fffffff, central + 24),
      (bytes: Buffer) => bytes.writeUInt8(0, 30 + bytes.readUInt16LE(26)),
      (bytes: Buffer) => bytes.writeUInt16LE(10_001, bytes.length - 12),
    ];
    for (const mutate of malformed) {
      const { routes } = fixture({ modifyZip: bytes => { mutate(bytes, bytes.readUInt32LE(bytes.length - 6)); } });
      const directory = candidate();
      await expect(stage({ target, publicKey, directory, ...mock(routes) })).rejects.toThrow(/ZIP/);
      expect(fs.readdirSync(path.dirname(directory))).toEqual([]);
    }
    for (const mismatch of ['hash', 'build', 'lock']) {
      const directory = candidate();
      await expect(stage({ target, publicKey, directory, ...mock(fixture({ mismatch }).routes) })).rejects.toThrow(/摘要|版本/);
      expect(fs.readdirSync(path.dirname(directory))).toEqual([]);
    }
  });

  it('caps actual DEFLATE output even if both headers lie about the expanded length', async () => {
    const directory = candidate();
    const { routes } = fixture({ value: 'x'.repeat(8192), modifyZip(zip) {
      const central = zip.readUInt32LE(zip.length - 6);
      expect(zip.readUInt16LE(8)).toBe(8);
      zip.writeUInt32LE(1024, 22);
      zip.writeUInt32LE(1024, central + 24);
    } });
    await expect(stage({ target, publicKey, directory, ...mock(routes) })).rejects.toMatchObject({ code: 'ERR_BUFFER_TOO_LARGE' });
    expect(fs.readdirSync(path.dirname(directory))).toEqual([]);
  });
});
