# WebUI、Studio 工作台、测试与开发路线

> 本文由 `ARCHITECTURE.md` 拆出，**章节号保持原样**（§12–§14），便于旧引用直接定位；内容已全面对齐 Kenshio v2（`v2.1.13` / 7+1 一级导航与 12 个扩展控制页）。

## 12. 现代 WebUI（coss ui）、Studio 工作台与扩展控制页

### 12.1 移动端优先的响应式控制台布局

主控制台源码位于 `web/`（React 19 + Vite 7 + Tailwind v4 + **coss ui** `@base-ui/react`，经 `npm run build:ui` 构建输出至 `public/`，运行态纯静态托管零构建开销），`web/vite.config.ts` 保持将全部 `node_modules` 打入**单一 `vendor` chunk** 策略以防止 Rollup 循环依赖 TDZ 白屏。

浏览器请求头使用 `X-Kenshio-Token`（后端 `auth-session.ts` 同时兼容 `X-Kenshio-Token`、`Authorization: Bearer` 与 `SameSite=Lax` `kenshio_session` Cookie）。所有 `/api/*` 先经 `webui/index.ts` 的单一 Carrier。Carrier 依次规范化路径、校验 Host 与 Origin、拦截跨站请求，再根据运行模式应用会话鉴权或无鉴权白名单。无鉴权模式仅允许 `GET /api/auth/status` 和 `GET /api/status`，状态响应隐藏扩展页和路由归属。非上传白名单写请求必须是 `application/json`。

WebUI 启动时区分 `data/system.json` 缺失与读取或验证失败。缺失可以初始化默认设置和管理员密码，失败会锁定鉴权并保留原始文件，直到管理员修复后重启。启用的 TOTP 状态必须有有效密钥。登录验证在颁发会话前持久化已用时间步，即使重启也只接受更新的时间步。对应回归测试位于 `tests/system-settings.test.ts`、`tests/webui-auth-session.test.ts`、`tests/webui-authdisabled-v2110.test.ts` 和 `tests/plugins/webui-totp-state.test.ts`。

- **v2 新增懒加载一级 Studio 工作台**：
  1. **认知中心 `CognitiveView`（`/api/cognitive/*` 15 条路由，0 僵尸）**：
     - **`SpaceLens`**（`react-force-graph-2d`）：按 `scopeKey`（必传）1–2 跳懒加载实体关系 DAG、`hops` 钳制 1–2、`maxNodes ≤ 300`、优先展示有边节点与 `claim`/实体锚点并防御过滤悬空边；支持 `atSeq` 时间轴滑块回溯历史认知、点击边查看证据并一键回滚 `SUPERSEDES`；带媒体的记忆节点在近景显示圆形裁剪微缩图，保留缩放分层、镜头聚焦与克制的关联微光。
     - **`WorkingMemoryLens`**（纯 SVG + Tailwind）：可视化编辑 `core_blocks`、用四段堆叠面积图展示 4 段工作记忆 Token 与真实 `cached_tokens` 命中趋势（自动过滤 `outcome='replayed'`）、半环仪表显示最近一轮缓存命中率、5 路 Recall 隐私墙沙盒调试漏斗与原生主动配置/跟进队列；已移除 `echarts`，图表随容器自适应且无 0×0 初始化问题。
     - **`FlowLens`**（`@xyflow/react` + `dist/style.css`）：直连 `ExplicitStateGraph` 8 节点真实拓扑渲染有向执行图，点开历史 `turn_traces` 高亮路径并支持原地零污染 **Fork & Replay** 分叉干跑。
  2. **媒体与表情包面板 `MediaVaultView`（`/api/media/*` 11 条路由，0 僵尸）**：
     - 按「全部媒体 / 表情包库 / 待审核」筛选与语义检索，鉴权 fetch Blob（校验 64 位 hex，带 `X-Content-Type-Options: nosniff` + `Content-Security-Policy: sandbox`）经 `URL.createObjectURL` 预览并在卸载时 `revokeObjectURL`。支持角色切换、审核、冷 `ephemeral` 清理及 ZIP 导出和流式导入。导入默认限制上传和解压预算各 64 MiB、清单 1 MiB、媒体条目 500 个以及单个媒体 32 MiB，通用文件上限为 20 MiB。写入前校验内容格式、哈希及作用域可见性。
     - 同一 `sha256` 可在不同 `(scope_key, visibility)` 下拥有独立 caption/OCR/审核/角色元数据；单条编辑、审核、角色切换、重新打标与批量操作必须携带目标 `scopeKey`，「全部范围」视图禁止批量写操作，避免误改其他群或私聊记录。
