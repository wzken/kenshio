# 回复投递与 outbox

## 职责与边界

`EffectDispatcher` 将回合产生的发送和记忆 effects 投递到平台，并在成功后写入账本。`PlatformManager` 决定平台适配器和投递目标。`effect_outbox` 提供去重与崩溃恢复状态，不能被观测层或插件绕开。

## 主运行路径

`src/engine/turn-runner.ts` 收集并装饰 effects，提交阶段调用 `src/engine/effects.ts`。发送前创建 outbox 幂等声明，并持久化原回复的账本正文、作用域、人格、回合和跟进标识。平台确认成功后先标记已投递，再用原始快照在单事务中落 assistant utterance、回填 atom id 并确认跟进。重试和进程重启后都能用该快照补齐账本。

## 状态与契约

- WebChat 用[消息内运行详情](../changes/p24-run-details.md)区分执行与业务终态。`onToolSettled` 只给原网页请求提供受限投影，不向全局 `tools/settled` 添加事件对象、业务状态或参数；分离工具事件副本时移除该回调。独立的[提醒核对](../changes/p23-evidence.md)复查当前任务，不从历史回复推断成功。

- [动作回执](../../src/engine/action-receipts.ts)只绑定本轮最外层工具调用。工具返回、业务提交、平台送达是三个不同结果。只有通过后置检查的结构化回执才可用于展示；未知不解释为失败，也不自动重做。当前接入[创建、编辑和取消提醒](./cron.md)，旧插件不从日志或模型措辞推断业务成功。
- [本地动作核对](../../src/engine/turn-awareness.ts)只保留最多 1024 个本人视图的最新指针，15 分钟后不再使用，重启即失效。普通回复复核原话、权限、回复原子与已投递 outbox；临场反应以平台动作成功为准。无可核实来源时明确说不知道，不能把按钮、流结束、文件路径或工具完成事件当作送达证明。见[跨模块联测](../../tests/engine/dialog-continuity.test.ts)。

- `persona.bind` 使用 `scopeKey`；Jobs 投递只使用当前 outbox，不查询或清理历史投递表。

- `reply.send` 幂等键在 `effect_outbox` 中以作用域隔离。
- 真实聊天回复的 `impulseId` 仍指主消息。可选 `sourceImpulseIds` 保存本轮已入账的来源 ID，包含合并消息和已注入的追问，不包含正文。它随首次投递快照落库，不参与幂等键；重试不能替换来源。落助手原话之前，按同可见性、人格和会话复查来源；若平台回执晚于撤回或编辑，仍记录实际送达，但不能再把该回复作为模型证据。回复已入账后，任一来源失效同样限制该回复和同分区派生事实。没有来源列表的旧记录仍按主消息判断，不从相邻消息猜测、不回填。见[失效传播](../../src/ledger/turn-continuity.ts)与[补账回归](../../tests/engine/effects-idempotency.test.ts)。
- [表情发送](../../src/engine/builtin-tools.ts)绑定选中范围和摘要，不拿同图另一条记录替代。模型返回和异步装饰之后再核验，临场及定时发图也复核。共享撤回只阻止后续使用，不能追回已交给平台的消息。[撤回回归](../../tests/engine/live-meme-send.test.ts)
- [临场参与](../../src/engine/social-participation.ts)的短句和单图复用 `reply.send`，以实例、群、话题和消息 ID 确定去重键；只有确认成功才记入主动反馈。原生贴表情走受限平台动作，尝试前在本机标记防重，不能撤回或自动重试，重启后不保留这份短期标记。按群保存的成功反应配额独立生效。见[媒体筛选与复核](../../tests/engine/social-media.test.ts)。
- 本人记忆操作的确认提示、短码和证据回复使用 `message.deliver`，只保留传输幂等记录，不生成可被模型召回的助手原话。用户确认后另按操作保存证据或状态，不把短码作为记忆。预约重排、撤回和完成清除对应 `companion_consents`，不能把同意沿用到下次预约。
- 预约关心的投递键固定为 `care:<预约 ID>`，每次尝试使用独立的回合标识。平台明确未发送才可重试，送达和结果未知均先结算再处理取消；状态写失败不触发重发。撤销或移除已投递、未知或已认领的预约时，以会话和原话 ID 的摘要记录禁止重约标记，不存正文。参见[投递回归](../../tests/engine/care.test.ts)与[撤销回归](../../tests/studio/connection.test.ts)。
- [附加机器人](../changes/bot-transport.md)拥有独立的网络和适配器标识。指定适配器的投递不允许在断开后退回同平台其他账号；未指定时按网络匹配。相同群号和消息号在不同实例中不共用投递记录。
- 只有成功投递的 assistant 回复才进入聊天账本。
- [Telegram 语音与图片](../changes/voice-v23.md)通过适配器声明的独立能力传输；仅在语音确认未发送时使用已审核的文本回退。子代理的 Jobs 回推以 `onDelivery` 区分已送达、失败、结果未知或已跳过，重试前再核对 `canDeliver`，不把工作完成当作送达。
- 已成功投递并结算的回合按 `committed` 收尾，即使此时收到取消信号。回合入口同步返回 `completed`，WebChat 可读取已经发送的结果。
- 普通回复通过 `meta.source = 'reply.send'` 标记来源，工作记忆据此生成 `助手:` 标签。
- 单独的传输投递不会写入对话 utterance。
- [只读或关闭长期记忆](./ledger-privacy-recall.md)时，`reply.send` 的 outbox 快照附带 `sessionOnly: true`。重启后补账取快照与当前策略中更严格的一方；不对快照做版本转换。原有投递去重与确认顺序不变。`memory.upsert` 的 Claim 写入、`memory.supersede` 和 `graph.upsert` 返回 `memory_learning_disabled`，不影响会话原话与人格绑定。跨模式恢复见[开关集成测试](../../tests/optional-features.test.ts)。

## 失败行为

平台明确确认未发送时释放投递占位，允许重试。`reply.send` 和 `message.deliver` 遇到不确定回执、投递抛错或停机时仍在等待的回执，都标记为 `delivery_unknown`。重试遇到超过两分钟且无人持有的 `sending` 记录也转为 `delivery_unknown`。同键请求在预留期内返回 `effect_in_flight`，结果不确定后返回 `effect_delivery_unknown`。普通回复的不确定记录和已投递但尚未补写账本的记录继续保留。独立传输消息沿用专用的容量和过期限制。旧回复若已投递且既缺少可验证的账本原子，又没有有效快照，恢复请求会被拒绝。Open Loops 调度器收到不确定结果后结束提醒。

## 源码与验证

- 实现：[effects.ts](../../src/engine/effects.ts)、[turn-runner.ts](../../src/engine/turn-runner.ts)、[platform-manager.ts](../../src/runtime/platform-manager.ts)
- 测试：[effects-idempotency.test.ts](../../tests/engine/effects-idempotency.test.ts)、[live-turn.test.ts](../../tests/engine/live-turn.test.ts)
- 命令：`npx vitest run tests/engine/effects-idempotency.test.ts tests/engine/live-turn.test.ts`
