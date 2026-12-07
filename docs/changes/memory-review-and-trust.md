# 记忆审核、批次撤销与媒体证据

## 变更摘要

对齐记忆迭代 P2。涉及[隐私墙与认知账本](../subsystems/ledger-privacy-recall.md)及[回合编排与状态图](../subsystems/runtime-turns.md)。

## 可观察行为

| 场景 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| 低信源提出同主题的不同内容 | 可能写成另一个可召回 Claim | 候选仅进入 `trust_conflict` 队列。原事实保持活跃，关联提案原话退出自动召回，原话仍可作为近期对话、人工审核和显式证据读取。 |
| 群聊蒸馏 | 按作者是否存在标记人类发言 | 入站按可信入口标记 `origin`。群内提示带 uid 和当前作用域的昵称，归于本人 uid 的同源证据才能获得群聊高信源。 |
| 异键事实 | 仅校验同键候选 | 同分区热、冷向量的近邻达到余弦阈值 0.85 并经引用原话判定为同一事实时进入 `cross_subject_merge` 队列。 |
| 批次撤销 | 服务可拆单边 | 活跃的多目标合并整批撤销。原事实按有效期重新进入 FTS 和热向量索引。拆批、重复撤销、有后继替换等返回 409。 |
| 附件证据 | 蒸馏后的事实未带附件 | 同作用域已批准附件随证据关联。召回带媒体指纹与摘要，星图按作用域读取图片缩略图。 |

## 接口与状态

- Schema v9 添加 `memory_review_queue`，按作用域、人格、种类和防重键唯一约束待审项。队列维持 `pending`、`approved`、`rejected`、`stale` 状态。历史手工 Studio 声明沿用其存储的 `manual`/`source` 信源，无明确来源的记录按低信源处理。
- `GET /api/cognitive/reviews` 读取指定 `scopeKey`、可选 `personaId` 和 `status`；Studio 星图提供当前作用域的审核卡。`POST /api/cognitive/reviews/:id/resolve` 使用相同分区以及批准、驳回操作。
- 审批在单事务中核对活跃及有效期、分区、隐私墙与直接原话边。定期裁剪后的 inactive 原话仍有效。同分区、同主题的低信源冲突进入审核，即使提案指定了不同的有效期。文本等同按 NFKC、空白和大小写规范化判断。重复提议将新原话并入同一待审或驳回记录。显式更正只替换选定目标，临时事实沿用该目标的到期时间。没有同有效期替换目标或同键可信事实存在歧义时，批准可追加独立事实。
- `POST /api/cognitive/supersede/batch/:atomId/rollback` 撤销整批。原文与 `DERIVED_FROM` 留存。向量恢复复用现有归档。
- `core_block_proposal` 保留给 P3；核心块草案生成与发布在下一阶段接通。

## 验证证据

- `tests/ledger/review-resolution.test.ts` 覆盖跨键通用入口限制、拒绝后重放、归档原话、作用域与过时目标、历史 Studio 信源和四合一真实召回回滚。
- `tests/ledger/reconciliation.test.ts` 覆盖范围内跨键热、冷近邻和异主体／矛盾过滤。
- `tests/engine/memory-trust-e2e.test.ts` 验证真实群消息蒸馏后的待审冲突不进入发送给模型的自动记忆，同时原话仍在近期对话。
- `tests/engine/claim-media-e2e.test.ts` 验证真实入站附件、蒸馏、召回及 Studio 星图，并校验相同媒体指纹在不同作用域的摘要隔离。
