# 架构底座：目录、权限与契约

> 本文由 `ARCHITECTURE.md` 拆出，**章节号保持原样**（§2–§3），便于旧引用直接定位；内容已全面对齐 Kenshio v2（`v2.0.0` / `CONTRACT_VERSION = 2`）。

## 2. 仓库目录与权限边界

```text
kenshio/
├── AGENTS.md                     # 给 AI Coding Agent 的强约束宪章（v2 铁律与三回合 TDD 门禁）
├── ARCHITECTURE.md               # 架构分册索引
├── PLUGINS.md                    # 19 个现行扩展插件规格与索引
├── HANDOFF.md                    # 当前开发基线、环境踩坑与交接清单
├── boot.mjs                      # Layer 0 外层引导：拉起子进程、退出码 0/42、崩溃安全模式
├── boot-state-machine.mjs        # 纯函数状态机 decide(state, exit) → action（可单测）
├── docker-compose.yml            # bot（read_only + tmpfs）+ sandbox Sidecar（internal 网络）
├── Dockerfile                    # slim / full 多阶段镜像
├── docker/sandbox/               # Sidecar 镜像与零依赖执行器（Python/Bash、非 root、断网）
├── package.json / tsconfig.json / vitest.config.ts
├── specs/
│   └── v2-manifest.json          # 48 项机器可校验功能账本（M1–M6 全 verified）
├── core/
│   └── .boot-state.json          # 崩溃计数/安全模式（Boot 独占；Docker 下为命名卷）
├── data/                         # [唯一数据可写区]
│   ├── memory.db                 # SQLite 统一库（WAL + FTS5 + sqlite-vec：认知 DAG + MediaVault）
│   ├── media/blobs/<2hex>/<sha256>.<ext> # MediaVault 内容寻址二进制媒体库
│   ├── endpoints.json            # 多协议端点 + 角色路由 + 覆写/忽略清单（含密钥，标 secret）
│   ├── model-catalog.json        # 自动发现 + L3 自愈后的能力档案
│   ├── admins.json               # Bot 管理员白名单（ctx.auth 唯一数据源）
│   ├── system.json               # 全局设置（timezone/代理/限流/反代信任/CLI 白名单）
│   ├── plugin-configs.json       # 所有插件配置与启停（secret 字段 GET 时脱敏）
│   ├── plugin-history/           # 插件升级前快照（单文件；目录化插件见 §2.1）
│   ├── models/                   # slim 镜像按需下载的本地模型目录
│   ├── plugin-data/<plugin>/     # 插件持久化数据（纳入热备）
│   ├── workspaces/<scopeHash>/   # 会话工作区沙箱（ext-workspace 工具读写；按 scopeKey 哈希隔离）
│   ├── cache/<plugin>/           # 可丢弃缓存（不入备份，核心代删）
│   ├── .restore-staging-<ts>/    # 验签通过的待恢复 staging（0700；apply 后清理/保留供审计）
│   ├── .pre-restore-rollback-<ts>/ # 恢复前活数据快照与失败回滚副本（0700）
│   ├── self-evolve/              # 插件安装账本（registry/lineage/snapshots；历史自演进数据只读兼容）
│   ├── webui-sessions.json       # WebUI 会话 token SHA-256 哈希持久化（0600）
│   └── reboot-ticket.json        # 整机重启回执
├── plugins/                      # [业务插件可写区] 当前 18 个保留业务插件
│   ├── ui/<page>.html            # 独立扩展页（当前 10 个，见 webui.md §12.2）
│   ├── ext-*.ts / tool-*.ts      # 单文件业务插件（不设行数硬上限）
│   └── <id>/{index.ts,...}       # 目录形态业务插件（如 ext-webchat/、ext-cron/、ext-qq-actions/）
├── src/                          # [核心底座；生产态直接 COPY 到 /app/src]
│   ├── kernel.ts                 # 23 步显式内核装配器、安全模式与 KENSHIO_SMOKE_EXIT 入口
│   ├── contracts.ts              # 全局唯一契约（CONTRACT_VERSION = 2）+ Cordis 原语转发层（§3）
│   ├── plugin-kit.ts             # 插件共享工具（writeJsonAtomic / pluginLogger），经 contracts 导出
│   ├── workers/embed-worker.ts   # bge-m3 推理 worker_thread
│   ├── ledger/                   # Layer 2 认知账本（schema/indexes/privacy/supersede/personas/working-memory/recall/distiller）
│   ├── engine/                   # Layer 3 显式状态图引擎（graph/actor/effects/builtin-tools/slash/persona-command/replay/nodes/proactive/pipeline/工具/守卫/回合规则）
│   ├── runtime/                  # Layer 1 运行时底座（platform-manager / media-vault）
│   ├── studio/                   # Layer 4 Studio 后端（cognitive-api / media-api / http）
│   ├── eval/                     # v2 评估跑器（runner / v2-runner / shadow）
│   └── plugins/                  # 核心插件：<name>/index.ts 为主，轻量服务可保留单文件入口（§2.1）
│       ├── lifecycle.ts          ├── auth.ts              ├── embed-builtin.ts
│       ├── llm-router.ts         ├── adapter-onebot/      ├── approval/
│       ├── jobs/                 ├── logging/             ├── governance/
│       ├── storage-sqlite/       └── webui/
├── web/                          # 主控制台源码（React 19 + Vite 7 + Tailwind v4 + coss ui）
│   ├── src/{App.tsx,views/,components/,lib/} # 含一级页面 CognitiveView（3 Lens）与 MediaVaultView
│   └── public/theme.css          # 手写主题变量（构建时复制到 public/）
├── public/                       # 构建产物（vite 独占，emptyOutDir:true）
│   ├── index.html | theme.css | assets/
├── eval/                         # 80 场景脱敏语料（eval/corpus/）与 v2 基线（eval/baseline.json）
├── tests/                        # 109 个 vitest 套件 / 1250 用例（全绿）
└── scripts/                      # check-feature-manifest / check-api-wiring / check-test-coverage / check-lint-budget / gen-plugin-contract / release-core
```

