# 回合编排与状态图

## 职责与边界

将平台归一化后的输入按认知作用域串行执行，统一应用门控、工作记忆、推理与 effects。状态图负责节点拓扑和路由，Actor 调度负责作用域内排队、合并、取消和 steer。模型协议细节由 `llm-router` 负责，账本访问由 Ledger 服务负责。

运行时 Profile 默认由 `platform-runtime` 提供平台枢纽，由 `turn-runtime` 注册 `graph`、`actor`、`effects` 与 `ingress`。`adapter-lifecycle` 在这些服务装配后管理 OneBot、Telegram 生命周期。参见 [运行时 Profile](../../src/runtime-profile.ts) 与 [适配器生命周期](../../src/plugins/adapter-lifecycle.ts)。

## 主运行路径

`src/engine/graph.ts` 声明拓扑。`turn-runtime` 订阅 `PlatformManager` 入站，经 `ingress` 分流后将 `UnifiedImpulse` 提交给 `ActorScheduler`。回合处理进入 `src/engine/turn-runner.ts`，依次执行入站与唤醒、治理、安全、上下文编译、`reason-loop`、effect 装饰与原子提交。Studio Flow Lens 从 trace 读取运行信息。

## 状态与契约

- [未展示的同人改口](../changes/p22-steer.md)只替换当前模型请求，复用剩余时间和尝试预算。已有用户可见输出或工具副作用时不重新生成旧操作。排队、合并及插话复用[控制分类](../../src/engine/turn-controls.ts)。[OneBot 验号](../changes/p19-onebot.md)在离线恢复边沿立即发起，在线信号本身不能作为账号凭证。
- 带取消信号的普通消息独立排队，不加入防抖桶。唯一生成期例外是原生适配器登记的同一账号代际，两端同时核实，原取消信号不丢失。[Telegram](../changes/p22-telegram.md)只允许紧跟正在生成的队首的一条合格输入尝试改口，不越过已有队列。插话继续复核治理、来源、内容和守卫，沿用本轮模型与工具上限，不重跑整条自定义回合决策链。
- [消息运行详情](../changes/p24-run-details.md)按原事件记录执行事实；[规则试算](../changes/p24-rule-sources.md)和[历史模型路由](../changes/p23-evidence.md)分别说明当前设置与实际请求。旧轮不补算。

- [对话连续性](../changes/platform-continuity.md)：适配器交接期间由 [ingress](../../src/engine/ingress.ts) 登记原始地址及局部取消信号；交接后由 Runner 取消精确来源和可能仍使用该来源的同话题回合。没有原始事件的备用入口不再伪造真人 @。撤回或编辑不撤销已完成的外部动作。Telegram 话题共享会话的治理额度，不按话题扩权。
- [在途追问](../../src/engine/turn-runner.ts)在交给 `actor.steer` 前登记来源。尚未注入时，撤回只取消该追问，守卫返回后不得注入，也不得排成独立的下一轮。注入后按同回合原话失效规则处理。合并或注入的每条已入账原话都关联到同一[回复快照](effect-delivery.md)。见[跨阶段撤回联测](../../tests/engine/source-lifetime.test.ts)。
- [本人换话题和回退](../changes/conversation-boundary.md)、[提醒追问](./cron.md)和[近期动作核对](../../src/engine/turn-awareness.ts)是本地控制，但**仍须正常唤醒**，不沿用明确私聊记忆操作的免前缀例外。只有首轮问句通过出站审核且确认送达，才可认领补时。换话题丢弃本人的未完成提醒草稿，不撤销已创建的任务。新回合的身份、规则和工具上限重新求交；等待审批之后再次只读复核，不重复扣配额。
- [临时要求](../changes/temporary-intent.md)在普通对话和临场参与中只做减法；定时主动联系在规划、取得 Actor 槽位及发送前检查。它不替代本人长期的暂停或退群限制。情绪与关系提示的依据见[群聊投影](../changes/social-affect.md)和[私聊语气](../changes/private-affect.md)。

