# Kenshio 自演进架构实施规范（v2 — Cordis 微内核双轨版）

> **用途**：替代上一版基于“主进程 AST 白名单 + 逐次审批”的过渡方案，作为给 Coding Agent 逐步落地的唯一权威架构规范。
>
> **前置假设**：底座已采用类 Cordis 可逆微内核（插件注册副作用可随作用域/Fiber 卸载清理，配置支持分层覆写）。
> **核心目标**：在不破坏主进程信任边界的前提下，实现**零逐次人工审批、有预算约束、可验证、可回滚、有淘汰压力**的真自我演进闭环。

---

## 1. 核心公理与执行红线（Coding Agent 铁律）

推进任何代码前，必须无条件遵守以下五条架构红线：

1. **原生 TS 插件只在管理员触发下写入受信主进程**：主进程内插件是受信代码，Node `--permission` 与静态 AST 检查**都不是安全沙箱**（它们只能提高成本、拦截已知写法）。因此原生演进（Tier C）只允许管理员显式发起，并且必须整链路过 `gate.ts` 静态门禁（含 AST 动态执行硬阻断）+ `tsc` 类型检查 + 统一安装器的快照/原子写/金丝雀/见证。

2. **安全边界靠门禁与运行时强制；原生外环必须人工拍板**：人在**基因组层**配置预算、产物上限、域名白名单与暂停开关；**原生代码与调用方直传源码**在落盘前额外经过 `ctx.approval`（`allowed-once`，无审批通道即 fail-closed）。Tier A/B 的自动闭环（声明式/沙箱）不接审批，受预算、白名单与回放约束。

3. **四条硬不变量不可破坏**：
   - **唯一安装入口**：手写热载、WebUI 保存、GitHub 更新、AI 自演进，全部走唯一的 `installCandidate()`，禁止保留任何特权直写路径。
   - **能力三向子集**：强制满足 `运行时实际调用 ⊆ manifest 声明 ⊆ principal 授予包络`。`auto` principal 的包络严格小于 `admin`。
   - **规则闭合**：进化器自身的工具调用、长任务、日志与限流全部走宿主标准 `ToolRegistry`、`ctx.jobs` 和全局策略，不写旁路逻辑。
   - **可逆 + 选择压力**：一切演进产物必须绑定微内核 Fiber 清理栈、落盘前快照、支持启动对账，并接受健康账本的自动回滚与零调用淘汰。

4. **演进物隔离存放与 v2 认知硬隔离（`ISOL-01`）**：核心源码 `src/`（含 `src/contracts.ts`、`src/ledger/**`、`src/engine/**`、`src/runtime/**`、`src/studio/**`）、`web/`、`public/` 永远只读；门禁（`src/plugins/evolver-pi/gate.ts`）从路径与 AST 双重拦截任何对上述核心目录的写入或绕过 `src/contracts.ts` 的深引，并禁止业务插件与自演进产物对 12 张核心认知/媒体表（`atoms`、`links`、`core_blocks`、`personas`、`persona_sessions`、`persona_evolutions`、`member_aliases`、`media_assets`、`turn_traces`、`proactive_config`、`proactive_feedback`、`effect_outbox`，对应 `gate.ts` 的 `CORE_COGNITIVE_TABLES`）执行任何原生 SQL。工具报错与 `data/self-evolve/signals.json` 必须与认知账本物理隔离，0 条写入 `atoms` / `links`。自演进候选和生效物只作用于 `data/self-evolve/` 与挂载层，绝不原地篡改内置核心。

5. **最小化修改、按 Phase 推进**：严格按第 7 节的 Phase 顺序实施，每个 Phase 完成并通过对应验收测试后，才能进入下一阶段。

---

## 2. 双轨演进模型与信任边界

系统拆分为**全自动内环（无审批）**与**原生受信外环（需审批）**两条轨道，避免把不可信生成物混入受信主进程。**命名对照**：本文中的 `Tier 1 / Tier 2 / Tier 3` 分别对应实施文档 [`SELF-EVOLUTION-IMPLEMENTATION.md`](./SELF-EVOLUTION-IMPLEMENTATION.md) 中的 `Tier A / Tier B / Tier C`。

