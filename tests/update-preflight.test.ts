import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LEDGER_DDL } from '../src/ledger/schema.ts';
import { contents, walk } from '../scripts/update/inspect-files.mjs';
import { preflight } from '../scripts/update/preflight.mjs';

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const canary = 'throw new Error("preflight must not run this module");';
const secret = 'SECRET-never-echo';
const roots: string[] = [];
afterEach(() => {
  for (const tmp of roots.splice(0)) {
    if (path.dirname(tmp) !== os.tmpdir() || !path.basename(tmp).startsWith('kenshio-preflight-')) throw new Error();
    fs.rmSync(tmp, { recursive: true });
  }
});

function put(dir: string, name: string, data: unknown) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  return hash(fs.readFileSync(file));
}

function release(dir: string, candidate: boolean) {
  const version = candidate ? '2.7.1' : '2.7.0';
  const files: Record<string, string> = {};
  const schema = { title: '测试', fields: { token: { type: 'string', label: '令牌', secret: true } } };
  const schemas = { 'ext-example': schema, 'memory-system': null, 'storage-sqlite': null };
  const bundledFiles = { 'ext-example.ts': hash(canary) };
  for (const [name, value] of Object.entries({
    'package.json': { name: 'kenshio', version, engines: { node: '>=22.18.0' } },
    'package-lock.json': { version, packages: { '': { version } } },
    'src/kernel.ts': canary, 'public/index.html': 'test', 'bundled-plugins/ext-example.ts': canary,
    'config-schemas.json': schemas,
  })) files[name] = put(dir, name, value);
  const build = { formatVersion: 1, version, revision: (candidate ? 'b' : 'a').repeat(40), channel: 'stable',
    ledgerSchema: 10, pluginContract: 3, nodeMinimum: '22.18.0', distribution: 'archive', bundledFiles, files };
  put(dir, 'build-info.json', build);
  return build;
}

function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-preflight-'));
  roots.push(tmp);
  const root = path.join(tmp, 'old');
  const stageDir = path.join(tmp, 'private');
  const candidateRoot = path.join(stageDir, 'candidate');
  const dataDir = path.join(root, 'data');
  const pluginsDir = path.join(root, 'plugins');
  for (const dir of [dataDir, pluginsDir, stageDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const current = release(root, false);
  const build = release(candidateRoot, true);
  const dbFile = path.join(dataDir, 'memory.db');
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(`PRAGMA journal_mode=WAL; BEGIN;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE plugin_cache (owner TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL,
        expires_at INTEGER, PRIMARY KEY (owner,key));
      CREATE INDEX idx_plugin_cache_expires ON plugin_cache(expires_at);`);
    for (const ddl of LEDGER_DDL) db.exec(ddl);
    db.exec("INSERT INTO ledger_meta VALUES ('schema_version','10',1); COMMIT");
  } finally { db.close(); }
  return { root, dataDir, pluginsDir, candidateRoot, build, current, stageDir, dbFile };
}

function snapshot(folder: string): unknown {
  return fs.readdirSync(folder).sort().map(name => {
    const file = path.join(folder, name);
    const info = fs.lstatSync(file, { bigint: true });
    return [name, info.ino, info.mtimeNs, info.ctimeNs, info.isDirectory() ? snapshot(file) : hash(fs.readFileSync(file))];
  });
}

async function rejects(opts: Parameters<typeof preflight>[0], reason: RegExp) {
  const result = await preflight(opts);
  expect(result.ok).toBe(false);
  expect(result.issues.join(' ')).toMatch(reason);
  expect(JSON.stringify(result)).not.toMatch(/SECRET-never-echo|kenshio-preflight-|SQLITE_|ENOENT/);
}

