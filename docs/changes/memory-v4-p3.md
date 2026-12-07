# 记忆迭代 P3

## 触发条件与可观察行为

| 情况 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| 已蒸馏原话即将退出长期索引 | 仅软清理已超过 7 天或分区内超过 200 条的原话 | 同分区按自然日与 3 小时间隔切分，4 条以上的真实人类原话先生成情景摘要。摘要、证据边及对应的软清理在同一事务内提交。 |
| 询问上周、上月或某月上旬 | 候选依赖文本、向量、关系及别名 | 时间区间独立生成候选，活跃 Claim 的事件区间或创建时间参与匹配。命中在 RRF 融合分值上加权 1.25。 |
| 用户承诺将来完成待办 | 通用临时条目按有效期退出索引 | 在截止日期后保留 7 天缓冲，复用主动跟进调度。使用固定投递键和终止性的 `delivery_unknown`。 |
| 用户反馈同一待办的结果 | 到期条目无法通过普通更替进入闭环 | 用同一原承诺人的真实原话验证并关闭原待办，同时写永久结果与 `open_loop_resolved` 关联。 |
| 当前分区积累新可信事实 | 核心块从人工编辑产生 | 每个分区至少间隔 24 小时并新增至少 5 条符合信源和置信度门槛的事实时生成草稿。人工批准前，模型稳态前缀保持稳定。 |

## 接口与持久状态

- `GET`、`PUT`、`DELETE /api/cognitive/core-blocks` 接受 `personaId`，与工作记忆的可见分区一致。核心块草稿复用 `memory_review_queue` 的 `expected_revision`、证据链和 `stale` 状态，成功发布保存 `meta.previousContent`。
- 情景摘要使用 `episode:YYYY-MM-DD` 键、`meta.category = 'episode'` 和原话时间戳区间。失败、空输出、超过 180 字或日预算不足会延后该窗口原话的清理。普通原话先清理，摘要每轮最多请求四次且单次限时 30 秒，失败窗口退避重试并保留原文。
- 主动跟进始终经过免打扰、节律和冷静期门控。对固定提醒键，如果适配器报告不明投递结果或者重启发现滞留的投递声明，保存 `delivery_unknown` 并停止自动重发。
- 合成节流游标复用 `distill_cursor`，与普通会话游标使用独立键。草稿最多 400 字，只能引用同分区符合信源门槛的 Claim。批准事务复查 Claim、可读原话证据和目标版本，过期或不一致返回 409。核心块删除会使相应待审核草稿失效，重建时继续递增版本。

## 验证

- [真实回合提示及缓存前缀](../../tests/engine/memory-p3-prompt.test.ts)
- [待办结案及核心块审核冲突](../../tests/ledger/memory-p3.test.ts)
- [投递故障注入与主动调度](../../tests/engine/effects-idempotency.test.ts) · [调度测试](../../tests/engine/proactive.test.ts)
- [隐私墙与认知账本](../subsystems/ledger-privacy-recall.md) · [回复投递与 outbox](../subsystems/effect-delivery.md) · [四段式工作记忆](../subsystems/working-memory.md)
