# Phase 1：P0 安全防线、隐私隔离与基础设施止血

> **前置依赖**：Phase 0（前置大瘦身已删除 `plugin-installer/`、`github-updater.ts`、`archive-extract.ts`，本阶段不再浪费工时修补待删代码）  
> **并行策略**：P1.1 ~ P1.6 六条工作流文件域高度正交，可同时派发 4~6 个 Agent 并行落地。  
> **验收门禁**：全部新增安全/回归单测通过 + `npm run check` 全绿。

---

## P1.1 WebUI 单一 Carrier 安全门禁、流式上传与前端安全止血

### 1. 核验到的真实缺陷
1. **`authDisabled` 写绕过**：`src/plugins/webui/index.ts:378-384` 先分发 `handleModelsRoutes`，而 `src/plugins/webui/models-routes.ts:442-475` 漏掉了 `api.auth.isAuthDisabled` 只读拦截（17 个模型/密钥写接口免鉴权可写）。
2. **`authDisabled` 敏感读正则绕过**：`src/plugins/webui/api-routes.ts:317-338` 用 `$` 锚定匹配原始未解码 `urlObj.pathname`，而 `media-api.ts:121` / `ext-routes.ts:140-150` / `http-utils.ts:270-315` 会剥离末尾 `/` 并 URL 解码——`/api/media/export/?all=1&confirmAll=1` 或 `/api/ext/ext-maintenance/diagnostics/` 直接绕过全部 4 条敏感读禁令。
3. **DNS Rebinding / `Sec-Fetch-Site` / 默认 `0.0.0.0`**：`webui/index.ts:23` 默认监听 `0.0.0.0`；`http-utils.ts:144-163` 只比 `Origin.host === Host`，不防 DNS Rebinding、不拒 `Sec-Fetch-Site: cross-site` 与 `Origin: null`、`GET` 无防护。
4. **Windows 流式上传 `EBUSY` 临时文件泄漏与 413→500 错转**：`ext-routes.ts:53-58, 199` 与 `studio/http.ts:95-98` 在 `out.destroy()` 后未等 `'close'` 即同步 `rmSync`，Windows 下触发 `EBUSY` 漏临时文件且把 413 变成 500。
5. **前端安全与连接泄漏**：`web/src/views/ConfigVisualEditors.tsx:1488, 1511-1519` 渲染 `<a href={rec.url}>` 未校验 `^https?://`；`web/src/App.tsx:509, 899-918` 同 `subId` 覆盖 SSE 未 abort 旧流导致泄漏、`connectLogStream` 遇 502/503 永久停更。

### 2. 目标文件
- `src/plugins/webui/{http-utils,index,api-routes,models-routes,ext-routes}.ts`
- `src/studio/http.ts`
- `web/src/App.tsx` & `web/src/views/ConfigVisualEditors.tsx`
- `tests/webui.test.ts`、`tests/webui-authdisabled-v2110.test.ts`

### 3. 详细改造方案
1. **在 `http-utils.ts` 实现规范化路径 + `evaluateApiRequestTrust(req, opts)`**：
   - 统一路径规范化函数 `canonicalizeApiPath(rawPathname)`：逐段 `safeDecodeURIComponent`、合并多斜杠、去末尾 `/`（非法编码直接 `400`），作为**一切安全校验的唯一输入**；
   - **Host 权威白名单（覆盖 `GET`/`HEAD`/SSE）**：仅允许 loopback、`bindHost`、配置/环境变量 `KENSHIO_WEBUI_TRUSTED_HOSTS`（WHATWG `URL` 规范化）；仅当显式绑定 `0.0.0.0` 且未配 `trustedHosts` 时允许 RFC1918 私网 IP，严拒未知公网域名；
   - 拒绝 `Sec-Fetch-Site: cross-site` 与 `Origin: null`；有 `Origin` 时须为 `http(s)` 且与 `Host` 严格一致；
   - 非上传白名单的 `/api/*` 写请求（`POST`/`PUT`/`PATCH`）非 `application/json` 且非已验 `Origin` 的空体动作 → `415`。
