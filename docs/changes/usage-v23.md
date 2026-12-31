# 2.3 用量统计语义审查

## 变更摘要

在[用量统计](../subsystems/observability-usage.md)中分开处理实际用量和对话协议尝试。收到路由事件、变更模型价格或查询统计摘要时生效。模型请求的发起、重试和结果仍由[路由](../subsystems/llm-router.md)负责。

## 可观察行为

| 情况 | 原行为 | 新行为 |
| --- | --- | --- |
| 同小时、同模型、同会话、同调用方，不同机器人 | 合并，无法辨别来源 | 按显式实例分别累计；缺失归属单列 |
| 一次失败后重试成功，返回一条用量 | 一条用量，链路备注不能还原重试 | 两次尝试、一次失败、一条用量；只给上报用量估价 |
| 未启用采样、非流式调用或无历史尝试 | 无法从链路准确判断调用表现 | 尝试不依赖链路详情；无首字样本或无分母显示“—” |
| 价格缺失、非法或调整 | 只统计用量 | 缺价部分列条数，不作为免费；有效价格按当前配置重估，不声称还原历史账单 |

## 接口与状态

- `GET /api/ext/ext-observability/summary` 保留原字段，增加 `byBot`、计价覆盖、实际尝试数、失败数、失败率和分项时间样本。详细公式、配置示例和窗口见[统计卡片](../subsystems/observability-usage.md)。
- 2.4 只接受存储版本 7。首次创建在单一事务中完成；版本 6 等旧格式不重建、不改写。
- `llm/attempt` 与 `llm/usage` 各自原子写入小时与近期记录。写入失败只记录日志，不重发请求；摘要查询失败给出安全错误。重试、候选切换按路由实际发出的尝试统计，不用链路备注推断失败。未进入对话协议驱动的操作没有尝试样本。

## 实现依据与审查

核对 [路由分发](../../src/plugins/llm-router/routing.ts) → [事件契约](../../src/contracts.ts) → [插件采集与摘要](../../plugins/ext-observability.ts) → [Studio 统计与缓存](../../web/src/views/ObservabilityView.tsx)。`calls` 不替代 `attempts`，费用不叠加缓存，旧首字用量样本不混入逐次耗时。界面总分明细共用一个摘要；尝试和用量趋势固定为近 24 个小时桶。

## 验证证据

- `npx vitest run tests/plugins/ext-observability.test.ts tests/ui-copy-console.test.ts`：37 项通过（20 + 17）。使用内存及临时 SQLite，覆盖版本 6 迁移、重启重估、跨实例、滚动小时、失败重试、缺失与零值、非法单价、部分计价和异常路径。
- `npx eslint plugins/ext-observability.ts web/src/views/ObservabilityView.tsx tests/plugins/ext-observability.test.ts`：通过。
- 本分工限定定向检查，未运行全量检查、类型构建、真实服务或浏览器联调。迁移使用测试数据；未操作生产库。仍需在集成验证中确认完整路由链和界面布局。
