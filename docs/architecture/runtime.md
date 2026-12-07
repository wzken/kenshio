# 运行时：显式状态图、隐私墙、端点与工作记忆

> 本文由 `ARCHITECTURE.md` 拆出，**章节号保持原样**（§4–§7），便于旧引用直接定位；内容已全面对齐 Kenshio v2（`ExplicitStateGraph`、`ActorScheduler`、`PlatformManager`、`WorkingMemoryAssembler`）。

## 4. 显式状态图引擎与插件执行（`src/engine/`）

> **v2 变更说明**：v1 阶段由 `pipeline.ts` + `chat-gate.ts` + `content-safety.ts` + `heuristic-context.ts` 组成的隐式优先级钩子链已在 M6 清场。v2 将全部核心控制流收敛为 **8 节点显式类型化状态图** 与 **按 `scopeKey` 串行的 Actor 调度器**。

### 4.1 8 节点显式状态图（`src/engine/graph.ts`）

所有来源的输入（聊天消息、群通知、定时提醒、主动脉冲、重演样本）经适配器与 `PlatformManager` 归一化为标准 `UnifiedImpulse` 后，按 `scopeKey` 进入 `ActorScheduler` 串行队列，并按以下静态拓扑执行（拓扑对象由 `ctx.graph.topology` 导出，直接驱动 Studio Flow Lens）：

0. **Ingress 前置 — `bot/inbound-sanitize`（入站净化）**：
   - `ingress.submit` 在 `handleControl`/`platform.ingest` **之前**广播该事件，监听方可原地清洗 `event.text`；落账、近期现场窗与当前刺激因此共用同一份净化文本（`ext-qq-sense` 用它剥离用户手打的 `<qq_verified_components/>` / `<qq_message_id/>` 伪标签）。该钩子只做平台层已知伪造标记的清洗，不得用于业务改写或阻断（拦截走 `registerGuard`）。
1. **Node 1 — `ingest_enrich`（入库与富化）**：
   - 将有效真人输入写入 `atoms`（`kind='utterance'`，当 `skipMemory=true` 或为斜杠指令时**不写入**聊天记忆）；
   - 消费 `group_decrease` 平台通知，即时删除对应 `member_aliases` 授权；更新 `ProactiveFeedback` 30 分钟反馈窗统计。
2. **Node 2 — `wake_or_pulse_gate`（唤醒与脉冲门控）**：
   - 在配置中心的「唤醒与指令」设置 `wakePrefixes`，默认 `['/']`，多项前缀优先匹配最长项。群聊可发送 `/你好` 唤醒或发送 `/人格` 执行指令；已保存的自定义前缀会继续沿用。`chatWakePrefix` 留空时，群聊也可通过 @ 或回复机器人唤醒。填入 `chat` 后，群聊对话使用 `/chat 你好`，指令仍使用 `/人格`，同名指令优先执行。
   - `privateWakePrefixRequired` 默认关闭，私聊及网页私聊可以直接聊天或输入指令名。开启后，聊天须带完整唤醒前缀，指令须带基础前缀。聊天唤醒后只将剥离前缀的正文交给模型并写入账本，单独发送前缀不会发起推理。群聊中未唤醒的普通消息仍可旁听，主动回复及定时任务继续按各自规则运行。
   - 已注册的同名指令在控制面优先处理，仍执行原有的安全与权限检查，且跳过聊天记忆和模型请求。聊天唤醒命中后用剥离前缀的正文入账和推理，WebChat 仍可按会话设置关闭记忆。
   - 聊天分支检查消息开头的前缀、群黑白名单与冷却；`ignoreAtAll` 开启时过滤 `@全体成员`。`emptyMentionWaiting` 默认开启：群聊仅 `@Bot` 且无正文/媒体时，按 `scopeKey + senderId` 建立 60 秒等待窗口，`emptyMentionWaitingNeedReply` 默认发送一条短提示；同一发送者窗口内的下一条有效消息无需再次 `@` 即可接续，独立 @ 也会消费窗口，显式旁听、机器人/定时任务等非真人合成事件或其他发送者不会消费，WebChat 等带 `humanInput` 的可信合成真人输入可以接续。重复空 `@` 会刷新并替换旧定时器，超时、接续或 TurnRunner 关闭时清理。空 `@` 在建立窗口和发送提示前同样经过治理门控、`pipeline.runGuards` 与出站词表预审；任一门控不通过时不提示、不建窗，后续正文回到旁听。接续消息在治理与安全判定中等同已唤醒。未唤醒的群聊消息进入 `observe_branch`，仅以 `meta.observed=true` 留痕于 `atoms`。
   - **主动脉冲分支**：执行 0-token 硬门控与可解释价值评估（见 §4.3），未过门控静默结束（`halt`），绝不降级成其他动机。
