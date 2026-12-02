# Phase 4：WebChat 产物工作台 + 全业务插件静默 Bug 清零 + RAG 增强

> **前置依赖**：Phase 1 + Phase 2（与 Phase 3 几乎无文件交集，可与 Phase 3 高度并行）  
> **并行策略**：P4.1 → P4.2 串行（WebChat 前端消费 P4.1 的 `present` / `action-card` 协议）；**P4.3**（5 大业务插件静默 Bug 清零）与 **P4.4**（知识库 RAG 增强）完全独立，可并行推进。  
> **验收门禁**：全部插件/前端单测 + `npm run build:ui` + `check-api-wiring` + `check-dead-wiring` + `npm run check` 全绿。

---

## P4.1 显式交稿 `present_artifact` + 零副作用 `action-card` + 生成图视觉自检

### 1. 目标文件
- `src/contracts.ts`（`OutboundMessage` / `ReasonLoopResult` / `ReplyContent` 增 `deliverables?: Array<{ path: string; title?: string; mime?: string; kind: 'markdown' | 'code' | 'image' | 'table' | 'file' }>` 与 `reviewImages?: readonly string[]`）
- `plugins/ext-workspace.ts`（注册 `present_artifact` 工具）
- `src/engine/reason-loop.ts`（收集 `deliverables` + 支持单张 `reviewImages` 视觉自检）
- `tests/engine/present-tool.test.ts`

### 2. 详细改造方案（融合 DSH `tool-present`/`action-cards` + AstrBot `tool_image_cache`）
1. **`present_artifact({ path, title?, summary? })`**：
   - `path` 经 `fs.realpathSync` 严格锁死在当前会话 `data/workspaces/<scopeHash>/`（或 `data/cache/tool-spill/`）内，校验非符号链接、存在且 ≤ `20MB`；
   - 按后缀 + magic bytes 推断 `kind` 与 `mime`，返回结构化 `deliverables` + `files`（IM 渠道自动降级为 `upload_*_file`，WebChat 渠道驱动右侧抽屉自动打开预览）。