2. **统一 Carrier 守门上提到 `webui/index.ts:handleHttp`（在 `handleModelsRoutes` 与 `handleApiRequest` 之前）**：
   - 依次执行：`evaluateApiRequestTrust` → `enforceExtPluginScopeHeader` → `auth.isAuthenticated`（白名单登录/健康）→ `authDisabled` 统一只读门禁 + 规范化后的 `AUTH_DISABLED_SENSITIVE_READS`（同步封掉匿名 `POST /api/cognitive/recall-sandbox` 越权读）。
   - 默认 `host` 从 `'0.0.0.0'` 改为 `'127.0.0.1'`（保留 `KENSHIO_WEBUI_HOST` 与 `/.dockerenv` 容器兼容配置）。
3. **修复 Windows 流式上传与前端 2 处缺陷**：
   - `ext-routes.ts` 与 `studio/http.ts` 在 `out.destroy()` 后等待 `'close'` 事件再 `rmSync`（兜底吞 `ENOENT`），确保 413 准确返回且不漏临时文件；
   - `ConfigVisualEditors.tsx` 仅当 `/^https?:\/\//i.test(url)` 时渲染 `<a href>`；
   - `App.tsx:899` 先 `sseAbortMapRef.current.get(msg.subId)?.abort()` 再 `set`，且 `finally` 仅当 `get(subId) === ac` 时删除；`connectLogStream` 遇非 2xx（除 401/403）走指数退避重连。

### 4. 必补单测
- `authDisabled=true`：`POST /api/models/sources`、`PUT /api/models/roles`、`GET /api/media/export/?all=1&confirmAll=1`、`GET /api/ext/ext-maintenance/diagnostics/`、`GET /api/ext/ext-maintenance/%64iagnostics` 全部 `403`。
- DNS Rebinding（`Host: evil.com` + `Origin: http://evil.com`）、`Sec-Fetch-Site: cross-site`、`Origin: null` 全部 `403`；`text/plain` POST → `415`。

---

## P1.2 网络 SSRF 加固与 Docker 沙箱跨会话/Token 强隔离

### 1. 核验到的真实缺陷
1. **Docker 沙箱跨会话越权与 `SANDBOX_TOKEN` 泄漏**（`docker/sandbox/server.py:13-15, 174-182, 222-240`）：
   - 所有会话共享 `/workspaces` 挂载，仅改 `cwd`，子脚本可读写任意其他群/私聊工作区；
   - 子脚本与 HTTP 服务同 UID（`1000:1000`），可读 `/proc/<ppid>/environ` 偷 `SANDBOX_TOKEN` 或向父进程发 `SIGKILL`；
   - `server.py:174` 先 `.resolve()` 再第 181 行检查 `is_symlink()`，符号链接绕过校验；`_SCOPE_LOCKS`（第 46 行）无界增长。
2. **`ext-sandbox.ts` 取消与 MIME 缺陷**（`plugins/ext-sandbox.ts:134, 185, 209, 284`）：忽略调用方 `signal`；`.webp` 误标 `image/jpeg`；`collectOutboundFiles` 忽略 `ext-workspace` 的 `maxDepth`。
3. **`net-guard.ts` IPv6 漏网与无界缓冲 OOM**（`src/runtime/net-guard.ts:28-43`、`src/runtime/media-ingest.ts:226-241`、`src/engine/meme-command.ts:52-65`）：
   - `privateIPv6()` 未解析 128 位地址，漏判 `[::7f00:1]`、`64:ff9b::/96`（NAT64）、`2002::/16`（6to4）、`2001::/32`（Teredo）、`ff00::/8`、`fec0::/10`、`fc0::1` 误判；
   - 多处 `res.arrayBuffer()` 无流式字节上限（chunked / 伪造 `Content-Length` 可 OOM）。

### 2. 目标文件
- `docker/sandbox/Dockerfile` & `docker/sandbox/server.py`
- `plugins/ext-sandbox.ts`
- `src/runtime/net-guard.ts`
- `src/runtime/media-ingest.ts` & `src/engine/meme-command.ts`
- `tests/ext-sandbox.test.ts`、`tests/dos-hardening.test.ts`