| 轨道 / 层级 | 演进对象 | 运行时边界 | 是否允许全自动 | 典型场景 |
| --- | --- | --- | --- | --- |
| **内环 Tier 1（Tier A）：声明式 & 认知层** | 技能文档（SOP/Playbook）、路由/阈值 Patch、声明式工具（`prompt` / `http` / `template` / 原语 DAG） | 纯数据面；宿主解释器强制白名单与配额 | **✅ 可全自动**（默认影子建议，需基因组显式开启） | 调优工具描述、沉淀多步操作经验、新增受控 HTTP 查询/文本处理工具 |
| **内环 Tier 2（Tier B）：Worker + Wasm 沙箱** | 纯 JS/TS 工具逻辑（无 Node 内建 API） | **独立 `worker_threads` + QuickJS-Wasm** 独立线性内存 + 能力注入 + `terminate()`/内存/超时硬中断 | **⚠️ 条件自动**（当前保守基线 `principal: 'auto'` 默认拒绝 `wasm-tool`，需显式批准或单独放开基因组准入） | 需要正则/算法/数据清洗/状态机/多步聚合的复杂工具 |
| **外环 Tier 3（Tier C）：原生受信插件** | 完整宿主插件（Node API / 底层服务 / 复杂 WebUI） | 主进程受信环境（仍受 `ISOL-01` 约束，禁止写/直引核心目录或直查 12 张核心表） | **❌ 严禁自动** | 管理员显式 `/evolve`，或内环高频工具触发“晋升提案”经 `ctx.approval`（`allowed-once`）批准后迁移 |

