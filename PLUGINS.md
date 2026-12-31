# PLUGINS.md — Kenshio v2 业务插件规格与索引

> 本文件是 **Kenshio v2（`CONTRACT_VERSION = 3`）** 的业务插件清单与规格入口。开发插件时参阅 `AGENTS.md`、`src/sdk.ts`、`docs/PLUGIN-CONTRACT.md` 与本文件对应单节。
> 业务插件**不设单文件行数硬上限**；单文件插件放 `plugins/ext-<name>.ts` / `plugins/tool-<name>.ts`，复杂插件用 `plugins/ext-<name>/index.ts` 目录形态，按职责拆分文件即可。
> 原 `memory-iris` / `ext-media` / `ext-meme` / `ext-asr` / `ext-proactive` / `ext-persona` / `ext-learning` / `ext-web-read` / `ext-memory-wiki` 已在 M6 清场；记忆、媒体与表情包能力分别由 `src/ledger/**`、`src/runtime/media-vault.ts` 与主控制台 `CognitiveView` / `MediaVaultView` 承接。

安装插件、构建聚合 ZIP 与配置说明见[原生插件包](docs/plugin-packages.md)；内部模块保持自己的身份和资源生命周期，不必单独发布。

**会话与记忆**：`conversation-core` 持有会话历史、权限、人格与工作记忆；`memory-system` 单独提供长期读写、召回和后台学习。默认装配中，表达习惯采样和人格演化仅在可写的 `longTermMemory` 服务存在时注册；卸载会撤销对应的工具、页面、路由和采样监听。详见[装配说明](docs/subsystems/profiles.md)。

## 0. AstrBot WebUI 功能盘点与取舍矩阵

| AstrBot WebUI 模块 | 核心能力 | 本项目归属 | 决策与理由 |
| :--- | :--- | :--- | :--- |
| **服务提供商 (Providers)** | 多大模型与 Embedding 接入、参数管理 | **核心底座** | `src/plugins/llm-router`（L1–L3 自主发现、8 角色路由（含 ASR）、`judge`、Embedding Profile 切换） |
| **本地插件管理** | 启停、重载、Schema 表单、本地目录发现 | **核心底座** | `src/plugins/webui` + `pluginManager`（一项扩展一张卡；独立开关、数据位置、ZIP / 固定 GitHub 提交预审安装、快照回滚、[重装与卸载](docs/changes/plugin-removal.md)） |
| **系统设置与版本信息** | 代理、安全模式与当前版本展示 | **核心底座** | `boot.mjs` + `lifecycle` + `webui`；核心升级通过替换镜像/容器完成 |
| **聊天工作台 (ChatUI)** | 浏览器多模态测试对话、工具/思考态展示 | **`ext-webchat`** | 脱离 QQ 快速调试人格、工具、隐私墙与产物交稿 |
| **人格设定 (Persona)** | 多人格 Prompt、工具白名单、按会话绑定 | **核心认知账本 + 主控制台** | 人格落 `personas` / `persona_sessions` 表，切换走内核 `/人格` 指令与 `CognitiveView`，不再外挂业务插件 |
| **会话配置映射** | 按群/私聊覆盖模型、人格、唤醒策略与限流 | **`ext-session-rules`** | 群级差异化治理与 `/sid`、`/reset` |
| **指令与行为管理 (Commands)** | 启停/重命名指令、权限与作用域覆盖 | **`ext-command-mgr`** | 可视化治理工具三合一入口，防误触发与 Token 膨胀 |
| **未来任务 (Cron Jobs)** | Cron/一次性定时主动唤醒 Actor 或调工具 | **`ext-cron`** | 定时简报、群提醒；同时暴露模型工具支持自然语言设提醒 |
| **知识库 (Knowledge Base)** | 文档/URL 上传、分块、向量检索与命中测试 | **`ext-knowledge-base`** | 复用 `storage` 与当前 Embedding Profile，零额外向量库进程 |
| **统计与链路追踪 (Stats & Trace)** | Token、耗时、状态图 Trace 回放 | **`ext-observability`** | 量化低 Token 目标（门控拦截率、KV-Cache 命中、工具耗时） |
| **MCP 与技能 (MCP / Skills)** | 远程 MCP 工具接入、`SKILL.md` 懒加载 | **`ext-mcp-skills`** | 仅 HTTP/SSE 远程 MCP（无 `child_process`）+ 低 Token 懒加载 |
| **子代理编排 (SubAgents)** | 专用模型 + 受限工具的子代理委派 | **`ext-subagent`** | 隔离主对话上下文，防递归 |
| **维护、备份与安全** | 热备、脱敏诊断包、WebUI 2FA | **`ext-maintenance`** | 7×24 运维刚需（SQLite 热备、诊断包、TOTP） |
| **联网搜索 / 深度研究** | 多引擎搜索、抓取、先研究再回答 | **`ext-research`** | 多引擎自动换家 + 预算/用量面板 |
| **QQ 生态增强** | 表情/骰子/卡片语义化、群管动作 | **`ext-qq-sense` + `ext-qq-actions`** | 读/写职责拆两个插件，高危动作走审批与一次性确认码 |
| **人格采样与演化** | 群聊语料采样、受控区块候选与审批 | **`ext-persona-learn` + `ext-persona-evolve`** | 采样与审批分离，演化落 SQLite 事务 |
| **平台适配器中心 (PlatformPage)** | 多 IM 平台重型配置页 | **不单做总控页** | 适配器独立插件化，由 `PlatformManager` 能力矩阵 + 主控制台卡片管理 |
| **隔离执行** | 聊天中运行 Python/Bash | **`ext-sandbox`** | 通过内核 Linux 沙箱或独立 Sidecar 执行，工作区按会话隔离 |
| **媒体 / 表情包管理** | 图片归档、按会话回看、表情包库 | **核心 `MediaVault` + `MediaVaultView`** | 内容寻址 `data/media/blobs/` + `media_assets` 单表，一级工作台承接，不再保留 v1 独立插件 |
| **自定义侧边栏拖拽排序** | 拖拽重排一级/二级菜单 | **不引入** | 保持「主导航 + 可折叠扩展分组」的零构建轻量前端 |

