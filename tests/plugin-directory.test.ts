import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTRACT_VERSION, Context } from '../src/contracts.ts';
import * as lifecyclePlugin from '../src/plugins/lifecycle.ts';
import * as pipelinePlugin from '../src/engine/pipeline.ts';
import * as pluginManagerPlugin from '../src/plugins/webui/plugin-manager.ts';
import type { PluginManagerServiceImpl } from '../src/plugins/webui/plugin-manager.ts';
import {
  createPluginSnapshot,
  listPluginSnapshots,
  restorePluginSnapshot,
} from '../src/plugins/webui/plugin-utils.ts';
import { assertSafePluginFile, pluginIdOfSafeFile } from '../src/runtime/plugin-targets.ts';

/**
 * 目录形态插件（`plugins/<id>/index.ts` + 同目录子模块）。
 *
 * 关键验收点是「子模块热重载」：单文件插件的 `?v=nonce` 只 bust 入口模块，
 * Node ESM 会继续返回旧的子模块实例。目录形态通过"复制到缓存目录再导入"解决，
 * 这个测试就是锁死该行为——否则改了子模块等于没改。
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTRACTS = path.join(REPO_ROOT, 'src', 'contracts.ts');

describe('directory-form plugins (plugins/<id>/index.ts + submodules)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup() {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-dirplugin-'));
    fs.mkdirSync(path.join(rootDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'plugins'), { recursive: true });
    // 模拟生产根目录布局：插件里 `../../src/contracts.ts` 必须能解析到根下的 src/
    // （同时链一份 node_modules，让 contracts.ts 自己的依赖也能解析）
    fs.symlinkSync(path.join(REPO_ROOT, 'src'), path.join(rootDir, 'src'), 'dir');
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(rootDir, 'node_modules'), 'dir');
    cleanups.push(() => fs.rmSync(rootDir, { recursive: true, force: true }));

    const ctx = new Context();
    await ctx.plugin(lifecyclePlugin, {
      dataDir: path.join(rootDir, 'data'),
      safeMode: false,
      registerSignalHandlers: false,
    });
    await ctx.plugin(pipelinePlugin, {});
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pluginManagerPlugin, { rootDir, dataDir: path.join(rootDir, 'data') });
    return { ctx, rootDir, pluginsDir: path.join(rootDir, 'plugins') };
  }

  function writeDirPlugin(pluginsDir: string, id: string, marker: string) {
    const dir = path.join(pluginsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    // 子模块：热重载测试就改这里的 marker
    fs.writeFileSync(
      path.join(dir, 'helper.ts'),
      `export const marker = '${marker}';\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'index.ts'),
      [
        `import { Context } from ${JSON.stringify(CONTRACTS)};`,
        `import { marker } from './helper.ts';`,
        `export const name = '${id}';`,
        `export const inject = { required: ['pipeline'] };`,
        `export function apply(ctx: Context) {`,
        `  ctx.pipeline.registerTool({`,
        `    name: '${id.replace(/-/g, '_')}_marker',`,
        `    scope: 'all',`,
        `    description: 'reports the submodule marker',`,
        `    parameters: { type: 'object', properties: {} },`,
        `    async execute() { return marker; },`,
        `  });`,
        `}`,
      ].join('\n'),
      'utf8',
    );
    return dir;
  }

  it('loads a directory plugin and reaches running state', async () => {
    const { ctx, pluginsDir } = await setup();
    writeDirPlugin(pluginsDir, 'ext-dir-demo', 'v1');

    await (ctx.pluginManager as PluginManagerServiceImpl).loadAllUserPlugins();

    const listed = ctx.pluginManager.list();
    expect(listed.map((p) => p.file)).toContain('ext-dir-demo/index.ts');
    expect(listed.find((p) => p.file === 'ext-dir-demo/index.ts')?.status).toBe('running');
    expect(await ctx.pipeline.invokeTool('ext_dir_demo_marker', {})).toBe('v1');
  });

  it('reloads a changed submodule (the entry-module cache-bust alone would miss it)', async () => {
    const { ctx, pluginsDir } = await setup();
    writeDirPlugin(pluginsDir, 'ext-dir-demo', 'v1');
    await (ctx.pluginManager as PluginManagerServiceImpl).loadAllUserPlugins();
    expect(await ctx.pipeline.invokeTool('ext_dir_demo_marker', {})).toBe('v1');

    // 只改子模块，入口文件一字节不动
    fs.writeFileSync(path.join(pluginsDir, 'ext-dir-demo', 'helper.ts'), "export const marker = 'v2';\n", 'utf8');
    await ctx.pluginManager.reload('ext-dir-demo/index.ts');

    expect(await ctx.pipeline.invokeTool('ext_dir_demo_marker', {})).toBe('v2');
  });

  it('rejects simultaneous file and directory owners of a single stable ID', async () => {
    const { ctx, pluginsDir } = await setup();
    writeDirPlugin(pluginsDir, 'ext-dir-demo', 'directory');
    fs.writeFileSync(path.join(pluginsDir, 'ext-dir-demo.ts'), 'export function apply() {}');
    await expect(ctx.pluginManager.loadAllUserPlugins()).rejects.toThrow(/ID 重复/);
    await expect(ctx.pipeline.invokeTool('ext_dir_demo_marker', {})).rejects.toThrow(/not registered/i);
  });

  it('ignores a stale single-file entry after the plugin moved to directory form', async () => {
    const { ctx, pluginsDir } = await setup();
    // 模拟旧的单文件插件加载失败后残留的 managed 条目
    fs.writeFileSync(
      path.join(pluginsDir, 'ext-dir-demo.ts'),
      [
        `export const name = 'ext-dir-demo';`,
        `export const inject = { required: ['pipeline'] };`,
        `export function apply() { throw new Error('stale single-file plugin'); }`,
      ].join('\n'),
      'utf8',
    );
    await (ctx.pluginManager as PluginManagerServiceImpl).loadAllUserPlugins();
    expect(ctx.pluginManager.list().find((p) => p.file === 'ext-dir-demo.ts')?.status).toBe('failed');

    // 旧文件被删除，改为目录形态；新条目加载成功
    fs.rmSync(path.join(pluginsDir, 'ext-dir-demo.ts'));
    writeDirPlugin(pluginsDir, 'ext-dir-demo', 'dir-v1');
    await (ctx.pluginManager as PluginManagerServiceImpl).loadAllUserPlugins();
    expect(await ctx.pipeline.invokeTool('ext_dir_demo_marker', {})).toBe('dir-v1');

    // 控制台按 id 重载时必须命中目录形态，而不是 stale 的 ext-dir-demo.ts
    await ctx.pluginManager.reload('ext-dir-demo');
    expect(await ctx.pipeline.invokeTool('ext_dir_demo_marker', {})).toBe('dir-v1');
    const files = ctx.pluginManager.list().map((p) => p.file);
    expect(files).toContain('ext-dir-demo/index.ts');
    expect(files).not.toContain('ext-dir-demo.ts');
  });

  it('restores working source and tools after an upgraded plugin throws during startup', async () => {
    const { ctx, pluginsDir } = await setup();
    const dir = writeDirPlugin(pluginsDir, 'ext-dir-demo', 'v1');
    const manager = ctx.pluginManager as PluginManagerServiceImpl;
    await manager.loadAllUserPlugins();
    fs.writeFileSync(path.join(dir, 'helper.ts'), "export const marker = 'broken';\n");
    const entryPath = path.join(dir, 'index.ts');
    fs.writeFileSync(entryPath, fs.readFileSync(entryPath, 'utf8').replace('  });\n}', '  });\n  throw new Error("broken upgrade");\n}'));
    await expect(manager.reload('ext-dir-demo')).rejects.toThrow(/restored.*broken upgrade/);
    expect(await ctx.pipeline.invokeTool('ext_dir_demo_marker', {})).toBe('v1');
    expect(fs.readFileSync(path.join(dir, 'helper.ts'), 'utf8')).toContain("'v1'");
    expect(manager.listDetailed().find((entry) => entry.id === 'ext-dir-demo')).toMatchObject({
      status: 'running', error: expect.stringContaining('broken upgrade'),
    });
    await manager.reload('ext-dir-demo');
    expect(manager.listDetailed().find((entry) => entry.id === 'ext-dir-demo')?.error).toBeUndefined();
  });

  it('keeps the same running instance and candidate source when snapshot creation fails', async () => {
    const { ctx, pluginsDir } = await setup();
    const dir = writeDirPlugin(pluginsDir, 'ext-dir-demo', 'v1');
    const manager = ctx.pluginManager as PluginManagerServiceImpl;
    await manager.loadAllUserPlugins();
    const runningTool = ctx.pipeline.listTools().find((entry) => entry.name === 'ext_dir_demo_marker')?.spec;
    const helper = path.join(dir, 'helper.ts');
    const candidate = "export const marker = 'v2';\n";
    fs.writeFileSync(helper, candidate);

    const copy = fs.cpSync;
    const copier = vi.spyOn(fs, 'cpSync').mockImplementation((from, to, options) => {
      if (String(to).includes(`${path.sep}.working${path.sep}`)) throw new Error('Working snapshot disk unavailable');
      copy(from, to, options);
    });
    try {
      await expect(manager.reload('ext-dir-demo')).rejects.toThrow(/snapshot.*disk unavailable/);
    } finally {
      copier.mockRestore();
    }
    expect(manager.listDetailed().find((entry) => entry.id === 'ext-dir-demo')).toMatchObject({
      status: 'running', error: expect.stringContaining('Working snapshot disk unavailable'),
    });
    expect(ctx.pipeline.listTools().find((entry) => entry.name === 'ext_dir_demo_marker')?.spec).toBe(runningTool);
    expect(await ctx.pipeline.invokeTool('ext_dir_demo_marker', {})).toBe('v1');
    expect(fs.readFileSync(helper, 'utf8')).toBe(candidate);
    expect(fs.readdirSync(pluginsDir).some((name) => name.includes('.rollback-partial-'))).toBe(false);

    await manager.reload('ext-dir-demo');
    expect(await ctx.pipeline.invokeTool('ext_dir_demo_marker', {})).toBe('v2');
  });

  it('keeps the failed plugin visible and blocks replacement when teardown skips a cleanup', async () => {
    const { ctx, pluginsDir, rootDir } = await setup();
    const dir = writeDirPlugin(pluginsDir, 'ext-dir-demo', 'v1');
    const indexPath = path.join(dir, 'index.ts');
    const runtimeFile = path.join(rootDir, 'plugin-resource');
    fs.writeFileSync(indexPath, `
      import fs from 'node:fs';
      import { marker } from './helper.ts';
      export const name = 'ext-dir-demo';
      export function apply(ctx) {
        fs.appendFileSync(${JSON.stringify(runtimeFile)}, marker);
        ctx.effect(function* () {
          yield () => fs.unlinkSync(${JSON.stringify(runtimeFile)});
          yield async () => { throw new Error('plugin cleanup fault'); };
        });
      }
    `);
    const manager = ctx.pluginManager as PluginManagerServiceImpl;
    await manager.loadAllUserPlugins();
    expect(fs.readFileSync(runtimeFile, 'utf8')).toBe('v1');
    const ts = await manager.snapshot('ext-dir-demo');
    const helper = path.join(dir, 'helper.ts');
    const candidate = "export const marker = 'v2';\n";
    fs.writeFileSync(helper, candidate);

    await expect(manager.rollback('ext-dir-demo', ts)).rejects.toThrow(/Cannot confirm.*plugin cleanup fault/);
    await expect(manager.reload('ext-dir-demo')).rejects.toThrow(/Cannot confirm.*plugin cleanup fault/);
    await expect(manager.setEnabled('ext-dir-demo', false)).rejects.toThrow(/Cannot confirm.*plugin cleanup fault/);
    expect(manager.listDetailed().find((entry) => entry.id === 'ext-dir-demo')).toMatchObject({
      status: 'failed', enabled: true, error: expect.stringContaining('plugin cleanup fault'),
    });
    expect(fs.readFileSync(runtimeFile, 'utf8')).toBe('v1');
    expect(fs.readFileSync(helper, 'utf8')).toBe(candidate);
    expect(fs.readdirSync(pluginsDir).filter((name) => name.includes('.rollback-'))).toEqual([]);
  });

  it('unloads a directory plugin cleanly and leaves no plugin cache behind on reload', async () => {
    const { ctx, pluginsDir } = await setup();
    writeDirPlugin(pluginsDir, 'ext-dir-demo', 'v1');
    await (ctx.pluginManager as PluginManagerServiceImpl).loadAllUserPlugins();
    await ctx.pluginManager.reload('ext-dir-demo/index.ts');

    // 每次加载只保留最新的一份副本（旧副本被清理）；副本与源插件**同深度**，
    // 这样子模块里的 `../../src/contracts.ts` 才能解析到仓库根。
    const copies = fs.readdirSync(pluginsDir).filter((name) => name.startsWith('.copy-ext-dir-demo-'));
    expect(copies).toHaveLength(1);

    await ctx.pluginManager.setEnabled('ext-dir-demo/index.ts', false);
    expect(ctx.pluginManager.list().find((p) => p.file === 'ext-dir-demo/index.ts')?.status).toBe('disabled');
    await expect(ctx.pipeline.invokeTool('ext_dir_demo_marker', {})).rejects.toThrow(/not registered/i);
  });

  it('resolves ../../src/contracts.ts from a copied submodule (cache must match source depth)', async () => {
    const { ctx, pluginsDir } = await setup();
    // 子模块直接引内核契约：这是目录形态插件的标准写法，副本布局必须支持
    fs.mkdirSync(path.join(pluginsDir, 'ext-dir-kernel'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginsDir, 'ext-dir-kernel', 'helper.ts'),
      "import { CONTRACT_VERSION } from '../../src/contracts.ts';\nexport const contractVersion = CONTRACT_VERSION;\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(pluginsDir, 'ext-dir-kernel', 'index.ts'),
      [
        "import { contractVersion } from './helper.ts';",
        "export const name = 'ext-dir-kernel';",
        "export const inject: string[] = ['pipeline'];",
        'export function apply(ctx: any) {',
        "  ctx.pipeline.registerTool({ name: 'dir_kernel_probe', description: 'probe', parameters: { type: 'object', properties: {} }, async execute() { return String(contractVersion); } });",
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    await (ctx.pluginManager as PluginManagerServiceImpl).loadAllUserPlugins();
    const entry = ctx.pluginManager.list().find((p) => p.file === 'ext-dir-kernel/index.ts');
    expect(entry?.status).toBe('running');
    // 断言的是「副本布局能解析到同一份 contracts.ts」，版本号跟随契约常量而非写死。
    expect(await ctx.pipeline.invokeTool('dir_kernel_probe', {})).toBe(String(CONTRACT_VERSION));
  });

  it('snapshots and rolls back a whole directory plugin', async () => {
    const { rootDir, pluginsDir } = await setup();
    const dir = writeDirPlugin(pluginsDir, 'ext-dir-demo', 'v1');
    const historyDir = path.join(rootDir, 'data', 'plugin-history');

    const ts = createPluginSnapshot(pluginsDir, historyDir, 'ext-dir-demo/index.ts');
    expect(listPluginSnapshots(historyDir, 'ext-dir-demo/index.ts')).toEqual([ts]);

    // 破坏两个文件（入口 + 子模块）后回滚
    fs.writeFileSync(path.join(dir, 'index.ts'), 'export const name = "broken";\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'helper.ts'), "export const marker = 'broken';\n", 'utf8');
    fs.writeFileSync(path.join(dir, 'stray.ts'), 'export const extra = 1;\n', 'utf8');

    const restored = restorePluginSnapshot(pluginsDir, historyDir, 'ext-dir-demo/index.ts', ts);
    expect(restored).toBe(ts);
    expect(fs.readFileSync(path.join(dir, 'helper.ts'), 'utf8')).toContain("'v1'");
    // 快照恢复会清掉快照之后新增的多余文件
    expect(fs.existsSync(path.join(dir, 'stray.ts'))).toBe(false);
  });

  it('restores the original directory and cleans staging when committing a rollback fails', async () => {
    const { rootDir, pluginsDir } = await setup();
    const dir = writeDirPlugin(pluginsDir, 'ext-dir-demo', 'v1');
    const historyDir = path.join(rootDir, 'data', 'plugin-history');
    const ts = createPluginSnapshot(pluginsDir, historyDir, 'ext-dir-demo/index.ts');
    const helper = path.join(dir, 'helper.ts');
    const original = "export const marker = 'v2';\n";
    fs.writeFileSync(helper, original);

    const rename = fs.renameSync;
    const renamer = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).includes('.rollback-partial-')) throw new Error('Rollback rename failed');
      rename(from, to);
    });
    try {
      expect(() => restorePluginSnapshot(pluginsDir, historyDir, 'ext-dir-demo/index.ts', ts)).toThrow('Rollback rename failed');
    } finally {
      renamer.mockRestore();
    }
    expect(fs.readFileSync(helper, 'utf8')).toBe(original);
    expect(fs.readdirSync(pluginsDir).filter((name) => name.includes('.rollback-'))).toEqual([]);
  });

  it('reads plugin.json, enforces minCoreVersion, and surfaces the manifest to the UI', async () => {
    const { ctx, pluginsDir } = await setup();
    writeDirPlugin(pluginsDir, 'ext-dir-demo', 'v1');
    const manifest = { id: 'ext-dir-demo', permissions: [], description: 'demo', version: '1.2.3', minCoreVersion: CONTRACT_VERSION, author: 'tester', repo: 'https://example.com/r' };
    fs.writeFileSync(
      path.join(pluginsDir, 'ext-dir-demo', 'plugin.json'),
      JSON.stringify(manifest),
      'utf8',
    );
    await (ctx.pluginManager as PluginManagerServiceImpl).loadAllUserPlugins();
    await ctx.pluginManager.setEnabled('ext-dir-demo', true);
    const detailed = (ctx.pluginManager as PluginManagerServiceImpl).listDetailed();
    const demo = detailed.find((p) => p.id === 'ext-dir-demo');
    expect(demo?.manifest?.version).toBe('1.2.3');
    expect(demo?.manifest?.author).toBe('tester');
    expect(demo?.status).toBe('running');

    // 声明高于当前契约版本时必须拒绝加载，并给出可读原因
    fs.writeFileSync(
      path.join(pluginsDir, 'ext-dir-demo', 'plugin.json'),
      JSON.stringify({ ...manifest, version: '9.9.9', minCoreVersion: 999 }),
      'utf8',
    );
    await expect(ctx.pluginManager.reload('ext-dir-demo/index.ts')).rejects.toThrow(/契约版本/);
    const after = (ctx.pluginManager as PluginManagerServiceImpl).listDetailed().find((p) => p.id === 'ext-dir-demo');
    expect(after?.status).toBe('running');
    expect(after?.error).toContain('契约版本');
    expect(after?.error).toContain('999');
    expect(after?.manifest?.version).toBe('1.2.3');
    expect(await ctx.pipeline.invokeTool('ext_dir_demo_marker', {})).toBe('v1');
    expect(JSON.parse(fs.readFileSync(path.join(pluginsDir, 'ext-dir-demo', 'plugin.json'), 'utf8')).version).toBe('1.2.3');
  });

  it('uses the last working runtime configuration when a saved config breaks startup', async () => {
    const { ctx, pluginsDir } = await setup();
    const file = 'ext-config-demo.ts';
    fs.writeFileSync(path.join(pluginsDir, file), `
      export const inject = ['pipeline'];
      export const schema = { title: 'Demo', fields: { value: { type: 'string', label: 'Value', default: 'working' } } };
      export function apply(ctx, config) {
        if (config.value === 'invalid') throw new Error('invalid demo config');
        ctx.pipeline.registerTool({ name: 'ext_config_demo_marker', description: 'probe', parameters: { type: 'object' },
          async execute() { return config.value; } });
      }
    `, 'utf8');
    const manager = ctx.pluginManager as PluginManagerServiceImpl;
    await manager.loadAllUserPlugins();

    await expect(manager.savePluginConfig(file, { value: 'invalid' })).resolves.toMatchObject({
      reloaded: false, activationFailed: true, restored: true, diskRestored: true, error: expect.stringContaining('invalid demo config'),
    });
    expect(manager.listDetailed().find((plugin) => plugin.file === file)).toMatchObject({
      status: 'running', error: expect.stringContaining('invalid demo config'), config: { value: 'working' },
    });
    await expect(manager.patchConfigFields(file, { value: 'invalid' }, {})).rejects.toThrow('热重载失败');
    expect(manager.readSavedConfigsForUpdate()).not.toHaveProperty('ext-config-demo');
    expect(await ctx.pipeline.invokeTool('ext_config_demo_marker', {})).toBe('working');
  });

  it('rejects display-name keys without migrating or disclosing credentials; rolls back only the stable ID', async () => {
    const { ctx, pluginsDir, rootDir } = await setup();
    const manager = ctx.pluginManager as PluginManagerServiceImpl;
    const configsPath = path.join(rootDir, 'data', 'plugin-configs.json');
    const legacy = { old: { enabled: true, config: { token: 'original-private-token', limit: 1 } } };
    fs.writeFileSync(configsPath, JSON.stringify(legacy));
    await manager.reloadSavedConfigs();
    fs.writeFileSync(path.join(pluginsDir, 'ext-legacy.ts'), `
      export const name = 'old';
      export const schema = { title: 'Demo', fields: {
        token: { type: 'string', label: 'Token', secret: true }, limit: { type: 'number', label: 'Limit' },
      } };
      export function apply(ctx, config) { if (config.limit === 2) throw new Error('invalid limit: ' + config.token); }
    `);
    await expect(manager.reload('ext-legacy.ts')).rejects.toThrow(/别名/);
    await expect(manager.savePluginConfig('old', { limit: 3 })).rejects.toThrow(/别名/);
    await expect(manager.savePluginConfig('ext-legacy', { limit: 3 })).rejects.toThrow();
    expect(JSON.parse(fs.readFileSync(configsPath, 'utf8'))).toEqual(legacy);
    expect(JSON.stringify(manager.listDetailed())).not.toContain('private-token');
    const current = { 'ext-legacy': legacy.old };
    fs.writeFileSync(configsPath, JSON.stringify(current));
    await manager.reloadSavedConfigs();
    expect(manager.secretKeysForPlugin('old')).toBeUndefined();
    expect(manager.secretKeysForPlugin('ext-legacy')).toEqual(['token']);
    await expect(manager.savePluginConfig('ext-legacy', { obsolete: 'not-allowed' })).rejects.toThrow(/Schema/);
    const result = await manager.savePluginConfig('ext-legacy', { token: 'new-private-token', limit: 2 });
    expect(result).toMatchObject({ activationFailed: true, diskRestored: true, restored: true });
    expect(result.error).not.toContain('private-token');
    expect(JSON.parse(fs.readFileSync(configsPath, 'utf8'))).toEqual(current);
    expect(JSON.stringify(manager.listDetailed())).not.toContain('private-token');
    await manager.savePluginConfig('ext-legacy', { limit: 3 });
    expect(JSON.parse(fs.readFileSync(configsPath, 'utf8'))).toEqual({
      'ext-legacy': { enabled: true, config: { token: 'original-private-token', limit: 3 } },
    });
  });

  it('validates plugin identifiers for both shapes and rejects traversal', () => {
    expect(assertSafePluginFile('ext-demo')).toBe('ext-demo.ts');
    expect(assertSafePluginFile('ext-demo/index.ts')).toBe('ext-demo/index.ts');
    expect(pluginIdOfSafeFile('ext-demo.ts')).toBe('ext-demo');
    expect(pluginIdOfSafeFile('ext-demo/index.ts')).toBe('ext-demo');

    for (const bad of ['../evil', 'a/b/index.ts', '/abs.ts', 'x/other.ts', '.hidden', 'a/../../b']) {
      expect(() => assertSafePluginFile(bad)).toThrow();
    }
  });
});
