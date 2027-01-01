# 快速开始与生命周期

这份指南带你在本地开发实例注册 `/hello` 指令，验证回复并修改配置。使用 Node.js ≥ 22.18 的原生 TypeScript 类型剥离，不需要编译插件。动手前先准备一个独立的数据目录：插件与宿主同进程运行，不要在生产实例里试跑未经审查的代码。

## 核心规则

随仓扩展遵循以下约定，第三方目录包也应遵循：

1. **统一从 `#kenshio/sdk` 导入**：业务插件禁止用相对路径深引 `src/ledger/**`、`src/engine/**`、`src/runtime/**`。
2. **相对导入必须带 `.ts` 后缀**：例如 `import { helper } from './helper.ts'`。
3. **仅使用可擦除的类型语法**：类型用 `import type` 引入，避免 `enum`、运行时 `namespace`、构造函数参数属性和显式 `any`。
4. **不直接读写核心认知与媒体表**：经宿主服务按当前会话查询。插件私有数据放在 `data/plugin-data/<插件 ID>/`，不要写进代码目录，更新时整个代码目录都会被替换。

## 文件形态

- **单文件插件**：适合中小型功能，直接放在 `plugins/tool-hello.ts`。
- **目录插件**：需要拆分多个模块时，放在 `plugins/ext-demo/index.ts`（`index.ts` 为入口）。

单文件名或目录名决定 ID，不能彼此重名。只在本地开发时可使用无清单的源码目录。要通过控制台分发，请制作带 `plugin.json` 的[独立目录包](../plugin-packages.md)，在 `_conf_schema.json` 中声明配置，而不是依赖安装器运行源码来解析表单。

## 最小可运行插件

新建 `plugins/tool-hello.ts`：

```ts
import { definePlugin, pluginLogger, type Context, type PluginConfigSchema } from '#kenshio/sdk';

export const { name, inject, apply } = definePlugin('tool-hello', ['pipeline'], setup);

export const schema: PluginConfigSchema = {
  title: '问候示例插件',
  fields: {
    prefix: { type: 'string', label: '回复前缀', default: '你好' },
  },
};

function setup(ctx: Context, config: Record<string, unknown>): void {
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
      const target = typeof args.target === 'string' && args.target.trim() ? args.target.trim() : '朋友';
      return `${String(config.prefix ?? '你好')}，${target}！`;
    },
  });

  log.info('问候示例插件已就绪');
}
```

1. 启动开发实例；若已在运行，刷新控制台的插件列表，找到 `tool-hello` 并按状态启用或热重载。直接投放的源码在首次正常启动时默认加载；控制台新装的目录包则默认停用。
2. 在允许该指令的聊天中发送 `/hello 小林`，预期回复 `你好，小林！`。这是直接执行指令，不依赖模型选择工具。
3. 在「插件」中打开这张卡片的「配置」，把回复前缀改为 `早安` 并保存，再试一次。修改源码后可以热重载已启用的扩展，或由 Bot 管理员发送 `/reload tool-hello.ts`。只发 `/reload` 会列状态，不会重载全部插件。

若没有回复，先看卡片是否运行，再核对「插件 → 能力中心」的指令别名、作用范围和会话规则。查阅[工具与守卫](./plugin-tools.md)了解参数如何传入。

## 依赖注入（`inject`）与生命周期清理（`ctx.effect`）

`inject` 数组等价于 `required` 列表。缺少必需服务时插件等待依赖，服务恢复后可重新激活。可选服务使用 `ctx.get('服务名')` 判断是否可用；如果需要跟随服务上线与下线注册一组能力，使用 `ctx.inject` 创建子作用域。

以下是另一种入口写法，演示如何让定时器随插件停止。不要和上一个示例的同名导出放在同一文件。

```ts
import type { Context } from '#kenshio/sdk';

export const name = 'ext-timer';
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

清除定时器不会取消已经开始的请求。对于异步任务，应把 `AbortSignal` 传到实际 I/O，清理时先中止再等待在途工作结束。已停止的实例不能继续投递、写入或重新注册。

## 专题阅读地图

- [指令、工具与多轮等待器](./plugin-tools.md)
- [消息收发与交互产物](./plugin-messaging.md)
- [配置表单、存储与日志](./plugin-config-storage.md)
- [调用 AI、认知账本与任务](./plugin-ai-jobs.md)
- [WebUI 路由与扩展页](./plugin-webui.md)
- [插件契约速查](../PLUGIN-CONTRACT.md) · [随仓扩展源码索引](../../PLUGINS.md)
