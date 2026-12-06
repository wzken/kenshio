import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';

const script = path.resolve('scripts', 'build-release.mjs');
const tempDirs: string[] = [];

function extractZip(zip: Buffer, destination: string): number {
  const root = path.resolve(destination);
  const entries = unzipSync(new Uint8Array(zip));
  let files = 0;
  for (const [entry, content] of Object.entries(entries)) {
    const target = path.resolve(root, entry);
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new Error(`unsafe archive entry: ${entry}`);
    if (entry.endsWith('/')) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    files++;
  }
  return files;
}

function sha256(buffer: Buffer | string): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makeReleaseRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-release-test-'));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'public', 'assets'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'kenshio-test',
    version: '0.1.0',
    engines: { node: '>=22.18.0' },
  }, null, 2));
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"name":"kenshio-test","lockfileVersion":3}\n');
  fs.writeFileSync(path.join(root, 'src', 'kernel.ts'), 'export const kernel = "0.2.0";\n');
  fs.writeFileSync(path.join(root, 'src', 'contracts.ts'), 'export type Ctx = { ok: true };\n');
  fs.writeFileSync(path.join(root, 'public', 'index.html'), '<!doctype html><title>Kenshio</title>\n');
  fs.writeFileSync(path.join(root, 'public', 'theme.css'), ':root { --coss-bg: #fff; }\n');
  fs.writeFileSync(path.join(root, 'public', 'assets', 'app.js'), 'console.log("kenshio");\n');
  return root;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('core release builder', () => {
  it('builds a flat src/+public/ ZIP with a valid sha256/lockHash manifest', () => {
    const root = makeReleaseRoot();
    const outDir = path.join(root, 'dist');
    execFileSync(process.execPath, [
      script,
      '--version', '0.2.0',
      '--repo', 'kenshio/kenshio',
      '--out', outDir,
    ], { cwd: root, stdio: 'pipe' });

    const zipPath = path.join(outDir, '0.2.0', 'kenshio-core-0.2.0.zip');
    const manifestPath = path.join(outDir, '0.2.0', 'release.json');
    const zip = fs.readFileSync(zipPath);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const lockHash = sha256(fs.readFileSync(path.join(root, 'package-lock.json')));

    expect(manifest).toEqual({
      version: '0.2.0',
      sha256: sha256(zip),
      lockHash,
      node: '>=22.18.0',
      zipUrl: 'https://github.com/kenshio/kenshio/releases/download/v0.2.0/kenshio-core-0.2.0.zip',
    });
    expect(fs.readFileSync(path.join(outDir, '0.2.0', 'SHA256SUMS'), 'utf8'))
      .toBe(`${manifest.sha256}  kenshio-core-0.2.0.zip\n`);

    const extracted = path.join(root, 'extracted');
    expect(extractZip(zip, extracted)).toBe(5);
    expect(fs.readFileSync(path.join(extracted, 'src', 'kernel.ts'), 'utf8')).toContain('0.2.0');
    expect(fs.existsSync(path.join(extracted, 'public', 'theme.css'))).toBe(true);
    expect(fs.existsSync(path.join(extracted, 'release.json'))).toBe(false);
    expect(fs.existsSync(path.join(extracted, 'node_modules'))).toBe(false);
  });

  it('runs the UI build before collecting its output', () => {
    const root = makeReleaseRoot();
    const pkgPath = path.join(root, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.scripts = { 'build:ui': 'node build-ui.cjs' };
    fs.writeFileSync(pkgPath, JSON.stringify(pkg));
    fs.writeFileSync(path.join(root, 'build-ui.cjs'), "require('node:fs').writeFileSync('public/theme.css', 'built');\n");
    fs.unlinkSync(path.join(root, 'public', 'theme.css'));

    execFileSync(process.execPath, [script, '--build-ui', '--dry-run'], { cwd: root, stdio: 'pipe' });
    expect(fs.readFileSync(path.join(root, 'public', 'theme.css'), 'utf8')).toBe('built');
  });

  it('rejects unsafe versions and missing required payload files', () => {
    const root = makeReleaseRoot();
    expect(() => execFileSync(process.execPath, [
      script, '--version', '../0.2.0', '--out', path.join(root, 'dist'),
    ], { cwd: root, stdio: 'pipe' })).toThrow();

    fs.rmSync(path.join(root, 'public', 'theme.css'));
    expect(() => execFileSync(process.execPath, [
      script, '--version', '0.2.0', '--out', path.join(root, 'dist'),
    ], { cwd: root, stdio: 'pipe' })).toThrow();
  });
});