3. **Node 3 — `governance_gate`（治理守卫）**：
   - 执行 `ctx.governance` 规则：会话级 `deny`、陌生私聊日限、`wakeMode`（`command_only` / `at_only` / `always`）、每分钟限流与连聊窗口校验；拦截原因与扣分结构化记入 `turn_traces`。
   - 通过 `evaluateGovernanceGate` 后立即执行 `pipeline.runGuards(event)`：业务插件（含 governance 自身的活跃清单、限流计数与闲置窗口）的 `registerGuard` 在这里串行执行，返回 `false` 即 `halt`；这是 v2.1.11 删除 v1 `dispatch` 后守卫的唯一执行点。
4. **Node 4 — `safety_gate`（内容安全硬节点）**：
   - **绝对不可绕过的内核硬节点**（任何业务插件的 `registerGuard` 均无法覆盖或短路它）；
   - 8 节点主链与斜杠 `handleControl` 共用内容安全判定。入站正文、已有引用文本和已有富化文本先扫描一次。唤醒、治理与初次扫描通过后才展开远程引用并调用媒体富化。新文本复检通过后回填 `atoms.enriched_text`，同步更新 `fts_atoms`。命中时结束回合，仅向私聊、`@Bot` 或回复 Bot 的消息返回安全提示。`alsoUseInResponse` 默认关闭；开启后，`bot/after-llm` 后处理的最终回复（正文、分段、转发节点与 JSON/分享卡片文字）复用同一份 `blockedWords` 再审查一次，命中时整条文本替换为 `safetyReplyText` 并移除分段/转发/卡片内容，把 `sensitive_word_outbound` 写入门控轨迹。同一开关开启时，未经审查的文本增量不再直出：`delta` 一律等待最终审查后随安全回复一次发布，带文本的 `reasoning` / `tool_end` 也先过词表，命中时仅保留不含正文的状态。
5. **Node 5a — `slash_bypass_or_reason_loop`（斜杠 0-Token 直通分支）**：
   - 匹配 `/cmd`（含内核内置 `/人格` 指令及插件注册的 `slashCommand`）且校验 `scope` 与 `adminOnly`（仅认 `ctx.auth.isAdmin`）通过后，**跳过 `compile_working_memory` 与 LLM**，`skipMemory=true`，直通工具执行并脱敏异常；核心 `/stop` 在队列前立即通过 `AbortSignal` 取消同 `scopeKey` 在途生成。
6. **Node 5b — `compile_working_memory` → `slash_bypass_or_reason_loop`（4 段工作记忆 + 多轮推理循环）**：
   - 调用 `WorkingMemoryAssembler` 组装 4 段只读上下文帧（§7），记录各段字符/Token 与 `RecallDebug` 5 路漏斗明细；
   - 多轮 Tool Calling 受 `maxToolTurns` 限制。工具在预取消和权限校验后进入 `tools/guard`。Cordis `ctx.bail` 在首个同步 veto 处停止，守卫和 `tools/pre-execute` 抛错或超时都会拒绝执行。`ask` 仅在 `ctx.approval` 返回 `allowed-once` 后继续。工具执行计时从 `execute` 开始，结束后通过 `tools/post-execute` 审核并截断结果。
   - Token 预算使用 IM 感知估算（CJK 0.6、Emoji 2、其它 0.3，图片 765、音频 500，并计入 `toolCalls`/`reasoning`）；每次调用前以 `floor((contextWindow - reserved) * 0.78)` 为阈值执行零成本 Pruner：先卸载非最新轮历史图片，再从旧到新压缩历史 `role:'tool'` 输出，始终保护最新一轮。捕获 `CONTEXT_OVERFLOW` 后强制裁剪并仅重试一次。
   - 单条工具输出超过 8000 字符时，完整输出按作用域、回合和调用 ID 的摘要落盘到 `data/cache/tool-spill/`。内联保留首 60% 与尾 40%。写盘失败时只显示无路径的截断提示。WebChat 只允许下载当前会话已随消息交付的产物。
   - 同名同参连续调用在第 3/5/8 次追加温和提醒（轮询工具豁免），接近工具轮次上限时追加软着陆提示；`finishReason='length'` 直接丢弃残缺 `toolCalls`，坏 JSON/非对象参数只回传结构化纠错、绝不执行工具，并保留同轮 assistant `reasoning`。
