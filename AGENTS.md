# AGENTS.md — Kenshio 工程护栏与开发规范

> 本文件对所有开发者与编程 Agent 生效。只保留**现行不可动摇的运行时红线、插件边界与交付门禁**；架构分册见 `docs/README.md`，容器自动化部署见 `docs/deploy-ai.md`（配套 `docker-compose.full.yml` / `docker-compose.standard.yml` / `docker-compose.slim.yml`），历史调研见 `docs/archive/`。

---

## 1. 七条不可动摇的运行时红线

1. **隐私墙 Fail-Closed 与只增认知账本**：全库记忆检索必须经过 `src/ledger/privacy.ts`（`visibility` + `scope_key` 参数化双条件，非法 `scopeKey` 返回 `1 = 0`）；忘记或更正事实一律写 `SUPERSEDES` 边，禁止物理删除 `atoms`。
2. **管理员、审批与前置拦截 Fail-Closed**：
   - Bot 管理员唯一信源为 `data/admins.json`（`ctx.auth.isAdmin`），禁止用群角色（`senderRole`）替代；定时/异步任务唤醒时必须复核权限，动态提示词字段采用单行 JSON 转义 Framing 防注入。
   - 高危动作审批严格遵守 `ctx.approval` 的 `allowed-once` 语义，无活跃审批通道即拒绝；`tools/guard` 与 `tools/pre-execute` 抛错或超时一律 **fail-closed**；预取消（`signal.aborted`）必须在 `pre-execute` 前短路；工具执行计时器仅包裹 `execute` 本体，不得吞掉人工审批等待时间。
3. **核心表与内核只读隔离（`ISOL-01`）**：业务插件禁止绕过对外契约深引 `src/{ledger,engine,runtime,studio}/**`，禁止直接 `import '@deepseek-ai/cordis'`，禁止对核心认知/媒体表执行原生 SQL；有状态插件持久化统一走 `ctx.storage`（SQLite 私有表），禁止新插件自建扁平 JSON 当业务主库；工具报错与运行时诊断日志严禁写入 `atoms` / `links`。
4. **安全防线（WebUI / SSRF / XSS / 路径逃逸 / 沙箱 / 内容安全）**：
   - 所有 `/api/*` 的 `Host` 权威校验（防 DNS Rebinding，覆盖 `GET`）、`Sec-Fetch-Site` / `Origin`、`auth` 与 `authDisabled` 只读拦截**必须收敛在 `handleHttp` 单一入口**，严禁在子路由分散补丁式鉴权。
   - 所有外部 URL 请求过 `src/runtime/net-guard.ts`；扩展页严禁裸 `confirm`/`prompt`（统一走 `KenshioBridge`）并保持无 `allow-same-origin` 的 iframe `sandbox`。
   - 会话工作区与媒体读写严格锁死在各自沙箱根内并经 `realpath` 校验，禁止 `..` 与符号链接逃逸。任意代码或脚本只能由**无密钥、断网、限额**的 Sidecar 或内核 Linux 沙盒执行。内置执行必须先启用文件系统与系统调用隔离，隔离能力不可用时拒绝执行。文档解析同样遵守隔离要求。
   - `SafetyGate` 必须同时扫描入站正文、引用文本（`quoted.text`）与多模态富化文本（`enrichedText`）。
5. **TS 与 SQLite 硬约束**：
   - 运行时为 Node.js ≥ 22.18 纯 ESM 原生类型剥离；遵守 `strict`、`erasableSyntaxOnly`、`allowImportingTsExtensions`、`verbatimModuleSyntax`；禁止 `enum`、`namespace`、构造函数参数属性、无 `.ts` 后缀相对导入，以及业务代码中的显式 `any`。
   - `sqlite-vec` 虚表（`vec0`）的 `DROP` / `CREATE` 必须在事务外配合幂等标记执行。
