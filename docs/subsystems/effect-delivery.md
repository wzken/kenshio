# 回复投递与 outbox

## 职责与边界

`EffectDispatcher` 将回合产生的发送和记忆 effects 投递到平台，并在成功后写入账本。`PlatformManager` 决定平台适配器和投递目标。`effect_outbox` 提供去重与崩溃恢复状态，不能被观测层或插件绕开。

## 主运行路径

`src/engine/turn-runner.ts` 收集并装饰 effects，提交阶段调用 `src/engine/effects.ts`。发送前创建 outbox 幂等声明，并持久化原回复的账本正文、作用域、人格、回合和跟进标识。平台确认成功后先标记已投递，再用原始快照在单事务中落 assistant utterance、回填 atom id 并确认跟进。重试和进程重启后都能用该快照补齐账本。

## 状态与契约

- `reply.send` 幂等键在 `effect_outbox` 中以作用域隔离。
- 只有成功投递的 assistant 回复才进入聊天账本。
- 已成功投递并结算的回合按 `committed` 收尾，即使此时收到取消信号。回合入口同步返回 `completed`，WebChat 可读取已经发送的结果。
- 普通回复通过 `meta.source = 'reply.send'` 标记来源，工作记忆据此生成 `助手:` 标签。
- 单独的传输投递不会写入对话 utterance。

## 失败行为

平台明确确认未发送时释放投递占位，允许重试。`reply.send` 和 `message.deliver` 遇到不确定回执、投递抛错或停机时仍在等待的回执，都标记为 `delivery_unknown`。重试遇到超过两分钟且无人持有的 `sending` 记录也转为 `delivery_unknown`。同键请求在预留期内返回 `effect_in_flight`，结果不确定后返回 `effect_delivery_unknown`。普通回复的不确定记录和已投递但尚未补写账本的记录继续保留。独立传输消息沿用专用的容量和过期限制。旧回复若已投递且既缺少可验证的账本原子，又没有有效快照，恢复请求会被拒绝。Open Loops 调度器收到不确定结果后结束提醒。

## 源码与验证

- 实现：[effects.ts](../../src/engine/effects.ts)、[turn-runner.ts](../../src/engine/turn-runner.ts)、[platform-manager.ts](../../src/runtime/platform-manager.ts)
- 测试：[effects-idempotency.test.ts](../../tests/engine/effects-idempotency.test.ts)、[live-turn.test.ts](../../tests/engine/live-turn.test.ts)
- 命令：`npx vitest run tests/engine/effects-idempotency.test.ts tests/engine/live-turn.test.ts`