---

## 0.1 实现索引

> 业务插件不设单文件行数硬上限。仍需插件私有多页交互的 7 个业务视图位于 `web/src/views/extensions/`，由插件元数据 `view` 键声明；旧 `plugins/ui/*.html` 与 Vue 运行时已下线。

| 插件 | 文件 | 界面入口 | 依赖注入 |
| :--- | :--- | :--- | :--- |
| 网页聊天测试台 | `plugins/ext-webchat/index.ts` | 一级 `chat`（`WebChatView`） | pipeline, webui（`ingress/platform` 运行期 get） |
| 会话配置映射 | `plugins/ext-session-rules.ts` | 配置中心 | pipeline, webui, governance |
| 指令与工具治理 | `plugins/ext-command-mgr.ts` | 插件与能力 | pipeline, webui |
| 定时调度器 | `plugins/ext-cron/index.ts` | `view: cron`（`CronView`） | pipeline, webui（`storage/platform` 可选注入，生产走 SQLite） |
| 知识库 | `plugins/ext-knowledge-base.ts` | `view: knowledge-base`（`KnowledgeBaseView`） | pipeline, webui, llm, storage |
| 统计与链路追踪 | `plugins/ext-observability.ts` | 数据与日志 | pipeline, webui, storage |
| MCP 与 Skills | `plugins/ext-mcp-skills.ts` | 插件与能力 | pipeline, webui（`storage` 运行期 get） |
| 子代理编排 | `plugins/ext-subagent/index.ts` | `view: subagent`（`SubagentView`） | pipeline, llm, webui |
| 出站语音合成 | `plugins/ext-tts.ts` | `view: tts`（`TtsView`） | webui（`bot/after-llm` 串行钩子） |
| 运维/备份 | `plugins/ext-maintenance.ts` | 系统设置 | webui, storage |
| 联网研究 | `plugins/ext-research/` | `view: research`（`ResearchView`） | pipeline, storage, webui?, llm? |
| QQ 拟人感知 | `plugins/ext-qq-sense/` | — | pipeline（`platform/storage/webui` 运行期 `ctx.get`） |
| QQ 动作与状态 | `plugins/ext-qq-actions/` | — | pipeline, auth, storage?, approval?（`platform` 运行期 `ctx.get`） |
| 申请通知与 QQ 社交台 | `plugins/ext-qq-notify.ts` | `view: qq-social`（`QqSocialView`） | pipeline（`platform/storage/webui` 运行期 `ctx.get`） |
| 人格采样 | `plugins/ext-persona-learn/` | — | pipeline（`llm/webui` 运行期 `ctx.get`） |
| 人格自迭代与学习中心（SQLite 受控区块） | `plugins/ext-persona-evolve/` | `view: persona-center`（`PersonaCenterView`） | pipeline（`cognitive/webui/approval` 运行期 `ctx.get`） |
| 会话工作区 | `plugins/ext-workspace.ts` | `view: workspace`（`WorkspaceView`） | pipeline, storage |
| 隔离代码沙箱 | `plugins/ext-sandbox.ts` | — | pipeline（`sandbox` / `storage` 运行期 `ctx.get`） |
| 帮助与能力目录 | `plugins/tool-help.ts` | — | pipeline |
| 运维指令 | `plugins/tool-ops.ts` | — | pipeline, pluginManager?, lifecycle? |

## 1. 通用插件约束（所有扩展插件必须遵守）

- **代码体量与拆分**：业务插件**没有行数硬上限**（按职责拆分成多个子模块即可；原 `kind: "service"` 服务型豁免概念已随 `memory-iris` 下线退出历史）；内置业务视图统一放在 `web/src/views/`（React 19 + Tailwind v4），插件通过 `registerPage({ view })` 声明视图键，宿主不得硬编码插件 ID。仅面向外部插件的可选第 3 档页面继续使用受限沙箱 iframe + `KenshioBridge`。
- 业务插件通过 `#kenshio/sdk` 导入内核契约和运行时工具。插件包内的相对导入使用 `.ts` 后缀。
- **可逆托管**：所有监听、路由、页面、定时器、会话等待器必须经由 `ctx.on` / `ctx.effect` / `ctx.pipeline` / `ctx.webui` 注册，卡片关闭开关即毫秒级卸载干净。
- **编码禁令**（门禁 lint，非安全隔离）：禁止 `child_process`、`worker_threads`、`process.exit`、`process.dlopen`、`createRequire`、`fs.rm*` / `fs.unlink*`；清理缓存走 `ctx.storage.cache(插件名)`，网络访问统一用 Node 原生 `fetch()`。进程与容器边界见 `docs/architecture/memory-ops.md` §9–§10。
- **双轨存储与缓存**：短期小数据放插件内存（配 `ctx.effect` 清理定时器）；可丢弃 KV/TTL 与文件缓存统一走 `ctx.storage.cache(插件名)`（落 SQLite `plugin_cache` 与 `data/cache/<插件名>/`，由核心代删、不入备份）；持久化业务文件统一归入 `data/plugin-data/<插件名>/`（纳入热备；调 `ctx.storage.pluginDataDir(插件名)`）；严禁写 `/tmp` 或把临时缓存散落到 `data/` 根目录。
- 回合守卫通过 `ctx.pipeline.registerGuard(name, fn)` 注册，返回 `false` 即终止回合。工具守卫通过 `ctx.on('tools/guard', fn)` 同步返回 `{ deny: reason }` 或 `undefined`，宿主 在首个拒绝处停止。需要人工审批时使用 `tools/pre-execute` 的 `ask` 决策。
- 会话模型、人格和提示词由 `ctx.pipeline.registerTurnRule({ id, resolve })` 按首个写入值确定。所有规则的工具白名单取交集。`bot/prepare-context` 在工具选择后收到本轮实际工具清单。`bot/after-llm` 提供回合观测。结构化判断通过 `ctx.llm.judge()` 发起。
- **超时、敏感配置与权限**：耗时超过 15 秒的工具必须声明 `timeoutMs`（上限 120s）；下游超时必须 `≤ 工具超时` 并在取消时传播 `signal`；API Key/Token 等字段须在 `schema` 标 `secret: true`（界面遮罩、诊断包自动脱敏，插件不得日志回显）；任何可检索表必须带 `visibility` + `scope_key` 并使用 `ctx.storage.privacyClause(event)`；`adminOnly` 只认 `ctx.auth.isAdmin(event)`。
- 服务与事件签名见 [插件契约](docs/PLUGIN-CONTRACT.md)。

