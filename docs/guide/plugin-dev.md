# 快速开始与生命周期

Kenshio 的业务插件直接放在仓库根目录的 `plugins/` 目录下，使用原生 TypeScript（Node.js ≥ 22.18 类型剥离）编写，**无需额外编译步骤**，保存后在 WebUI 点击「热重载」或聊天发送 `/reload` 即可零停机生效。

## 核心规则

编写插件前先记住四条铁律（开发期由 `npm run check` 强制检查）：

1. **统一从 `#kenshio/sdk` 导入**：业务插件禁止用相对路径深引 `src/ledger/**`、`src/engine/**`、`src/runtime/**`。
2. **相对导入必须带 `.ts` 后缀**：例如 `import { helper } from './helper.ts'`。
3. **禁止破坏类型剥离语法**：禁用 `enum`、`namespace` 与构造函数参数属性，且不要使用显式 `any`。
4. **严禁直接 SQL 操作 11 张核心认知与媒体表**：读取记忆请使用只读服务 `ctx.cognitive` / `ctx.media`，插件私有数据放在自己的插件目录中。

## 文件形态

- **单文件插件**：适合中小型功能，直接放在 `plugins/tool-hello.ts`。
- **目录插件**：需要拆分多个模块时，放在 `plugins/ext-demo/index.ts`（`index.ts` 为入口）。

[受管目录包](../plugin-packages.md)支持静态配置、先预审后安装。随仓模块用 `definePlugin(name, inject, setup)` 生成同一入口，`mountPackage` 负责聚合装配。

## 最小可运行插件

新建 `plugins/tool-hello.ts`：

```ts
import { Context, pluginLogger, type PluginConfigSchema } from '#kenshio/sdk';

export const name = 'tool-hello';
export const inject = { required: ['pipeline'] };

export const schema: PluginConfigSchema = {
  title: '问候示例插件',
  fields: {
    prefix: { type: 'string', label: '回复前缀', default: '你好' },
  },
};

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  const log = pluginLogger(ctx, name);

  ctx.pipeline.registerTool({
    name: 'say_hello',
    slashCommand: 'hello',
    triggers: ['打招呼', '问好'],
    scope: 'all',
    description: '向指定对象发送友好问候',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '称呼对象' },
      },
      required: ['target'],
    },
    async execute(args) {
      const target = String(args.target ?? '朋友');
      return `${String(config.prefix ?? '你好')}，${target}！`;
    },
  });

  log.info('问候示例插件已就绪');
}
```

## 依赖注入（`inject`）与生命周期清理（`ctx.effect`）

Kenshio 基于 栞汐原生 TypeScript 宿主，所有定时器和资源都应通过 `ctx.effect` 注册清理函数，这样在插件停用、热重载或退出时不会泄漏句柄：

```ts
export const inject = {
  required: ['pipeline'],
  optional: ['llm', 'storage', 'webui', 'platform'],
};

export function apply(ctx: Context): void {
  const timer = setInterval(() => {
    // 定期维护逻辑
  }, 60_000);
  timer.unref?.();

  // 插件重载或停用时自动触发清理
  ctx.effect(() => () => {
    clearInterval(timer);
  });
}
```

## 专题阅读地图

- 编写斜杠指令、按需工具、守卫与多轮等待器：**[指令、工具与多轮等待器](#plugin-tools)**
- 发送图文/语音/交互卡片与右侧工作台产物：**[消息收发与交互产物](#plugin-messaging)**
- 声明配置表单（含模型/人格/作用域选择器）与原子存储：**[配置表单、存储与日志](#plugin-config-storage)**
- 调用模型、结构化判断、只读认知账本与后台任务：**[调用 AI、认知账本与任务](#plugin-ai-jobs)**
- 注册插件 HTTP API 与独立控制台扩展页：**[WebUI 路由与扩展页](#plugin-webui)**
