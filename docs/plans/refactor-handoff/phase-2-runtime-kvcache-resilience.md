# Phase 2：核心引擎地基（统一超时 + KV-Cache 真命中 + 推理防爆 + LLM 容错）

> **前置依赖**：Phase 1（尤其是 P1.3、P1.4、P1.5）  
> **并行策略**：先完成 **P2.1a（新建 `src/engine/timeout.ts`）**，随后 P2.1b、P2.2、P2.3、P2.4 可 4 路并行（注意 `reason-loop.ts` 与 `turn-runner.ts` 按工作流边界清晰分工或顺序合并）。  
> **验收门禁**：KV-Cache 稳定前缀单测 + 故障/超时注入单测 + `npm run check` 全绿。

---

## P2.1 统一 `src/engine/timeout.ts`、超时层级重排与 `TurnRunner` 全节点取消点

### 1. 现状与根因
- 全仓存在 5 套手写超时（`tool-registry.ts`、`reason-loop.ts`、`turn-runner.ts:queryEmbeddingForRecall`、`reply-format.ts:withTimeout`、`embed.ts`），行为不一致且部分 timer 未 `.unref()`。
- `actor.ts:36` `DEFAULT_ACTOR_TIMEOUT_MS = 120_000` 与 `reason-loop.ts:78` `llmTimeoutMs = 120_000` 完全撞车；`actor.ts:227` 在 `stopGrace` 误填 `startedAt: now()`（耗时报 0ms）；强杀结算后立刻 `pump()` 会并发跑新旧回合。
- `turn-runner.ts:492-808` 各节点之间从未检查 `signal.aborted`，`/stop` 后仍可走到 `atomic_commit` 发出消息；`reason-loop.ts:200-207` 工具中途取消会先发射虚假 `tool_end` 错误。

### 2. 目标文件
- **新增** `src/engine/timeout.ts`（~90 行，无外部依赖）
- `src/engine/{actor,turn-runner,reason-loop,tool-registry,reply-format}.ts`
- `src/contracts.ts`（`TurnTraceRecord['outcome']` 新增 `'aborted'`）
- `tests/engine/{timeout,actor,turn-runner}.test.ts`

### 3. 详细改造方案
1. **新建 `src/engine/timeout.ts`（借鉴 DSH `dsh-timeout`，遵守 `erasableSyntaxOnly` 禁参数属性）**：
   - `TimeoutReason extends Error`（显式声明 `readonly code: string; readonly timeoutMs: number`）；
   - `timeoutOf(signal, code)`：精准识别指定阶段超时（与外部用户取消区分）；
   - `createDeadline(upstream, timeoutMs, code)`：融合 `AbortSignal.any`，timer 自动 `.unref()`，提供 `dispose()`；
   - `createIdleWatchdog(upstream, idleMs, code)`：仅在等待下一流帧期间计时，支持 `pulse()`（SSE 心跳/注释复位）与 `raceNext(promise)`。
   - 替换全仓 5 处手写超时。
2. **重排 3 层超时阶梯**：
   - `LLM_STREAM_IDLE = 60_000`（单流空闲）< `llmTimeoutMs = 150_000`（单次 LLM 调用硬上限）< `DEFAULT_ACTOR_TIMEOUT_MS = 300_000`（外层 Actor 兜底看门狗）。
   - 修复 `actor.ts:227` 使用真实的 `startedAt`；看门狗触发 `abort()` 后留 `stopGraceMs`（5s）等待协作收尾。
3. **`TurnRunner` 节点取消检查点 & `reason-loop` 取消卫生**：
   - 在 Node 5（前后）、Node 6 前、Node 7 前、Node 8（`atomic_commit` 前）及 `bucket.jobs` 循环中统一检查 `if (signal.aborted) { finish(trace(), 'aborted', 'aborted'); return; }`；
   - `reason-loop.ts:200` `catch` 首行先判 `if (signal?.aborted)`，立即返回 `{ ..., aborted: true }`，不发虚假工具错误。

