export const BUILTIN_VIEW_KEYS = [
  'cron',
  'knowledge-base',
  'persona-center',
  'qq-social',
  'research',
  'subagent',
  'tts',
  'workspace',
] as const;

export type BuiltinViewKey = (typeof BUILTIN_VIEW_KEYS)[number];

export function isBuiltinViewKey(value: string | undefined): value is BuiltinViewKey {
  return Boolean(value) && (BUILTIN_VIEW_KEYS as readonly string[]).includes(value as string);
}

/** 宿主只认识插件元数据声明的视图键，不认识具体插件 ID。 */
export function resolveBuiltinViewKey(page: { pluginName: string; view?: string }): BuiltinViewKey | null {
  return isBuiltinViewKey(page.view) ? page.view : null;
}
