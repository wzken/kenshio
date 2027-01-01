# 配置表单、存储与日志

Kenshio 通过声明式 `PluginConfigSchema` 自动在 WebUI 生成配置表单，并提供原子 JSON 存储助手与带脱敏边界的插件日志器。

## 1. 声明式配置表单（`PluginConfigSchema`）

随仓源码可以在入口导出 `schema`，独立安装的[目录包](../plugin-packages.md)则使用 `_conf_schema.json`。在「插件」中找到卡片并点击「配置」。运行中的扩展保存配置后会尝试重新加载；停用中的扩展不会因此自动启用。没有当前表单定义时，宿主不会回显旧配置值。

```ts
import type { PluginConfigSchema } from '#kenshio/sdk';

export const schema: PluginConfigSchema = {
  title: '定时简报插件',
  fields: {
    sendBriefing: { type: 'boolean', label: '启用推送', default: false, group: '基础设置' },
    apiKey: { type: 'string', label: '外部密钥', secret: true, default: '', group: '基础设置' },
    maxItems: {
      type: 'number',
      label: '最大条数',
      default: 5,
      integer: true,
      min: 1,
      max: 20,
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
| `string` / `textarea` / `string[]` | 单行输入 / 多行文本 / 字符串列表 | 设为 `secret: true` 保护已保存值，不在默认值中填写密钥 |
| `number` | 数字输入（可选 `slider` 滑块） | 使用 `min` / `max` / `integer` 校验数值；步长写在 `slider.step` |
| `boolean` | 开关 | 功能开关独立于整个插件的启停状态 |
| `select` | 下拉选择 | 配合 `options` 与可选 `labels` |
| `model` | 模型选择器 | 自动读取模型库，可按 `modelFilter` 过滤能力 |
| `persona` | 人格下拉选择器 | 自动加载当前可用人格列表 |
| `scope` | 会话作用域选择器 | 支持单选与 `multiple: true` 多选 |
| `json` | JSON 编辑 | 配置结构还应由插件自行校验 |

表单决定如何输入和展示值，不会替插件调用模型、绑定人格或检查会话授权。配置按 ID 保存在 `data/plugin-configs.json`，敏感字段的界面遮罩不等于磁盘加密。

## 2. 原子 JSON 存储（`createPluginJsonStore`）

用 `createPluginJsonStore` 保存小型私有状态。下面的计数器在每次激活时加一，包括热重载；不要用它统计整机重启次数。

```ts
import { createPluginJsonStore, type Context } from '#kenshio/sdk';

interface CounterState {
  count: number;
  updatedAt: number;
}

export const name = 'ext-counter';
export const inject = ['storage'];

export function apply(ctx: Context): void {
  const store = createPluginJsonStore<CounterState>(ctx, name, 'state.json', {
    defaultValue: () => ({ count: 0, updatedAt: 0 }),
    validate(value) {
      if (!value || typeof value !== 'object' || !('count' in value) || !('updatedAt' in value)) return false;
      return typeof value.count === 'number' && Number.isSafeInteger(value.count) && value.count >= 0
        && typeof value.updatedAt === 'number' && Number.isSafeInteger(value.updatedAt);
    },
  });

  store.update((prev) => ({
    count: prev.count + 1,
    updatedAt: Date.now(),
  }));
}
```

- 数据自动落盘在 `data/plugin-data/<pluginName>/<fileName>`。
- 文件名强制单段校验（拒绝 `..`、分隔符、符号链接与保留名），写入走同目录临时文件 + 原子 `rename`。
- 仅在文件不存在时使用 `defaultValue()`。JSON 损坏或 `validate` 失败时拒绝读写，不覆盖原文件。原子替换不提供跨进程并发控制。
- 可丢弃数据使用 `ctx.storage.cache(name)`，不要写入源码目录。卸载时可选清理对应的私有目录及缓存，具体范围见[插件删除与重置](../changes/plugin-removal.md)。

## 3. 插件日志（`pluginLogger`）

```ts
import { pluginLogger } from '#kenshio/sdk';

// 在 apply(ctx) 中，name 为当前插件 ID：
const log = pluginLogger(ctx, name);
log.info('任务执行完成');
log.warn('远端接口超时，已降级');
```

- 日志会自动带上 `[plugin:<name>]` 前缀，并支持在 WebUI 插件弹窗里**实时单独调整该插件的日志级别**（无需重启）。
- 不要记录密钥、完整请求头、用户私聊原文或含令牌的 URL。内置脱敏只能覆盖已知模式，不应作为唯一保护措施。
