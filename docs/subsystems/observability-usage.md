# Token 用量统计

## 职责与边界

模型驱动把供应商用量统一为 `LlmUsage`，`ext-observability` 以小时和模型、会话、调用方聚合并提供摘要 API，ObservabilityView 展示总量、按模型和按会话用量。这里统计 Token，不计算费用。

## 主运行路径

OpenAI、Anthropic、Gemini、Ollama drivers 解析供应商 usage → `src/plugins/llm-router/index.ts` 发出 `llm/usage` → `plugins/ext-observability.ts` upsert 到 `usage_metrics` → `GET /api/ext/ext-observability/summary?range=...` 返回 `byModel` → `web/src/views/ObservabilityView.tsx` 渲染。

## 字段与聚合口径

- 按模型分组键为 `model_uid`，每个模型累计 `calls`、`promptTokens`、`cachedTokens`、`completionTokens`、`totalTokens`、延迟和首 Token 延迟。
- `totalTokens = promptTokens + completionTokens`。缓存 Token 是输入 Token 的子集，展示时不要把它再次加进总量。
- 摘要 API 支持 `1h`、`24h`、`7d`、`30d`。`1h` 按事件入库时间统计最近 60 分钟，包含起点和当前时刻。插件在同一事务中写入对应的小时汇总和事件明细，明细过期后自动清理。升级后的首个小时只包含启用后采集的事件，旧小时汇总没有可用于回填的事件时间。
- `24h`、`7d`、`30d` 按小时桶查询，起点向下取整。无效范围使用 `24h`。小时汇总默认保留 7 天，可通过插件配置调整。
- `byModel` 按总 Token 降序，UI 的条形占比以当前摘要总 Token 为分母。
- 定时 producer 通过入站事件的显式 `callerId` 归因。LLM 路由不从 sessionId 命名推断 cron producer，缺少显式归因时使用 `chat`。
- 控制台摘要提供 `1h`、`24h`、`7d`。调用趋势始终展示最近 24 个小时桶。
- 按模型明细使用与摘要相同的统计范围。Token 仅累计模型驱动上报的用量。
- 「统计与缓存」读取 `/summary`。「链路追踪」通过 `/traces` 获取采样状态和明细，并通过 `/trace-toggle` 切换采样。

## 失败行为

统计写入失败会记录错误日志。摘要读取失败时，接口返回 HTTP 500，控制台提示刷新统计。空模型 UID 归入 `unknown` 桶。

## 源码与验证

- 类型与写入：[contracts.ts](../../src/contracts.ts)、[llm-router/index.ts](../../src/plugins/llm-router/index.ts)、[ext-observability.ts](../../plugins/ext-observability.ts)
- API 与界面：[ext-observability.ts](../../plugins/ext-observability.ts)、[ObservabilityView.tsx](../../web/src/views/ObservabilityView.tsx)、[TraceView.tsx](../../web/src/views/TraceView.tsx)
- 测试：[ext-observability.test.ts](../../tests/plugins/ext-observability.test.ts)、[llm-router.test.ts](../../tests/llm-router.test.ts)
- 命令：`npx vitest run tests/plugins/ext-observability.test.ts tests/llm-router.test.ts`；前端类型检查 `npx tsc -p web/tsconfig.json`