---

## 2. 插件规格明细

### 1. 网页聊天测试台（`ext-webchat`）

- **文件落点**：`plugins/ext-webchat/index.ts`（会话存储/SSE/路由 + `network=web` 平台适配器）+ `web/src/views/WebChatView.tsx`（一级 `chat` 入口）；`inject = { required: ['pipeline', 'webui'] }`。
- **能力**：把浏览器消息封装为 `synthetic` 的 `UnifiedMessageEvent`，优先投递 `ctx.get('ingress')`，否则回退 `ctx.pipeline.dispatch`；经 `event.onProgress` / `event.reply` 把流式文本、思考链、工具状态与 Token 经 SSE 推回页面。`platform`/`ingress` 为运行期 `ctx.get`，未声明 inject。
- **路由**：`POST /send`、`GET /stream/:sessionId`、`GET /sessions`（`q/limit/offset`）、`DELETE /sessions/:id`、`PATCH /sessions/:id`（重命名）；会话与消息落 `data/plugin-data/ext-webchat/`。
- **配置**：`defaultMode`、`mockGroupId`、`mockUserId`、`allowObserveMemory`（默认关闭；关闭时后端强制 `skipMemory=true`，请求体 `writeMemory` 不能绕过）、`mockAsAdmin`（必须能在 `admins.json` 找到 mockUserId 才生效）。
- **边界**：全局内存会话缓存 50（磁盘保留）、pendingTelemetry 200 条/5 分钟 TTL、单会话 SSE 最多 5 条；单图 ≤3MB、单音 ≤3.5MB、单次合计 ≤3.5MB；HTTP 媒体拒绝本机/私网/保留 IP 与 userinfo；写入 JSONL 的超大 base64 降级为 `kenshio:omitted:*` 占位。
- **验收**：可切换私聊/群聊发消息；关闭「写入记忆」时后端强制不污染 `memory.db`；`/生图` 等 0-Token 指令直通；SSE 仅稳定 3 秒后才清零重试计数。

### 2. 会话配置映射与权限治理（`ext-session-rules`）

- **文件落点**：`plugins/ext-session-rules.ts`；交互面吸收进配置中心；`inject = { required: ['pipeline', 'webui', 'governance'] }`。
- **能力**：按 `sessionId` 覆盖模型、人格、唤醒模式、速率限制；**黑名单/限流/陌生会话保护由核心 `governance` 的 `registerGuard` 执行**，本插件只负责规则管理与优先级 100 的 `decide` 覆盖（模型/人格/工具白名单），不重复实现 guard。
- **工具**：`session_sid`（`/sid`）、`session_reset`（`/reset`，`adminOnly`）。
- **验收**：改配置后无需重启生效；不同会话互不串台；限流命中返回冷却提示。

### 3. 指令与工具治理中心（`ext-command-mgr`）

- **文件落点**：`plugins/ext-command-mgr.ts`；交互面吸收进「插件与能力」；`inject = { required: ['pipeline', 'webui'] }`。
- **能力**：全局启停/重命名斜杠指令与模型工具、维护触发词与常驻状态、动态生成 `/commands`；通过 `listTools()` / `setToolPolicy()` 操作，不直接改插件源码。
- **工具**：`command_help`（`/commands`）；配置 `hideDisabledInHelp`。
- **验收**：关闭工具后模型不再挂载其 Schema；重命名后斜杠与触发词同步；并发修改不丢配置。

### 4. 未来任务与定时调度器（`ext-cron`）

- **文件落点**：`plugins/ext-cron/index.ts`（SQLite 存储/调度循环/ACL/路由）+ `plugins/ext-cron/scheduling.ts`（Cron 解析、真实 network、Actor pulse 与 JSON Framing）+ `web/src/views/extensions/CronView.tsx`；`inject = { required: ['pipeline', 'webui'], optional: ['llm', 'storage', 'platform'] }`。
- **数据**：通过 `ctx.storage.ensureSchema` 一次创建版本 2 的 `ext_cron_jobs`、`ext_cron_runs` 和 `ext_cron_events`。已有表只接受当前结构，不导入 JSON，不改写网络。记录最多保留 30 天且不超过 200 条。
- **能力**：Cron / 一次性任务，动作支持直发消息、工具调用与唤醒 Actor；自然语言设提醒由模型工具触发。`config.model` 经 synthetic 事件 `__cronModel` 在 `prepare-context` 中写入 `decision.model`。network 从 `ctx.platform.listAdapters()` 的真实适配器元数据读取，不按 `webchat ? web : qq` 硬编码。
- **工具**：`schedule_task`、`list_tasks`、`cancel_task`、`edit_task`；列表展示创建者、管理员标记与 `chat/webui` 来源。
- **权限/边界**：`schedule_task` 非 Bot 管理员只允许 `action:'message'`；群聊中 `cancel_task` / `edit_task` 仅允许 `senderId === creator_id` 或 `ctx.auth.isAdmin(event)`，`origin:'webui'` 任务禁止普通成员删除；`tool/agent` 唤醒前重新复核创建者当前仍是 Bot 管理员，撤权后 fail-closed。全局最多 200 任务；`name ≤100`、`payload ≤4000`、`toolArgs` 序列化 ≤4000。
- **调度不变量**：每轮先在事务内抢占（`claiming=1` 并推进 `next_run_at`，one-shot 直接置停用）再执行，崩溃/重启不会重发 one-shot；同 tick 同 `scopeKey` 的消息/工具任务合并为一个 Actor pulse，agent 任务合并为一个 ingress pulse；离线重启只补跑最新一次。`agent` 正文固定为单行 `JSON.stringify({ schedule_id_json, reminder_prompt_json, occurrence_at })`，其中动态字段再次 JSON 转义，`occurrence_at` 为 RFC3339 UTC。
- **删除排空**：手工试跑与 tick 共用 `claiming` 单飞；删除先进入 `_deleting`、取消在途 controller 并等待执行收尾，再事务删除任务与运行记录，迟到工具结果不会投递。
- **路由/前端**：`GET /preview`（返回归一化 Cron 与摘要）、`GET /jobs`、`POST /jobs`、`PUT /jobs/:id`、`DELETE /jobs/:id`、`POST /jobs/:id/toggle`、`POST /jobs/:id/run`；页面支持编辑、toolArgs JSON、runAt、日志筛选、300ms Cron 预览防抖、时区一致格式化。
- **验收**：SQLite 旧结构拒绝/重启恢复、同秒到期批处理、one-shot 不重发、群聊创建者/管理员 ACL、撤权唤醒拒绝、单行 Framing、删除排空与 runs 双裁剪均有单测。卸载后清理 tickTimer 与在途 controller。
- **排期不变量**。`nextCronRunAt` 从起点之后第一个 UTC 整分钟开始，向前搜索最多 `8 × 366` 天，以覆盖跨非闰世纪的 2 月 29 日排期。令 `t` 为当前候选分钟。每轮开始时，起点与 `t` 之间的候选均已排除。日期、小时或分钟不匹配时，跳步只排除 UTC 日内同一偏移区间中不可能命中的分钟。偏移改变时重新计算，时钟回拨产生的两个有效 UTC 分钟均能命中。每轮严格前进，所以首次返回的匹配是搜索范围内最早的一次。该推理依赖单个时区在一个 UTC 日内至多变更一次偏移。[排期测试](./tests/plugins/cron-scheduling.test.ts) 用逐分钟搜索对照生成的表达式及多个实际时区切换。

