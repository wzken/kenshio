# 四段式工作记忆

## 职责与边界

将稳态设定、近期对话、按需召回和当前刺激编译成模型上下文。`WorkingMemoryAssembler` 负责四段编译，`RecentHistoryService` 独立负责近期窗口策略与预算，Turn Runner 负责收集召回结果并将段交给推理循环。隐私筛选由 Ledger 的 PrivacyWall 和 RecallService 承担。

长期块与人格经历由显式的长期服务提供。缺少提供者时不从数据库另取，不影响近期会话。

## 主运行路径

`src/engine/turn-runner.ts` 为回合解析 persona、常驻工具和记忆召回，调用 `src/ledger/working-memory.ts` 生成 Segment 1–4，再将 Segment 1 作为 system 前缀、Segment 2 作为历史窗、Segment 3–4 合并到当前 user 内容并传给 `src/engine/reason-loop.ts`。

## 状态与契约

- 段顺序为 `stable_anchor`、`recent_window`、`auto_memory`、`current_impulse`。
- [近期窗口](../changes/p18-history.md)在可见范围内按主输入和合并/插话来源淘汰答复，不为补齐上下文跨分区找回原话。[定时与逐轮预算](../changes/p21-context.md)区分真人和定时资料边界；仅未人工指定的共享人格日常短句可临时精简，预算不改变访问权限。
- [回合隔离](../changes/platform-continuity.md)与[手动边界](../changes/conversation-boundary.md)叠加：临时不可用的来源在 SQL 取窗前剔除，原生话题在截取候选前筛选。按人回退不推进群的共享窗口下限。自动回忆同空间原话也遵守近期边界；已授权长期事实与显式检索另按各自权限处理。
- 明确拒绝输入或不明阶段后，本人同一话题下一次独立提问跳过历史、自动回忆和动态提示，保留系统设定、工具和当前提问。普通网络故障不作内容判决。请求过长时只在未输出且裁剪确实缩短请求的情况下重试一次，保持当前问题和工具调用配对。
- [短期意愿](../changes/temporary-intent.md)、[私聊语气](../changes/private-affect.md)、[群聊经历](../changes/social-affect.md)和[双端单项授权](../changes/linked-dialog.md)只在各自条件满足后进入动态提示。查询本人近期实际动作走本地回执，不在常驻上下文里建立跨会话行为档案。
- [本轮身份](../../src/shared/turn-identity.ts)仅写入动态段。默认提供平台给出的当前发言者昵称、UID 和所在群名、群号；缺项不猜，不从内部会话键截取，显式关闭优先。它们是不可信数据，不是权限来源。控制台设置与上游告知见 [P16](../changes/hybrid-p16.md)。
- Segment 1 和常驻工具 schema 在同一 `scopeKey` 下应保持稳定，以保留前缀缓存；动态信息放在后续段。睡眠期合成结果仅进入审核队列，人工批准并核验当前版本后才更新核心块和稳态前缀。
- 人格中编辑的 `beginDialogs` 由工作记忆组装器编译进 Segment 1。
- Segment 2 默认私聊 24 条正常消息、8 条旁听、8000 字符，群聊 16 条正常消息、10 条旁听、6000 字符。只读取近期 `utterance`，原文退出长期搜索索引后仍可进入近期窗口。`reply.send` 产出的记录显示为 `助手:`，整段带说话者标签的历史以一条 `user` 消息发给模型。
- 无信息量寒暄在查询向量生成前跳过 S3 自动召回及动态角色自我记忆，仅提及机器人也适用。问句、提及其他成员、引用及含内容实体的消息继续检索。显式记忆工具可独立使用。
- 角色自我记忆在有查询向量时保留最新一条经历，再按向量及 FTS 相关性补至四条。无查询向量时使用最近四条。
- 每段与总上下文须经过预算裁剪，召回内容仍必须受 viewer 的隐私策略限制。
- 已选相处方式的群在[显式对话分流](../../src/engine/social-routing.ts)中按线程、引用和话题收窄近期窗。轻量闲聊最多 4 条活跃、5 条旁听，合计预算 900 字符，不做自动向量召回。任务优先保留提问者、明确引用和关联回复；非历史任务跳过旧事，明确总结群聊时允许同线程内已可见的上下文。长期记忆的授权单元仍是会话，并非按线程建库。风格和任务指引进动态段，常驻工具与系统前缀不因分档变化。[分流回归](../../tests/engine/social-routing.test.ts)
- [回合记忆编译](../../src/engine/turn-memory.ts)在工具选定后执行。本人已确认的称呼只作为当前私聊的动态数据，不修改人格或工具定义。明确限制话题后，按新许可过滤已发布块、近期窗口、召回与工具证据；许可变化会使旧前缀失效。专用确认原话不作为普通历史注入。当前主动发送的问句仍会交给聊天模型。
- 当前共享分区的自动召回默认 8 条 / 2000 字符。仅真实 OneBot / Telegram 群已选相处方式、无手动策略历史的普通对话临时用 4 条 / 800 字符；明确回忆、群聊回顾仍走原预算。手动策略优先，可依据[离线评测](../changes/memory-p3.md)确认切换预算。独立人格不采用此覆盖。仅正常真人私聊且没有跳过记忆时，Segment 3 可附加同一空间另行授权且仍有效的短标签和时间，最多 3 条，不附原话。近期窗口不受此标签开关控制。验证见[真实回合](../../tests/engine/memory-v4-e2e.test.ts)。
- 媒体在 `turnContextHint` 钩子中核对已选工具和可见素材后提供动态提示；工作记忆仅接受通用 `capabilityHints`。无 `send_meme` 时不查询库存，单条提示上限 512 字符，失败只省略该提示。
- `conversation-core` 持有四段组装器；每帧按当前提供者调用一次 `longTermMemory.context`。[内置实现](../../src/ledger/long-term-context.ts)只向 Segment 1 提供按键排序的已发布核心块，动态角色经历与召回结果只进入 Segment 3。替代提供者无需修改或重装组装器。
- [长期记忆关闭或提供者卸载](./ledger-privacy-recall.md)后仍编译四段；Segment 1 不再读取核心块，保留人格、示例对话和实际常驻工具；Segment 3 不召回事实或角色经历，仍可包含上下文钩子及已授权的[表情摘要](./runtime-turns.md)。只读模式可引用已有记忆，但不累积访问热度。配置开关重启生效；真实卸载或替换改变能力集合与前缀代际，同一代际内的稳态前缀和常驻工具逐字节稳定。验证见[卸载与重装测试](../../tests/optional-features.test.ts)。

## 失败行为

记忆召回或可选媒体摘要失败时，应按既定降级路径减少上下文，而不扩大可见范围或阻断普通对话。组装结果超预算时按段预算裁剪，不能静默打乱段序或将被裁剪内容搬入稳态前缀。

## 源码与验证

真实回合验收通过模型替身捕获完整 `ChatRequest`。[`memory-v4-e2e.test.ts`](../../tests/engine/memory-v4-e2e.test.ts) 验证低信源冲突待审、批准的程序性规则进入模型前缀、非批准窗口的缓存哈希稳定、寒暄跳过嵌入及未知事实弃权。

- 实现：[working-memory.ts](../../src/ledger/working-memory.ts)、[turn-runner.ts](../../src/engine/turn-runner.ts)、[reason-loop.ts](../../src/engine/reason-loop.ts)
- 测试：[working-memory.test.ts](../../tests/ledger/working-memory.test.ts)、[final-prompt-golden.test.ts](../../tests/eval/final-prompt-golden.test.ts)、[live-turn.test.ts](../../tests/engine/live-turn.test.ts)
- 命令：`npx vitest run tests/ledger/working-memory.test.ts tests/eval/final-prompt-golden.test.ts tests/engine/live-turn.test.ts`