> 注：v1 阶段的 `data/staging/`、`data/pending-update.json`、`data/media-cache/`、`src/plugins/{pipeline,chat-gate,content-safety,heuristic-context}.ts` 以及 `plugins/{memory-iris,ext-media,ext-meme,ext-asr,ext-proactive,ext-persona,ext-learning,ext-web-read,ext-memory-wiki}` 已在 M6 彻底移除。

### 2.1 模块结构约定（代码组织唯一权威）

**核心插件（`src/plugins/`）—— 目录入口优先**：

```text
src/plugins/webui/
├── index.ts                      # apply()/服务实现入口
└── ...                           # 按职责拆分的子模块
```

约束：
1. 复杂核心插件统一使用 `src/plugins/<name>/index.ts`，不要同时保留同名顶层 `.ts` 壳；
2. 不设行数硬限制；按职责拆分到 `<name>/` 子模块，子模块之间用相对 `.ts` 导入；
3. 外部（`kernel.ts` / 测试 / 其他插件）导入 `src/plugins/<name>/index.ts`；单文件服务直接导入其顶层 `.ts`。禁止深引目录插件内部文件。

**业务插件（`plugins/`）—— 严格双形态并存（禁止混血）**：

```text
# 形态 A：单文件（轻量单文件插件）
plugins/ext-<name>.ts             # 行数不限，导出 name/inject/schema/apply
plugins/ui/<name>.html            # 可选扩展页

# 形态 B：目录（复杂插件标准形态，禁止同时保留顶层同名 .ts）
plugins/<id>/
├── index.ts                      # 入口，导出 name/inject/schema/apply
├── <submodule>.ts                # 同目录子模块（引入内核写 ../../src/contracts.ts）
└── ui/<name>.html                # 可选扩展页（或放在 plugins/ui/<id>.html）
```

