# Phase 5：自治调度收口 + 存储运维恢复 + `#kenshio/sdk` 与 Eval 终极清债

> **前置依赖**：Phase 1 + Phase 2  
> **并行策略**：**P5.1**（`ext-cron`）、**P5.2**（存储/jobs/观测）、**P5.3**（`ext-maintenance` 恢复）与 Phase 3/4 高度独立，可提前并行推进；**P5.4（`#kenshio/sdk` 瘦身 + Cordis `ctx.bail` + Eval 升级）建议作为全仓最终收口 PR 执行**，避免与其他阶段改动插件导入路径冲突。  
> **验收门禁**：`npm run docs:contract:check` + `npm run check` 全绿，且离线 80 场景基线零回退。

---

## P5.1 `ext-cron` 迁入 SQLite + 群聊多人 ACL + 删除 Drain + 防伪装 JSON Framing

### 1. 现状与根因
- `plugins/ext-cron/index.ts:99-258` 写扁平 `jobs.json`（解析失败静默清空），先改内存再 `await runJob` 最后才写盘（崩溃重发 one-shot）；`scheduling.ts:185` 硬编码 `webchat ? 'web' : 'qq'`；群聊无创建者权限隔离（普通群友可删管理员/WebUI 任务）；`agent` 触发无防伪装 Framing；无删除排空。

### 2. 目标文件
- `plugins/ext-cron/{index,scheduling}.ts`
- `tests/plugins/ext-cron.test.ts`

### 3. 详细改造方案（融合 AstrBot 群聊 ACL/Drain + DSH JSON Framing/双界限裁剪）
1. **迁入 `storage-sqlite`**：
   - 通过 `ctx.storage.migrate('ext-cron', ...)` 建立 `ext_cron_jobs` 与 `ext_cron_runs` 插件私有表（守 `ISOL-01`）；首次启动幂等迁移旧 `jobs.json` 并改名 `.migrated.bak`；
   - **原子抢占触发**：事务内先标记 `claiming` 并推进 `next_run_at`（或 one-shot 置 `disabled`），再执行 `runJob`；
   - **删除排空与编辑前校验**：`deleteJob(id)` 记入 `_deleting`、取消并等待在途执行收尾（排除 `run_once` 自删）再硬删行与日志；编辑先构造候选对象校验 cron/time 表达式（含 POSIX `0/7=Sun` 归一化）再提交；
   - **去硬编码 + 最新一次归一化 + 同会话批处理**：从 `ctx.platform` 读取真实 `network`；离线重启周期任务仅补跑最新一次（不引发补发风暴）；同 tick 同 `scopeKey` 多条到期任务合并成单条脉冲。
2. **多人群聊 ACL & 唤醒复核**：
   - 表字段记 `creator_id`、`creator_is_admin`、`origin`（`'chat' | 'webui'`）；
   - 群聊 `list_tasks` 展示创建者；`edit_task`/`cancel_task` 仅允许 `senderId === creator_id || ctx.auth.isAdmin(event)`，且 `origin === 'webui'` 禁止普通成员群聊删除；
   - 唤醒执行时**重新复核 `ctx.auth.isAdmin`**（防止原创建者被撤权后仍持管理员权限）。
3. **防伪装 JSON Framing & 双界限历史**：
   - `agent` 触发文本统一采用单行 `JSON.stringify` 包裹 `schedule_id_json` / `reminder_prompt_json` + 规范 RFC3339 UTC `occurrence_at`，阻断换行符伪造指令头；
   - `ext_cron_runs` 每次写入同步按 **30 天 AND 200 条**双上限裁剪。

---

## P5.2 存储卫生、后台任务收口与可观测性归因

### 1. 核验到的真实缺陷
- `storage-sqlite/index.ts:65-76` 缺低内存 PRAGMA，且不区分 `SQLITE_BUSY` 锁占用与文件真正损坏；`ledger/schema.ts` 无正式 `schema_migrations` 审计表；
- `atoms` 缺 `observed` 与 `directive` 部分索引（每轮全扫 `json_extract`）；`turn_traces` / `proactive_feedback` 无裁剪；进程崩溃中断的回合在 `turn_traces` 中隐身；`proactive/scheduler.ts:181` 的 `nativeLastAt` 重启归零；
- `src/plugins/jobs/index.ts:77, 253-273` 终态 `JobRecord` 永不淘汰导致内存泄漏，且结果投递绕过 `effect_outbox` 只做一次 300ms 重试；
- `plugins/ext-observability.ts` 缺 `callerId`/`plugin_id` 归因与首字延迟 `ttftMs`。

### 2. 目标文件
- `src/plugins/storage-sqlite/index.ts` & `src/ledger/schema.ts`
- `src/runtime/background-jobs.ts`
- `src/engine/turn-runner.ts` & `src/engine/proactive/scheduler.ts`
- `src/plugins/jobs/index.ts`
- `src/plugins/llm-router/routing.ts` & `plugins/ext-observability.ts`