### 5. 轻量知识库 RAG 工作台（`ext-knowledge-base`）

- **文件落点**：`plugins/ext-knowledge-base.ts`（单文件；SSRF/分块/路由均按职责分区收敛于此）+ `web/src/views/extensions/KnowledgeBaseView.tsx`；`inject = { required: ['pipeline', 'webui', 'llm', 'storage'] }`。
- **能力**：文档/URL 入库、中文优先递归分块、FTS5 + `vec0` 混合召回、多库 BM25 校准 + RRF 去重、可选 Rerank 与命中测试；复用当前 Embedding Profile，不引入额外向量库进程。
- **数据**：复用 `data/memory.db`，经 `ctx.storage.ensureSchema('ext-knowledge-base', 4, tables, ddl)` 建独立表（`kb_bases` / `kb_docs` / `kb_chunks` / `fts_kb` / `vec_kb`），与认知账本物理隔离。
- **工具**：`search_knowledge_base`；路由包含 bases CRUD、`GET /docs`、`DELETE /docs/:id`、`POST /docs/:id/reindex`、上传/URL/检索测试/分块。
- **排序**：FTS5 BM25 按知识库 min-max 校准，稠密分全局 min-max，两路以 `k=60` RRF 融合；正文 SHA-256 去重。可选 Rerank 走共享 `net-guard` 校验，`401/402/403` 按 `300s → 600s → 1200s → 1800s` 熔断并降级 RRF；熔断指纹绑定 `baseUrl + sha256(apiKey)`，日志脱敏 Key 与 URL query。
- **边界**：单文档 ≤2MB；同库完全相同内容 SHA-256 去重；URL 抓取流式读取硬上限 1MB；PDF/DOCX/XLSX/EPUB 仅在断网 Sidecar 解析，主容器零解析库；`pending` 向量回填每批 100 条；`auto_slot` 检索 3 秒 AbortSignal；`GET /docs/:id/chunks` 必须带 `scopeKey`，`global` 仅允许 public 文档；group/private scope 统一归一化为 `group:*`/`private:*`，不再双重拼前缀。
- **验收**：上传后可召回；隐私墙生效（跨会话不可见）；中文分块保留句末标点；Rerank 失败自动降级且熔断期不重复请求；删除文档同步清理 FTS/向量/chunks；公共库分块可通过 `global` 查看。

### 6. 用量统计与链路追踪（`ext-observability`）

- **文件落点**：`plugins/ext-observability.ts`；交互面吸收进「数据与日志」；`inject = { required: ['pipeline', 'webui', 'storage'] }`。
- **能力**：Token 用量、KV-Cache 命中率、常驻工具建议、请求级瀑布流 Trace 与状态图节点耗时；`usage_metrics`（v7）按 `hour_bucket + model_uid + session_id + caller_id + bot_id` 聚合，并记录平均首字延迟 `avgTtftMs` 与按调用方拆分的 `byCaller`。数据经 `storage` 聚合；`traceEnabled` 原子持久化到 `data/plugin-data/ext-observability/state.json`，重启保持。
- **工具**：`obs_stats`（`/stats`，`adminOnly`）。
- **边界**：`pendingRequests`/`lastUsage` 各 200 条 LRU + 5 分钟 TTL；Trace 关闭时只保留轻量工具触发信息、不采集 `contextSlots`；写入/返回前敏感键脱敏、单槽正文截断 300 字；多工具请求的 uncached token 按工具数均摊；`GET /traces` 支持 `sessionId/model/q/limit` 过滤。不完整或错版的表直接拒绝，不删除、不回填。
- **验收**：统计与 `turn_traces` 对齐主要口径；页面可按会话/模型点击下钻、搜索与导出 JSONL；不把明文密钥/原文写进 Trace。

### 7. 远程 MCP 与 Agent Skills 扩展桥（`ext-mcp-skills`）

