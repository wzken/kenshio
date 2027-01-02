import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { findReservedKey } from '../../src/plugin-kit.ts';
import { assertSavedPluginConfigs } from '../../src/runtime/plugin-config-file.ts';
import { assertSafePluginFile, listPluginTargets } from '../../src/runtime/plugin-targets.ts';
import { readSystemSettings } from '../../src/runtime/system-settings.ts';
import { bundles } from '../../src/shared/bundles.ts';
import { openBotStore } from '../../src/plugins/bots/store.ts';
import { GovernanceStore } from '../../src/plugins/governance/store.ts';
import { readModelFiles } from '../../src/plugins/llm-router/models/store.ts';
import { assertCurrentConfig, assertModuleSchema, parsePackageFiles } from '../../src/plugins/webui/plugin-package-schema.ts';
import { contents, decodeJson, json, privateCopy, record, Refusal, requireSafe, walk } from './inspect-files.mjs';

const strings = items => Array.isArray(items) && items.every(item => typeof item === 'string');

function declarations(dir) {
  const schemas = json(path.join(dir, 'config-schemas.json'));
  if (!record(schemas) || findReservedKey(schemas)) throw new Error();
  for (const schema of Object.values(schemas)) if (schema !== null) assertModuleSchema(schema);
  const official = listPluginTargets(path.join(dir, 'bundled-plugins'));
  if (!official.length || official.some(({ id }) => !Object.hasOwn(schemas, id))) throw new Error();
  return schemas;
}

const coreSettings = ['system.json', 'governance.json', 'endpoints.json', 'model-catalog.json', 'bot-instances.json'];
const policyFile = 'plugin-data/ext-command-mgr/policies.json';
const mcpDir = 'plugin-data/ext-mcp-skills';
const retired = 'plugin-data/ext-session-rules/rules.json';
const selected = new Set([...coreSettings, 'plugin-configs.json', 'plugin-schemas.json', 'admins.json', retired,
  policyFile, `${mcpDir}/mcp-servers.json`, `${mcpDir}/skills.json`]);

// Only fixed data names and package declarations are collected. Each read
// happens *inside* the walk, while all parent descriptors are still pinned.
export function inventory(dataDir, pluginsDir) {
  const data = new Map();
  const packages = new Map();
  let bytes = 0n, collected = 0n;
  function collect(file, entry) {
    collected += entry.size;
    requireSafe(collected <= 64n * 1024n * 1024n, '配置和插件声明过大，请人工核对');
    return contents(file, entry);
  }
  walk(dataDir, (file, key, entry) => {
    bytes += entry.size;
    if (selected.has(key)) data.set(key, collect(file, entry));
  }, undefined, key => { if (selected.has(key)) throw new Error(); });
  walk(pluginsDir, (file, key, entry) => {
    bytes += entry.size;
    if (key.startsWith('.') || key.endsWith('.d.ts')) return;
    const [unit, name, nested] = key.split('/');
    if (nested || (name ? !['plugin.json', '_conf_schema.json', 'index.ts'].includes(name) : !unit.endsWith('.ts'))) return;
    if (!packages.has(unit)) packages.set(unit, new Map());
    if (name) packages.get(unit).set(name, collect(file, entry));
  }, undefined, key => { if (/^[^/.][^/]*\/(?:index\.ts|plugin\.json|_conf_schema\.json)$/.test(key)) throw new Error(); });
  return { data, packages, bytes };
}

function userPackages(packages, reserved) {
  const users = new Map();
  for (const group of bundles) {
    if (group.modules.some(id => reserved.has(id))) reserved.add(`suite-${group.id}`);
  }
  for (const [unit, files] of packages) {
    const id = files.size ? unit : unit.slice(0, -3);
    const key = id.toLowerCase();
    requireSafe(!reserved.has(key), '用户插件与官方插件、套件或其他插件同名冲突，请人工核对');
    reserved.add(key);
  }
  for (const [id, files] of packages) {
    requireSafe(files.has('plugin.json') && files.has('index.ts'),
      '用户插件缺少可核验的 SDK 清单或入口，请先人工复核并提供目录包');
    try {
      assertSafePluginFile(`${id}/index.ts`);
      const pkg = parsePackageFiles(files);
      if (pkg.manifest.id !== id) throw new Error();
      users.set(id, pkg.schema);
    } catch { throw new Refusal('用户插件清单、SDK 契约版本或配置声明不兼容'); }
  }
  return users;
}

const parsed = (data, name) => data.has(name) ? decodeJson(data.get(name)) : undefined;

