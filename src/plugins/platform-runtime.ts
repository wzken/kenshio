import { pluginLogger, type Context } from '../contracts.ts';
import { createPlatformManager } from '../runtime/platform-manager.ts';

export const name = 'platform-runtime';
export const provide = 'platform';
export const inject = ['storage', 'sessionAccess'];

export interface PlatformRuntimeConfig {
  maxInboundAudioBytes?: number;
}

export function apply(ctx: Context, options: PlatformRuntimeConfig = {}): void {
  const log = pluginLogger(ctx, 'platform');
  const platform = createPlatformManager({
    db: ctx.storage.db,
    log: { warn: (message, error) => log.warn(message, error) },
    ...(options.maxInboundAudioBytes ? { maxInboundAudioBytes: options.maxInboundAudioBytes } : {}),
  });
  ctx.provide('platform', platform);
  const privacy = ctx.sessionAccess.privacy;
  ctx.effect(() => platform.onNotice((notice) => {
    const { revoked } = privacy.handleNotice(notice);
    if (revoked > 0) log.info(`[privacy] group_decrease 已收权 ${revoked} 条成员别名`);
  }));
}