7. **Node 6 — `decorate_effects`（输出装饰）**：
   - 对齐 AstrBot `segmentedReply` 规则（默认阈值 150 字、`regex|word` 切分、`random|log` 发送间隔、`cleanupRule`、含图片或合并转发时不分段、仅首段保留引用与 `@`）；句末标点随气泡保留，围栏代码块内部永不切分，超长无标点文本仅在围栏外兜底切块；
   - `TurnRunner` 将 `DecoratedReply.delaysMs` 原样写入 `OutboundMessage.segmentDelaysMs`；OneBot 适配器在纯文本分段时逐泡发送，泡间等待裁剪到 `0–5000ms`，断连/卸载时通过 `AbortSignal` 取消剩余等待，投递回执只取首泡 `message_id`；
   - 支持 `replyPrefix`、群聊 ≥1500 字自动转为单节点合并转发（`forwardNodes`），以及可选的情绪配图（严格限定 `role='meme' AND review_status='approved'`）。
8. **Node 7 — `atomic_commit`（统一 Effect 投递与原子提交）**：
   - 由 `EffectDispatcher` 统一执行本轮产生的 `KernelEffect`（`reply.send`、`memory.upsert`、`memory.supersede`、`graph.upsert`、`persona.bind`、`followup.schedule`）；
   - `reply.send` 经 `PlatformManager.deliver()` 按 `scopeKey` 路由并按平台能力自动降级；**仅当 `DeliveryReceipt.ok === true` 时**才原子写入回复 `atoms` 并 `ack` 到期跟进任务（投递失败按 `1m/5m/15m/30m` 退避，不写脏记忆）；最终写入 `turn_traces`（含节点路径、4 段 Token、真实 `cached_tokens`、`recallDebug` 与 `effects`）。

### 4.2 Actor 调度、常驻工具与兼容层

- **`ActorScheduler`（`src/engine/actor.ts`）**：按 `scopeKey` 严格串行互斥执行；同 `scopeKey:actorUid` 的连续短碎句默认按 800ms 真合并（逐条 job 仍各写一个 `atoms`，但只启动一次治理/工作记忆/`reason_loop`），携带图片的 `urgent` 消息立即 flush 不等待；聊天消息、群事件、主动脉冲、定时提醒全部走同一队列，彻底消灭抢话与状态竞写。
  - **群内按发送者隔离（`uniqueSession`）**：开启后，群聊使用 `<network>:group:<gid>:<senderId>` 作为内部账本、召回、工作记忆与 Actor 分区 scope，每个群友拥有独立的近期上下文和连聊状态；平台投递、等待窗口、治理规则与隐私授权仍使用原群 scope，回复也写回对应发送者的内部 scope，避免共享群历史串线。
  - **受控 steer**。同用户追问或已鉴权 Bot 管理员的插话可进入 `ActiveRun.steers`，只在工具批次边界消费。消费时复核权限并重跑治理和内容安全。未被消费的追问按普通 followup 接续。单回合最多接收 5 条插话，斜杠指令与旁听消息各走自己的流程。
  - `src/engine/timeout.ts` 统一 deadline、空闲 watchdog 与阶段归因：`LLM_STREAM_IDLE` 60s < 单次 LLM 硬上限 150s < Actor watchdog 300s。超时通过 `TimeoutReason.code` 与外部取消区分，timer 均 `unref()` 并在完成或取消后清理；流空闲 timer 只覆盖等待下一帧，心跳 `pulse()` 复位。
  - Embedding 请求同样使用 `EMBED_CALL` 阶段 deadline 与可中断竞速；超时直接切换候选，外部取消不重试、不 fallback。
  - Actor watchdog 与 `/stop` 触发取消后给 5s 协作收尾，耗时始终从真实启动时刻计算。强制结算只通知调用方，scope 槽位保留到旧 runner 真正退出才继续泵队，避免新旧回合并发；完全不响应取消的 runner 会隔离占用该 scope。
  - TurnRunner 在编译工作记忆前后、推理/装饰前及 `atomic_commit` 前检查取消，桶内后续任务也不再执行；取消回合记为 `outcome='aborted'`，不投递消息。工具取消直接退出推理循环，不产生虚假的 `tool_end` 错误。
  - `turn/started` 前先落一行 `outcome='running'` 的 `turn_traces` 骨架，收尾时 `UPDATE` 同一行；进程崩溃留下的 `running` 行由内核启动时统一标为 `interrupted`，因此中断回合不再在 Trace 中隐身。
- **零模型 `Replay / Fork`（`src/engine/replay.ts`）**：支持基于历史 `impulseId` 发起零模型重演或覆盖参数/人格的分叉干跑（`dryRun: true`）。全流程走完并生成 `outcome='replayed'` 的 `TurnTraceRecord`，但**绝不向真实 `atoms`、`links`、`proactive_feedback` 写任何行，也不调用真实 `PlatformManager.deliver()`**；Studio 指标查询自动过滤 `outcome='replayed'`。
- **5 个内核常驻工具（`src/engine/builtin-tools.ts`，`resident: true`）**：
  - `memory_recall`（深挖远古记录与多跳/私聊跨群回忆，强制过隐私墙）；
  - `memory_save`（显式写入长期 `claim`）；
  - `memory_supersede`（`adminOnly: true`，防普通群友提示词注入恶意覆写他人记忆）；
  - `read_inbound_file`（只读取当前会话经隐私墙授权的入站文本文件）；
  - `send_meme`（`scope: 'all'`，群聊/私聊均可按语义/情绪检索并发送已审核 `approved` 表情包）。
