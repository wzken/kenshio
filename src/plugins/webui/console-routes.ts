import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import type { LoggerService, PluginConfigSchema } from '../../contracts.ts';
import { isSchemaFieldValueValid } from '../../plugin-kit.ts';
import type { ApiContext } from './api-routes.ts';
import { redactLogText, type RecentLogEntry } from '../logging/index.ts';
import { getPublicSystemSettings, writeJsonAtomic } from './auth-session.ts';
import { handleExtRoute, sendBodyError } from './ext-routes.ts';
import { readJsonFile, readRequestBody, safeDecodeURIComponent, sendJson } from './http-utils.ts';
import {
  filterConfigBySchema,
  mergeSchemaSecrets,
  mergeUnknownSecrets,
  redactSchemaSecrets,
} from './plugin-utils.ts';
import type { DetailedPluginInfo } from './plugin-utils.ts';
import {
  MODEL_STORE_SCHEMA_VERSION,
  findCorruptModelStoreFiles,
  maskEndpointsPayloadForView,
  mergeEndpointSecretsForWrite,
} from './models-store.ts';
import { getSandboxStatus } from './sandbox-status.ts';

interface LlmRouterExt { reloadConfig?: () => void; }
interface ConfigFileSpec { readonly name: string; readonly label: string; readonly description: string; readonly readonly: boolean; readonly defaultData: () => unknown; }

const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_JSON_SCAN_NODES = 200_000;
const LOG_EXPORT_DAY_MS = 24 * 60 * 60_000;
const LOG_EXPORT_MAX_DAYS = 14;
const LOG_EXPORT_MAX_ENTRIES = 100_000;

interface RecentLogReader extends LoggerService {
  readRecentLogs(limit: number, sinceMs?: number): RecentLogEntry[];
}

interface HostStats {
  generatedAt: string;
  process: {
    pid: number;
    uptimeSec: number;
    nodeVersion: string;
    platform: NodeJS.Platform;
    arch: string;
    cpuPercent: number;
    memory: ReturnType<typeof process.memoryUsage>;
  };
  host: {
    cpuCount: number;
    cpuModel: string;
    loadAverage: { one: number; five: number; fifteen: number };
    memory: { totalBytes: number; freeBytes: number; usedBytes: number; usedPercent: number };
  };
  dataDir: {
    relativePath: string;
    available: boolean;
    totalBytes?: number;
    freeBytes?: number;
    usedBytes?: number;
    usedPercent?: number;
    error?: string;
  };
}

function relativeDataDir(api: ApiContext): string {
  const rootDir = path.resolve(api.rootDir ?? process.cwd());
  const dataDir = path.resolve(api.dataDir);
  const relative = path.relative(rootDir, dataDir).replace(/\\/g, '/');
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : 'data';
}

function dataDirDisk(api: ApiContext): HostStats['dataDir'] {
  const relativePath = relativeDataDir(api);
  try {
    const stat = fs.statfsSync(api.dataDir);
    const totalBytes = Number(stat.blocks) * Number(stat.bsize);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    return {
      relativePath,
      available: true,
      totalBytes,
      freeBytes,
      usedBytes,
      usedPercent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 10_000) / 100 : 0,
    };
  } catch {
    return {
      relativePath,
      available: false,
      error: 'disk-stats-unavailable',
    };
  }
}

function readHostStats(api: ApiContext): HostStats {
  const memory = process.memoryUsage();
  const cpuUsage = process.cpuUsage();
  const uptimeSec = Math.max(0, process.uptime());
  const hostTotal = os.totalmem();
  const hostFree = os.freemem();
  const cpus = os.cpus();
  return {
    generatedAt: new Date().toISOString(),
    process: {
      pid: process.pid,
      uptimeSec: Math.floor(uptimeSec),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuPercent:
        uptimeSec > 0
          ? Math.round((((cpuUsage.user + cpuUsage.system) / 1_000_000) / uptimeSec) * 10_000) / 100
          : 0,
      memory,
    },
    host: {
      cpuCount: cpus.length,
      cpuModel: cpus[0]?.model?.trim() || 'unknown',
      loadAverage: (() => {
        const [one = 0, five = 0, fifteen = 0] = os.loadavg();
        return { one, five, fifteen };
      })(),
      memory: {
        totalBytes: hostTotal,
        freeBytes: hostFree,
        usedBytes: Math.max(0, hostTotal - hostFree),
        usedPercent: hostTotal > 0 ? Math.round(((hostTotal - hostFree) / hostTotal) * 10_000) / 100 : 0,
      },
    },
    dataDir: dataDirDisk(api),
  };
}

