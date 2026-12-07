# ARCHITECTURE.md — Kenshio v2 现行架构总览（`CONTRACT_VERSION = 2`）

> 本文件是 Kenshio v2 唯一现行架构总览与分册索引；工程红线与交付门禁见 [`AGENTS.md`](./AGENTS.md)。

**运行约束**：Node.js ≥ 22.18 纯 ESM 原生类型剥离；单文件 `data/memory.db`（SQLite WAL + FTS5 + `sqlite-vec`）；零外部数据库；禁止写 `/tmp`。

## 1. 五层正交内核

| 层 | 名称 | 目录 | 职责 |
| :--- | :--- | :--- | :--- |
| **Layer 0** | 引导层（Boot） | `boot.mjs` / `boot-state-machine.mjs` | PID 1 守护、退出码 `0/42`、崩溃计数与安全模式（无进程内 A/B 槽位） |
| **Layer 1** | 运行时层（Runtime） | `src/runtime/**`、`src/plugins/**`、`src/runtime-profile.ts` | `PlatformManager`（双轨寻址与能力矩阵）、`MediaVault`（内容寻址多模态库）、SQLite 底座、多协议模型路由、权限与审批 |
| **Layer 2** | 认知账本（Ledger） | `src/ledger/**` | 只读内核：`atoms`/`links`/`core_blocks`/`personas` DAG、隐私墙、确定性 `SUPERSEDES`、FTS5/vec 索引、4 段工作记忆、5 路 RRF 召回、单一云端 `Distiller` |
| **Layer 3** | 状态图引擎（Engine） | `src/engine/**` | 只读内核：8 节点显式状态图、`ActorScheduler`、`EffectDispatcher`、4 个常驻工具、0-token 斜杠旁路、原生主动调度与反馈闭环、零模型 `Replay / Fork`、`pipeline` |
| **Layer 4** | 体验层（Studio） | `src/studio/**`、`src/plugins/webui/**`、`web/src/**` | `/api/cognitive/*` + `/api/media/*`（`check-api-wiring` 强制 `zombie === 0`）、主控制台 7+1 导航骨架（`web/src/navigation.ts`）、认知中心与媒体库、受限沙箱扩展页 |

横切支撑：`src/contracts.ts`（插件契约）、`src/eval/**` + `eval/**`（80 场景离线评估与影子评估）。

## 2. 内核与 Profile 装配（`src/kernel.ts`）

Kernel 依次挂载 Foundation、Memory 和 Runtime Profile。三个 Profile 共用装配器，检查插件激活状态、服务归属及必需服务。启动失败后释放已挂载的 fiber。Foundation Profile 负责生命周期、日志、审批、认证、SQLite、模型路由、Pipeline、可选的内置 Embedding 和本地沙箱。Runtime Profile 的 `user-plugin-loader` 在必需服务通过检查后加载本地扩展。具体依赖与验证入口见 [Profile 装配卡片](./docs/subsystems/profiles.md)。

插件持有各自的注册和后台任务。回合插件负责平台入站订阅和 Actor 生命周期。Recall 缺席时，回合继续编译其余上下文，Recent 策略可替换。蒸馏写入事实、关系和证据，核心块由显式管理操作写入。默认 Runtime Profile 先挂载独立的插件管理器，再由可选的 WebUI 提供 HTTP 和 Studio 注册。功能页面与路由随所属插件注册和注销。`ext-cron` 由插件管理器装配，持有定时任务和运行记录。参见 [回合编排](./docs/subsystems/runtime-turns.md) 和 [定时任务](./docs/subsystems/cron.md)。

内置插件通过 `studioRoutes` 声明 Studio 端点。Runtime Profile 汇总 Foundation、Memory 和 Runtime 所选插件的声明，并绑定注册权限。WebUI 统一鉴权，再按当前注册表分发。Flow Lens 随 `turn-runtime` 装配，主动配置、跟进和反馈随 `proactive-runtime` 装配。页面、路由与在途任务的清理示例见 [WebUI 插件指南](./docs/guide/plugin-webui.md)。

## 3. 核心数据模型与运行时机制

