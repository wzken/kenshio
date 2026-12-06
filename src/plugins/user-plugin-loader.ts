import type { Context } from '../contracts.ts';

export const name = 'user-plugin-loader';
export const inject = ['pluginManager'];

export async function apply(ctx: Context): Promise<void> {
  await ctx.pluginManager.loadAllUserPlugins();
}