```text
                         ┌───────────────────────────────────────────┐
                         │         基因组层（人类一次性配置）          │
                         │  能力包络 / 域名白名单 / 每日预算 / 暂停开关  │
                         └─────────────────────┬─────────────────────┘
                                               │ 约束全局
┌──────────────────────────────────────────────▼──────────────────────────────────────────────┐
│                                 Kenshio Cordis 风格微内核                                    │
│                                                                                             │
│  [只读自省层 ctx.introspect]    [唯一安装器 installCandidate]    [Fiber 副作用清理栈]         │
│                                                                                             │
│  ┌────────────────────────────────────────────────────────┐  ┌───────────────────────────┐  │
│  │                 全自动内环（principal: auto）            │  │    原生外环（admin）       │  │
│  │                                                        │  │                           │  │
│  │  Tier 1: Patch / Skill / Declarative Spec（宿主解释）   │  │  evolver-pi 原生写码      │  │
│  │  Tier 2: QuickJS-Wasm Sandbox Host（能力 RPC + Gas）   │  │  仅手动触发 / 晋升提案     │  │
│  │                                                        │  │  必须走 ctx.approval      │  │
│  │  闭环: Signal → Diagnose → Author → ReplayEval →       │  │                           │  │
│  │        Install(Witness) → HealthLedger → Retire        │  │                           │  │
│  └────────────────────────────────────────────────────────┘  └───────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 微内核底座增强（借鉴 Cordis / DSH 机制）

在构建进化闭环前，微内核必须补齐以下四项底座能力：

### 3.1 副作用清理栈（Scoped Disposer）

> **现状（v2.1.8）：未实现，规划预留。** 代码里没有 `EvolutionScope` / `src/evolution/scope.ts`。
> 当前实现是由 `evolver-pi` 的 `apply()` 用 cordis 的 `ctx.effect` 统一登记 disposer，
> 并在卸载/热重载时按注册顺序清理：typecheck worker、后台任务、声明式工具、Wasm 工具、
> triggers 覆写、自动 tick 定时器、WebUI 路由。原生插件的清理仍依赖 pluginManager 的
> 热重载/回滚，不是独立的 Scope 对象。

### 3.2 只读运行时自省（`ctx.introspect`）

> **现状（v2.1.8）：未实现，规划预留。** 全仓没有 `ctx.introspect`（`src/` 内 0 处引用），
> `src/contracts.ts` 也未声明该服务。当前等价能力由三处拼装：
> `pluginManager.list()`（插件状态）、`/evolve-status` + `GET /evolution-status`（工具/健康/预算聚合）、
> 内置 Agent 的 `read_file`/`grep_search`（源码级阅读）。因此诊断阶段仍可能读源码，
> Token 成本高于本设计预期。

原规划接口（未实现）：`listPlugins()` / `listTools()` / `listPatches()` / `getEnvelope(principal)`。

### 3.3 分层 Shadow 覆写（Overlay Patch）

- 所有自演进生成的配置修正、工具描述优化、路由策略均写入 `data/self-evolve/patches.json`，在运行时叠加于基础配置之上。
- 删除或回滚某条 Patch 后，系统无损恢复为原始内置行为。

### 3.4 唯一安装入口（`installCandidate`）

整合现有所有写入路径（`evolver-pi`、WebUI 工坊保存、远程更新、自演进闭环），并彻底修复已有 P1 缺陷：

1. **按 `pluginId` 加串行互斥锁**，禁止并发安装同一目标。
2. **修复目录插件路径拍平**：保留包内相对路径，禁止使用 `path.basename` 写平目录插件。
3. **UI 写入隔离**：`ui` 资源严格限定为目标插件自身路径，拒绝跨插件覆盖 `plugins/ui/*.html`。
4. **认知硬隔离（`ISOL-01`）与 principal 档位**：若为 `native` 且 `principal === 'auto'` 直接硬拒绝（`auto` 亦默认拒绝 `wasm-tool`，见 `paths.ts` 的 `validateIdentity`）；对原生插件强制过 `gate.ts` 静态扫描，拒绝写入或绕过 `src/contracts.ts` 导入 `src/{ledger,engine,runtime,studio}/**`，并拦截对 12 张核心认知/媒体表的原生 SQL 访问。
   **能力三向子集校验（`manifest.capabilities ⊆ envelope`）尚未实现**：`src/evolution/contracts.ts` 只有 `capabilities?: string[]` 字段，全仓没有任何子集比较代码；能力边界目前完全由 Tier A 解释器与 Tier B 沙箱的**运行时注入**决定（未声明的能力根本不存在对应绑定）。
5. **原子落盘 + 安装见证 + 启动对账**：
   - 安装流程：`snapshot → 写入临时目录 → 校验哈希 → atomic rename → Scope 热挂载 → 见证校验（区分 applied / restart-required / failed）`。
   - **启动对账（Startup Reconciliation）**：Bot 每次启动时，比对 `data/self-evolve/registry.json` 与磁盘文件，自动清理残留的 `.install-tmp`、孤儿文件或上次崩溃未完成回滚的半成品。

---

## 4. 核心数据模型与 TypeScript 契约

建议新增 `src/evolution/contracts.ts`，并按兼容新增方式接入主 `src/contracts.ts`：

```ts
export type Principal = 'auto' | 'admin';

export type ArtifactKind =
  | 'patch'        // Tier 1: 路由/阈值/工具描述/Prompt 覆写
  | 'skill'        // Tier 1: 可执行 SOP / Playbook 技能文档
  | 'declarative'  // Tier 1: prompt / http / template / 原语 DAG 工具
  | 'wasm-tool'    // Tier 2: QuickJS-Wasm 沙箱 JS/TS 工具
  | 'native';      // Tier 3: 原生受信插件（auto principal 永不允许自动安装）

export type Capability =
  | 'tool:register'
  | 'patch:prompt'
  | 'patch:route'
  | 'skill:register'
  | 'http:allowlist'   // 仅允许访问基因组层配置的域名白名单
  | 'kv:plugin-scoped' // 仅允许读写当前插件命名空间下的 KV
  | 'llm:summarize'    // 受预算限制的轻量文本生成
  | 'native:full';     // 仅 admin principal 拥有

export interface ArtifactManifest {
  id: string;                  // 统一命名空间，如 evo-<slug> 或 ext-<slug>
  version: string;             // semver
  kind: ArtifactKind;
  minCoreVersion: number;
  entry: string;               // 如 spec.json / skill.md / bundle.js / index.ts
  capabilities: Capability[];
  allowedDomains?: string[];   // 必须为全局 httpAllowlist 的子集
  parentVersion?: string;      // 谱系追踪：父代版本
  lineage?: {
    signalIds: string[];
    candidateId: string;
    reason: string;
    model: string;
  };
}

export interface SignalRecord {
  id: string;
  source: 'tool_error' | 'capability_gap' | 'user_retry' | 'group_heat';
  fingerprint: string;         // 归一化去重键
  weight: number;              // 内部失败权重 > 群聊热度权重
  count: number;
  firstAt: number;
  lastAt: number;
  /** 脱敏后的回归样本，用于安装前 Replay Eval */
  replayFixtures: Array<{
    inputSummary: string;
    toolArgs?: Record<string, unknown>;
    failureReason: string;
  }>;
  status: 'open' | 'diagnosing' | 'resolved' | 'cooldown' | 'ignored';
}

export interface HealthRecord {
  artifactId: string;
  version: string;
  kind: ArtifactKind;
  installedAt: number;
  calls: number;
  errors: number;
  consecutiveErrors: number;
  userRetries: number;
  lastUsedAt: number;
  status: 'active' | 'degraded' | 'retired' | 'rolled_back';
  retireReason?: string;
}

