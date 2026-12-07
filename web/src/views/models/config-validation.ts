function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** 模型源码配置的基础结构校验，详细字段规则由服务端校验。 */
export function validateModelsConfigDraft(value: unknown): string | null {
  if (!isPlainObject(value)) return 'endpoints.json 必须是 JSON 对象';
  if (!Array.isArray(value.endpoints) || !value.endpoints.every(isPlainObject)) {
    return 'endpoints 必须是端点对象数组';
  }
  if (
    (value.roles !== undefined && !isPlainObject(value.roles))
    || (value.embedProfiles !== undefined && !isPlainObject(value.embedProfiles))
  ) {
    return 'roles 与 embedProfiles 必须是 JSON 对象';
  }
  if (
    value.overrides !== undefined
    && (!isPlainObject(value.overrides) || !Object.values(value.overrides).every(isPlainObject))
  ) {
    return 'overrides 必须是「模型 UID → 对象」的映射';
  }
  if (
    value.ignoredUids !== undefined
    && (!Array.isArray(value.ignoredUids)
      || !value.ignoredUids.every((uid) => typeof uid === 'string' && uid.trim() !== ''))
  ) {
    return 'ignoredUids 必须是非空模型 UID 文本列表';
  }
  return null;
}
