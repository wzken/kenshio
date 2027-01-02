import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, CONTRACT_VERSION } from '../src/contracts.ts';
import * as manager from '../src/plugins/webui/plugin-manager.ts';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

function fixture() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-bundled-'));
  cleanup.push(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const dataDir = path.join(rootDir, 'data');
  const write = (file: string, body: string) => {
    const target = path.join(rootDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
    return target;
  };
  const start = async () => {
    const ctx = new Context();
    cleanup.push(() => ctx.fiber.dispose());
    await ctx.plugin(manager, { rootDir, dataDir });
    return { ctx, service: ctx.pluginManager };
  };
  return { rootDir, dataDir, start, write };
}

function upload(id: string) {
  const manifest = { id, version: '1', minCoreVersion: CONTRACT_VERSION, permissions: [], author: 'Test', description: 'Fixture' };
  const archive = zipSync({
    'plugin.json': Buffer.from(JSON.stringify(manifest)),
    'index.ts': Buffer.from('export function apply() {}'),
  });
  return { source: 'zip', base64: Buffer.from(archive).toString('base64') };
}

describe('read-only release modules', () => {
  it('isolates sibling imports and directory graphs from old mounts, reporting ignored code without executing it', async () => {
    const { rootDir, start, write } = fixture();
    const marker = path.join(rootDir, 'unexpected');
    const old = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'loaded'); export function apply() {}`;
    const user = write('plugins/ext-workspace.ts', old);
    write('plugins/ext-sandbox/index.ts', old);
    write('plugins/EXT-CRON.ts', old);
    write('plugins/suite-agent/index.ts', old);
    write('plugins/other.ts', `export function apply(ctx) { ctx.provide('otherValue', 42) }`);
    write('bundled-plugins/ext-workspace.ts', `export const value = 'safe'; export function apply() {}`);
    write('bundled-plugins/ext-sandbox.ts', `import { value } from './ext-workspace.ts';
      export function apply(ctx) { ctx.provide('sibling', value); ctx.provide('copyUrl', import.meta.url) }`);
    write('bundled-plugins/ext-cron/index.ts', `import { value } from './helper.ts';
      export function apply(ctx) { ctx.provide('nested', value) }`);
    write('bundled-plugins/ext-cron/helper.ts', `export const value = 1`);
    write('data/plugin-configs.json', JSON.stringify({ 'ext-workspace': { enabled: false } }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctx, service } = await start();
    await service.loadAllUserPlugins();
    expect(service.list()).toHaveLength(4);
    expect(service.listDetailed().find(item => item.id === 'ext-workspace')).toMatchObject({
      status: 'disabled', enabled: false, isCore: false, lifecycle: { kind: 'bundled', canClearData: false },
      error: expect.stringContaining('plugins/ext-workspace.ts'),
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('plugins/suite-agent/index.ts'));
    expect(ctx.get('sibling')).toBe('safe');
    expect(ctx.get('copyUrl')).toContain('/plugins/.copy-');
    expect(ctx.get('nested')).toBe(1);
    expect(ctx.get('otherValue')).toBe(42);
    await expect(service.reload('ext-sandbox/index.ts')).rejects.toThrow('冲突');
    await expect(service.setEnabled('EXT-CRON', true)).rejects.toThrow('冲突');
    await expect(service.reload('suite-agent')).rejects.toThrow('冲突');
    write('bundled-plugins/ext-workspace.ts', `export const value = 'new'; export function apply() {}`);
    write('bundled-plugins/ext-cron/helper.ts', `export const value = 2`);
    await service.reload('ext-sandbox.ts');
    await service.reload('ext-cron');
    expect(ctx.get('sibling')).toBe('new');
    expect(ctx.get('nested')).toBe(2);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(user, 'utf8')).toBe(old);
    await ctx.fiber.dispose();
    expect(fs.readdirSync(path.join(rootDir, 'plugins')).filter(name => name.startsWith('.copy-'))).toEqual([]);
  });

  it('preserves the old source and history across config failure, disable and restart; code operations are refused', async () => {
    const { dataDir, start, write } = fixture();
    const old = `export function apply(ctx) { ctx.provide('origin', 'user') }`;
    const mounted = write('plugins/demo.ts', old);
    const legacy = await start();
    await legacy.service.loadAllUserPlugins();
    expect(legacy.ctx.get('origin')).toBe('user');
    const revision = await legacy.service.snapshot('demo');
    await legacy.ctx.fiber.dispose();
    const working = path.join(dataDir, 'plugin-history', '.working', 'demo');
    const before = fs.readdirSync(working);
    const source = `export const schema = { title: 'Demo', fields: { value: { type: 'number', label: 'Value', default: 1 } } };
      export function apply(ctx, config) {
        if (config.value === 3) throw new Error('bad config');
        ctx.provide('origin', config.value);
      }`;
    const official = write('bundled-plugins/demo.ts', source);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { ctx, service } = await start();
    await service.loadAllUserPlugins();
    expect(ctx.get('origin')).toBe(1);
    expect(service.listSnapshots('demo')).toEqual([]);
    await expect(service.snapshot('demo.ts')).rejects.toThrow('官方');
    await expect(service.rollback('demo', revision)).rejects.toThrow('官方');
    await expect(service.previewRemoval('demo')).rejects.toThrow('官方');
    await expect(service.removePlugin('demo', {})).rejects.toThrow('官方');
    await service.patchConfigFields('demo', { value: 2 }, {});
    expect(ctx.get('origin')).toBe(2);
    await expect(service.savePluginConfig('demo', { value: 3 })).resolves.toMatchObject({
      activationFailed: true, restored: true, diskRestored: true,
    });
    expect(ctx.get('origin')).toBe(2);
    await service.setEnabled('demo', false);
    await expect(service.rollback('demo.ts')).rejects.toThrow('官方');
    await service.savePluginConfig('demo', { value: 3 });
    await expect(service.setEnabled('demo', true)).rejects.toThrow('bad config');
    expect(ctx.get('origin')).toBeUndefined();
    await service.savePluginConfig('demo', { value: 2 });
    await ctx.fiber.dispose();
    const restart = await start();
    await restart.service.loadAllUserPlugins();
    expect(restart.service.list()[0]).toMatchObject({ status: 'disabled', enabled: false });
    await restart.service.setEnabled('demo', true);
    expect(restart.ctx.get('origin')).toBe(2);
    expect(fs.readdirSync(working)).toEqual(before);
    expect(fs.readFileSync(path.join(dataDir, 'plugin-history', 'demo', `${revision}.ts`), 'utf8')).toBe(old);
    expect(fs.readFileSync(mounted, 'utf8')).toBe(old);
    expect(fs.readFileSync(official, 'utf8')).toBe(source);
  });

  it('reserves IDs before activation, at confirmation and against exported aliases', async () => {
    const { rootDir, start, write } = fixture();
    write('bundled-plugins/ext-qq-sense/index.ts', 'export function apply() {}');
    const { service } = await start();
    for (const id of ['ext-qq-sense', 'EXT-QQ-SENSE', 'suite-qq']) {
      await expect(service.inspectPackage(upload(id))).rejects.toThrow('官方');
    }
    const { token, permissions, sha256 } = await service.inspectPackage(upload('late'));
    write('bundled-plugins/late.ts', 'export function apply() {}');
    await expect(service.installPackage({ token, permissions, sha256, trustInProcess: true })).rejects.toThrow('官方');
    expect(fs.existsSync(path.join(rootDir, 'plugins'))).toBe(false);
    await service.loadAllUserPlugins();
    expect(service.list().every(item => item.status === 'running')).toBe(true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    write('plugins/alias.ts', `export const name = 'EXT-QQ-SENSE'; export function apply() {}`);
    await expect(service.reload('alias')).rejects.toThrow('官方');
    expect(service.listDetailed().find(item => item.id === 'alias')).toMatchObject({ status: 'failed' });
  });

  it('rejects a writable root pointing at the release instead of placing copies there', async () => {
    const { rootDir, start, write } = fixture();
    write('bundled-plugins/demo.ts', 'export function apply() {}');
    const bundled = path.join(rootDir, 'bundled-plugins');
    fs.symlinkSync(bundled, path.join(rootDir, 'plugins'), 'junction');
    await expect(start()).rejects.toThrow('独立');
    expect(fs.readdirSync(bundled)).toEqual(['demo.ts']);
  });

  it('fails closed on a damaged release directory rather than running a mounted namesake', async () => {
    const { start, write } = fixture();
    write('bundled-plugins/demo/helper.ts', 'export const value = 1');
    write('plugins/demo.ts', 'export function apply() {}');
    await expect(start()).rejects.toThrow('官方插件缺少有效入口');
  });
});