- **文件落点**：`plugins/ext-mcp-skills.ts`；交互面吸收进「插件与能力」；`inject = { required: ['pipeline', 'webui'] }`。
- **能力**：HTTP/SSE/Streamable HTTP MCP 工具接入（不启子进程），`transport` 持久化；工具懒注册；`SKILL.md` 按需加载；页面维护服务器、工具 scope/adminOnly、常驻策略、连通性与试调。
- **工具**：`load_skill`（注册后由策略设为 `resident: true`）+ 动态 MCP 工具。
- **安全/边界**：私网/环回/链路本地/组播/保留地址拦截，含 IPv4-mapped IPv6、CGNAT `100.64/10`；拒绝 userinfo URL；第 4 跳仍 3xx 报“重定向次数过多”；`GET /mcp` 对敏感 headers 返回 `***1234` + `headersMasked`，提交掩码时保留磁盘原值；`servers ≤50`、托管 `skills ≤100`；工具结果截断 32KB；`getAllSkills` 10 秒 TTL 缓存，托管技能增删改主动失效；ping/test 也登记 `activeSyncs`。
- **验收**：关闭插件后 MCP 工具立即消失；不可达服务器不阻塞启动；`::ffff:127.0.0.1` 与 CGNAT 均被拒绝。

### 8. 子代理编排器（`ext-subagent`）

v2.3 新增[并行协作工具](docs/subsystems/subagents.md)。它们在开启后台委托并有 Jobs 服务时注册。专属角色允许工具为空表示不提供任何工具；工具调用次数与超时可进一步收紧。任务执行和平台送达分开记录。子代理通过 Kenshio 自己的模型路由运行，不依赖外部 CLI。

- **文件落点**：`plugins/ext-subagent/index.ts` + `web/src/views/extensions/SubagentView.tsx`；`inject = { required: ['pipeline', 'llm', 'webui'] }`。
- **能力**：为每个启用的子代理注册 `delegate_<id>` 工具，使用专用模型与受限工具白名单，独立上下文；内置防递归保护，结果汇回主对话。
- **配置**：子代理列表（`id` / `name` / `description` / `triggers` / `resident` / `scope` / `adminOnly` / 模型与工具白名单）。
- **验收**：子代理不能再次委派自身；卸载时中断进行中的子会话；超时向工具透传 `signal`。

### 8.1 出站语音合成（`ext-tts`）

- `tts_speak` 可按名称或记录 ID 选择音色。默认按需调用，只有显式选择 `mode: auto` 才按配置概率合成，失败时继续发送原文本。控制台可用已保存的服务设置试听，试听无需启用出站语音。
- OpenAI 兼容、自定义克隆网关和 Edge 支持登记已有音色 ID。SiliconFlow 使用 `https://api.siliconflow.cn/v1`、API 密钥和支持克隆的模型，例如 `FunAudioLLM/CosyVoice2-0.5B`，支持上传、同步和删除云端音色。
- GPT-SoVITS 使用 `api_v2.py` 的服务根地址，上传参考音频和台词并选择参考及目标语种。跨容器部署时，在 GPT-SoVITS 容器中挂载同一份 `data/tts-voices`，再填写服务侧看到的绝对目录。输出为 WAV。
- Fish Audio 使用 `https://api.fish.audio`、API 密钥和已有 `reference_id`，模型可选，例如 `s3-pro`。自建 Fish Speech 可接收 JSON Base64 参考音频和台词。
- 本地参考音频和清单保存在 `data/tts-voices`，单文件上限 10 MiB。上传、同步和原声回放需要控制台登录。合成响应上限 5 MiB，私网服务须显式允许，所有服务请求均拒绝重定向。

### 9. 运维备份、脱敏诊断与安全增强（`ext-maintenance`）

- **文件落点**：`plugins/ext-maintenance.ts`；交互面吸收进「系统设置」；`inject = { required: ['webui', 'storage'] }`。
- **能力**：SQLite 一致性热备（可脱敏）、备份列表与下载、诊断包导出、RFC 6238 TOTP 2FA 设置与校验；路由 `POST /backup`、`GET /backups`、`GET /backups/:file`、`GET /diagnostics`、`POST /totp/setup`、`POST /totp/verify`。
- **验签清单**：每份备份归档内含 `manifest.json`，格式固定为 `{ formatVersion: 1, kenshioVersion, createdAt, redacted: boolean, checksums: Record<string, string> }`；`checksums` 对除清单自身外的所有归档文件逐项记录 SHA-256，长路径使用 ustar `prefix` 字段无损保存。
- **恢复链路**：`preCheckRestore` 只读执行 Tar Slip/绝对路径/符号链接拒绝、部署版本精确匹配、解包到 `data/.restore-staging-<ts>/`、逐文件 SHA-256 与 SQLite 只读 `PRAGMA integrity_check`；`applyRestore` 先写 `data/.pre-restore-rollback-<ts>/`，再切换 `memory.db`、根级配置与 `plugin-data/`，失败自动回滚，成功后经 `ctx.lifecycle.restartBot()` 优雅重启。
- **凭证边界**：`webui-sessions.json`、信任设备等登录凭证既不写入新备份，也不从备份恢复；恢复成功时显式移入回滚目录。当前 TOTP、备份轮转状态与历史备份目录保留，避免恢复数据时丢失运维安全状态。
- **规范路由**：`POST /api/maintenance/restore/precheck`（JSON `{ file: "backup-slot-N.tar.gz" }`）与 `POST /api/maintenance/restore/apply`（JSON `{ stagingDir, scope }`）由 P1.1 单一 Carrier 的 WebUI 管理员会话保护；底层 `POST /restore/precheck` 同时支持原始归档上传。
- **验收**：热备单飞且原子落盘；诊断包自动抹除密钥；归档清单与恢复 staging 均逐文件验签；主版本不一致、路径逃逸或 SQLite 损坏必须阻断；切换中任一步失败必须恢复原数据；TOTP 在登录时作为第二因素强制校验（开启后失败即拒绝登录），轮换密钥必须先验证当前动态码或有效恢复码。

### 10. 联网搜索与深度研究（`ext-research`）