### 3. 详细改造方案
1. **Docker 沙箱进程隔离与工作区加固（`docker/sandbox/`）**：
   - **彻底消除 `/proc` 偷 Token 与杀父进程**：在 Dockerfile 新增两个非特权用户 `sandbox-srv`（运行 HTTP 服务，持 `SANDBOX_TOKEN`）与 `sandbox-runner`（或从启动后 `os.environ.pop('SANDBOX_TOKEN')` 仅存内存变量，并在子进程 `preexec_fn` 降权到独立非特权 UID/GID + `PR_SET_DUMPABLE=0` + 独立 `/tmp/<runId>` `0700` 临时目录）；
   - **修复 symlink 校验顺序**：先对 `raw_path = WORKSPACES_ROOT / scope_hash` 检查 `raw_path.is_symlink()` 与正则 `^[a-f0-9]{16,64}$`，再 `resolve()` 校验位于 `WORKSPACES_ROOT` 内；
   - **单会话目录权限隔离**：在 `server.py` 为每个 `scope_hash` 目录设置独立权限边界并在执行前校验无指向 `WORKSPACES_ROOT` 外部的符号链接，执行后扫描新产出文件（拒绝任何 symlink 交回 Bot 容器，封堵出站 TOCTOU）；
   - `_SCOPE_LOCKS` 改为有界 LRU 或执行完毕且无等待者时清理，杜绝内存泄漏。
2. **修 `ext-sandbox.ts`**：透传 `signal` 与本地超时融合（`AbortSignal.any`）中止在途 `fetch`；修 `.webp → image/webp`；读取一致的 `maxDepth`。
3. **升级 `net-guard.ts` 与流式下载工具**：
   - 将 `privateIPv6()` 改为标准 128 位 8×16bit 词解析（先剥离 `%zoneId`），完整覆盖 loopback(`::1`)、unspecified(`::`)、IPv4-mapped(`::ffff:0:0/96`)、IPv4-compatible(`::/96`)、NAT64(`64:ff9b::/96`, `64:ff9b:1::/48`)、6to4(`2002::/16`)、Teredo(`2001::/32`)、ULA(`fc00::/7`)、link-local(`fe80::/10`)、site-local(`fec0::/10`)、multicast(`ff00::/8`)；
   - 在 `net-guard.ts` 提供统一的 `readResponseBytesBounded(res, maxBytes)` 流式限流读取器（超限立即 `reader.cancel()` 并抛错），替换 `media-ingest.ts` 与 `meme-command.ts` 的裸 `res.arrayBuffer()`。

### 4. 必补单测
- `net-guard` 拒绝 `[::7f00:1]`、`[64:ff9b::127.0.0.1]`、`[2002:7f00:0001::1]`、`[fe80::1%eth0]`，放行 `[2606:4700:4700::1111]` 与 `[fc0::1]` 不误杀（注意 `0fc0::1` 非 `fc00::/7`）。
- `readResponseBytesBounded` 面对无 `Content-Length` 的 chunked 超大流在达到 `maxBytes` 时立即中断。
- `ext-sandbox` 在 `signal.abort()` 后立即取消在途请求；`.webp` 返回 `image/webp`。

---

## P1.3 认知隐私墙、Distiller / Recall / Supersede 与 MediaVault 隐私与数据止血

### 1. 核验到的真实缺陷
1. **Distiller 提示词注入提权 + 跨会话伪造关联边 + 稳定性缺陷**（`src/ledger/distiller.ts`、`src/ledger/supersede.ts:315-327`）：
   - `distiller.ts:167-171, 311` 直接把 LLM 输出的 `block.visibility`（可注入 `'public'`）落库，击穿 `PrivacyWall`；
   - `sourceAtomIds()`、`insertRelation()`、`applySupersede()` 均未校验 `AND scope_key = ?`，可跨会话挂边；
   - `distiller.ts:237` `2 ** (attempts - 1)` 无上限（可锁死一整年/变 `Infinity`）；缺 per-scope 并发锁；单个幻觉 `targetAtomId` 导致整批事务回滚进入烧 Token 死循环；`claim.confidence` 被 `parseOutput` 静默丢弃；`NaN` usage 导致 `recordUsage` 崩溃。
