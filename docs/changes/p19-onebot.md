# P19 · OneBot 恢复在线后立即复核 QQ 号

## 变更摘要与可观察行为

已知账号离线后，桥接程序在同一 WebSocket 上发来不含有效 `self_id` 的健康心跳、`lifecycle.enable` 或在线 `bot_status` 时：

| 情况 | 改动前 | 改动后 |
| --- | --- | --- |
| 首次恢复在线 | 还要等待原探测计时器的剩余时间，或等待在途状态查询 | 取消未到期计时或过期的状态查询，立即发一次 `get_login_info`；仍须等待身份回执 |
| 连续在线信号、登录失败 | 定时登录查询可能回落到状态再查一次登录 | 登录在途时不重复查询。恢复验号被拒、身份无效或超时，门保持关闭，结算后等 10 秒再查，不由后续在线心跳触发 |
| 再次离线、替换连接 | 旧探测结束仍能调用重排逻辑 | 取消旧查询并清掉对应 echo，旧结果和清理均不能修改新探测 |

## 接口、状态与兼容性

不改配置、事件、持久状态或 outbox。没有恢复信号仍按原节奏探测；每次只读查询最多等 5 秒，受更短的动作超时限制。首次接入、账号未知时仍兼容仅支持 `get_status` 的桥。已识别账号不能仅凭状态恢复发送；同连接换号断开，重连换号取消旧回合，旧账号任务不转投。原有带身份的恢复路径不变。

## 实现与审查

[传输层](../../src/plugins/adapter-onebot/transport.ts)筛掉旧连接帧 → [适配器](../../src/plugins/adapter-onebot/index.ts) `handleIncomingFrame` → `setOnline` → `probeAccount` → `acceptAccount`。初连、定时和即时探测共用实例内的取消控制器槽；只有仍占有该槽的探测能处理回执或重排计时。确认身份后沿用 `platform/delivery-ready` 和 [Jobs 原收件人复核](../../src/plugins/jobs/delivery.ts)。[投递](../subsystems/effect-delivery.md)与[回推](../subsystems/subagents.md)契约不变，本次只调整[桥接恢复](../guide/platform-qq.md)时序。

## 验证证据

- `vitest run --maxWorkers=1 --no-cache tests/adapter-onebot-continuity.test.ts tests/adapter-onebot-connect-notice.test.ts`：两文件 24 项通过。[回环桥](../../tests/adapter-onebot-continuity.test.ts)用内存账本、真实本机 WebSocket 和受控计时器验证十连心跳、拒绝/超时/无效回执、过期状态和登录响应、新连接重试期限、原账号任务与换号。改前先跑的四项新增用例均未收到即时登录查询，改后通过。
- `eslint src/plugins/adapter-onebot/index.ts tests/adapter-onebot-continuity.test.ts` 通过。本项未连实际 QQ 账号、未做线上时延测试；全量构建、类型及仓库检查由集成阶段统一执行。
