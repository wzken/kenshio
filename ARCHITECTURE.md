# ARCHITECTURE.md — Kenshio v2 现行架构总览（`CONTRACT_VERSION = 2`）

> 本文件是 Kenshio v2 唯一现行架构总览与分册索引；工程红线与交付门禁见 [`AGENTS.md`](./AGENTS.md)，历史演进与调研方案已归档至 `docs/archive/`。

**运行约束**：Node.js ≥ 22.18 纯 ESM 原生类型剥离；单文件 `data/memory.db`（SQLite WAL + FTS5 + `sqlite-vec`）；零外部数据库；禁止写 `/tmp`。

## 1. 五层正交内核

| 层 | 名称 | 目录 | 职责 |
| :--- | :--- | :--- | :--- |
| **Layer 0** | 引导层（Boot） | `boot.mjs` / `boot-state-machine.mjs` | PID 1 守护、退出码 `0/42`、崩溃计数与安全模式（无进程内 A/B 槽位） |
| **Layer 1** | 运行时层（Runtime） | `src/runtime/**`、`src/plugins/{lifecycle,logging,approval,auth,storage-sqlite,llm-router,embed-builtin,jobs,governance,adapter-onebot}` | `PlatformManager`（双轨寻址与能力矩阵）、`MediaVault`（内容寻址多模态库）、SQLite 底座、多协议模型路由、权限与审批 |
| **Layer 2** | 认知账本（Ledger） | `src/ledger/**` | 只读内核：`atoms`/`links`/`core_blocks`/`personas` DAG、隐私墙、确定性 `SUPERSEDES`、FTS5/vec 索引、4 段工作记忆、5 路 RRF 召回、单一云端 `Distiller` |
| **Layer 3** | 状态图引擎（Engine） | `src/engine/**` | 只读内核：8 节点显式状态图、`ActorScheduler`、`EffectDispatcher`、4 个常驻工具、0-token 斜杠旁路、原生主动调度与反馈闭环、零模型 `Replay / Fork`、`pipeline` |
| **Layer 4** | 体验层（Studio） | `src/studio/**`、`src/plugins/webui/**`、`web/src/**` | `/api/cognitive/*` + `/api/media/*`（`check-api-wiring` 强制 `zombie === 0`）、主控制台 7+1 导航骨架（`web/src/navigation.ts`）、认知中心与媒体库、受限沙箱扩展页 |

横切支撑：`src/contracts.ts`（插件契约）、`src/eval/**` + `eval/**`（80 场景离线评估与影子评估）。

## 2. 内核显式装配顺序（`src/kernel.ts`）

顺序即依赖，后者可 `inject` 前者，严禁反向依赖：

1. `lifecycle` → 2. `logging` → 3. `approval` → 4. `auth` → 5. `storage-sqlite` → 6. `llm-router` → 7. `embed-builtin` → 8. `jobs` → 9. `CognitiveLedger`（`ctx.cognitive`）→ 10. `PlatformManager`（`ctx.platform`）→ 11. `MediaVault`（`ctx.media`）→ 12. `WorkingMemoryAssembler`（`ctx.workingMemory`）→ 13. `RecallService`（`ctx.recall`）→ 14. `Distiller`（`ctx.distiller`）→ 15. `ExplicitStateGraph`（`ctx.graph`）→ 16. `ActorScheduler`（`ctx.actor`）→ 17. `EffectDispatcher` + `BuiltinToolRegistry` → 18. `ProactiveFeedback` + `ProactiveScheduler`（`ctx.proactive`）→ 19. `pipeline`（工具/守卫/回合规则）→ 20. `governance` → 21. `adapter-onebot`（`network='qq'`）→ 22. `webui`（含 `src/studio/http.ts`）→ 23. `pluginManager.loadAllUserPlugins()` 加载外部业务插件。

## 3. 核心数据模型与运行时机制

- **单文件 `data/memory.db`**：`atoms`（Append-Only 认知原子）、`links`（`RELATES` / `SUPERSEDES` / `DERIVED_FROM`）、`core_blocks`、`personas` / `persona_sessions` / `persona_evolutions`、`member_aliases`（30 天 TTL，退群即时收权）、`media_assets`、`turn_traces`、`proactive_config` / `proactive_feedback`、`fts_atoms` / `fts_media`、`vec_atoms_hot` / `vec_atoms_cold` / `vec_media`。
- **隐私墙（`src/ledger/privacy.ts`）**：全库检索统一经 `PrivacyWall.clause()` 生成 `visibility` + `scope_key` 参数化双条件；非法 `scopeKey` 按 `1 = 0` fail-closed；业务插件禁止直查核心认知/媒体表。
- **4 段式工作记忆（`src/ledger/working-memory.ts`）**：`stable_anchor`（稳态前缀保 KV-Cache）→ `recent_window` → `auto_memory`（尾部 `<30ms` 本地 5 路 RRF 召回 + 排除 `SUPERSEDES` 旧事实）→ `current_impulse`。
- **8 节点显式状态图（`src/engine/graph.ts`）**：`ingest_enrich` → `wake_or_pulse_gate` → `governance_gate` → `safety_gate` → `slash_bypass` / `compile_working_memory` → `reason_loop` → `decorate_effects` → `atomic_commit`；按 `scopeKey` 串行调度，仅投递成功时落库。
- **双轨接入与多模态**：`PlatformManager` 分离传输地址 `endpoint` 与认知作用域 `scopeKey`；`MediaVault` 以 `data/media/blobs/<2hex>/<sha256>.<ext>` 内容寻址存盘，同哈希 0-token 复用 Vision/ASR。

## 4. 详细分册索引

| 章节 | 内容 | 文件 |
| :--- | :--- | :--- |
| §2–§3 | 目录与权限边界、23 步装配、v2 契约总览 | [`docs/architecture/foundation.md`](./docs/architecture/foundation.md) |
| §4–§7 | 8 节点状态图、Actor、`PlatformManager`、隐私墙、端点选模、4 段工作记忆 | [`docs/architecture/runtime.md`](./docs/architecture/runtime.md) |
| §8–§11 | `CognitiveLedger`、`MediaVault`、Embedding、信任模型与沙箱、高可用 | [`docs/architecture/memory-ops.md`](./docs/architecture/memory-ops.md) |
| §12–§14 | Studio 一级控制台、扩展页沙箱、`ctx.approval`、测试 | [`docs/architecture/webui.md`](./docs/architecture/webui.md) |
| 评估体系 | v2 headless 跑器、80 场景语料与基线、影子评估 | [`docs/architecture/EVAL-SYSTEM.md`](./docs/architecture/EVAL-SYSTEM.md) |
| 多租户接缝 | 当前单租户，新增代码需遵守的不变量 | [`docs/architecture/TENANT-SEAMS.md`](./docs/architecture/TENANT-SEAMS.md) |
| 插件契约速查 | 从 `src/contracts.ts` 自动生成的接口速查 | [`docs/PLUGIN-CONTRACT.md`](./docs/PLUGIN-CONTRACT.md) |
