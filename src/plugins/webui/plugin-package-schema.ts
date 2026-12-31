import fs from 'node:fs';
import path from 'node:path';
import type { PluginConfigSchema, SchemaField } from '../../contracts.ts';
import { pluginConfigNumberError } from '../../plugin-config-number.ts';
import { findReservedKey, isSchemaFieldValueValid } from '../../plugin-kit.ts';
import { assertSafePluginFile } from '../../runtime/plugin-targets.ts';
import { MODEL_TASK_ROLES } from '../../shared/model-roles.ts';
import { assertContractVersion } from './plugin-manifest.ts';

const MAX_JSON = 128 * 1024;
const SCHEMA_FILE = '_conf_schema.json';
const decoder = new TextDecoder('utf-8', { fatal: true });

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function json(bytes: Uint8Array, file: string): Record<string, unknown> {
  if (bytes.length > MAX_JSON) throw new Error(`${file} 超过 128 KiB`);
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (record(value) && !findReservedKey(value)) return value;
  } catch { /* Never echo JSON fragments containing credentials. */ }
  throw new Error(`${file} 必须是有效的 UTF-8 JSON 对象`);
}

function text(value: unknown, key: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Error(`无效的插件字段：${key}`);
  return value.trim();
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function validValue(field: SchemaField, value: unknown): boolean {
  switch (field.type) {
    case 'model': return record(value) && typeof value.uid === 'string' && (value.params === undefined || record(value.params));
    case 'number': return !pluginConfigNumberError(field, value);
    case 'boolean': return typeof value === 'boolean';
    case 'select': return typeof value === 'string' && field.options.includes(value);
    case 'string[]': return strings(value);
    case 'string': case 'textarea': return typeof value === 'string';
    default: return isSchemaFieldValueValid(field, value);
  }
}

export function assertCurrentConfig(schema: PluginConfigSchema | undefined, config: Record<string, unknown>, source = 'Schema'): void {
  if (findReservedKey(config)) throw new Error('插件配置包含保留键');
  for (const [key, value] of Object.entries(config)) {
    if (!schema || !Object.hasOwn(schema.fields, key) || !validValue(schema.fields[key], value)) {
      throw new Error(`插件配置与当前 ${source} 不符：${key}`);
    }
  }
}

export function assertPackageConfig(schema: PluginConfigSchema, config: Record<string, unknown>): void {
  assertCurrentConfig(schema, config, SCHEMA_FILE);
}

/** Normalize declarative fields only. Do not pass arbitrary package JSON through to Studio. */
function parseField(key: string, raw: unknown): SchemaField {
  const invalid = new Error(`${SCHEMA_FILE} 字段无效：${key}`);
  if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/.test(key) || key in Object.prototype || !record(raw)) throw invalid;
  const label = text(raw.label, key, 200);
  const { help, type } = raw;
  if (raw.requiresRestart !== undefined && typeof raw.requiresRestart !== 'boolean') throw invalid;
  if (raw.secret !== undefined && typeof raw.secret !== 'boolean') throw invalid;
  if (raw.advanced !== undefined && typeof raw.advanced !== 'boolean') throw invalid;
  const base = {
    label,
    ...(raw.requiresRestart === true ? { requiresRestart: true } : {}),
    ...(help !== undefined ? { help: text(help, key, 1000) } : {}),
    ...(raw.group !== undefined ? { group: text(raw.group, key, 100) } : {}),
    ...(raw.advanced === true ? { advanced: true } : {}),
  };
  let field: SchemaField;
  const secret = raw.secret ? { secret: true } : {};
  if (raw.secret && raw.default !== undefined && raw.default !== '' && !(Array.isArray(raw.default) && raw.default.length === 0)) throw invalid;
  switch (type) {
    case 'string': case 'textarea': case 'string[]': field = { ...base, ...secret, type }; break;
    case 'boolean': field = { ...base, type }; break;
    case 'json': case 'persona': field = { ...base, type }; break;
    case 'scope': {
      if (raw.multiple !== undefined && typeof raw.multiple !== 'boolean') throw invalid;
      field = { ...base, type, multiple: raw.multiple };
      break;
    }
    case 'model': {
      field = { ...base, type, default: { uid: '' } };
      if (raw.modelFilter !== undefined) {
        if (!record(raw.modelFilter)) throw invalid;
        const filter = raw.modelFilter;
        const task = MODEL_TASK_ROLES.find((role) => role === filter.task);
        if ((filter.task !== undefined && !task) || (filter.capability !== undefined && typeof filter.capability !== 'string')) throw invalid;
        field.modelFilter = { task, capability: filter.capability };
      }
      break;
    }
    case 'number': {
      const { min, max, integer } = raw;
      if ((min !== undefined && (typeof min !== 'number' || !Number.isFinite(min)))
        || (max !== undefined && (typeof max !== 'number' || !Number.isFinite(max)))
        || (min !== undefined && max !== undefined && min > max)
        || (integer !== undefined && typeof integer !== 'boolean')) throw invalid;
      field = { ...base, type, min, max, integer: integer === true };
      if (raw.slider !== undefined) {
        if (!record(raw.slider)) throw invalid;
        const { min: low, max: high, step } = raw.slider;
        if (typeof low !== 'number' || typeof high !== 'number' || !Number.isFinite(low) || !Number.isFinite(high) || low >= high
          || (step !== undefined && (typeof step !== 'number' || !Number.isFinite(step) || step <= 0))) throw invalid;
        field.slider = { min: low, max: high, step };
      }
      break;
    }
    case 'select': {
      const { options, labels } = raw;
      if (!strings(options) || !options.length || options.length > 256 || new Set(options).size !== options.length
        || (labels !== undefined && (!strings(labels) || labels.length !== options.length))) throw invalid;
      field = { ...base, type, options, labels };
      break;
    }
    default: throw invalid;
  }
  const allowed = new Set([...Object.keys(field), 'default', 'requiresRestart', 'advanced']);
  if (type === 'string' || type === 'textarea' || type === 'string[]') allowed.add('secret');
  if (Object.keys(raw).some((name) => !allowed.has(name))) throw invalid;
  if (raw.default !== undefined) {
    if (!validValue(field, raw.default)) throw invalid;
    field.default = raw.default;
  }
  return field;
}

