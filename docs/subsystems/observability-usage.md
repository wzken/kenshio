# token 用量、输入缓存命中率与调用表现

## 职责与边界

[模型路由](./llm-router.md)发出用量和尝试两种事件。[统计插件](../../plugins/ext-observability.ts)聚合后通过 `GET /api/ext/ext-observability/summary?range=...` 提供摘要。[统计与缓存](../../web/src/views/ObservabilityView.tsx)按机器人实例或模型查看明细，按总用量展示有上报记录的模型和会话各前 10 名，可复制完整标识或整榜。统计不依赖开启链路详情；[链路追踪](../../web/src/views/TraceView.tsx)继续使用 `/traces` 和 `/trace-toggle`。

## 数据来源与分母

- [决策链路中的历史路由](../changes/p23-evidence.md)以实际请求为键，只展示最后一次对话模型请求的有界摘要。与全局尝试计数及[当前会话规则来源](../changes/p24-rule-sources.md)口径不同，不能相互推断。

- 消息趋势、平台排行来自独立的 `GET /api/cognitive/message-stats?range=...`。只统计可见、已入账的真人入站消息；按适配器实例汇总，来源缺失归 `unknown`。不从调用尝试、用量或链路推算消息数。两份统计分别请求、分别报错，不用另一份数据补缺；统计插件不读取核心账本。
- 输入缓存命中率 = 所选窗口、分组或桶的 `sum(cachedTokens) / sum(promptTokens)`，不平均各条百分比。无输入显示“—”，有输入无命中显示 0.0%。旧摘要和分组 `cacheHitRate` 仍保留四位小数且无输入返回 0；页面直接用分子、分母计算。尝试成功率为 `(attempts - failures) / attempts`，无尝试显示“—”。

- `llm/usage`：由驱动提供的真实用量。`totalCalls`、分组的 `calls` 为用量上报条数，**不是**所有模型尝试数。`totalTokens = promptTokens + completionTokens`，`cachedTokens` 是输入子集。`avgLatencyMs`、`avgTtftMs` 为旧用量口径，后者只基于 `ttftCalls`，无样本时旧接口仍返回 0。
- `llm/attempt`：[路由](../../src/plugins/llm-router/routing.ts)调用对话协议驱动时，每次候选尝试、重试分别记录成败，即使未返回用量也计次。不涵盖语音识别、向量化等非该路径调用。失败率 `failureRate = failures / attempts`，不是用户回合失败率。总耗时与首个增量延迟分别以有效样本 `timedAttempts`、`firstSamples` 为分母，返回 `avgAttemptLatencyMs`、`avgAttemptTtftMs`（毫秒）；接受实测 0，丢弃负值和非有限数。没有样本时相应指标为 `null`，页面显示“—”。不从用量条数、备注或链路耗时推断尝试、失败或首字时间。
- `bot/trace`：旧 `degradedRate` 仍取链路备注命中的降级请求数除以链路总数，`zeroTokenRate` 沿用拦截请求数除以（拦截数 + 进入模型的链路数与用量条数两者较大值）。两者均不参与新失败率统计。
- `byBot` 只认[事件契约](../../src/contracts.ts)的显式 `botId`（适配器实例标识）；正常聊天与子代理可传递。没有标识的事件和旧数据统一为 `botId: null`，不猜测会话前缀、当前机器人或默认账号。`byModel`、`bySession`、`byCaller` 分别按实际模型 UID、会话和调用方聚合，按总用量降序，持平时按尝试数降序。空模型标识归 `unknown`。定时任务使用显式 `callerId`，不解析会话名猜调用方。

## 管理员私聊 `/stats`：运行提示

原来 `/stats` 只返回 24 小时统计和前三会话。现在群内管理员仍看到原统计；**管理员私聊**另见本机运行提示，最多列出 6 个受影响对象并汇总余数。统计查询失败仍可读到运行提示。没有记录不代表所有服务都在线。

- **入口与权限。** [指令管线](../../src/engine/pipeline.ts)直接处理真人 `/stats`，`slashOnly` 禁止模型或普通工具调用；[插件](../../plugins/ext-observability.ts)执行时再用 `ctx.auth.isAdmin(event)` 复核，缺失、异常或仅有群管理身份均不授权。没有新开关、页面、推送、主动探测或模型请求；HTTP 摘要不增加运维数据。
- **模型。** [路由](../../src/plugins/llm-router/routing.ts)在实际失败尝试上提供可选 `code`、`filterStage`，不传错误原文。`observeOperations` 按模型 UID 分开，按原因合并，计数单位是尝试（含重试），不是用户或回合。鉴权失败（核对密钥、账号和模型权限）与额度不足一次即提示；限流、连接失败或超时、服务端异常、空或格式异常的响应，各自需在 5 分钟内至少两次。相同模型一次成功即清除其所有故障，备用成功不会清掉主模型记录。取消、参数错误、上下文超限、旧事件无分类和未知码不推测原因。
- **上游内容拒绝。** `CONTENT_FILTER` 只按输入、生成、阶段未明另计匿名次数，不展示会话和模型，不触发也不解除运行异常。即使同一个用户多次被拒绝也不判为系统故障。原尝试失败率口径不变。
- **机器人。** 查询时只读[接入实例快照](../../src/plugins/bots/fleet.ts)；`retrying` 表示正在重连，`error` / `unavailable` 仅说明接入未就绪，不能证明凭据失效。仅当同一 OneBot 实例[近期上报 `bot_offline`](../../src/plugins/adapter-onebot/index.ts) 且当前 `unavailable` 才提示检查登录；`platform/delivery-ready` 清除离线证据。已连接、正常轮询、停用或移除的实例不再显示。只有通用状态的实例（如 Telegram）不从日志或错误文案推断具体原因。
- **生命周期与脱敏。** 此观察只在本次插件挂载的内存中维护，至多保留 512 个模型、65 个离线实例和三种拒绝阶段。每类记录距最近一次超过 5 分钟即淡出，重新挂载清空；淡出并非确认恢复。只展示受限的标识，异常格式或疑似凭据的模型标识改用摘要短码，不展示事件原文、用户、机器人名称或地址。不改变统计表、保留期、路由健康策略或重试行为。