- **单文件 `data/memory.db`**：`atoms`（Append-Only 认知原子）、`links`（`RELATES` / `SUPERSEDES` / `DERIVED_FROM`）、`core_blocks`、`personas` / `persona_sessions` / `persona_evolutions`、`member_aliases`（30 天 TTL，退群即时收权）、`media_assets`、`turn_traces`、`proactive_config` / `proactive_feedback`、`fts_atoms` / `fts_media`、`vec_atoms_hot` / `vec_atoms_cold` / `vec_media`。
- **隐私墙（`src/ledger/privacy.ts`）**：全库检索统一经 `PrivacyWall.clause()` 生成 `visibility` + `scope_key` 参数化双条件；非法 `scopeKey` 按 `1 = 0` fail-closed；业务插件禁止直查核心认知/媒体表。
- **4 段式工作记忆（`src/ledger/working-memory.ts`）**：`stable_anchor`（稳态前缀保 KV-Cache）→ `recent_window` → `auto_memory`（尾部 `<30ms` 本地 5 路 RRF 召回 + 排除 `SUPERSEDES` 旧事实）→ `current_impulse`。
- **8 节点显式状态图（`src/engine/graph.ts`）**：`ingest_enrich` → `wake_or_pulse_gate` → `governance_gate` → `safety_gate` → `slash_bypass` / `compile_working_memory` → `reason_loop` → `decorate_effects` → `atomic_commit`；按 `scopeKey` 串行调度，仅投递成功时落库。
- **双轨接入与多模态**：`PlatformManager` 分离传输地址 `endpoint` 与认知作用域 `scopeKey`；`MediaVault` 以 `data/media/blobs/<2hex>/<sha256>.<ext>` 内容寻址存盘，同哈希 0-token 复用 Vision/ASR。

## 4. 详细分册索引

| 章节 | 内容 | 文件 |
| :--- | :--- | :--- |
| §2–§3 | 目录与权限边界、装配、v2 契约总览 | [`docs/architecture/foundation.md`](./docs/architecture/foundation.md) |
| §4–§7 | 8 节点状态图、Actor、`PlatformManager`、隐私墙、端点选模、4 段工作记忆 | [`docs/architecture/runtime.md`](./docs/architecture/runtime.md) |
| §8–§11 | `CognitiveLedger`、`MediaVault`、Embedding、信任模型与沙箱、高可用 | [`docs/architecture/memory-ops.md`](./docs/architecture/memory-ops.md) |
| §12–§14 | Studio 一级控制台、扩展页沙箱、`ctx.approval`、测试 | [`docs/architecture/webui.md`](./docs/architecture/webui.md) |
| 评估体系 | v2 headless 跑器、80 场景语料与基线、影子评估 | [`docs/architecture/EVAL-SYSTEM.md`](./docs/architecture/EVAL-SYSTEM.md) |
| 多租户接缝 | 当前单租户，新增代码需遵守的不变量 | [`docs/architecture/TENANT-SEAMS.md`](./docs/architecture/TENANT-SEAMS.md) |
| 核心子系统卡片 | 调用路径、状态来源、主要约束与定向验证 | [`docs/subsystems/README.md`](./docs/subsystems/README.md) |
| 插件契约速查 | 从 `src/contracts.ts` 自动生成的接口速查 | [`docs/PLUGIN-CONTRACT.md`](./docs/PLUGIN-CONTRACT.md) |

## 5. 主链路维护地图

消息上下文路径：

```mermaid
flowchart LR
  Adapter[平台适配器] --> Ingress[ingress / 平台归一化]
  Ingress --> Actor[ActorScheduler · 按 scopeKey 串行]
  Actor --> Gates[ingest 与唤醒 / 治理 / 安全门]
  Gates --> Privacy[PrivacyWall + RecallService]
  Privacy --> Memory[WorkingMemoryAssembler · S1–S4]
  Memory --> Reason[reason-loop / LlmService]
  Reason --> Tools[内置与插件工具]
  Tools -->|结果回到推理循环| Reason
  Tools -->|记忆读写| Ledger[atoms 与 links]
  Reason --> Decorate[decorate-effects]
  Decorate --> Commit[atomic_commit / EffectDispatcher]
  Commit -->|投递回复| Adapter
  Commit -->|投递成功后写入助手 utterance| Ledger
```

主题样式路径：

```mermaid
flowchart LR
  Palette[AppearancePanel / App] --> Apply[palettes.ts]
  Apply --> Tokens[document 上的 --coss-* CSS 变量]
  Tokens --> Styles[styles.css 与 ui/primitives.tsx]
  Styles --> Views[业务视图]
```