2. **Recall & Supersede 数据与索引缺陷**（`src/ledger/recall.ts`、`src/ledger/supersede.ts`、`src/ledger/indexes.ts:407-427`）：
   - `recall.ts:446-455` 第 1 条命中超过 `charBudget` 直接 `break`，返回 0 条结果；
   - `recall.ts:419-440` `byAuthor` 去重未带上 `scope_key`，私聊跨群召回时误删另一群记录；
   - `recall.ts:228-237` `loadAliasExpansion` 忽略 30 天 TTL 且 1 字符别名全匹配；
   - `supersede.ts:346-357` + `indexes.ts:407-427`：`rollbackSupersede` 维度变化后必抛错，且对仍存在其他 `SUPERSEDES` 边的原子误重索引。
3. **MediaVault & Studio API 隔离与功能缺陷**（`src/runtime/media-vault.ts`、`src/studio/media-api.ts`、`src/studio/cognitive-api.ts`）：
   - `media-vault.ts:706-708` 全局 SHA-256 去重把私聊图片及 caption 暴露到群聊；
   - `media-api.ts:584` / `media-vault.ts:1073` `export?scopeKey=global` 必 400；
   - `media-api.ts:237, 262` Studio “全部媒体”搜索默认 `global` 丢掉群/私聊资产；
   - `media-api.ts:456-458` 上传到 `:private:` 默认写 `group_shared` 导致自己看不见；
   - `media-vault.ts:1245` `importBundle` 未校验 `mime` 合法 HTTP 头字符；`prune()` 先删磁盘后删 DB 且 `exportBundle()` 无 ENOENT 兜底；
   - `cognitive-api.ts:186, 581, 811, 893, 946`：`decodeURIComponent` 未 `try/catch`（500）、`metrics` 无界 `SELECT * FROM turn_traces`、`claims`/`followups`/`proactive` 补齐 scope/visibility 校验。

### 2. 目标文件
- `src/ledger/{distiller,recall,supersede,indexes}.ts`
- `src/runtime/media-vault.ts`
- `src/studio/{media-api,cognitive-api}.ts`
- `tests/ledger/*.test.ts`、`tests/runtime/media-vault.test.ts`、`tests/studio/*.test.ts`

### 3. 详细改造方案
1. **Distiller 安全与容错**：
   - `applyCoreBlocks()` **彻底忽略 LLM 输出的 `visibility`**，强制写 `scopeVisibility(scopeKey)`；
   - `sourceAtomIds()`、`insertRelation()`、`applySupersede()` 全部强制校验 `AND scope_key = ?`；
   - 增加 per-scope 进程内串行锁（`inFlightScopes: Set<string>`，重复触发跳过）；
   - 退避上限封顶 `MAX_BACKOFF_MS = 24 * 60 * 60 * 1000`（24h）；
   - `applySupersede` 单条目标不存在/跨 scope 时记录 warn 并跳过该条，绝不回滚整批 cursor；
   - `parseOutput` 保留并 clamp `confidence` 到 `[0, 1]`；`recordUsage` 用 `Number.isFinite` 清洗 `promptTokens`/`completionTokens`。
2. **Recall & Supersede**：
   - `recall.ts:446` 将超预算 `break` 改为 `continue`（若首条自身超预算且 `hits.length === 0`，截断该条首部至 `charBudget` 而非空手而归）；
   - `byAuthor` 键改为 `${hit.scopeKey}:${hit.authorId}`；
   - `loadAliasExpansion` 加 `last_seen >= now - 30d` TTL、`LIMIT 200` 且忽略 `< 2` 字符的短别名；
   - `rollbackSupersede` 执行 `DELETE FROM links` 后先查该 `dst_id` 是否 `is_active = 1`，仅当激活才重索引；`restoreAtomVector` 先比对 `row.dim === currentHotDim`，不匹配则跳过并记日志。