- **文件落点**：`plugins/ext-research/`（`index.ts` 装配、`config.ts` 配置、`budget.ts` 计价与预算、`ledger.ts` 调用账本、`providers.ts` 引擎客户端与解析、`router.ts` 分道/换家、`tools.ts` 工具与搜图落盘、`routes.ts` WebUI/API）+ `web/src/views/extensions/ResearchView.tsx`；`inject = { required: ['pipeline', 'storage'], optional: ['webui', 'llm'] }`。
- **能力**：DeepSeek / Tavily / SearXNG / Bing / DuckDuckGo 多引擎、自动换家、用量与预算守卫、调用账本；支持「先研究再回答」。
- **工具**：`web_search`、`web_fetch`、`deep_research`、`image_search`；`guideEnabled` 仅在 `web_search`/`deep_research` 实际入选本轮工具时注入搜索分工提示。搜图沿用同一 `BudgetGuard`/`CallLedger` 与可配置 `baseUrl`，支持父回合 `signal` 取消，仅接受 PNG/JPEG/GIF/WebP/AVIF（magic bytes 校验、禁 SVG、4MB 响应体与 10MB 文件上限），SSRF 校验后落 `data/cache/image-search/`，再投递本地文件/WebChat data URL；页面展示服务状态、分工顺序、花费与调用日志。
- **验收**：单引擎失败自动切换；超预算熔断；日志与账本不落密钥。

### 11. QQ 拟人感知（`ext-qq-sense`）

- **文件落点**：`plugins/ext-qq-sense/`（`index.ts` 事件接线 + QQ 平台投递 + `parser.ts` 组件语义化等）；`inject = { required: ['pipeline'], optional: ['storage', 'webui'] }`。
- **控制台**：`ext-qq-notify` 的 `QqSocialView` 通过公开控制事件 `qq/sense-control` 展示 200 条有界事件流、修改模式与忽略群；`qq_sense_snapshot` / `qq_sense_configure` / `qq_sense_clear` 三个 Tool 均显式 `adminOnly=true`，本插件自身也暴露 `GET /state`、`POST /events/clear`、`PUT /config`。
- **能力**：把 QQ 表情、骰子/猜拳/篮球、合并转发、卡片与红包翻译为规范文本写入本轮上下文槽；为受保护组件附加防伪标签并清洗用户伪造标签。
- **平台事件三态**（`off` / `context` / `respond`）：订阅 `bot/platform-event` 处理戳一戳、撤回、进退群、名片/群名/头衔变化与好友/入群申请；`context` 只追加旁听背景，`respond` 构造 `synthetic` 事件并**对所有 synthetic 平台通知**清空 `allowedTools` 防提示词注入；同群 10 秒冷却，`respond` 异常记入事件流 `action: 'error'`。
- **Milky 一致性与边界**：`bot/message-observe` / `bot/prepare-context` 统一用 `isQQPlatform`，Milky 也缓存/解析；单条缓存文本截断 2000 字；事件保留结构化 `groupId`/`platform`，摘要正文脱敏；`ignoredGroups` 原子落盘，忽略群只记 `ignored_group`。
- **验收**：手打假 `[QQ骰子]` 与真实骰子可区分；撤回后后续对话可感知；事件处理不唤醒无关会话；关闭/忽略群不产生响应。

### 12. QQ 互动与群管动作（`ext-qq-actions`）

- **文件落点**：`plugins/ext-qq-actions/`（`index.ts` 工具注册 + `permissions.ts` 权限与身份分级 + `params.ts` 方言参数 + `defs.ts` 元数据 + `target.ts` 目标绑定 + `approval.ts` 审批与审计）；`inject = { required: ['pipeline', 'auth'], optional: ['storage', 'approval'] }`，`platform` 运行期经 `ctx.get` 使用。
- **能力**：按能力包（`status` / `interact` / `message` / `group` / `request` / `send` / `friend` 默认；`file` / `account` / `media` 需显式启用）注册稳定工具集，不随关键词动态增删。`file` 包已覆盖群文件目录创建/删除/移动/重命名；除创建目录外，上传/删除/移动/重命名均按群管权限与审批执行。
- **权限四层**：普通成员只读 + 轻互动 + 当前会话安全结构化段；本群管理员/群主按配置开放群管；Bot 管理员才能跨会话与好友级操作。`get_friend_list` / `get_group_list` / `get_recent_contact` / 查他人的 `get_stranger_info` 固定为 Bot 管理员；`set_group_admin` / `set_group_special_title` 需群主调用且 Bot 自身也是群主；`set_group_leave` 仅 Bot 管理员。群角色永不授予 Bot 管理员权限（唯一信源 `data/admins.json`）。
- **目标层级**：非 Bot 管理员执行踢人/禁言/改名片/改头衔前，会查询目标成员身份，禁止操作同级或更高身份（含群主），查不到身份时 fail-closed。Bot 管理员可在 `allowCrossGroup=true` 且显式 `group_id` 时从私聊跨群执行群管。
- **qq_send**：不再整包 `adminOnly`。普通成员仅能在当前会话发送 `dice` / `rps` / `face` / `share` / `music` 安全结构化段；文本、图片与任何跨会话发送仍限 Bot 管理员。发送 `dice`/`rps` 后自动 `get_msg` 回读真实点数/猜拳结果；跨会话发送成功后向目标 `scopeKey` 追加 `<cross_session_origin>` 旁白原子（不唤醒目标 LLM）。
- **协议/安全**：`qq_message` 暴露 `user_id`；`get_friend_msg_history` 按 SnowLuma/NapCat 方言选择 `message_id`/`message_seq`；`get_forward_msg` 统一发送 `{ message_id }`，来源 id 必须命中本轮入站 `forwardIds`；Bot 管理员只有在 `allowCrossGroup=true` 时才可读取任意来源，返回无 `group_id` 节点仅在来源已证明或已允许跨群时放行；`set_group_sign` 只需 `group_id`；`qq_interact` 提供 `friend_poke`（保留 `send_poke` 别名），私聊仅允许戳当前会话对端（Bot 管理员按产品设计例外）；`set_online_status` 支持语义状态与 `battery_status`。上传文件、头像、群头像与主动发图只接受受控目录（`data/media` / `data/workspaces` / `data/cache`，realpath 防逃逸）或 DNS 解析后所有 IPv4/IPv6 地址均为公网的 http(s) URL；解析失败、私网、环回与保留地址一律拒绝。
- **列表分页**：`get_group_member_list` / `get_group_msg_history` / `get_friend_msg_history` / `get_friend_list` / `get_group_list` 返回紧凑摘要并支持 `cursor`/`page_size`，不再被 2000 字截断。
- **高危操作**：踢人、禁言、全员禁言、改群名、退群、删好友、`_del_group_notice`、资料/头像/在线状态、群文件上传/删除/目录删除等经 `ctx.approval` 返回一次性 id（TTL 120s），须真人 `/qq confirm <id>`（另有 `/qq cancel` / `/qq pending` / `/qq audit`）；审批重放按原事件平台解析适配器，不再硬编码 onebot；审批服务未返回 id 时明确提示“无法 /qq confirm”，续体错误记日志与失败审计。
- **审计边界**：`data/plugin-data/ext-qq-actions/audit.jsonl` 写入前对参数脱敏（token/secret/authorization 等键、base64、长文本 300 字截断），最多保留最新 2000 行并原子替换；`qq/actions-control` 提供 snapshot / 分页 audit（按 action/groupId）/ decide。
- **验收**：越权动作在审批前即被拒绝；确认码不可复用；审计与审批共用同一 entry，`op.settled` 防双执行；`_del_group_notice` 普通成员拒绝、群管需审批。