- **「万物皆 LLM Tool」三合一机制**：业务插件通过 `ctx.pipeline.registerTool(spec)` 一次注册即可按需具备斜杠指令（`slashCommand`）、关键词唤醒（`triggers`）与跨插件盲调（`invokeTool`）能力；同名冲突按先到占短名、后者自动降级命名空间别名。
- **`pipeline.ts` 正式服务**：`src/engine/pipeline.ts` 向业务插件提供 `registerTool` / `listTools` / `setToolPolicy` / `invokeTool` / `runTool` / `selectTools` / `runGuards` / `registerTurnRule` / `runTurnRules` / `handleControl`；出站投递与平台动作统一走 `ctx.platform`（`deliver` / `deliverToSession` / `callRawAction`）。v1 的 `dispatch` / `filter` / `decide` / `waitSession`、会话历史表与适配器兼容通道已在 2.1.11 物理删除；`registerGuard` 仅按注册顺序执行，**不再恢复优先级竞争，且绝不允许绕过 `SafetyGate`**。

### 4.3 原生主动引擎与反馈闭环（`src/engine/proactive/`）

v2 废弃了旧版独立插件 `ext-proactive`（及其 `ThreadBook` 与写死 `onebot` 的投递路径），主动发言全面原生融入状态图：

- **跟进即原子**：定时跟进任务直接存为 `atoms` 中的 `Directive(followup)`，支持在对话中通过 `followup.schedule` Effect 创建；`ProactiveScheduler` 扫描到期跟进并合并同 `scopeKey` 同 tick 的多条到期任务为单条脉冲，投递标准 `UnifiedImpulse` 进入 `ActorScheduler` 队列。
- **0-Token 硬门控与四动机（`policy.ts`）**：支持 `watch`、`follow_up`、`chime_in`、`initiate` 四种动机；白名单 `allowedScopes` 为空即全关；完整校验跨零点 `quietHours`（按配置时区）、`suppressedUntil`、`maxUnanswered`、冷却与小时/滚动 24h 配额；`follow_up` 放宽静默与询问冷却阈值但仍受安静时段/配额约束，**门控未过时保留原 `Directive`，绝不退化为 `chime_in`**。
- **可解释 `valueScore` 公式与三模式**：
  ```text
  raw = (willingness / 100) * 0.45
      + min(0.25, max(0, (silenceMinutes - 30) / 180) * 0.25)
      + (hasUnansweredQuestion ? 0.25 : 0)
  valueScore = clamp(raw * (0.7 + 0.6 * rate), 0, 1)   // 反馈率 rate 缺省 0.5（乘子 1.0）
  ```
  生成阶段支持 `local`、`llm`（强制校验 `why_now` 与 `topic_source` 字段，缺失即弃用）与 `decision`（`risk >= 2.5` 一票否决）三模式。
- **全平台投递与 30 分钟反馈窗（`feedback.ts`）**：经 `EffectDispatcher` → `PlatformManager.deliver()` 同时覆盖 `qq:` 与 `web:`；30 分钟窗口内收到真人 `Utterance` 记为 `replied`，超时扫为 `ignored`，自动更新后续 `valueMultiplier`。
- **冷却持久化**：`ProactiveScheduler` 启动时从 `proactive_feedback` 恢复各 `scopeKey` 最近一次主动发言时间，重启后 `nativeLastAt` 不再归零，避免重启即绕过主动发言冷却。

### 4.4 `PlatformManager` 与 OneBot v11 基线（`src/runtime/platform-manager.ts` & `src/plugins/adapter-onebot/`）

