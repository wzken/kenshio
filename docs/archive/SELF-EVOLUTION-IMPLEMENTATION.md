# 自维护 / 自写插件与工具：落地方案与实施记录

> [!NOTE]
> **2026-11-29 v2 对齐说明**：本文前半部分（§1–§13）最初写于 **2026-11-23（v1 基线）**，随后附录 A–E 已完成 Phase 0–5a 的真实落地（`src/evolution/`），并在 **Kenshio v2 M4/M6** 中补齐了 **`ISOL-01` 认知硬隔离**。阅读时请以以下事实为准：
> 1. **已完成范围**：统一安装器 `installCandidate`、健康账本与巡检、Patch 覆写、声明式工具（Tier A = V2 Tier 1）、信号/预算/建议/退役/灰度熔断、独立 Worker 版 QuickJS-Wasm 沙箱（Tier B = V2 Tier 2，`quickjs-emscripten@0.32.0`）均已在 `src/evolution/` 落地（见附录 A–E）。
> 2. **v2 硬隔离约束（`ISOL-01`）**：门禁（`src/plugins/evolver-pi/gate.ts`）拦截任何对 `src/{ledger,engine,runtime,studio}/**` 与 `src/contracts.ts` 的写入或绕过契约深引，并禁止对 11 张核心认知/媒体表执行任何原生 SQL；工具报错与 `data/self-evolve/signals.json` 与 `atoms`/`links` 物理隔离（0 写入）。
> 3. **保守自动档默认**：`principal = 'auto'` 永远拒绝 `native`（Tier C），且当前保守基线亦默认拒绝 `wasm-tool`（Tier B）；`autonomy` 默认全关。
> 4. **与 V2 规范定位**：长期目标规范见 [`SELF-EVOLUTION-ARCHITECTURE-V2.md`](./SELF-EVOLUTION-ARCHITECTURE-V2.md)。

---

## 0. 一句话设计

> **"信号触发 → 诊断 → 按信任档位生成 → 多层验证 → 唯一安装器热挂载 → 健康账本观察 → 自动回滚/退役"**。
>
> 自维护（修自己）和自写插件/工具共用**同一条流水线**，区别只在"动作类型"：
> - **自动档**（Tier A/B）：改配置/Prompt/工具描述/路由阈值、写声明式工具、写沙箱 JS 工具；
> - **人工档**（Tier C）：任何需要 Node 能力的原生插件/工具，只生成候选与 diff，必须人工批准；
> - **红线**：核心 `src/`、安全过滤器、审批链、密钥与预算上限，永远不由自动流程修改。

---

## 1. 两个目标拆开看

### 1.1 自维护（系统保持健康，不写新功能）

系统能自己发现并修复"变坏"的部分：

| 症状（信号） | 自动动作（有边界） | 升级到人工 |
| :--- | :--- | :--- |
| 工具连续报错/超时、调用成功率下降 | 回滚到上一稳定版本、禁用该工具、重启插件 | 连续回滚失败、疑似代码 bug |
| Prompt/触发词召回差、用户反复重试同一意图 | 生成 `patch`：改工具描述、触发词、路由阈值 | 需要改工具参数 schema 时 |
| 上游模型/网络抖动 | 不自我修改，只切换 fallback/延长退避并记录 | — |
| 插件加载失败、金丝雀失败 | 自动回滚 + 隔离该候选 + 记入谱系 | 同一插件 3 次升级失败 |
| 磁盘/内存/队列积压 | 清理可丢弃缓存（已有 `ctx.storage.cache`）、暂停低优先级 job | 需要改配置上限时（自动 patch） |
| 能力缺口（用户说"没有某功能"、某类请求反复失败） | 生成候选（Tier A/B 自动装；Tier C 走审批） | 原生插件需求 |
| 长期零调用/低适应度产物 | **仅产出退役建议**（`health.retirementSuggestions`）；无自动执行器，需管理员 `/evolve-retire` | — |

### 1.2 自写插件/工具（能力增长）

- **声明式工具（Tier 1，自动）**：prompt / http / template / 无环 pipeline，由宿主解释器执行，无任意代码。
- **沙箱 JS 工具（Tier 2，自动，需先批准依赖）**：QuickJS-Wasm 中运行纯 JS，能力按 manifest 注入。
- **原生插件（Tier 3，人工）**：完整 Node 能力，走现有 `evolver-pi` 的编写 → 门禁 → diff → 审批 → 安装。

### 1.3 明确不做

- 不自动修改 `src/`（含 `src/contracts.ts`、`src/ledger/**`、`src/engine/**`、`src/runtime/**`、`src/studio/**`）、`boot*`、状态图安全守卫、审批策略，也不允许对 11 张核心认知/媒体表执行原生 SQL；
- 不让模型自己批准自己的安装；
- 不把群聊热度/单条提示注入当作"必须演进"的充分条件；
- 不自动安装原生插件（永远人工）；当前保守基线中 `principal='auto'` 亦拒绝自动安装 `wasm-tool`；
- 不把密钥/用户原文发送给模型或写进候选；工具报错与演进信号严禁写入 `atoms`/`links`。

---

## 2. 初始盘点快照（2026-11-23，Batch 1–4 后 / Phase 0 前基线）

> **状态提示**：本节记录的是 Phase 0 启动前的历史盘点快照；下表第 1–9 项中的安装器、信号、健康、谱系、Patch、声明式、QuickJS-Wasm、预算、跨进程锁、`ctx.jobs` 异步化及跨插件 UI 限制均**已在附录 A–E 中落地**，仅 `ctx.introspect` 独立契约保持未新增。

### 2.1 已经具备的地基（可直接复用）

| 能力 | 现状 | 位置 |
| :--- | :--- | :--- |
| 可逆热挂载 | Cordis Fiber / `ctx.effect` 自动清理 | 内核机制 |
| 写插件（单文件/目录） | `evolver-pi` 内置 6 工具：list/read/grep/write/edit/run_gate；目录插件相对路径已修复 | `src/plugins/evolver-pi/agent-tools.ts`、`gate.ts` |
| 静态门禁 | AST 禁令/常量折叠/`.ts` 导入/进程内 TS 类型检查（已迁入 worker，非阻塞；不设行数上限） | `gate.ts`、`typecheck-*.ts` |
| 风险门禁 | 高危改动（WebUI/密钥/出网/动态执行/env）强制人工审批；sdk 默认分支已接入 | `risk.ts`、`index.ts` |
| 快照/回滚/金丝雀 | 安装前快照、3 秒金丝雀、失败回滚；取消信号穿透 | `gate.ts`、`evolver-pi` |
| 长任务 | 已接入：QQ 会话默认转 `ctx.jobs`（evolve-plugin 600s / author 300s），WebChat 与 `background=false` 仍走 120s 同步；WebUI 路由在 v2.1.8 补了 600s 硬总超时 | `src/plugins/jobs/`、`evolver-pi/routes.ts` |
| 审批 | `ctx.approval`（fail-closed）+ WebUI 待审批面板 + `/qq confirm` 范式 | `src/plugins/approval/`、`web/src/views/ApprovalsView.tsx` |
| 遥测 | 请求级 trace、token、工具调用统计已持久化（SQLite），可作健康账本原料 | `plugins/ext-observability.ts` |
| 崩溃与守护 | Boot 崩溃计数、安全模式、A/B 回滚、原子安装、可选钉死清单 | `boot.mjs`、`boot-ab-swap.mjs` |
| 插件管理 | 热重载、目录插件、快照原子回滚、secret 键名持久化、源码编辑器门禁 | `src/plugins/webui/` |

### 2.2 缺口（V2 尚未实现的部分）

1. **唯一安装器 `installCandidate` 不存在**：目前仍有 3 条独立写入路径（evolver canary、WebUI 编辑器、GitHub 更新），各自校验/回滚逻辑重复；无安装清单 `registry`、无启动对账。
2. **无只读自省 `ctx.introspect`**：诊断/生成阶段要读源码或猜现状，Token 成本高且易漂移。
3. **无信号账本 / 健康账本 / 谱系**：只有观测数据，没有"聚合成事件 → 冷却 → 诊断 → 动作"的状态机；无自动回滚阈值与退役。
4. **无分层 Patch 覆写**：配置/Prompt/工具描述/路由阈值只能改磁盘文件，缺少可回滚的 overlay。
5. **无声明式工具解释器**：所有工具都必须是 TS 插件，无法做"零审批的受控 HTTP/Prompt 工具"。
6. **无沙箱 Tier 2**：QuickJS-Wasm 依赖未引入。
7. **无预算 / Kill Switch / WebUI 自演进监控页**：自动流程没有每日 Token/安装/资产上限。
8. **原生插件跨插件 UI 写入限制仍缺**：`agent-tools` 只校验路径形态，未限制"只能写目标插件自己的页面"。
9. **evolver 长任务未走 `ctx.jobs`**：聊天工具 120s 同步，复杂生成容易撞超时。

> 结论：**不要从零重做**。以当前 `evolver-pi` 为"人工档 Author"，先补 Phase 0（统一安装器 + 自省 + registry），再加 Phase 1（信号/健康/Patch/声明式），就能得到可用的"半自动自维护 + 自动写受限工具"。

---

## 3. 总体架构

```text
                         ┌──────────────────────── 基因组层（人类一次性配置）────────────────────────┐
                         │  预算上限 / 域名白名单 / 自动档开关 / Kill Switch / 可读哪些遥测 / 保留期      │
                         └──────────────────────────────────┬───────────────────────────────────────┘
                                                            │ 约束
  ┌──────────┐   ┌──────────┐   ┌──────────┐   ┌──────────┐  ▼  ┌──────────────┐   ┌──────────────────┐
  │ 观测      │→ │ 诊断      │→ │ 创作      │→ │ 验证      │→ │ 唯一安装器    │→ │ 健康账本/谱系     │
  │ Signals   │   │ Diagnose │   │ Author   │   │ Verify   │   │installCandidate│   │ Health/Lineage   │
  └──────────┘   └──────────┘   └──────────┘   └──────────┘  └──────────────┘   └────────┬─────────┘
       ▲               │              │              │                                    │
       │               │ 优先 Patch   │ 三档: A/B/C  │ 结构/能力/回放/冒烟               │ 自动回滚/退役
       │               ▼              ▼              ▼                                    ▼
       │        ┌──────────────────────────────────────────────────────────────────────────────┐
       └────────│ 执行层：Tier A 解释器（声明式） / Tier B QuickJS-Wasm / Tier C 原生（人工批准） │
                └──────────────────────────────────────────────────────────────────────────────┘
```

**关键原则**

1. **所有安装只走一个入口**：`installCandidate()` 拥有快照/原子写/挂载/见证/对账的唯一实现。
2. **自动档只碰"数据/声明式/沙箱"**：Tier C 原生永远只生成候选，等管理员审批。
3. **先修再建**：诊断必须先查已有工具/配置，能用 Patch/Prompt 修好就不新建工具。
4. **安装后必须观察**：3 秒金丝雀只防"启动即崩"，健康账本负责"上线后变坏"。
5. **一切可回滚、可审计**：每个产物有版本、父版本、来源信号、模型、diff、评测指标、安装见证。

---

## 4. 三种信任档位（自动化的边界）

| 档位 | 产物 | 谁能改 | 执行环境 | 默认是否需要人工 | 典型例子 |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Tier A 数据面** | `patch`（配置/阈值/工具描述/Prompt/触发词）、`skill`（SOP 文档）、`declarative` 工具（prompt/http/template/pipeline） | 宿主解释器 | 无任意代码 | 否（有预算/白名单/回放） | "给 search 工具补一个触发词"、"新增一个查 GitHub release 的 HTTP 工具" |
| **Tier B 沙箱代码** | `wasm-tool`（纯 JS，无 Node） | QuickJS-Wasm | 能力注入 + 资源硬限 | 否（更严评测 + 预算） | "写一个 JSON 清洗/多步聚合工具" |
| **Tier C 原生** | `native` 插件/工具（TS，Node API） | `evolver-pi` Coding Agent | 主进程（受信） | **是，必须 `ctx.approval`** | "接入新的本地服务/WebUI 页面/需要 `sharp` 的工具" |

**降级优先顺序**：Tier A > Tier B > Tier C。任何需求先问"能不能用 Patch 或声明式解决"；只有明确超出时才升级档位，并记录理由。

### 4.1 自维护动作的自动化边界