export function inspectConfig({ root, candidateRoot, stageDir }, { data, packages }) {
  const current = declarations(root);
  const next = declarations(candidateRoot);
  const reserved = new Set([...Object.keys(current), ...Object.keys(next)].map(id => id.toLowerCase()));
  const users = userPackages(packages, reserved);
  const configs = parsed(data, 'plugin-configs.json');
  if (configs !== undefined) assertSavedPluginConfigs(configs);
  requireSafe(!Object.hasOwn(configs?.['storage-sqlite']?.config ?? {}, 'dbPath'), '自定义账本路径不支持自动更新，请人工核对实际数据库');
  const saved = parsed(data, 'plugin-schemas.json');
  if (saved !== undefined && (saved?.version !== 1 || !record(saved.plugins) || findReservedKey(saved)
    || !Object.values(saved.plugins).every(strings))) throw new Error();
  const enabledUsers = new Set();
  for (const [id, { config = {}, enabled }] of Object.entries(configs ?? {})) {
    const existing = Object.hasOwn(current, id);
    const incoming = Object.hasOwn(next, id);
    // Newly bundled code must not inherit a former user's stored credentials.
    if ((!existing && incoming) || (!incoming && !users.has(id) && enabled !== false)) throw new Error();
    if (!incoming && !users.has(id)) continue; // retained, disabled package config
    // PluginManager.ensureEntry: a declared package without a saved entry
    // defaults off; a saved entry (even just {}) defaults on. Source-only
    // entries were refused above, never treat them as disabled packages.
    if (users.has(id) && enabled !== false) enabledUsers.add(id);
    const schema = incoming ? next[id] : users.get(id);
    assertCurrentConfig(schema ?? undefined, config);
    for (const key of Object.keys(config)) {
      if ((current[id]?.fields[key]?.secret || saved?.plugins[id]?.includes(key))
        && !schema?.fields[key]?.secret) throw new Error();
    }
  }
  if (data.has(retired)) throw new Error();
  // Existing path-based validators only see a private copy; they cannot be
  // redirected by replacing a bot-owned file between validation and open.
  if (coreSettings.some(name => data.has(name))) privateCopy(stageDir, dir => {
    for (const name of coreSettings) {
      if (data.has(name)) fs.writeFileSync(path.join(dir, name), data.get(name), { flag: 'wx', mode: 0o600 });
    }
    readSystemSettings(dir);
    readModelFiles(dir);
    new GovernanceStore(dir);
    for (const bot of openBotStore(dir).snapshot.instances) {
      assertCurrentConfig(next[`adapter-${bot.platform}`] ?? undefined, bot.config);
    }
  });
  const admins = parsed(data, 'admins.json');
  if (admins !== undefined && (!Array.isArray(admins) || admins.some(row => !row?.platform || !row.uid
    || typeof row.platform !== 'string' || typeof row.uid !== 'string'))) throw new Error();
  return { enabledUsers, official: new Set(Object.keys(current)) };
}

// JSON-only mirrors of ext-command-mgr and ext-mcp-skills. Importing these
// extensions from a development plugins/ tree would run untrusted JS as host.
function validPolicy(policy) {
  return record(policy) && Object.entries(policy).every(([key, value]) => {
    switch (key) {
      case 'enabled': case 'adminOnly': case 'resident': return typeof value === 'boolean';
      case 'scope': return ['all', 'group', 'private'].includes(value);
      case 'slashAlias': return typeof value === 'string' && value.trim().replace(/^\/+/, '').length <= 64;
      case 'triggers': return strings(value);
      case 'timeoutMs': return Number.isInteger(value) && value >= 1000 && value <= 120000;
      default: return false;
    }
  });
}

function validTool(tool) {
  if (!record(tool) || typeof tool.name !== 'string' || !tool.name || typeof tool.enabled !== 'boolean'
    || typeof tool.resident !== 'boolean' || !strings(tool.triggers)
    || (tool.adminOnly !== undefined && typeof tool.adminOnly !== 'boolean')
    || (tool.scope !== undefined && !['all', 'group', 'private'].includes(tool.scope))) return false;
  const fields = [tool.description ?? '', tool.inputSchema, tool.outputSchema, tool.annotations];
  const canonical = JSON.stringify(fields, (_key, value) => record(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return tool.signature === createHash('sha256').update(canonical).digest('hex')
    && (tool.pending === undefined ? tool.reviewId === undefined : ['added', 'changed'].includes(tool.pending)
      && !tool.enabled && typeof tool.reviewId === 'string' && tool.reviewId.length > 0);
}

function validServer(server) {
  return typeof server.url === 'string' && ['http', 'sse', 'streamable-http'].includes(server.transport)
    && Array.isArray(server.tools) && server.tools.length <= 64 && server.tools.every(validTool)
    && (server.headers === undefined || (record(server.headers) && strings(Object.values(server.headers))))
    && (server.autoEnableFirstSync === undefined || (server.autoEnableFirstSync === true && server.enabled
      && !server.tools.length && server.lastSyncAt === undefined && server.diff === undefined));
}

function validSkill(skill) {
  return skill.source === 'webui' && typeof skill.description === 'string' && typeof skill.body === 'string'
    && typeof skill.content === 'string' && Number.isSafeInteger(skill.updatedAt) && strings(skill.changes)
    && Number.isSafeInteger(skill.revision) && skill.revision > 0;
}

export function inspectTools(data) {
  const policies = parsed(data, policyFile);
  if (policies !== undefined && (!record(policies) || findReservedKey(policies)
    || !Object.entries(policies).every(([name, value]) => name && name.trim() === name && validPolicy(value)))) throw new Error();
  for (const [name, max, valid] of [['mcp-servers.json', 50, validServer], ['skills.json', 100, validSkill]]) {
    const items = parsed(data, `${mcpDir}/${name}`);
    if (items === undefined) continue;
    if (!Array.isArray(items) || items.length > max || findReservedKey(items)
      || !items.every(item => record(item) && typeof item.id === 'string' && item.id && typeof item.name === 'string'
        && typeof item.enabled === 'boolean' && valid(item)) || new Set(items.map(item => item.id)).size !== items.length) throw new Error();
  }
}