- **双轨寻址解耦（换协议不丢记忆）**：传输路由 `endpoint`（`<adapterId>:<chatType>:<targetId>`）与认知记忆域 `scopeKey`（`<network>:group:<gid>` / `<network>:private:<uid>`）彻底分离。`adapter-onebot` 与未来 `adapter-milky` 均声明 `network: 'qq'`，热切换适配器时同一群/私聊的 `atoms`、`member_aliases` 与 `core_blocks` 零迁移无缝续接；`ext-webchat` 声明 `network: 'web'`（`capabilities.streaming = true`，实现 `sendStream`）。
- **能力协商矩阵与降级**：适配器静态声明 `streaming` / `quote` / `forward` / `forwardThresholdChars` / `segmentedReply` / `richSegments` / `actions`；`PlatformManager.deliver()` 按目标适配器能力自动降级（例如不支持 `segmentedReply` 时合并为单条、不支持 `forward` 时退化文本）并返回 `DeliveryReceipt`（含 `degraded` 清单）。
- **公共防护下沉**：统一在 `PlatformManager` 内实现按 `adapterId + messageId` 的 LRU 幂等去重（默认容量 2048）并在提供 `db` 时写入 `inbound_dedupe`（7 天 TTL，重启后仍拒绝重复消息）、入站防自回环（比对 `selfId`）、媒体入站逐项校验（图片/音频 10MB、通用文件/视频 20MB、PDF/ZIP 等 magic bytes 与声明核对、SSRF 防护；坏附件只丢弃当前项，不连坐整条消息）、标准 `PlatformNotice` 归一化（`group_increase` / `group_decrease` / `group_admin` / `group_recall` / `group_mute` / `friend_add` / `friend_remove` / `unknown`），以及受控 `callRawAction`（默认 15s 超时与断连 `rejectAllPending`）。
- **OneBot v11 适配器**：支持正向 WS / 反向 WS / `disabled` 三模式、`Authorization: Bearer <token>` 鉴权、心跳 4000ms 超时与指数退避重连、`get_version_info` 方言识别（NapCat / SnowLuma / Lagrange）及递归引用解析（深度 ≤ 4、图片 ≤ 8；引用/转发图片最多 3 张透传 vision 续轮，仅在模型声明 `vision` 时注入）。
- **动作白名单与入站归一化**：`capabilities.actions` 声明 71 个聊天闭环/群管/文件目录/只读媒体动作，`PlatformManager.callRawAction` 严格按此放行；凭据、进程控制、QQ 空间、闪传与私有流式动作永不进入。入站 `at` 段保留普通提及文本、对 `@全体成员` 置位 `mentionsAll` 并交给 WakeGate 按 `ignoreAtAll` 配置处理；`notify` 保留 `group_name` / `title` / `profile_like` / `input_status` / `gray_tip` 等细分子类型，`profile_like` 优先 `operator_id`、私聊戳一戳兜底 `sender_id`；QQ JSON 分享卡片解析为 `[分享卡片] 标题 | 摘要 | 链接`。

### 4.5 后台任务与模型用量归因（`src/plugins/jobs/` & `src/plugins/llm-router/`）

- **有界终态保留**：`ctx.jobs` 对已结束任务最多保留最近 100 条且 TTL 24h，在途任务永不被淘汰；超出上限按 `finishedAt` 从旧到新回收，避免长期运行进程的 `JobRecord` 无限累积。
- **统一事件流**：`JobService.subscribe(listener)` 只投递三类事件 `registered | output | settled`，事件携带任务快照（`output` 另带增量 `chunk`）；单个监听器抛错会被隔离，不影响任务执行与其余订阅者。
- **幂等投递**。后台任务与普通回复共用 `effect_outbox`。只有明确未发送的投递可重试一次，送达不明则记录 `delivery_unknown` 并抑制重发。后台任务的投递凭据默认保留 30 天，上限 50,000 条。旧 `job_deliveries` 停止写入，默认保留最近 100 条且最多 24 小时。
- **调用方归因**：`ChatRequest.callerId` 可显式覆盖；未提供时按 `task` / `sessionId` 推导为 `chat` / `proactive` / `ext-cron` / `ext-research` / `distill`。`LlmUsage` 同时回传 `callerId` 与 `ttftMs`（首个有效 delta 距本次尝试开始的时间），供观测插件按调用方聚合 Token 与首字延迟。

---

## 5. 群聊与私聊治理规范

### 5.1 契约显式字段

入站事件由 `PlatformManager` 归一化为 `InboundMessage`（并兼容透传 `UnifiedMessageEvent` 字段）：`network`、`scopeKey`、`endpoint`、`chatType`、`targetId`、`messageId`、`senderId`、`senderName`、`senderRole?`、`isAtBot`、`isReplyToBot`、`text`、`media?`（含 `kind='file'` 与清洗后的 `name`）、`quoted?`、`segments?`、`raw?`。`event.files` 在 ingress 归一化为 `kind='file'`，由 `MediaVault` 以 `role='file'` 落库并生成 `[文件 #assetId name (size)]` 标签，模型可调用常驻工具 `read_inbound_file` 读取隐私墙授权的文本附件。

### 5.2 差异化策略矩阵

