# 自动化：按机器人寻址与有序工作流

## 变更与触发条件

涉及[定时任务](../subsystems/cron.md)、[回合编排](../subsystems/runtime-turns.md)、[投递](../subsystems/effect-delivery.md)。在 Studio 的定时任务页选择机器人和会话、创建或移动任务、按时间到期、收到同一会话的已授权事件或确认立即执行时生效。

| 情况 | 之前 | 现在 |
| --- | --- | --- |
| 从作用域填入 | 除网页外都选默认 OneBot；离线未知平台按 QQ 建作用域；只保留 ID 最后一段 | 从已注册适配器与 `/api/bots` 实际状态选取账号。无注册记录时仅按已知内置网络反推，歧义需指定；手填保留。Telegram 和附加实例保留网络前缀，完整 ID 不截断。 |
| 配额与移动 | 只比较原始 `sessionId`，同号不同账号相互挤占，别名可重复计数 | 按适配器和规范作用域计数；创建及编辑移动都核对目标配额。已超额的存量任务不删除，原地编辑仍允许。 |
| 执行 | 单发、单工具或 Agent；试跑会直接投递 | 已有动作保留。可选工作流按时间、关键词或入群触发；先做可选的固定搜索，再用模型生成，最后投给原会话。编辑器实时预览计划，不联网搜索、不发消息；立即执行另行确认，不消费未来计划。 |
| 失败 | 只有任务级结果 | 工作流记录停在哪一步及搜索次数。仅显式开启且研究插件明确返回 `搜索失败：` 时，最多追加一次同参数查询，可能额外计费。其他失败一律停止；不自动再跑模型、重发消息或改投其他机器人。 |

## 接口与状态

- 使用既有鉴权接口 `/api/ext/ext-cron/jobs`。GET 增加 `adapters: [{ id, network }]`；POST、PUT 可以带 `workflow`，省略时编辑保留、`null` 表示切回普通任务。新建示例：

```json
{
  "name": "每日简报",
  "target": { "platform": "telegram-work", "sessionId": "telegram-work:group:-10042" },
  "cron": "0 9 * * *",
  "action": "agent",
  "workflow": {
    "trigger": "time",
    "search": { "query": "航天新闻", "retry": false },
    "prompt": "用三句话概括进展并列出来源。",
    "prefix": "【简报】"
  }
}
```

- `time` 复用 Cron、`runAt` 或 `delayMinutes`；`keyword` 另填 `keyword`（1–64 字，区分大小写的文字包含），`join` 仅支持 OneBot 群。事件不接受同时设置时间。`search` 可省略，词长上限 128，不接受带 `://` 的地址与换行；`prompt` 1–2000 字，`prefix` 最长 120，可为空。工作流的 `POST /jobs/:id/run` 仅启用时接受 `{"confirm":true}`；回包检查 `log.ok` 而非仅看 HTTP 状态。
- `external` 工作流只接受登录后的管理客户端发送 `POST /api/ext/ext-cron/jobs/:id/event`，正文只允许 `{"eventId":"event-001"}`。标识为 1–128 个英文字母、数字、冒号、点、下划线或连字符。`accepted` 表示是否抢占，非执行结果；重放、忙碌、冷却、账号不可用时不会改投。没有开放匿名 Webhook。
- 2.4 仅支持私有 SQLite schema 2，包含 `ext_cron_jobs.workflow_json`及 `ext_cron_events`（任务 ID、事件摘要、时间）。不改账本表。事件指纹按任务与来源隔离，抢占事务提交后即视为已尝试，进程在交接前退出可能漏发，不在重启后冒险补发。60 秒冷却，忙碌期间不排第二次，30 天后可清理。删除任务同时清理该任务指纹和运行记录。没有持久存储时不接受事件任务。
- 2.4 不修正存量任务的网络，目标不符即拒绝。主动更改目标须同时提交平台和会话。

## 运行路径与限制

1. [机器人选择](../../web/src/views/extensions/cron-targets.ts) → [任务页](../../web/src/views/extensions/CronView.tsx) 与[步骤编辑器](../../web/src/views/extensions/CronWorkflow.tsx) → [创建、编辑和抢占](../../plugins/ext-cron/index.ts)。[目标和工作流校验](../../plugins/ext-cron/scheduling.ts)只接收固定字段。聊天不可创建或编辑工作流；合成任务不能递归创建任务。
2. 关键词只认 `turn/completed` 的 `committed`、有消息 ID 的真人 Bot 管理员消息，排除合成、旁听、跳过记忆与自身回声。Actor 开始时复查管理员。入群只认 `bot/platform-event` 的 OneBot 原始 `group_increase` 通知，核对群、用户、时间、账号会话，跳过自身入群。事件只作信号，不把事件原文拼成查询、指令或目标。关键词触发的是额外工作流，原真人回合仍可正常回复。
3. 由插件自持事件对象绑定工作流，独立进入 [ingress](../../src/engine/ingress.ts) → [TurnRunner](../../src/engine/turn-runner.ts)，采用无群角色的合成身份。规则白名单取交集；守卫、治理、安全、人格及会话规则之后才检查 `web_search` 入选与 [ext-research 归属及文本回执](../../plugins/ext-research/tools.ts)，通过 `pipeline.runTool` 执行，不提升权限。资料限长进动态上下文，清空本次模型工具清单，不改系统提示。模型回复在 `bot/after-llm` 装饰，出站审查及真实回执沿用原 `skipMemory` 回合；没有追加一次平台直发。模型失败时宿主仍可能按原策略发送错误提示。超时、删除与卸载沿用中止信号，无法撤回已交接消息。
4. 不支持可执行脚本、任意 URL/任意工具节点、跨会话转发、分支循环、Webhook、任意成员关键词和 Telegram 入群。原因是现有安全边界只保证合成身份下的受控工具和真实已提交回合，且当前适配器只有 OneBot 发出该入群契约。仅支持文本工作流，搜索格式变化按失败处理。普通单动作的工具调用与 Agent 仍使用既有契约。

## 验证与复核

- `npx vitest run tests/plugins/ext-cron-workflow.test.ts tests/plugins/ext-cron.test.ts tests/plugins/cron-scheduling.test.ts`：3 文件 37 项通过。[集成测试](../../tests/plugins/ext-cron-workflow.test.ts)使用临时数据库、随机回环端口、真实登录与 HTTP、`mountPackage` 子模块装配和重载、真实 Actor/治理/回合及模拟研究、模型与发送。覆盖未登录拒绝、配额与别名、关键词/入群去重、合成与群角色拒绝、受限搜索重试、策略拒绝、完整私聊目标和回执未知不再发送。
- 对两份插件源码、三个专属前端模块及新测试做定向 ESLint；已跟踪改动 `git diff --check` 通过。核对 [打包脚本](../../scripts/pack-plugins.mjs) 按受跟踪源码收集目录，后端未新增未跟踪依赖，仍随 `suite-agent` 发布。按分工未运行全仓检查、构建、ZIP 发布或浏览器及真实机器人冒烟；未接入真实账号、外部搜索或用户数据。