const CONFIG_WHITELIST: readonly ConfigFileSpec[] = [
  { name: 'system.json', label: '系统设置', description: '全局时区、代理镜像、缓存上限、登录限流与受控 CLI 白名单', readonly: false, defaultData: () => ({}) },
  { name: 'endpoints.json', label: '模型端点与路由', description: 'AI 提供商端点、7 角色任务路由与 Embedding 向量引擎配置', readonly: false, defaultData: () => ({ endpoints: [], roles: {} }) },
  { name: 'plugin-configs.json', label: '插件配置与启停', description: '核心与业务插件的启用状态及 Schema 参数持久化', readonly: false, defaultData: () => ({}) },
  { name: 'admins.json', label: 'Bot 管理员白名单', description: '拥有 Bot 管理命令权限的平台与用户 UID 列表', readonly: false, defaultData: () => [] },
  { name: '.boot-state.json', label: '守护进程启动状态', description: 'boot.mjs 崩溃计数与健康状态记录（只读）', readonly: true, defaultData: () => ({}) },
];

const CONFIG_MAP = new Map<string, ConfigFileSpec>(CONFIG_WHITELIST.map((spec) => [spec.name, spec]));

function resolveConfigPath(api: ApiContext, name: string): string {
  if (name !== '.boot-state.json') return path.join(api.dataDir, name);
  const override = process.env.KENSHIO_BOOT_STATE_PATH?.trim();
  const rootDir = api.rootDir ?? process.cwd();
  return override ? path.resolve(rootDir, override) : path.join(rootDir, 'core', name);
}

/** 动态插件参数条目名前缀：`/api/configs/plugin:<插件 id>`。 */
const PLUGIN_CONFIG_PREFIX = 'plugin:';

interface PluginConfigListEntry {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly readonly: boolean;
  readonly exists: boolean;
  readonly kind: 'plugin';
  readonly pluginId: string;
  readonly isCore: boolean;
  readonly fields: number;
  readonly requiresRestart: boolean;
  /** 停用/加载失败的插件也列出，前端据此在清单与详情页标注状态。 */
  readonly enabled: boolean;
  readonly status: DetailedPluginInfo['status'];
}

/** 插件运行状态的中文标签（配置中心清单与详情共用，避免前端各自猜）。 */
function pluginStatusLabel(status: DetailedPluginInfo['status']): string {
  if (status === 'running') return '运行中';
  if (status === 'failed') return '加载失败';
  return '已停用';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

/** Returns the first prototype-polluting key found anywhere in a parsed JSON value (iterative, bounded). */
function findReservedKey(root: unknown): string | undefined {
  const stack: unknown[] = [root];
  for (let seen = 0; stack.length > 0; seen++) {
    if (seen > MAX_JSON_SCAN_NODES) return '<too-many-nodes>';
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    for (const key of Object.keys(cur)) {
      if (RESERVED_OBJECT_KEYS.has(key)) return key;
      stack.push((cur as Record<string, unknown>)[key]);
    }
  }
  return undefined;
}

function reloadLlm(api: ApiContext): void {
  (api.ownerCtx.get('llm') as LlmRouterExt | undefined)?.reloadConfig?.();
}

/** 配置中心里能直接编辑的模型存储文件；损坏时 GET/PUT 都必须拒绝（不能当空数据）。 */
const MODEL_STORE_CONFIG_FILES = new Set(['endpoints.json']);

function modelStoreCorruptionOf(api: ApiContext, names: readonly string[]): string[] {
  return findCorruptModelStoreFiles(api.dataDir).filter((name) => names.includes(name));
}

function sendModelStoreCorruption(res: http.ServerResponse, corruptFiles: string[]): void {
  sendJson(res, 500, {
    error:
      `Models store is corrupted and was left untouched: ${corruptFiles.join(', ')}. ` +
      'Restore the .bak copy or fix the file on disk before retrying.',
    corruptFiles,
  });
}

async function readRawJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const raw = await readRequestBody(req);
  return raw.trim() ? (JSON.parse(raw) as unknown) : undefined;
}

/** 收集 id/name → schema，供 plugin-configs.json 的脱敏与哨兵合并使用。 */
function collectSchemaById(
  detailed: Array<{ id: string; name?: string; schema?: unknown }>,
): Map<string, PluginConfigSchema> {
  const schemaById = new Map<string, PluginConfigSchema>();
  for (const item of detailed) {
    const schema = item.schema as PluginConfigSchema | undefined;
    if (!schema) continue;
    schemaById.set(item.id, schema);
    if (item.name) schemaById.set(item.name, schema);
  }
  return schemaById;
}

