# Kenshio 全仓重构与安全加固 — 最优排序多 Agent 交接包

> **审计覆盖基线（零盲区）**
> - **目标仓**：`kenshio/`（v2.1.13，Node.js ≥ 22.18 纯 ESM 原生类型剥离 + `@deepseek-ai/cordis` + 单文件 SQLite WAL + React 19 / Tailwind v4）
> - **外部对照仓**：DeepSeek Harness（DSH `v0.2.3-alpha.3`）× AstrBot（`v4.30.0`，`fc9484e`）× `astrbot_plugin_qq_enhance`
> - **内部审计覆盖**：`src/{engine,ledger,runtime,studio,plugins,workers,eval}` + `plugins/**` + `docker/sandbox/` + `boot.mjs` + `web/src/` 全仓 100% 审查完毕
> - **前置护栏**：仓库根目录 [`AGENTS.md`](../../../AGENTS.md) 已同步至最新版（含 7 条不可动摇红线）

---

## 1. 最优 6 阶段排序逻辑（为什么这样排）

本交接包按 **「先砍废肉与待删模块 → 止血全部 P0 安全/隔离 → 立底层引擎原语 → 同域文件一次改透并顺路瘦身 → 跨仓重构终极收口」** 排序：

- **为什么瘦身要拆成“前置 + 顺路”而不是全部堆在最前或最后？**
  - **Phase 0 必须最先瘦**：把已确定下线的在线 `plugin-installer/`（3,300 行）、`.audit/`、`preview-server.mjs`、`flywheel.ts`、构建产物入库与薄壳先砍掉，**避免 Phase 1 白花力气去修即将删除代码里的 5 个漏洞**，且全仓 CI 立即提速。
  - **中后期瘦身必须顺路做**：卸 `echarts`、删 6 个 Vue iframe、合并 22 文件的 `ext-research/`、精简 `ConfigVisualEditors.tsx` 在 **Phase 4** 动前端与插件时顺手一次成型；`models-store.ts`（2,351→~700 行）与 `contracts.ts`→`#kenshio/sdk` 在 **Phase 5** 收口，避免同一文件改两遍。

```text
Phase 0: 前置大瘦身（砍 ~6,000 行待删模块与死资产，直接消灭 4 个供应链漏洞）
   │
   ▼
Phase 1: P0 安全、隐私隔离与基础设施止血（6 条高度并行，零浪费）
   │
   ▼
Phase 2: 核心引擎地基（统一 timeout.ts → KV-Cache 真命中 → 推理防爆 → LLM 4 驱动容错）
   │
   ├──────────────────────────┬──────────────────────────┐
   ▼                          ▼                          ▼
Phase 3: QQ 全链路打通     Phase 4: WebChat 产物台     Phase 5.1~5.3: Cron 迁 SQLite
& IM 调度/多模态收敛       + 卸 echarts/清 Vue iframe   + 存储卫生 + 验签原子恢复
                           + 插件清零/ext-research瘦身
   │                          │                          │
   └──────────────────────────┴──────────────────────────┘
                              ▼
              Phase 5.4~5.5: models-store 收口 + #kenshio/sdk + Cordis 守卫 + Eval 收口
```