export interface InstallResult {
  status: 'applied' | 'restart-required' | 'failed';
  artifactId: string;
  version: string;
  snapshotId?: string;
  witnessPassed: boolean;
  error?: string;
}
```

### 4.1 声明式工具规格（Tier 1 `declarative`）

由宿主内置解释器直接执行，无任意代码求值：

- `kind: 'prompt'`：受模板参数校验与输出 Schema 约束的提示词工具。
- `kind: 'http'`：仅支持预声明的 HTTP Method、URL 模板（域名必须在 `manifest.allowedDomains ⊆ globalAllowlist` 内）、超时上限（默认 ≤10s）、响应体体积上限（默认 ≤256KB）、密钥占位符由宿主侧注入且禁止回显给模型。
- `kind: 'pipeline'`（可选扩展）：有限步（≤8 步）无环原语编排，支持从已有工具输出中通过 JSONPath / 模板抽取字段后传给下一步。

### 4.2 QuickJS-Wasm 沙箱宿主契约（Tier 2 `wasm-tool`）

使用 `quickjs-emscripten@0.32.0`（纯 Wasm）在每次调用独立的 `worker_threads` Worker 中加载纯 JS 逻辑（主进程通过 `worker.terminate()` 实现事件循环零冻结硬中断，禁用任何 Node/第三方原生依赖）：

- **零环境暴露**：沙箱内无 `fs`、`process`、`Buffer`、`child_process`、`Worker`、`eval` 宿主引用。
- **能力注入（Object-Capability）**：宿主根据 `manifest.capabilities` 动态决定向沙箱全局对象挂载哪些受控 Host API：
  - 声明了 `http:allowlist` → 注入受双层域名白名单、超时、大小、无凭据隔离控制的 `host.fetch()`。
  - 声明了 `kv:plugin-scoped` → 注入单次调用内存隔离且带容量上限的 `host.kv.get/set()`。
  - 未声明的能力在沙箱内**根本不存在对应绑定**，天然保证 `实际使用 ⊆ manifest 声明`。
- **硬资源限制**：
  - 内存上限：例如 `16 MB`（`runtime.setMemoryLimit`）+ Worker V8 堆 `resourceLimits`。
  - 执行步数 / 超时中断：通过 `setInterruptHandler` 与父进程 `worker.terminate()` 强制单次调用 ≤ `3000 ms`（防 CPU 死循环阻塞主事件循环）。
  - 最大堆栈深度与最大输出字节数（默认 ≤64KB）限制。

---

## 5. 自洽闭环状态机（6 阶段）

```text
Signal（信号账本）
  → Diagnose（语义去重 + 优先修补现有 + 冷却与预算检查）
  → Author（异步 ctx.jobs 生成到 staging）
  → Verify（契约/三向子集/沙箱静态检查/失败轨迹 Replay Eval）
  → Install（唯一入口 installCandidate：snapshot → atomic → mount → live witness）
  → Telemetry & Selection（健康账本监控 → 异常自动回滚 / 长期零用自动退役）