/**
 * `/api/configs` 的动态「插件参数」清单：只列**真正有参数可配**的插件——
 * `schema.fields` 至少一个字段，或磁盘上已保存的 config 至少一个有效键。
 * 空 schema / 无 schema 且无保存配置的插件不出现，避免配置中心被空壳插件淹没。
 * 选中后走 `/api/configs/plugin:<id>` 单独读写，避免管理员为了改一个插件而整体编辑
 * `plugin-configs.json`（一次误删就会清掉别的插件配置）。
 * 数据源是 pluginManager 的脱敏视图，本函数只统计键数、不读原始密钥；排序按插件 id 稳定（核心/业务混排）。
 */
function listPluginConfigEntries(api: ApiContext): PluginConfigListEntry[] {
  const savedRaw = readJsonFile<Record<string, unknown>>(path.join(api.dataDir, 'plugin-configs.json'), {});
  const savedEntries = isPlainObject(savedRaw) ? savedRaw : {};
  // id 与历史 name 都是合法的 plugin-configs.json 键名（与 savePluginConfig 的兼容逻辑一致）。
  const lookupKeys = (item: { id: string; name?: string }): string[] =>
    item.name && item.name !== item.id ? [item.id, item.name] : [item.id];
  const hasSavedEntry = (item: { id: string; name?: string }): boolean =>
    lookupKeys(item).some((key) => Object.prototype.hasOwnProperty.call(savedEntries, key));
  // 「有效键」= 已保存条目里 config 对象的自有键数；无 config / 非对象一律按 0 处理。
  const savedConfigKeyCount = (item: { id: string; name?: string }): number => {
    for (const key of lookupKeys(item)) {
      const entry = savedEntries[key];
      if (isPlainObject(entry) && isPlainObject(entry.config)) return Object.keys(entry.config).length;
    }
    return 0;
  };
  const entries: PluginConfigListEntry[] = [];
  const seen = new Set<string>();
  for (const item of api.pluginManager.listDetailed()) {
    // core 与同名业务插件文件可能并存：同一 id 只保留先出现（核心）的条目，避免清单重复键。
    if (seen.has(item.id)) continue;
    const schemaFieldCount = item.schema?.fields ? Object.keys(item.schema.fields).length : 0;
    const savedKeyCount = savedConfigKeyCount(item);
    // 只保留有参数的插件：schema 有字段，或已保存 config 有有效键；其余（空 schema、
    // 未加载且无保存配置）一律不进配置中心。
    if (schemaFieldCount === 0 && savedKeyCount === 0) continue;
    seen.add(item.id);
    // 无 schema（插件未成功加载）时用磁盘上已保存的配置键数兜底。
    const fields = schemaFieldCount > 0 ? schemaFieldCount : savedKeyCount;
    const saved = hasSavedEntry(item);
    const statusLabel = pluginStatusLabel(item.status);
    entries.push({
      name: `${PLUGIN_CONFIG_PREFIX}${item.id}`,
      label: `插件 · ${item.schema?.title || item.name || item.id}`,
      description:
        `${item.isCore ? '核心插件，保存后需重启整机生效' : '业务插件，保存后热重载生效'} · ` +
        `${fields} 个配置字段 · ${statusLabel}`,
      readonly: false,
      exists: saved,
      kind: 'plugin',
      pluginId: item.id,
      isCore: item.isCore,
      fields,
      requiresRestart: item.isCore,
      enabled: item.enabled,
      status: item.status,
    });
  }
  return entries.sort((a, b) => a.pluginId.localeCompare(b.pluginId));
}

/** 按 id（或历史 name）定位插件；只接受 pluginManager 已知的插件，绝不用客户端字符串拼路径。 */
function findPluginConfigTarget(api: ApiContext, id: string) {
  const detailed = api.pluginManager.listDetailed();
  return detailed.find((item) => item.id === id) ?? detailed.find((item) => item.name === id);
}