### 13. 好友/入群申请通知（`ext-qq-notify`）

- **文件落点**：`plugins/ext-qq-notify.ts` + `web/src/views/extensions/QqSocialView.tsx`；`inject = ['pipeline']`，有 `webui` 时注册 `view: qq-social` 页面/路由。
- **路由**：`GET /requests`、`POST /requests/:id/handle`、`POST /requests/clear-handled`、`GET /sense`、`POST /sense-clear`、`PUT /sense-config`、`GET /actions/snapshot`、`GET /actions/audit`、`POST /actions/pending/:id/decide`；审批动作经 `PlatformManager.callRawAction` 落到 `set_friend_add_request` / `set_group_add_request`，非零 `retcode`/`status=failed` 不标已处理。
- **能力**：把好友申请与入群申请经私聊通知 Bot 管理员（去重 + 模板）；`qq_requests`（`/qq-requests`，`adminOnly`、`resident=false`）带 `申请/加群/好友申请/入群申请/验证消息` triggers 按需暴露，列表用短数字 `request_id` 遮蔽长 `flag`。
- **配置**：`enabled`、`notifyKinds`、`notifyMessage`。
- **边界**：同一申请处理单飞；`comment` 入库截断 500 字；启动预热 pending 去重键；持久化 `handledBy`；QQ 动作代理未启用时返回友好降级。
- **验收**：重复申请不重复通知；重启后 pending 不重复通知；非管理员不可查看；并发处理只有一次平台调用。

### 14. 人格采样（`ext-persona-learn`）

- **文件落点**：`plugins/ext-persona-learn/`；`inject = ['pipeline']`，`llm/webui` 运行期经 `ctx.get`。
- **权限**：`persona_learn_summary`、`persona_learn_run`、`persona_learn_propose` 全部显式 `adminOnly: true`；`persona_learn` 斜杠同样 adminOnly。
- **能力**：按 `scopeKey` 隔离分层采样（每群最多 300、全局 2000，去重键持久化 500 条），提炼风格特征并存入插件数据；`/api/ext/ext-persona-learn/summary|learn|propose` 对外提供摘要、学习与提案；`persona/learn-control` 提供 summary/learn/propose/clear-samples/delete-feature，提案经 `persona/evolution-submit` 交接（可显式 `personaId`），不直接写入人格表。
- **并发/超时**：按 `scopeKey` 单飞学习；三次 `llm.chat` 透传 `AbortSignal`，45 秒超时。
- **配置**：`enabled`、`minSamples`、`maxSamples`、`minConfidence`、`goal`、`model`。
- **验收**：样本量不足不产出候选；候选只进入审批队列；同一群不会并发刷模型。

### 15. 人格自迭代（`ext-persona-evolve`）

- **文件落点**：`plugins/ext-persona-evolve/index.ts`（候选/审批/工具注册 + 页面路由 + 快照/绑定侧车）+ `plugins/ext-persona-evolve/block.ts`（IRIS_EVOLUTION 区块读写）+ `web/src/views/extensions/PersonaCenterView.tsx`（3 Tab + Bento + 纯前端 LCS Diff）；`inject = ['pipeline', 'cognitive']`，`webui/approval` 运行期经 `ctx.get`。
- **路由**：`GET /proposals`（q/limit/offset）、`POST /proposals`、`POST /proposals/:id/decide`、`POST /proposals/:id/rollback`、`GET /personas`、`POST /personas`、`POST /personas/bind`，以及 `GET /learn/summary`、`POST /learn`、`POST /learn/propose`、`POST /learn/samples/clear`、`DELETE /learn/features/:id` 代理；批准持久化 `previousBody/decidedBy` 快照，回滚恢复到应用前正文。
- **能力**：人格受控区块的候选、审批、diff、快照与回滚，落 SQLite `persona_evolutions` 事务；与认知账本同库但独立表；`block.ts` 对畸形/重复 marker 明确失败，不静默追加第二块。
- **工具**：`persona_evolve_propose`、`persona_evolve_decide`、`persona_evolve_list`、`persona_evolution_submit`。
- **配置**：`enabled`、`maxBlockChars`。
- **验收**：未审批候选不生效；`unavailable` 不误写 cancelled；回滚恢复到应用前；区块超长/畸形被拒。

### 16. 帮助与能力目录（`tool-help`）

- **文件落点**：`plugins/tool-help.ts`；`inject = ['pipeline']`。
- **能力**：`/help` 能力目录，按插件分组、支持关键词过滤；对齐 `ext-command-mgr` 生效策略（enabled/scope/slashAlias/adminOnly），过滤无斜杠无触发词的内部工具；`showAdminOnly=false` 时对非管理员严格隐藏管理员工具。
- **工具/配置**：`tool_help`；`maxPerGroup`、`showAdminOnly`。
- **验收**：普通成员看不到管理员工具；关闭/越界/被重命名工具与 `/commands` 一致；底部提示 `/commands`。