## 兼容接口：模型价格（统计页面不展示）

在「配置 → 系统与存储 → 用量统计与链路追踪 → 模型单价」填写 `modelPrices`，键与按模型明细中的完整 UID 相同。单位为人民币元 / 百万 token。例如（仅说明格式，不提供内置价格）：

```json
{ "ep1/chat": { "input": 2, "cached": 0.5, "output": 8 } }
```

估算费用为 `((输入 - 缓存命中) × input + 缓存命中 × cached + 输出 × output) / 1_000_000`。无缓存优惠时把 `cached` 设为 `input` 的值。三项必须都是有限非负数，显式 0 表示免费。缺失、非法或未知模型不计价。`pricedCalls`、`unpricedCalls` 分别为已计价、未计价的用量条数；`estimatedCost` 只合计已计价部分，无已计价用量则为 `null`。没有上报用量的尝试不进入任一费用计数。调整配置生效后按当前价重算所选时段，**不是历史账单**，不包含其他费用或供应商阶梯价。

## 记忆成本独立口径

新增[质量观察](../changes/memory-p7.md#质量观察)。它不是全局用量的分组或模型自动打分。只有主动开放且本人确认的私聊才会记录合格成功回合。耗时使用回合与检索计时，token 仅估算自动召回文本；质量分母仅含该项已标注样本。撤回清空该私聊的质量数据，原始账本与平台历史不会因此删除。

[记忆成本](../../src/studio/memory-cost.ts)不是以上小时桶的筛选。`memory-system` 只在完整模式监听整理阶段的 `llm/usage` 和 `llm/attempt`。按 UTC 自然日、模型与环节保存整机匿名合计，开新桶清理本模块 30 日前的桶。用量、尝试、预算扣量不得相加。失败不重试原模型；没有上报的历史不补造。另可按具体会话汇总最多 20,000 条已提交共享聊天的四段估算，不读提示词。价格由当前浏览器单独设置，不从全局价格接口导入。见[用量测试](../../tests/studio/memory-cost.test.ts)。

## 存储与失败

- 只在不存在时一次创建版本 7。版本错配、缺表、非法 Trace 状态文件均拒绝使用，不重建或回填。小时主键包含 `bot_id`。每个事件在同一事务内写入小时桶和最近明细；两类事件彼此独立，不假定一一对应。
- `1h` 使用入库时间最近 60 分钟（含两端），不会拿小时桶回填。`24h`、`3d`、`7d`、`30d` 取含当前未完小时在内的最近 24、72、168、720 个小时桶，排除未来桶。非法范围回退 `24h`。保留期 `retentionDays` 默认 7 天，较长窗口只显示仍保留的记录。
- 摘要 `trend` 与总量、排行共用查询结果，按上述五种范围依次每 5 分钟、1 小时、3 小时、6 小时、24 小时一桶。`start` 为起始毫秒，升序补空桶，计数补 0、无输入的 `cacheHitRate` 为 `null`。可切换总用量、缓存命中率、尝试与失败、用量上报。原 `hourly` 仍固定最近 24 个小时桶供其他页面使用。
- 写入失败记录错误，不重试模型。摘要读取失败返回 HTTP 500，控制台提示刷新；旧记录不会以 0% 失败或 0 ms 首字显示为新样本。

## 验证

[插件测试](../../tests/plugins/ext-observability.test.ts)覆盖旧表拒绝与原库不变、重启、实例归因、用量和尝试分离、样本计数、定价与窗口；[页面测试](../../tests/studio/cache-stats.test.ts)覆盖缓存率、榜单与独立消息统计；[路由测试](../../tests/llm-router.test.ts)覆盖驱动路径。定向运行 `npx vitest run tests/plugins/ext-observability.test.ts tests/studio/cache-stats.test.ts tests/llm-router.test.ts tests/ui-copy-console.test.ts`。

[运行提示测试](../../tests/plugins/ext-observability-operations.test.ts)通过真实指令管线、内存 SQLite、模拟接入快照及注入本地响应的路由，验证 403 内容拒绝与 401 鉴权、429 限流、网络错误的区分，以及权限、脱敏、归并、恢复和失败隔离。定向运行 `node_modules/.bin/vitest run tests/plugins/ext-observability*.test.ts --maxWorkers=2`（2 个文件、30 项通过）与 `node_modules/.bin/eslint plugins/ext-observability.ts tests/plugins/ext-observability*.test.ts`（通过）。本次仅对这三个 TypeScript 文件做诊断，不替代全仓检查；未连真实平台或模型。