3. **MediaVault & Studio**：
   - `media_assets` 去重逻辑改为按 `(sha256, scope_key)` 独立元数据记录（底层 blob 文件仍按 `sha256` 内容寻址共享磁盘字节，零磁盘翻倍，彻底隔离 `scope_key`/`visibility`/`caption`）；
   - 修 `export?scopeKey=global` 白名单豁免；修 `:private:` 上传默认 `visibility = 'private'`；修 Studio 管理员视角“全部媒体”搜索；
   - `importBundle` 用 `/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i` 校验 `mime`；`prune()` 改为先删 DB 行再删除无其他行引用的孤儿 blob，且 `exportBundle()` 对缺失 blob 记录 warning 跳过而非崩溃；
   - `cognitive-api.ts` 与 `media-api.ts` 的 `decodeURIComponent` 统一包裹 `try/catch → 400`；`GET /api/cognitive/metrics` 仅投影统计列并加 `LIMIT 20000`；补齐 `claims` 的 `visibilityReadableInScope` 与 `followups`/`proactive` 校验。

### 4. 必补单测
- Distiller 收到注入 `{"coreBlocks":[{"key":"k","content":"secret","visibility":"public"}]}`（私聊 scope）→ 落库强制为 `'private'`，其他 scope 不可见；跨 scope `sourceSeqs` / `targetAtomId` 被拦截且不回滚正常 claims。
- `recall` 首条命中 3000 字、第 2 条 200 字、`charBudget = 2000` → 绝不返回空集。
- 私聊与群聊上传同一张图（同 SHA-256）→ 各自拥有独立 `scope_key` 与 `caption`，私聊描述绝不泄漏到群聊。

---

## P1.4 工具执行链、审批队列、治理门控与安全门控止血

### 1. 核验到的真实缺陷
1. `src/engine/tool-registry.ts:325-395`：`pre-execute` 抛错/超时 fail-open；预取消 `abortFromCaller()` 早于 `addEventListener` 竞态且仍跑 `hooks.pre`；15s 执行计时器吞掉人工审批时间；`hooks.pre` 与 `approval.request()` 未接 `signal`；0ms 抢断不给清理时间。
2. `src/plugins/approval/index.ts:152-192`：`listPending()` 永久置 `queueWatched = true`；`answerers` 返回 `'unavailable'` 通过 `Promise.race` 秒杀人工审批；`decide()` `void reason;` 丢弃原因；默认 120s 撞看门狗。
3. `src/engine/nodes/governance-gate.ts:58-90`：`same_sender_window` 在 `rateLimitPerMin` 与 `wakeMode` 之前返回 `allow`，与 `governance/index.ts:235-237` 矛盾。
4. `src/engine/nodes/safety-gate.ts:21-27`：漏扫 `impulse.quoted?.text` 与 `impulse.enrichedText`。
5. `plugins/ext-session-rules.ts:148-181`：`disabledPlugins` 仅在 `TurnRule` 生效，被 `ext-subagent.ts:165-183` 与斜杠直通（`pipeline.ts:294-317`）双双绕过；`/reset` 发 `bot/session-reset` 全仓零监听者却假称“已重置”。

### 2. 目标文件
- `src/engine/{tool-registry,tool-interception,pipeline}.ts`
- `src/plugins/approval/index.ts` & `src/plugins/webui/approval-routes.ts`
- `src/engine/nodes/{governance-gate,safety-gate}.ts`
- `plugins/ext-session-rules.ts` & `plugins/ext-subagent.ts`（交集过滤，仅 10 行）
- `src/contracts.ts`（扩展 `pre` 钩子可选 `signal?: AbortSignal`）

### 3. 详细改造方案
1. **`ToolRegistry.executeViewCore`**：
   - 入口首行预取消短路：`if (signal?.aborted) throw new Error('工具执行已取消');`（不跑 `pre`、不启 timer）；
   - `hooks.pre(view.entry, args, event, signal)` → `approval.request({ ..., signal })` 在工具执行计时器**之外**运行；抛错或超时一律 **fail-closed** 抛 `ToolDeniedError`；
   - 仅在 `execute` 本体期间启动 `view.timeoutMs` 计时器（先挂监听再判 `aborted`）；超时/取消时先 `controller.abort()` 并给 `cleanupGraceMs = 1500`（单测可传 `0`）协作清理宽限期，再强制抛出；`finally` 清 timer 后再跑 `hooks.post`。