---

## P2.2 让 4 段式 KV-Cache 真正命中（S1/S2 拆分 + S1 净化 + 清理死代码）

### 1. 现状与根因
1. `working-memory.ts:247` 把 `s1 + s2` 拼成单一 `stablePrefix` 塞给 `systemPrompt`，而 `frame.segment1` 在全仓**零处被消费**；每轮新消息改 `s2` 尾部 → Anthropic 唯一断点 100% 未命中；超过 12 条后 `s2` 顶部逐行滑出 → OpenAI/DeepSeek 隐式前缀也从字节 0 失效。
2. `anthropic-driver.ts:83-108` 与 `gemini-driver.ts:83` 扫描 `<ephemeral_context>` 是 v1 死代码（v2 全仓零处输出）。
3. **S1 内部 4 处击穿与双倍计费**：`memeDigest` 混入 S1 中部；常驻工具完整 `JSON.stringify(parameters)` 明文抄进 S1 与 API `tools` 重复计费；`memory_supersede`（`resident + adminOnly`）在群聊中随管理员/群友交替进出 schema 导致乒乓击穿；`reason-loop.ts:111, 132` 在 `isFinalTurn` 删掉 `tools` 在上下文最长的一轮击穿缓存。
4. `working-memory.ts` 每次 `assemble()` 重复 `createPrivacyWall(db)` 两次、`localeCompare` 依赖 locale、S4 仅输出裸 UTC ISO 时间；`LlmService` 未暴露已发现的 `contextWindow`；`turn-runner.ts:659-662` 的 `contextSlots` 无字符上限。

### 2. 目标文件
- `src/contracts.ts`（`ChatRequest` 增 `systemBlocks?: readonly { text: string; cache?: boolean }[]`、`toolChoice?: 'auto' | 'none'`；`LlmService` 增 `resolveModelInfo`）
- `src/ledger/working-memory.ts`
- `src/engine/{turn-runner,reason-loop,tool-registry}.ts`
- `src/engine/proactive/reply.ts`
- `src/plugins/llm-router/{anthropic-driver,gemini-driver,openai-driver,ollama-driver,index}.ts`
- `tests/ledger/working-memory.test.ts`、`tests/llm-protocols.test.ts`

### 3. 详细改造方案
1. **净化 S1（`working-memory.ts`）**：
   - 将 `createPrivacyWall(db)` 提升到工厂闭包内实例化一次；
   - `memeDigest` 从 S1 移至 S3（`auto_memory`）；
   - 原生支持 `tools` 的模型不再在 S1 重复序列化 `JSON.stringify(tool.parameters)`（仅当 `!capabilities.tools` 回退输出）；
   - `selectForRequest` 对 `resident: true && adminOnly: true`（如 `memory_supersede`）保持同 `scopeKey` 工具声明稳定，权限拦截留在执行期 `pipeline.runTool`；
   - 排序统一改用 code-unit 比较 `(a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)`。
2. **拆开 S1 与 S2 + S2 量化高水位淘汰**：
   - `systemPrompt` 只放纯净 `frame.segment1.text`，并传 `systemBlocks: [{ text: frame.segment1.text, cache: true }]`；
   - S2（`recent_window`）移出 `systemPrompt`，作为 `messages[0]`（独立 `user` 历史消息块，Anthropic 在此打第 2 个 `cache_control` 断点），S3 + S4 作为紧随其后的 `user` 消息；
   - 按 `scopeKey` 维护 `windowFloorSeq`：仅在超过 `recentCharBudget` 或 `activeLimit` 时一次性推进 ~30%（批量踢出 3–4 条最旧消息），在下次触顶前的多轮内 S2 顶部字节 100% 稳定；
   - S4 时间戳格式化为带本地时区（如 `2026-12-02 10:30:15 +08:00`）+ 距上条消息间隔。
