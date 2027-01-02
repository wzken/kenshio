# P22 · Telegram 生成中的同人改口

## 变更摘要与可观察行为

Telegram 的普通消息仍按聊天排队，群内各话题共用一条队列。过去队首的 `ingress.submit` 等到回合结束才放行下一条，所以即使[回合引擎](../subsystems/runtime-turns.md)允许生成中改口，Telegram 的新消息也赶不上。现在只在队列里**仅有已提交的首项**时，允许紧随其后的一个候选也进入原生入口。

| 情况 | 现在的行为 |
| --- | --- |
| 同一个人要求「列出十条建议」，随后在同一话题发「改成三条」 | 工具尚未执行、生成内容尚未展示且引擎仍可接受改口时，经过入口和回合准入后替换旧生成。保留两个输入来源，仍回复原消息和原话题 |
| 第二条入队时正在组装上下文、已经展示预览、已有其他排队项或不符合身份条件 | 与以前一样排队，不在窗口打开后回头抽取 |
| 入口异步处理时窗口已关闭 | 由引擎将同一次提交交给 Actor 串行处理。第三条不能越过前两条，不另投一次；守卫拒绝不取消原请求，也不当普通消息重跑 |
| 编辑、停机或超量 | 已提交消息的编辑仍走来源撤销，不自动执行编辑后的内容。每个输入各占一槽，仍为每聊天 16、每实例 64；超量仍走原未受理提示。停机取消传输并等待两个在途提交结算 |

## 接口、状态与兼容性

只接受同一传输实例、相同且非空的 `botUid`、相同会话、发送人和话题的真人直发文本。两条均需有 `from.is_bot === false`；群中需明确提及本机器人。除开头的机器人提及外，带其他实体、媒体、转发、引用、编辑、命令、本地控制或未知消息字段的输入不使用快速路径。分类出错也按普通队列处理。已有 `/stop` 等控制通道不变。

没有新配置、外部接口、持久队列、重放或账本迁移。原有四个工作槽仍按聊天轮转；正在处理的改口由队首持有，不额外占工作槽。两个输入即使有一个先结束，也要等另一个结算后一起出队。该机制不保证每条追问都会打断生成。

## 实现与审查

[轮询接入](../../src/plugins/adapter-telegram/index.ts) → [原始输入分类](../../src/plugins/adapter-telegram/routing.ts) → [聊天队列](../../src/plugins/adapter-telegram/inbox.ts)。队列在提交前以原始事件和本实例的取消信号调用 [markTransportInput](../../src/engine/transport-steer.ts)，只用 `transportCanSteer` 读取首项的生成窗口。快速路径不直接中止模型、不调用工具、也不自行写账或发出回复。两次提交都走 [ingress](../../src/engine/ingress.ts)，由 [回合准入](../../src/engine/turn-steer.ts) 与 [Actor](../../src/engine/actor.ts) 复核、吸收或排队，沿用原[投递契约](../subsystems/effect-delivery.md)。

## 验证证据

- `vitest run --maxWorkers=1 --no-cache --silent=true tests/adapter-telegram-steer.test.ts tests/adapter-telegram-continuity.test.ts`：两文件 31 项通过。[新增 19 项](../../tests/adapter-telegram-steer.test.ts)模拟 Bot API 的 `getMe`、`getUpdates` 和 `sendMessage`，使用真实适配器、入口、治理、Actor 和临时账本，覆盖群聊与私聊话题、旧输出抑制、守卫拒绝、窗口竞态、预览、重复消息、编辑撤销、队列顺序、容量和卸载。[原 12 项连续性测试](../../tests/adapter-telegram-continuity.test.ts)未改动。
- `eslint src/plugins/adapter-telegram/{index,inbox,routing}.ts tests/adapter-telegram-steer.test.ts` 与已有文件的 `git diff --check` 通过。未访问真实 Telegram、真实账号或模型；全量类型、构建及仓库检查由集成阶段统一执行。