### 17. 会话工作区（`ext-workspace`）

- **文件落点**：`plugins/ext-workspace.ts`；`inject = { required: ['pipeline'], optional: ['storage', 'webui'] }`。有 WebUI 时注册[会话工作区](docs/changes/workspace-access.md)。聊天工具默认启用。有 WebChat 时，登录后可选网页会话下载已交付文件。完整目录仍单独授权，不改变聊天工具权限。
- **隔离**：每个 `scopeKey` 独立目录 `data/workspaces/<sha256(scopeKey).slice(0,16)>/`，群/私聊/网络之间物理隔离；路径先归一化为 posix 相对路径，拒绝绝对路径、`..`、NUL、反斜杠与隐藏段，写入/读取前逐段 `lstat` 拒绝符号链接并做 realpath 包含性校验。
- **配额**：`maxFileKb`（默认 2048）/ `maxTotalMb`（100）/ `maxFiles`（200）/ `maxDepth`（6），全部可配置且非法值回退默认。
- **工具**：`workspace_write`、`workspace_read`、`workspace_list`、`workspace_send_file`、`present_artifact`；全部 `resident=false`（不进 System Prompt 稳态前缀，保住 KV-Cache），仅按 `triggers` 在相关话术下暴露。
- **显式交稿**：`present_artifact({ path, title?, summary? })` 用 `realpath` 锁死当前会话工作区或本轮 `data/cache/tool-spill/`，拒绝符号链接/目录逃逸/超 20MB；按后缀 + magic bytes 推断 `kind`/`mime`，返回结构化 `deliverables` 与 IM 降级 `files`。`images` 仍是盲发队列，生成图视觉自检走独立的 `reviewImages`（至多 1 张，仅 vision 模型续轮）。
- **文件投递**：`workspace_send_file` / `present_artifact` 返回 `ReplyContent.files`，经 `reason-loop.outboundFiles` → `turn-runner` → `OutboundMessage.files`；OneBot 走 `upload_group_file` / `upload_private_file`（本地路径或 `base64://`），WebChat 经 `GET /api/ext/ext-webchat/file` 下载。`deliverables` 由 P4.2 的 WebChat 右侧产物抽屉消费，IM 通道自动忽略并继续走附件。
- **验收**：路径穿越/符号链接逃逸被拒且不会在根外落盘；跨会话不可见；超配额返回可读原因。

### 18. 隔离沙箱（`ext-sandbox`）

- **文件落点**：`plugins/ext-sandbox.ts`，通过内核注入的 `localSandbox` 或 Sidecar 发起隔离执行。控制台在配置中心展示隔离状态。
- **安全边界**：内置执行通过 Landlock 限定文件系统访问，通过 seccomp 禁网并限制系统调用。脚本仅获得自身工作区、临时目录与必要的只读系统文件。Sidecar 保留内部网络、只读根、独立执行身份和资源上限，仅共享 `data/workspaces` 卷。
- **Sidecar 协议**：`POST /exec` + `Authorization: Bearer $KENSHIO_SANDBOX_TOKEN`，请求 `{scopeHash, language, code, timeoutSec}`；服务端校验 scopeHash（`^[a-f0-9]{16,64}$`）并把 cwd 锁在 `/workspaces/<scopeHash>/`，超时 `killpg(SIGKILL)`，返回 `exitCode/timedOut/stdout/stderr/changedFiles`。
- **工具**：`sandbox_exec`（`language: python|bash`、`code`、`timeoutSec 1-60`、`sendFiles[]`）；`resident=false`，仅按 `triggers` 暴露（`画图`/`图表`/`python`/`运行代码`/`分析表格`/`生成pdf`/`生成excel`/`沙箱`/`脚本`）。
- **权限与配置**：默认仅 Bot 管理员可执行。可分别配置普通成员与管理员在群聊和私聊中的权限。`driverMode` 默认 `auto`，同时配置 `KENSHIO_SANDBOX_URL` 与 `KENSHIO_SANDBOX_TOKEN` 时选择 Sidecar，其余情况选择内置执行。`defaultTimeoutSec` 默认 30 秒，`maxFileSizeMb` 默认 20 MB。
- **产物投递**：`sendFiles` 复用 `ext-workspace` 的路径校验（`..`/绝对路径/符号链接逃逸全部拒绝），合法文件写入本轮 `outboundFiles`，图片（png/jpg/webp）走 `outboundImages`（WebChat 自动转 data URL 直接渲染）。
- **失败处理**：隔离能力不可用、容器不可达、鉴权失败或超时时提示对应状态。仅成功执行后投递文件。
- **子代理联动**：`sandbox_exec` 与 `workspace_*` 不在特权 deny-list，可直接在 `ext-subagent` 的工具勾选面板中加入白名单，实现「写代码 → 看报错 → 修正 → 产出文件」的多轮闭环。
- **验收**：鉴权头、scopeHash、路径逃逸、图片/文件投递、离线降级均有单测；`docker compose up -d --build` 后可用中文折线图用例做端到端验证。

### 19. 运维指令（`tool-ops`）

- **文件落点**：`plugins/tool-ops.ts`；`inject = { required: ['pipeline'], optional: ['pluginManager', 'lifecycle'] }`。
- **能力**：`/reload` 插件热重载（经 `pluginManager`，校验已知目标、单飞、失败可读；`/reload audit` 查看最近 10 条）、`/reboot` 两步确认（`/reboot` 生成 60 秒确认码，`/reboot confirm <code>` 执行；30 秒冷却）整机优雅重启（经 `lifecycle`，退出码 `42`），均 `adminOnly`。
- **工具**：`ops_reload_plugin`、`ops_reboot_bot`。
- **审计**：`data/plugin-data/tool-ops/audit.jsonl` 最多 200 行，记录操作者/动作/目标/结果。
- **验收**：非管理员调用被拒；未知目标/重载失败返回可读原因；`restartBot` rejection 必被 catch；误发一次 `/reboot` 不会直接重启。
