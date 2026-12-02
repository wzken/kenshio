# Phase 0：前置大瘦身（先减负，再动刀）

> **为什么必须放在 Phase 1 之前？**
> 1. **避免白干**：若先做 Phase 1 再瘦身，Agent 会白白花时间去修 `static-gate.ts`、`plugin-installer/`、`github-updater.ts`、`archive-extract.ts`、`typecheck-async.ts` 里即将被删除的 3,300 行代码。
> 2. **立即消灭一整类安全面**：砍掉在线拉取 GitHub 第三方插件安装器与存在 6 种绕过的 AST 静态门禁，Day 1 直接关闭 4 个 P0/P1 供应链与并发漏洞。
> 3. **加速全仓交付**：清掉 `.audit/`、`preview-server.mjs`、构建产物入库与死代码后，下游 Agent 阅读噪音骤减、`npm run check` 明显提速。
>
> **保护红线**：**明确保留 `web/src/views/cognitive/SpaceLens.tsx`（`react-force-graph-2d` 图文记忆星图）**，任何阶段禁止删除或降级。  
> **并行策略**：P0.1、P0.2、P0.3 可 3 路并行；完成后统一跑一次 `npm run check` 进入 Phase 1。

---

## P0.1 仓库死资产、历史遗留与构建产物清场（~2,300 行 + ~4 MB）

### 1. 清理目标清单
1. **删除 `.audit/` 目录**（63 文件 / 0.91 MB）：历史阶段审计脚本与报告，生产与测试零引用。
2. **删除 `preview-server.mjs`**（1,067 行）及 `package.json` 中的 `"preview": "node preview-server.mjs"` 脚本：离线手写假后端，与真实 `webui` 严重漂移。
3. **删除 `docs/archive/migrate-v1-to-v2.mjs`**（1,068 行）：已完成的 v1→v2 迁移脚本。
4. **删除零引用死代码 `src/eval/flywheel.ts` 及其单测 `tests/eval/flywheel.test.ts`**（110 行 + 测试）：全仓除自身单测外 0 处调用（`check-dead-wiring` / `check-test-coverage` 同步验证）。
5. **停止将前端构建产物与重复静态资产入库**：
   - 将 `public/assets/`、`public/index.html`、`public/theme.css`（与 `web/public/theme.css` 1,580 行完全重复）、`public/vendor/` 加入 `.gitignore`（保留 `npm run build:ui` / Docker 构建时自动生成 `public/`）；
   - 核对 `Dockerfile`、`scripts/build-release.mjs` 与 `tests/webui.test.ts`，确保构建与测试均在 `build:ui` 之后读取产物或直接走 Vite 构建输出。

### 2. 验收标准
- `npm run check`（含 `check-dead-wiring`、`check-test-coverage`、`build:ui`）全绿。

---

## P0.2 下线 WebUI 在线 GitHub 插件安装器与 AST 假沙箱（~3,000+ 行）

### 1. 瘦身背景
- `src/plugins/webui/plugin-installer/`（13 文件 / 2,767 行）+ `src/plugins/webui/github-updater.ts` + `src/plugins/webui/archive-extract.ts` 合计 ~3,300 行，原本用于 WebUI 在线拉取任意 GitHub 仓库插件并做 AST `static-gate` + 后台异步 `tsc` 检查；
- 审查已实锤：`static-gate.ts` 存在至少 6 种 JS/TS 语法绕过（`BindingElement` 解构 `eval`、`.constructor`、`node:vm`、`process` 别名等），无法构成真实安全沙箱，反而引入了文件锁竞态、代理 SSRF、`plugin-sources.json` 并发覆盖与 diff OOM。
- **目标态**：收口为「本地 `plugins/` 目录加载 + 启用/禁用/热重载管理 + 开发/CI 期 `tsc --noEmit` 门禁」。

### 2. 清理与收口范围
- **删除**：
  - `src/plugins/webui/plugin-installer/` 整个目录（含 `static-gate.ts`、`installer.ts`、`typecheck-{async,sync,worker}.ts` 等 13 个文件）；
  - `src/plugins/webui/github-updater.ts`、`src/plugins/webui/archive-extract.ts`、`src/plugins/webui/update-routes.ts`（仅删插件 GitHub 安装/更新相关路由，保留核心版本展示）；
  - 对应废弃单测（如 `tests/github-updater.test.ts` 中针对已删除在线安装器的用例）。
- **收口保留**：
  - 保留 `src/plugins/webui/plugin-manager.ts` 的本地插件发现、启用/禁用、配置编辑、热重载能力；
  - 清理 `src/plugins/webui/api-routes.ts` 中对应的 `/api/plugins/install`、`/api/plugins/gate-check`、`/api/plugins/github/*` 路由（同步核对 `scripts/check-api-wiring.mjs` 确保 0 僵尸路由）；
  - 同步精简 `web/src/views/PluginsView.tsx`（移除在线安装/GitHub 更新/AST 扫描弹窗，代码量预计直接减半）。

### 3. 验收标准
- 删除后主进程、WebUI 插件管理页（本地插件开关与配置）完全正常；
- `node scripts/check-api-wiring.mjs`、`node scripts/check-dead-wiring.mjs` 与 `npm run check` 全绿。

---

## P0.3 清理核心插件薄 re-export 兼容壳

### 1. 清理目标
- 核查并移除 `src/plugins/` 下仅用于历史路径兼容的 1~13 行 re-export 壳文件：
  - `src/plugins/approval.ts`（1 行）
  - `src/plugins/jobs.ts`（1 行）
  - `src/plugins/logging.ts`（1 行）
  - `src/plugins/governance.ts`（3 行）
  - `src/plugins/webui.ts`（12 行）
  - `src/plugins/storage-sqlite.ts`（13 行）
  - `src/plugins/adapter-onebot.ts`（21 行，仅做导出转接部分）
- 将 `src/kernel.ts` 及 `tests/` 中的引用统一改为直接指向 `src/plugins/<name>/index.ts`（遵守 `AGENTS.md` 禁止顶层 `.ts` + 同名子目录混血规范）。

### 2. 验收标准
- `tsc --noEmit` 与 `npm run check` 全绿。

---

## 本阶段随代码同 PR 同步更新的现网文档

- `README.md`：移除 `npm run preview` 命令行说明。
- `docs/architecture/webui.md`：更新插件管理页为「本地插件目录管理」（移除在线 GitHub 安装与 AST 门禁说明）。