function handleGetPluginConfig(api: ApiContext, res: http.ServerResponse, id: string): void {
  const detail = findPluginConfigTarget(api, id);
  if (!detail) {
    sendJson(res, 404, { error: `Unknown plugin config: "${id}"` });
    return;
  }
  // listDetailed 的 config 已按 schema/持久化键名脱敏（secret 只给哨兵值），这里直接下发即可。
  // schema 一并下发：配置中心据此渲染「可视化参数」表单；没有 schema 的插件前端只能走 JSON。
  sendJson(res, 200, {
    name: `${PLUGIN_CONFIG_PREFIX}${detail.id}`,
    label: `插件 · ${detail.schema?.title || detail.name || detail.id}`,
    readonly: false,
    kind: 'plugin',
    pluginId: detail.id,
    isCore: detail.isCore,
    fields: detail.schema?.fields ? Object.keys(detail.schema.fields).length : Object.keys(detail.config).length,
    requiresRestart: detail.isCore,
    enabled: detail.enabled,
    status: detail.status,
    ...(detail.schema ? { schema: detail.schema } : {}),
    ...(detail.configHidden ? { configHidden: true } : {}),
    data: detail.config,
  });
}

async function handlePutPluginConfig(
  api: ApiContext, req: http.IncomingMessage, res: http.ServerResponse, id: string,
): Promise<void> {
  let rawBody: unknown;
  try {
    rawBody = await readRawJsonBody(req);
  } catch (err) {
    sendBodyError(res, err);
    return;
  }
  if (!isPlainObject(rawBody) || !isPlainObject(rawBody.data)) {
    sendJson(res, 400, { error: 'Invalid plugin config payload: "data" must be a JSON object' });
    return;
  }
  const payload = rawBody.data;
  const badKey = findReservedKey(payload);
  if (badKey) {
    sendJson(res, 400, { error: `Invalid plugin config: forbidden key "${badKey}"` });
    return;
  }
  const detail = findPluginConfigTarget(api, id);
  if (!detail) {
    sendJson(res, 404, { error: `Unknown plugin config: "${id}"` });
    return;
  }
  // 与 plugin-configs.json 的保守分支一致：拿不到可信 schema/键名记录时整体拒绝，
  // 否则前端回传的哨兵字面量可能覆盖磁盘上的真密钥。
  if (detail.configHidden) {
    sendJson(res, 400, {
      error:
        `插件「${detail.name}」尚未成功加载且没有可信的配置字段记录，已拒绝保存；` +
        '请先在「插件」页启用或修复该插件并热重载，成功加载后再保存配置。',
    });
    return;
  }
  try {
    const result = await api.pluginManager.savePluginConfig(detail.id, payload);
    const after = findPluginConfigTarget(api, detail.id);
    sendJson(res, result.error ? 409 : 200, {
      ok: !result.error,
      name: `${PLUGIN_CONFIG_PREFIX}${detail.id}`,
      saved: true,
      reloaded: result.reloaded,
      requiresRestart: result.requiresRestart,
      ...(result.activationFailed ? { activationFailed: true, restored: result.restored } : {}),
      ...(result.error ? { error: result.error } : {}),
      data: after?.config ?? {},
      ...(after?.configHidden ? { configHidden: true } : {}),
    });
  } catch (err) {
    // 校验类/未加载类错误按 400 返回（含可操作下一步），不吞成 500。
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * plugin-configs.json 的 GET 脱敏：按每个插件 schema 的 `secret: true` 字段把明文换成哨兵。
 *
 * 插件未加载（拿不到 schema）时按 `data/plugin-schemas.json` 里持久化的键名脱敏；
 * 连持久化记录都没有（从未成功加载过的插件）时**整体不返回该条目的 config**——
 * 不知道哪些是密钥就不能赌，宁可让管理员先启用插件。
 */
function redactPluginConfigsFile(api: ApiContext, raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const schemaById = collectSchemaById(api.pluginManager.listDetailed());
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isPlainObject(value)) {
      out[key] = value;
      continue;
    }
    const config = value.config;
    if (!isPlainObject(config)) {
      out[key] = value;
      continue;
    }
    const schema = schemaById.get(key);
    if (schema) {
      out[key] = { ...value, config: redactSchemaSecrets(schema, config) };
      continue;
    }
    const fallbackKeys = api.pluginManager.secretKeysForPlugin(key);
    if (fallbackKeys !== undefined) {
      out[key] = {
        ...value,
        config: redactSchemaSecrets(undefined, config, fallbackKeys),
      };
      continue;
    }
    const { config: _hidden, ...rest } = value;
    // 前端拿到 configHidden 后应提示"先启用/修复插件再编辑配置"；
    // 即便它把整个条目回传，PUT 侧也会因缺 config 而保留磁盘旧配置。
    out[key] = Object.keys(config).length > 0 ? { ...rest, configHidden: true } : rest;
  }
  return out;
}

