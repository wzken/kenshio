import type { Context, PluginConfigSchema } from '../contracts.ts';
import { bundleOf } from '../shared/bundles.ts';

type Dependencies = string[] | { required: string[]; optional?: string[] };
interface Member {
  name: string;
  inject: Dependencies;
  schema?: PluginConfigSchema;
  apply(ctx: Context, config: Record<string, unknown>): unknown;
}

/** The same entry point works as a checkout module or a member of a ZIP package. */
export function definePlugin<Name extends string, D extends Dependencies, F extends Member['apply']>(
  name: Name, inject: D, setup: F,
) {
  const required = Array.isArray(inject) ? inject : inject.required;
  const optional = Array.isArray(inject) ? [] : inject.optional ?? [];
  const keys = [...required, ...optional];
  if (!/^[\w-][\w.-]*$/.test(name) || name.includes('..') || keys.some(key => !key) || new Set(keys).size !== keys.length) {
    throw new Error(`Invalid module definition: ${name}`);
  }
  return { name, inject, apply: setup, packageId: bundleOf(name, false)?.id ?? name };
}

/** One install/configuration unit, distinct command owners and cleanup scopes.
 * Keep a stable key prefix across reorderings and additions to the package. */
export function packageFields(members: readonly Member[]): PluginConfigSchema['fields'] {
  const fields: PluginConfigSchema['fields'] = {};
  for (const member of members) {
    const group = member.schema?.title ?? member.name;
    fields[`${member.name}__active`] = { type: 'boolean', label: '启用该模块', default: true, group };
    for (const [name, field] of Object.entries(member.schema?.fields ?? {})) {
      const key = `${member.name}__${name}`;
      if (Object.hasOwn(fields, key)) throw new Error(`Duplicate package setting: ${key}`);
      fields[key] = { ...field, group: field.group ? `${group} / ${field.group}` : group };
    }
  }
  return fields;
}

export async function mountPackage(ctx: Context, members: readonly Member[], config: Record<string, unknown>) {
  const seen = new Set<string>();
  const installed = new Set(ctx.get('pluginManager')?.list().map(({ file }) => file.split('/')[0].replace(/\.ts$/, '')));
  for (const { name } of members) {
    if (seen.has(name) || installed.has(name) || [...ctx.registry.values()].some(r => r.name === name)) {
      throw new Error(`模块 ${name} 已存在，不能重复装配`);
    }
    seen.add(name);
  }
  for (const member of members) {
    const prefix = `${member.name}__`;
    if (config[`${prefix}active`] === false) continue;
    const options: Record<string, unknown> = { __dataDir: config.__dataDir, __rootDir: config.__rootDir };
    for (const [key, field] of Object.entries(member.schema?.fields ?? {})) {
      const value = config[prefix + key] ?? field.default;
      if (value !== undefined) options[key] = structuredClone(value);
    }
    await ctx.plugin(member, options);
  }
}
