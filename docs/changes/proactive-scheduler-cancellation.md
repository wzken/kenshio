# 主动调度器取消和复核

## 可观察行为

| 场景 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| 排队时禁用主动、进入免打扰时段或收到新消息 | 调度器沿用入队前的决策 | 在取得 Actor 槽位后复核，延期随访。普通主动消息等待下次调度 |
| 生成期间取消 | Actor 中止信号未传入生成器和投递 | 模型和投递使用 Actor 信号。迟到的生成结果被丢弃 |
| 排队随访在执行前取消 | 指令停留在 `sending`，等待僵尸回收 | 指令立即回到 `pending` 并按延期时间重新调度，保留重试次数 |

## 接口与状态

生成器接收可选的中止信号。随访指令继续使用当前 SQLite 状态格式。调度器保护本进程持有的声明免于僵尸回收。确认送达的操作仍记录投递结果，投递进入适配器后能否及时中止取决于传输实现。

## 实现依据

调度器获取 Actor 槽位后读取当前配置、反馈计数和会话节律。文本生成完成后、调用 effects 前再次检查。反应使用同一信号调用协议动作。 [调度器](../../src/engine/proactive/scheduler.ts) · [回合卡片](../subsystems/runtime-turns.md)

## 验证证据

本地测试覆盖排队取消、入队后禁用、生成时取消、并行抢占和超时回收。

```sh
npx vitest run tests/engine/proactive.test.ts tests/engine/proactive-actions.test.ts tests/engine/proactive-reply.test.ts tests/engine/proactive-guards.test.ts
```
