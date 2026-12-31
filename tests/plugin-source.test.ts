import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync } from 'fflate';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { CONTRACT_VERSION } from '../src/contracts.ts';
import { INSTALL_SOURCE_FILE } from '../src/plugins/webui/plugin-archive.ts';
import { PackageReviews, publishPackage, readInstallSource, type PackagePreview } from '../src/plugins/webui/plugin-install.ts';
import { createPluginSnapshot, restorePluginSnapshot } from '../src/plugins/webui/plugin-utils.ts';
import * as net from '../src/runtime/net-guard.ts';

const id = 'sample-origin';
const repo = 'author/origin';
const commit = 'a'.repeat(40);
const github = { source: 'github', repo, commit };
const installed = () => ({ enabled: false, revision: 'original' });
function zip(extra?: string) {
  return zipSync({
    'plugin.json': Buffer.from(JSON.stringify({ id, version: '1', author: 'Test', description: 'Fixture',
      permissions: [], minCoreVersion: CONTRACT_VERSION })),
    'index.ts': Buffer.from('export function apply() {}'),
    ...(extra ? { [extra]: Buffer.from('forged') } : {}),
  });
}
const upload = (extra?: string) => ({ source: 'zip', base64: Buffer.from(zip(extra)).toString('base64') });
const confirm = ({ token, sha256, permissions }: PackagePreview) => ({ token, sha256, permissions, trustInProcess: true });

function setup() {
  const reviews = new PackageReviews();
  onTestFinished(() => reviews.dispose());
  return reviews;
}

function tempRoot() {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, 'kenshio-source-'));
  onTestFinished(() => {
    if (path.dirname(dir) === root && fs.realpathSync(dir) === dir) fs.rmSync(dir, { recursive: true });
  });
  return dir;
}

afterEach(() => { vi.restoreAllMocks(); });

it('binds reinstall and source changes to an existing exact package ID', async () => {
  const reviews = setup();
  const download = vi.spyOn(net, 'fetchPublicHttp').mockRejectedValue(new Error('unexpected download'));
  for (const partial of [{ targetId: id }, { operation: 'reinstall' }, { targetId: '../x', operation: 'reinstall' },
    { targetId: id, operation: 'other' }, { operation: null, targetId: id }]) {
    await expect(reviews.inspect({ ...github, ...partial }, installed)).rejects.toThrow(/目标插件/);
  }
  expect(download).not.toHaveBeenCalled();
  for (const operation of ['reinstall', 'change-source']) {
    const request = { ...upload(), targetId: id, operation };
    await expect(reviews.inspect({ ...request, targetId: id.toUpperCase() }, installed)).rejects.toThrow(/ID 不一致/);
    await expect(reviews.inspect(request, () => ({ enabled: false }))).rejects.toThrow(/未安装/);
    expect(await reviews.inspect(request, installed)).toMatchObject({ id, update: true, source: 'zip' });
  }
});

it('exposes only a reuse flag, never credentials, and requires a separate one-shot consent', async () => {
  const reviews = setup();
  const saved = { apiKey: 'test-only-value' };
  const target = () => ({ enabled: false, retainedConfig: saved });
  for (const choice of [undefined, false, 'true']) {
    const preview = await reviews.inspect(upload(), target);
    expect(preview).toMatchObject({ reuseConfig: true, update: false });
    expect(JSON.stringify(preview)).not.toMatch(/retainedConfig|apiKey|test-only-value/);
    expect(() => reviews.confirm({ ...confirm(preview), reuseConfig: choice })).toThrow(/保留配置/);
    expect(() => reviews.confirm({ ...confirm(preview), reuseConfig: true })).toThrow(/重新预审/);
  }
  const preview = await reviews.inspect(upload(), target);
  saved.apiKey = 'edited';
  const result = reviews.confirm({ ...confirm(preview), reuseConfig: true });
  expect(result.target.retainedConfig?.apiKey).toBe('test-only-value');
  expect(JSON.parse(Buffer.from(result.entries.get(INSTALL_SOURCE_FILE)!).toString())).toEqual({ id, source: 'zip', sha256: preview.sha256 });
  const fresh = await reviews.inspect(upload(), () => ({ enabled: false }));
  expect(fresh).not.toHaveProperty('reuseConfig');
  expect(() => reviews.confirm({ ...confirm(fresh), reuseConfig: true })).toThrow(/保留配置/);
});

it('publishes the reviewed origin with the code, restores it on failure and on snapshot rollback', async () => {
  const root = tempRoot();
  const plugins = path.join(root, 'plugins');
  const dir = path.join(plugins, id);
  const history = path.join(root, 'history');
  const reviews = setup();
  const initial = await reviews.inspect(upload(), () => ({ enabled: false }));
  const first = reviews.confirm(confirm(initial));
  await publishPackage(plugins, id, first.entries, false, async () => {});
  expect(readInstallSource(dir, id)).toBe('zip');
  const revision = createPluginSnapshot(plugins, history, `${id}/index.ts`);
  const download = vi.spyOn(net, 'fetchPublicHttp').mockImplementation(async () => new Response(zip()));
  const source = `github:${repo}@${commit}`;
  for (const fail of [true, false]) {
    const next = await reviews.inspect({ ...github, targetId: id, operation: 'change-source' }, installed);
    const result = reviews.confirm(confirm(next));
    const publish = publishPackage(plugins, id, result.entries, true, async () => {
      expect(readInstallSource(dir, id)).toBe(source);
      if (fail) throw new Error('activation failed');
    });
    if (fail) await expect(publish).rejects.toThrow('activation failed');
    else await publish;
    expect(readInstallSource(dir, id)).toBe(fail ? 'zip' : source);
  }
  expect(download).toHaveBeenCalledTimes(2);
  restorePluginSnapshot(plugins, history, `${id}/index.ts`, revision);
  expect(readInstallSource(dir, id)).toBe('zip');
});

it('reserves the origin marker in archives and ignores invalid, unrelated or linked records', async () => {
  const reviews = setup();
  for (const name of [INSTALL_SOURCE_FILE, INSTALL_SOURCE_FILE.toUpperCase(), `assets/${INSTALL_SOURCE_FILE}/a`, '.ｋenshio-source.json']) {
    await expect(reviews.inspect(upload(name), installed)).rejects.toThrow(/ZIP/);
  }
  const root = tempRoot();
  const marker = path.join(root, INSTALL_SOURCE_FILE);
  const valid = { id, source: 'zip', sha256: '0'.repeat(64) };
  expect(readInstallSource(root, id)).toBeUndefined();
  for (const data of ['{', ' '.repeat(4096), JSON.stringify({ ...valid, source: 'https://other.invalid' }),
    JSON.stringify({ ...valid, source: 'github:owner/repo@main' }), JSON.stringify({ ...valid, sha256: '' }),
    JSON.stringify({ ...valid, extra: 'no' })]) {
    fs.writeFileSync(marker, data);
    expect(readInstallSource(root, id)).toBeUndefined();
  }
  fs.writeFileSync(marker, JSON.stringify(valid));
  expect(readInstallSource(root, 'other')).toBeUndefined();
  const dir = path.join(root, 'alias');
  fs.mkdirSync(dir);
  fs.symlinkSync(marker, path.join(dir, INSTALL_SOURCE_FILE));
  expect(readInstallSource(dir, id)).toBeUndefined();
  fs.linkSync(marker, path.join(root, 'other-file'));
  expect(readInstallSource(root, id)).toBeUndefined();
});