3. **删死代码 & 修 `isFinalTurn` & 暴露容量**：
   - 删除 `anthropic-driver.ts` / `gemini-driver.ts` 的 `<ephemeral_context>` 死扫描，直接按 `req.systemBlocks` 和历史消息边界打 `cache_control`；
   - `isFinalTurn` 保持 `tools: toolSchemas` 完全不变，改传 `toolChoice: 'none'`（并在循环内拒绝对末轮返回的任何 tool call 执行）；
   - `LlmService.resolveModelInfo(task, model?)` 返回 `{ uid, contextWindow?, maxTokens?, capabilities }`；`slotText` 设硬上限（默认 `3000` 字符，按 `contextWindow` 缩放）；
   - 将 `cachePrefixHash = sha256(segment1 + toolSchemas).slice(0, 16)` 写入 `turn_traces.parameters`。

---

## P2.3 推理循环防爆套件、IM Token 估算与畸形工具参数隔离

### 1. 现状与根因
- `reason-loop.ts:71-73` 仅靠 `clampText(output, 8000)` 头部硬截断（丢末尾错误栈/结论），无落盘、无单轮历史修剪、无防重复死循环提醒、无步数软着陆；
- 4 个驱动把非法 JSON 工具参数包装成 `{ _raw }` 喂给工具执行，且 `finishReason === 'length'`（`max_tokens`）不剥离残缺 `toolCalls`；
- `turn-runner.ts:695` `Math.ceil(chars / 4)` 在中文/Emoji/多模态场景严重失真；`reason-loop.ts:165-169` 未保留 `result.reasoning`（影响 DeepSeek Reasoner 多轮工具调用）。

### 2. 目标文件
- **新增** `src/engine/token-estimate.ts`
- **新增** `src/engine/tool-spill.ts`
- **新增** `src/engine/repeat-tool-guard.ts`
- `src/engine/{reason-loop,turn-runner}.ts`
- `src/plugins/llm-router/{openai-driver,anthropic-driver,gemini-driver,ollama-driver}.ts`
- `src/contracts.ts`（`ChatResult.finishReason`、`ToolCall.parseError`、`ChatMessage.reasoning`）

### 3. 详细改造方案
1. **IM 感知 Token 估算（`src/engine/token-estimate.ts`，借鉴 AstrBot）**：
   - CJK × `0.6`、Emoji（`\p{Extended_Pictographic}`）× `2.0`、其余字符 × `0.3`、图片 `765`、音频 `500` + `toolCalls` JSON 估算。替换 `turn-runner.ts:695`。
2. **Spill + 单轮零成本 Pruner + 旧图降级（`src/engine/tool-spill.ts`，借鉴 DSH）**：
   - **Spill**：单条工具输出超过 `toolResultMaxChars(8000)` 时落盘至 `data/cache/tool-spill/<turnId>-<callId>.txt`（由现有 `pruneCacheDirectory` 自动 GC），内联保留 **首 60% + 省略行数/路径提示 + 尾 40%**；
   - **单轮零成本 Pruner**（绝不调 LLM 摘要）：每轮 LLM 调用前估算 `system + messages`，超 `floor((contextWindow - reserved) * 0.78)` 时：
     - Pass 1：将非最新 1 轮的历史图片块降级为 `[历史图片已卸载: <ref>]`；
     - Pass 2：从旧到新将历史长 `role:'tool'` 原地压为首 600 + 尾 400 字符（保留最新 1 轮工具输出完整）；
   - **400 溢出自愈**：捕获 `CONTEXT_OVERFLOW` 后强制执行一次 Pass 1+2 裁剪并自动重试 **1 次**。
3. **解耦防死循环（`src/engine/repeat-tool-guard.ts`，借鉴 DSH）+ 软着陆（借鉴 AstrBot）**：
   - 用深键排序 `canonicalJson(args)` 追踪同参连续调用，第 **3 / 5 / 8** 次追加温和提醒（支持轮询工具豁免），不粗暴报错中断；
   - `maxToolTurns >= 4 && turn === maxToolTurns - 1` 时追加软着陆提示。