2. **`ApprovalService`**：
   - 用 `activeWatchers > 0 || (now() - lastListPollAt <= 15_000)` 替代永久 `queueWatched`；
   - `answerers` 链仅对 `'allowed-once' | 'rejected'` 决定性结果结束竞速；全员 `'unavailable'` 且 `waitsForHuman === true` 时继续等待 `humanDecision`；
   - 保留并透传 `reason` 至 `approval/decided`；`defaultTimeoutMs` 调整为 `60_000`。
3. **`GovernanceGate` & `SafetyGate`**：
   - `governance-gate.ts` 将 `rateLimitPerMin` 提至 `same_sender_window` 之前，`same_sender_window` 永不豁免 `denied` / `command_only` / `rateLimitPerMin` / `strangerPrivateDailyLimit`；
   - `safety-gate.ts` 合并扫描 `impulse.text`、`impulse.quoted?.text`、`impulse.enrichedText`。
4. **`ext-session-rules` 封堵双绕过 + 修 `/reset`**：
   - 在 `pipeline.ts:handleControl`（斜杠执行前）暴露/调用规则校验，若斜杠归属插件在会话 `disabledPlugins` 中直接拒绝；
   - `ext-subagent.ts:resolveSubTools` 与当前会话规则（`disabledPlugins` / `allowedTools`）求交集；
   - 删除或真实接线 `/reset`：将 `bot/session-reset` 改为真实推进当前 `scopeKey` 的工作记忆游标/清除会话临时上下文（或在 `turn_traces`/会话元数据记录 `resetAtSeq` 供 `WorkingMemory` 过滤），绝不再返回虚假成功。

### 4. 必补单测
- `ToolRegistry` 预取消不调 `pre`、`pre` 抛错必抛 `ToolDeniedError`、`pre` 等 200ms 不触发 100ms 执行超时、`/stop` 中止挂起审批。
- `ApprovalService` `answerer` 返回 `'unavailable'` 不杀 `humanDecision`；`listPending` 15s 过期立即 fail-closed；`reason` 进审计。
- `SafetyGate` 拦截引用与语音转写违禁词；`GovernanceGate` 连聊窗内超限必拦截；`disabledPlugins` 同时拦住斜杠与子代理。

---

## P1.5 `ext-mcp-skills` 密钥防漏 + `proactive/reply.ts` 召回丢失修复

### 1. 核验到的真实缺陷
1. `plugins/ext-mcp-skills.ts:282-302, 451, 485, 509-541, 665, 712, 744`：`POST /mcp`、`sync`、`ping` 返回未脱敏 `server.headers`；`mcpRpc` 3xx 重定向跨源透传密钥头；`load_skill` 重置策略后永久失联；`McpToolConfig.resident` 无效；同步远端工具无数量/描述长度上限；`SKILL.md` 无大小/符号链接限制；`web/src/views/McpSkillsPanel.tsx:119` 响应字段名不匹配。
2. `src/engine/proactive/reply.ts:77-96`：`workingMemory.assemble` 产出的 `segments[2]`（召回记忆 + `### 跟进计划`）与 `segments[3]` 被完全丢弃，未传给 `llm.chat`。

### 2. 目标文件
- `plugins/ext-mcp-skills.ts` & `web/src/views/McpSkillsPanel.tsx`
- `src/engine/proactive/reply.ts` & `src/kernel.ts`
- `tests/plugins/mcp-skills.test.ts`、`tests/engine/proactive-reply.test.ts`

### 3. 详细改造方案
1. **`ext-mcp-skills.ts`**：
   - `POST /mcp`、`sync`、`ping` 全部改为返回 `publicServer(server)`（绝不回传明文头），且 `sync` 同步返回 `{ ok: true, server: publicServer(server), toolsCount, added, removed }` 对齐前端 `McpSkillsPanel.tsx:119`；
   - `mcpRpc` 重定向若 `nextUrl.origin !== currentUrl.origin`，剥离 `authorization` / `cookie` / `x-api-key` 等敏感头；复用 `src/runtime/net-guard.ts` 语义修复 `192.2`/`198.51`/`203.0` CIDR 笔误；
   - `load_skill` 在注册时直接声明 `resident: true`（或配置稳定 `triggers`）防止策略重置后失联；尊重 `McpToolConfig.resident`；
   - 远端同步硬上限：单服务最多 64 个工具、单工具 `description` 截断 1000 字符、禁止 `< 2` 字符的自动 trigger；`SKILL.md` 限制 ≤ `64KB` 且经 `fs.realpathSync` 锁死在技能目录内，对技能名/描述剥离反引号与控制字符防注入。