- **严禁「顶层 `.ts` + 同名子目录」混血形态**：目录形态必须删除顶层同名 `.ts`（如 `ext-webchat`、`ext-cron` 均已转为标准目录插件 `plugins/<id>/index.ts`）。否则单文件重载时 Node ESM 会永久缓存子目录模块，且快照/回滚会漏掉子模块。
- **业务插件不设行数硬上限**：按职责拆分即可，门禁只校验契约导入、禁止 API、核心目录写入与核心表原生 SQL；原 `plugins/memory-iris/` 的 `kind: "service"` 服务型豁免概念已随其 M6 下线退出历史。
- **两种形态由 `listPluginTargets()` 统一发现**：`plugins/x.ts` 或 `plugins/x/index.ts`；
- **目录形态的加载语义**：整个目录先复制到 `plugins/.copy-<id>-<nonce>/` 再从副本导入。原因：Node ESM 对静态导入的子模块会长期缓存，只对入口加 `?v=nonce` 时**改子模块等于没改**；复制目录使每个子模块都成为新文件。副本同时充当加载期快照，失败即丢弃。
  - **副本必须与源插件同深度**（都在 `plugins/` 第一层）：子模块按约定从 `../../src/contracts.ts` 引内核，若复制到 `plugins/.cache/<id>/<nonce>/`（多一层），相对导入会指向 `plugins/.cache/src/...` 直接报错。现有回归用例（`tests/plugin-directory.test.ts`）锁死。
  - 副本目录以 `.` 开头，`listPluginTargets()` 明确跳过点开头条目，因此不会被当成新插件；`.gitignore` / `.dockerignore` 同步忽略 `plugins/.copy-*/`。
- **快照与回滚按形态区分**：由 `pluginManager` 的本地快照能力托管；单文件与目录均保留完整包内相对路径，目录插件不做路径拍平。
- **命名约定**：核心插件 `kebab-case`；业务插件 `ext-`（扩展能力）/ `tool-`（指令工具）前缀；扩展页与插件同名（如 `ext-cron/` ↔ `ui/cron.html`）。

### 2.2 内核装配顺序（`src/kernel.ts`）

装配是**显式 23 步顺序**，不是自动发现——顺序即依赖：后者可以 `inject` 前者，反过来不行。

| # | 模块 / 插件 | 提供 (`ctx.*`) | 装配依赖与职责说明 |
| -: | :--- | :--- | :--- |
| 1 | `lifecycle` | `lifecycle` | 最先：关机钩子 `bot/before-shutdown` 与 `safeMode` 状态 |
| 2 | `logging` | `logs` | 每插件隔离 logger + 级别持久化；早于其它业务/核心日志需求 |
| 3 | `approval` | `approval` | 高危操作审批 seam（闭合结果 + fail-closed）；唯一放行态为 `allowed-once` |
| 4 | `auth` | `auth` | `adminOnly` 唯一权威数据源（`data/admins.json`） |
| 5 | `storage-sqlite` | `storage` | 提供 `db`、`dataDir`、`vecAvailable`、插件缓存与隐私墙委托入口 |
| 6 | `llm-router` | `llm` | 多端点 / 重试 / Fallback / `judge` / `embed` 汇聚为 `ctx.llm` |
| 7 | `embed-builtin` | —（注册进 llm） | 懒加载 `bge-m3` worker，必须在 `llm-router` 之后 |
| 8 | `jobs` | `jobs` | 后台长任务承载（>120s 任务与插件后台作业） |
| 9 | `CognitiveLedger` | `cognitive` | 初始化认知 DAG（`atoms`/`links`/`core_blocks`/`personas`）、隐私墙与索引 |
| 10 | `PlatformManager` | `platform` | 传输 `endpoint` 与认知 `scopeKey` 双轨解耦、能力协商与入站防护 |
| 11 | `MediaVault` | `media` | 内容寻址多模态资产库（图像/表情包/音频转写统一存储与 0-token 复用） |
| 12 | `WorkingMemoryAssembler` | `workingMemory` | 4 段式只读上下文编译器（保 70%–80% 前缀自然缓存） |
| 13 | `RecallService` | `recall` | 本地 `<30ms` 5 路召回（FTS5 + 热/冷 vec + 图谱 + 别名）与隐私墙过滤 |
| 14 | `Distiller` | `distiller` | 单一云端低价蒸馏器（UTC 日预算、持久化游标、指数退避） |
| 15 | `ExplicitStateGraph` | `graph` | 8 节点显式状态图拓扑与执行器（直接驱动 Flow Lens） |
| 16 | `ActorScheduler` | `actor` | 按 `scopeKey` 串行的防抖合并与多源 `UnifiedImpulse` 调度器 |
| 17 | `EffectDispatcher` + `BuiltinToolRegistry` | —（内核执行面） | 统一执行 `KernelEffect` 并挂载 4 个内置常驻工具 |
| 18 | `ProactiveFeedback` + `ProactiveScheduler` | `proactive` | 原生主动脉冲、`Directive(followup)` 调度与 30 分钟接话率反馈窗 |
| 19 | `pipeline` 服务 | `pipeline` | `src/engine/pipeline.ts`：工具注册/权限链、守卫与显式回合规则；`registerGuard` 顺序执行，不恢复优先级竞争，不可绕过 `SafetyGate` |
| 20 | `governance` | `governance` | 会话启停 / 限流 / 陌生会话 / `wakeMode` 规则数据源 |
| 21 | `adapter-onebot` | —（注册 `network='qq'`） | 接入 `PlatformManager`，保留三模式与方言识别 |
| 22 | `webui` | `webui` | 主会话鉴权 + 同源 CSRF；内置挂载 Studio `/api/cognitive/*` 与 `/api/media/*` |
| 23 | `pluginManager.loadAllUserPlugins()` | — | 按插件 id 字母序加载业务插件，Cordis `inject` 等待依赖 |