| 阶段文档 | 核心目标 | 包含工作流 | 阶段内并行度 |
| :--- | :--- | :--- | :--- |
| [`phase-0-pre-slimming.md`](./phase-0-pre-slimming.md) | **前置大瘦身（先减负再修坑）** | P0.1 清 `.audit/`/`preview-server`/`migrate`/`flywheel`/`public/`入库 · P0.2 下线在线 `plugin-installer/`+`github-updater`+`static-gate` · P0.3 清 `src/plugins/*.ts` 薄壳 | **3 路全并行** |
| [`phase-1-security-isolation.md`](./phase-1-security-isolation.md) | **P0 安全防线、隐私隔离与启动/Worker 止血** | P1.1 WebUI 单一 Carrier+Windows 上传+前端安全 · P1.2 SSRF/沙箱强隔离 · P1.3 Distiller/Recall/MediaVault 隐私与数据 · P1.4 工具/审批/治理/安全门控 · P1.5 `ext-mcp-skills` 密钥防漏与主动回复丢记忆 · P1.6 `boot.mjs` 与 `embed-worker` | **6 路全并行**（零文件冲突） |
| [`phase-2-runtime-kvcache-resilience.md`](./phase-2-runtime-kvcache-resilience.md) | **核心引擎地基：超时、KV-Cache、防爆与容错** | P2.1 `timeout.ts` 与 Actor/TurnRunner 取消层级 · P2.2 4 段式 KV-Cache 真落地（删死 `<ephemeral_context>`）· P2.3 推理循环防爆与畸形参数隔离 · P2.4 LLM 4 驱动与路由错误分级 | P2.1 先落地 `timeout.ts`，其余 3 路可并行 |
| [`phase-3-qq-im-unification.md`](./phase-3-qq-im-unification.md) | **QQ 生态全链路打通与 IM 调度/多模态收敛** | P3.1 `adapter-onebot` 白名单(复活50动作)+协议解析+分段回复 · P3.2 `ext-qq-actions` 权限/参数/安全修复与 `qq_enhance` 精华 · P3.3 `ext-qq-sense` 5类感知黑洞复活与富组件升级 · P3.4 防抖真合并+受控 `steer`+通用文件+引用图 VLM | P3.1 → P3.2/P3.3 并行；P3.4 独立并行 |
| [`phase-4-webchat-plugins-rag.md`](./phase-4-webchat-plugins-rag.md) | **WebChat 产物台 + 前端/插件瘦身与 Bug 清零 + RAG** | P4.1 `present_artifact` + `action-card` + 产图自检 · P4.2 WebChat 真流式/右侧抽屉/清 6 Vue iframe+`vue.global.prod.js` · P4.3 5 大业务插件 Bug 清零 + `ext-research` 22→7 文件合并 · P4.4 `ext-knowledge-base` RAG 增强 · P4.5 卸载 `echarts`（保星图）+ `ConfigVisualEditors` 通用表单瘦身 | P4.1 → P4.2 串行；P4.3、P4.4、P4.5 独立并行 |
| [`phase-5-storage-ops-sdk-eval.md`](./phase-5-storage-ops-sdk-eval.md) | **自治存储 + 运维恢复 + 模型库/SDK/Eval 终极收口** | P5.1 `ext-cron` 迁 SQLite+群聊 ACL+Framing · P5.2 SQLite PRAGMA/索引/`jobs` 淘汰/`turn_traces` 崩溃态/TTFT · P5.3 `ext-maintenance` 验签原子恢复 · P5.4 `#kenshio/sdk` 瘦身+Cordis `ctx.bail`+Eval 合并升级 · P5.5 `models-store.ts`（2,351→~700 行）双文件收口 | P5.1/P5.2/P5.3/P5.5 可并行；**P5.4 放最后统一收口** |

---

## 2. 接手 Agent 不可突破的保护清单与 10 条「坚决不抄」反驳红线

### 明确保护（禁止删除或降级）
- **`web/src/views/cognitive/SpaceLens.tsx`（`react-force-graph-2d` 图文记忆星图）**：用户有意保留，**严禁在任何瘦身阶段删除或降级**；
- **`src/ledger/`、`src/engine/`、`docker/sandbox/`、`src/plugins/llm-router/`**：核心护城河，只加固与精简噪音，绝不拆骨。

### 10 条坚决不抄红线

在执行任何 Phase 时，严禁擅自引入 DSH 或 AstrBot 的以下模式（其余编译/安全红线以 [`AGENTS.md`](../../../AGENTS.md) 为唯一信源）：

1. **拒 JSONL 会话主存 + `.cold/` 归档 + V0→V4 迁移语料（DSH）**：坚持单文件 SQLite 唯一信源与 `effect_outbox`。
2. **拒事件溯源会话投影 + `section` 增量系统更新 + 对话内联 LLM 摘要（DSH）**：坚持 4 段有界工作记忆 + 异步 `Distiller`，只在单轮 `reason-loop` 内做零成本防爆。
3. **拒 `goal-round-driver` 自驱循环（DSH）**：群聊易失控刷屏，坚持 `ProactiveScheduler` + `ProactivePolicy`。
4. **拒共享单会话 `im:dispatcher` + `output: 'none'`（DSH）**：会摧毁 Kenshio 多群/多私聊人格与 `PrivacyWall`。
5. **拒工具无上限等待协作退出（DSH）**：多人群聊按 `scopeKey` 串行，必须保留外层超时 + 短协作清理宽限期（1.5s）。
6. **拒多窗格 `dockkit` 与 AI 热改宿主（DSH）**：WebChat 只做单栏可折叠右侧抽屉，永不恢复 `evolver-pi`。
7. **拒 FAISS + 每库独立 `doc.db` 裂脑存储（AstrBot）**：坚持单文件 SQLite + `sqlite-vec` + FTS5。
8. **拒宿主本地 Shell + 字符串黑名单（AstrBot）**：坚持断网无密钥 Docker Sidecar（并在 P1.2 补齐独立非特权子进程 UID 与工作区强隔离）。
9. **拒跨发送者群聊 `steer` + 旁听全量 RPC/VLM + 流式绕过安全检查（AstrBot）**：群聊 `steer` 仅限同发送者或管理员；旁听绝不提前跑重型 RPC/VLM。
10. **拒拆掉 `@deepseek-ai/cordis` 或照抄 `star_manager.py` + `pip`**：保留 Cordis 极轻 IoC，瘦身 `contracts.ts` 为 `#kenshio/sdk`。

