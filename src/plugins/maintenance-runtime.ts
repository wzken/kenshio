import type { Context } from '../contracts.ts';
import { startBackgroundJobs, type BackgroundJobsOptions } from '../runtime/background-jobs.ts';
import { pluginLogger } from '../plugin-kit.ts';

export const name = 'maintenance-runtime';
export const inject = ['storage', 'media'];
export type Config = Omit<BackgroundJobsOptions, 'db' | 'media' | 'log'>;

export function apply(ctx: Context, config: Config): void {
  const log = pluginLogger(ctx, name);
  const jobs = startBackgroundJobs({
    ...config,
    db: ctx.storage.db,
    media: ctx.media,
    log: { info: (message) => log.info(message), warn: (message, error) => log.warn(message, error) },
  });
  ctx.on('bot/before-shutdown', jobs.stop);
  ctx.effect(() => jobs.stop);
}
