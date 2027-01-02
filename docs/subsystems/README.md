# 子系统参考卡片

这些卡片描述当前代码提供的职责、调用路径、状态来源、主要约束和验证入口。开始修改前先读对应卡片，再沿源代码链接核对当前实现。卡片记录现状，不代替代码、测试或审查结论。

| 子系统 | 参考卡片 | 主要入口 | 定向验证 |
| :--- | :--- | :--- | :--- |
| 回合编排与状态图 | [runtime-turns.md](./runtime-turns.md) | `src/engine/graph.ts`、`actor.ts`、`turn-runner.ts` | `npx vitest run tests/engine/live-turn.test.ts` |
| 已保存的对话 | [conversations.md](./conversations.md) | `src/studio/conversations.ts`、`web/src/views/ConversationView.tsx` | `npx vitest run tests/studio/conversations.test.ts` |
| 定时任务 | [cron.md](./cron.md) | `plugins/ext-cron/index.ts`、`scheduling.ts` | `npx vitest run tests/plugins/ext-cron.test.ts tests/plugins/cron-scheduling.test.ts` |
| 子代理协作 | [subagents.md](./subagents.md) | `plugins/ext-subagent/`、`src/plugins/jobs/` | `npx vitest run tests/plugins/ext-subagent-background.test.ts tests/plugins/ext-subagent-queue.test.ts` |
| 启动与 Profile 装配 | [profiles.md](./profiles.md) | `src/kernel.ts`、`src/foundation-profile.ts`、`src/plugin-profile.ts` | `npx vitest run tests/foundation-profile.test.ts tests/runtime-profile.test.ts tests/architecture-v2.test.ts` |
| 版本、提醒与宿主更新 | [updates.md](./updates.md) | `src/runtime/update-service.ts`、`scripts/update.mjs` | `npx vitest run tests/update-service.test.ts tests/update-controller.test.ts tests/update-activation.test.ts` |
| 隐私墙与认知账本 | [ledger-privacy-recall.md](./ledger-privacy-recall.md) | `src/ledger/privacy.ts`、`recall.ts`、`service.ts` | `npx vitest run tests/ledger/privacy.test.ts tests/ledger/recall.test.ts tests/ledger/supersede.test.ts` |
| 四段式工作记忆 | [working-memory.md](./working-memory.md) | `src/ledger/working-memory.ts`、`src/engine/turn-runner.ts` | `npx vitest run tests/ledger/working-memory.test.ts tests/eval/final-prompt-golden.test.ts` |
| 回复投递与 outbox | [effect-delivery.md](./effect-delivery.md) | `src/engine/effects.ts`、`src/engine/turn-runner.ts` | `npx vitest run tests/engine/effects-idempotency.test.ts tests/engine/live-turn.test.ts` |
| 模型路由与协议驱动 | [llm-router.md](./llm-router.md) | `src/plugins/llm-router/index.ts`、`routing.ts`、协议 drivers | `npx vitest run tests/llm-router.test.ts tests/llm-router-security.test.ts` |
| token 用量统计 | [observability-usage.md](./observability-usage.md) | `llm/usage`、`plugins/ext-observability.ts`、`ObservabilityView.tsx` | `npx vitest run tests/plugins/ext-observability.test.ts`；`npm run typecheck`；`npx tsc -p web/tsconfig.json` |

## 描述语义变更

每次改变用户可观察行为、接口、持久状态、兼容性或失败方式时，按[语义变更审查模板](../templates/semantic-change-review.md)记录触发条件、改动前后行为与验证证据。纯重构若保持卡片记录的契约，应明确说明契约未变及其验证方式。

## 维护卡片

语义变更应在同一改动中更新所属卡片。每个事实只在一个卡片中维护，其他索引链接到它。卡片的源代码路径和定向测试应在每次相关变更时核对。建议审查者沿实际调用者和状态转移复核作者声明，并指出未运行的检查。