```

### 阶段 1：信号采集（Signal Ledger）

- **主信号（高权重）**：工具调用连续报错、Agent 明确回报能力缺失、用户针对同一意图连续纠错/重试。
- **辅信号（低权重）**：群聊 opt-in 热度仅作为优先级加权因子，**不单独作为触发演进的充分条件**（防止群聊刷热度与提示注入）。
- 每次记录信号时，同步摘录最多 3 条**脱敏后的失败现场**存入 `replayFixtures`。

### 阶段 2：诊断与生态位控制（Diagnose）

- **聚合与冷却**：按 `fingerprint` 聚合；同一问题失败后进入指数退避冷却（如 1d → 3d → 7d），避免反复消耗 Token 死循环。
- **反膨胀铁律（优先升级/修补，禁止盲目新建）**：先通过 `ctx.introspect.listTools()` 做语义匹配；若已有相近能力，强制生成针对该能力的 `patch` 或小版本升级，而非新建碎片工具。
- **生态位预算（Capacity Cap）**：基因组层配置活跃自演进产物上限（如最多 30 个）。达到上限时，必须由健康账本先退役适应度最低的旧产物，才允许新产物立项。

### 阶段 3：异步生成（Authoring）

- 全部通过 `ctx.jobs` 异步执行（禁止阻塞聊天工具），单次任务带 `maxTurns`、Token 预算和超时取消。
- 路由策略：**能用 Tier 1（Patch / Skill / Declarative）解决的，绝不升级到 Tier 2（QuickJS-Wasm）**；明确超出 Tier 2 能力边界的需求，只产出 `native` 类型的**晋升提案**等待人工处理，不进入自动安装。
- 所有产物仅写入 `data/self-evolve/candidates/<candidateId>/`，不碰 live 目录。

### 阶段 4：多层验证与回放评测（Verify）

对于 Tier 1 / Tier 2 产物，不再依赖“只看 3 秒不崩”的弱验证，统一执行四级强验证（Tier 3 原生热挂载继续保留 3 秒初始启动崩溃防护，并由健康账本接棒长期监控）：

1. **结构与契约校验**：`manifest.json` 字段合法性、大小限制、无路径穿越。
2. **域名与能力边界**：`allowedDomains ⊆ globalAllowlist` **已实装**（Tier A 解释器与 Tier B 沙箱双层校验）；`manifest.capabilities ⊆ envelope(principal)` **未实现**（见 §3.4 第 4 条）。
3. **编译与隔离冒烟**：
   - Tier 1：解析器校验 Schema、模板变量与白名单。
   - Tier 2：剥离类型并打包为纯 JS，在临时 QuickJS-Wasm 实例中加载，校验导出函数签名，确认无非法全局依赖。
4. **失败轨迹回放（Replay Eval）——半成品**：Tier A 支持 `fixtures` 静态回放（`evo_author` 的 `fixtures` 参数，≤3 条）；Tier B 支持 worker 沙箱冒烟。**没有** `SignalRecord.replayFixtures` 字段，也没有"历史正向用例防回归"。
   另有一个**默认关闭**的离线 A/B 门禁 `src/evolution/candidate-gate.ts`：只有人工放入 `data/self-evolve/eval-gate.json` 后才对 auto-apply 生效（无记录即拒绝，fail-closed）；它是外部脚本写账本，不属于本闭环自动流程。

### 阶段 5：统一安装与见证（Install & Witness）

调用唯一的 `installCandidate({ candidate, principal, reason, ... })`（实际签名见 `src/evolution/installer.ts`）：

- **快照**：原生/UI 走 pluginManager 快照（`data/plugin-history/<id>/<ts>`）；UI 原文另存 `data/self-evolve/snapshots/<artifactId>/<ts>.json`（**注意：不是 `<id>/<version>/`**，v2.1.8 起每个产物保留最新 10 份，旧的自动清理）。
- **原子落盘**：原生插件写 `plugins/<id>/index.ts`（目录插件保留层级）；声明式写 `data/self-evolve/declarative/<id>.json`；Wasm 写 `data/self-evolve/wasm/<id>.json`。**没有** `data/self-evolve/live/` 目录。
- **挂载**：调用 `pluginManager.reload()` / `setEnabled(true)` 热挂载，**不是**独立的 `EvolutionScope`。
- **安装见证（Witness）**：`pluginManager.list()` 中该入口必须 `enabled && running`；随后进入观察窗口（原生默认 `canaryMs=3000ms`），期间监听进程级 `uncaughtException`/`unhandledRejection` 与 `AbortSignal`。任一步失败走 `restoreAfterFailure`（还原 UI → 回滚插件或删除新文件 → 写 failed 谱系）。

### 阶段 6：健康账本、谱系与选择压力（Monitor & Selection）

- **实时遥测（部分实装）**：工具级 `calls/errors/timeout/denied` 由流水线写入 `signals.json`（7 天 / 100 指纹上限），驱动自动作者；**没有**按产物维度的 `userRetries`、也不是"拦截器"。
- **自动回滚（已实装，但触发条件不同）**：健康巡检（默认 60s）只在**插件加载失败**时累计 `consecutiveFailures`，达到 `failureThreshold`（默认 **2**）且 `autoRollback && 有快照` 时调用 `rollbackInstalled()` 切回上一版本，并写 `lineage.jsonl`。**运行期调用错误率（如 40%）目前不参与自动回滚**，与本节原设计不同。
- **自动退役（未实现执行器）**：`computeRetirementSuggestions()` 会算出"安装满 14 天且窗口内零调用"的建议，但 `retirement.autoRetire` 默认 `false` 且**没有任何自动执行代码**——退役必须管理员 `/evolve-retire action=retire`。
- **全局熔断与 Kill Switch（已实装，阈值不同）**：`autonomy` 灰度档在近 7 天自动应用失败率 > `maxFailureRate`（默认 0.5，样本 ≥4）或自动回滚次数达阈值时写 `autonomy-state.json` 暂停 24h；`killSwitch` 仍由 `config.json` 人工设置。v2.1.8 增加 WebUI 一键暂停/恢复（只翻转 `autonomy.enabled`）。

---

## 6. 目录布局与模块划分

按高内聚、低 Token 耦合原则拆分，单个模块保持小体积，便于 Coding Agent 增量开发：

> **现状（v2.1.8）：以下 `envelope.ts` / `introspect.ts` / `scope.ts` / `declarative/` / `sandbox/` / `loop/` 均不存在。**
> 实际实现是扁平模块（无子目录）：

```text
src/evolution/            # 21 个文件，扁平结构
├── contracts.ts          # 全部类型定义
├── paths.ts              # 候选路径校验、大小上限、UI 占用表
├── installer.ts          # 唯一入口 installCandidate（native / declarative / wasm-tool 三分支）
├── runtime.ts            # artifactId 锁、挂载、Witness、观察窗口、失败恢复
├── reconcile.ts          # 启动对账 + rollbackInstalled（registry/lineage 入账）
├── registry.ts           # registry / lineage / 安装快照（含 1000 行轮转与快照保留）
├── fs-safe.ts            # 原子写与安全读
├── lock.ts               # 跨进程文件锁
├── declarative.ts        # Tier A 解释器（无子目录）
├── wasm.ts + wasm-worker.ts  # Tier B QuickJS-Wasm（无 sandbox/ 子目录）
├── signals.ts            # 工具结果信号账本
├── suggestions.ts        # 影子建议账本
├── health.ts + monitor.ts    # 健康账本、巡检、killSwitch
├── autonomy.ts           # 灰度自动应用 / 熔断 / 自动作者状态
├── budget.ts + usage.ts  # 每日预算与调用统计
├── patches.ts            # 分层 Patch
├── candidate-gate.ts     # 可选离线 A/B 门禁
└── index.ts              # barrel