| 动作 | 自动 | 说明 |
| :--- | :---: | :--- |
| 应用/回滚 Tier A patch | ✅ | 有预算 + 可回滚 + 谱系 |
| 热重启单个插件（`ctx.lifecycle` / pluginManager reload） | ✅ | 有频率上限，失败即停止自动重启 |
| 隔离/禁用加载失败的产物 | ✅ | 无快照时走 `quarantine`；同时通知管理员 |
| 回滚到上一稳定版本 | ✅ | 触发条件是**插件加载失败**连续达 `failureThreshold`（默认 2），不是调用错误率；受每小时自动动作上限约束 |
| 退役 14 天零调用产物 | ❌（仅建议） | `computeRetirementSuggestions()` 只读产出；`retirement.autoRetire` 默认 false 且无执行器 |
| 安装 Tier A/B 新产物 | ✅ | 通过 Verifier + 健康观察期 |
| 安装/修改 Tier C 原生 | ❌（不自动） | 仅管理员显式 `/evolve`；落盘前仍走静态门禁 + `tsc` + 6 类风险审批（v2.1.8 起直传源码与动态写路径同样强制审批）。**没有** "候选 + diff" 人工预览环节 |
| 修改 `src/`/安全过滤器/审批策略/预算 | ❌ | 永远人工 |

---

## 5. 核心接口与数据模型（建议新增）

> 命名与 V2 对齐。核心模块实际位于 `src/evolution/contracts.ts`（独立于插件目录），未急于扩充 `src/contracts.ts`。

### 5.1 只读自省 `ctx.introspect`（可选服务）

```ts
export interface IntrospectService {
  listPlugins(): Promise<Array<{ id: string; kind: 'native' | 'declarative' | 'wasm';
    version?: string; status: 'running' | 'disabled' | 'failed'; health: 'ok' | 'degraded' | 'quarantined' }>>;
  listTools(): Promise<Array<{ name: string; plugin: string; description: string;
    parameters: JsonSchema; triggers?: string[]; recent: { calls: number; errors: number; p95Ms: number } }>>;
  listPatches(): Promise<PatchRecord[]>;
  getEnvelope(principal: 'auto' | 'admin'): Promise<{ capabilities: Capability[]; domains: string[]; budgets: BudgetState }>;
  recentSignals(limit?: number): Promise<SignalSummary[]>;
}
```

- 由内核/evolution 核心插件实现；数据来自 pluginManager + toolRegistry + observability 聚合。
- **需要新增契约**（可选服务，兼容改动）；按 AGENTS 要求需仓库所有者授权后才能动 `contracts.ts`。

### 5.2 统一安装器

```ts
export interface Candidate {
  id: string;                     // evo-<slug>
  kind: 'patch' | 'skill' | 'declarative' | 'wasm-tool' | 'native';
  version: string;                // semver
  entryDir: string;               // data/self-evolve/candidates/<id>/
  manifest: ArtifactManifest;     // capabilities / allowedDomains / lineage / minCoreVersion
}

export interface InstallResult {
  status: 'applied' | 'restart-required' | 'failed';
  artifactId: string; version: string;
  snapshotId?: string; witness: 'passed' | 'failed';
  error?: string;
}

export function installCandidate(input: {
  candidate: Candidate;
  principal: 'auto' | 'admin';
  reason: string;                 // 来源信号/管理员指令，进谱系
}): Promise<InstallResult>;
```

安装流程（所有写入路径共用）：

```text
校验 manifest（id/版本/大小/路径/能力子集）
 → 按 artifactId 加锁
 → snapshot 当前版本
 → 写临时目录 → 校验哈希 → atomic rename
 → 挂载到新 EvolutionScope（旧 Scope 逆序 dispose）
 → Witness：列出工具/路由并做一次无副作用探针
 → 写 registry + lineage
 → 进入健康观察期（见 §7.3）
```

### 5.3 信号 / 健康 / 谱系

```ts
export interface SignalRecord {
  id: string;
  source: 'tool_error' | 'capability_gap' | 'user_retry' | 'plugin_load_failed'
        | 'boot_crash' | 'quota_pressure' | 'model_degraded';
  fingerprint: string;            // 归一化去重键（tool+error class+参数形状摘要）
  weight: number;                 // 内部失败 > 用户重试 > 热度
  count: number; firstAt: number; lastAt: number;
  status: 'open' | 'diagnosing' | 'resolved' | 'cooldown' | 'ignored';
  replayFixtures: Array<{ inputSummary: string; toolArgs?: Record<string, unknown>; failureReason: string }>;
}

export interface HealthRecord {
  artifactId: string; version: string; kind: Candidate['kind'];
  installedAt: number; calls: number; errors: number; consecutiveErrors: number;
  p95Ms: number; tokenCost: number; userRetries: number; lastUsedAt: number;
  status: 'active' | 'degraded' | 'quarantined' | 'rolled_back' | 'retired';
  parentVersion?: string; retireReason?: string;
}
```

**实际存储结构（已落地）**：`data/self-evolve/`（当前全量使用原子写 JSON/JSONL 账本，未另建 `evolution.db`；未来仅在高并发查询需要时再引入 SQLite）：

```text
data/self-evolve/
├── config.json          # 基因组层：预算/白名单/自动档开关/killSwitch/保留期
├── registry.json        # 已安装产物清单（启动对账真相源）
├── patches.json         # Tier A 分层覆写（可单独回滚）
├── signals.json         # 工具报错与超时脱敏信号（7 天/100 指纹；与 atoms/links 物理隔离）
├── health.json          # 健康账本与退役建议
├── budget.json          # UTC 每日预算账本（tokens/installs；损坏即 fail-closed）
├── usage.json           # 工具/插件每日调用统计（30 天保留）
├── suggestions.json     # 影子建议账本
├── auto-apply.json      # 灰度自动应用动作账本（7 天保留）
├── autonomy-state.json  # 失败率熔断状态
├── declarative/         # 已激活的 Tier A 声明式工具 spec（及 declarative-config.json）
├── wasm/                # 已激活的 Tier B Wasm 工具 spec（及 wasm-config.json）
├── lineage.jsonl        # 追加型谱系与审计（谁、为什么、模型、diff 哈希、指标）
├── candidates/<id>/     # 创作暂存区（绝不直接写 live）
└── snapshots/<id>/      # 回滚快照
```

> 注：以上 JSON/JSONL 账本均走 `writeJsonAtomic` + `withProcessFileLock` 跨进程锁保护，且在损坏时采取不覆盖原文件的安全降级（`budget.json` / `autonomy-state.json` 损坏直接 fail-closed）。`evolution.db` 保留为后续按需升级的可选优化，而非当前已实现形态。

---

## 6. 自维护闭环设计（修自己）

### 6.1 信号从哪来（全部现成或低成本）

1. **工具拦截器**（`tools/pre-execute` / `post-execute`）：错误、超时、拒绝、结果为空 → `tool_error`。
2. **observability 已持久化的 trace/toolStats**：按 5 分钟窗口聚合错误率、p95、token。
3. **用户重试/纠错**：同一用户对同一意图连续 2 次相似请求，且上次回答失败/被否定 → `user_retry`（用 `judge` 二选一，低成本）。
4. **插件加载失败/金丝雀失败**：pluginManager 状态变化事件 → `plugin_load_failed`。
5. **Boot 崩溃/安全模式**：Boot 通过 IPC 把 `crashCount/safeMode/rolledBack` 推给 Bot（或读 `core/.boot-state.json` 的只读快照）→ `boot_crash`。
6. **资源压力**：job 队列长度、磁盘/内存阈值、embedding 超时 → `quota_pressure`。
7. **能力缺口**：管理员 `/evolve` 指令、明确的 "没有这个工具" 类对话（judge 分类）→ `capability_gap`。

> 注意：信号里只放**脱敏摘要**（工具名、错误类、参数键、意图摘要），不放用户原文/密钥/记忆内容。

### 6.2 诊断

```text
按 fingerprint 聚合 → 冷却检查（指数退避 1d/3d/7d）
 → 分类：
   a. 上游故障（网络/模型/协议端）→ 不自我修改，切 fallback/退避
   b. 配置缺失/错误 → 生成 Tier A patch（最高优先级）
   c. 描述/触发词/路由问题 → 生成 Tier A patch
   d. 参数 schema 不匹配 → 生成 Tier A patch 或工具升级候选
   e. 代码 bug → 生成 Tier C 候选（人工审批）
   f. 未知 → 通知管理员，不猜
 → 反膨胀：先 listTools() 语义匹配，已有相近能力则修旧不建新
 → 生态位预算：活跃产物上限（默认 30）满时先退役最低适应度
```

### 6.3 修复动作矩阵（自维护核心）

| 诊断结论 | 动作 | 验证 | 回滚条件 |
| :--- | :--- | :--- | :--- |
| 配置/Prompt/触发词/路由阈值 | Tier A patch | schema + 回放固定用例 | 观察到错误率不降或上升 |
| 插件状态异常（加载失败/启动崩溃） | 回滚上一版本；无上一版本则隔离 | Witness + 重启 | 再次失败 → 隔离并通知 |
| 工具连续报错/超时 | 先回滚；仍失败则临时禁用 | 健康账本 3 次错误阈值 | 管理员恢复 |
| 上游抖动 | 只切 fallback / 延长退避 / 降级回答 | 无需安装 | 自动恢复 |
| 资源压力 | 清缓存、暂停低优先级 job、收紧并发 | 指标恢复 | 预算耗尽则暂停自动档 |
| 能力缺口 | Tier A/B 候选；超大需求生成 Tier C 晋升提案 | Verifier + 回放 | 同 §7.3 |
| 长期零调用 | 自动退役（归档） | 14 天窗口 | 可手动恢复 |

### 6.4 防自激 / 防死循环

- 每个 fingerprint 有冷却；同一产物 1 小时内最多回滚 1 次；
- 每日预算（Token / 候选数 / 安装数 / 重启数）硬上限；
- 连续 2 次安装失败或验证失败 → 自动档 `paused = true`，通知管理员；
- 全局 `/evolve pause | resume | status`；WebUI 有对应开关；
- 自动流程不能修改自己的预算与 pause 状态（写在基因组层，人工维护）。

---

## 7. 自写插件/工具闭环设计（长本事）

### 7.1 创作（Author）

- 统一在 `ctx.jobs` 里异步执行（聊天工具只返回 jobId + 进度），避免 120s 工具超时；
- 输入：诊断结论/管理员任务 + `introspect` 摘要 + 相关规格文档（AGENTS/契约/已有插件示例）+ 目标插件源码（若修改）；
- 内置 Agent 用现有 6 工具循环（list/read/grep/write/edit/run_gate），每轮跑门禁、失败回读错误自修；
- 输出到 `data/self-evolve/candidates/<id>/`：`manifest.json` + 代码/规格 + 自测用例 + diff。

### 7.2 三档产物的验证差异

| 档位 | 结构校验 | 隔离冒烟 | 回放评测 | 人工 |
| :--- | :--- | :--- | :--- | :---: |
| Tier A patch | 键白名单/大小 | overlay 读取 dry-run | **无回放**（只有固定 schema 校验） | 否 |
| Tier A declarative | 参数 schema/域名白名单/超时/体积 | 解释器 dry-run（mock host） | `fixtures` 静态回放（≤3 条，可选） | 否 |
| Tier B wasm-tool | spec 校验/大小/导出签名 | QuickJS worker 加载 + 资源限制 | `fixtures` 沙箱冒烟（≤3 条） | 否，但 `principal='auto'` **默认硬拒** |
| Tier C native | 静态门禁（lint/AST/tsc/schema 兼容）+ 6 类风险审批 | canary（默认 3s）+ witness | **无回放** | **管理员显式触发** |

**现状纠正（v2.1.8）**：

- Tier C 的"变更 diff、风险摘要、回放结果"**没有**实现。管理员看到的是工具返回的文本结果与 `lineage.jsonl`，没有 diff 预览，也**没有** `/evolve approve <id>` 这道二次批准（审批链只在 `risk.ts` 命中风险特征时触发一次 `ctx.approval`）。
- 因此"原生改动必须审批"要理解为：**显式管理员触发 + 高风险特征强制 `allowed-once`**，不是"每次都弹审批"。

### 7.3 安装后的健康观察（替代"只盯 3 秒"）

> **现状（v2.1.8）：本节 10 分钟 / 前 50 次调用的 watch 窗口未实现。**

实际行为：

```text
安装成功 → 金丝雀窗口 canaryMs（默认 3000ms，可配 50–10000ms）
  ├─ 窗口内 uncaughtException / unhandledRejection / AbortSignal → 回滚 + 写 failed 谱系
  └─ 窗口通过 → 写 registry(status=active) + install 谱系

之后由健康巡检（默认每 60s）接管：
  ├─ pluginManager 报「加载失败」连续达 failureThreshold（默认 2）
  │    → 有快照则 rollbackInstalled()，无快照则 quarantine，并记谱系
  └─ 运行期「调用错误率 / p95 / token 成本」**不参与**自动回滚
```

健康账本同时驱动：

- **退役**：14 天零调用 → **只产出建议**，`autoRetire` 默认 false，无执行器；
- **晋升**：Tier B 高频工具 → **未实现**晋升提案；
- **进化优先级**：**未实现**（预算按日总量，不按产物健康度分配）。

### 7.4 谱系与防重蹈覆辙

每次安装写 `lineage.jsonl`：

