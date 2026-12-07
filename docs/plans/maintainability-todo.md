# 可维护性演进 TODO（按需推进清单）

> **使用原则**：本项目当前工程门禁已较完善（`npm run check` 12 项全绿），**无需为了本清单专门停下业务做集中大重构**。  
> 每项都标明了**触发时机、范围边界与验收标准**；日常排期或改到对应模块时顺手勾选推进即可。每次改动交付均以 `npm run check` 通过为准。
>
> **基线日期**：2026-12-07

---

## 一、随时可单拆的小收口（1–2 小时，低风险）

- [ ] **收口 `src/shared/` 并消除 Dockerfile 逐文件拷贝**
  - **触发时机**：下次新增前后端共享常量/校验函数或调整 `Dockerfile` 时。
  - **现状**：`Dockerfile` 的 `web` 构建阶段除了 `COPY src/shared ./src/shared`，仍保留 3 条零散单文件拷贝（`src/engine/wake-prefix.ts`、`src/ledger/scope-key.ts`、`src/plugin-config-number.ts`）；`web/src/types.ts` 中仍有若干类型与后端手工双写。
  - **做法与边界**：
    1. 将上述 3 个纯逻辑文件迁入 `src/shared/`（原路径可按需保留薄 re-export 或全仓替换），`Dockerfile` 仅保留 `COPY src/shared ./src/shared`。
    2. 逐个核对后再共享 DTO：仅共享前后端语义完全一致的类型（如 `ModelCallParams`、`ModelSlotValue`、`SchemaField`、`PluginConfigSchema`、`PublicSystemSettings`）；**严禁**将含敏感字段的服务端内部类型（如包含 `webuiPasswordHash` 的内部 `SystemSettings`）直接暴露给前端。
  - **验收**：`npm run check` 通过；如涉及 `Dockerfile`，需验证 `web` 阶段构建通过。

- [ ] **清理 `package.json` 生产依赖中的纯前端包**
  - **触发时机**：下次调整依赖或优化 Docker 镜像体积时。
  - **现状**：`dependencies` 中包含纯浏览器 UI 包 `@xyflow/react`、`cmdk`、`react-force-graph-2d`、`sonner`，导致 `Dockerfile` 的 `prod-deps`（`npm ci --omit=dev`）把它们带进运行时镜像；`sharp` 在仓内无直接导入，但需确认 `@huggingface/transformers` 在生产镜像内是否隐式依赖。
  - **做法与边界**：将 4 个纯前端包移至 `devDependencies`；`sharp` 需在 Docker 镜像实测向量/多模态链路后再决定是否移除或加注释说明，切勿仅凭静态搜索盲删。
  - **验收**：`npm run check` 通过，且 Docker `slim` 镜像构建与冒烟通过。

- [ ] **只读摸底两条高价值 ESLint 规则**
  - **触发时机**：想进一步收紧异步与前端 Hook 缺陷拦截时。
  - **目标规则**：
    1. `eslint-plugin-react-hooks`（针对高 `useState`/`useEffect` 密度的 Studio 页面）；
    2. type-aware `@typescript-eslint/no-floating-promises`（`eslint.config.mjs` 中预留待办）。
  - **做法**：先做只读扫描统计真实存量与耗时，再决定直接清零或通过 `scripts/check-lint-budget.mjs` 走 ratchet 基线，避免一次性引入大量噪音。

- [ ] **扩展 `scripts/check-api-wiring.mjs` 覆盖范围**
  - **触发时机**：下次增改控制台 HTTP 接口时。
  - **现状**：目前仅检查 `/api/cognitive/*` 与 `/api/media/*`，未覆盖 `/api/auth`、`/api/system`、`/api/plugins`、`/api/configs` 等控制台路由。
  - **验收**：扩展扫描并保证 `zombie === 0`，`npm run check` 通过。

---

## 二、按需顺手拆解（下次改到对应模块时再动手）

> 原则：**不按行数排一轮重构**。改某个文件时，顺手把本次涉及、且具备清晰输入输出和现有测试覆盖的一个职责抽出来。

- [ ] **按状态机节点边界逐步拆薄 `src/engine/turn-runner.ts` 的 `runTurn`（约 837 行）**
  - **参考卡片**：[`../subsystems/runtime-turns.md`](../subsystems/runtime-turns.md)
  - **做法**：优先沿 `enterNode(...)` 的自然边界（如 `wake_or_pulse_gate`、`compile_working_memory`、`slash_bypass_or_reason_loop`、`decorate_effects` / `atomic_commit`）抽取“显式入参 → 阶段结果”的独立函数；将 `turnPersonaContexts` / `turnToolCeilings` 等生命周期登记与 `finally` 清理保留在顶层编排处。
  - **验收**：`tests/engine/turn-runner.test.ts`、`tests/engine/live-turn.test.ts` 与 `npm run check` 全绿。

