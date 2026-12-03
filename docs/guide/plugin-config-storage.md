# 配置表单、存储与日志

Kenshio 通过声明式 `PluginConfigSchema` 自动在 WebUI 生成配置表单，并提供原子 JSON 存储助手与带脱敏边界的插件日志器。

## 1. 声明式配置表单（`PluginConfigSchema`）

在插件入口导出 `schema`，WebUI 的「插件与能力 → 参数配置」会自动渲染表单并在保存时触发热重载：

```ts
import type { PluginConfigSchema } from '#kenshio/sdk';

export const schema: PluginConfigSchema = {
  title: '定时简报插件',
  fields: {
    enabled: { type: 'boolean', label: '启用推送', default: true, group: '基础设置' },
    apiKey: { type: 'string', label: '外部密钥', secret: true, default: '', group: '基础设置' },
    maxItems: {
      type: 'number',
      label: '最大条数',
      default: 5,
      slider: { min: 1, max: 20, step: 1 },
      group: '基础设置',
    },
    model: { type: 'model', label: '摘要模型', help: '留空走全局主力对话模型', group: '路由与绑定' },
    personaId: { type: 'persona', label: '专用人格', help: '留空跟随会话默认人格', group: '路由与绑定' },
    targetScopes: {
      type: 'scope',
      multiple: true,
      label: '生效会话列表',
      help: '从已有会话中选择或手动添加 scopeKey',
      group: '路由与绑定',
    },
  },
};
```

### 支持的字段类型速查

| `type` | 控件形态 | 说明 |
| :--- | :--- | :--- |
| `string` / `textarea` / `string[]` | 单行输入 / 多行文本 / 字符串列表 | 设为 `secret: true` 自动渲染密码框并脱敏回显 |
| `number` | 数字输入（可选 `slider` 滑块） | 支持 `min` / `max` / `step` |
| `boolean` | 开关 | 即时清晰切换 |
| `select` | 下拉选择 | 配合 `options` 与可选 `labels` |
| `model` | 模型选择器 | 自动读取模型库，可按 `modelFilter` 过滤能力 |
| `persona` | 人格下拉选择器 | 自动加载当前可用人格列表 |
| `scope` | 会话作用域选择器 | 支持单选与 `multiple: true` 多选 |

## 2. 原子 JSON 存储（`createPluginJsonStore`）

推荐统一使用 `createPluginJsonStore`，无需手写路径拼接、坏文件兜底与原子替换：

```ts
import { Context, createPluginJsonStore } from '#kenshio/sdk';

interface CounterState {
  count: number;
  updatedAt: number;
}

export const name = 'ext-counter';
export const inject = { required: ['pipeline'], optional: ['storage'] };

export function apply(ctx: Context): void {
  const store = createPluginJsonStore<CounterState>(ctx, name, 'state.json', {
    defaultValue: () => ({ count: 0, updatedAt: 0 }),
  });

  const current = store.load();
  store.update((prev) => ({
    count: prev.count + 1,
    updatedAt: Date.now(),
  }));
}
```

- 数据自动落盘在 `data/plugin-data/<pluginName>/<fileName>`。
- 文件名强制单段校验（拒绝 `..`、分隔符、符号链接与保留名），写入走同目录临时文件 + 原子 `rename`。

## 3. 插件日志（`pluginLogger`）

```ts
import { pluginLogger } from '#kenshio/sdk';

const log = pluginLogger(ctx, name);
log.info('任务执行完成');
log.warn('远端接口超时，已降级');
```

- 日志会自动带上 `[plugin:<name>]` 前缀，并支持在 WebUI 插件弹窗里**实时单独调整该插件的日志级别**（无需重启）。
- 所有日志在终端、WebUI 流和落盘前都会统一脱敏 Bearer Token、`sk-*` 密钥及敏感 URL 参数。
