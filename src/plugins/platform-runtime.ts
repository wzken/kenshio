import { pluginLogger, type Context, type PlatformManager } from '../contracts.ts';
import { createPlatformManager } from '../runtime/platform-manager.ts';
import type { InboundEnricherOptions } from '../runtime/media-ingest.ts';

export const name = 'platform-runtime';
export const provide = 'platform';
export const inject = ['storage', 'cognitive'];

export interface PlatformRuntimeConfig {
  maxInboundAudioBytes?: number;
}

function pttTextOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ['text', 'ptt_text'] as const) {
    const text = record[key];
    if (typeof text === 'string' && text.trim()) return text.trim();
  }
  for (const key of ['data', 'result'] as const) {
    const text = pttTextOf(record[key]);
    if (text) return text;
  }
  return undefined;
}

export function createPttTextFetcher(platform: PlatformManager): NonNullable<InboundEnricherOptions['fetchPttText']> {
  return async ({ impulse, signal }) => {
    if (!impulse.adapterId || !impulse.messageId) return undefined;
    const result = await platform.callRawAction(
      impulse.adapterId,
      'fetch_ptt_text',
      { message_id: /^-?\d+$/.test(impulse.messageId) ? Number(impulse.messageId) : impulse.messageId },
      { timeoutMs: 3000, signal },
    );
    return pttTextOf(result);
  };
}

export function apply(ctx: Context, options: PlatformRuntimeConfig = {}): void {
  const log = pluginLogger(ctx, 'platform');
  const platform = createPlatformManager({
    db: ctx.storage.db,
    log: { warn: (message, error) => log.warn(message, error) },
    ...(options.maxInboundAudioBytes ? { maxInboundAudioBytes: options.maxInboundAudioBytes } : {}),
  });
  ctx.provide('platform', platform);
  const privacy = ctx.cognitive.privacy;
  ctx.effect(() => platform.onNotice((notice) => {
    const { revoked } = privacy.handleNotice(notice);
    if (revoked > 0) log.info(`[privacy] group_decrease 已收权 ${revoked} 条成员别名`);
  }));
}
