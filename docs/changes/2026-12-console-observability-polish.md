# 控制台信息层级与统计页修复

## 变更摘要

- **变更：** 修复统计页的小时趋势图并重排模型用量；将链路追踪独立成页面；让配置详情和首次模型引导更直接。
- **触发条件：** 模型配置、首次安装，或在控制台查看 Token 用量和调用链路时。
- **受影响子系统：** [Token 用量统计](../subsystems/observability-usage.md)、[四段式工作记忆](../subsystems/working-memory.md)的 Studio 展示入口，以及配置中心、模型提供商和总览。

## 可观察行为

| 情况 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| 正常路径 | `/summary` 和 `/traces` 在同一长页面取数；小时柱的 flex 子项没有可分配的正高度；模型列表在趋势图旁窄列显示。 | 「统计与缓存」只请求 `/summary`，先显示四项摘要和模型用量，再显示 24 小时趋势与会话排行。24 个时间桶以网格绘制，柱高按当前桶上限归一。独立「链路追踪」页面请求 `/traces`，列表显示会话、模型、记录时间和耗时，展开后显示阶段明细。 |
| 未配置模型 | 总览顶部的「开始对话」、提示条和快速向导重复引导添加模型。 | 首次配置阶段突出当前模型步骤，隐藏重复的提示条和不可用的开始对话入口。就绪后恢复开始对话操作。 |
| 模型来源为空 | 提供商页的品牌筛选、侧栏空态和主面板空态都出现新增引导。 | 页面显示单一新增引导。进入新增草稿后表单占用主宽度；保存出来源后恢复侧栏和品牌筛选。 |
| 打开某个配置模块 | 模块详情前还会显示无关的沙箱、主动互动或其它扩展设置。 | 打开的核心模块详情直接呈现在内容区；独立扩展工具仍可从 AI 总览或搜索结果访问。 |

## 接口与状态

- **接口/事件/序列化：** API 结构不变。「统计与缓存」请求 `GET /api/ext/ext-observability/summary?range=...`；「链路追踪」请求 `GET /api/ext/ext-observability/traces?limit=50` 与 `POST /api/ext/ext-observability/trace-toggle`。
- **持久状态/迁移/幂等：** 数据库 migration 从 ext-observability 版本 5 升至版本 6，新增 `obs_recent_usage`、`obs_recent_requests` 和时间索引。小时汇总和滚动明细在一个 SQLite 事务中写入。明细保留一小时并按时间清理。升级前的小时汇总无法还原逐事件的精确时间，因此启用后的第一小时仅统计新采集的事件。
- **兼容性：** 原小时聚合表继续支持 24h、7d、30d 查询。旧版 1h 值不再作为不精确范围处理，非法范围统一回退 24h。前端只暴露 1h、24h、7d。
- **失败、取消与重试：** 滚动事件写入失败会被捕获并记录，不影响模型回复。摘要读取失败由 API 返回 500，前端显示重试提示并保留刷新入口。链路读取失败只影响链路页。

## 实现依据

- **实际运行路径：** 模型驱动发出 `llm/usage` → ext-observability 同事务更新小时汇总和最近事件 → `GET /summary` 按 `range` 聚合 → `ObservabilityView` 展示。独立链路页从 `/traces` 读取最近 50 条记录并按搜索词过滤。总览由状态接口、模型端点和路由绑定状态计算首次引导与主操作。配置中心按所选模块筛选详情模块。模型提供商页在空来源、加载、草稿、错误和已有来源状态间切换。
- **实现位置：** [ext-observability.ts](../../plugins/ext-observability.ts)、[ObservabilityView.tsx](../../web/src/views/ObservabilityView.tsx)、[TraceView.tsx](../../web/src/views/TraceView.tsx)、[OverviewView.tsx](../../web/src/views/OverviewView.tsx)、[ConfigCenterView.tsx](../../web/src/views/ConfigCenterView.tsx)、[ModelsPage.tsx](../../web/src/views/models/ModelsPage.tsx)、[ProviderSourcesPanel.tsx](../../web/src/views/models/ProviderSourcesPanel.tsx) 与路由装配 [App.tsx](../../web/src/App.tsx)。
- **契约文档：** [Token 用量统计](../subsystems/observability-usage.md) 已同步小时粒度、范围和独立界面路径。本记录补充总览、配置和模型引导的用户可见变更。

## 验证证据

- **回归测试：** `tests/plugins/ext-observability.test.ts` 验证跨小时边界的精确滚动 60 分钟窗口、含端点时间、过期记录排除、按模型/会话/调用方聚合和重启行为。完整 Vitest 汇总为 2,090 通过、0 失败。
- **构建/类型/静态检查：** `npm run check` 通过，包括后端与 Web TypeScript、Vitest、离线评估、覆盖率门禁、插件契约、API 接线、死接线和 UI 构建。
- **运行证据：** Chrome 中用隔离的本地完整服务和合成用量记录验证了 24/1 小时筛选、趋势柱非零高度、采样状态、链路展开、统计与链路请求相互隔离、总览 CTA、配置详情首屏、空来源单 CTA。390px 视口检查统计页与链路页没有页面级横向溢出。
- **未运行的检查：** 未进行真实模型服务请求；端到端场景使用本地合成用量。未运行自动化色彩对比度测量或屏幕阅读器测试。

## 审查结论

- **调用链核对：** 已沿 LLM usage 事件、SQLite 聚合、扩展摘要 API、页面路由与筛选状态核对。配置详情、提供商空态和总览引导在 Chromium 中逐项操作验证。
- **声明与实现一致：** 是。1h 查询从时间戳明细读取，按模型汇总和页面所选 range 相互一致。小时汇总继续用于大于一小时的范围。
- **剩余问题：** 滚动窗口首小时不包含升级前的逐调用历史。链路演示样例不是生产模型流量。尚无独立审查者确认实现。