| 维度 | 私聊模式 (`private`) | 群聊模式 (`group`) |
| :--- | :--- | :--- |
| **唤醒门控 (`wake_or_pulse_gate`)** | 默认直达，开启 `privateWakePrefixRequired` 后须带前缀 | 检查群黑白名单与冷却。消息带聊天唤醒前缀时进入对话。额外聊天前缀留空时也可通过 @ 或回复机器人唤醒 |
| **防回环与高频防护** | `ignoreSelfMessage`（默认 `true`）；`adminBypassWhitelist`（默认 `true`） | 同左；`ignoreAtAll` 默认 `false`，开启后才忽略 `@全体成员`；空 `@Bot` 默认建立 60 秒同发送者接续窗口，超时后回到旁听 |
| **记忆隐私墙** | 写入 `visibility='private'`、`scope_key='<network>:private:<uid>'` | 写入 `group_shared`（`scope_key='<network>:group:<gid>'`）或 `public`；检索见 §5.3 |
| **工具可见性 (`scope`)** | 隐藏 `group` 专属工具，开放 `private` 与 `all` 工具 | 隐藏 `private` 工具，开放 `group` 与 `all` 工具 |
| **管理指令 (`adminOnly`)** | 仅 `ctx.auth.isAdmin` 为真时可见可用 | 同左；群主/群管（`senderRole`）**永不**授予 Bot 管理员权限 |
| **回复形态 (`decorate_effects`)** | 纯净直发图文，不附带引用框与 `@` | 默认 `quote: false`（按适配器配置与 `capabilities`）；≥1500 字自动转单节点合并转发；可选 `segmentedReply`（150 字阈值）拟人分段 |

### 5.3 双重隐私墙（`src/ledger/privacy.ts`）

- **全仓唯一实现**：`src/ledger/privacy.ts` 是全仓唯一的 `PrivacyWall` 实现；`storage-sqlite/privacy.ts` 直接委托给它，严禁任何模块或插件手写过滤条件。
- **Scope 格式校验（fail-closed）**：`PrivacyWall.clause()` 对传入 `scopeKey` 执行严格正则校验（`<network>:(group|private):<id>`）；格式非法或含注入特征时直接输出 `{ sql: '1 = 0', params: [] }`（返回空集），绝不放行非法入参读取 `public` 数据；SQL 表别名参数同样走严格白名单校验。
- **群聊检索**（当前群 `<network>:group:<gid>`）：`visibility = 'public' OR (visibility = 'group_shared' AND scope_key = '<network>:group:<gid>')` —— 严防私聊与其它群内容越界。
- **私聊检索**（当前用户 `uid`）：`visibility = 'public' OR (visibility = 'private' AND scope_key = '<network>:private:<uid>') OR (visibility = 'group_shared' AND scope_key IN <该用户在 member_aliases 中未超 30 天 TTL 的群>)`。收到 `group_decrease` 退群通知时立即删除对应 `member_aliases` 记录，私聊瞬间失去该群跨群召回权限。
- **派生与媒体继承**：`Distiller` 严格按单个 `scopeKey + visibility` 桶独立蒸馏，产物（`claim` / `links` / `core_blocks`）继承来源桶的最高严格度隐私属性；`MediaVault` 的 `ephemeral` 媒体严格绑定原 `scopeKey/visibility`，禁止跨群作为表情包发出。
- **门禁强制**：`tests/ledger/privacy.test.ts` 与 `tests/runtime/media-vault.test.ts` 锁定全部隐私泄漏用例与退群即时收权断言。

### 5.4 Bot 管理员

- `src/plugins/auth.ts` 提供 `ctx.auth.isAdmin(event)`，唯一数据源为 `data/admins.json`（`{ platform: string; uid: string }[]`），可在 WebUI 系统设置维护。
- `senderRole` 仅用于展示与群治理插件参考，任何 `adminOnly` 工具（`/reboot`、`/reload`、`/人格`、`/stats`、`memory_supersede` 等）均只认管理员白名单。

---

## 6. 多协议端点、参数自主发现与插件选模

### 6.1 多端点统一与复合主键

- 内置 4 种协议驱动：`openai`（聚合反代、官方 OpenAI、DeepSeek、本地 `llama.cpp`）、`gemini`、`anthropic`、`ollama`；另有 `builtin` 伪协议承载内置 Embedding（`memory-ops.md` §8.1）。
- 所有模型使用复合唯一键 **`uid = "${endpointId}/${modelId}"`**。

### 6.2 三级模型参数自主发现与自愈

1. **L1 端点元数据直采**：拉取 `/v1/models`、`/v1beta/models`、`/props`（`llama.cpp`）或 `/api/show`（Ollama），提取真实上下文上限（`context_length` / `context_window` / `max_model_len` / `inputTokenLimit` 等）、最大输出（`max_output_tokens` / `outputTokenLimit` 等）、`supported_parameters`、上游声明的思考档位与输入模态。目录内部沿用 `contextWindow`，WebUI/API 视图统一映射为 `contextLength` 并同时返回 `maxOutputTokens`、`supportedParameters`、`reasoningLevels`、`modalities` 与能力布尔值；只有上游缺失对应字段时才退回名称启发式，且探测合并绝不覆盖 `manual: true` 的手动模型条目。
2. **L2 启发式补全**：对只返回裸 ID 的反代网关，按规则补全 `vision` / `tools` / `jsonMode` / `reasoning`、`max_tokens` vs `max_completion_tokens` 与 `supportsTemperature`。
3. **L3 运行时自愈**：遇 `400` 提示不支持 `response_format` 或 `temperature` 等参数时自动剔除字段重试，并将修正后的 `quirks` 写入 `data/model-catalog.json`。