安全模式（`KENSHIO_SAFE_MODE=1`）跳过第 23 步（只跑核心与 `webui`，用于崩溃排障）；`KENSHIO_SMOKE_EXIT=1` 在非安全模式下同样加载全部业务插件并验证 `running` 18/18、`failed=0`、`pending fiber=0` 后退出 `0`。

### 2.3 权限边界与信任模型

| 区域 | `boot.mjs`（外层进程） | Bot 子进程（`--permission`） | 说明 |
| :--- | :--- | :--- | :--- |
| 镜像根文件系统 | 只读 | 只读 | compose `read_only: true` |
| `/tmp` | 读写 | 不授权 | `tmpfs` 挂载；系统禁止写 `/tmp` |
| `data/`、`plugins/` | 读写 | 读写 | `--allow-fs-write` 白名单 |
| `core/` | 读写 | **禁止** | Boot 独占；Bot 子进程的 Node Permission 白名单不包含该目录 |
| 子进程 | 允许（仅受控 CLI） | **禁止** | 不授予 `--allow-child-process` |
| 出网 | 允许 | 允许 | `--allow-net`；插件出网需靠容器网络策略限制 |
| 附加访问 | — | `--allow-addons` / `--allow-worker` | 供 `better-sqlite3` 原生绑定与 `embedding`/`wasm` worker 使用 |

> **信任边界口径（与 `memory-ops.md` §9.1 一致）**：原生业务插件（`plugins/*`）运行于同一 Node 进程，本质上是**受信代码**——Node `--permission` 只防误操作、不是进程级隔离边界。真正的自动化隔离边界由 **`ISOL-01` 静态门禁**提供：严禁业务插件修改 `src/{ledger,engine,runtime,studio}/**` 或对 11 张核心表执行原生 SQL；安装器只接受管理员显式安装的原生插件，`auto` principal 在契约层硬拒。

---

## 3. 契约总览（`src/contracts.ts`，`CONTRACT_VERSION = 2`）

> 所有插件（核心插件外部引用与业务插件）只允许从 `src/contracts.ts` 导入，**禁止直接 `import '@deepseek-ai/cordis'`** 或绕过契约深引 `src/ledger/**`、`src/engine/**`、`src/runtime/**`、`src/studio/**`。完整自动生成的服务、事件与类型签名清单见 [`../PLUGIN-CONTRACT.md`](../PLUGIN-CONTRACT.md)。

### 3.1 v2 核心服务矩阵（`Context` 挂载）