describe('独立宿主更新只读预检', () => {
  it('在两个阶段复核发行文件和用户包声明，不加载入口、不改源码、配置或 WAL 模式原库', async () => {
    const f = fixture();
    put(f.dataDir, 'plugin-configs.json', { 'ext-example': { config: { token: secret } } });
    put(f.pluginsDir, 'local/plugin.json', { id: 'local', version: '1', author: 't', permissions: [], description: 'd', minCoreVersion: 3 });
    put(f.pluginsDir, 'local/index.ts', canary);
    fs.mkdirSync(path.join(f.root, 'update-control'), { mode: 0o700 });
    put(f.root, '.env', secret);
    const before = snapshot(f.root);
    const staged = snapshot(f.candidateRoot);
    for (const phase of ['initial', 'stopped']) expect(await preflight({ ...f, phase })).toEqual({ ok: true, issues: [] });
    expect(snapshot(f.root)).toEqual(before);
    expect(snapshot(f.candidateRoot)).toEqual(staged);
    expect(fs.readdirSync(f.stageDir)).toEqual(['candidate']);
    expect((await preflight({ ...f, stageDir: undefined })).ok).toBe(true);
  });

  it('只在宿主回调列出已启用及仍运行的用户包，不以缺省配置、空权限或磁盘停用误判', async () => {
    const f = fixture();
    for (const id of ['enabled', 'configured', 'absent', 'disabled', 'still-live']) {
      put(f.pluginsDir, `${id}/plugin.json`, { id, version: '1', author: secret, description: secret, permissions: [], minCoreVersion: 3 });
      put(f.pluginsDir, `${id}/index.ts`, canary);
    }
    put(f.dataDir, 'plugin-configs.json', { enabled: { enabled: true }, configured: {}, disabled: { enabled: false }, 'still-live': { enabled: false } });
    const before = snapshot(f.root);
    for (const phase of ['initial', 'stopped']) {
      const onUserPlugins = vi.fn();
      const report = await preflight({ ...f, phase, onUserPlugins, runningPlugins: ['storage-sqlite', 'ext-example', 'still-live', 'removed', 'enabled'] });
      expect(report).toEqual({ ok: true, issues: [], unverifiedUsers: 4 });
      expect(onUserPlugins).toHaveBeenCalledWith(['configured', 'enabled', 'removed', 'still-live']);
    }
    await rejects({ ...f, runningPlugins: ['../SECRET-never-echo'] }, /插件/);
    expect(snapshot(f.root)).toEqual(before);
  });

  it.each([
    ["UPDATE ledger_meta SET value='9' WHERE key='schema_version'", /9 → 10/],
    ['DROP TRIGGER trg_atoms_no_delete', /账本.*结构/],
    ['DROP TABLE ledger_meta', /账本.*结构/],
    ["INSERT INTO meta VALUES ('schema_ver:ext-cron','1')", /工具数据表/],
    ["INSERT INTO meta VALUES ('schema_ver:ext-cron-intents','1')", /工具数据表/],
    ['CREATE TABLE ext_research_calls (id INTEGER)', /工具数据表/],
  ] as const)('拒绝账本或工具库不兼容，保持原件：%s', async (sql, issue) => {
    const f = fixture();
    const db = new DatabaseSync(f.dbFile);
    try { db.exec(sql); } finally { db.close(); }
    const before = snapshot(f.root);
    await rejects(f, issue);
    expect(snapshot(f.root)).toEqual(before);
  });

  it('只在宿主私有目录还原 WAL 已提交视图，成功和拒绝均清理且不触碰原件', async () => {
    const f = fixture();
    const live = new DatabaseSync(f.dbFile);
    try {
      live.exec("INSERT INTO meta VALUES ('sample','v')");
      const before = snapshot(f.root);
      expect(await preflight(f)).toEqual({ ok: true, issues: [] });
      expect(snapshot(f.root)).toEqual(before);
      live.exec("UPDATE ledger_meta SET value='9' WHERE key='schema_version'");
      const changed = snapshot(f.root);
      await rejects(f, /9 → 10/);
      await rejects({ ...f, stageDir: undefined }, /暂存/);
      expect(snapshot(f.root)).toEqual(changed);
      expect(fs.readdirSync(f.stageDir)).toEqual(['candidate']);
    } finally { live.close(); }
  });

  it('不把 SQLite 会忽略的损坏 WAL 当成正常的旧主库', async () => {
    const f = fixture();
    fs.writeFileSync(`${f.dbFile}-wal`, Buffer.alloc(200));
    const before = snapshot(f.root);
    await rejects(f, /WAL/);
    expect(snapshot(f.root)).toEqual(before);
    expect(fs.readdirSync(f.stageDir)).toEqual(['candidate']);
  });

  it('复制期间出现新的提交则拒绝，不能用过时副本通过预检', async () => {
    const f = fixture();
    const live = new DatabaseSync(f.dbFile);
    live.exec("INSERT INTO meta VALUES ('sample','v')");
    const open = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (flags === 'wx' && String(file).endsWith('-wal')) live.exec("UPDATE meta SET value='new'");
      return open(file, flags, mode);
    });
    try {
      await rejects(f, /检查期间变化/);
      expect(fs.readdirSync(f.stageDir)).toEqual(['candidate']);
    } finally {
      spy.mockRestore();
      live.close();
    }
  });

  it('不信任候选或安装目录自报版本，检查 Node、SDK、账本和剩余空间', async () => {
    const f = fixture();
    await rejects({ ...f, requiredBytes: Number.MAX_SAFE_INTEGER }, /空间不足/);
    await rejects({ ...f, current: undefined }, /版本/);
    await rejects({ ...f, build: { ...f.build, nodeMinimum: '999.0.0' } }, /Node/);
    await rejects({ ...f, build: { ...f.build, pluginContract: 4 } }, /SDK/);
    await rejects({ ...f, current: { ...f.current, ledgerSchema: 9 } }, /账本/);
    put(f.root, 'build-info.json', { ...f.current, revision: 'f'.repeat(40) });
    await rejects(f, /版本/);
  });

  it.each(['src/kernel.ts', 'src/added.ts', 'bundled-plugins/ext-example.ts', 'public/index.html'])(
    '本地修改或新增文件停止：%s', async name => {
      const f = fixture();
      put(f.root, name, secret);
      await rejects(f, /本地修改/);
    });

  it('新旧 SDK 包和用户单文件、目录、大小写冲突一律不过，保留原件', async () => {
    const f = fixture();
    put(f.pluginsDir, 'local/plugin.json', { id: 'local', version: '1', author: 't', description: 'd', permissions: [], minCoreVersion: 2 });
    put(f.pluginsDir, 'local/index.ts', canary);
    await rejects(f, /SDK/);
    put(f.pluginsDir, 'EXT-Example/index.ts', secret);
    put(f.pluginsDir, 'ext-example.ts', canary);
    const before = snapshot(f.root);
    await rejects(f, /冲突/);
    expect(snapshot(f.root)).toEqual(before);
  });

  it('混装时只凭已登记摘要识别，不根据文件名猜测或迁移', async () => {
    const f = fixture();
    const source = path.join(path.dirname(f.root), 'dev');
    const plugins = path.join(source, 'plugins');
    const opts = { ...f, root: source, pluginsDir: plugins };
    put(plugins, 'ext-example.ts', canary);
    put(plugins, 'my.ts', secret);
    const before = snapshot(plugins);
    await rejects({ ...opts, current: undefined }, /可信官方插件摘要/);
    await rejects(opts, /人工分离/);
    expect(snapshot(plugins)).toEqual(before);
    put(plugins, 'ext-example.ts', secret);
    await rejects(opts, /本地修改/);
  });

  it('拒绝数据和用户插件中的链接、硬链接、异常目录与未声明的入口', async () => {
    const f = fixture();
    put(f.pluginsDir, 'local.ts', canary);
    await rejects(f, /SDK/);
    fs.linkSync(f.dbFile, path.join(f.pluginsDir, 'alias'));
    await rejects(f, /链接/);
    const nested = fixture();
    fs.symlinkSync(nested.pluginsDir, path.join(nested.dataDir, 'foreign'));
    await rejects(nested, /链接/);
    const linked = fixture();
    fs.symlinkSync(linked.dbFile, path.join(linked.pluginsDir, 'foreign'));
    await rejects(linked, /链接/);
    await rejects({ ...linked, pluginsDir: linked.dbFile }, /目录/);
  });

  it('在遍历中替换已打开的工作区父目录也不能重定向读取', () => {
    const f = fixture();
    const work = path.join(f.dataDir, 'workspaces');
    const original = path.join(f.dataDir, 'moved');
    const other = path.join(f.stageDir, 'outside');
    put(work, 'file', 'original');
    put(other, 'file', secret);
    const seen: string[] = [];
    expect(() => walk(f.dataDir, (file: string, key: string, info: fs.BigIntStats) => {
      if (key !== 'workspaces/file') return;
      if (fs.realpathSync(work) !== work || path.dirname(original) !== f.dataDir) throw new Error();
      fs.renameSync(work, original);
      fs.symlinkSync(other, work);
      seen.push(contents(file, info).toString());
    })).toThrow();
    expect(seen).toEqual(['original']);
  });

  it.each([
    ['plugin-configs.json', `{"password":"${secret}`],
    ['plugin-configs.json', { 'storage-sqlite': { config: { dbPath: secret } } }],
    ['plugin-configs.json', { 'storage-sqlite': { config: { dbPath: '' } } }],
    ['plugin-configs.json', { 'memory-distill': { enabled: true } }],
    ['plugin-configs.json', { 'ext-example': { config: { token: true } } }],
    ['system.json', { obsolete: secret }], ['endpoints.json', { endpoints: [] }],
    ['plugin-data/ext-command-mgr/policies.json', { task: { timeoutMs: '4000' } }],
    ['plugin-data/ext-mcp-skills/skills.json', { id: secret }],
    ['plugin-data/ext-mcp-skills/mcp-servers.json', [{ name: secret, tools: {} }]],
  ] as const)('拒绝异常配置或工具数据且不泄漏内容：%s', async (file, value) => {
    const f = fixture();
    put(f.dataDir, file, value);
    const before = snapshot(f.root);
    await rejects(f, /配置|工具|自定义账本/);
    expect(snapshot(f.root)).toEqual(before);
  });

  it('已签候选同名密钥变为公开字段时拒绝，不能只看配置语法', async () => {
    const f = fixture();
    put(f.dataDir, 'plugin-configs.json', { 'ext-example': { config: { token: secret } } });
    f.build.files['config-schemas.json'] = put(f.candidateRoot, 'config-schemas.json', {
      'ext-example': { title: '测试', fields: { token: { type: 'string', label: '公开字段' } } },
    });
    put(f.candidateRoot, 'build-info.json', f.build);
    await rejects(f, /配置/);
  });
});