/** plugin-configs.json 的 PUT 合并：哨兵/缺失的 secret 字段沿用磁盘旧值。 */
function mergePluginConfigsFile(
  api: ApiContext,
  incoming: Record<string, unknown>,
  existing: unknown,
): Record<string, unknown> {
  const plugins = api.pluginManager.listDetailed();
  const schemaById = collectSchemaById(plugins);
  for (const [id, entry] of Object.entries(incoming)) {
    if (!isPlainObject(entry)) throw new Error(`Invalid plugin-configs.json entry "${id}": expected an object`);
    for (const key of ['enabled', 'configHidden']) {
      if (Object.hasOwn(entry, key) && typeof entry[key] !== 'boolean') {
        throw new Error(`Invalid plugin-configs.json entry "${id}.${key}": expected a boolean`);
      }
    }
    for (const key of ['id', 'kind']) {
      if (Object.hasOwn(entry, key) && typeof entry[key] !== 'string') {
        throw new Error(`Invalid plugin-configs.json entry "${id}.${key}": expected a string`);
      }
    }
    if (!Object.hasOwn(entry, 'config')) continue;
    if (!isPlainObject(entry.config)) throw new Error(`Invalid plugin-configs.json entry "${id}.config": expected an object`);
    const fields = schemaById.get(id)?.fields;
    if (!fields) continue;
    for (const [key, value] of Object.entries(entry.config)) {
      const field = Object.hasOwn(fields, key) ? fields[key] : undefined;
      if (!field) continue;
      let valid = isSchemaFieldValueValid(field, value);
      switch (field.type) {
        case 'string':
        case 'textarea': valid = typeof value === 'string'; break;
        case 'string[]': valid = Array.isArray(value) && value.every((item) => typeof item === 'string'); break;
        case 'boolean': valid = typeof value === 'boolean'; break;
        case 'number': valid = typeof value === 'number' && Number.isFinite(value); break;
        case 'select': valid = typeof value === 'string' && field.options.includes(value); break;
        case 'model': valid = isPlainObject(value) && typeof value.uid === 'string'
          && (!Object.hasOwn(value, 'params') || isPlainObject(value.params)); break;
      }
      if (!valid) throw new Error(`Invalid plugin-configs.json field "${id}.config.${key}"`);
    }
  }
  const prevAll = isPlainObject(existing) ? existing : {};
  const withPrevious = (
    entry: Record<string, unknown>,
    prevEntry: Record<string, unknown> | undefined,
    prevConfig: Record<string, unknown> | undefined,
  ): Record<string, unknown> => ({
    ...(prevEntry ?? {}),
    ...entry,
    // 载荷里没带 config（例如无 schema 条目被 GET 隐藏后再整体回传）时保留磁盘旧配置
    ...(prevConfig ? { config: prevConfig } : {}),
  });
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (!isPlainObject(value)) continue;
    const { configHidden: _uiMarker, ...entry } = value;
    const prevEntry = isPlainObject(prevAll[key]) ? (prevAll[key] as Record<string, unknown>) : undefined;
    const prevConfig =
      prevEntry && isPlainObject(prevEntry.config) ? prevEntry.config : undefined;
    const schema = schemaById.get(key);
    if (schema) {
      out[key] = isPlainObject(entry.config)
        ? {
            ...entry,
            config: filterConfigBySchema(
              schema,
              mergeSchemaSecrets(schema, entry.config, prevConfig),
            ),
          }
        : withPrevious(entry, prevEntry, prevConfig);
      continue;
    }
    const fallbackKeys = api.pluginManager.secretKeysForPlugin(key);
    if (fallbackKeys !== undefined) {
      out[key] = isPlainObject(entry.config)
        ? { ...entry, config: mergeSchemaSecrets(undefined, entry.config, prevConfig, fallbackKeys) }
        : withPrevious(entry, prevEntry, prevConfig);
      continue;
    }
    // 无 schema 且无持久化记录：整条目按"所有字段都可能是密钥"保守处理——
    // 只接受显式输入的值，哨兵/缺失字段沿用旧值，且哨兵字面量绝不落盘。
    out[key] = isPlainObject(entry.config)
      ? { ...entry, config: mergeUnknownSecrets(entry.config, prevConfig) }
      : withPrevious(entry, prevEntry, prevConfig);
  }
  // 磁盘上有、但本次载荷没带的插件条目原样保留（避免误删）
  for (const [key, value] of Object.entries(prevAll)) {
    if (!(key in out)) out[key] = value;
  }
  return out;
}