---

## 3. 全局文件所有权矩阵（防止并行 Agent 互相覆盖）

| 文件域 | Phase 0 | Phase 1 | Phase 2 | Phase 3 | Phase 4 | Phase 5 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `.audit/` · `preview-server.mjs` · `public/`(gitignore) · `docs/archive/migrate-v1-to-v2.mjs` · `src/eval/flywheel.ts` · `src/plugins/*.ts`(薄壳) | **P0.1 / P0.3** | — | — | — | — | — |
| `src/plugins/webui/{plugin-installer/*,github-updater.ts,archive-extract.ts}` · `web/src/views/PluginsView.tsx` | **P0.2** | — | — | — | — | — |
| `src/plugins/webui/{index,api-routes,models-routes,models-store,http-utils,ext-routes,console-routes}.ts` | P0.2(删旧路由) | **P1.1 / P1.6** | — | — | P4.2(路由清场) | **P5.3 / P5.5** |
| `src/runtime/net-guard.ts` · `docker/sandbox/server.py` · `plugins/ext-sandbox.ts` | — | **P1.2** | — | — | — | — |
| `src/ledger/{distiller,recall,supersede,indexes}.ts` · `src/runtime/media-vault.ts` · `src/studio/*` | — | **P1.3** | — | P3.4(`role='file'`) | — | — |
| `src/engine/{tool-registry,tool-interception}.ts` · `src/plugins/approval/index.ts` · `src/engine/nodes/{safety-gate,governance-gate}.ts` | — | **P1.4** | P2.1(换`timeout.ts`) | — | — | P5.4(`ctx.bail`) |
| `plugins/ext-mcp-skills.ts` · `src/engine/proactive/reply.ts` · `boot.mjs` · `src/workers/embed-worker.ts` · `src/plugins/embed-builtin.ts` | — | **P1.5 / P1.6** | — | — | — | — |
| `src/engine/timeout.ts` · `src/ledger/working-memory.ts` · `src/engine/{reason-loop,turn-runner,actor}.ts` · `src/plugins/llm-router/*` | — | — | **P2.1–P2.4** | P3.4(防抖/`steer`) | P4.1(`present`)/P4.2(SSE) | P5.2(trace/TTFT) |
| `src/plugins/adapter-onebot/*` · `src/engine/nodes/decorate-effects.ts` · `plugins/ext-qq-{actions,sense,notify}*` · `src/engine/{ingress,reference-context}.ts` · `src/runtime/{platform-manager,media-ingest}.ts` | — | — | — | **P3.1–P3.4** | — | — |
| `plugins/ext-webchat/*` · `web/src/**`（**保护 `SpaceLens.tsx`**）· `plugins/ui/*.html` · `plugins/ext-{research,workspace,subagent,persona-*,command-mgr,knowledge-base}*` | — | P1.1(`App`/`ConfigVisual`) / P1.4(`session-rules`) | — | — | **P4.1–P4.5** | — |
| `plugins/ext-cron/*` · `src/plugins/{storage-sqlite,jobs}/*` · `src/ledger/schema.ts` · `src/runtime/background-jobs.ts` · `plugins/ext-{maintenance,observability}.ts` · `src/contracts.ts` · `src/sdk.ts` · `src/eval/*` | — | — | — | — | — | **P5.1–P5.4** |

---

## 4. 标准派单 Prompt 模板与交付格式

```text
请先阅读 `AGENTS.md` 与 `docs/plans/refactor-handoff/README.md`，
然后严格按 `docs/plans/refactor-handoff/<phase-file>.md` 中的 `<Workstream ID>` 实现改造、补齐单测并更新该阶段列出的现网文档。

硬约束：
1. 严格遵守 `AGENTS.md`（Node 22 `erasableSyntaxOnly` 禁 TS enum/namespace/构造函数参数属性/无 .ts 后缀导入/业务代码显式 any；严守 ISOL-01；禁留 TODO/it.skip）。
2. 严禁引入 `README.md` §2 反驳清单中的任何设计。
3. 改完后必须运行 `npm run check` 且全部通过；如改动 `src/contracts.ts` / `src/sdk.ts` 必须同步跑 `npm run docs:contract`。
4. 交付汇报固定四段：①改动文件 ②新增/更新测试 ③`npm run check` 结果 ④剩余风险或下游衔接注意事项。
```
