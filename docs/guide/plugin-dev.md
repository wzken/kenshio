# 插件开发指南

Kenshio 采用纯 ESM + Node.js 22 原生 TypeScript 类型剥离架构，业务插件直接放在仓库根目录的 `plugins/` 文件夹下，**无需构建、无需编译**，在 WebUI 点一下 **「热重载」** 即可生效。

## 1. 准备工作与规范红线

编写插件前只需记住 4 条硬规范（由 `npm run check` 自动门禁检查）：

1. **统一从 `#kenshio/sdk` 导入**：业务插件禁止相对路径深引 `src/` 内部文件，所有类型、上下文与工具辅助函数均从 `#kenshio/sdk` 导入。
2. **Node 22 可擦除 TS 语法**：禁用 `enum`、`namespace` 与构造函数参数属性（`constructor(private x: number)`）；内部相对导入必须带 `.ts` 扩展名；禁止显式 `any`。
3. **只读认知账本（`ISOL-01`）**：业务插件不得直接向 SQLite 核心表 `atoms` / `links` 写原生 SQL，私有数据存放在 `data/plugin-data/<插件名>/`。
4. **隐私与安全**：任何外网请求使用 `#kenshio/sdk` 导出的 `isIpLiteral` / `isPrivateAddress` / `resolveHostAddresses` 防 SSRF；所有守卫与权限判断遵循 fail-closed。

## 2. 15 行编写第一个插件（Hello World）

在 `plugins/` 目录下新建 `ext-hello.ts`：

```ts
import type { Context, PluginConfigSchema } from '#kenshio/sdk';

export const name = 'ext-hello';
export const inject = ['pipeline', 'logs'] as const;

export const schema: PluginConfigSchema = {
  title: '打招呼示例',
  fields: {
    greeting: {
      type: 'string',
      label: '问候语',
      default: '你好，我是栞汐！',
      help: '调用 /hello 或由模型触发工具时返回的前缀。',
    },
  },
};

export function apply(ctx: Context, config: { greeting?: string } = {}): void {
  const log = ctx.logs.forPlugin(name);
  const greeting = config.greeting?.trim() || '你好，我是栞汐！';

  ctx.pipeline.registerTool(
    {
      name: 'say_hello',
      description: '向指定对象发送一句友好问候',
      slashCommand: 'hello',
      triggers: ['打招呼', '问候'],
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: '称呼对象，可留空' },
        },
      },
    },
    async (args, event) => {
      const who = String(args.target ?? '').trim() || event.senderName || '朋友';
      log.info(`向 ${who} 发送问候`);
      return `${greeting} 很高兴见到你，${who}。`;
    },
  );
}
```

保存后打开 WebUI **「插件与能力」**，刷新即可看到 `ext-hello`：
- 启用后发送 `/hello 小明`，0 Token 直通返回；
- 在聊天里说「帮我跟大家打个招呼」，大模型也会按需调用 `say_hello` 工具；
- 点击 **「参数配置」** 可直接修改 `问候语`（保存自动热重载）或单独调整本插件的 **日志级别**（立即生效）。

## 3. 常用核心能力速查

### 自动生成可视化配置表单（`schema`）
支持 `string`、`textarea`、`number`（可配 `slider`）、`boolean`、`select`、`string[]`、`model` 等字段类型，并支持通过 `group: '分组名'` 自动分组、通过 `secret: true` 自动脱敏密钥（永不明文回传前端）。

### 分级日志与自动脱敏（`ctx.logs`）
```ts
const log = ctx.logs.forPlugin(name);
log.debug('仅在将本插件调为 debug 级别时输出');
log.info('同步完成', { count: 12 });
log.warn('上游超时，已降级');
log.error('执行失败', err);
```
日志会自动带上 `[plugin:<name>]` 前缀、屏蔽 `Bearer` / `sk-*` / `apiKey` 等敏感信息，同时推送到 WebUI **「实时日志」** 并按天落盘到 `data/logs/`。

### 单调工具守卫（`ctx.bail('tools/guard')`）
如果插件需要在任意工具执行前做强制安全拦截，订阅 `tools/guard`（同步返回 `{ deny: '原因' }` 即立即一票否决，后续钩子无法覆盖放行）：

```ts
ctx.on('tools/guard', (exec) => {
  if (exec.name === 'dangerous_op' && !exec.isAdmin) {
    return { deny: '仅管理员可执行该高危工具' };
  }
  return undefined;
});
```

### 注册私有 WebUI 接口与扩展页
如果插件需要后台接口（自动挂载到 `/api/ext/<插件名>/...` 并自带鉴权与作用域隔离）：

```ts
ctx.webui.registerRoute(name, 'GET', '/status', () => ({
  ok: true,
  now: Date.now(),
}));
```
完整示例可参考仓库内的 `examples/tool-example.ts`、`examples/webui-example.ts` 与 `examples/cron-example.ts`，全部公开契约见 `docs/PLUGIN-CONTRACT.md`。

## 4. 调试、热重载与测试

- **一键热重载**：修改 `plugins/ext-*.ts` 后，到 WebUI **「插件与能力」** 点「热重载」，或在聊天里发 `/reload <插件名>`。
- **编写单测**：在 `tests/plugins/` 下新建 Vitest 用例，直接构造 `new Context()` 挂载 `pipeline` + 你的插件即可离线验证，最后运行：

```bash
npm run check
```
门禁会自动校验前后端 TypeScript 类型、全部 Vitest 单测、80 场景 Eval 基线、Lint 预算与契约同步。