async function handlePutConfig(
  api: ApiContext, req: http.IncomingMessage, res: http.ServerResponse, spec: ConfigFileSpec,
): Promise<void> {
  if (spec.readonly) return sendJson(res, 403, { error: `Config "${spec.name}" is read-only` });
  try {
    const rawBody = await readRawJsonBody(req);
    const payload = isPlainObject(rawBody) && Object.prototype.hasOwnProperty.call(rawBody, 'data') ? rawBody.data : rawBody;
    const badKey = findReservedKey(payload);
    if (badKey) return sendJson(res, 400, { error: `Invalid ${spec.name}: forbidden key "${badKey}"` });
    if (spec.name === 'system.json') {
      if (!isPlainObject(payload)) return sendJson(res, 400, { error: 'Invalid system.json payload: must be a JSON object' });
      const updated = api.auth.updateSettings(payload);
      return sendJson(res, 200, { ok: true, name: spec.name, data: getPublicSystemSettings(updated) });
    }
    if (spec.name === 'endpoints.json') {
      const corrupt = modelStoreCorruptionOf(api, ['endpoints.json']);
      if (corrupt.length > 0) {
        sendModelStoreCorruption(res, corrupt);
        return;
      }
      if (!isPlainObject(payload) || !Array.isArray(payload.endpoints) || !payload.endpoints.every(isPlainObject)) {
        return sendJson(res, 400, { error: 'Invalid endpoints.json: "endpoints" must be an array of objects' });
      }
      if ((payload.roles !== undefined && !isPlainObject(payload.roles)) || (payload.embedProfiles !== undefined && !isPlainObject(payload.embedProfiles))) {
        return sendJson(res, 400, { error: 'Invalid endpoints.json: "roles" and "embedProfiles" must be objects' });
      }
      if (
        payload.overrides !== undefined &&
        (!isPlainObject(payload.overrides) || !Object.values(payload.overrides).every(isPlainObject))
      ) {
        return sendJson(res, 400, { error: 'Invalid endpoints.json: "overrides" must be an object of objects' });
      }
      if (
        payload.ignoredUids !== undefined &&
        (!Array.isArray(payload.ignoredUids) ||
          !payload.ignoredUids.every((uid) => typeof uid === 'string' && uid.trim() !== ''))
      ) {
        return sendJson(res, 400, { error: 'Invalid endpoints.json: "ignoredUids" must be an array of model uids' });
      }
      const endpointsPath = path.join(api.dataDir, spec.name);
      // GET 视图里 apiKey / 敏感 headers 只回哨兵；整份 JSON 回传时必须还原磁盘旧值，
      // 否则"JSON 源码模式"保存一次就会把密钥写成 `__KENSHIO_KEEP__`。
      const previousRaw = readJsonFile<Record<string, unknown>>(endpointsPath, {});
      const previousEndpoints = Array.isArray(previousRaw.endpoints)
        ? previousRaw.endpoints.filter(isPlainObject)
        : [];
      const merged = {
        ...payload,
        schemaVersion: MODEL_STORE_SCHEMA_VERSION,
        // 这两个字段属于模型存储的业务数据：旧版前端/脚本回传缺字段时不能把它们清空。
        overrides: isPlainObject(payload.overrides)
          ? payload.overrides
          : isPlainObject(previousRaw.overrides)
            ? previousRaw.overrides
            : {},
        ignoredUids: Array.isArray(payload.ignoredUids)
          ? payload.ignoredUids
          : Array.isArray(previousRaw.ignoredUids)
            ? previousRaw.ignoredUids
            : [],
        endpoints: mergeEndpointSecretsForWrite(
          payload.endpoints as unknown[],
          previousEndpoints,
        ),
      };
      writeJsonAtomic(endpointsPath, merged);
      reloadLlm(api);
      return sendJson(res, 200, { ok: true, name: spec.name, data: maskEndpointsPayloadForView(merged) });
    }
    if (spec.name === 'plugin-configs.json') {
      if (!isPlainObject(payload)) return sendJson(res, 400, { error: `Invalid ${spec.name}: must be a JSON object` });
      // 前端拿到的是脱敏后的 config；PUT 回来的哨兵/缺失字段必须沿用磁盘上的真实密钥，
      // 否则一次"只改开关"的保存就会把 API Key 清空。
      const filePath = path.join(api.dataDir, spec.name);
      const merged = mergePluginConfigsFile(
        api,
        payload,
        readJsonFile(filePath, {}),
      );
      writeJsonAtomic(filePath, merged);
      // 配置中心整表 PUT 绕过 pluginManager.savePluginConfig：必须让它从磁盘重载内存副本，
      // 否则下一次插件启停/保存会用内存旧值回写，把这次修改整体覆盖掉（双源 P1）。
      const activation = await api.pluginManager.reloadSavedConfigs();
      return sendJson(res, activation.error ? 409 : 200, {
        ok: !activation.error,
        name: spec.name,
        saved: true,
        ...activation,
        data: redactPluginConfigsFile(api, merged),
      });
    }
    if (!Array.isArray(payload) || !payload.every((it) => isPlainObject(it) && typeof it.platform === 'string' && typeof it.uid === 'string')) {
      return sendJson(res, 400, { error: 'Invalid admins.json: must be an array of { platform, uid }' });
    }
    const sanitized = payload
      .map((it) => ({ platform: (it.platform as string).trim(), uid: (it.uid as string).trim() }))
      .filter((it) => it.platform && it.uid);
    writeJsonAtomic(path.join(api.dataDir, spec.name), sanitized);
    sendJson(res, 200, { ok: true, name: spec.name, data: sanitized });
  } catch (err) {
    sendBodyError(res, err);
  }
}