data/self-evolve/
├── config.json           # 基因组层配置（预算、maxArtifacts、killSwitch、autonomy）
├── registry.json         # 已安装产物清单（启动对账真相源）
├── patches.json          # 分层覆写 Patch
├── signals.json          # 工具信号账本（100 指纹 / 7 天）
├── suggestions.json      # 影子建议（100 条 / 30 天）
├── health.json           # 健康账本
├── budget.json           # 每日 token / 安装预算
├── usage.json            # 调用统计（30 天）
├── auto-apply.json / auto-author.json / autonomy-state.json
├── lineage.jsonl         # 谱系审计（追加；超 1000 行原子裁剪）
├── candidates/declarative/<id>.json  # Author 影子候选
├── declarative/<id>.json # Tier A 生效 spec
├── wasm/<id>.json        # Tier B 生效 spec
└── snapshots/<artifactId>/<ts>.json  # UI 原文快照（每产物保留 10 份）
```

---

## 7. 分阶段实施计划（直接作为 AI 推进指令）

将本文档交给 Coding Agent 时，按以下 4 个 Phase 逐段派发任务，**每完成一个 Phase 必须跑通该阶段验收测试后再推进下一阶段**。

### Phase 0：止血与统一安装底座（预计 1–2 天）

**任务清单**：

1. 新建 `src/evolution/contracts.ts`、`installer.ts`、`paths.ts`、`registry.ts`、`runtime.ts`、`reconcile.ts`（**实际落地为这 6 个扁平模块**；`envelope.ts` / `scope.ts` / `introspect.ts` 始终未实现）。
2. 在 `installer.ts` 实现 `installCandidate()`（带 pluginId 互斥锁、目录插件相对路径保留、跨插件 UI 写入拦截、快照、原子写、Witness 校验、启动对账）。
3. 改造现有三条写入路径（`evolver-pi`、WebUI 保存、更新逻辑）全部改调 `installCandidate()`；同步修复 `gate.ts` 目录拍平 Bug、`evolver-pi` sdk 分支绕过审批 Bug、`agent-tools.ts` 跨插件写 UI Bug，并将 `evolver-pi` 改造为走 `ctx.jobs` 异步运行。
4. 确保 `principal: 'auto'` 试图安装 `kind: 'native'` 时在 `installer.ts` 层硬拒绝。

**验收标准（DoD）**：

- 目录形态插件（`ext-demo/index.ts`）端到端安装后仍保留目录结构，不再拍平到 `plugins/index.ts`。
- 跨插件写 `plugins/ui/other.html` 被单测阻断。
- 模拟安装中途崩溃重启，启动对账能自动清理 `.install-tmp` 并恢复一致状态。
- 现有测试与 `npm run check` 全绿。

### Phase 1：闭环骨架 + Tier 1 声明式与认知层演进（预计 3–4 天）

**任务清单**：

1. 实现 `loop/signals.ts`、`diagnose.ts`、`health.ts`（信号收集、去重冷却、健康监控、自动回滚、零调用退役、谱系记录）。
2. 实现 `declarative/interpreter.ts`（支持 `prompt`、`http` 受白名单/超时/体积约束的解释执行）与 `patches.json` 分层覆写、Skill 挂载。
3. 实现 `loop/author.ts`（走 `ctx.jobs`，通过 `ctx.introspect` 感知现状）与 `loop/verifier.ts`（含 `replayFixtures` 回放验证）。
4. 彻底移除 Tier 1/2 对 3 秒金丝雀的依赖，改用 `verifier` + `installCandidate` Witness + `health` 连续报错回滚（Tier 3 原生热挂载保留初始崩溃守护）。

**验收标准（DoD）**：

- 注入一条“缺少某白名单域名 API 查询工具”的失败信号 → 闭环自动诊断、异步生成 Tier 1 `http` 规格、通过 Replay Eval、无审批自动挂载生效。**现状：部分实现**——自动作者只允许 `template` 类声明式与 `tool-triggers` 补丁（`http`/`prompt`/`system` 步骤在自动档被硬拒），且没有 Replay Eval。
- 尝试生成访问非白名单域名的 `http` 工具 → 在 Verifier 和 Interpreter 双层拦截拒绝。**现状：已实现**（`declarative.ts` + `wasm.ts` 双层域名白名单）。
- 模拟新装工具连续报错 3 次 → 自动回滚并记录谱系，触发冷却不再死循环重建。**现状：未实现**——自动回滚的触发条件是"插件加载失败连续 N 次"（N=2），不是工具调用报错；调用侧只有信号账本与自动作者冷却。
- 模拟超过 14 天零调用 → 巡检任务自动卸载并清理 Fiber 副作用。**现状：未实现**——只产出退役建议，`autoRetire` 默认 false 且无执行器。

### Phase 2：Tier 2 QuickJS-Wasm 沙箱运行时（预计 3–4 天）

**任务清单**：

1. 集成 `quickjs-emscripten`，实现 `sandbox/host.ts` 与 `sandbox/capabilities.ts`。
2. 强制接入内存上限、`setInterruptHandler` 超时硬中断、受控 `host.fetch`（白名单 + 密钥隔离）和 `host.kv`（命名空间隔离）。
3. 扩展 `author.ts` 与 `verifier.ts` 支持生成、编译、沙箱冒烟及回放评测 `kind: 'wasm-tool'`。

**验收标准（DoD）**：

- 对抗测试 1（逃逸）：Wasm 工具尝试访问 `process.env`、`require('fs')`、`data/` 密钥或发起未授权网络请求 → 全部硬失败。**现状：已实现**（QuickJS 内部无宿主全局；`host.fetch` 双层域名白名单、无凭据、不跟随跳转）。
- 对抗测试 2（资源耗尽）：Wasm 工具包含 `while(true){}` 死循环或分配超大数组 → 在超时/内存阈值内被干净中断，主进程事件循环无卡死、内存无泄漏。**现状：已实现**，并在 v2.1.8 追加**并发准入上限 2**（超限立即返回繁忙提示，防止 2GB 容器被多个 V8 worker 撑爆）。
- 功能测试：自动生成一个带数据清洗与多步解析逻辑的 Wasm 工具，通过 Replay Eval 并无审批热挂载运行，卸载后无残留。**现状：半成品**——生成走 `evo_author kind=wasm` + fixtures 沙箱冒烟，但 `principal='auto'` 默认**硬拒绝** `wasm-tool`，必须管理员显式安装。

### Phase 3：原生晋升通道与可观测治理（预计 2 天）

**任务清单**：

1. 当诊断阶段判定需求超出 Tier 1/2 能力包络，或某 Tier 2 工具达到高调用阈值时，生成 `native` 晋升提案（附带历史健康指标与谱系），通过 `ctx.approval` 推送管理员决策。
2. 接入管理指令（`/evolve status | pause | resume | retire <id> | rollback <id> | lineage <id>`）与 WebUI 自演进监控页（展示预算余量、信号队列、健康榜单、谱系树与一键暂停）。

**验收标准（DoD）**：

- 晋升提案在未获管理员批准前绝不会落盘到 live `plugins/`；批准后仍走完整 `installCandidate`。**现状：未实现晋升提案机制**。等价保障由另一条路径提供：原生演进只在管理员显式 `/evolve` 时发生，且在落盘前仍要过静态门禁 + `tsc` + 风险审批（v2.1.8 起"调用方直传源码"也强制审批）。
- 触发全局 `pause` 后，所有自动诊断、生成与安装立即静默停止，不影响现有已安装工具运行。**现状：已实现**（`config.json` 的 `enabled` / `killSwitch` / `autonomy.enabled`；v2.1.8 起 WebUI 可一键暂停/恢复）。

> **管理指令现状**：实际可用的是 `/evolve`、`/rollback`、`/evolve-status`、`/evolve-signals`、`/evolve-patch`、`/evolve-declarative`、`/evolve-wasm`、`/evolve-author`、`/evolve-suggest`、`/evolve-review`、`/evolve-retire`、`/evolve-auto`。
> **`pause` / `resume` / `lineage` 三个斜杠指令从未实现**；暂停/恢复改由 WebUI `POST /autonomy/toggle` 提供（v2.1.8），谱系查看由 `/evolve-status` 与监控页的"最近动作"承担。

---

## 8. 实现状态总览（v2.1.8 对账）

> 下表是本文档的**唯一状态口径**：任何"已实装"都必须能在代码里指到实现位置；
> 标"未实现"的条目请勿在其它文档里写成已完成。

| 机制 | 状态 | 代码位置 / 说明 |
| --- | --- | --- |
| 唯一安装器 `installCandidate`（快照/原子写/见证/对账） | 已实装 | `src/evolution/installer.ts`、`runtime.ts`、`reconcile.ts` |
| 目录插件路径保留、跨插件 UI 占用拦截、`auto` 硬拒 native/wasm | 已实装 | `src/evolution/paths.ts` |
| 启动对账（清理安装残留、标记 missing） | 已实装 | `src/evolution/reconcile.ts` `reconcileStartup()` |
| Tier A 声明式解释器（prompt/http/template + 白名单/超时/体积） | 已实装 | `src/evolution/declarative.ts` |
| Tier B QuickJS-Wasm（worker + 内存/超时/输出上限 + host.fetch/kv） | 已实装 | `src/evolution/wasm.ts`、`wasm-worker.ts` |
| Wasm 并发准入（默认 2） | 已实装（v2.1.8） | `MAX_CONCURRENT_WASM_EXECUTIONS` |
| 信号账本 / 建议账本 / 预算 / 调用统计 | 已实装 | `signals.ts`、`suggestions.ts`、`budget.ts`、`usage.ts` |
| 健康巡检 + 加载失败自动回滚/隔离 | 已实装 | `health.ts`、`monitor.ts` |
| 灰度自动应用 + 熔断 + 自动作者 | 已实装 | `autonomy.ts` + `evolver-pi/index.ts` |
| 风险审批（6 类特征 + 直传源码 + 动态写路径） | 已实装（v2.1.8 扩面） | `risk.ts` + `gate.ts` `scanDynamicWriteRisks()` |
| 静态门禁（AST 动态执行硬阻断、核心目录/核心表） | 已实装（v2.1.8 加固） | `gate.ts` |
| `tsc` 类型检查（worker 单飞 + 超时降级） | 已实装 | `typecheck-async.ts` |
| 谱系有界轮转（1000 行）+ 读取缓存 | 已实装（v2.1.8） | `registry.ts` |
| 快照保留（每产物 10 份） | 已实装（v2.1.8） | `registry.ts` / `plugin-utils.ts` |
| WebUI 最小运维闭环（暂停/中止/审批/回滚/跳转） | 已实装（v2.1.8） | `plugins/ui/evolution.html` + `routes.ts` |
| `ctx.introspect`（listPlugins/listTools/listPatches/getEnvelope） | **未实现，规划预留** | 无 `src/evolution/introspect.ts`，`src/` 内 0 引用 |
| `EvolutionScope`（Fiber 绑定 + 逆序 dispose） | **未实现，规划预留** | 用 `ctx.effect` + 注册表手工清理替代 |
| 能力三向子集 `capabilities ⊆ envelope` | **未实现，规划预留** | `contracts.ts` 仅保留 `capabilities?` 字段 |
| 运行期调用错误率自动回滚（40%/3 次） | **未实现** | 自动回滚只看插件加载失败（阈值 2） |
| 14 天零调用自动退役执行器 | **未实现**（只有建议） | `computeRetirementSuggestions()`，`autoRetire` 默认 false |
| 10 分钟 / 前 50 次调用 watch 窗口 | **未实现** | 原生金丝雀 `canaryMs` 默认 3000ms |
| `replayFixtures` 失败轨迹回放 | **未实现**（Tier A/B 只有静态 fixtures 冒烟） | — |
| `/evolve pause｜resume｜lineage` 斜杠指令 | **未实现** | 暂停/恢复走 WebUI `POST /autonomy/toggle` |
| native 晋升提案（Tier B → Tier C） | **未实现** | — |
| 生态位预算 `budget.maxArtifacts` | 已实装（v2.1.8） | `evolver-pi/index.ts` `checkArtifactCapacity()` |
