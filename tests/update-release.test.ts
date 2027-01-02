import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { officialFiles, officialModules } from '../scripts/official-plugin-files.mjs';
import { extractArchive } from '../scripts/update/download-archive.mjs';
import { verifyManifest } from '../scripts/update/source.mjs';

const revision = 'a'.repeat(40);
const slim = `ghcr.io/wzken/kenshio@sha256:${'b'.repeat(64)}`;
const version = '2.7.0-beta.1';
const tag = `v${version}`;
const workflow = fs.readFileSync('.github/workflows/release.yml', 'utf8');
const base = fs.realpathSync(os.tmpdir());
const temporary: string[] = [];

function fixture() {
  const root = fs.mkdtempSync(path.join(base, 'kenshio-distribution-'));
  temporary.push(root);
  const file = (name: string) => path.join(root, name);
  function put(name: string, data: string | Buffer) {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), data);
  }
  for (const dir of ['src', 'scripts']) fs.cpSync(dir, file(dir), { recursive: true });
  for (const name of ['LICENSE', 'README.md', 'CHANGELOG.md', 'boot.mjs', 'boot-state-machine.mjs', 'tsconfig.json',
    'docker/sandbox/runner.py', 'docker/sandbox/matplotlibrc', 'specs/v2-manifest.json', ...officialFiles.map(f => `plugins/${f}`)]) {
    put(name, fs.readFileSync(name));
  }
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
  pkg.version = lock.version = lock.packages[''].version = version;
  put('package.json', JSON.stringify(pkg));
  put('package-lock.json', JSON.stringify(lock));
  put('scripts/update.mjs', 'export const fixture = true;');
  put('public/index.html', '<script type="module" src="/assets/app.js"></script>');
  put('public/theme.css', 'body {}');
  put('public/assets/app.js', 'console.log("fixture")');
  put('plugins/private.ts', 'throw new Error("must never run")');
  put('plugins/ext-cron/private.ts', 'throw new Error("must never run")');
  put('plugins/.copy-old/index.ts', 'private');
  put('plugins/ext-cron/package.json', 'invalid');
  put('data/admins.json', 'private');
  put('.env', 'private');
  const sourceFiles = fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).map(name => name.split(path.sep).join('/'));
  fs.symlinkSync(path.resolve('node_modules'), file('node_modules'), 'junction');
  const run = (options: Record<string, unknown>, localSandbox = '0') => execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs';
    import { buildDistribution } from './scripts/build-distribution.mjs';
    await buildDistribution(JSON.parse(readFileSync(0, 'utf8')));
  `], { cwd: root, stdio: 'pipe', env: { ...process.env, KENSHIO_LOCAL_SANDBOX: localSandbox },
    input: JSON.stringify({ sourceFiles, revision, tag, slim, ...options }) });
  return { file, put, run };
}

afterEach(() => {
  for (const dir of temporary.splice(0)) {
    expect(path.dirname(fs.realpathSync(dir))).toBe(base);
    expect(path.basename(dir)).toMatch(/^kenshio-distribution-/);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('full distribution', () => {
  it('reproduces bytes, verifies extraction and signs only the exact manifest', () => {
    const { run, file } = fixture();
    run({ out: 'first' });
    run({ out: 'second' }, '1');
    const bytes = fs.readFileSync(file('first/kenshio-update.json'));
    const { build, archive, images } = JSON.parse(bytes.toString());
    expect(build).toMatchObject({ formatVersion: 1, revision, version, channel: 'beta', distribution: 'archive',
      nodeMinimum: '22.18.0', ledgerSchema: 10, pluginContract: 3 });
    expect(images).toEqual({ slim });
    expect(archive.name).toBe(`Kenshio-${tag}-full.zip`);
    const zip = fs.readFileSync(file(`first/${archive.name}`));
    expect(zip.length).toBe(archive.bytes);
    expect(createHash('sha256').update(zip).digest('hex')).toBe(archive.sha256);
    expect(zip.equals(fs.readFileSync(file(`second/${archive.name}`)))).toBe(true);
    expect(bytes.equals(fs.readFileSync(file('second/kenshio-update.json')))).toBe(true);
    expect(Object.keys(build.bundledFiles)).toEqual(officialFiles);
    expect(Object.keys(unzipSync(zip))).toEqual([...Object.keys(build.files), 'build-info.json'].sort().map(f => `kenshio/${f}`));
    expect(Object.keys(build.files).filter(f => /^(?:plugins|data|node_modules)\/|\/private\.ts$|\.env|\.copy-/.test(f))).toEqual([]);
    extractArchive(zip, file('installed'), build, undefined);
    const schemas = JSON.parse(fs.readFileSync(file('installed/config-schemas.json'), 'utf8'));
    for (const name of [...officialModules.keys(), 'webui', 'adapter-onebot', 'local-sandbox']) expect(schemas).toHaveProperty(name);
    expect(schemas.webui.fields.port).not.toHaveProperty('default');
    execFileSync(process.execPath, ['scripts/pack-plugins.mjs'], { cwd: file('installed'), stdio: 'pipe' });
    expect(fs.readdirSync(file(`installed/dist/plugins/${version}`))).toHaveLength(7);
    const signStep = workflow.split('name: Sign the exact manifest bytes')[1].split("<<'JS'\n")[1].split('\n          JS')[0];
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const sign = () => execFileSync(process.execPath, ['--input-type=module', '-e', signStep], {
      cwd: file('first'), stdio: 'pipe', env: { GITHUB_REF_NAME: tag, GITHUB_SHA: revision,
        RELEASE_SIGNING_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() },
    });
    const publicFile = file('first/kenshio-release.pub');
    fs.writeFileSync(publicFile, generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }));
    expect(sign).toThrow(/public key mismatch/);
    expect(fs.existsSync(file('first/kenshio-update.json.sig'))).toBe(false);
    fs.writeFileSync(publicFile, publicKey.export({ format: 'pem', type: 'spki' }));
    sign();
    const signature = Buffer.from(fs.readFileSync(file('first/kenshio-update.json.sig'), 'utf8'), 'base64');
    expect(verifyManifest(bytes, signature.toString('base64'), publicKey.export({ format: 'pem', type: 'spki' }).toString()).build).toEqual(build);
    expect(verify(null, bytes, publicKey, signature)).toBe(true);
    expect(verify(null, bytes.subarray(0, -1), publicKey, signature)).toBe(false);
    fs.appendFileSync(file(`first/${archive.name}`), 'tampered');
    expect(sign).toThrow(/digest mismatch/);
  }, 45_000);

  it('stages a read-only Docker payload without seeding or deleting mixed user mounts', () => {
    const { run, file, put } = fixture();
    run({ docker: true, out: 'image', revision: null });
    const image = JSON.parse(fs.readFileSync(file('image/build-info.json'), 'utf8'));
    expect(image).toMatchObject({ distribution: 'docker', revision: null });
    expect(Object.keys(image.bundledFiles)).toEqual(officialFiles);
    expect(fs.existsSync(file('image/plugins'))).toBe(false);
    if (process.platform === 'win32') return;
    put('image/boot.mjs', 'console.log("boot fixture")');
    fs.mkdirSync(file('image/data'));
    fs.mkdirSync(file('image/plugins'));
    const boot = () => execFileSync('sh', ['docker/entrypoint.sh'], { env: { ...process.env, KENSHIO_APP_DIR: file('image') } });
    boot();
    expect(fs.readdirSync(file('image/plugins'))).toEqual([]);
    for (const name of ['ext-webchat/index.ts', 'user.ts', '.kenshio-write-test']) put(`image/plugins/${name}`, 'user');
    boot();
    for (const name of ['ext-webchat/index.ts', 'user.ts', '.kenshio-write-test']) {
      expect(fs.readFileSync(file(`image/plugins/${name}`), 'utf8')).toBe('user');
    }
  }, 30_000);

  it('rejects mismatched tags, floating images, unbuilt UI and linked official paths', () => {
    const { run, file, put } = fixture();
    expect(() => run({ tag: 'v2.7.0' })).toThrow(/mismatched tag/);
    expect(() => run({ slim: 'ghcr.io/wzken/kenshio:latest' })).toThrow(/digest/);
    put('public/index.html', '<script type="module" src="/src/main.tsx"></script>');
    expect(() => run({})).toThrow(/built WebUI/);
    fs.renameSync(file('plugins/ext-cron'), file('elsewhere'));
    fs.symlinkSync(file('elsewhere'), file('plugins/ext-cron'), 'junction');
    expect(() => run({})).toThrow(/regular distribution file/);
  });

  it('keeps the build context allowlist, tag gates and signing scope explicit', () => {
    const ignore = fs.readFileSync('.dockerignore', 'utf8');
    expect(ignore).toContain('plugins/**');
    expect(ignore.split('\n').filter(line => line.startsWith('!plugins/')).map(line => line.slice(9))).toEqual(officialFiles);
    expect(officialModules.size).toBe(20);
    expect(officialFiles).toHaveLength(46);
    expect(fs.readFileSync('Dockerfile', 'utf8')).not.toMatch(/COPY plugins|plugins-seed/);
    expect(workflow).toContain('uses: ./.github/workflows/ci.yml');
    expect(workflow).toContain('needs: [ci, package]');
    expect(workflow).toContain("github.ref_type == 'tag'");
    expect(workflow).toContain('github.ref_protected');
    expect(workflow).not.toMatch(/branches:|pull_request:|--clobber/);
    expect(workflow.match(/secrets\.KENSHIO_RELEASE_SIGNING_KEY/g)).toHaveLength(1);
    const [build, publish] = workflow.split('  publish:');
    expect(build).toContain('environment: release-images');
    expect(build).not.toMatch(/contents: write|SIGNING_KEY|secrets: inherit/);
    expect(publish).toContain('environment: release\n');
    expect(publish).not.toMatch(/checkout@|packages: write/);
  });
});