- **7 + 1 一级导航（`web/src/navigation.ts`）**：总览（`overview`：运行总览 + 待审批）、聊天（`chat`，原 `ext-webchat` 提拔为一级入口）、配置中心（`config`：AI 与流水线 / 平台与消息 / 访问与限流 / 会话规则 / 源码配置）、模型与路由（`models`：提供商 / 任务路由 / 向量引擎 / 模型库）、认知与媒体（`cognitive`：Space / WM / Flow / 媒体）、插件与能力（`extensions`：已装插件 / 指令与工具 / MCP 与技能）、数据与日志（`observability`：统计与缓存 / 实时日志 / 链路追踪），以及固定左下角的系统设置（`system`：常规与网络 / 安全与 2FA / 备份与诊断 / 本地存储）。二级 Tab 由 `WORKSPACE_SUB_TABS` 驱动；声明了内置 `view` 的插件直接渲染 React 视图，其余插件才回退到受限沙箱 iframe。
- **沉浸式聊天侧栏**：`activeRoute.nav === 'chat'` 时桌面端侧边栏收窄为 `lg:w-14` 图标细栏（文字淡出、保留「展开导航」按钮），把横向空间让给聊天与文件下载区；移动端仍是可滑出的完整抽屉。
- **显式交稿与动作卡片**：`ext-workspace.present_artifact` 产出结构化 `deliverables`（`markdown`/`code`/`image`/`table`/`file`，路径经 `realpath` 锁定、≤20MB），WebChat 侧（P4.2）据此打开单栏右侧产物抽屉；模型可用 fenced `action-card` 声明 `prompt` / `navigate` 动作，服务端仅放行白名单 Studio 路由，非法 JSON 或未知动作整块降级为普通代码块，卡片在用户点击前零副作用。生成图视觉自检与 `images` 盲发队列分离：`reviewImages` 至多 1 张且仅在当前模型 `capabilities.vision=true` 时注入续轮。
- **外部扩展区**：由插件元数据（`title` / `icon`）经 `resolveExtensionIcon` 渲染，**不再硬编码任何 `ext-*` 插件 ID**；支持「折叠分组 + 本地置顶（Pin，`localStorage: kenshio:pinned-ext-plugins`）」，已被一级工作台吸收的内置页（`ABSORBED_BUILTIN_EXT_PLUGINS`）不再重复出现。
- **可记忆的工作台**：`observability` 记住上次停留的 Tab（`localStorage: kenshio:last-obs-tab`）；一级/二级路由同步到 URL hash，旧 `#overview` / `#ext:<plugin>` 书签由 `resolveRoute()` 自动重定向。
- **右下角 FAB 已移除**：插件管理入口收敛到「插件与能力」页，不再占用全局悬浮层。
- **登录态持久化**：服务端会话存 `data/webui-sessions.json`（`{ version: 1, sessions: [{ tokenHash, expiresAt }] }`），**只存 token 的 SHA-256 哈希、绝无明文 token**；原子写、权限 0600、上限 1000 条；`kenshio_session` Cookie 带 `Max-Age`（默认 24h）；写盘 fail-open、文件损坏按空会话降级且保留原文件不覆盖。
- **会话、日志、审批与扩展 SSE 分离**：`App.tsx` 只编排工作台路由与插件元数据；鉴权（`useAuthSession`）、实时日志（`useLogStream`）、审批轮询（`useApprovalsPolling`）与扩展页 SSE 代理（`useExtBridgeSse`）分别由 `web/src/lib/` 的 focused hook 承载。日志断线退避（1s→30s）、审批 5s 轮询/页面隐藏暂停、401 统一触发 `kenshio:unauthorized` 清空会话与连接的语义保持不变。

### 12.2 三档插件界面扩展机制（`ctx.webui`）

插件管理页只负责本地 `plugins/` 目录的发现、启停、配置与热重载。新增或更新插件时，将源码直接放入该目录并在开发/CI 中运行 TypeScript 检查；WebUI 不提供在线安装、GitHub 同步、AST 门禁或后台类型检查 worker。