### 3. 详细改造方案
1. **SQLite 生产 PRAGMA、损坏隔离与部分索引**：
   - 设置 `busy_timeout = 15000`、`cache_size = -8000`（~8MiB 控 RSS）、`mmap_size = 0`、`temp_store = MEMORY`；
   - 打开库时区分 `SQLITE_BUSY`/`SQLITE_LOCKED` 或高版本 schema（直接明确报错、绝不覆盖）与真正 `SQLITE_CORRUPT`/`SQLITE_NOTADB`（隔离为 `.unreadable-<ts>`）；
   - 建立 `schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at INTEGER)`；
   - 为 `atoms` 增加两个部分索引：`idx_atoms_scope_observed`（`observed = 1`）与 `idx_atoms_directive_pending`（`kind='directive' AND status IN ('pending','sending')`），并单测 `EXPLAIN QUERY PLAN` 命中。
2. **表裁剪 + `turn_traces` 崩溃可见性 + `proactive` 冷却持久化**：
   - `runPrune()` 裁剪 `turn_traces`（30 天 / 50,000 行）、`proactive_feedback`（90 天）、`inbound_dedupe`（7 天）；
   - `turn-runner.ts` 在 `turn/started` 先写入 `outcome = 'running'` 骨架行，结束时 `UPDATE`；内核启动时将残留 `'running'` 标为 `'interrupted'`；
   - `proactive/scheduler.ts` 启动时从 `proactive_feedback` 恢复各 `scopeKey` 最近一次主动发言时间。
3. **`plugins/jobs` 有界淘汰与 `effect_outbox` 收口 + TTFT 归因**：
   - 终态 `JobRecord` 最多保留最近 100 条且 TTL 24h；新增单一 `subscribe` 事件流（`registered | output | settled`）；对外投递走统一幂等投递通道；
   - `LlmUsage` 补 `ttftMs` 与 `callerId`（`chat` / `proactive` / `ext-cron` / `ext-research` / `distill`），`ext-observability.ts` 按 `callerId` 聚合 Token 消耗与平均 TTFT。

---

## P5.3 `ext-maintenance.ts` 验签原子恢复链路

### 1. 现状与设计目标
- `plugins/ext-maintenance.ts` 已有优秀备份核心（`VACUUM INTO` 热备 + 密钥脱敏 + 轮转 `tar.gz`），但无恢复链路。借鉴 AstrBot `pre_check` 与排除登录态设计，同时彻底规避 AstrBot 的“只写不验校验和”与“先清活库再导入”灾难缺陷。

### 2. 目标文件
- `plugins/ext-maintenance.ts`
- `src/plugins/webui/console-routes.ts`（挂 `POST /api/maintenance/restore/precheck` 与 `POST /api/maintenance/restore/apply`，受 P1.1 单一 Carrier + 管理员鉴权保护）
- `tests/plugins/maintenance-restore.test.ts`

### 3. 详细改造方案
1. **导出补 `manifest.json` SHA-256 清单**：`{ formatVersion: 1, kenshioVersion, createdAt, checksums: Record<string, string> }`。
2. **两阶段原子恢复**：
   - **Stage 1 `preCheckRestore`（只读）**：防 Tar Slip（拒绝 `..`/绝对路径/符号链接）→ semver 校验（主版本不同硬阻断、次版本给告警）→ 解包至 `data/.restore-staging-<ts>/` → **逐文件校验 SHA-256** → 对解压出的 SQLite 跑只读 `PRAGMA integrity_check`；
   - **Stage 2 `applyRestore`（可回滚原子切换）**：**显式排除/清空登录会话与信任设备**（不还原旧凭证）；先备份活数据到 `data/.pre-restore-rollback-<ts>/`，再原子切换就位，任何失败自动回滚，成功后优雅重启。

---

## P5.4 架构与测试终极收口：`#kenshio/sdk` 瘦身 + Cordis `ctx.bail` 单调守卫 + Eval 升级

### 1. 现状与根因
1. `src/contracts.ts`（~2,872 行）把内核私有类型与对外插件契约混在一处，`plugins/` 靠相对路径 `../../src/contracts.ts` 深耦合内核。**保留 `@deepseek-ai/cordis` 不拆**，只抽瘦身对外 SDK。
2. 已安装的 `@deepseek-ai/cordis` 的 `ctx.bail` / `ctx.waterfall` 目前 0 次使用，可零依赖落地单调守卫。
3. `src/eval/engine-harness.ts:160-318` 脚本耗尽静默返回空串、无 `assertConsumed()`、无法注入 `throw`/`hang`/`{{fromRequest:...}}`、全部工具被 mock 成 `'ok:' + name` 绕过真实内置工具与 `PrivacyWall`/`approval`、`KNOWN_SCENARIO_PLUGINS` 为空、缺 Segment 1 黄金快照。

