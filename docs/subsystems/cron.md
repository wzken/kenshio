# 定时任务

## 职责与边界

`ext-cron` 管理周期和单次任务的创建、执行和记录。Studio 通过插件登记的 `cron` 视图和同一插件命名空间下的 API 管理任务。视图用注册提供的插件名寻址。实现见 [插件入口](../../plugins/ext-cron/index.ts) 与 [CronView](../../web/src/views/extensions/CronView.tsx)。

## 主运行路径

1. 到期检查先抢占任务，再执行。本次抢占同时关闭单次任务，或把周期任务的下次执行时间推进到当前时间之后。停机期间错过的周期最多补跑一次。
2. 同批任务按 `scopeKey`、适配器、目标会话和动作分组。`message` 可合并为一次发送，`tool` 独立执行，`agent` 另按模型配置分组。发送使用具体平台和会话作为目标，认知作用域用于 Actor 排队。
3. `message` 与 `tool` 通过 Actor 排队，`agent` 通过 `ingress` 进入常规回合，由回合链排队。`agent` 用单行 JSON 传递任务标识、正文和 UTC 触发时间，只有回合提交后才记录成功。

## 状态与契约

- 默认由插件专属 SQLite 表 `ext_cron_jobs` 与 `ext_cron_runs` 存储。运行记录同时受 30 天和 200 条上限约束。
- 五段 Cron 支持数字、列表、范围和步长，周日支持 `0` 和 `7`。日期与星期同时受限时任一匹配即可。下次执行时间搜索晚于给定时间的第一个 UTC 分钟。夏令时跳时跳过不存在的本地分钟，回拨时同一本地时间可能对应两次执行。
- 聊天创建的 `tool` 和 `agent` 任务在唤醒时重新检查创建者的 Bot 管理员权限。Studio 写操作由 WebUI 授权。
- 聊天任务管理绑定当前适配器和会话。`edit_task` 仅允许修改名称、时间、正文和动作，修改后的 `tool` 或 `agent` 任务要求当前操作者具备 Bot 管理员权限。Studio 可修改投递目标，移动任务时检查目标会话的配额。
- 定时唤醒创建的合成事件无群成员角色。

## 失败行为

- 权限复查失败时拒绝唤醒。拒绝入站、治理阻止或回合未提交都会记录 `agent` 执行失败。
- 超时、删除与卸载使用中止信号取消执行。对于已经交给适配器的发送，任务取消无法撤回消息。SQLite 抢占与外部发送之间存在进程崩溃窗口。

## 源码与验证

- 实现见 [index.ts](../../plugins/ext-cron/index.ts) 与 [scheduling.ts](../../plugins/ext-cron/scheduling.ts)。
- 定向验证覆盖持久化、聊天编辑范围、Studio 移动配额、唤醒权限、合并边界、取消、回合结果、夏令时与闰年。运行 `npx vitest run tests/plugins/ext-cron.test.ts tests/plugins/cron-scheduling.test.ts`。
