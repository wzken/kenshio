# WebUI 路由与扩展页

如果你的插件需要提供后台统计、管理接口或专属操作页面，可以通过 `ctx.webui` 安全接入主控制台。

## 1. 注册插件后端 API（`ctx.webui.registerRoute`）

所有插件路由会自动挂载在 `/api/ext/<pluginName>/*` 下，由 WebUI 单一入口统一执行管理员会话鉴权、Host 白名单与同源 CSRF 校验，插件无需重复实现鉴权：

```ts
import { Context, type WebuiRequest, type WebuiResponse } from '#kenshio/sdk';

export const name = 'ext-demo';
export const inject = { required: ['webui'] };

export function apply(ctx: Context): void {
  // 实际地址：GET /api/ext/ext-demo/summary
  ctx.webui.registerRoute(name, 'GET', '/summary', () => {
    return { ok: true, count: 42 };
  });

  // 实际地址：POST /api/ext/ext-demo/items/:id
  ctx.webui.registerRoute(name, 'POST', '/items/:id', (req: WebuiRequest, res?: WebuiResponse) => {
    const id = String(req.params?.id ?? '').trim();
    const title = String(req.body?.title ?? '').trim();
    if (!id || !title) {
      res?.writeHead?.(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res?.end?.(JSON.stringify({ ok: false, error: 'id 与 title 不能为空' }));
      return undefined;
    }
    return { ok: true, id, title };
  });
}
```

### 路由编写规范
- 永远对 `req.params`、`req.query`、`req.body` 做显式校验；非法参数返回 `400` 与可读提示。
- **绝不把 API Key、Token、内部错误堆栈或宿主机绝对路径直接返回给前端**。

## 2. 注册独立扩展页（`ctx.webui.registerPage`）

插件可以在侧边栏「扩展工作台」注册独立入口：

```ts
ctx.webui.registerPage({
  pluginName: name,
  title: '演示工作台',
  group: 'extension',
  icon: '🔧',
});
```

- 复杂内置业务页建议作为 React 19 组件放在 `web/src/views/extensions/`，随主控制台一起编译、天然复用主题与组件库；
- 独立静态 HTML 扩展页运行在**无 `allow-same-origin`** 的受限沙箱 iframe 中，通过主控制台桥接器调用自己的 `/api/ext/<pluginName>/*` 路由，服务端通过 `X-Kenshio-Ext-Plugin` 头严格禁止跨插件越权访问。

## 3. 提交前自检

开发或修改插件完成后，在仓库根目录运行交付门禁确认全部通过：

```bash
npm run check
```

门禁会自动校验 TypeScript 类型、全量单元测试、离线评估基线、核心表隔离（`ISOL-01`）、契约文档同步与前端无孤儿组件。