4. **畸形参数 & `max_tokens` 截断隔离 + `reasoning` 保留**：
   - 4 个驱动归一化 `finishReason`；`finishReason === 'length'` 时**直接剥离全部 `toolCalls`**；
   - 工具参数 JSON 损坏或非 plain object 时设置 `ToolCall.parseError`，`reason-loop.ts` **绝不执行 `pipeline.runTool`**，回传结构化纠错提示给模型自纠；
   - 同轮工具循环的 `assistant` 消息保留 `reasoning` 字段，由 `openai-driver` 按需回传 `reasoning_content`。

---

## P2.4 LLM 4 驱动流式资源清理与错误码分级容错

### 1. 现状与根因
- `routing.ts:68-71` 对未知异常（含代码 Bug）默认可重试；`429 insufficient_quota` 与 `content_filter` 在同模白白重试；无 `Retry-After`、无 jitter、无流空闲看门狗；4 驱动缺 `finally { reader.releaseLock() }`；`ollama-driver.ts:147-165` 吞掉 `chunk.error`；`routing.ts:237` 非流式不检查空响应；`decisions-driver.ts` 不接 `signal`；`isAbortError` 不认自定义取消错误；fallback 到无 tools 模型时历史工具消息未扁平化。

### 2. 目标文件
- `src/plugins/llm-router/{routing,openai-driver,anthropic-driver,gemini-driver,ollama-driver,decisions-driver,sanitize,index}.ts`
- `tests/llm-router.test.ts`、`tests/llm-protocols.test.ts`

### 3. 详细改造方案
1. **结构化 `LlmErrorCode`（`as const` 对象 + 字符串联合，禁止 TS `enum`）**：
   - `RATE_LIMIT` / `SERVER`（含 529）/ `TIMEOUT`（含 408 与空闲超时）/ `TRANSPORT` / `EMPTY_RESPONSE`（仅 `!sawEffectiveFrame`）→ **同模指数退避重试**（遵守 `Retry-After` 秒数/HTTP-Date，封顶 `maxDelayMs = 10_000`，加 `±10%` jitter，可被 `signal` 唤醒中止）；
   - `QUOTA`（429 含 quota/balance）/ `CONTENT_FILTER`（仅 `!sawEffectiveFrame`）/ `AUTH`（401/403）/ `CONTEXT_OVERFLOW` / `Retry-After > maxDelayMs` → **跳过同模重试，立即切 fallback**；
   - `ABORTED` / `UNKNOWN`（代码 `TypeError` 等）/ L3 自愈后仍 `INVALID_REQUEST` / `sawEffectiveFrame === true` → **立即终止，不重试不切换**。
2. **4 驱动流清理与协议修复**：
   - 全部接入 `createIdleWatchdog(req.signal, 60_000, 'LLM_STREAM_IDLE')`，SSE 注释/心跳调 `pulse()`；
   - 全部 `reader.read()` 包裹 `try { ... } finally { if (abortedOrFailed) void reader.cancel().catch(() => {}); reader.releaseLock(); }`；
   - `anthropic-driver` 追踪 `sawEffectiveFrame` 并抛 `LlmDriverError`；`ollama-driver` 显式检测 `chunk.error`；`routing.ts` 流式与非流式均做空响应校验；`decisions-driver` 接 `signal`；
   - `sanitize.ts` 对 `!capabilities.tools` 目标模型自动扁平化历史 `assistant(toolCalls)` 与 `role:'tool'` 消息。

---

## 本阶段随代码同 PR 同步更新的现网文档

- `docs/architecture/runtime.md`（§4.1、§6、§7）：更新 S1/S2 真实分离与量化窗口、Spill/零成本 Pruner/防复读/软着陆、`timeout.ts` 超时层级与 `LlmErrorCode` 容错分级。
- 运行 `npm run docs:contract` 刷新 `docs/PLUGIN-CONTRACT.md`（勿手改）。
