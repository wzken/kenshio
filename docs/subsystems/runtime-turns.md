# 回合编排与状态图

## 职责与边界

将平台归一化后的输入按认知作用域串行执行，统一应用门控、工作记忆、推理与 effects。状态图负责节点拓扑和路由，Actor 调度负责作用域内排队、合并、取消和 steer。模型协议细节由 `llm-router` 负责，账本访问由 Ledger 服务负责。

运行时 Profile 默认由 `platform-runtime` 提供平台枢纽，由 `turn-runtime` 注册 `graph`、`actor`、`effects` 与 `ingress`。`adapter-lifecycle` 在这些服务装配后管理 OneBot、Telegram 生命周期。参见 [运行时 Profile](../../src/runtime-profile.ts) 与 [适配器生命周期](../../src/plugins/adapter-lifecycle.ts)。

## 主运行路径

`src/engine/graph.ts` 声明拓扑。`turn-runtime` 订阅 `PlatformManager` 入站，经 `ingress` 分流后将 `UnifiedImpulse` 提交给 `ActorScheduler`。回合处理进入 `src/engine/turn-runner.ts`，依次执行入站与唤醒、治理、安全、上下文编译、`reason-loop`、effect 装饰与原子提交。Studio Flow Lens 从 trace 读取运行信息。

## 状态与契约

- 拓扑定义以 `graph.ts` 的节点、边和 `validateGraphTopology()` 为准。
- `scopeKey` 是回合串行化和认知隔离边界。Actor 不能让同作用域的回合并行提交。
- Runner 使用合成、跳过记忆且非人类输入的事件携带的 `callerId` 归因模型用量。群角色与用量归因无关。
- Slash 路由可绕开模型推理；被治理或安全节点拒绝的输入不得继续到推理节点。
- trace 用于观测和重演，不应成为回合状态真相源。
- `turn-runtime` 注册 Flow Lens 的拓扑、轨迹和预演路由。`proactive-runtime` 注册主动配置和跟进路由，并在唤醒判断前处理静默请求，在同一事务中更新反馈和冷却期。停用主动插件时，回合继续收发消息。
- 主动调度器在获得 Actor 执行槽位后和投递前复查当前设置、硬门控与群聊节律。Actor 的中止信号贯穿正文生成、回复投递和表情操作。未开始或在生成期间被取消的随访指令回到 `pending`，保留原有重试次数。带 Open Loop 的跟进在投递前复查原承诺仍有效并且未结案。
- 主动调度与聊天配置使用当前系统时区。显式设置的会话时区优先，免打扰时段的时区可进一步覆盖。

## 失败行为

中止信号和回合 deadline 需要贯穿 runner、模型请求和工具调用。守卫拒绝、取消、无模型配置与上游失败应保留不同 outcome，不能把拒绝当作空闲成功。作用域队列必须在失败或超时后结算 waiter 并允许后续任务继续。

平台入站媒体校验使用最多 3 秒的 DNS 等待。媒体富化与 `/偷图` 下载使用共享公网 HTTP 守卫，拒绝含凭据的 URL、非公网目标和自动重定向。出站 socket 只能连接本次请求已验证的地址，URL 主机名仍用于 HTTP 和 TLS。详见 [公网 HTTP 出站语义记录](../changes/public-http-transport.md)。

`turn-runtime` 停止时先撤销平台入站订阅，然后等待 Actor 与 runner 关闭。`bot/before-shutdown` 和插件卸载共用同一个关闭任务。[回合插件](../../src/plugins/turn-runtime.ts)

## 源码与验证

- 实现：[graph.ts](../../src/engine/graph.ts)、[actor.ts](../../src/engine/actor.ts)、[turn-runner.ts](../../src/engine/turn-runner.ts)、[reason-loop.ts](../../src/engine/reason-loop.ts)
- 测试：[live-turn.test.ts](../../tests/engine/live-turn.test.ts)、[actor.test.ts](../../tests/engine/actor.test.ts)、[graph.test.ts](../../tests/engine/graph.test.ts)、[turn-runtime.test.ts](../../tests/turn-runtime.test.ts)、[adapter-lifecycle.test.ts](../../tests/plugins/adapter-lifecycle.test.ts)
- 命令：`npx vitest run tests/engine/live-turn.test.ts tests/engine/actor.test.ts tests/engine/graph.test.ts tests/turn-runtime.test.ts tests/plugins/adapter-lifecycle.test.ts`