2. **`proactive/reply.ts`**：
   - 传入 `[frame.segments[2]?.text ?? '', frame.segments[3]?.text ?? '', PROMPT_HEAD].filter(Boolean).join('\n\n')` 给 `llm.chat`；可选接收 `residentTools` 保持与主链一致的 S1 前缀。

---

## P1.6 `boot.mjs` 安全模式修复与 `embed-worker` OOM/冷启动止血

### 1. 核验到的真实缺陷
1. `boot.mjs:29, 65, 125, 174-179` & `src/plugins/webui/console-routes.ts:34`：15 秒健康定时器将 `state.safeMode = false` 清零（破坏安全模式防崩溃循环）；第 3 次崩溃退避误算为 2s 而非 `SAFE_MODE_BACKOFF_INITIAL_MS(5s)`；`.boot-state.json` 放在子进程可写 `data/` 目录；`console-routes.ts:34` 读错文件名 `boot-state.json`。
2. `src/workers/embed-worker.ts:73-87` & `src/plugins/embed-builtin.ts:115, 217-224`：worker 无推理串行队列（并发 ONNX 推理易 OOM）；60s `embedJobTimeoutMs` 同时覆盖 568MB 模型首次冷下载，下载超 60s 反复杀 worker 陷入死循环。

### 2. 目标文件
- `boot.mjs`（严格遵守冻结原则：仅最小精准修 Bug，不扩张功能）
- `src/plugins/webui/console-routes.ts`
- `src/workers/embed-worker.ts` & `src/plugins/embed-builtin.ts`
- `tests/boot-state-machine.test.ts`、`tests/embed-builtin.test.ts`

### 3. 详细改造方案
1. **`boot.mjs`**：
   - 删除第 125 行覆盖 `state.safeMode = false`，完全遵循 `boot-state-machine.mjs:markHealthy()` 语义（仅重置 `crashCount` 与 `backoffMs`，`safeMode` 仅由显式运维命令/重启退出）；
   - 第 174 行首次跨过 `CRASH_THRESHOLD` 时强制取 `Math.max(SAFE_MODE_BACKOFF_INITIAL_MS, ...)`；
   - 将状态文件默认路径支持独立环境变量/目录（如 `KENSHIO_BOOT_STATE_PATH` 或宿主外侧只读目录），并修正 `console-routes.ts:34` 为 `.boot-state.json`。
2. **`embed-worker` & `embed-builtin`**：
   - 在 `embed-worker.ts` 维护单尾 Promise 串行链 `queue = queue.then(...)`，确保同时最多跑 1 次 ONNX 推理，杜绝并发内存峰值 OOM；
   - 在 `embed-builtin.ts` 区分 `modelInitTimeoutMs`（默认 `600_000` = 10 分钟，覆盖首次下载）与单次推理 `embedJobTimeoutMs`（`60_000`），且在 worker 发出 `ready` 信号后再启用 60s 单次推理超时。

---

## 本阶段随代码同 PR 同步更新的现网文档

- `README.md`、`docs/architecture/webui.md`：更新默认 `127.0.0.1` + `KENSHIO_WEBUI_TRUSTED_HOSTS`、单一 Carrier 门禁。
- `docs/architecture/runtime.md`、`docs/architecture/memory-ops.md`：更新 `SafetyGate` 引用/富化扫描、`ToolRegistry` fail-closed 与审批计时器分离、`MediaVault` 按 `(sha256, scope_key)` 隔离、Docker 沙箱独立 runner UID 隔离。
- 若修改了 `src/contracts.ts`，运行 `npm run docs:contract` 刷新 `docs/PLUGIN-CONTRACT.md`。
