import type { Context } from '../contracts.ts';
import path from 'node:path';
import { createUpdateService } from '../runtime/update-service.ts';
import { updateWork } from '../runtime/update-idle.ts';
import { readUpdateBuild } from './webui/version.ts';
import { startBackgroundJobs, type BackgroundJobsOptions } from '../runtime/background-jobs.ts';
import { pluginLogger } from '../plugin-kit.ts';

export const name = 'maintenance-runtime';
export const inject = ['storage', 'media'];
export type Config = Omit<BackgroundJobsOptions, 'db' | 'media' | 'log'>;

export function apply(ctx: Context, config: Config): void {
  const log = pluginLogger(ctx, name);
  const root = path.dirname(config.dataDir ?? ctx.storage.dataDir);
  const disabled = ctx.get('lifecycle')?.safeMode !== false || ctx.get('webui')?.isAuthDisabled() === true;
  const updates = createUpdateService({ root, current: readUpdateBuild(root), safeMode: disabled });
  ctx.provide('updates', Object.freeze({ act: updates.act, status: updates.status }));
  ctx.on('bot/before-shutdown', async () => updates.stop());
  ctx.effect(() => updates.stop);
  if (!process.env.VITEST && process.env.KENSHIO_SMOKE_EXIT !== '1') updates.start();
  const jobs = startBackgroundJobs({
    ...config,
    work: updateWork(ctx),
    db: ctx.storage.db,
    media: ctx.media,
    log: { info: (message) => log.info(message), warn: (message, error) => log.warn(message, error) },
  });
  ctx.on('bot/before-shutdown', jobs.stop);
  ctx.effect(() => jobs.stop);
}
