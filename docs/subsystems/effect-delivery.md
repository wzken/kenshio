# 回复投递与 outbox

## 职责与边界

`EffectDispatcher` 将回合产生的发送和记忆 effects 投递到平台，并在成功后写入账本。`PlatformManager` 决定平台适配器和投递目标。`effect_outbox` 提供去重与崩溃恢复状态，不能被观测层或插件绕开。

## 主运行路径

`src/engine/turn-runner.ts` 收集并装饰 effects，提交阶段调用 `src/engine/effects.ts`。发送前创建 outbox 幂等声明；平台确认成功后先标记已投递，再在事务中落 assistant utterance 并回填 atom id。后续重试可补齐账本写入，不应重复发送。

## 状态与契约

- `reply.send` 幂等键在 `effect_outbox` 中以作用域隔离。
- 只有成功投递的 assistant 回复才进入聊天账本。
- 已成功投递并结算的回合按 `committed` 收尾，即使此时收到取消信号。回合入口同步返回 `completed`，WebChat 可读取已经发送的结果。
- 普通回复通过 `meta.source = 'reply.send'` 标记来源，工作记忆据此生成 `助手:` 标签。
- 单独的传输投递不会写入对话 utterance。

## 失败行为

明确失败的回执会释放投递占位。`message.deliver` 收到不确定的回执或抛错时标记 `delivery_unknown`，后续同键请求会被拒绝。这一路径也有独立的 outbox 容量上限。`reply.send` 若投递抛错，仍处于 `sending`，超出等待窗口后可以重试。已有 `delivered` 记录时，`reply.send` 重试只补写账本。Open Loops 的固定提醒键遇到不确定回执、投递抛错或恢复时的滞留 `sending` 会转为 `delivery_unknown`。调度器收到该结果后立即结束提醒，即使 Actor 同时取消，下一轮也无需重新生成提醒。

## 源码与验证

- 实现：[effects.ts](../../src/engine/effects.ts)、[turn-runner.ts](../../src/engine/turn-runner.ts)、[platform-manager.ts](../../src/runtime/platform-manager.ts)
- 测试：[effects-idempotency.test.ts](../../tests/engine/effects-idempotency.test.ts)、[live-turn.test.ts](../../tests/engine/live-turn.test.ts)
- 命令：`npx vitest run tests/engine/effects-idempotency.test.ts tests/engine/live-turn.test.ts`