```json
{"artifactId":"evo-github-release","version":"0.2.0","parentVersion":"0.1.0",
 "signalIds":["sig_abc"],"model":"coding","candidateHash":"sha256:...",
 "eval":{"fixtures":12,"passed":12},"install":{"witness":"passed","watch":"passed"},
 "rollbackOf":"v0.1.0"}
```

诊断阶段先查谱系：同一 fingerprint 最近失败过的方案不再重复生成；失败原因作为 author 的负样本。

---

## 8. 与现有代码的对接点（最小改动）

| 新增能力 | 接到哪里 | 说明 |
| :--- | :--- | :--- |
| `ctx.introspect` | 可选未来契约（当前沿用 `pluginManager` + `listTools` + `evolution-status` 聚合） | 需契约新增可选服务 |
| 统一安装器 | `src/evolution/installer.ts`（`evolver-pi`、WebUI 源码保存、GitHub 更新已全收敛） | 见附录 A |
| 信号采集 | 工具执行记录与 `ext-observability` trace 聚合（经脱敏入 `signals.json`，不触碰 `atoms`） | 见附录 C |
| 健康账本 | `src/evolution/health.ts` + `data/self-evolve/health.json`（与认知库物理隔离） | 见附录 B/C |
| Tier A 解释器 | `src/evolution/declarative.ts`（宿主受限解释器） | 见附录 B.2b/B.2c |
| Tier B 沙箱 | `src/evolution/wasm.ts` + `wasm-worker.ts`（依赖 `quickjs-emscripten@0.32.0`） | 见附录 D |
| 长任务 | `evolve_plugin` 工具改 `ctx.jobs.start`，聊天返回 jobId | 已有 jobs 服务，改动集中在 evolver |
| 审批与 UI | 复用 `ApprovalsView` + 新增 evolution 监控页 | WebUI 已有审批面板 |
| Boot 信号 | Boot → Bot IPC 推 `crashCount/safeMode/lastRollback` | 与现有 core-update IPC 同通道机制 |

---

## 9. 分阶段规划与完成度对照（细节见附录 A–E）

> 以下 Phase 0–3 为 2026-11-23 拟定的推进蓝图，后按 **附录 A–E（Phase 0–5a）** 分步落地。
> 标题里的 ✅ **只表示"核心链路可运行"**，不代表本节每一条都实现：未落地项已在各条正文中显式标注（见文末 §14 状态总表）。

### Phase 0：统一安装底座（✅ 核心链路已落地）

1. 已落地 `src/evolution/{contracts,paths,registry,fs-safe,installer,runtime,reconcile,index}.ts`（`ctx.introspect` 暂沿用现有自省聚合）。
2. `installCandidate()` 已收敛三条写入路径，带文件锁、快照、原子写、跨插件 UI 拦截、目录插件相对路径保留与启动对账；`evolve_plugin` 已接入 `ctx.jobs`（附录 C.15）。
3. 原生 `native` 在 `principal='auto'` 时硬拒绝；`ISOL-01` 并硬拦截核心目录与 **12 张**核心表原生 SQL（含 `effect_outbox`）。

### Phase 1：自维护闭环 + Tier A（✅ 核心链路已落地，回放评测只有静态 fixtures）

1. 已落地 `signals.ts`、`health.ts`、`monitor.ts`、`budget.ts`、`usage.ts`、`suggestions.ts`、`autonomy.ts`、`lock.ts`。
2. 已落地 `patches.json` 分层覆写与回滚，以及 `declarative.ts` Tier A 宿主解释器（域名双层白名单、无密钥/env 占位符、静态 fixtures 回放）。**没有** `replayFixtures` 失败轨迹回放。
3. Kill Switch、每日预算（损坏即 fail-closed）、`/evolve-status | /evolve-patch | /evolve-declarative | /evolve-signals | /evolve-suggest | /evolve-review | /evolve-retire | /evolve-auto` 已落地。

### Phase 2：Tier B QuickJS-Wasm（✅ 已落地，`auto` 默认拒绝 + v2.1.8 并发上限 2）

1. 已安装 `quickjs-emscripten@0.32.0` 并实现 `wasm.ts` + `wasm-worker.ts`（每次调用独立 worker、`terminate()` 硬中断、内存/超时/输出上限）。
2. 能力注入 `host.fetch`（双层域名白名单、无凭据）与 `host.kv`（单次调用内存隔离）；已接入 `installCandidate` 与 Author 沙箱冒烟。
3. 保守策略：`principal='auto'` 默认硬拒绝 `wasm-tool`。

### Phase 3：Tier C 晋升与治理（⚠️ 部分落地：审批基础 + WebUI 已落地，晋升提案未实现）

1. 原生改动由管理员显式 `/evolve` 触发；命中 6 类风险特征（或 v2.1.8 起的直传源码 / 动态写路径）时经 `ctx.approval`（`allowed-once`，无通道即拒绝）人工决策。**没有晋升提案**，也不是"每次改动都弹审批"。
2. 监控页 `plugins/ui/evolution.html` 已展示预算、信号、健康、退役建议、声明式/Wasm 工具清单与谱系；v2.1.8 起补上最小运维闭环（暂停/恢复、中止任务、建议批准/驳回、产物回滚、跳回主控制台）。

---

## 10. 安全与对抗设计（必须一起做）

1. **提示注入**：信号只收脱敏摘要；编写阶段的上下文只含 introspect 摘要/规格/目标源码，不把群聊原文/记忆库整段喂给 author；生成物按档位限制能力。
2. **能力边界（部分实现）**：Tier A/B 的"实际使用 ⊆ 声明"由运行时注入保证（未声明能力不存在对应绑定）；`auto` 永远没有 native。**`manifest.capabilities ⊆ principalEnvelope` 的静态子集校验未实现**。
3. **密钥**：解释器用"占位符引用 + 宿主注入"，模型与日志永不见明文；候选目录禁止出现密钥。
4. **预算与熔断**：每日 token / 候选 / 安装 / 重启上限；连续失败自动暂停；Kill Switch 人工可控。
5. **防越权**：自动档不能改预算/白名单/审批策略/核心；不能自批；不能写 live `plugins/` 之外路径。
6. **可逆性**：每次安装有快照、registry、启动对账；卸载/退役靠 `ctx.effect` 登记的 disposer 清理副作用（**`EvolutionScope` 未实现**）。v2.1.8 起手动 `/rollback` 与自动回滚共用同一入账逻辑（registry 标记 + 谱系）。
7. **审计**：lineage + 安装/回滚/退役/审批全记录；WebUI 可查。
8. **隐私**：replay fixtures 脱敏并设保留期；健康账本只存统计量不存内容。

---

## 11. 需要产品/维护者决策的点

1. **是否允许新增 `ctx.introspect` 契约**（兼容可选服务；AGENTS 要求授权）——没有它也能做，但 author 会更费 Token/更易猜错。
2. **是否批准 `quickjs-emscripten` 运行时依赖**——批准才做 Tier B；否则先只做 Tier A + 人工 Tier C。
3. **自动动作边界**：建议默认"自动 patch/安装 Tier A/B、自动回滚/禁用/退役、原生一律审批"；是否允许 Tier A 在无人值守时自动安装（默认允许但可关）。
4. **预算缺省**：每日自动演进 token / 安装次数 / 活跃产物上限（建议 20 万 token、5 次安装、30 个产物）。
5. **遥测最小化**：是否允许 evolution 读取 observability 的 token/trace 统计（不含内容），默认允许只读聚合。
6. **保留期**：candidates/snapshots/lineage 保留天数（建议候选 7 天、快照 30 天、谱系永久）。

---

## 12. 反模式清单（明确不要做）

- ❌ 用 3 秒不崩代替健康观察；
- ❌ 让自动流程写核心/安全过滤器/审批策略；
- ❌ 让模型自己批准自己的原生插件；
- ❌ 以群聊热度/单条提示注入作为演进唯一触发；
- ❌ 无预算、无冷却、无谱系地自动重试；
- ❌ 每类需求都新建碎片工具（先 listTools 语义匹配，先修旧）；
- ❌ 把用户原文/密钥/记忆内容当训练/回放样本；
- ❌ 用"文件覆盖 + 热重载"绕过统一安装器。

---

## 13. 和 V2 的关系

| V2 章节 | 本文对应 | 差异 |
| :--- | :--- | :--- |
| §3 底座四项能力 | §5、§8 | 本文按**当前代码**给出接入点与最小实现顺序 |
| §4 数据模型 | §5.3 | 类型统一收敛于 `src/evolution/contracts.ts`；当前采用原子 JSON/JSONL 账本（`evolution.db` 留作可选扩展） |
| §4.1/4.2 Tier 规格 | §4、§7.2 | 保留，补充"先 Tier A"且默认保守基线中 `auto` 拒绝 `wasm-tool` 与 `native` 的边界 |
| §5 闭环状态机 | §6、§7 | 补自维护动作矩阵、健康观察窗口、防自激 |
| §6 目录布局 | §5.3 | 代码位于 `src/evolution/`，数据面在 `data/self-evolve/` |
| §7 Phase 0–3 | §9 & 附录 A–E | Phase 0–5a 已按附录 A–E 落地实施 |

**现行状态**：Phase 0–5a 均已按附录 A–E 实施并纳入 `ISOL-01` v2 认知硬隔离门禁。

---

## 附录 A：Phase 0 实施清单（已完成，2026-11-23）

> 目标：把「写插件/工具」的三条写入路径收敛到唯一安装器，补 registry/lineage/对账。**不新增契约、不新增依赖、不改 kernel**。

### A.1 影响面

| 范围 | 文件 | 改动 |
| :--- | :--- | :--- |
| 新增核心库 | `src/evolution/{contracts,paths,registry,fs-safe,installer,reconcile,index}.ts` | `installCandidate`、`rollbackInstalled`、`reconcileStartup`、registry/lineage |
| 自演进引擎 | `src/plugins/evolver-pi/gate.ts`、`index.ts` | canary apply 改调 `installCandidate`（kind=native，principal=admin，watchMs 沿用配置）；删除重复的快照/写盘/UI 备份逻辑 |
| WebUI 源码编辑器 | `src/plugins/webui/console-routes.ts` | PUT source 改调 `installCandidate`（principal=admin） |
| GitHub 安装 | `src/plugins/webui/github-updater.ts` | 安装/覆盖改调 `installCandidate`（principal=admin） |
| 启动对账 | `src/plugins/webui/plugin-manager.ts` | 构造时调用 `reconcileStartup({dataDir, pluginsDir})`，清理 `.install-tmp` 并按 registry 标记缺失 |
| 测试 | `tests/evolution-installer.test.ts`（新）、`tests/evolver-pi.test.ts`、`tests/webui.test.ts`、`tests/github-updater.test.ts` | 新增安装器用例；迁移路径保持原有断言全绿 |

### A.2 任务拆分

1. `evo-installer`（进行中）：新增 `src/evolution/**` + 安装器单测。
2. `evo-migrate`（后续）：迁移 evolver-pi 写入路径与 canary 调用。
3. `evo-webui`（后续）：迁移 WebUI 编辑器 + GitHub 安装 + 启动对账。
4. `lead`：全量门禁、文档/HANDOFF、提交。

### A.3 DoD（验收）

- [x] 目录插件（`plugins/ext-demo/index.ts`）端到端安装后保留目录结构，不出现 `plugins/index.ts`。
- [x] `principal='auto'` 安装 `kind='native'` 被硬拒绝且不落盘。
- [x] 跨插件 UI 写入（目标 `ext-a.ts` 写 `plugins/ui/b.html`）被拒绝；本插件同名页允许。
- [x] 安装失败（reload/金丝雀/observe）后文件内容与 UI 完整回滚，registry 不出现成功记录。
- [x] 成功安装后 `data/self-evolve/registry.json` 与 `lineage.jsonl` 有记录；`rollbackInstalled` 可回滚。
- [x] 模拟 `.install-tmp-*` 残留/registry 指向缺失文件，`reconcileStartup` 能清理/标记。
- [x] 三条既有写入路径行为不变（对应套件全绿）。
- [x] `npm run check` 全绿。

### A.4 实施结果（2026-11-23）

- 新增 `src/evolution/`：`contracts / paths / registry / fs-safe / installer / runtime / reconcile / index`。
- 三条写入路径已收敛：`evolver-pi/gate.ts`（canary apply → `installCandidate`，principal=admin，watchMs=canaryMs）、WebUI PUT 源码、GitHub 安装。
- 启动对账接入 `PluginManagerServiceImpl` 构造器（清理 `plugins/.install-tmp-*`/`.partial`/`data/self-evolve/tmp`，registry 缺失文件标 `missing`）。
- 存储：`data/self-evolve/registry.json`（安装清单）、`lineage.jsonl`（谱系审计）、`snapshots/<artifactId>/<ts>.json`（插件快照 id + UI 原文备份）、`tmp/`。
- 安全约束：`principal='auto'` 拒绝 `kind='native'`（wasm 也暂拒）；UI 页只允许「未占用 / 目标插件自己占用」，被其他插件占用则拒绝；路径/符号链接/大小上限校验。
- 验证：`npm run check` → **70 套件 / 787 用例全绿**（+35 回归），核心覆盖 86/86，lint 0，契约同步。
- 已知边界（Phase 1 处理）：
  1. 自动档尚未启用（三条路径 principal 均为 admin；auto 分支已实现但无调用方）。
  2. 跨 artifact 并发写同一插件文件/UI 页只有 pluginManager 文件锁，无全局安装锁（installer 内 `shortcut:` 注释）。
  3. WebUI/GitHub 无版本号，registry.version 暂记 `0.0.0`，靠 `candidateHash`/lineage 区分多次改动。
  4. 尚无信号/健康账本/Patch/声明式工具，即 Phase 1 内容。