### 6.3 八种任务分工、结构化判断、语音转写与插件选模

- **全局任务角色 (`ModelTaskRole`)**：`chat`、`vision`（含图片时自动升级）、`asr`（语音转写，可选）、`distill`（后台低成本蒸馏/改写）、`judge`（低延迟结构化判断）、`coding`（代码生成与代码类子代理/研究任务）、`embed_text`、`embed_vision`（可选）。
- **语音转写（`ctx.llm.transcribe()`）**：OpenAI 兼容 `POST {baseUrl}/audio/transcriptions`（multipart：`file` / `model` / 可选 `language`、`prompt`）。未绑定 `roles.asr` 时抛可区分的 `AsrNotConfiguredError`；上游 4xx/5xx、超时或 AMR/SILK 等不受支持编码只降级为“无转写”，不阻断入站落库与回复，也不写入空 `enriched_text`。
- **低延迟结构化判断（`ctx.llm.judge()`）**：支持单选（`choice`）、布尔（`boolean`）与 2–10 级评分（`score`）；未单独配置 `judge` 端点时自动回退至 `distill` 角色。调用方须捕获异常并安全降级。
- **插件声明式选模**：插件在 `schema.fields` 声明 `type: 'model'`（可带 `modelFilter`），值类型为 `ModelSlotValue`，调用时传入 `ctx.llm.chat({ model: config.xxx, task })`。
- **参数合并优先级**：`系统安全默认 < 模型库全局 defaultParams < 插件卡片 slot.params < 运行时覆盖`，最终经 `quirks` 过滤后发出。
- **故障分级、流清理与历史净化**：
  - 所有 `llm-router` 共享错误边界（HTTP 状态、传输、流内协议错误）与模型探测错误统一经 `redactLogText` 脱敏，`Bearer` / `sk-*` / `api_key` 等凭据不会进入错误消息或日志；WebUI 扩展路径令牌与管理员会话分表校验，不能作为 `/api/*` 普通会话使用。
  - 四个聊天驱动统一接入 `src/engine/timeout.ts` 的 `createIdleWatchdog`：`LLM_STREAM_IDLE = 60_000ms` 只覆盖等待下一帧，SSE 注释/心跳与 NDJSON 行均 `pulse()` 复位；总超时层级仍为 60s 空闲 < 150s 单次调用 < 300s Actor。
  - 流读取统一 `try/finally`：正常 EOF 只 `releaseLock()`；失败、空闲超时或调用方取消时先 `reader.cancel()` 再释放锁，禁止遗留半开响应体。
  - `LlmErrorCode` 为 `as const` 字符串联合，统一分类入口决定同模重试、切换候选或立即终止：
    - 同模指数退避：`RATE_LIMIT`、`SERVER`（含 529）、`TIMEOUT`（408/流空闲）、`TRANSPORT`、`EMPTY_RESPONSE`（仅零有效帧）。
    - 立即 fallback：`QUOTA`（429 的 quota/balance）、`CONTENT_FILTER`（仅零有效帧）、`AUTH`（401/403）、`CONTEXT_OVERFLOW`，以及 `Retry-After > 10s`。
    - 立即终止：`ABORTED`、`UNKNOWN`（代码 TypeError 等）、L3 自愈后仍 `INVALID_REQUEST`，以及任何 `sawEffectiveFrame=true` 的半成功流。
  - 退避遵循 `Retry-After`（秒数或 HTTP-Date），最终封顶 `10_000ms` 并加 ±10% jitter；sleep 监听 `req.signal`，用户取消可立即唤醒。阶段超时保留 `TimeoutReason` 归为 `TIMEOUT`，不会误判成 `ABORTED`。
  - 流式与非流式响应都拒绝“无 text / reasoning / toolCalls”的空成功；200 内协议错误帧（OpenAI/Gemini/Anthropic/Ollama `chunk.error`）与 `content_filter` 都转为结构化错误，不再被吞成空回答。
  - 发出前按目标模型 `capabilities` 自动清理历史上下文：不支持 `vision` 时降级历史 `image` 块为 `[图片]` 占位；不支持 `tools` 时把 `assistant.toolCalls` 降级为文本标记、把 `role:'tool'` 扁平化为 user 文本，且保留 assistant `reasoning`。
  - 发送给 `vision` 模型前按 `maxImageEdge`（默认 `1280` px）等比缩放压缩图片以节省 Vision Token，本地 `MediaVault`（`data/media/blobs/`）仍保留原始高保真字节。