/** Native modules are imported as JavaScript and can bypass the SDK's field types. */
export function assertModuleSchema(schema: PluginConfigSchema | undefined): void {
  if (schema === undefined) return;
  if (!record(schema) || !record(schema.fields) || typeof schema.title !== 'string'
    || Object.keys(schema).some(key => key !== 'title' && key !== 'fields')) throw new Error('插件 Schema 格式无效');
  for (const [key, value] of Object.entries(schema.fields)) parseField(key, value);
}

function parseSchema(bytes: Uint8Array): PluginConfigSchema {
  const raw = json(bytes, SCHEMA_FILE);
  const { fields } = raw;
  if (Object.keys(raw).some(key => key !== 'title' && key !== 'fields')) throw new Error(`${SCHEMA_FILE} 格式无效`);
  if (!record(fields) || !Object.keys(fields).length || Object.keys(fields).length > 128) throw new Error(`${SCHEMA_FILE} 应有 1 至 128 个字段`);
  return {
    title: text(raw.title, 'title', 120),
    fields: Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, parseField(key, value)])),
  };
}

function parsePackageManifest(raw: Record<string, unknown>) {
  const { id, permissions, minCoreVersion } = raw;
  if (typeof id !== 'string' || id.length > 80 || id in Object.prototype || id === 'prototype'
    || /(?:\.ts|\.)$/i.test(id) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)
    || assertSafePluginFile(`${id}/index.ts`) !== `${id}/index.ts`) throw new Error('plugin.json 缺少有效的插件 id');
  if (!strings(permissions) || permissions.length > 64 || new Set(permissions).size !== permissions.length
    || !permissions.every((item) => /^[a-zA-Z][a-zA-Z0-9:._-]{0,79}$/.test(item))) throw new Error('plugin.json 必须声明 permissions 字符串数组');
  assertContractVersion(minCoreVersion);
  if (Object.keys(raw).some(key => !['id', 'permissions', 'minCoreVersion', 'version', 'author', 'description', 'repo'].includes(key))) {
    throw new Error('plugin.json 包含未知字段');
  }
  const manifest = {
    id, permissions, minCoreVersion,
    version: text(raw.version, 'version', 64), author: text(raw.author, 'author', 120),
    description: text(raw.description, 'description', 500),
    ...(raw.repo !== undefined ? { repo: text(raw.repo, 'repo', 300) } : {}),
  };
  return manifest;
}

export function parsePackageFiles(files: Map<string, Uint8Array>) {
  const metadata = files.get('plugin.json');
  const entry = files.get('index.ts');
  if (!metadata || !entry || !decoder.decode(entry).trim()) throw new Error('插件目录必须包含 plugin.json 和非空 UTF-8 index.ts');
  const manifest = parsePackageManifest(json(metadata, 'plugin.json'));
  const schema = files.get(SCHEMA_FILE);
  return { manifest, schema: schema && parseSchema(schema) };
}

/** Only plain TS source directories may omit package metadata. */
export function readPackageDirectory(dir: string, id: string) {
  const read = (name: string) => {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.size > MAX_JSON) throw new Error(`无效的插件文件：${name}`);
    return fs.readFileSync(file);
  };
  const schema = read(SCHEMA_FILE);
  const metadata = read('plugin.json');
  if (!metadata && !schema) return;
  if (!metadata) throw new Error('插件包缺少 plugin.json');
  const manifest = parsePackageManifest(json(metadata, 'plugin.json'));
  if (manifest.id !== id) throw new Error('插件目录与 plugin.json 的 id 不一致');
  return { manifest, schema: schema && parseSchema(schema) };
}