---

## 附录 B：Phase 1 实施计划（已完成，2026-11-23）

> Phase 1 拆两步：**1a 自维护最小闭环**（先让系统会"修坏掉的东西"）→ **1b 自写能力**（Patch 覆写 + 声明式工具 + 影子模式）。均不新增 contracts/kernel 改动、不新增依赖。
> 信号采集先使用**现有可观测面**（pluginManager 状态、registry、lineage、日志），工具级错误信号在 1b 通过 `tools/post-execute` + 后续契约评审补齐。

### B.1 Phase 1a：健康账本与自维护 MVP

**新增/修改**
| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 新增 | `src/evolution/health.ts` | `config.json` 基因组（默认值 + 人工可改）、`health.json` 健康账本、`runHealthTick`：检查 registry 产物的文件/运行状态，连续失败达阈值 → 自动回滚（有快照）或隔离（无快照）；用户手动禁用的产物不自动对抗；缺失文件只标记不反复重试 |
| 新增 | `src/evolution/monitor.ts` | 周期巡检（默认 60s，`unref`，`ctx.effect` 清理；异常捕获不抛出） |
| 接入 | `src/plugins/webui/plugin-manager.ts` | 构造器 reconcile 后启动 monitor；kill switch/预算/频率限制来自 config |
| 入口 | `src/plugins/evolver-pi/index.ts` | 新增 `evolve_status`（`/evolve-status`，adminOnly）：输出 registry/health/预算/最近动作的人话摘要 |
| 测试 | `tests/evolution-health.test.ts`（新）、`tests/evolver-pi.test.ts` | 健康 tick/自动回滚/隔离/killSwitch/频率限制/用户禁用不误伤/缺失标记/monitor 清理 |

**DoD（1a）**
- [x] registry 中 active 产物对应插件连续两次 `status=failed` → 自动 `rollbackInstalled`（有快照）或 disable（无快照），lineage 记 `auto_rollback`/`quarantine`，health 记录原因。
- [x] 用户手动禁用的产物不被自动回滚/重启用；文件缺失只标记 `missing` 并通知日志，不无限重试。
- [x] `killSwitch=true` 或每小时自动动作超限时停止自动动作，只记录建议。
- [x] monitor 在 pluginManager dispose 后停止，异常不产生 unhandledRejection。
- [x] `/evolve-status` 可查当前产物/健康/预算/最近动作。
- [x] `npm run check` 全绿。

### B.2 Phase 1b：Patch 覆写 + 声明式工具 + 影子模式

#### B.2a Patch 覆写底座（已完成，2026-11-23）

- 新增 `src/evolution/patches.ts`：`data/self-evolve/patches.json` 覆写账本（原子写、坏 JSON 不覆盖、校验、状态机 suggested/applied/rejected/rolled_back、同 target+kind 单 applied + parentPatchId 取代链）。
- evolver-pi：启动时把 active `tool-triggers` 通过 `pipeline.setToolPolicy` 合并应用（保留原 policy 其他字段）；`ctx.effect` 卸载幂等恢复；新增 admin `evo_patch`（`/evolve-patch`）：`list|suggest|apply|rollback|reject`。**suggest 只落账本不生效（影子模式）**，apply 才生效。
- 验证：`npm run check` → **72 套件 / 839 用例全绿**（+26），覆盖 86/86、lint 0。
- 已知边界：evolver 加载时目标插件未注册则暂不生效（仅 warn，等 reload/重新 apply）；恢复粒度是整条 policy 快照；rollback 不回滚到上一版补丁（parent 保持 rolled_back）；patch 操作暂未写 lineage。

#### B.2b 声明式工具运行时（已完成，2026-11-23）

- 新增 `src/evolution/declarative.ts`：`data/self-evolve/declarative/<id>.json` 规格账本（原子写、坏 spec 跳过并记 issues、删除归档）；步骤 `template` / `http` / `prompt`；`{{args.x}}` / `{{steps.var}}` 插值、`outputVar`、多步顺序执行。
- 安全边界：无任意代码；HTTP 仅 http(s)、域名需同时命中 spec 与 `declarative-config.json` 全局双层白名单、`redirect:'error'`、超时/响应字节/输出上限、防 CRLF 注入；不允许 secret/env 占位符（加载期拒绝）；配置只能把上限调小，不能调大。
- evolver-pi：apply 时加载 enabled spec 注册为工具（signal 透传、卸载 dispose）；admin `/evolve-declarative`：`list|save|remove|reload|test`，保存/删除/重载即时生效。
- 验证：`npm run check` → **73 套件 / 885 用例全绿**（+46），覆盖 86/86、lint 0。
- 已知边界：
  1. ~~**Author/Verifier 与 installCandidate 未打通**~~：已在 1b-3 打通（声明式工具可经统一安装器安装/回滚，见 B.2c）；此前只能由管理员 save 或手放文件创建。
  2. `evo_declarative test` 嵌套 `invokeTool` 不透传外层 signal（超时可能后台跑完）。
  3. 声明式调用暂未计入 health/lineage/budget。
  4. 白名单只支持精确主机名（无通配/IPv6 字面量）。
  5. prompt 步骤无 token 预算、用默认 chat 路由。

#### B.2c Author/Verifier + 声明式安装通道（已完成，2026-11-23）

- **声明式工具走统一安装器**：`installCandidate(kind='declarative')` 独立分支（没有插件文件/热挂载）：
  - 候选必须恰好 1 条 `data/self-evolve/declarative/<id>.json`；复用 `validateDeclarativeSpec` 做结构/上限/占位符/白名单校验，且 spec.id、文件名、候选 artifactId 三者一致；`declarative-config.json` 的 maxSpecs 上限生效。
  - 安装前把旧 spec 原文写进安装快照（`InstallSnapshotFile.declarativeBackup: string|null`），再原子写 live spec；registry 记录 `entryFile='declarative/<id>.json'`、`kind='declarative'`、`status='active'`，lineage 记 `install`。
  - 失败恢复：写盘/记账/中止失败 → 恢复旧 spec 或删除新建 spec（记账失败时 registry 改回 `rolled_back`）；`principal='auto'` 允许声明式产物，`native` 仍硬拒。
  - `rollbackInstalled` 支持 declarative：按快照 `declarativeBackup` 恢复旧 spec（`null` = 删除新建），registry → `rolled_back`，lineage 记 `rollback`；快照缺失时 fail-closed 返回错误。
  - `reconcileStartup` 对 declarative 按 `data/self-evolve/<entryFile>` 校验 spec 存在性，缺失标 `missing`（不再按 pluginsDir 误判）；`health.ts` 巡检对 declarative 只查 spec 存在/可解析（healthy / missing / degraded），不执行 pluginManager 回滚/隔离动作。
- **声明式 Verifier**：`verifyDeclarativeSpec(spec, fixtures, {config?})` 静态回放（**不联网、不调 LLM**）：
  - fixtures 为非空数组，每项 `{args, expectContains?}`；校验 spec 结构 + args 必填/JSON 基础类型（未声明参数告警）；
  - 逐步骤渲染 `template` 文本 / `http` 的 url+headers+body / `prompt` 的 prompt+system；未知 `steps.*`、secret/env 占位符、残留 `{{ }}` 报错，缺失 args 记警告；
  - http 渲染后校验 http(s)/无账号密码/双层域名白名单（spec.allowedDomains + 全局 declarative-config.json；全局为空只警告"需人工加白名单"，不阻断生成）；
  - `expectContains` 必须命中该 fixture 渲染文本；返回 `{ok, errors, warnings, summary}`（summary 含 fixtures/passed/steps/httpRequests/promptCalls/domains 与人话 text）。
