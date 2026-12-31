# 2.3 搜索与研究：跨站比对与勾选入库

## 触发与行为

聊天执行 `/研究`、模型调用 `deep_research` 或管理员在「搜索与研究」点击「开始研究」时，使用同一个研究执行器。相关约束见[回合编排](../subsystems/runtime-turns.md)、[模型路由](../subsystems/llm-router.md)和[隐私墙](../subsystems/ledger-privacy-recall.md)。未改变宿主契约或核心表。

| 场景 | 改动前 | 现在 |
| --- | --- | --- |
| 多次检索 | 每次优先同一家，失败才换家 | 在原 `maxQueries` 内优先未成功使用过的引擎。只有一个查询且有剩余名额时，以同一查询再尝试其他引擎一次；`maxQueries=1` 不追加。各轮按排名交错，优先不同主机。 |
| 证据 | 按 URL 字面值去重，来源清单可能截断 | 合并追踪参数、锚点及参数顺序差异，合并同 URL 的查询和引擎，过滤相同长摘要，预留完整链接。编号关联站点、URL、命中查询、引擎、正文或摘要摘录。 |
| 归纳 | 仅请求模型输出结论 | 模型按编号比较异同与局限；无模型或模型输出额外 HTTP 链接、越界编号时回退摘录，未标引用时显式提示。另按跨站摘录列出可能转载的相同句子、相同单位的数值或证据缺口。只报告文本现象，不判定数值指向同一对象，不把链接数、不同主机或引擎数当成事实验证。 |
| 复用 | 仅本轮文本和调用日志 | 仅控制台主动发起且有来源的报告可回看、复用问题、导出 JSON 或人工选择出处入库。聊天研究结果只返回当前工具调用，不进入控制台报告。 |
| 失败、取消 | 上游不响应中止时可能继续等待；取消后可能归纳残缺资料 | 规划、搜索、精读、归纳等待均受取消约束；主动取消、连接断开或插件卸载中止研究，不另存部分报告。单源不可用可在预算内换家，取正文失败保留摘要，时间不足跳过后续步骤。 |

## 接口、状态和审查边界

- [工具与执行器](../../plugins/ext-research/tools.ts) → [搜索路由](../../plugins/ext-research/router.ts) → [供应商](../../plugins/ext-research/providers.ts)。仍按 `maxPages`、`pageMaxChars`、100 秒研究总预算和每跳超时执行；每跳走原限额、费用预占、释放、熔断和日志。研究精读记为 `deep_research`，不走免配额的 `try`。供应商 API 拒绝自动跳转；[证据筛选](../../plugins/ext-research/evidence.ts)及转交精读前校验无凭证公网 HTTP(S) URL。精读由配置的供应商完成，插件不直接连接搜索结果站点；不推断供应商内部的 DNS 或抓取策略。
- 新的深度研究日志及私聊搜索、读网页、搜图日志隐藏查询、首条标题、URL 和供应商错误正文，保留用量。旧日志不迁移。外部搜索和归纳仍需把问题或摘录交给已配置的服务，勿输入机密。
- [控制台路由](../../plugins/ext-research/routes.ts) 经宿主 WebUI 鉴权与同源检查。在 `/api/ext/ext-research` 下，`POST /reports/run` 接受 `{id,question}`（32 位十六进制请求编号、1–500 字）；同编号在途或已有报告时拒绝，同时至多两个控制台请求。`POST /reports/cancel` 接受 `{id}`。`GET /reports` 只读 `ext-research` 插件缓存 `studio-reports-v1`，最多显示近 7 天最新 12 份，写入时剔除过期记录，缓存整体最后写入 7 天后过期；清空调用日志不会删除报告。没有按聊天会话读写报告的 API。
- [报告面板](../../web/src/views/extensions/ResearchReports.tsx) 不默认勾选来源或知识库。管理员先查看摘录，勾选后经 `ext-knowledge-base` 的 `GET /bases` 选择目标及可见范围，再确认入库。[上传构造器](../../web/src/views/extensions/research-import.ts)只发送选中的标题、原始 URL、标注类型的摘录与目标 `baseId`、`scopeKey` 等上传元数据，逐条 `POST /upload`，不传问题、查询或模型归纳。知识库插件复核目标、校验出处并负责去重和索引；已成功条目取消勾选，失败项保留待处理。未启用知识库时仍可查看或导出，不退回自动写库。

## 验证证据

- `./node_modules/.bin/vitest run tests/plugins/ext-research*.test.ts --silent`：5 个文件、61 项通过。使用本地模拟供应商、模型与临时 SQLite。覆盖多引擎轮换、首家占满候选、跨站对照、异常引用、危险 URL、无预算、无响应时取消、日志脱敏、报告上限与过期、未确认和未选内容不上传。
- `./node_modules/.bin/eslint plugins/ext-research web/src/views/extensions/Research{View,Reports}.tsx web/src/views/extensions/research-import.ts tests/plugins/ext-research*.test.ts` 通过。
- 核对宿主鉴权、扩展分发、缓存和知识库上传路径。按分工未运行全量检查、构建、浏览器交互或真实供应商请求；入库测试覆盖请求构造，非真实端到端写库。未改变实际数据目录。
