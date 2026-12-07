# 定时任务及 QQ 通知权限审查

## 可观察行为

| 场景 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| H-1 聊天任务管理和编辑 | 会话仅按编号匹配，编辑器接受共用更新处理器支持的字段 | 按适配器和会话匹配，聊天编辑仅应用名称、时间、正文和动作。`tool` 和 `agent` 的修改需要当前操作者拥有 Bot 管理员权限 |
| H-1 Studio 移动任务 | 更新投递目标时未检查会话配额 | 目标会话已满时拒绝移动，原任务保留在原会话 |
| H-2 定时唤醒和 QQ 权限 | 调度事件携带群主角色，模型用量归因也依赖该角色 | 调度事件省略群角色，QQ 权限解析忽略合成事件的群角色。模型用量使用合成事件的 `callerId` |
| M-11 QQ 申请通知 | 按白名单中的用户 UID 发送 | 只发送给平台字段精确匹配来源适配器的 UID，同一 UID 仅通知一次 |

## 接口与状态

聊天编辑只应用工具声明中的可编辑字段。Studio 仍有权管理投递目标及其他任务设置。创建与移动按保存的会话编号使用同一配额口径。SQLite 表和白名单格式无需迁移。缺失、格式错误或平台不匹配的管理员条目不产生通知。

## 实现依据

- 聊天工具验证当前适配器、会话和操作者，再将声明字段交给共用编辑处理器。Studio 也走该处理器，配额检查在写入前执行。见[调度插件](../../plugins/ext-cron/index.ts)和[定时任务卡片](../subsystems/cron.md)。
- 调度器构造无群角色的事件，经工具调用或入站回合执行。QQ 动作权限解析先核验 Bot 管理员身份，再处理真实群事件携带的群角色。回合执行器使用合成、跳过记忆且非人类输入事件上携带的调用来源归因模型用量。见[QQ 权限解析](../../plugins/ext-qq-actions/permissions.ts)和[回合卡片](../subsystems/runtime-turns.md)。
- 通知监听器按事件来源筛选管理员白名单，再将通知投递到同一适配器上的私聊会话。见[通知插件](../../plugins/ext-qq-notify.ts)和[QQ 指南](../guide/platform-qq.md)。

## 验证证据

定向 Vitest 通过 6 个文件共 60 个测试。覆盖聊天编辑范围、目标配额、调度事件角色、真实 Actor 回合的用量归因和单适配器收件人。使用本地测试适配器验证消息投递。

```sh
npx vitest run tests/plugins/ext-cron.test.ts tests/plugins/cron-scheduling.test.ts tests/plugins/ext-qq-actions-p32.test.ts tests/plugins/ext-qq-notify.test.ts tests/plugins/ext-qq-social.test.ts tests/engine/gates-wiring.test.ts
```