| 服务挂载 | 所属层 | 核心能力 |
| :--- | :--- | :--- |
| `ctx.cognitive` | Ledger | `appendUtterance` / `appendClaim` / `appendDirective`、`supersede` / `rollbackSupersede`、`coreBlocks`、`personas`（SQLite 事务与 `IRIS_EVOLUTION`）、`memberAliases`、`privacy` |
| `ctx.workingMemory` | Ledger | 4 段式上下文帧组装（`segment1` 稳态锚点 + 近期窗 + 尾部自动记忆 + 当前刺激） |
| `ctx.recall` | Ledger | 本地 `<30ms` 5 路 RRF 召回（`fts` / `hot` / `cold` / `graph` / `alias`）+ `RecallDebug` 漏斗 |
| `ctx.distiller` | Ledger | 云端低价增量蒸馏（`Claim` + `RELATES` + `SUPERSEDES` + `core_blocks`）与 UTC 日预算 |
| `ctx.platform` | Runtime | 适配器注册（`network` / `capabilities`）、双轨寻址、入站归一化/去重/SSRF、`deliver()` 与 `callRawAction()` |
| `ctx.media` | Runtime | 内容寻址落盘、0-token Vision/ASR 缓存回填 `atoms.enriched_text`、meme 审核、`prune()`、ZIP 导入/导出 |
| `ctx.graph` | Engine | 8 节点 `ExplicitStateGraph` 拓扑导出（供 Flow Lens）与状态执行 |
| `ctx.actor` | Engine | 按 `scopeKey` 串行的多源 `UnifiedImpulse` 调度队列、防抖合桶与 `/stop` 取消 |
| `ctx.proactive` | Engine | 原生主动跟进（`Directive(followup)`）、0-token 门控与 30 分钟反馈闭环 |
| `ctx.pipeline` | Engine | `src/engine/pipeline.ts`：`registerTool` / `invokeTool` / `runTool` / `listTools` / `setToolPolicy` / `selectTools` / `registerGuard` / `runGuards` / `registerTurnRule` / `runTurnRules` / `handleControl`（v1 `dispatch` / `filter` / `decide` / `waitSession` 已删除；投递走 `ctx.platform`） |
| `ctx.llm` | Runtime | 多协议 `chat`（支持流式与推理）、结构化 `judge`、`embed` 与能力档案探测 |
| `ctx.storage` | Runtime | `db`、`dataDir`、`vecAvailable`、`migrate`、`cache(owner)`、`pluginDataDir(owner)`、`segment`、`privacyClause`（委托 `src/ledger/privacy.ts`） |
| `ctx.auth` / `ctx.approval` / `ctx.jobs` / `ctx.logs` / `ctx.governance` / `ctx.webui` / `ctx.lifecycle` / `ctx.pluginManager` | Runtime / Studio | 管理员判定、fail-closed 审批、长任务、隔离日志、会话治理、扩展页/路由托管、启停与热重载 |

### 3.2 v2 核心基础契约原语

- **双轨地址原语**：
  - `ScopeKey = '${network}:${chatType}:${targetId}'`（记忆与状态隔离唯一逻辑域，如 `qq:group:123`、`qq:private:456`、`web:private:u1`）
  - `Endpoint = '${adapterId}:${chatType}:${targetId}'`（物理传输地址，支持 `adapter-onebot` 与 `adapter-milky` 共用 `qq:` 域）
  - `Visibility = 'public' | 'group_shared' | 'private'`
- **认知 DAG 原语**：`AtomKind = 'utterance' | 'claim' | 'directive'`、`LinkRelation = 'RELATES' | 'SUPERSEDES' | 'DERIVED_FROM'`、`AtomRecord`、`LinkRecord`、`SupersedeResult`、`SupersedeRollbackResult`、`CoreBlock`、`PersonaRecord`、`PersonaEvolutionRecord`（仅允许 `IRIS_EVOLUTION` 区块）。
- **状态图与脉冲原语**：`GraphNodeId`（8 节点）、`GraphTerminalId`（`observe_branch | halt | done`）、`GraphTopology`、`ImpulseKind`（`'message' | 'group_event' | 'proactive' | 'scheduled' | 'replay'`）、`UnifiedImpulse`、`KernelEffect`、`EffectOutcome`、`TurnTraceRecord`、`ReplayOptions` / `ReplayResult`。
- **多模态与平台原语**：`MediaRole = 'ephemeral' | 'meme' | 'pinned'`、`MediaReviewStatus = 'pending' | 'approved' | 'rejected'`、`MediaAsset`、`AdapterCapabilities`、`DeliveryRequest`、`DeliveryReceipt`、`PlatformNotice`。
- **核心事件（`ctx.on`）**：`cognitive/atom-appended`、`cognitive/superseded`、`cognitive/supersede-rolled-back`、`cognitive/persona-evolution-proposed`、`platform/inbound`、`platform/notice`、`platform/delivered`、`media/ingested`、`media/reviewed`、`graph/step`、`tools/pre-execute`、`tools/post-execute`、`approval/asked`、`approval/decided`、`llm/usage`、`bot/before-shutdown` 等（详见 [`../PLUGIN-CONTRACT.md`](../PLUGIN-CONTRACT.md) §2）。
