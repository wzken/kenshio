import { pluginConfigNumberError } from '../../../src/plugin-config-number.ts';
import type { PluginConfigSchema, SchemaField } from '../types.ts';

/** 与后端一致：secret 字段回传此值表示保留磁盘上的真实值。 */
export const SECRET_KEEP_SENTINEL = '__KENSHIO_KEEP__';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isJsonValue(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.every((item) => isJsonValue(item, seen));
    if (!isPlainObject(value)) return false;
    return Object.values(value).every((item) => isJsonValue(item, seen));
  } finally {
    seen.delete(value);
  }
}

function schemaFieldError(field: SchemaField, value: unknown): string | null {
  if ('secret' in field && field.secret === true && value === SECRET_KEEP_SENTINEL) return null;
  switch (field.type) {
    case 'string':
    case 'textarea':
    case 'select':
      return typeof value === 'string' ? null : '必须为文本';
    case 'string[]':
      return Array.isArray(value) && value.every((item) => typeof item === 'string')
        ? null
        : '必须为文本列表';
    case 'number':
      return pluginConfigNumberError(field, value);
    case 'boolean':
      return typeof value === 'boolean' ? null : '必须为布尔值';
    case 'model':
      return isPlainObject(value)
        && typeof value.uid === 'string'
        && (value.params === undefined || isPlainObject(value.params))
        ? null
        : '必须为包含 uid 的模型对象';
    case 'persona':
      return typeof value === 'string' && value.length <= 128
        ? null
        : '必须为不超过 128 个字符的文本';
    case 'scope':
      if (field.multiple === true) {
        return Array.isArray(value) && value.every((item) => typeof item === 'string')
          ? null
          : '必须为文本列表';
      }
      return typeof value === 'string' ? null : '必须为文本';
    case 'json':
      return isJsonValue(value) ? null : '必须为合法 JSON 值';
    default:
      return '字段类型不受支持';
  }
}

/** 校验插件配置草稿中所有已提供的字段；缺失字段交给服务端默认值处理。 */
export function validatePluginConfigDraft(
  schema: PluginConfigSchema | undefined,
  value: unknown,
): string | null {
  if (!isPlainObject(value)) return '配置内容必须是 JSON 对象';
  if (!schema) return null;
  for (const [key, field] of Object.entries(schema.fields)) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
    const error = schemaFieldError(field, value[key]);
    if (error) return `字段「${field.label || key}」(${key}) ${error}`;
  }
  return null;
}

/**
 * 保存前的基本结构校验。这里与后端 PUT 的硬校验保持一致，
 * 避免用户先经历一次网络往返才看到可修复的格式错误。
 */
export function validateConfigShape(
  fileName: string,
  value: unknown,
  pluginSchema?: PluginConfigSchema,
  schemasById?: ReadonlyMap<string, PluginConfigSchema>,
): string | null {
  if (fileName === 'system.json') {
    return isPlainObject(value) ? null : `${fileName} 必须是 JSON 对象`;
  }
  if (fileName === 'plugin-configs.json') {
    if (!isPlainObject(value)) return `${fileName} 必须是 JSON 对象`;
    for (const [id, entry] of Object.entries(value)) {
      if (!isPlainObject(entry)) return `插件「${id}」的配置项必须是 JSON 对象`;
      if (!Object.hasOwn(entry, 'config')) continue;
      const error = validatePluginConfigDraft(schemasById?.get(id), entry.config);
      if (error) return `插件「${id}」${error}`;
    }
    return null;
  }
  if (fileName === 'admins.json') {
    if (!Array.isArray(value)) return 'admins.json 必须是管理员数组';
    return value.every((item) =>
      isPlainObject(item) && typeof item.platform === 'string' && typeof item.uid === 'string',
    )
      ? null
      : 'admins.json 的每一项都必须包含文本 platform 与 uid';
  }
  if (fileName.startsWith('plugin:')) {
    if (!isPlainObject(value)) return '插件配置必须是 JSON 对象';
    return validatePluginConfigDraft(pluginSchema, value);
  }
  return null;
}