- **Author 工具**：admin `evo_author`（`/evolve-author`，triggers `生成声明式工具` / `author 工具` / `evolve author`，timeout 120s，参数 `{task(required), id?, fixtures?(JSON string), apply?}`）：
  - 组装 schema/上限/安全约束的 system prompt → `ctx.llm.chat`（只输出 JSON）→ 剥离 ```json 围栏解析 → `validateDeclarativeSpec` → `verifyDeclarativeSpec`（admin 传入 fixtures 时）；
  - 成功原子写 `data/self-evolve/candidates/declarative/<id>.json`（**影子候选，默认不安装**）；
  - `apply=true`（管理员显式）走 `installCandidate(kind='declarative', principal='admin', reason='author:...')`，随后复用现有 `registerDeclarativeSpecs` 重同步，工具即时可调用；版本号沿用 registry 已有版本 patch+1，首次 1.0.0；
  - 所有失败返回可读中文、绝不抛错；spec 含 http 步骤但全局 allowedDomains 为空时输出"需人工加白名单"警告。
- 验证：`npm run check` → **73 套件 / 907 用例全绿**（+22），核心结构覆盖 86/86，lint 预算 0，插件契约同步。
- 已知边界/剩余风险：
  1. `evo_author` 单次同步等待 LLM（受工具 120s 上限约束），未走 `ctx.jobs`；生成慢/大 spec 可能先撞超时。
  2. Author 以 task='chat' 调用 evolver 配置的 coding 模型槽位；未单独配置时借用 chat 路由链；暂不计 token 预算扣减。
  3. 安装器按 artifactId 串行，与 `evo_declarative save/remove`（declarative 自己的锁）并发时 maxSpecs 检查有极小竞态（后写者生效）。
  4. 声明式 spec 在巡检中校验失败只记 `degraded`，不自动回退/隔离（避免自动删除工具），需人工处理。
  5. 声明式回滚依赖安装快照文件；手工删除 `data/self-evolve/snapshots/<artifactId>/` 后无法恢复旧 spec（fail-closed 报错）。
  6. 候选目录与旧快照不自动清理（保留人工复核），后续可加保留期。

### B.3 决策/边界

- 自动动作只限：回滚、隔离、退役、Patch（1b 默认影子）、声明式工具（1b 默认人工批准后再放开）；原生插件永远人工。
- 暂不新增 `ctx.introspect` 契约（用现有 `pluginManager`/registry/health 数据）；等 1b 需要时再单独授权。

### B.1 实施结果（2026-11-23）

- 新增 `src/evolution/health.ts`：`config.json` 基因组（默认值 + 校验 + 损坏回落、只在缺失时写默认）、`health.json` 健康账本（原子写）、`runHealthTick`（missing / disabled_by_user / failed 阈值 / 自动回滚或隔离 / 每小时动作上限 / killSwitch / 非 registry 插件失败流水）。
- 新增 `src/evolution/monitor.ts`：`startEvolutionHealthMonitor` 用 `ctx.effect` + `setInterval().unref()`，dispose 清理、in-flight 保护、异常只记日志；pluginManager 构造后自动启动。
- `PluginManagerServiceImpl` 新增 `runEvolutionHealthTick()`；evolver-pi 新增 `/evolve-status`（admin）：产物/健康/预算/最近动作/最近 3 条谱系，`refresh=true` 可手动触发巡检。
- 验证：`npm run check` → **71 套件 / 813 用例全绿**（+26 回归），核心覆盖 86/86，lint 0，契约同步。
- 已知边界：
  1. `evolve_status` 的 refresh 受工具 15s 超时约束，`runHealthTick` 暂未接 AbortSignal（底层 tick 会跑完，仅可能先显示超时）。
  2. monitor 每 60s 写一次 `health.json`，会出现在 Boot 的 data 变更审计里（预期）。
  3. pluginManager 构造即启动 unref 定时器；若有人 new 后不 dispose ctx 会残留（不阻止进程退出）。
  4. 摘要时间显示 UTC。
  5. 工具级错误信号未接入（`tools/post-execute` 只覆盖成功；错误信号需 1b 或契约评审）。

---

## 附录 C：Phase 2 实施计划（已完成，2026-11-23）

> Phase 2 目标：把"信号"真正接进来，让系统能基于失败自动给建议，并让预算/任务承载真正生效。仍不新增 contracts/kernel 改动。
> 先做 **2a 信号与预算**，再做 **2b 影子自动建议/退役/灰度**。

### C.1 Phase 2a：工具信号 + 预算 + jobs

| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 新增 | `src/evolution/signals.ts` | 工具结果信号：success/error/timeout/denied，脱敏（密钥/token/路径截断）、fingerprint 聚合、`data/self-evolve/signals.json` 持久化（7 天/100 指纹保留、坏文件回落）、`summarizeSignals` |
| 接入 | `src/plugins/pipeline/tool-registry.ts` | `executeView` 记录结果/耗时/错误类（不抛、不影响主流程）；错误消息与 args 摘要脱敏 |
| 接入 | `src/evolution/health.ts` | 健康 tick 合并内存信号到 signals.json（单产物异常不影响） |
| 新增 | `src/evolution/budget.ts` | `budget.json` 每日账本：tokensUsed / installs / 日期滚动；`checkBudget` / `recordTokens` / `recordInstall`；原子写、坏文件回落；预算上限读 config.json |
| 接入 | `src/plugins/evolver-pi/index.ts` | `llm/usage` 按 evolve-author session 记账；Author/声明式安装前校验预算、安装后计数；新增 admin `/evolve-signals`（top 失败指纹 + 参数摘要 + 建议）；`/evolve-status` 加预算/信号摘要 |
| 测试 | `tests/evolution-signals.test.ts`、`tests/evolution-budget.test.ts`、`tests/evolver-pi.test.ts`、`tests/pipeline.test.ts`（如需） | 信号脱敏/聚合/持久化/坏文件；预算滚动/超限/原子；工具成功/失败/超时被记录；Author 预算拒绝；信号工具输出 |

**DoD（2a）**
- [x] 工具成功/失败/超时/拒绝都会进入 signals（主流程行为不变，记录异常不影响工具结果）。
- [x] 消息/参数中的 token/key/secret 被脱敏；signals.json 损坏不覆盖、回落。
- [x] 健康 tick 合并内存信号；单条坏记录跳过。
- [x] Author 超出每日 token 预算时被拒绝并给可读提示；声明式安装计入每日 installs；跨天自动滚动。
- [x] `/evolve-signals` 可列出 top 失败指纹与最近参数摘要，`/evolve-status` 显示预算/信号摘要。
- [x] `npm run check` 全绿。

### C.2 Phase 2b：影子自动建议 / 退役 / 灰度（后续）

- 信号触发的自动建议：高权重失败指纹 → 生成 **shadow suggestion**（声明式工具草案/patch 建议），只落 `suggestions/`，不自动装；管理员 `/evolve-review` 查看/批准。
- 零调用退役：工具/产物调用统计进 health；14 天零调用产物自动退役（可配置，默认仅建议）。
- 灰度自动应用：影子运行 1–2 周、误报率达标后，仅对低风险 patch/声明式工具开放自动 apply；原生永远人工。
- WebUI 自演进页与 Tier B（QuickJS-Wasm）另排期。

### C.1 实施结果（2026-11-23）

- 新增 `src/evolution/signals.ts`：工具结果信号采集（success/error/timeout/denied）、fingerprint 聚合、message/args 脱敏、pending 上限、`signals.json` 持久化（7 天/100 指纹、坏文件不覆盖）、`summarizeSignals`。
- `src/plugins/pipeline/tool-registry.ts` 在 `executeView` 外层记录结果与耗时，hook/超时/取消语义未改；`runHealthTick` 末尾合并 pending 信号。
- 新增 `src/evolution/budget.ts`：UTC 每日预算账本（tokens/installs），原子写、跨天滚动、坏文件回落不覆盖；上限来自 `config.json`。
- evolver-pi：`llm/usage` 按 `evolve-author` session 记账；Author/声明式安装前校验预算、安装后计数；新增 admin `/evolve-signals`（top 失败/超时/参数摘要/建议命令）；`/evolve-status` 增加预算与信号摘要。
- 验证：`npm run check` → **75 套件 / 959 用例全绿**（+52），覆盖 86/86、lint 0。
- 已知边界：
  1. budget.json 损坏时读路径按空账本放行（记账拒绝、不覆盖），预算保护暂失效（已留 shortcut）。
  2. budget 单文件读改写无跨进程锁，并发 Author/安装可能少记（当前单进程管理员触发）。
  3. token 预检无预留额度，一次 LLM 调用可能小幅超出剩余。
  4. 安装预算只覆盖 `evo_author apply=true`；`evolve_plugin` 原生演进与 `evo_declarative save` 尚未计数。
  5. 取消调用记为 `outcome='error', errorClass='AbortError'`，2b 建议逻辑应过滤。
  6. durationMs 只在内存事件、未落盘；要平均耗时需扩 signals schema。

### C.2 Phase 2b（后续）

- 信号触发的 shadow suggestion（声明式草案/patch 建议）+ `/evolve-review` 批准入口。
- 零调用退役（默认仅建议）。
- 灰度自动应用低风险 patch/声明式工具。
- 接入 `evolve_plugin` / `evo_declarative save` 安装计数；WebUI 自演进页；Tier B 沙箱。

### C.3 Phase 2b-1 实施计划（已完成，2026-11-23）

> 目标：把 Phase 2a 收集的失败信号变成**可审阅的影子建议**，并补齐安装计数；依旧不自动应用。

| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 新增 | `src/evolution/suggestions.ts` | `data/self-evolve/suggestions.json` 建议账本：`{id,kind:'declarative-tool'|'patch'|'analysis',status:'pending'|'approved'|'rejected',createdAt,source,reason,proposal,spec?,patch?,reviewedAt?}`；原子写、坏文件回落且不覆盖、30 天/100 条保留、状态机 |
| 新增 | evolver-pi `evo_suggest` | admin `/evolve-suggest`：读 `signals.json` top 失败（可指定 fingerprint/task）→ 预算检查 → `ctx.llm.chat` 输出 JSON → 校验 declarative spec/patch → 写 **pending 建议**（不安装）；输出 id 与审阅命令 |
| 新增 | evolver-pi `evo_review` | admin `/evolve-review`：`list|show|approve|reject`；approve 时：declarative-tool → 写 `candidates/declarative/<id>.json`（影子候选，不 live）；patch → 写入 `patches.json` 的 suggested（仍需人工 apply）；analysis → 仅标记 |
| 接入 | evolver-pi | `evolve_plugin` 成功安装、`evo_declarative save` 成功后各计 1 次 installs（预算计数） |
| 测试 | `tests/evolution-suggestions.test.ts`、`tests/evolver-pi.test.ts` | 账本/状态机/坏文件；suggest 生成（mock llm 合法/非法 JSON）、预算耗尽拒绝、review list/approve 行为（不 live）、安装计数 |

**DoD（2b-1）**
- [x] `/evolve-suggest` 基于 signals 生成 pending 建议且绝不自动安装。
- [x] `/evolve-review approve` 对 declarative 只写候选目录、对 patch 只写 suggested，均需再次显式动作才生效。
- [x] `evolve_plugin` 与 `evo_declarative save` 计入安装预算；超限时给出可读提示。
- [x] 建议账本坏 JSON 不覆盖、保留期生效。
- [x] `npm run check` 全绿。

### C.4 Phase 2b-2（后续）

- 零调用退役：调用统计（`usage.json`）14 天窗口 → 默认只给退役建议，人工 `/evolve-retire`。
- 灰度自动应用：影子期误报率达标后，仅低风险 patch/声明式工具可自动 apply。
- WebUI 自演进页；Tier B 沙箱。

### C.3 实施结果（2026-11-23）

- 新增 `src/evolution/suggestions.ts`：`suggestions.json` 影子建议账本（30 天/100 条保留、原子写、坏 JSON 永不覆盖、pending→approved/rejected 幂等状态机、spec/patch 复用现有校验）。
- evolver-pi：admin `/evolve-suggest`（读 signals top 失败过滤 AbortError → 预算检查 → LLM 只输出 JSON → 校验 → 存 pending；不安装）；admin `/evolve-review`（`list|show|approve|reject`；approve 对 declarative 只写 `candidates/declarative/<id>.json`，对 patch 只写 patches suggested，绝不自动 live）；`evolve_plugin` 成功后计 installs、`evo_declarative save` 前置预算检查并计 installs。
- 验证：`npm run check` → **76 套件 / 980 用例全绿**（+21），覆盖 86/86、lint 0。
- 已知边界：
  1. `evo_suggest` 同步 await LLM（120s 工具上限），未走 `ctx.jobs`。
  2. token 记账依赖 `llm/usage` 事件与 `evolve-author` session 前缀。
  3. approve declarative 的候选文件按建议 id 命名（`sug-*.json`），仍无自动消费者，live 需管理员再执行 author/save。
  4. approve patch 跨 patches/suggestions 两个账本、无跨账本事务（窗口极小，有进程内串行锁）。
  5. 计数口径：`evolve_plugin` 成功后计数+超限提示；`evo_declarative save` 前置超限拒绝。
  6. `/evolve-suggest` 只读已落盘的 signals.json（内存信号需等健康 tick 合并）。

### C.5 Phase 2b-2 实施计划（已完成，2026-11-23）

> 目标：把「长期没人用」的产物识别出来，但**默认只给退役建议**；退役/恢复是管理员显式动作。灰度自动应用留到 2c。

| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 新增 | `src/evolution/usage.ts` | `data/self-evolve/usage.json` 调用统计：按 UTC 天聚合 `tools[tool]{calls,errors}` 与 `plugins[plugin]{calls,errors}`，保留 30 天；原子写、坏文件回落不覆盖；`recordUsageEvents`、`readUsageFile`、`summarizeUsage`、`usageWindow` |
| 接入 | `src/evolution/health.ts` | 每轮巡检把 pending 工具事件写入 usage.json；计算「14 天零调用」退役建议（config `retirement.zeroCallDays`，默认 14；`autoRetire` 默认 false，本阶段只写建议） |
| 接入 | `src/evolution/registry.ts` / `contracts.ts` | registry 状态扩展 `retired`；退役建议字段进 health 账本 |
| 新增 | evolver-pi `evo_retire` | admin `/evolve-retire`：`list`（候选 + 最近已退役）、`retire <id>`（native active → setEnabled(false) + registry retired + lineage retire）、`restore <id>`（恢复 active + enable）；只对 registry 产物生效，declarative 跳过并说明 |
| 测试 | `tests/evolution-usage.test.ts`、`tests/evolution-health.test.ts`、`tests/evolver-pi.test.ts` | 统计聚合/保留/坏文件；health 写 usage + 生成候选（零调用 vs 有调用、未满 14 天）；retire/restore 语义与幂等 |

**DoD（2b-2）**
- [x] 工具调用每天聚合进 usage.json（30 天保留），坏文件不覆盖。
- [x] 巡检为安装满 14 天且窗口内零调用的 native 产物生成退役建议；有调用/未满 14 天不生成。
- [x] `/evolve-retire retire` 禁用插件 + registry retired + lineage；`restore` 可恢复；非 registry/declarative 给出可读拒绝。
- [x] `npm run check` 全绿。

### C.6 后续（Phase 2c）

- 灰度自动应用：影子期误报率达标后，仅低风险 patch/声明式工具可自动 apply（默认关，按小时限额）。
- `/evolve-suggest` 走后端 jobs；WebUI 自演进页；Tier B 沙箱。

### C.5 实施结果（2026-11-23）

- 新增 `src/evolution/usage.ts`：`usage.json` 按 UTC 天聚合 tools/plugins 的 calls/errors（30 天保留、原子写、坏 JSON 永不覆盖、单条坏记录跳过）。
- `health.ts`：巡检把 pending 信号同批写入 usage（失败不打断）、重算零调用退役建议（native active、安装满 `retirement.zeroCallDays`、窗口内 0 调用、无 usage 数据不误报）；`retirement.autoRetire` 默认 false（本期只建议）。
- registry/contracts：`status` 增加 `retired`、`LineageAction` 增加 `retire|restore`、health 增加 `retirementSuggestions`。
- evolver-pi：admin `/evolve-retire`（`list|retire|restore`，幂等；退役=禁用 + registry retired + lineage，可恢复）；`/evolve-status` 增加退役数/建议/调用统计；`rollbackInstalled` 拒绝 retired 产物。
- 验证：`npm run check` → **77 套件 / 1019 用例全绿**（+39），覆盖 86/86、lint 0。
- 已知边界：
  1. plugin 名→registry 产物为启发式映射（`artifactPluginKeys`），name 与文件名不符时只会漏建议、不会误退役。
  2. signals 与 usage 同批消费：signals.json 坏时 pending 保留、该批 usage 跳过（避免重试双计）；usage 单独坏时丢该批并进 errors。
  3. 退役只禁用不删文件；retired 产物文件被手删时启动对账仍会标 missing（口径未改）。
  4. 无跨进程锁；usage 保留按写入时刻裁剪 30 个 UTC 天。

### C.7 Phase 2c-1 实施计划（已完成，2026-11-23）

> 灰度自动应用：**默认全关**，由人工在 `data/self-evolve/config.json` 打开；只允许低风险档位，绝不自动处理 native。

| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 配置 | `src/evolution/health.ts` | `EvolutionConfig.autonomy:{enabled:false, autoApplyPatches:false, autoApplyDeclarative:false, shadowDays:3, maxAutoAppliesPerHour:1}`（向后兼容 merge，只允许人工改 config） |
| 新增 | `src/evolution/autonomy.ts` | `auto-apply.json` 动作账本（最近 24h 时间戳/记录，原子写、坏文件回落）；`selectAutoApplyCandidates({suggestions,config,now,recentActions})`：pending + 年龄≥shadowDays + kind 被允许 + 未应用过 + 小时限额；`recordAutoApply`；`summarizeAutonomy` |
| 接入 | `src/plugins/evolver-pi/index.ts` | 定时 tick（默认 5 分钟、unref、ctx.effect 清理）+ admin `/evolve-auto action=status|run`；自动 apply：patch → 写入 patches.json 并应用 tool-triggers；declarative-tool → `installCandidate(principal='auto')` + 重同步声明式工具；成功后建议标 approved（reviewNote=auto-applied）并写 autonomy 账本；失败记录原因、不重复轰炸；native/analysis 永不自动 |
| 测试 | `tests/evolution-autonomy.test.ts`、`tests/evolver-pi.test.ts` | 默认关闭/开关矩阵/影子期/限额/native 拒绝/幂等；tick 行为（mock installer/patch）、/evolve-auto status/run |

**DoD（2c-1）**
- [x] 默认配置下绝不自动应用任何东西。
- [x] 打开开关 + 满足影子期/限额/patch 或 declarative 白名单后，自动应用成功并写账本/lineage；native 永远拒绝。
- [x] 每小时限额与 killSwitch 生效；重复 tick 不重复应用。
- [x] `/evolve-auto status` 展示开关/候选/最近动作；`run` 可手动触发一次。
- [x] `npm run check` 全绿。

### C.8 后续（Phase 2c-2 及以后）

- `/evolve-suggest`、Author 改走 `ctx.jobs`；WebUI 自演进页。
- 影子误报率评估与自动应用准入门槛；Tier B QuickJS-Wasm 沙箱（需批准依赖）。

### C.7 实施结果（2026-11-23）

- config 增加 `autonomy` 基因组：默认全关（enabled=false、autoApplyPatches/AutoApplyDeclarative=false、shadowDays=3、maxAutoAppliesPerHour=1）；人工改 `config.json` 后 ≤5 分钟生效。
- 新增 `src/evolution/autonomy.ts`：`auto-apply.json` 24h 动作账本（原子写、坏文件 fail-closed 不覆盖、坏记录跳过）、候选筛选（四层闸门 + pending + 影子期 + kind 白名单 + 小时限额 + 24h 失败冷却）、`recordAutoApply`/`summarizeAutonomy`。
- evolver-pi：5 分钟 unref tick（ctx.effect 清理、in-flight 防重入、按 dataDir 串行）+ admin `/evolve-auto`（`status|run`）。自动 patch：写 patches.json + apply + 热同步 triggers；自动 declarative：`installCandidate(principal='auto')` + 重同步 + 预算计数；成功建议标 approved(auto-applied)，native/analysis 无自动路径。
- 验证：`npm run check` → **78 套件 / 1045 用例全绿**（+26），覆盖 86/86、lint 0。
- 已知边界：
  1. **误报是主风险**：自动 declarative 不做 fixtures 静态回放；自动 patch 只校验 target/triggers，不评估正确性。缓解：默认全关、逐 kind 白名单、每小时 1 次、killSwitch、24h 失败冷却、安装预算。
  2. apply → auto-apply.json → suggestions.json 为三次独立原子写，无跨文件事务（极窄重复窗口，已留 shortcut）。
  3. 自动 patch 不写 lineage（审计在 patches.json source=auto + auto-apply.json）。
  4. budget.json 损坏时沿用既有 fail-open shortcut；无跨进程锁。
  5. shadowDays 只看建议年龄、不看该 kind 历史失败率（2c-2 的误报率准入）。

### C.9 Phase 2c-2 实施计划（已完成，2026-11-23）

> 目标：给灰度自动应用加"安全带"——失败率过高自动熔断，并补齐自动 patch 的审计。仍默认不改变开关。

| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 配置 | `src/evolution/health.ts` | `autonomy` 增加 `maxFailureRate`（0.5）、`minActionsForRate`（4）、`suspensionHours`（24），merge 兼容与边界校验 |
| 新增 | `src/evolution/autonomy.ts` | `computeAutonomyMetrics`（近 7 天 applied/failed/成功率/自动产物回滚数，来源 auto-apply.json + lineage）；`evaluateAutonomySuspension`；`autonomy-state.json` 熔断状态（atomic、坏文件 fail-closed、到期自动恢复）；`isAutonomySuspended` |
| 接入 | `src/plugins/evolver-pi/index.ts` | tick/`run` 尊重熔断；`/evolve-auto status` 展示指标/熔断原因/到期；`action=resume` 手动解除；自动 patch 成功/失败追加 lineage 审计（action='patch'，含 target/reason/suggestionId） |
| 测试 | `tests/evolution-autonomy.test.ts`、`tests/evolver-pi.test.ts` | 指标计算/阈值/边界/坏状态/到期恢复；熔断后 tick 不动作、resume 恢复；自动 patch lineage |

**DoD（2c-2）**
- [x] 近 7 天自动动作达到最小样本且失败率 > 阈值，或自动产物回滚 ≥2 次 → 自动熔断，tick/run 停止自动动作并展示原因。
- [x] 熔断到期自动恢复；`/evolve-auto action=resume` 可手动提前解除并留痕。
- [x] 自动 patch 成功/失败写 lineage（action/patch target/suggestionId/reason）。
- [x] 默认配置下行为不变（仍全关），`npm run check` 全绿。

### C.10 后续

- WebUI 自演进页（信号/建议/健康/预算/账本/熔断状态）；`/evolve-suggest`、Author 走 `ctx.jobs`；budget 损坏 fail-closed 选项；Tier B 沙箱。

### C.9 实施结果（2026-11-23）

- config autonomy 增加 `maxFailureRate`（0.5）/`minActionsForRate`（4）/`suspensionHours`（24），merge 兼容校验。
- 新增 `autonomy-state.json` 熔断状态 + `computeAutonomyMetrics`/`evaluateAutonomySuspension`/`guardAutonomy`/`isAutonomySuspended`/`clearAutonomyState`；坏 state fail-closed 且不覆盖，到期自动恢复，恢复锚点只统计之后的新动作（防旧失败复熔）。
- evolver-pi：tick/run 先 guard 后动作，熔断中跳过并给原因；`/evolve-auto` 增加 `action=resume`（留痕）；status 显示阈值/近 7 天指标/熔断原因/到期；自动 patch 成功与失败都写 lineage（action='patch'，含 target/suggestionId/reason/version）。
- 账本保留期由 24h 调整为 7d 以支撑指标；失败冷却仍为 24h（`AUTO_APPLY_COOLDOWN_MS`）。
- 验证：`npm run check` → **78 套件 / 1076 用例全绿**（+31），覆盖 86/86、lint 0。
- 已知边界：
  1. 升级前账本只有 24h 数据，7 天样本需累积（更保守）。
  2. 熔断评估每轮 tick/run 开头（最长约 5 分钟延迟），开始后的单轮不被中断。
  3. 手动删 state 文件可能因窗口内旧失败立即复熔，推荐用 `action=resume`。
  4. 自动回滚计数仅认 lineage 的 auto 标记；管理员手动回滚不计入。
  5. 多进程无文件锁，沿用进程内串行锁。

### C.11 Phase 3a 实施计划（已完成，2026-11-23）

> 目标：把自演进的数据面（信号/建议/健康/预算/熔断/谱系）做成只读 WebUI 页面，减少对命令的依赖。

| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 新增 | `src/plugins/evolver-pi/evolution-status.ts` | `buildEvolutionStatus(dataDir)` 只读聚合：registry 统计、health 账本/退役建议、signals 汇总、budget、autonomy 熔断/指标、suggestions 待审列表、最近 lineage；坏文件各段降级并带 alerts |
| 接入 | `src/plugins/evolver-pi/routes.ts` / `index.ts` | GET `/api/ext/evolver-pi/evolution-status`；注册扩展页「自演进」（`plugins/ui/evolution.html`），随插件卸载 dispose |
| 新增 | `plugins/ui/evolution.html` | 只读 Vue 页（本地 vendor + `/theme.css`）：概览卡片、待审建议、top 失败/超时、退役建议、最近动作/谱系、预算/熔断状态；刷新按钮与错误提示带动作；无内部术语 |
| 测试 | `tests/evolution-status.test.ts`、`tests/evolver-pi.test.ts`、既有 `ext-page-css/ui-copy` 门禁 | 聚合器统计/坏文件降级；路由与页面注册；页面通过样式/文案门禁 |

**DoD（3a）**
- [x] 扩展页可在控制台「自演进」打开并展示 registry/健康/预算/熔断/信号/建议/谱系摘要。
- [x] 所有数据只读；坏文件时页面不白屏，给出降级提示。
- [x] 页面通过 `/theme.css`、文案（无内部术语/失败带动作）、内联样式预算门禁。
- [x] `npm run check` 全绿。

### C.12 后续

- `/evolve-suggest`、Author 走 `ctx.jobs`；budget 损坏 fail-closed；跨进程锁；Tier B 沙箱。

### C.11 实施结果（2026-11-23）

- 新增 `src/plugins/evolver-pi/evolution-status.ts`：`buildEvolutionStatus(dataDir)` 只读聚合 registry/health/signals/budget/autonomy/suggestions/lineage；每段独立降级并汇总 `alerts`，不写盘。
- 新增 GET `/api/ext/evolver-pi/evolution-status`；evolver-pi 注册扩展页「自演进」（`plugins/ui/evolution.html`，只读），随插件卸载 dispose。
- 页面：本地 Vue + `/theme.css`；概览卡（产物/健康/待审建议/今日剩余额度/自动应用）、待审建议、近期失败/超时、需关注产物、退役建议、最近谱系、alerts；加载/空/错误态（错误文案带"刷新/检查"）；无内部术语、无 `.k-*` 重定义、内联样式 19 行、移动端折叠。
- 验证：`npm run check` → **79 套件 / 1081 用例全绿**，核心结构覆盖 **87/87**（新增 evolution-status 模块已覆盖）、lint 0、契约同步。
- 已知边界：
  1. 未做真实浏览器 iframe 端到端点击验证，建议 dev 控制台打开「自演进」页刷新确认主题/样式。
  2. `alerts` 透传底层读取诊断词，管理员可接受；如需极致人性化可二次包装。
  3. 页面不触发健康巡检，健康/退役建议滞后于最近 tick（页脚显示数据时间）。
  4. autonomy-state 坏时按 fail-closed 显示"已暂停"（有意安全语义）。

### C.13 Phase 3b 实施计划（已完成，2026-11-23）

> 目标：Author / 影子建议这类要等 LLM 的长任务不再占用 120s 工具超时；QQ 会话默认转后台 `ctx.jobs`，其他场景保持同步。

| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 接入 | `src/plugins/evolver-pi/index.ts` | 后台任务适配：`evo_author` / `evo_suggest` 增加可选 `background` 参数；当 `ctx.jobs` 可用且事件平台为 onebot 时默认 `jobs.start(kind=evolve-author/evolve-suggest, owner=sessionId)`，`progress()` 汇报阶段、`job.signal` 透传给 LLM/安装器、`deliver()` 回投任务结果；jobs 不可用/非 QQ/background=false 时走原同步逻辑；`jobs.start` 抛错给可读降级提示 |
| 测试 | `tests/evolver-pi.test.ts` | fake jobs：验证 start 的 kind/label/owner、job.run 内 progress 与 signal、deliver 成功/失败文案、background=false/非 onebot/无 jobs 的同步回退、start 抛错降级 |

**DoD（3b）**
- [x] QQ 里 `/evolve-author`、`/evolve-suggest` 默认立即返回 jobId，完成后自动回投结果。
- [x] 任务内 signal 透传，取消/超时能让 LLM 与安装中止，不留半成品。
- [x] WebChat/无 jobs/background=false 仍走同步路径；jobs.start 失败有可读提示且不中断。
- [x] `npm run check` 全绿。

### C.14 后续

- `evolve_plugin` 同样迁 jobs（涉及进度流与现有 WebUI SSE，单独排期）；Tier B 沙箱；budget 损坏 fail-closed；跨进程锁。

### C.13 实施结果（2026-11-23）

- `evo_author` / `evo_suggest` 支持 `background` 参数：QQ 会话默认 `ctx.jobs.start`（kind=evolve-author/evolve-suggest、owner=sessionId、maxDuration=5min），任务内 progress + `job.signal` 透传 LLM/安装器，`deliver` 回投结果；立即返回 jobId。
- 回退：WebChat/无 jobs/`background=false` 走原同步；`jobs.start` 抛错给可读降级（建议 background=false），不偷偷同步、不调 LLM。
- 验证：`npm run check` → **79 套件 / 1086 用例全绿**（+5），覆盖 87/87、lint 0。
- 已知边界：
  1. jobs 结果投递固定 onebot（jobs 插件硬编码），故后台只对 QQ 开放；WebChat 仍同步。
  2. 提示里的 `/jobs` 聊天指令当前不存在（只有 WebUI 任务面板 API），后续文案可收紧。
  3. evolver-pi 热重载/卸载不会取消在途 job（旧闭包可能写旧 registry/候选），已留 shortcut；后续用 ctx.effect 记录 jobId + cancel。
  4. 未做真实 onebot 端到端验证（单测 fake jobs）。

### C.15 Phase 3c 实施计划（已完成，2026-11-23）

> 收尾项 2+3：安全默认（budget 损坏 fail-closed）、跨进程锁、job 生命周期、文案修正、`evolve_plugin` 后台化。Tier B 依赖需单独批准。

| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 新增 | `src/evolution/lock.ts` | `withProcessFileLock`：`data/self-evolve/.locks/<name>.lock`（`wx` 创建、超时重试、stale 清理、always release）；单测覆盖并发/超时/stale/异常释放 |
| 接入 | `src/evolution/{registry,budget}.ts` | 关键读改写包进程锁；budget 增加 `corrupt` 语义：坏文件读取返回 corrupt，writer 拒绝覆盖；evolver 侧遇 corrupt 拒绝 Author/建议/自动应用/声明式安装并提示修复或移走 budget.json |
| 接入 | `src/plugins/evolver-pi/index.ts` | 记录本实例启动的 jobId，`ctx.effect` 卸载时 `jobs.cancel` 收敛；后台提示去掉不存在的 `/jobs`；`evolve_plugin` 支持 QQ 默认后台 `ctx.jobs`（progress/signal/deliver），WebUI SSE 保持原样；jobs.start 失败可读降级 |
| 测试 | `tests/evolution-lock.test.ts`（新）、`tests/evolution-budget.test.ts`、`tests/evolver-pi.test.ts` | 锁并发/stale/超时；budget corrupt fail-closed；job 卸载取消；evolve_plugin 后台/回退；文案 |

**DoD（3c）**
- [x] `budget.json` 损坏时所有演进动作 fail-closed 并提示修复，不覆盖坏文件。
- [x] 关键账本写入有跨进程锁；锁超时/stale/异常均能释放。
- [x] evolver 卸载时取消本实例后台任务；`evolve_plugin` QQ 默认后台，WebChat 同步，SSE 不变。
- [x] 页面/提示不再引用不存在的 `/jobs` 指令；`npm run check` 全绿。

### C.15 实施结果（2026-11-23）

- 新增 `src/evolution/lock.ts`：`withProcessFileLock`（async）/`withProcessFileLockSync`（Atomics.wait，同步写用）；锁文件 `data/self-evolve/.locks/`，wx 创建、超时、stale 清理、token 校验释放、异常安全；`registry`/`lineage` 的读改写已加跨进程锁。
- `budget.ts`：`readBudgetState().corrupt` + `budgetSummary` 透传 + `budgetCorruptHint()`；evolver 的 Author/建议/声明式保存/自动应用/evolve_plugin（含 WebUI 直连路径）全部 fail-closed，坏文件不覆盖。
- evolver job 生命周期：记录本实例 jobId，完成即 untrack，插件卸载/热重载 `jobs.cancel` 收敛；后台提示去掉不存在的 `/jobs`，改为「WebUI 任务面板」。
- `evolve_plugin` 聊天工具：QQ 默认后台 `ctx.jobs`（kind=evolve-plugin、maxDuration=10min、progress/signal/deliver），WebChat/无 jobs/background=false 同步；WebUI `/evolve/start` SSE 路径不变。
- 验证：`npm run check` → **80 套件 / 1105 用例全绿**（+19），覆盖 87/87、lint 0。
- 已知边界：
  1. 同步锁最坏阻塞事件循环 ≤2s（registry/lineage 临界区毫秒级；外部进程卡死时罕见）。
  2. 崩溃残留锁在 staleMs(30s) 内会让下一次写超时（可读错误、不损坏数据）；极端并发抢锁最坏丢一次账本更新（原子写保证无半截）。
  3. `reconcileStartup` 仍有两处直写 registry 未加锁（启动期单进程，影响小）。
  4. `recordBudgetUsage` 读改写未加跨进程锁（llm/usage 热路径，避免同步等待）。
  5. 热重载取消在途 job 会触发 jobs 的 killed 投递（用户可能收到"后台任务已中止"）。
  6. 取消是 best-effort：下游忽略 signal 时旧闭包仍可能写候选。

---

## 附录 D：Phase 4 Tier B（QuickJS-Wasm 沙箱）

> 依赖已获用户批准：`quickjs-emscripten@0.32.0`（纯 WASM，无原生编译，~2.4MB）。
> 4a 先做运行时与人工管理入口；4b 再做 Author 自动生成与统一安装器接入。

### D.1 Phase 4a 实施计划（已完成，2026-11-23）

| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 依赖 | `package.json` / `package-lock.json` | 新增 `quickjs-emscripten@0.32.0`（已安装） |
| 新增 | `src/evolution/wasm.ts` | spec 存储 `data/self-evolve/wasm/<id>.json`（原子写、坏 spec 跳过/归档删除）；`wasm-config.json`（enabled、全局 allowedDomains、memoryLimitBytes=16MB、timeoutMs=3s、maxOutputBytes=64KB、maxSpecs=50）；`validateWasmSpec`；`runWasmTool`：每调用独立 AsyncContext、`setMemoryLimit`、deadline 中断、无 Node 全局；能力注入 `host.fetch`（双层域名白名单、GET/POST、redirect:error、超时/响应上限、无凭据）、可选 `host.kv` 内存隔离；结果 string/JSON 且 ≤64KB |
| 接入 | `src/plugins/evolver-pi/index.ts` | apply 加载 spec 注册为工具（timeout 来自 spec，signal 透传，卸载 dispose）；admin `/evolve-wasm`：`list|save|remove|test|reload`（save 收 spec JSON，test 走 invokeTool）；不自动安装 |
| 测试 | `tests/evolution-wasm.test.ts`（新）、`tests/evolver-pi.test.ts` | spec 校验/存储/归档；沙箱 escape（process/require/fs/fetch/globalThis.env）、死循环超时、内存炸弹、输出超限、未声明能力无 host.fetch、未授权域名拒绝、已授权域名 mock fetch；evolver 注册/调用/save/reload/remove |

**DoD（4a）**
- [x] 沙箱内 `process`/`require`/`fetch`/`fs`/`env` 不可达；逃逸尝试失败且不污染宿主。
- [ ] 死循环/内存炸弹/超大输出在限制内干净中止，主进程事件循环不冻结。
  - ⚠️ **部分达成（4b 必须补）**：死循环/超大输出可被 deadline 干净打断；但 CPU 循环期间事件循环被阻塞（默认 ≤3s、上限 30s），"小步增长"型内存炸弹可越过 memoryLimitBytes。正解是每调用独立 worker + terminate（4b）。
- [x] `host.fetch` 仅在声明 http 能力且域名双层白名单命中时可用；redirect/凭据/超限拒绝。
- [x] `/evolve-wasm` 可 save/list/test/remove/reload；坏 spec 跳过且不影响其他。
- [x] `npm run check` 全绿。

### D.2 Phase 4b（后续）

- Author 生成 `kind='wasm-tool'` 候选 + Verifier 沙箱冒烟/回放；`installCandidate` 增加 wasm 落盘与 registry/lineage；自动应用仍不包含 wasm（需额外准入）。

### D.1 实施结果（2026-11-23）

- 已安装并提交依赖 `quickjs-emscripten@0.32.0`（纯 WASM，无原生编译；用户已批准）。
- 新增 `src/evolution/wasm.ts`：spec 存储 `data/self-evolve/wasm/<id>.json`（原子写、坏 spec 跳过、归档删除）、`wasm-config.json`（enabled、全局域名白名单、16MB/3s/64KB/50 个上限且只能调小）、`validateWasmSpec`、`runWasmTool`。
- 沙箱：每次调用独立 `newAsyncContext()`（独立 Wasm 模块，asyncify 不串扰），setMemoryLimit + deadline interrupt + 外部 abort；finally 必 dispose；返回 string/JSON ≤64KB；无 Node 全局。
- 能力注入：仅声明时提供 `host.fetch`（spec ∩ 全局双层域名白名单、http(s)、GET/POST、redirect:error、credentials:omit、禁危险头/CRLF、URL 凭证拒绝、响应/请求数上限）与 `host.kv`（按 spec.id 隔离的内存 Map，不落盘、容量上限）。
- evolver-pi：加载 wasm spec 注册工具（signal 透传、卸载 dispose）；admin `/evolve-wasm`（`list|save|remove|test|reload`）；坏 spec/config 不影响其他；不自动生成/安装。
- 验证：`npm run check` → **81 套件 / 1146 用例全绿**（+41），覆盖 87/87、lint 0、契约同步。
- 安全边界/已知风险：
  1. ~~CPU 死循环阻塞事件循环~~ → **4b-1 已缓解**：每次调用独立 worker，父进程 timeout/abort 用 `terminate()` 硬中断，事件循环心跳测试通过。
  2. ~~内存炸弹阻塞主进程~~ → **4b-1 已缓解**：炸弹被 worker 隔离 + terminate，父进程存活；但 `resourceLimits` 不覆盖 QuickJS Wasm 线性内存，短时内存峰值仍可能出现。
  3. 正解（4b）：每调用独立 worker + terminate，用 RPC 实现 host.fetch/kv；高 QPS 需模块池但会重新引入 asyncify 串行约束。
  4. host.fetch 不防 DNS rebinding；白名单若含内网域名则放行。
  5. kv 重启丢失；wasm-tool 尚未接入 installCandidate/registry/lineage（4b）。
  6. 每次调用新建 Wasm 模块 ~15–40ms/数 MB，适合低频管理型工具。

### D.2 Phase 4b（必须优先处理）

- **隔离升级**：每调用 worker + terminate 硬中断，替代当前"有界阻塞"；或引入 WASI/独立进程沙箱。
- Author 生成 `kind='wasm-tool'` 候选 + 沙箱冒烟/回放；`installCandidate` 增加 wasm 落盘与 registry/lineage；自动应用默认不包含 wasm。
- 在隔离升级完成前，不建议把 wasm 工具开放给半受信/自动生成代码。

### D.3 Phase 4b-1 实施计划（已完成，2026-11-23）

> 目标：解决 4a 的"有界阻塞"——wasm 工具每次调用在独立 worker 中运行，父进程用 `terminate()` 硬中断；QuickJS 仍在 worker 内做能力白名单/内存/输出限制。

| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 重构 | `src/evolution/wasm.ts` | 当前 in-process 执行器抽为 `executeWasmInProcess`（保留全部校验/能力/限制）；`runWasmTool` 改为 spawn 独立 worker（`workerData`=spec/args/config，`resourceLimits` 限制堆），超时/abort → `worker.terminate()` 硬中断；父进程校验结果/输出上限；always terminate；提供 active worker 计数供测试 |
| 新增 | `src/evolution/wasm-worker.ts` | worker 入口：读取 workerData → `executeWasmInProcess`（QuickJS AsyncContext + host.fetch/kv）→ postMessage 结果/错误；无宿主全局泄漏 |
| 测试 | `tests/evolution-wasm.test.ts` | 保留原 escape/白名单/超时/输出测试（走 worker）；新增：无限循环时父进程事件循环心跳正常（setInterval 照跑）、terminate 后无活跃 worker、内存炸弹 worker 隔离崩溃可读、并发调用互不串扰、abort 终止 |
| 文档 | 本文件/HANDOFF | 更新 4a 风险为已缓解、4b 剩余（Author/安装器） |

**DoD（4b-1）**
- [x] wasm 工具 CPU 死循环期间父进程事件循环不被阻塞（心跳测试）。
- [x] 超时/abort/内存炸弹都通过 terminate 收敛，无残留 worker/定时器。
- [x] 原有沙箱安全边界（无 Node 全局、能力白名单、输出上限）在 worker 内保持。
- [x] `npm run check` 全绿。

### D.3 实施结果（2026-11-23）

- `wasm.ts`：保留 `executeWasmInProcess`（能力/限制/输出校验不变）供 worker 内执行；`runWasmTool` 改为每次调用独立 `worker_threads` Worker（resourceLimits 64MB old gen），父进程只做预校验、超时/abort → `terminate()`、消息/输出校验、错误映射、finally 清理与 active worker 计数。
- 新增 `wasm-worker.ts`：读 workerData → executeWasmInProcess → postMessage 结果/单行错误；无宿主堆栈泄漏。
- 验证：`npm run check` → **81 套件 / 1154 用例全绿**（+8），覆盖 87/87、lint 0。新增测试证明：
  - 400ms CPU 死循环期间父进程 `setInterval` 心跳照常 tick（4a 会冻结）；
  - 超时/abort 后 `terminate` 生效、active worker 归零、无残留 Timeout；
  - 小步增长内存炸弹被 worker 隔离并收敛，父进程存活；
  - 并发 6 个调用（成功/抛错/死循环）互不串扰且全部清理。
- 语义变化：`host.kv` 现在是**单次调用内**内存 Map（每调用新 worker），跨调用不保留；需要持久/跨调用 KV 时再做 RPC/落盘（D.2）。
- 新的已知边界：
  1. worker 是**线程隔离**（可 terminate），不是进程/OS 沙箱；原生代码仍可越过边界。
  2. `resourceLimits` 只兜底 V8 堆，不限制 QuickJS Wasm 线性内存；炸弹仍可能短时涨内存（约 60–100MB 峰值后回收）。
  3. terminate 对不可中断原生调用需等其返回；最坏延迟 = timeout + 500ms grace。
  4. host.fetch 仍在 worker 内直连（白名单/上限不变），已发出的请求无法撤回。
  5. 每次调用 +0.1–0.2s 启动开销，只适合低频管理型工具；高 QPS 需模块池（会重新引入 asyncify 串行约束）。
  6. wasm-tool 仍未接入 installCandidate/registry/lineage，也没有 Author 自动生成（D.2 剩余）。

### D.4 Phase 4b-2 实施计划（已完成，2026-11-23）

> 目标：Tier B 走完「Author 生成 → 校验/冒烟 → 统一安装器 → registry/lineage → 回滚/健康」闭环；自动应用仍不包含 wasm（auto principal 拒绝 wasm-tool）。

| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 安装通道 | `src/evolution/{paths,installer,runtime,reconcile,health,contracts,index}.ts` | `kind='wasm-tool'` 分支：候选文件 `data/self-evolve/wasm/<id>.json`、`validateWasmSpec` 复用、旧 spec 快照、原子写 + registry（entryFile=`wasm/<id>.json`）+ lineage、不调 pluginManager；失败恢复/删除；rollback/reconcile/health 支持 wasm；`principal='auto'` 硬拒绝 wasm-tool |
| 作者 | `src/plugins/evolver-pi/index.ts` | `evo_author` 增加 `kind: 'declarative'|'wasm'`：wasm 模式用专用 system prompt/schema，校验后可选 fixtures 静态回放 + **worker 沙箱冒烟**（无网络能力声明/白名单为空时给出警告并跳过真实网络），影子候选写 `candidates/wasm/<id>.json`；`apply=true` 走 `installCandidate(kind='wasm-tool', principal='admin')` 并重同步 wasm 工具 |
| 测试 | `tests/evolution-installer.test.ts`、`tests/evolution-health.test.ts`、`tests/evolver-pi.test.ts`、`tests/evolution-wasm.test.ts` | wasm 安装/回滚/坏 spec/auto 拒绝/reconcile/health；author wasm 合法/非法 JSON/冒烟失败/apply 安装并注册/预算与 corrupt fail-closed |

**DoD（4b-2）**
- [x] admin 可安装/回滚 wasm spec，registry/lineage 记录完整；auto principal 拒绝。
- [x] `/evolve-author kind=wasm` 生成影子候选；apply=true 经统一安装器安装并即时注册；冒烟失败/非法 JSON 不落盘。
- [x] reconcile/health 正确识别 wasm 产物缺失/不可解析。
- [x] `npm run check` 全绿。

### D.5 后续

- WebUI 自演进页展示 wasm 工具；host.kv RPC/持久化；worker 模块池（高 QPS）；真实环境验收。

### D.4 实施结果（2026-11-23）

- **安装通道**：`installCandidate` 支持 `kind='wasm-tool'`：候选文件 `data/self-evolve/wasm/<id>.json`、复用 `validateWasmSpec`、旧 spec 快照（`InstallSnapshotFile.wasmBackup`）、原子写 + registry（`entryFile='wasm/<id>.json'`, kind='wasm-tool'）+ lineage；不调 pluginManager；失败恢复/删除；`principal='auto'` 硬拒绝。`rollbackInstalled`/`reconcileStartup`/health 巡检均支持 wasm（恢复/删除、missing 标记、spec 不可解析→degraded、零插件动作）。`registry.readInstallSnapshot` 已透传 `wasmBackup`，runtime 不再直读快照。
- **Author**：`/evolve-author kind=wasm` 专用 prompt → LLM 纯 JSON → `validateWasmSpec` → fixtures（≤3、args≤4KB）worker 沙箱冒烟（http 且全局白名单为空时警告并跳过网络冒烟；失败不写盘）→ 影子候选 `candidates/wasm/<id>.json`；`apply=true` 走 `installCandidate(kind='wasm-tool', principal='admin')` 并重同步注册；预算/corrupt fail-closed；declarative 路径行为不变。
- 验证：`npm run check` → **81 套件 / 1179 用例全绿**（+25），覆盖 87/87、lint 0。
- 已知边界：
  1. http 能力 + 全局白名单为空时整组 fixtures 冒烟跳过（候选仍写，需人工补白名单后测试）。
  2. 无 fixtures 时只做结构校验、无沙箱冒烟（告警提示）。
  3. `wasm-config.enabled=false` 时冒烟按启用态预检，安装后不会注册（输出明确提示）。
  4. 冒烟串行、每条受 config.timeoutMs 约束（3 条最坏约 9–10s + LLM，仍在 120s 工具预算内）。
  5. wasm-tool 仍不参与自动应用（auto 拒绝），也尚未展示在 WebUI「自演进」页。

---

## 附录 E：Phase 5 可观测与收尾

### E.1 Phase 5a 实施计划（已完成，2026-11-23）

> 目标：把 Tier A/B 工具清单接进 status API / `/evolve-status` / WebUI 页，解决"wasm 工具看不见"。

| 范围 | 文件 | 内容 |
| :--- | :--- | :--- |
| 聚合 | `src/plugins/evolver-pi/evolution-status.ts` | registry 增加 `byKind` 与最近产物 `items`（artifactId/kind/status/version/installedAt/entryFile）；新增 `tools`: 声明式（enabled/registered/items id/description/steps/http）、Wasm（enabled/registered/items id/description/capabilities/timeoutMs）；读取 `declarative.ts`/`wasm.ts` 的只读 API，坏文件降级 alerts，不写盘 |
| 文本 | `src/plugins/evolver-pi/index.ts` | `/evolve-status` 增加产物类型分布与工具清单计数（声明式/Wasm 注册数、enabled） |
| 页面 | `plugins/ui/evolution.html` | 新增「工具清单」区块（声明式/Wasm 两栏：id、描述、能力/步数），概览卡加工具总数；保持无内部术语、内联样式预算、移动端 |
| 测试 | `tests/evolution-status.test.ts`、`tests/evolver-pi.test.ts`、既有页面门禁 | 聚合 byKind/tools/坏文件降级；status 文本；页面过 CSS/文案门禁 |

**DoD（5a）**
- [x] `evolution-status` 返回产物类型分布 + 声明式/Wasm 工具清单（含 enabled/registered）。
- [x] `/evolve-status` 能看到工具计数与产物类型分布。
- [x] WebUI 页展示工具清单，坏文件不白屏，通过 CSS/文案门禁。
- [x] `npm run check` 全绿。

### E.1 实施结果（2026-11-23）

- `evolution-status`：registry 增加 `byKind`/`items`（最近 10 条产物）；新增 `tools` 段（声明式/Wasm 的 enabled、可注册数、id/描述/步数或能力/域名/超时）；坏 config/spec 降级空并进 alerts，只读不写盘。
- `/evolve-status` 新增「产物类型: 原生/声明式/Wasm/补丁/技能」与「工具清单: 声明式 N（已注册 N，enabled） / Wasm N（已注册 N，enabled）」；已注册数取活 registry，配置/spec 告警进末尾。
- WebUI「自演进」页：概览加「工具总数」卡；新增「工具清单」两栏（声明式/沙箱），显示 id、描述、步数/能力/域名/超时，空态友好；移动端自动单列，样式/文案门禁通过。
- 验证：`npm run check` → **81 套件 / 1183 用例全绿**（+4），覆盖 87/87、lint 0。
- 已知边界：
  1. `evolution-status` 的 `tools.*.registered` 是「可注册数」（enabled 且 spec 合法），精确运行时注册数只在 `/evolve-status` 文本展示。
  2. 每次状态读取会同步读取声明式/Wasm 配置与目录（上限各 50），开销可忽略。
  3. 未做真实浏览器渲染验证（仅门禁 + 结构核对），建议实际打开页面看一眼工具清单空态/折行。
  4. registry.items 按 installedAt 排序，老数据缺省 0 会沉底。

---

## 14. 实现状态总表（v2.1.8 对账）

> 与 `SELF-EVOLUTION-ARCHITECTURE-V2.md` §8 同一口径。**未实现项请勿在其它文档/汇报里写成已完成。**

| 能力 | 状态 | 位置 |
| --- | --- | --- |
| 统一安装器（快照/原子写/见证/启动对账） | 已实装 | `src/evolution/installer.ts` / `runtime.ts` / `reconcile.ts` |
| 目录插件路径保留 / 跨插件 UI 拦截 / auto 硬拒 | 已实装 | `src/evolution/paths.ts` |
| Tier A 声明式解释器（域名双层白名单/超时/体积） | 已实装 | `src/evolution/declarative.ts` |
| Tier B QuickJS-Wasm（worker + 内存/超时/输出上限） | 已实装 | `src/evolution/wasm.ts` |
| Wasm 并发准入（默认 2） | 已实装（v2.1.8） | `wasm.ts` |
| 信号/建议/健康/预算/调用统计/自动应用/熔断 | 已实装 | `signals.ts`…`autonomy.ts` |
| 静态门禁（AST + 动态执行硬阻断 + 核心表） | 已实装（v2.1.8 加固） | `gate.ts` |
| 风险审批（6 类 + 直传源码 + 动态写路径） | 已实装（v2.1.8 扩面） | `risk.ts` |
| `tsc` worker 类型检查与超时降级 | 已实装 | `typecheck-async.ts` |
| 谱系 1000 行轮转 + 读取缓存 | 已实装（v2.1.8） | `registry.ts` |
| 安装快照保留 10 份 / plugin-history 保留 10 份 | 已实装（v2.1.8） | `registry.ts` / `webui/plugin-utils.ts` |
| WebUI 最小运维闭环（暂停/中止/审批/回滚） | 已实装（v2.1.8） | `evolution.html` + `routes.ts` |
| `ctx.introspect` | 未实现（规划预留） | — |
| `EvolutionScope` | 未实现（用 `ctx.effect` 替代） | — |
| `capabilities ⊆ envelope` 静态子集校验 | 未实现 | — |
| 运行期错误率自动回滚（3 次 / 40%） | 未实现（只看加载失败，阈值 2） | `health.ts` |
| 14 天零调用自动退役执行器 | 未实现（仅建议） | `health.ts` |
| 10 分钟 / 50 次调用 watch 窗口 | 未实现（金丝雀 3s） | `installer.ts` |
| `replayFixtures` 失败轨迹回放 | 未实现 | — |
| `/evolve pause｜resume｜lineage` | 未实现（WebUI 暂停开关替代） | — |
| native 晋升提案（Tier B → C） | 未实现 | — |

### 14.1 v2.1.8 加固记录（2026-11-30）

- **门禁**：AST 级硬阻断 `eval` / `Function` 的一切值引用形态（`(0,eval)`、`eval.call`、`globalThis.eval`、`Reflect.apply(eval,…)`、别名赋值）；`risk.ts` 同步补规则。动态 fs 写路径不再静默放行：显式引用 `src` / `admins` / `endpoints` 直接拒绝，其余折叠不出的路径强制 `ctx.approval`。
- **路由**：`POST /evolve` 补齐 `normalizeFileName` + `validateEvolveRequest`；直传 `sourceCode` 标记为外部来源，强制审批；`authDisabled=true` 时五个写路由全部 403；`POST /evolve` 与 `/evolve/start` 加 600s 硬总超时（超时 abort + 释放 active 槽位）。
- **资源**：原生演进执行前拦截 `tokenExceeded` / `installExceeded`，新增 `budget.maxArtifacts` 容量校验；Wasm 并发上限 2；`lineage.jsonl` 1000 行原子轮转 + mtime/size 缓存；安装快照与 plugin-history 各保留 10 份；`autoTick` 180s 超时 + AbortSignal，守卫标志必复位。
- **子进程**：POSIX 下 CLI 以独立进程组启动（`detached`），取消/超时 `process.kill(-pid)` 杀整组，Bot IPC 断开/退出时清理在跑 CLI。
- **回滚**：`/rollback` 统一走 `rollbackInstalled()`（registry 标记 + 谱系），非 registry 产物退化为文件级回滚但仍补记谱系。