- [ ] **按 `web/src/views/models/` 范式逐步拆薄前端超大视图**
  - **参考范式**：`web/src/views/models/`（状态管理 `useModelsEditor.ts` + 子面板 + `api.ts` + `format.ts`）。
  - **重点观察名单**（按当前行数与 Hook 密度排序）：
    - `web/src/views/cognitive/SpaceLens.tsx`（~2,221 行，36 `useState` / 12 `useEffect`）
    - `web/src/views/WebChatView.tsx`（~2,049 行，31 `useState` / 8 `useEffect`）
    - `web/src/App.tsx`（~1,904 行，25 `useState` / 14 `useEffect`）
    - `web/src/views/cognitive/ProactiveConfigCard.tsx`（~1,611 行）
    - `web/src/views/MediaVaultView.tsx`（~1,539 行，34 `useState` / 10 `useEffect`）
    - `web/src/views/ConfigsAndLogsView.tsx`（~1,527 行）
    - `web/src/views/ConfigCenterView.tsx`（~1,453 行）
  - **验收**：拆出后保证 `check-dead-wiring.mjs` 0 孤儿组件、`npm run check` 全绿。

- [ ] **按职责拆薄后端与业务插件超长单文件**
  - **核心模块**：`src/runtime/media-vault.ts`（~1,612 行）、`src/engine/proactive/scheduler.ts`（~1,148 行）、`src/ledger/distiller.ts`（~1,070 行）。
  - **业务插件**（目录形态可直接拆子模块，保持 `#kenshio/sdk` 边界）：`plugins/ext-knowledge-base.ts`（~1,613 行）、`plugins/ext-maintenance.ts`（~1,558 行）、`plugins/ext-webchat/index.ts`（~1,426 行）、`plugins/ext-cron/index.ts`（~1,346 行）。

- [ ] **拆分巨型测试文件并沉淀强类型测试构造器**
  - **重点观察名单**：`tests/webui.test.ts`（~4,232 行）、`tests/llm-router.test.ts`（~2,089 行）、`tests/llm-protocols.test.ts`（~1,893 行）。
  - **做法**：按路由或子域拆分为多文件，同时为高频 mock 对象补强类型 fixture builder，逐步降低测试中 `any` 与 `as unknown as` 的数量。

---

## 三、架构深度整理（需先做小设计再动）

- [ ] **解除 `src/ledger/` 两条运行时循环依赖**
  - **现状**：
    1. `src/ledger/personas.ts` ↔ `src/ledger/supersede.ts`（互引 `validatePersonaSelfMemoryContent` 与 `extractClaimAnchors`）；
    2. `src/ledger/personas.ts` ↔ `src/ledger/service.ts`（`createCognitiveLedger` 创建 `createPersonaStore`，而 `createPersonaStore` 内部又按需调用 `createCognitiveLedger(db)`）。
  - **做法**：
    1. 先将纯校验与锚点提取函数抽至无依赖叶模块，切断 `personas ↔ supersede`；
    2. 梳理 `createPersonaStore` 实际依赖的账本操作集合，改为通过参数/接口注入，而非内部再实例化 `CognitiveLedger`；同时核对直接调用 `createPersonaStore(db)` 的外部入口与测试。
  - **验收**：`src/ledger/` 0 运行时值循环依赖，账本及记忆相关测试与 `npm run check` 全绿。

- [ ] **降低 `src/contracts.ts` 中心扇入（当前 ~154 个文件直接依赖）**
  - **做法**：`src/` 内核子系统新代码优先直连各自子域契约（`src/ledger/contracts.ts`、`src/engine/contracts.ts`、`src/runtime/*-contracts.ts`），逐步将 `src/contracts.ts` 收敛为面向 `#kenshio/sdk` 的对外聚合出口。

- [ ] **收敛静默空 `catch` 块（当前约 120+ 处）**
  - **做法**：改到对应模块时，将“预期可忽略的清理异常”统一注明原因或封装 helper，将其余持久化、网络、流式链路上的空 `catch` 改为记录 `debug`/`warn` 日志（重点关注 `plugins/ext-webchat/index.ts`、`src/plugins/storage-sqlite/index.ts`、`plugins/ext-maintenance.ts`、`src/runtime/media-vault.ts`）。

- [ ] **核心目录真实行覆盖率底线 & 历史变更文档归档**
  - **覆盖率**：`@vitest/coverage-v8` 与 `vitest.config.ts` 已就绪，后续可为 `src/ledger/`、`src/engine/` 增设真实覆盖率阈值，补强 `scripts/check-test-coverage.mjs` 的结构覆盖检查。
  - **文档整理**：将 `docs/changes/` 中已完结的历史评审文档按阶段归档至 `docs/archive/`，减少人与 AI 误读过期设计上下文。

---

## 已完成基线（2026-12-07）

- [x] 本地与 CI 统一交付检查入口（`scripts/check.mjs` + `.github/workflows/ci.yml`，12 项检查同源、分步打印耗时与失败原因）
- [x] `web/src` 18 条存量 ESLint 清零并纳入 `npm run lint`、`scripts/check-lint-budget.mjs` 与 `eslint.config.mjs` 自定义规则块（基线为 0）
- [x] `docs-site` 类型检查接入 `npm run check`
- [x] 模型角色统一定义于 `src/shared/model-roles.ts`（前后端与 `check-dead-wiring.mjs` 单一信源，`Dockerfile` 同步 `COPY src/shared`）
- [x] Studio 5 处 `/api/cognitive/scopes` 调用统一收口至 `web/src/lib/studio-api.ts` 的 `fetchScopes()`