1. **第 1 档（Schema 自动表单）**：仅导出 `schema`，支持 `string` / `textarea` / `string[]`（`secret: true` 仅遮罩界面且诊断包自动脱敏）、`number`（支持 `slider`）、`boolean`、`select`（支持 `labels`）、`model`（按端点分组下拉框 + 参数微调面板）。
2. **第 2 档（卡片动作按钮）**：`registerAction` 注册单次触发按钮（如「清空缓存」调用 `ctx.storage.cache(name).clear()`）。
3. **第 3 档（受限沙箱扩展页 + `KenshioBridge` + 命名空间 API）**：
   - `ctx.webui.registerPage({ pluginName, title, group: 'extension', icon, tooltip, view | html | htmlFile })`：声明 `view` 时由宿主 SPA 直接渲染内置 React 视图；其余页面仍以受限沙箱 `<iframe sandbox="allow-scripts allow-forms allow-downloads" src="/ext/{pluginName}/_t/{pathToken}/">` 加载（不授予 `allow-same-origin` 与 `allow-modals`，附 `X-Frame-Options: SAMEORIGIN`、`CSP: frame-ancestors 'self'; object-src 'none'; base-uri 'self'`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`）。
   - **自动注入 Bridge SDK（`window.KenshioBridge`）与亮暗主题**：`webui/ext-bridge.ts` 自动注入 `<html data-theme="light|dark">`、`/theme.css` 与 `/ext-bridge.js`，通过 `postMessage` 代发鉴权请求与 `subscribeSSE`/`unsubscribeSSE`。
   - **两条硬约束**：① 不能直接 `fetch('/api/ext/...')`，必须走 `window.KenshioBridge`；② `confirm()`/`alert()` 静默失效，危险操作用「再点一次确认」的页内交互。
   - **内置业务视图键**：`ExtPage.view` 只接受 `web/src/views/extensions/view-keys.ts` 白名单中的 `cron` / `knowledge-base` / `persona-center` / `qq-social` / `research` / `subagent`。`/api/status` 返回 `view`，`App.tsx` 只按视图键装载 `BuiltinExtensionView`，不硬编码任何插件 ID；未声明 `view` 的第三方插件仍走第 3 档 iframe。
   - **旧扩展页清场**：12 个免构建扩展页已全部下线，`plugins/ui/*.html` 与 `web/public/vendor/vue.global.prod.js` 不再存在。`webchat` / `session-rules` / `command-mgr` / `observability` / `mcp-skills` / `maintenance` 的吸收面分别位于一级聊天、配置中心、插件与能力、数据与日志、系统设置；`cron` / `knowledge-base` / `persona-center` / `qq-social` / `research` / `subagent` 由上述 6 个 React 视图承接。

### 12.3 高危操作审批（`ctx.approval`）

`ExplicitStateGraph` Node 5b 工具拦截链返回 `{ kind: 'ask' }` 或人格演化/高危演进操作请求审批时，统一调用 `ctx.approval.request()`：

- **结果闭合**：`allowed-once`（只授权这一次）| `rejected` | `cancelled` | `unavailable`；调用方仅对 `allowed-once` 放行，其余全部拦截（**fail-closed**）。
- **三条通道**：① 应答者链 `registerAnswerer`；② 人工队列 `GET /api/approvals` + `POST /api/approvals/:id/decide`（仅在订阅过时等待人工）；③ 策略 `effectivePolicy(sessionId) === 'never'` 时确定性拒绝。
- **审计与超时**：`approval/asked` 与 `approval/decided` 成对发出共用 `requestId`，拒绝原因随审计事件透传；超时默认 **60s**（上限 10 分钟）按 `cancelled` 结算，绝不放行。人工队列只在页面 15s 内有轮询或订阅时参与等待，看门狗过期后立即 fail-closed。

---

## 13. 测试策略（vitest）与全量门禁

v2 仓库单测与 `specs/v2-manifest.json` 的 `verified` 验收条目绑定；具体文件与用例数由 `vitest` 报告实时统计：

| 测试组 / 文件 | 覆盖要点 | 门禁级别 |
| :--- | :--- | :--- |
| `tests/ledger/*.test.ts` | `atoms`/`links`/`core_blocks`、事务外 `vec0` DDL + 中文预分词、`SUPERSEDES` 交集更替与零损耗回滚、`PrivacyWall` 群/私聊/30 天 TTL/退群即时收权/非法 `scopeKey` fail-closed、`WorkingMemoryAssembler` 4 段帧、5 路 `RecallService`、`Distiller` 日预算与退避 | **必过** |
| `tests/engine/*.test.ts` | `ExplicitStateGraph` 8 节点拓扑与不可绕过 `SafetyGate`、`ActorScheduler` scope 串行与 `/stop`、`EffectDispatcher` `DeliveryReceipt.ok` 原子落库、4 常驻内置工具与权限链、0-token 斜杠旁路与 `/人格`、`Wake/Governance/Safety` 守卫、`DecorateEffects` 分段/合并转发、原生主动脉冲与 30 分钟反馈窗、`Replay/Fork` 零污染 | **必过** |
| `tests/runtime/*.test.ts` & `tests/adapters/*.test.ts` | `PlatformManager` 双轨解耦与 OneBot↔Milky 热切换、能力降级、入站去重/SSRF/魔数白名单、`MediaVault` 0-token 富化缓存与回填、`ephemeral` 隐私与 GC、ZIP 压缩炸弹防护、`auth`/`approval` fail-closed | **必过** |
| `tests/studio/*.test.ts` | `/api/cognitive/*`（15 条）与 `/api/media/*`（11 条）路由契约、上限钳制、流式上传、作用域精确媒体写操作、`check-api-wiring.mjs` 0 僵尸校验 | **必过** |
| `tests/architecture-v2.test.ts` | `ISOL-01` / `ISOL-02` 业务插件源码隔离扫描（Cordis 直引、核心深引、`vec0` 事务边界）、`CLEAN-01` 非安全冷启全插件 `running` | **必过** |
| `tests/boot-state-machine.test.ts` | 退出码 `0/42`、15s 启动窗防循环、安全模式与崩溃计数 | **必过** |
| `tests/eval/v2-parity.test.ts` & `tests/plugin-contract-doc.test.ts` | 80 场景 / 273 检查 v2 评测全绿、契约文档同步、`check-test-coverage --strict` 覆盖全部核心模块 | **必过** |

**开发期交付门禁链（`npm run check` 及发布前核验）**：
`npx tsc --noEmit && npx tsc -p web/tsconfig.json` → `npx vitest run` → `node scripts/check-feature-manifest.mjs --all` → `node scripts/eval-export.mjs --check && node scripts/eval-run.mjs` → `node scripts/check-test-coverage.mjs --strict` → `node scripts/check-lint-budget.mjs` → `node scripts/gen-plugin-contract.mjs --check` → `npm run build:ui && node scripts/check-api-wiring.mjs`。
**插件源码门禁**：类型检查与隔离扫描由开发期 `npm run check` 完成；生产 WebUI 不提供在线安装或运行期源码沙箱。

---

## 14. 开发路线：v2 交付基线（M1–M6 已完成）与后续演进

| 阶段 | 交付内容 | 验收状态 |
| :--- | :--- | :--- |
| **M1 认知账本与双轨接入** | `CONTRACT_VERSION = 2`、`src/ledger/`（DAG、隐私墙、确定性 `SUPERSEDES`、SQLite `personas`）、`PlatformManager` | ✅ 12/12 `verified` |
| **M2 4 段工作记忆与 MediaVault** | `WorkingMemoryAssembler`、5 路 `<30ms` 召回、云端 `Distiller`、`MediaVault`（合并原媒体/表情包/ASR + 0-token 富化回填 + ZIP 导入导出） | ✅ 8/8 `verified` |
| **M3 显式状态图与原生主动** | `ExplicitStateGraph`（8 节点）、`ActorScheduler`、`EffectDispatcher`、4 常驻内置工具、0-token 斜杠旁路、3 道守卫、输出装饰、原生主动与 30m 反馈窗、`Replay/Fork` | ✅ 13/13 `verified` |
| **M4 适配器、插件与硬隔离** | `adapter-onebot` / `ext-webchat` 接入 `PlatformManager`（含 OneBot↔Milky 同域热切换）、`ext-persona-evolve` 迁 SQLite、`ext-cron`/`ext-qq-actions` 正交适配、`ISOL-01`/`ISOL-02` 硬隔离 | ✅ 5/5 `verified` |
| **M5 Studio 后端与前端工作台** | `/api/cognitive/*`（15 条）与 `/api/media/*`（11 条）、`CognitiveView`（Space/WorkingMemory/Flow 三视图）+ `MediaVaultView`、单 `vendor` chunk、`check-api-wiring.mjs`（0 僵尸） | ✅ 6/6 `verified` |
| **M6 切换、清场与发版收口** | `src/kernel.ts` 24 步真切 v2、`pipeline-compat.ts`、`/人格` 迁入内核、清场 232 个 v1 源码/页面文件与 36 个旧测试、`src/eval/v2-runner.ts` 80 场景锁定基线、覆盖率扩至 147/147、真实数据沙盒验证 `300 nodes / 208 edges` 0 悬空边 | ✅ 3/3 `verified`（总计 **47/47**，封板 `v2.0.0`） |
| **v2.1 后续演进** | 1. 基于生产 `WorkingMemoryLens` 一周真实 `cached_tokens` 与接话率统计微调预算与主动阈值；<br>2. 补齐真实 `adapter-milky`（`network='qq'` 无缝切换）；<br>3. 业务插件与扩展页视觉友好性打磨（`pipeline-compat` 兼容层已于 v2.1.11 物理删除，消费者全部迁至 `src/engine/pipeline.ts` 与 `ctx.platform`） | ⏳ 规划中 |