- [表情包整理](../changes/meme-workbench.md)是管理操作：情绪分类沿用 `mood_tags`，具体范围内可批量增减单个标签，不改变素材角色、审核或发送授权。图库选择不修改人格和会话规则。未分类只判断图片是否有情绪标签，未打标则同时检查描述与标签。

- [当前格式](../changes/strict-2.4.md)：人格按显式选择、完整作用域、机器人绑定、默认人格依次解析，不用传输层 sessionId 查旧绑定。入站附件仅读 `results[]`。主动策略存储与 Studio 使用同一校验；未声明字段或损坏 JSON 不参与调度，也不能被保存覆盖。

- 拓扑定义以 `graph.ts` 的节点、边和 `validateGraphTopology()` 为准。
- `scopeKey` 是回合串行化和认知隔离边界。Actor 不能让同作用域的回合并行提交。
- 同一平台的附加机器人使用独立的网络前缀与适配器标识，由[多实例传输](../changes/bot-transport.md)确定。账号管理权限仍以 `ctx.auth.isAdmin` 精确匹配平台和用户。默认实例沿用原来的作用域。
- Runner 使用合成、跳过记忆且非人类输入的事件携带的 `callerId` 归因模型用量。群角色与用量归因无关。
- Slash 路由可绕开模型推理；被治理或安全节点拒绝的输入不得继续到推理节点。
- [私聊控制](../../src/engine/memory-dialog.ts)候选单独排队，不并入另一轮模型输入。治理、内容安全、回合规则、共享人格和身份检查后，明确请求由本地处理；只有用户明确请求的单次活动识别可调用模型。确认码有时限，随记忆插件卸载销毁。回合轨迹只记控制操作占位，回复走有幂等键的独立传输。对话平台自身的历史保留规则不变。
- [控制回合隔离](../../src/engine/turn-runner.ts)：入队、防抖、steer 和唤醒按同一套群艾特与聊天前缀识别候选。明确私聊操作可省略聊天唤醒前缀，不能绕过治理、守卫、内容安全和本人校验。真实控制不发输入观察或旁听事件，不计作主动回复反馈；明确控制的开始和完成事件只带路由等必要信息，不带正文、附件或平台原始包。忽略、冷却和旁听不解除控制消息的免入账标记。见[回合联测](../../tests/engine/memory-dialog-live.test.ts)。
- 间接时间短句仍需正常唤醒。只有通过门控、回合规则并确定回退普通聊天后，才补发一次 `turnInputObserved` 与 `bot/message-observe`，随后检查中止和 `wait_next_reply`。等待器接收后结束本轮，不再编译记忆或调用模型。真实预约提案和确认不会触发这条路径。
- `/stop` 根据回合开始时登记的平台作用域和 Actor 作用域定位在途回合。群聊按发送者隔离时，指令优先停止发送者自己的回合。普通共享会话可由触发者或 Bot 管理员停止。会话配置热更新后，在途回合仍使用开始时的登记。
- 回合规则异常或超时时终止聊天和斜杠指令。聊天记录 `rule_halt:turn_rule_unavailable`，斜杠指令返回拒绝。上游中止仍按取消处理。
- trace 用于观测和重演，不应成为回合状态真相源。
- [群聊相处方式](../changes/social-p15.md)：已选择档位的群不再定时自动找话题。普通旁听仍不走常规模型回合；有机会时才在同一 Actor 内调用[临场判断](../../src/engine/social-participation.ts)，核对本群主动许可、治理、守卫、安全、当前人格、节拍/额度和可用证据。插件卸载、后续入站、排队过久或来源变化取消候选。显式提醒走独立的原有调度链路。群内设置由[本群控制](../../src/engine/social-control.ts)处理，管理员权限不取群角色；转发的 Telegram 指令不用于确认、斜杠执行或补充任务。
- v2.3 中 `PipelineRequest` 附带本轮取消信号和投递作用域；`event.scopeKey` 保留认知分区。例行规则未指定模型时优先使用人格主备配置。按[自动化](./cron.md)建立的调度回合可在全部入站门禁后提交受限资料，钩子只允许缩小模型工具集合，失败不继续。参见[子代理协作](./subagents.md)和[人格偏好](../changes/studio-2.3.md)。
- `turn-runtime` 注册 Flow Lens 的拓扑、轨迹和预演路由。`proactive-runtime` 注册主动配置和跟进路由。已选相处方式的群，仅在治理、守卫与内容安全放行后处理真实定向制止，原子更新反馈与冷静期。临场不等定时换气窗口，仍受热聊、最近主动送达和额度约束。停用主动插件时，回合继续收发消息。
- 未设唤醒词时按绑定人格名识别句首呼叫，保留强前缀。默认忽略全体提及，空 @ 静默等待同空间、同人、同话题的下一句。普通连续输入合并最多等三个防抖窗，可独立取消的任务不合并。见 [P16](../changes/hybrid-p16.md)。
- [群控请求](../../src/engine/social-control.ts)可带当前人格称呼，但仍要求本人在原群真实 @。排队时识别的群控不因前缀变更降级成私聊记忆请求；执行前复核前缀与称呼。临场生成的单字显示名按称呼边界过滤，账号与群号仍严格拦截。已有策略未配置免打扰时，须明确选取时段才写入。[复核与验证](../changes/hybrid-p16.md#开发版复核)
- 主动调度器在获得 Actor 执行槽位后和投递前复查当前设置、硬门控与群聊节律。Actor 的中止信号贯穿正文生成、回复投递和表情操作。未开始或在生成期间被取消的随访指令回到 `pending`，保留原有重试次数。带 Open Loop 的跟进在投递前复查原承诺仍有效并且未结案。
- 主动调度与聊天配置使用当前系统时区。显式设置的会话时区优先，免打扰时段的时区可进一步覆盖。
- [预约对话](../../src/engine/companion-dialog-time.ts)按会话时区、整机时区的顺序确定当地日期，不借用免打扰窗口的时区。时区不可用时拒绝依赖当地时间的操作，不妨碍暂停、全部取消或其他非时间操作。确认时再次检查时区。
- 主动跟进在规划、取得执行权及投递前核对指令状态、可见范围和来源有效性，授权版号为 0 也不能跳过。本人暂停后取消该私聊各人格未结的 `followup`，确认恢复时同一事务内再次取消积压项，失败则继续暂停。已交给平台的消息无法追回，已结回执和原始承诺不修改。见[调度联测](../../tests/engine/companion-delivery.test.ts)。
- 主动策略拒绝无效时区；运行期无法核实时禁止发起主动联系，不把其他时区的统计当作该会话的额度。关心检查返回 `invalid_timezone`，不计算当地日用量，仍允许暂停或释放托管；不会自动修复原配置。同一私聊的提醒内容损坏时也不尝试预约关心。每次重试分别记录轨迹，投递去重与结算见[回复投递](./effect-delivery.md)。
- [预约关心](../../src/engine/proactive/care.ts)只接管已确认私聊的自动搭话。逐项预约需本人确认，同意绑定原话、会话、作者、预约 ID 和时间。还要有完整学习能力、有效原话、主动总开关、允许范围和跟进权限。预览不调用模型、不投递。[规划](../../src/engine/proactive/planning.ts)和[投递](../../src/engine/proactive/delivery.ts)核对授权、人格、时段和限额；本人暂停同时阻止本调度器的私聊自动搭话和跟进。回执未知不重发。参见[主动关心测试](../../tests/engine/care.test.ts)。

## 表情包策略（重启生效）

`media-runtime` 的四个配置字段缺省均为 `true`。沿用本地审核阈值、私聊隔离、工具冷却和会话主动许可，但不再自动晋升群图。只有控制台对已审通用候选逐张核实许可才生成[共享副本](../changes/hybrid-p16.md)。

| `media-runtime.config` 字段 | 关闭后的行为 |
| --- | --- |
| `memeCollectionEnabled` | 不注册 `/偷图`、`/存表情`；不自动入包，不允许手工直传、改角色或导入新增表情。旧素材不重新分类，已审库存仍可按许可使用。 |
| `memeAutoPromoteEnabled` | 不因 Vision 或协议线索将图片自动转为表情；无论开关如何，Bot 管理员的聊天收藏都只在原会话可见。 |
| `sendMemeEnabled` | 不注册 `send_meme`，没有该工具的回合也不查询或提示库存。独立于主动发图。 |
| `proactiveMemeEnabled` | 主动调度不检索或发送表情图；文本与平台原生反应仍按原门控。开启时仍要求会话 `actions.allowMeme`，发送前复核素材仍获准。 |

全关以上四项即可禁用表情，不要卸载必需的 `media` 服务。图像描述、语音转写、受权限限制的 `read_inbound_file` 和普通图片投递不依赖表情或[长期记忆](./ledger-privacy-recall.md)。收藏仍只认 Bot 管理员，素材审核或授权不可判定时不发送。已有作用域和素材不迁移。

实现：[插件装配](../../src/plugins/media-runtime.ts)、[资产库](../../src/runtime/media-vault.ts)、[收藏指令](../../src/engine/meme-command.ts)、[主动运行时](../../src/plugins/proactive-runtime.ts)。`npx vitest run tests/optional-features.test.ts tests/runtime/media-vault.test.ts tests/engine/live-meme-send.test.ts` 验证组合聊天、库存与新图、主动/交互发图隔离及普通视觉、语音、附件。使用模拟适配器和模型。

## 失败行为

中止信号和回合 deadline 需要贯穿 runner、模型请求和工具调用。守卫拒绝、取消、无模型配置与上游失败应保留不同 outcome，不能把拒绝当作空闲成功。作用域队列必须在失败或超时后结算 waiter 并允许后续任务继续。

无法读取或校验 `governance.json` 时，启动失败。运行中的配置热更新遇到同类错误时保留现行规则和限制。命令治理策略由流水线在插件替换期间暂停工具调用。`policies.json` 校验失败时，拒绝斜杠执行、工具选择和显式调用。修复文件后重新加载插件，或由管理员在 Studio 中明确停用该插件，即可解除暂停。

平台入站媒体校验使用最多 3 秒的 DNS 等待。媒体富化与 `/偷图` 下载使用共享公网 HTTP 守卫，拒绝含凭据的 URL、非公网目标和自动重定向。出站 socket 只能连接本次请求已验证的地址，URL 主机名仍用于 HTTP 和 TLS。详见 [公网 HTTP 出站语义记录](../changes/public-http-transport.md)。

`turn-runtime` 停止时先撤销平台入站订阅并取消排队作业。Actor 给在途作业最多 5 秒完成协作清理，超时后结束作业与等待者，并将尚在运行的回合记录为已取消。宽限期内确认成功的投递正常结算，截止时无法确认的投递记录为 `delivery_unknown`。后续到达的回执不再写入运行时账本。`bot/before-shutdown` 和插件卸载共用同一个关闭任务。[回合插件](../../src/plugins/turn-runtime.ts)

## 源码与验证

- 实现：[graph.ts](../../src/engine/graph.ts)、[actor.ts](../../src/engine/actor.ts)、[turn-runner.ts](../../src/engine/turn-runner.ts)、[reason-loop.ts](../../src/engine/reason-loop.ts)
- 测试：[live-turn.test.ts](../../tests/engine/live-turn.test.ts)、[actor.test.ts](../../tests/engine/actor.test.ts)、[graph.test.ts](../../tests/engine/graph.test.ts)、[turn-runtime.test.ts](../../tests/turn-runtime.test.ts)、[adapter-lifecycle.test.ts](../../tests/plugins/adapter-lifecycle.test.ts)
- 命令：`npx vitest run tests/engine/live-turn.test.ts tests/engine/actor.test.ts tests/engine/graph.test.ts tests/turn-runtime.test.ts tests/plugins/adapter-lifecycle.test.ts`
