# P22 / P27 · 未展示的生成可以接收本人改口

## 变更摘要

以前「列十条建议」生成途中收到「改成三条」，没有工具批次就要先交付十条，再把追问排到下一轮。现在，**只有尚未对外预览、还没开始任何工具批次的普通真人回合**可以在复核通过后取消当前模型请求。原问题和新要求按顺序留在同一轮，最终只交付新答案。不是停止 Actor，也不是撤销已经发生的动作。

## 可观察行为

| 情况 | 原行为 | 现在 |
| --- | --- | --- |
| 同平台、同机器人账号、同会话、同话题、同人，普通文本通过门控 | 等待工具批后；否则下一轮 | `botUid` 若一侧提供，另一侧须完全一致。先把追问原话写入当前人格分区，再取消这一代请求。并发追问串行复核，按到达顺序追加为用户消息。 |
| 守卫期间原模型返回文本或工具提案 | 可能先按旧要求答复或开始执行 | 暂缓处理，允许则丢弃旧输出和提案；拒绝或注入前撤回则保留原结果。取消前后的旧帧和延迟审核的推理均不得混入新答案。 |
| 生成期守卫否决、超时或守卫后身份/规则变化 | 无工具时走下一轮 | 认领时和守卫后都须得到明确权限许可，未知、抛错或先拒后允均不注入。`consumed=false`，不再重复扣额，追问返回 `blocked`；未注入即撤回或编辑是 `aborted`。原问题不因此取消。 |
| 已有实际可见预览、工具运行中或已经调用过工具 | 工具批后注入或下一轮 | 不重启。仍等整批结束后再消费，否则交回普通队列，不重放工具。 |
| 跨人、跨话题、定时、控制、转发、媒体、无原生登记的独立取消信号或额度不足 | 不符合原条件者另行处理 | 不能抢占生成；群角色不授予权限。原有受管群任务补充限制及工具批后 Bot 管理员实时复核仍生效。 |
| 已核实的 OneBot 真人消息 | 组合信号导致每条入站都只能独立排队 | 同一账号代际的两条原生消息仅在可改口的生成窗口内允许插话，其余照常带原信号独立排队，不参与防抖合桶。 |
| [Telegram 真人直发文本](p22-telegram.md) | 队首等待整个回合结束才放行下一条 | 同一账号、会话、话题和作者，且无其他排队项时，只有紧随队首的一条合格消息可以尝试改口。 |

## 接口与状态

- [OneBot 入站](../../src/plugins/adapter-onebot/index.ts)在归一化前捕获账号信号，向 [ingress](../../src/engine/ingress.ts) 交接前把原始事件、账号代际和原组合信号登记到[进程内弱引用表](../../src/engine/transport-steer.ts)。Runner 一次性绑定原事件与作业，Actor 复核两端标记、同账号令牌、同人和生成窗口。复制事件、只标记一端、只持有同一信号或指定 `onTurnStart` 都不能插队。只读 `transportCanSteer` 供原生收件队列判断时机，不承诺最终放行。独立取消在守卫中只影响追问，注入后至回合退出前保留取消监听；停机、换号和撤回仍走原信号或来源失效链路。
- [Actor](../../src/engine/actor.ts) 的内部回执新增可选的一次性 `claim()`。仅同一发送者可从未消费队列中认领自己的条目；关闭、停止、上限和最终回执仍由 Actor 管理。每个在途桶总计最多接受 5 条，超出或未认领的按原逻辑处理。未接该接口的调度器仍走批次边界。
- [回合入口](../../src/engine/turn-runner.ts) 绑定实际子回合而不是只按桶名猜测。独立的[插话生命周期](../../src/engine/turn-steer.ts)管理登记、身份/话题/门控复核、来源写入、下一轮交接和释放。原 `pending` 登记先于 Actor 裁决；旧回合退出不摘除新来源。已注入的输入与原问题共用回复来源和失效规则；任一已使用来源撤回或编辑，仍取消可能依赖它的在途回合，不重放。不引入表、迁移、持久重试、插件参数或外部事件。
- [推理循环](../../src/engine/reason-loop.ts)只在工具开始前调用[生成期协调器](../../src/engine/generation-steer.ts)。它把请求级取消信号和原 deadline 合并；上游停止、内容拒绝、时间耗尽不当作改口。路由对请求取消分类为 `ABORTED / stop`，不因这次取消切换端点。守卫同一批最多等 4 秒，且按剩余模型时间的一半收紧；等待中最多暂存 256 个增量、16,384 个 UTF-16 码元，任一超限便放弃本代预览，仍按最终答复审核。已展示的增量不尝试回收。
- 新请求复用原前缀、工具声明、首次访问回调状态、累计 `llmTimeoutMs` 和 `maxToolTurns + 5` 实际尝试预算，不从头运行图。已收到的旧请求用量保留，未返回的用量不估算；取消不代表供应商免单。只在动态用户消息中追加追问。工具上下文同时保留 P17 提供的可选 `geminiCallId`，不根据本地 ID 猜测上游 ID。
- 契约关联：[回合编排](../subsystems/runtime-turns.md)、[模型路由](../subsystems/llm-router.md)、[工作记忆](../subsystems/working-memory.md)、[回复投递](../subsystems/effect-delivery.md)。

## 验证证据与审查

[生成期联测](../../tests/engine/generation-steer.test.ts) 通过实际 Actor、流水线守卫、临时账本、模拟模型及投递替身验证同轮来源、实际可见边界、拒绝与撤回、迟到帧、超时、跨线程与跨人、定时与群控隔离、次数和时间预算、工具不重放。[传输联测](../../tests/engine/transport-steer.test.ts)在套接字层用内存帧回环，覆盖 OneBot 真实插件、私聊和群聊归一化、原信号交接、投递确认、撤回、换号、卸载、停止及单独取消。使用独立 `TMPDIR`，未监听端口、连接真实服务或访问部署数据。

```sh
node_modules/.bin/vitest run tests/engine/{transport-steer,generation-steer,actor,reason-loop,source-lifetime}.test.ts --maxWorkers=1 --no-cache --silent
node_modules/.bin/vitest run tests/engine/{turn-runner,turn-continuity,social-routing}.test.ts -t 'steer|same-author task refinements|charges earlier generations|活跃回合内的纯文本同用户追问' --maxWorkers=1 --no-cache --silent
node_modules/.bin/eslint src/engine/{actor,reason-loop,turn-runner,generation-steer,transport-steer,turn-steer}.ts src/plugins/adapter-onebot/index.ts tests/engine/{transport-steer,generation-steer}.test.ts
```

首组 84 项通过（生成期 25 项、原生信号 16 项、原有回归 43 项）；第二组按名称选中 18 项通过；ESLint 通过。按分工未单独执行全仓检查、类型检查和构建。核对范围为本地生命周期与路由的取消分类，未验证任何真实供应商的停算或计费行为。
