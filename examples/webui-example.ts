/**
 * 示例 3：带独立控制页的插件（受限 iframe + KenshioBridge + 只读路由）。
 *
 * 页面文件见 `examples/ui/example-panel.html`（复制到 `plugins/ui/` 后生效），通过 `data-theme` 自动跟随主控制台明暗。
 */
import { Context, type PluginConfigSchema, type WebuiRequest, type WebuiService } from '../src/contracts.ts';

export const name = 'example-panel';
export const inject: string[] = ['pipeline'];

export const schema: PluginConfigSchema = {
  title: '示例：面板',
  fields: { title: { type: 'string', label: '面板标题', default: '示例面板' } },
};

interface CounterState { clicks: number }

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  const title = typeof config.title === 'string' ? config.title : '示例面板';
  const state: CounterState = { clicks: 0 };

  ctx.inject(['webui'], (subCtx) => {
    const webui = subCtx.webui as WebuiService;
    webui.registerPage({
      pluginName: name,
      title,
      group: 'extension',
      icon: '🧪',
      tooltip: '示例扩展页：读取状态并自增计数',
      htmlFile: 'plugins/ui/example-panel.html',
    });

    // 只读：不要在 GET 里改状态，避免刷新页面就产生副作用
    webui.registerRoute(name, 'GET', '/state', () => ({ ok: true, clicks: state.clicks, title }));

    // 写入：显式 POST，页面实现"点两次确认"再调用
    webui.registerRoute(name, 'POST', '/click', (req: WebuiRequest) => {
      const delta = Number((req.body ?? {}).delta ?? 1);
      state.clicks += Number.isFinite(delta) ? Math.trunc(delta) : 1;
      return { ok: true, clicks: state.clicks };
    });
  });
}