export async function handleConsoleRoutes(
  api: ApiContext, req: http.IncomingMessage, res: http.ServerResponse, pathname: string, method: string,
): Promise<boolean> {
  const maintenanceRestoreRoute =
    pathname === '/api/maintenance/restore/precheck'
      ? '/restore/precheck'
      : pathname === '/api/maintenance/restore/apply'
        ? '/restore/apply'
        : undefined;
  if (maintenanceRestoreRoute && method === 'POST') {
    const urlObj = new URL(req.url ?? pathname, 'http://localhost');
    await handleExtRoute(
      api.routes,
      req,
      res,
      urlObj,
      method,
      'ext-maintenance',
      maintenanceRestoreRoute,
      api.dataDir,
    );
    return true;
  }

  // 只读健康探测：不返回 Sidecar URL / Token，前端只据此显示在线/离线与合规参数。
  if (pathname === '/api/system/sandbox-status' && method === 'GET') {
    try {
      const sandbox = findPluginConfigTarget(api, 'ext-sandbox');
      const status = await getSandboxStatus({
        dataDir: api.dataDir,
        config: sandbox?.config,
        localSandbox: api.ownerCtx?.get('localSandbox'),
      });
      sendJson(res, 200, status);
    } catch (err) {
      sendBodyError(res, err);
    }
    return true;
  }

  if (pathname === '/api/system/host-stats' && method === 'GET') {
    sendJson(res, 200, readHostStats(api));
    return true;
  }

  if (pathname === '/api/configs' && method === 'GET') {
    // 静态白名单在前（保持既有顺序），动态插件参数追加在后；两者数组顺序均稳定，便于 UI diff。
    const configs = [
      ...CONFIG_WHITELIST.map(({ name, label, description, readonly }) => ({
        name, label, description, readonly, exists: fs.existsSync(resolveConfigPath(api, name)),
      })),
      ...listPluginConfigEntries(api),
    ];
    sendJson(res, 200, { configs });
    return true;
  }

  const configMatch = pathname.match(/^\/api\/configs\/([^/]+)$/);
  if (configMatch && (method === 'GET' || method === 'PUT')) {
    const name = safeDecodeURIComponent(configMatch[1]);
    if (name === undefined) { sendJson(res, 400, { error: 'Malformed URL encoding in config name' }); return true; }
    if (name.startsWith(PLUGIN_CONFIG_PREFIX)) {
      const pluginId = name.slice(PLUGIN_CONFIG_PREFIX.length);
      if (!pluginId) { sendJson(res, 400, { error: 'Invalid plugin config name: missing plugin id' }); return true; }
      if (method === 'GET') handleGetPluginConfig(api, res, pluginId);
      else await handlePutPluginConfig(api, req, res, pluginId);
      return true;
    }
    const spec = CONFIG_MAP.get(name);
    if (!spec) { sendJson(res, 404, { error: `Unknown config file: ${name}` }); return true; }
    if (method === 'GET') {
      if (MODEL_STORE_CONFIG_FILES.has(spec.name)) {
        const corrupt = modelStoreCorruptionOf(api, [spec.name]);
        if (corrupt.length > 0) {
          sendModelStoreCorruption(res, corrupt);
          return true;
        }
      }
      const data = spec.name === 'system.json'
        ? getPublicSystemSettings(api.auth.getSettings())
        : spec.name === 'plugin-configs.json'
          ? redactPluginConfigsFile(
              api,
              readJsonFile(path.join(api.dataDir, spec.name), spec.defaultData()),
            )
          : spec.name === 'endpoints.json'
            ? maskEndpointsPayloadForView(
                readJsonFile(path.join(api.dataDir, spec.name), spec.defaultData()),
              )
            : readJsonFile(resolveConfigPath(api, spec.name), spec.defaultData());
      sendJson(res, 200, { name: spec.name, readonly: spec.readonly, data });
      return true;
    }
    await handlePutConfig(api, req, res, spec);
    return true;
  }

  if (pathname === '/api/logs' && method === 'GET') {
    const plugin = new URL(req.url ?? '/', 'http://localhost').searchParams.get('plugin')?.trim();
    const logs = plugin ? api.logs.filter((entry) => entry.plugin === plugin) : api.logs;
    sendJson(res, 200, { logs });
    return true;
  }
  if (pathname === '/api/logs/export' && method === 'GET') {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const rawDays = url.searchParams.get('days');
    const days = rawDays === null ? 7 : Number(rawDays);
    if (!Number.isInteger(days) || days < 1 || days > LOG_EXPORT_MAX_DAYS) {
      sendJson(res, 400, { error: `days 必须是 1-${LOG_EXPORT_MAX_DAYS} 的整数` });
      return true;
    }
    const logs = api.ownerCtx.get('logs');
    if (!logs) {
      sendJson(res, 503, { error: 'Log service unavailable' });
      return true;
    }
    try {
      const sinceMs = Date.now() - days * LOG_EXPORT_DAY_MS;
      const entries = (logs as RecentLogReader).readRecentLogs(LOG_EXPORT_MAX_ENTRIES, sinceMs);
      const logText = entries
        .map((entry) => JSON.stringify({
          ts: entry.ts,
          level: entry.level,
          ...(entry.plugin ? { plugin: entry.plugin } : {}),
          message: redactLogText(entry.message),
        }))
        .join('\n');
      const diagnostics = {
        generatedAt: new Date().toISOString(),
        days,
        version: api.version,
        logEntries: entries.length,
        host: readHostStats(api),
        plugins: api.pluginManager.listDetailed().map((item) => ({
          id: item.id,
          name: item.name,
          isCore: item.isCore,
          enabled: item.enabled,
          status: item.status,
        })),
      };
      const diagnosticsText = redactLogText(JSON.stringify(diagnostics, null, 2));
      const archive = zipSync({
        'logs/recent.jsonl': strToU8(logText ? `${logText}\n` : ''),
        'diagnostics.json': strToU8(`${diagnosticsText}\n`),
      });
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="kenshio-logs-${stamp}.zip"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(archive);
    } catch {
      sendJson(res, 500, { error: '日志导出失败，请稍后重试' });
    }
    return true;
  }
  if (pathname === '/api/logs/levels' && method === 'GET') {
    const logs = api.ownerCtx.get('logs');
    sendJson(res, 200, { defaultLevel: logs?.defaultLevel ?? 'info', levels: logs?.listLevels() ?? {} });
    return true;
  }
  if (pathname === '/api/logs/levels' && method === 'PUT') {
    const logs = api.ownerCtx.get('logs');
    if (!logs) return sendJson(res, 503, { error: 'Log service unavailable' }), true;
    try {
      const rawBody = await readRawJsonBody(req);
      const body = isPlainObject(rawBody) && isPlainObject(rawBody.levels) ? rawBody.levels : rawBody;
      if (!isPlainObject(body)) return sendJson(res, 400, { error: 'Invalid log-level payload' }), true;
      const patch = body as Record<string, unknown>;
      for (const [plugin, level] of Object.entries(patch)) {
        const normalized = typeof level === 'string' ? level.toLowerCase() : '';
        if (!['debug', 'info', 'warn', 'error'].includes(normalized)) {
          return sendJson(res, 400, { error: `Unsupported log level for "${plugin}": ${String(level)}` }), true;
        }
        logs.setLevel(plugin, normalized as never);
      }
      sendJson(res, 200, { ok: true, levels: logs.listLevels() });
      return true;
    } catch (err) {
      sendBodyError(res, err);
      return true;
    }
  }
  if (pathname === '/api/logs' && method === 'DELETE') { api.logs.length = 0; sendJson(res, 200, { ok: true }); return true; }
  return false;
}