2. **零副作用 `action-card` 代码块协议**：
   - Fenced block ` ```action-card `，严格 JSON：`{ title, description?, actions: Array<{ label: string; kind: 'prompt'; prompt: string } | { label: string; kind: 'navigate'; route: string }> }`；
   - 仅白名单允许 `prompt`（预填/发送消息）与 `navigate`（应用内白名单 Studio 路由），点击前零副作用，非法 JSON 回退普通代码块。
3. **生成图视觉自检接缝（`reviewImages`）**：
   - 保留 `images` 盲发队列给 `send_meme` 表情包；沙箱画图/截图等生成型工具可返回 `reviewImages`；
   - 若当前路由模型 `capabilities.vision === true`，`reason-loop.ts` 将最多 1 张 `reviewImages` 经 `sanitize` 缩至 `1280px` 注入紧随其后的自检续轮消息，让模型确认质量后再决定是否调用 `present_artifact`。

---

## P4.2 WebChat 体验跃升（SSE 真流式 + 离线落盘 + `atomId` 锚定 + 右侧产物抽屉 + 清 6 个旧 Vue iframe）

### 1. 核验到的真实缺陷与遗留债
- `plugins/ext-webchat/index.ts:81-93`：`adapter.send()` 只推 SSE `reply` **不落盘 JSONL**（用户关闭页面时主动消息/Cron 提醒永久丢失）；`sendStream` 已定义但 `turn-runner.ts` 未接入真流式；`ChatMsg` 无 `atomId` 锚定。
- `plugins/ui/` 残留 **6 个免构建 Vue iframe**：`cron.html`、`knowledge-base.html`、`persona-center.html`、`qq-social.html`、`research.html`、`subagent.html`（违背 `AGENTS.md` 统一收拢到 React 19 + Tailwind v4 的演进方向）。

### 2. 目标文件
- `plugins/ext-webchat/index.ts` & `src/engine/turn-runner.ts`
- `web/src/views/WebChatView.tsx`
- **新增** `web/src/components/ArtifactDrawer.tsx`（单栏可折叠右侧产物抽屉，不搞多窗格 `dockkit`）
- **新增** `web/src/components/ActionCardBlock.tsx`
- **迁移并删除** `plugins/ui/{cron,knowledge-base,persona-center,qq-social,research,subagent}.html` → 迁入 `web/src/views/`（复用 `coss.tsx` 原语，通过插件元数据声明内置视图键，**严禁在 `web/src/App.tsx` 硬编码新增插件 ID**）
- `tests/plugins/webchat.test.ts`

### 3. 详细改造方案
1. **WebChat 后端**：
   - `createWebChatPlatformAdapter.send()` **先落盘 JSONL**（含 `deliverables`/`images`/`files`/`atomId`），再 `emit('reply')`，确保离线主动/定时消息重开页面可见；
   - 接通 `event.onProgress` 实时向 SSE 推送 `delta`/`reasoning`/`tool_start`/`tool_end`/`deliverable` 与终态 `message_saved`；
   - 每条消息存 `atomId`，前端支持「从此条重生成」与「划词追问」。
2. **右侧可折叠产物抽屉 + `ActionCardBlock`**：
   - `WebChatView.tsx` 宽屏两栏（对话 `flex-1` + `ArtifactDrawer` 默认收起、380–520px 可调宽；窄屏改 Sheet）；支持 Markdown / 代码复制 / 图片缩放 / CSV 前 200 行表格 / 安全下载；
   - Markdown 渲染器接入 `ActionCardBlock` 解析 `action-card` 代码块。
3. **清场 6 个旧 Vue iframe + Vue 运行时 + `ext-bridge`**：
   - 逐一对照原 `.html` 调的后端接口，在 `web/src/views/` 实现对应 React 19 视图面板并移除 `plugins/ui/*.html` 及其无效扩展页注册；
   - 同步删除 `web/public/vendor/vue.global.prod.js`（170 KB）及 `src/plugins/webui/ext-bridge.ts` 中不再被任何页面消费的 iframe 桥接样板（如无外部用户扩展页依赖）；
   - 确保 `check-api-wiring` 与 `check-dead-wiring` 0 僵尸路由。

---

## P4.3 剩余 5 大业务插件静默 Bug 清零 + `ext-research` 结构瘦身（22→6~8 文件）

### 1. 核验到的真实缺陷清单
1. **`plugins/ext-research/`**：
   - `index.ts:68-74` vs `turn-runner.ts:641-643`：`guideEnabled` 100% 空转（`bot/prepare-context` 在 `selectTools` 之前触发，`req.tools` 恒为 `[]`）；
   - `tools.ts:114-144` & `image-search.ts:89-357`：`image_search` 漏 `adminOnly: settings.adminOnly`、直连硬编码 `https://api.tavily.com/search` 绕过 `BudgetGuard`/`CallLedger`/`baseUrl`、忽略 `call.signal`、接受 `image/svg+xml`、无响应体大小上限；
   - `router.ts:104-171`：failover 仅在循环前快照 `availability()`，存在并发超预算竞态，`fetchPage` 循环间未查 `signal.aborted`；
   - `providers.ts:39-40`：每次新建 `DeepSeekClient` 导致 `deepseek.ts:75-85` 多 Key 轮询彻底失效；
   - `routes.ts:182-187`：`/try` 重复记账 2 次到 `CallLedger`。
2. **`plugins/ext-workspace.ts`**：
   - `ext-workspace.ts:463-471` vs `turn-runner.ts:678-685`：入站附件 `[已接收文件：inbox/...]` 写进 `event.text`，但 `workingMemory` 读的是早先快照的 `impulse.text`，模型完全看不见入站文件路径；
   - `ext-workspace.ts:166, 215-222, 252-262`：`syncInboundFiles` 超过 20 次重名静默覆盖 `stem-19.ext` 却继续累加配额；`writeWorkspaceFile` 缺 post-`ensureDir` `realpathSync` 校验。
3. **`plugins/ext-subagent.ts`**：
   - `ext-subagent.ts:156, 177, 225, 248, 344, 366-370`：子工具调 `invokeTool` 不传 `signal`（超时/`/stop` 无法取消子工具）；子工具输出无截断上限；`auth` 缺失时暴露 `adminOnly` schema；`activeRuns.set(runId)` 未判重可覆盖他人运行中任务；`releaseController` 未移除父 `signal` 监听；`POST /agents` 缺 `triggers.slice(0, 32)` 与总代理数上限。
4. **`plugins/ext-persona-evolve/` & `plugins/ext-persona-learn/`**：
   - `ext-persona-evolve/index.ts:37, 104, 132, 214-217, 281-344, 531, 586-597`：`POST /learn` 写死 2.5s 超时（后端跑 3 轮 LLM 需 45s，必误报“未启用”）；`/persona-evolve` 与 `/persona-evolve-decide` 参数顺序与 `bindSlashArgs` 不兼容全坏；`inject` 漏 `'cognitive'`；`snapshots`/`bindings` 内存无界；`POST /personas` 未用客户端 `expectedRevision` 乐观锁；
   - `ext-persona-learn/index.ts:63-67, 173-199, 247, 290-322, 370-397` & `learn.ts:104`：在 `GovernanceGate`/`SafetyGate` 之前采样且忽略 `skipMemory`；把原始 QQ 号喂给 LLM；按 `groupId` 去重而非 `scopeKey` 跨网络碰撞且把 `web` 映射成 `qq`；`/persona-learn clear` 误清全群样本；`proposeFeature` 忽略失败文案返回 `ok: true`；卸载不中止在途 `learning` 请求。
5. **`plugins/ext-command-mgr.ts`**：
   - `ext-command-mgr.ts:189, 202-215, 352`：`toolStartedAt` 按工具名覆写且永不清理，抛错/超时/拒绝不记入 `errors` 导致均值失真；空 `toolName` 抛 500 而非 400。

### 2. 目标文件与精准修复
- `src/engine/turn-runner.ts`：调整 Node 5 顺序或新增 `bot/after-select-tools`（或在 `selectTools` 后注入 guide），使 `ext-research` 能读到真实 `req.tools`；
- `plugins/ext-research/`（**同步结构瘦身：22 文件 / 2,485 行 → 6~8 文件 / ~1,300 行**）：合并过度碎裂的 `router`/`router-attempt`/`router-status`/`router-types`/`lanes`/`failover`/`pricing`/`stats` 为 `router.ts` + `budget.ts`，删掉 `image-search.ts` 重复手写的 `assertPublicImageUrl`（统一走 `net-guard.ts` 语义与 `timeout.ts`），同时修齐上述全部 5 项 Bug（`image_search` 补 `adminOnly`/走 `BudgetGuard`+`CallLedger`/仅限 `MIME_EXT` 禁 `svg`/接 `signal`/流式字节上限；`router` 每跳同步 `budget.check` + `hold`；缓存 `DeepSeekClient` 实例；去重 `/try` 计账）；
- `plugins/ext-workspace.ts`：入站附件提示通过 `req.contextSlots['workspace-inbox']`（或写入 `impulse.enrichedText`）确保进入模型上下文；修 `syncInboundFiles` 唯一命名防覆盖；补 `realpathSync`；
- `plugins/ext-subagent.ts`：改调 `ctx.pipeline.runTool(tc.name, tc.args, event, signal)` + 复用 8000 字首尾截断 + `auth` fail-closed + `runId` 后端生成或判重拒绝 + `releaseController` 摘 listener + 限制总代理数（≤32）；
- `plugins/ext-persona-evolve/index.ts` & `plugins/ext-persona-learn/{index,learn}.ts`：`POST /learn` 改为异步触发返回 `jobId`（或合理超时 + 状态查询）；重构斜杠命令用 `input` 单参数解析 `<text>` / `<id> <approve|reject>`；补 `inject: ['pipeline', 'cognitive']`；采样移至已放行回合（`turn/completed` 或过滤 `skipMemory`+门控后）；`learn.ts` 用匿名占位 `user_1`/`group_a` 替换真实 QQ 号；按 `scopeKey` 隔离去重与清理；校验 `proposeFeature` 返回值；`ctx.effect` 卸载中止在途学习；
- `plugins/ext-command-mgr.ts`：统计结构改按单次调用 token 隔离并监听拒绝/异常，空 `toolName` 返回 400。

---

## P4.4 `ext-knowledge-base.ts` RAG 增强（Rerank 熔断 + 中文递归分块 + 沙箱 Office/EPUB 解析）

### 1. 目标文件
- `plugins/ext-knowledge-base.ts`（或整理为自包含目录插件 `plugins/ext-knowledge-base/`）
- `docker/sandbox/Dockerfile` & `docker/sandbox/requirements.txt`（增加 `python-docx`、`openpyxl`、`ebooklib` / `markitdown`）
- `tests/plugins/knowledge-base.test.ts`

### 2. 详细改造方案（借鉴 AstrBot `retrieval/manager.py` + `rank_fusion.py` + `chunking/recursive.py`，严拒 FAISS）
1. **中文优先递归分块**：分隔符 `['\n\n', '\n', '。', '！', '？', '，', '. ', ', ', ' ', '']`，切分后标点粘回前一段，保持语义完整与可配 overlap。
2. **多库分数校准 + Rerank 熔断器**：
   - 稠密分全局 min-max + FTS5 BM25 **per-KB min-max 校准**，RRF（`k=60`）平局决胜 + 内容哈希去重；
   - 可选 Rerank 走 `net-guard.ts`：遇 HTTP `401 / 402 / 403` 触发指数熔断（`300s → 600s → 1200s → 1800s`）自动降级返回 RRF 结果；绑定 `(baseUrl + sha256(apiKey))` 指纹，改 Key 秒级重置熔断；日志自动脱敏密钥与 URL query。
3. **Docker 沙箱扩展办公文档解析**：
   - 沿用 `ext-knowledge-base.ts:268-300` 的断网沙箱通道，支持 `.docx` / `.xlsx` / `.epub` 提取为纯净 Markdown/文本（主容器零解析库、零攻击面）。

---

## P4.5 前端大瘦身：卸载 `echarts`（保留星图！）+ 精简 `ConfigVisualEditors.tsx` & `App.tsx`

> **明确禁区**：**完整保留 `web/src/views/cognitive/SpaceLens.tsx`（`react-force-graph-2d` 图文记忆星图）**，不动其功能与视觉表现！

### 1. 瘦身目标与收益
1. **卸载 `echarts` 依赖（前端 `vendor-*.js` 从 2.08 MB 直降 ~1.1 MB）**：
   - `web/src/views/cognitive/WorkingMemoryLens.tsx:2` 是全仓**唯一**导入 `echarts` 的文件，且用了整库通配 `import * as echarts from 'echarts'`；
   - 将 `WorkingMemoryLens.tsx` 的 2 个简单分段占比/趋势图改写为轻量纯 SVG + Tailwind v4 组件，从 `package.json` 卸载 `echarts`，直接砍掉 ~900 KB–1 MB 前端打包体积与 `echarts.init` 0×0 布局报错隐患。
2. **精简 `web/src/views/ConfigVisualEditors.tsx`（1,844 行 → ~700 行）**：
   - 将为各插件重复手写的特化表单收口到已有通用 `SchemaForm`（保留真正需要特殊交互的少数编辑器），同步拆出 `web/src/App.tsx`（2,112 行）中的 SSE/Auth 状态 hook 降低单文件耦合度。

### 2. 验收标准
- `SpaceLens.tsx`（记忆星图）与 `FlowLens.tsx` 正常渲染交互无回归；
- `WorkingMemoryLens.tsx` 清晰展示 4 段工作记忆占比与缓存命中趋势；
- `npm run build:ui` 后 `public/assets/vendor-*.js` 体积显著下降（目标 ≤ 1.3 MB）；`npm run check` 全绿。

---

## 本阶段随代码同 PR 同步更新的现网文档

- `README.md`、`PLUGINS.md`、`docs/architecture/webui.md`：移除 6 个已下线 Vue iframe，补充 WebChat 流式/离线落盘/右侧产物抽屉与 `present_artifact`/`action-card`。
- `docs/architecture/memory-ops.md`：补充知识库 Rerank 熔断、中文递归分块与沙箱 Office/EPUB 解析。
- 运行 `npm run docs:contract` 刷新 `docs/PLUGIN-CONTRACT.md`。