6. **前端构建与零僵尸路由**：`web/vite.config.ts` 保持单 `vendor` chunk 策略防止循环依赖 TDZ 白屏；`scripts/check-api-wiring.mjs` 强制 Studio API `zombie === 0` 且无重复路由。
7. **KV-Cache、推理安全与群聊并发不变量**：
   - Segment 1（`systemPrompt`）与 API `tools` 声明在同 `scopeKey` 内必须逐字节稳定——严禁把按发言人/按回合/按计数变化的数据（时间戳、`memeDigest`、`contextSlots`、按发言人过滤的常驻工具）塞入 S1，严禁在 `isFinalTurn` 移除 `tools`。
   - `finishReason === 'length'` 必须剥离未完成 `toolCalls`；损坏 JSON 或非对象工具参数严禁包装 `{ _raw }` 执行，只能回传结构化纠错。
   - 群聊中任何 `steer` 插话仅允许**同发送者（`actorUid`）或已鉴权 Bot 管理员**，严禁跨用户劫持在途回合。

---

## 2. 架构边界与演进原则（允许做减法）

- **核心层只保留高壁垒能力**：`src/ledger`（单文件 SQLite 认知 DAG + 4 段 KV-Cache 工作记忆）、`src/engine`（显式状态图 + Actor 串行调度 + 幂等 Effect + `outboundImages`/`outboundFiles` 投递）、`src/runtime`（`PlatformManager` + `MediaVault` + 多协议模型路由）。
- **核心归核心，插件归插件**：
  - 系统级必备功能归入内置模块，可插拔业务功能归入 `plugins/`；**删除任意外部插件不得导致主进程启动失败或 WebUI 崩溃**。
  - 新增外部插件**禁止**在 `web/src/App.tsx` 或 `src/plugins/webui/api-routes.ts` 中硬编码插件 ID，也**禁止**把插件私有控制面事件塞进 `src/contracts.ts`。插件通过元数据声明图标（icon token）、分组、页面与工具。
  - 强关联的多文件业务能力应合并为单个自包含目录插件，内部文件互引，对外保持零核心契约污染。
- **单文件控制与冻结区**：
  - `boot.mjs` 与 `boot-state-machine.mjs` 处于**维护冻结态**——仅修安全与严重 Bug，不再引入进程内 A/B 热更新，不扩张代码体积。
  - 自演进系统（`src/evolution/`、`src/plugins/evolver-pi/`）已于 v2.1.13 物理下线，禁止重新引入代码自我改写链路。
  - 新增前端页面统一在 `web/src/`（React 19 + Tailwind v4）内实现，原则上**不再新增**独立免构建 Vue 扩展页（`plugins/ui/*.html`）。
- **允许健康删代码**：重构或下线冗余功能时，可同步更新测试与文档，不受历史里程碑清单束缚。

---

## 3. 外部库与编码习惯

1. **先读真实 `.d.ts` 再写代码**：调用 `@xyflow/react`、`sqlite-vec`、`echarts`、`cytoscape`、`better-sqlite3` 等外部库前，先核对 `node_modules/<pkg>/**/*.d.ts`，禁止凭记忆手写签名。
2. **数据落盘与异步安全**：配置文件写入统一走 `writeJsonAtomic`；定时器与后台任务的 async 回调必须 `.catch()`；流式 `ReadableStream` 读取器必须在 `finally` 中 `releaseLock()`；出站消息与文件投递统一走 `ctx.platform.deliver` / `deliverToSession`，平台扩展动作走 `ctx.platform.callRawAction`。
3. **不留半成品**：合并前禁止残留 `TODO`、`NotImplemented` 或 `it.skip` / `it.todo`。

---

## 4. 每次交付必跑门禁

```bash
npm run check
```

按序校验：后端与前端 `tsc --noEmit` → `vitest run` → 离线评估基线（`eval-run`）→ 覆盖率与 Lint 预算 → 契约文档同步（`gen-plugin-contract --check`）→ Studio API 接线（`check-api-wiring`）→ 死接线检查（`check-dead-wiring`）→ `npm run build:ui`。