---

## 7. 4 段式工作记忆与 KV-Cache 策略（`src/ledger/working-memory.ts`）

> **设计取舍说明**：v2 明确放弃高复杂度的「不可变纪元状态机 + `[OVERRIDE]` 补丁 + 云端缓存空闲对齐定时器」，同时废除 v1 `heuristic-context.ts` 的「30→20 头删滑窗 + 原地短句折叠」，采用极简、零 Hack、自然维持 70%–80% 前缀缓存的 **4 段式 `WorkingMemoryAssembler`**：

```text
┌ Segment 1: stable_anchor（纯净 systemPrompt，独立 systemBlocks[0] 边界，Anthropic 在此打 cache_control 断点）
│   • 人格正文（personas.body，禁用时间/群名等动态变量）+ beginDialogs（few-shot 成对起始对话）
│   • 常驻工具 Schema（resident === true，按工具名排序，会话内恒定）
│   • 低频核心记忆块（core_blocks，按 block key 排序）
├ Segment 2: recent_window（近期现场窗，作为 messages[0] 的独立 user 历史块）
│   • 近期活跃交互 + 唤醒前最近 5–10 条（可配 observeLimit）未唤醒群旁听原文（含 enriched_text）
│   • 严格按时间正序追加；触顶时按 scope 一次性推进约 30% 的 windowFloorSeq
├ Segment 3: auto_memory（动态工作记忆尾槽，S2 后紧随的 user 消息）
│   • 置于近期窗之后，绝不破坏 Segment 1–2 前缀缓存
│   • 本地 SQLite <30ms 自动 5 路召回（fts/hot/cold/graph/alias RRF），强制过 PrivacyWall（私聊 0 工具轮次安全带出授权群记忆），自动剔除被 SUPERSEDES 的旧事实，受字符预算封顶
└ Segment 4: current_impulse（当前刺激）
    • 当前消息正文 + 多模态富化结果（图片描述/表情情绪/语音转写/转发摘要）+ 引用上下文 + 本地时区时间与距上条间隔
```

- **为什么将自动召回与动态元信息置于尾部**：主流大模型 API 的前缀缓存（OpenAI 自动前缀缓存 / Anthropic `cache_control`）对前段任何字节变动极其敏感。把人格、常驻工具、`beginDialogs` 与低频 `core_blocks` 固定在 `segment1`，把每轮变化的时间、当前说话人、自动召回记忆放在 `Segment 3 / 4`，无需任何复杂状态机即可自然获得高缓存命中率；且 `Segment 3 / 4` 的临时检索内容**绝不回写进 `atoms` 历史**。
- **S1/S2 真正分离**：`systemPrompt` 只承载 `segment1.text`，同时显式传 `systemBlocks: [{ text, cache: true }]`；S2 作为首条 user 历史消息，Anthropic 在系统块与 S2 边界各打一个缓存断点，绝不把 S2 拼回 system。
- **S1 净化**：`PrivacyWall` 在 assembler 工厂内只实例化一次；`memeDigest` 移到 S3；原生 tools 模型不再在 S1 重复序列化完整参数；`resident + adminOnly` 工具在同一 `scopeKey` 内保持声明稳定、权限在执行期拦截；工具排序使用 code-unit 比较，避免 locale 漂移。
- **S2 量化滑窗**：仅在超过字符预算或 active 条数时批量淘汰约 30% 最旧消息，其余多轮内 S2 顶部字节保持不变；窗口游标为进程内 per-scope 状态。
- **末轮缓存稳定**：`isFinalTurn` 不再删除 `tools`，而是传 `toolChoice: 'none'` 并拒绝执行末轮工具调用；`cachePrefixHash = sha256(S1 + 工具声明).slice(0,16)` 写入回合 trace。
- **工具集稳定性**：业务插件的临时工具按 `triggers` 命中才挂载（适合低频工具）；高频工具应设 `resident: true` 纳入 `Segment 1` 排序列表；独立知识库（`ext-knowledge-base`）仅在需要时挂载。`ext-mcp-skills` 的 `load_skill` 注册时固定 `resident: true`，确保策略重载后仍可发现，且技能正文只在工具调用时读取，不提前污染 `Segment 1 / 2`。
- **Reasoning 历史透传**：同轮 `assistant.reasoning` 在历史消息与 `sanitize.ts` 中始终保留，换模到无 tools 目标时只扁平化 `toolCalls` 与 `tool` 消息，不丢失思考字段；OpenAI 兼容驱动仅在目标 `capabilities.reasoning=true` 时回传 `reasoning_content`，普通 assistant 文本绝不混入推理内容。
- **深层检索**：当需要回顾超出尾部自动召回预算的远古细节或多跳关系时，由模型自主调用常驻工具 `memory_recall`。
