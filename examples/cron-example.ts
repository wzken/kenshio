/**
 * 示例 2：定时任务插件（每天固定时间跑一次，失败要能看见）。
 *
 * 关键点：定时器回调里 **必须** 用 `void fn().catch(...)`，否则未捕获异常会杀掉进程。
 */
import { Context, pluginLogger, type PluginConfigSchema } from '../src/contracts.ts';

export const name = 'example-daily';
export const inject: string[] = ['platform'];

export const schema: PluginConfigSchema = {
  title: '示例：每日播报',
  fields: {
    enabled: { type: 'boolean', label: '启用', default: true },
    sessionId: { type: 'string', label: '播报到哪个会话', default: '' },
    hour: { type: 'number', label: '每天几点（0-23）', default: 9, slider: { min: 0, max: 23, step: 1 } },
  },
};

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  if (config.enabled === false) return;
  const log = pluginLogger(ctx, name);
  const sessionId = typeof config.sessionId === 'string' ? config.sessionId.trim() : '';
  const hour = Math.min(23, Math.max(0, Number(config.hour) || 9));

  const tick = async (): Promise<void> => {
    if (!sessionId) return;                    // 没配目标就静默跳过，别报错刷屏
    if (new Date().getHours() !== hour) return;
    const platform = ctx.get('platform');
    if (!platform) return;
    const receipt = await platform.deliverToSession('onebot', sessionId, { text: '📅 今日播报（示例）' });
    if (!receipt.ok) throw new Error(receipt.error ?? '播报投递失败');
  };

  const timer = setInterval(() => {
    void tick().catch((err) => log.warn('播报失败', err));   // ← 不挂 catch 会退出进程
  }, 60_000);
  timer.unref?.();
  ctx.effect(() => () => clearInterval(timer));              // 插件卸载时务必清掉
}