### 2. 目标文件
- `package.json`（新增 `"imports": { "#kenshio/sdk": "./src/sdk.ts" }`）
- **新增** `src/sdk.ts`（~200 行纯净插件契约对外面）
- `src/contracts.ts`（内核私有类型逐步下沉回 `src/{engine,ledger,runtime,studio}/`）
- `plugins/**/*.ts`（全部切换为 `import ... from '#kenshio/sdk'`）
- `scripts/gen-plugin-contract.mjs` & `eslint.config.mjs`（锁定 `plugins/**` 仅可从 `#kenshio/sdk` 导入核心类型）
- `src/engine/tool-interception.ts`
- `src/eval/{engine-harness,runner}.ts`
- **新增** `tests/eval/segment1-golden.test.ts`

### 3. 详细改造方案
1. **抽离 `#kenshio/sdk`**：
   - 用 Node 22 原生 ESM subpath imports `"#kenshio/sdk": "./src/sdk.ts"` 暴露约 200 行稳定插件契约；
   - 全量迁移 `plugins/**` 相对导入为 `#kenshio/sdk` 并用 `ISOL-01` / ESLint 锁死；更新 `gen-plugin-contract.mjs` 从 `src/sdk.ts` 生成 `docs/PLUGIN-CONTRACT.md`。
2. **激活 Cordis 单调守卫（零新依赖）**：
   - 在 `tool-interception.ts` 开放 `ctx.on('tools/guard', ...)` 由 `ctx.bail('tools/guard', input)` 执行：守卫只能返回 `{ deny: string }` 或 `undefined`（abstain），不可被后续插件覆盖放行；异常严格 fail-closed；子插件卸载自动回收。
3. **升级 `engine-harness.ts` 与 S1 黄金快照（借鉴 DSH `llm-replay` / `session-snapshot`）**：
   - `EvalScriptStep` 支持 `reply` / `throw`（指定 `LlmErrorCodeValue`）/ `hang`（验证 `/stop` 与超时）；
   - 支持 `{{fromRequest:<regex>}}` 从真实请求文本提取动态 `atomId`/`messageId` 填入 scripted tool args；
   - `createScriptedLlm` 增加 `assertConsumed()` 默认开启；
   - 默认挂载真实 `createBuiltinToolRegistry`（仅非内置工具回退桩），填充 `KNOWN_SCENARIO_PLUGINS` 支持挂载真实 `approval`/`governance`；
   - 合并 `src/eval/runner.ts` 与 `src/eval/v2-runner.ts` 为单一入口（删除 v1 桥接残留）；
   - 新增 `tests/eval/segment1-golden.test.ts` 锁定 `frame.segment1.text` + 排序后 `toolSchemas` 黄金快照，让任何 KV-Cache 前缀回退在 CI 立刻红灯。

---

## P5.5 模型存储大瘦身：`models-store.ts`（2,351 行 → ~700 行）双文件收口

### 1. 瘦身背景
- `src/plugins/webui/models-store.ts`（2,351 行）过度膨胀的根因是同时维护 **4 个 JSON 文件**（`endpoints.json` / `model-catalog.json` / `model-overrides.json` / `model-catalog-ignore.json`）+ 新旧两套模型管理 API（旧整表覆盖 `PUT /api/models/{endpoints,catalog,overrides}` 与新细粒度 `/api/models/{sources,providers,roles}`）。
- 经过 Phase 1.1 统一 Carrier 门禁后，可在不阻塞安全修复的前提下彻底清债。

### 2. 目标文件
- `src/plugins/webui/{models-store,models-routes,api-routes,console-routes}.ts`
- `src/plugins/llm-router/{index,catalog}.ts`
- `tests/models-*.test.ts`

### 3. 详细改造方案
1. **4 文件收口为 2 文件（一次自动幂等迁移）**：
   - `endpoints.json`：唯一权威配置（`sources` + `roles` + 手工 `providers`/参数覆写 + `ignoredUids`）；
   - `model-catalog.json`：纯自动探测与 L3 quirk 缓存（删掉后可随时重新发现重建）；
   - 启动时若发现旧 `model-overrides.json` / `model-catalog-ignore.json`，一次性幂等合入 `endpoints.json` 并改名 `.migrated.bak`。
2. **下线旧版整表覆盖 API**：
   - 移除 `api-routes.ts` 与 `console-routes.ts` 中已废弃的整表写接口（`PUT /api/models/endpoints`、`PUT /api/models/catalog`、`PUT /api/models/overrides`），全前端统一走 `models-routes.ts` 细粒度增量 API；
   - 同步精简 `models-store.ts` 冗余兼容转换层，代码量压缩至 ~700 行以内，并跑通 `check-api-wiring`、`models-store.test.ts` 与 `npm run check`。

---

## 本阶段随代码同 PR 同步更新的现网文档

- `PLUGINS.md`、`docs/architecture/{foundation,runtime,memory-ops,EVAL-SYSTEM}.md`：更新 `ext-cron` SQLite 与群聊 ACL、`ext-maintenance` 验签恢复、`turn_traces` 崩溃态、`#kenshio/sdk` 唯一插件契约入口、Cordis `ctx.bail` 单调守卫与 Eval 升级。
- 运行 `npm run docs:contract` 刷新 `docs/PLUGIN-CONTRACT.md`，最后跑通全仓 `npm run check`。
