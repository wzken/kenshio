# WebUI 路由与扩展页

如果你的插件需要提供后台统计、管理接口或专属操作页面，可以通过 `ctx.webui` 安全接入主控制台。

## 1. 注册插件后端 API（`ctx.webui.registerRoute`）

扩展插件路由挂载在 `/api/ext/<pluginName>/*`。WebUI 统一执行管理员会话鉴权、Host 白名单与同源 CSRF 校验。

```ts
import type { Context } from '#kenshio/sdk';

export const name = 'ext-demo';
export const inject = { required: ['webui'] };

export function apply(ctx: Context): void {
  // 实际地址：GET /api/ext/ext-demo/summary
  ctx.webui.registerRoute(name, 'GET', '/summary', () => {
    return { ok: true, count: 42 };
  });

  // 实际地址：POST /api/ext/ext-demo/items/:id
  ctx.webui.registerRoute(name, 'POST', '/items/:id', (req, res) => {
    const id = req.params?.id?.trim();
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (!id || !title) {
      res.writeHead?.(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end?.(JSON.stringify({ ok: false, error: 'id 与 title 必须是非空字符串' }));
      return;
    }
    return { ok: true, id, title };
  });
}
```

### 路由编写规范
- 永远对 `req.params`、`req.query`、`req.body` 做显式校验；非法参数返回 `400` 与可读提示。
- **绝不把 API Key、Token、内部错误堆栈或宿主机绝对路径直接返回给前端**。

## 2. 注册独立扩展页（`ctx.webui.registerPage`）

在同一个 `apply` 中添加以下注册代码，即可在侧边栏「扩展工作台」提供独立入口。示例通过 `html` 提供页面正文。

```ts
ctx.webui.registerPage({
  pluginName: name,
  title: '演示工作台',
  group: 'extension',
  icon: '🔧',
  html: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>演示工作台</title><main><h1>演示工作台</h1></main></html>',
});
```

- 静态页面也可通过 `htmlFile: 'plugins/ext-demo/panel.html'` 从文件加载。路径相对于应用根目录，实际文件需放在插件自身目录（`plugins/` 下，禁止新建已退役的 `plugins/ui/` 目录）。
- 静态 HTML 运行在无 `allow-same-origin` 的沙箱 iframe 中。通过 `window.KenshioBridge.apiGet('summary')` 等桥接调用访问自己的扩展路由。宿主会附带 `X-Kenshio-Ext-Plugin`，服务端会校验该请求是否属于同一个插件。
- 内置 React 页面通过 `view` 指定前端已注册的视图键。新增内置视图需要更新主控制台的视图注册表并重新构建前端。

## 3. 绑定插件生命周期

必须在线的服务通过插件的 `inject` 声明。可以独立运行的插件在 `ctx.inject(['webui'], child => { ... })` 内注册界面和路由。WebUI 上线时 Cordis 激活这段注册，依赖消失时释放对应 fiber。`registerPage`、`registerRoute` 和 `registerAction` 都应由所有者的上下文调用。注册按 fiber 自动撤销，也可调用返回的清理函数提前撤销。

异步操作使用同一个 fiber 持有的 `AbortController`，将信号传给底层 I/O，并在每次写入前检查 `signal.throwIfAborted()`。把未结算的 Promise 放进集合，释放时先中止并清除定时器，再用 `Promise.allSettled` 等待。完整示例见 [webui-example.ts](../../examples/webui-example.ts)，配套页面见 [example-panel.html](../../examples/ui/example-panel.html)。

## 4. 提交前自检

开发或修改插件完成后，在仓库根目录运行交付门禁确认全部通过：

```bash
npm run check
```

门禁会自动校验 TypeScript 类型、全量单元测试、离线评估基线、核心表隔离（`ISOL-01`）、契约文档同步与前端无孤儿组件。
