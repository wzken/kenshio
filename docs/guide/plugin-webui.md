# WebUI 路由与扩展页

插件只需参数设置时，使用[声明式表单](./plugin-config-storage.md)即可。需要统计、列表或交互操作时，再为插件注册独立路由与扩展页。下面以 `ext-demo` 为例，两个路由都只返回演示数据，不写入磁盘。

## 1. 注册插件后端 API（`ctx.webui.registerRoute`）

扩展插件路由挂载在 `/api/ext/<pluginName>/*`。WebUI 负责请求来源检查、会话鉴权与扩展身份限制。插件仍要核对资源归属和允许的操作，不能把页面上的隐藏按钮当作权限控制。控制台登录与聊天中的 Bot 管理员身份不是同一套判断。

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

在同一个 `apply` 中添加以下注册代码，启用后从插件卡片打开页面。示例通过 `html` 提供页面正文。

```ts
ctx.webui.registerPage({
  pluginName: name,
  title: '演示工作台',
  group: 'extension',
  icon: '🔧',
  html: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>演示工作台</title><main><h1>演示工作台</h1></main></html>',
});
```

- 也可以把 `html` 换成 `htmlFile: 'plugins/ext-demo/panel.html'`。相对于应用根目录，在插件目录内放置页面，配套静态资源放在同级的 `panel.assets/` 中。
- 静态 HTML 运行在无 `allow-same-origin` 的沙箱 iframe 中。通过 `window.KenshioBridge.apiGet('summary')` 等桥接调用访问自己的扩展路由。宿主会附带 `X-Kenshio-Ext-Plugin`，服务端会校验该请求是否属于同一个插件。
- 内置 React 页面通过 `view` 指定前端已注册的视图键。新增内置视图需要更新主控制台的视图注册表并重新构建前端。

## 3. 绑定插件生命周期

必须在线的服务通过插件的 `inject` 声明。若插件没有 WebUI 也能工作，在 `ctx.inject(['webui'], child => { ... })` 内使用 `child.webui` 注册界面和路由。WebUI 上线时宿主激活这个子作用域，依赖消失时自动释放。`registerPage`、`registerRoute` 和 `registerAction` 都应由所有者的上下文调用。注册随作用域自动撤销，也可调用返回的清理函数提前撤销。

异步操作使用同一个 fiber 持有的 `AbortController`，将信号传给底层 I/O，并在每次写入前检查 `signal.throwIfAborted()`。把未结算的 Promise 放进集合，释放时先中止并清除定时器，再用 `Promise.allSettled` 等待。完整示例见 [webui-example.ts](../../examples/webui-example.ts)，配套页面见 [example-panel.html](../../examples/ui/example-panel.html)。

## 4. 提交前自检

开发或修改插件完成后，在仓库根目录运行交付门禁确认全部通过：

```bash
npm run check
```

再在开发实例中打开扩展页，核对 GET 返回值和非法请求的 400 响应；停用后确认页面消失、路由不再响应，再次启用时没有重复注册。HTML 页面的隔离只作用于浏览器，后端 TypeScript 仍是进程内受信代码。
