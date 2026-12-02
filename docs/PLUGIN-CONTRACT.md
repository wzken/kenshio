# 插件契约速查（面向大模型 / 新接手者）

> 本文件由 `scripts/gen-plugin-contract.mjs` 从 `src/contracts.ts` **自动生成 + 人工模板**拼装。
> 修改契约后跑 `npm run docs:contract` 更新；`npm run check` 会校验本文件与源码是否同步（不会悄悄腐烂）。

## 0. 一分钟上手

```ts
import { Context, type PluginConfigSchema, type ReplyContent } from '../src/contracts.ts';

export const name = 'ext-example';                 // 插件 id，必须与文件名/目录名一致
export const inject: string[] = ['pipeline'];      // 用数组形式；对象形式只在 pluginManager 归一化后生效
export const schema: PluginConfigSchema = {
  title: '示例插件',
  fields: { enabled: { type: 'boolean', label: '启用', default: true } },
};

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  if (config.enabled === false) return;
  ctx.pipeline.registerTool({ /* 见 §3 */ });
}
```

**五条铁律**（违反会被 `npm run check` 拦下）：

1. 业务插件**不设单文件行数硬上限**（按职责拆分即可；核心模块同样不设行数硬限）；
2. 只能从 `../src/contracts.ts` 导入，**禁止**直接 `import '@deepseek-ai/cordis'`；
3. 所有副作用必须可逆（`ctx.on` / `ctx.effect` / `registerXxx` 返回的 disposer）；
4. 禁止 `child_process` / `worker_threads` / `process.exit` / `createRequire` / `fs.rm*`；
5. 不给插件加运行时依赖（devDependencies 可加）。

## 1. 服务（`ctx.<service>`）

| 服务 | 成员 | 签名 |
| :--- | :--- | :--- |
| LoggerService | forPlugin | forPlugin(name: string): PluginLogger; |
| LoggerService | setLevel | setLevel(name: string, level: LogLevel \| null): void; |
| LoggerService | listLevels | listLevels(): Record<string, LogLevel>; |
| LoggerService | defaultLevel | readonly defaultLevel: LogLevel; |
| ApprovalService | request | request(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome>; |
| ApprovalService | listPending | listPending(): PendingApproval[]; |
| ApprovalService | decide | decide(requestId: string, allow: boolean, reason?: string): boolean; |
| ApprovalService | registerAnswerer | registerAnswerer(answerer: ApprovalAnswerer, priority?: number): () => void; |
| ApprovalService | effectivePolicy | effectivePolicy(sessionId?: string): ApprovalPolicy; |
| ApprovalService | setPolicy | setPolicy(sessionId: string, policy: ApprovalPolicy): void; |
| GovernanceService | getRule | getRule(sessionId: string, chatType: ChatType): GovernanceRule \| undefined; |
| GovernanceService | listRules | listRules(): GovernanceRule[]; |
| GovernanceService | upsertRule | upsertRule(input: Record<string, unknown>): GovernanceRule; |
| GovernanceService | deleteRule | deleteRule(id: string): boolean; |
| GovernanceService | listActive | listActive(): GovernanceActiveSession[]; |
| GovernanceService | defaultRateLimitPerMin | readonly defaultRateLimitPerMin: number; |
| GovernanceService | strangerPrivateDailyLimit | readonly strangerPrivateDailyLimit?: number; |
| GovernanceService | counters | counters?(input: { sessionId: string; senderId?: string; now: number }): GovernanceCounters; |
| JobService | start | start(spec: JobSpec): string; |
| JobService | list | list(filter?: { owner?: string; status?: JobStatus }): JobInfo[]; |
| JobService | get | get(id: string): JobInfo \| undefined; |
| JobService | cancel | cancel(id: string, reason?: string): boolean; |
| JobService | subscribe | subscribe(listener: (event: JobEvent) => void): () => void; |
| PipelineService | newConversation | newConversation(sessionId: string): void; |
| PipelineService | registerGuard | registerGuard( name: string, fn: (event: UnifiedMessageEvent) => boolean \| void \| Promise<boolean \| void>, ): () => void; |
| PipelineService | runGuards | runGuards(event: UnifiedMessageEvent): Promise<string \| undefined>; |
| PipelineService | registerTurnRule | registerTurnRule(rule: TurnRule): () => void; |
| PipelineService | registerTool | registerTool(spec: ToolSpec): () => void; |
| PipelineService | invokeTool | invokeTool(name: string, args: unknown, event?: UnifiedMessageEvent): Promise<string \| ReplyContent>; |
| PipelineService | listTools | listTools(): ToolInfo[]; |
| PipelineService | setToolPolicy | setToolPolicy(name: string, policy: ToolPolicy \| null): void; |
| PipelineService | handleControl | handleControl(event: UnifiedMessageEvent): Promise<boolean>; |
| PipelineService | getSafetyPolicy | getSafetyPolicy?(): { blockedWords: readonly string[]; replyText: string }; |
| PipelineService | runTurnRules | runTurnRules(req: PipelineRequest): Promise<string \| undefined>; |
| PipelineService | selectTools | selectTools( event: UnifiedMessageEvent, decision: Decision, isAdmin: boolean, ): { tools: ToolSpec[]; droppedTools: number }; |
| PipelineService | runTool | runTool( name: string, args: unknown, event: UnifiedMessageEvent, signal?: AbortSignal, ): Promise<string \| ReplyContent>; |
| LlmService | chat | chat(req: ChatRequest): Promise<ChatResult>; |
| LlmService | resolveModelInfo | resolveModelInfo(task: ModelTaskRole, model?: string): ModelInfo; |
| LlmService | judge | judge(req: JudgeRequest): Promise<Record<string, JudgeAnswer>>; |
| LlmService | embed | embed(req: EmbedRequest): Promise<EmbedResult>; |
| LlmService | embedProfile | embedProfile(modality?: 'text' \| 'vision'): EmbedProfile \| undefined; |
| LlmService | transcribe | transcribe(req: LlmTranscribeRequest): Promise<LlmTranscribeResult>; |
| StorageService | db | db: Database; |
| StorageService | dataDir | readonly dataDir: string; |
| StorageService | vecAvailable | readonly vecAvailable: boolean; |
| StorageService | migrate | migrate(owner: string, version: number, ddl: string[]): void; |
| StorageService | getMeta | getMeta(key: string): string \| undefined; |
| StorageService | setMeta | setMeta(key: string, value: string): void; |
| StorageService | cache | cache(owner: string): PluginCache; |
| StorageService | pluginDataDir | pluginDataDir(owner: string): string; |
| StorageService | segment | segment(text: string): string; |
| StorageService | privacyClause | privacyClause(event: UnifiedMessageEvent, alias?: string): { sql: string; params: unknown[] }; |
| StorageService | createVectorTable | createVectorTable(name: string, dim: number, type: 'float' \| 'int8'): void; |
| StorageService | pruneExpiredCache | pruneExpiredCache(): number; |
| StorageService | pruneCacheStorage | pruneCacheStorage(maxMb: number): number; |
| StorageService | pruneWorkspaces | pruneWorkspaces(maxAgeMs: number): number; |
| WebuiService | registerPage | registerPage(page: ExtPage): () => void; |
| WebuiService | isAuthDisabled | isAuthDisabled(): boolean; |
| WebuiService | registerRoute | registerRoute( plugin: string, method: string, subPath: string, handler: (req: WebuiRequest, res: WebuiResponse) => unknown, options?: { maxBodyBytes?: number; |
| WebuiService | registerAction | registerAction( plugin: string, action: { id: string; label: string; run(): Promise<string> }, ): () => void; |
| WebuiService | registerAuthHook | registerAuthHook(fn: (req: WebuiRequest) => Promise<boolean>): () => void; |
| LifecycleService | safeMode | readonly safeMode: boolean; |
| LifecycleService | restartBot | restartBot(opt?: { exitCode?: 42 \| 43; reason?: string; replyTo?: MessageTarget; }): Promise<never>; |
| PluginManagerService | list | list(): { file: string; enabled: boolean; status: 'running' \| 'failed' \| 'disabled' }[]; |
| PluginManagerService | reload | reload(file: string): Promise<void>; |
| PluginManagerService | setEnabled | setEnabled(file: string, on: boolean): Promise<void>; |
| PluginManagerService | snapshot | snapshot(file: string): Promise<string>; |
| PluginManagerService | rollback | rollback(file: string, ts?: string): Promise<void>; |
| AuthService | isAdmin | isAdmin(event: UnifiedMessageEvent): boolean; |
| RecallService | recall | recall(query: RecallQuery): RecallResult; |
## 2. 事件（`ctx.on('<name>', handler)`）

| 事件 | 签名 |
| :--- | :--- |
| bot/inbound-sanitize | 'bot/inbound-sanitize'(event: UnifiedMessageEvent): void; |
| bot/message-observe | 'bot/message-observe'(event: UnifiedMessageEvent): void; |
| bot/platform-event | 'bot/platform-event'(event: PlatformNoticeEvent): void \| Promise<void>; |
| bot/prepare-context | 'bot/prepare-context'(req: PipelineRequest): void \| Promise<void>; |
| bot/after-llm | 'bot/after-llm'( req: PipelineRequest, reply: ReplyContent, meta?: TurnMeta, ): ReplyContent \| null \| void \| Promise<ReplyContent \| null \| void>; |
| turn/started | 'turn/started'(turn: TurnStarted): void; |
| turn/completed | 'turn/completed'(turn: TurnCompleted): void; |
| bot/trace | 'bot/trace'(trace: TraceRecord): void; |
| qq/sense-control | 'qq/sense-control'(request: { op: 'snapshot' \| 'configure' \| 'clear'; config?: Record<string, unknown>; reply(state: Record<string, unknown>): void; }): void; |
| qq/actions-control | 'qq/actions-control'(request: { op: 'snapshot' \| 'audit' \| 'decide'; action?: string; groupId?: string; id?: string; approve?: boolean; /** * 裁决来源（v2.1.10）：由**已 |
| persona/learn-control | 'persona/learn-control'(request: { op: 'summary' \| 'learn' \| 'propose' \| 'clear-samples' \| 'delete-feature'; scopeKey?: string; featureId?: string; personaId?: |
| persona/evolution-submit | 'persona/evolution-submit'(request: { input: Record<string, unknown>; reply(result: string): void; }): void; |
| bot/session-reset | 'bot/session-reset'(sessionId: string): void; |
| bot/before-shutdown | 'bot/before-shutdown'(): Promise<void>; |
| llm/usage | 'llm/usage'(usage: LlmUsage): void; |
| plugin/reloaded | 'plugin/reloaded'(file: string): void; |
| log/entry | 'log/entry'(entry: { level: LogLevel; plugin: string; message: string; ts: number }): void; |
| approval/asked | 'approval/asked'(request: ApprovalRequest & { requestId: string }): void; |
| approval/decided | 'approval/decided'(result: { requestId: string; outcome: ApprovalOutcome; action: string; /** 人工拒绝/批准时填写的原因，原样进入审计事件。 */ reason?: string; }): void; |
| tools/pre-execute | 'tools/pre-execute'(exec: ToolExecution): ToolDecision \| undefined \| Promise<ToolDecision \| undefined>; |
| tools/post-execute | 'tools/post-execute'( exec: ToolExecution, result: string \| ReplyContent, ): ToolResultDecision \| undefined \| Promise<ToolResultDecision \| undefined>; |
| cognitive/atom-appended | 'cognitive/atom-appended'(atom: AtomRecord): void; |
| cognitive/superseded | 'cognitive/superseded'(result: SupersedeResult): void; |
| cognitive/supersede-rolled-back | 'cognitive/supersede-rolled-back'(result: SupersedeRollbackResult): void; |
| cognitive/persona-evolution-proposed | 'cognitive/persona-evolution-proposed'(record: PersonaEvolutionRecord): void; |
| platform/inbound | 'platform/inbound'(message: InboundMessage): void; |
| platform/notice | 'platform/notice'(notice: PlatformNotice): void; |
| platform/delivered | 'platform/delivered'(receipt: DeliveryReceipt): void; |
| media/ingested | 'media/ingested'(asset: MediaAsset): void; |
| media/reviewed | 'media/reviewed'(asset: MediaAsset): void; |
| graph/step | 'graph/step'(step: GraphStepRecord): void; |
## 3. 工具三合一

`registerTool` 同时承担三种入口，按需要填：

| 入口 | 字段 | 触发方式 |
| :--- | :--- | :--- |
| 斜杠指令 | `slashCommand` | 用户发 `/xxx`，0-Token 直通 |
| 启发式唤醒 | `triggers` | 消息命中关键词时才注入 schema 给模型 |
| 模型工具 | `description` + `parameters` | 模型自主调用 |

```ts
ctx.pipeline.registerTool({
  name: 'example_action', slashCommand: 'example', triggers: ['示例'],
  scope: 'all', adminOnly: false, timeoutMs: 15_000,
  description: '一句话说明用途',
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  async execute({ query }, { event, signal }) { /* 把 signal 透传给 fetch/llm */ },
});
```

## 4. 常见坑（都踩过，按次数排序）

| 坑 | 症状 | 正确做法 |
| :--- | :--- | :--- |
| `ctx.logs` 直接取 | `cannot get property "logs" without inject` | 用 `ctx.get('logs')` 或 `pluginLogger(ctx, name)` |
| `inject` 写成对象 | 插件不报错但 `apply` 不执行 | 写成数组 `['pipeline']` |
| 目录形态子模块导入 | 找不到 `../../src/contracts.ts` | 目录插件多一层：`plugins/<id>/x.ts` → `../../src/contracts.ts` |
| 扩展页用 `confirm()` | 沙箱里静默失效 | 用两次点击确认 + 行内状态文本 |
| 扩展页直接 `fetch('/api/...')` | 跨源被拒 | 只用 `window.KenshioBridge` |
| 工具里同步等长任务 | 超时后仍产生副作用 | `ctx.jobs.start()` 后立即返回 |
| 定时器里 `void async()` | 未捕获异常 → 进程退出 | `void fn().catch(log)` |
| 业务 JSON 用 `writeFileSync` | 半截文件被当空数据 | 用 `writeJsonAtomic` |

## 5. 高频方法语义（该用 / 不该用）

> **v2 优先**：新代码先看 v2 核心服务 —— `ctx.cognitive`（认知账本）、`ctx.platform`（统一接入）、`ctx.media`（多模态资产库）、`ctx.actor`（按 `scopeKey` 串行调度）、`ctx.graph`（8 节点状态图）。`ctx.pipeline` 是正式流水线服务（`src/engine/pipeline.ts`）：工具注册/权限链、守卫与**显式回合规则**（`registerTurnRule`）在这里；v1 的 `filter` / `decide` 优先级链与 `bot/reply-committed` 已在 2.1.11 删除。`bot/prepare-context`、`bot/after-llm` 仍作为受控兼容面为存量上下文注入/观测插件保留。

| 方法 / 服务 | 该用 | 不该用 | 错误示例后果 |
| :--- | :--- | :--- | :--- |
| `ctx.cognitive` | 读写认知原子/核心块/人格、`SUPERSEDES` 更替与召回 | 自己拼 SQL 访问 `atoms` / `links` | 绕过隐私墙与更替一致性（`ISOL-01` 禁止），旧事实复活或跨群串台 |
| `ctx.platform` | 发消息、`endpoint` ↔ `scopeKey` 映射、适配器动作 | 写死 `platform: 'onebot'` 或用 sessionId 猜作用域 | 换协议丢记忆、把消息投到错误会话 |
| `ctx.media` | 媒体入库/富化复用/角色（`ephemeral`/`meme`/`pinned`）/GC | 自己往 `data/media` 或临时目录写文件 | 绕过内容寻址去重、角色权限与免 GC 规则 |
| `ctx.actor` / `ctx.graph` | 需要按 `scopeKey` 串行、读取状态图轨迹或 `Replay/Fork` | 自建并发队列、改写图节点顺序 | 与状态图竞争，破坏 0-token 重演与串行互斥 |
| `ctx.pipeline.registerTool` | 需要模型或用户触发的**动作**（发消息、查数据、改状态） | 只是想拦截/改写一条已有消息时 | 用工具做门控会把逻辑塞进模型回路，token 翻倍 |
| `ctx.pipeline.registerGuard` | 前置拦截：按**注册顺序**执行，返回 `false` 即终止 | 在 guard 里做副作用（发送/写库） | `SafetyGate` 先于所有 guard 且不可绕过；guard 内发送会重复回复 |
| `ctx.pipeline.registerTurnRule` | 需要按会话规则覆盖模型/人格/工具白名单（`id` + `resolve(req)`） | 注册多条规则抢优先级或改写不属于自己的字段 | 字段「首个写入者锁定」，不存在 v1 的 priority 抢占；安全拦截请用 guard |
| `ctx.pipeline.registerGuard` | 前置拦截：按**注册顺序**执行，返回 `false` 即终止 | 在 guard 里做副作用（发送/写库） | `SafetyGate` 先于所有 guard 且不可绕过；guard 内发送会重复回复 |
| `ctx.jobs.start` | 任何**可能超过 120s** 的工作（CLI 演进、批量抓取、外部轮询） | 几秒内能完成的查询（直接 await 更快，省调度开销） | 在工具里同步等长任务 → 120s 超时，副作用还在跑 |

### 生命周期

- `bot/message-observe`：只读观察（记录活跃、统计），**不许**回复；
- `bot/prepare-context`：**受控兼容面**，在 Node 5 的 `selectTools` 之后触发，可读取本轮真实 `req.tools`；只写 `req.contextSlots[<插件名>]`，不要改 `history`；
- `bot/after-llm`：**受控兼容面**，返回 `null` 可取消发送/回写（慎用）；新插件由状态图 `decorate_effects` 统一处理；
- `ctx.effect(fn)`：注册卸载回调，定时器/监听器必须在这里清理。

> 硬边界：`src/engine/pipeline.ts` 中 `SafetyGate` 先于所有 guard 执行，`registerGuard` 按注册顺序串行且不恢复优先级竞争，任何插件都**不能**绕过 `SafetyGate`；同步消息守卫（`registerGuard`）由 TurnRunner 在 8 节点内执行，`handleControl` 的 0-token 控制面同样先过 `SafetyGate`。

## 6. 类型索引（供检索，不含实现细节）

| 类型 | 种类 | 签名 |
| :--- | :--- | :--- |
| LogLevel | type | export type LogLevel = 'debug' \| 'info' \| 'warn' \| 'error'; |
| PluginLogger | interface | export interface PluginLogger { debug(message: string, ...rest: unknown[]): void; info(message: string, ...rest: unknown[]): void; warn(message: string, ...rest |
| PluginManifest | interface | export interface PluginManifest { /** 插件自身版本（语义化版本字符串，自由格式） */ version?: string; /** 需要的最低契约版本（整数；缺省视为 0） */ minCoreVersion?: number; author?: string; /** 仓库地址， |
| ChatType | type | export type ChatType = 'group' \| 'private'; |
| RichMessageParts | interface | export interface RichMessageParts { /** @ 目标 QQ（OneBot `at` 段）。 */ ats?: string[]; /** QQ 表情 ID（OneBot `face` 段）。 */ faces?: number[]; /** 语音文件/URL（OneBot `reco |
| ForwardNode | interface | export interface ForwardNode extends RichMessageParts { uin?: string; name?: string; text?: string; images?: string[]; videos?: string[]; } |
| ReplyContent | type | export type ReplyContent = \| string \| (RichMessageParts & { text?: string; images?: string[]; /** * 显式交稿产物：由 `present_artifact` 等工具返回。 * WebChat 用它在右侧产物抽屉中打开预览； |
| ProgressEvent | type | export type ProgressEvent = { kind: 'delta' \| 'reasoning' \| 'tool_start' \| 'tool_end'; text?: string; tool?: string; }; |
| MessageSegment | interface | export interface MessageSegment { type: string; data: Record<string, unknown>; } |
| QuotedMessage | interface | export interface QuotedMessage { messageId?: string; senderId?: string; senderName?: string; text?: string; images?: { url?: string; path?: string }[]; videos?: |
| PlatformNoticeEvent | interface | export interface PlatformNoticeEvent { platform: string; kind: string; sessionId?: string; groupId?: string; userId?: string; targetId?: string; messageId?: str |
| UnifiedMessageEvent | interface | export interface UnifiedMessageEvent { platform: string; chatType: ChatType; /** 适配器视角的会话键（`group:<gid>` / `private:<uid>`）；仅供插件历史与 WebChat 使用。 */ sessionId: st |
| ModelTaskRole | type | export type ModelTaskRole = \| 'chat' \| 'vision' \| 'asr' \| 'distill' \| 'judge' \| 'coding' \| 'embed_text' \| 'embed_vision'; |
| ModelCallParams | interface | export interface ModelCallParams { temperature?: number; maxTokens?: number; topP?: number; /** * 思考程度（provider-specific）。语义由各 provider/网关决定：OpenAI 支持 * minimal |
| ModelSlotValue | interface | export interface ModelSlotValue { uid: string; params?: ModelCallParams; } |
| ContentPart | type | export type ContentPart = \| { type: 'text'; text: string } \| { type: 'image'; path?: string; url?: string }; |
| ToolCall | interface | export interface ToolCall { id: string; name: string; args: unknown; /** * 驱动解析工具参数失败时的原因。 * 存在该字段时 reason-loop 绝不执行该调用，只回传结构化纠错提示。 */ parseError?: string; } |
| ChatMessage | interface | export interface ChatMessage { role: 'system' \| 'user' \| 'assistant' \| 'tool'; content: string \| ContentPart[]; toolCallId?: string; toolCalls?: ToolCall[]; /** |
| ChatRequest | interface | export interface ChatRequest { model?: ModelSlotValue; task: ModelTaskRole; sessionId: string; /** * 调用方归因（`chat` / `proactive` / `ext-cron` / `ext-research` / |
| LlmUsage | interface | export interface LlmUsage { modelUid: string; task: ModelTaskRole; sessionId: string; /** 调用方归因；缺省按 task/session 推导，用于观测聚合。 */ callerId?: string; promptTokens: |
| ChatFinishReason | type | export type ChatFinishReason = \| 'stop' \| 'length' \| 'tool_calls' \| 'content_filter' \| 'unknown'; |
| ChatResult | interface | export interface ChatResult { text: string; reasoning?: string; toolCalls?: ToolCall[]; /** 各协议归一化后的停止原因；`length` 时 toolCalls 已被驱动剥离。 */ finishReason?: ChatFini |
| JudgeQuestion | type | export type JudgeQuestion = \| { kind: 'choice'; instruction: string; criteria: Record<string, string> } \| { kind: 'boolean'; instruction: string } \| { kind: 'sc |
| JudgeAnswer | type | export type JudgeAnswer = \| { kind: 'choice'; choice: string; confidence: number; probabilities?: Record<string, number> } \| { kind: 'boolean'; probability: num |
| JudgeRequest | interface | export interface JudgeRequest { questions: Record<string, JudgeQuestion>; state: unknown; model?: ModelSlotValue; signal?: AbortSignal; } |
| EmbedProfile | interface | export interface EmbedProfile { id: string; modality: 'text' \| 'vision'; /** 实际使用的模型 uid（`endpointId/modelId`）。换同名同维度模型时靠它触发向量重建。 */ modelUid?: string; dim: num |
| EmbedRequest | interface | export interface EmbedRequest { texts: string[]; kind: 'query' \| 'document'; modality?: 'text' \| 'vision'; signal?: AbortSignal; } |
| EmbedResult | interface | export interface EmbedResult { vectors: Float32Array[]; profile: EmbedProfile; } |
| LlmTranscribeRequest | interface | export interface LlmTranscribeRequest { audio: Uint8Array \| Buffer; mimeType: string; filename?: string; language?: string; prompt?: string; /** 显式模型 uid（`endpo |
| LlmTranscribeResult | interface | export interface LlmTranscribeResult { text: string; language?: string; durationSec?: number; /** 实际使用的模型 uid。 */ model: string; } |
| JsonSchema | type | export type JsonSchema = Record<string, unknown>; |
| ToolSchema | interface | export interface ToolSchema { name: string; description: string; parameters: JsonSchema; } |
| ToolCallContext | interface | export interface ToolCallContext { event?: UnifiedMessageEvent; signal: AbortSignal; } |
| ToolSpec | interface | export interface ToolSpec<A = Record<string, unknown>> extends ToolSchema { slashCommand?: string; triggers?: string[]; scope?: 'all' \| 'group' \| 'private'; adm |
| ToolPolicy | type | export type ToolPolicy = Partial< Pick<ToolSpec, 'scope' \| 'adminOnly' \| 'triggers' \| 'resident' \| 'timeoutMs'> > & { enabled?: boolean; slashAlias?: string; }; |
| ToolInfo | interface | export interface ToolInfo { name: string; plugin: string; spec: ToolSpec; policy?: ToolPolicy; conflictAlias?: string; } |
| Decision | interface | export interface Decision { model?: ModelSlotValue; personaId?: string; systemPrompt?: string; allowedTools?: string[]; /** 人格的 few-shot 起始对话（成对 user/assistant） |
| PipelineRequest | interface | export interface PipelineRequest { event: UnifiedMessageEvent; decision: Decision; contextSlots: Record<string, string>; tools: ToolSpec[]; history: ChatMessage |
| TurnMeta | interface | export interface TurnMeta { usage?: LlmUsage; timings: { compileMs: number; reasonMs: number; totalMs: number; }; } |
| TraceRecord | interface | export interface TraceRecord { sessionId: string; stages: { name: string; ms: number; note?: string }[]; droppedTools: number; usage?: LlmUsage; } |
| ApprovalOutcome | type | export type ApprovalOutcome = 'allowed-once' \| 'rejected' \| 'cancelled' \| 'unavailable'; |
| ApprovalPolicy | type | export type ApprovalPolicy = 'ask' \| 'never'; |
| ApprovalRequest | interface | export interface ApprovalRequest { /** 请求来源（工具名、操作名），用于审计与人读 */ readonly action: string; /** 面向审批人的简要说明 */ readonly summary: string; /** 结构化参数（会被截断/序列化后展示），不要放密 |
| ApprovalAnswerer | type | export type ApprovalAnswerer = (request: ApprovalRequest) => Promise<ApprovalOutcome> \| ApprovalOutcome; |
| PendingApproval | interface | export interface PendingApproval { requestId: string; action: string; summary: string; details?: unknown; sessionId?: string; requesterId?: string; createdAt: n |
| GovernanceWakeMode | type | export type GovernanceWakeMode = 'inherit' \| 'always' \| 'at_only' \| 'command_only'; |
| GovernanceRule | interface | export interface GovernanceRule { id?: string; name?: string; sessionId: string; enabled: boolean; mode: 'allow' \| 'deny'; wakeMode: GovernanceWakeMode; rateLim |
| GovernanceActiveSession | interface | export interface GovernanceActiveSession { sessionId: string; platform: string; chatType: ChatType; groupId?: string; groupName?: string; lastSender?: string; l |
| GovernanceCounters | interface | export interface GovernanceCounters { /** 该会话最近 60s 内已放行的触发次数。 */ sentThisMinute: number; /** 该发送者当日已放行的陌生私聊回复次数。 */ privateMessagesToday: number; } |
| ToolExecution | interface | export interface ToolExecution { readonly toolName: string; readonly plugin: string; readonly args: unknown; readonly event?: UnifiedMessageEvent; /** `/stop`、A |
| ToolDecision | type | export type ToolDecision = \| { kind: 'allow' } \| { kind: 'deny'; reason: string } \| { kind: 'ask'; reason?: string }; |
| ToolResultDecision | type | export type ToolResultDecision = \| { kind: 'accept' } \| { kind: 'block'; feedback: string }; |
| JobStatus | type | export type JobStatus = 'running' \| 'stopping' \| 'completed' \| 'killed' \| 'failed'; |
| JobHandle | interface | export interface JobHandle { readonly id: string; /** 取消/超时/关机信号：长任务必须透传给 fetch/worker 并尽快退出。 */ readonly signal: AbortSignal; /** 覆盖式进度行（如 `3/10 上传中`），供 WebUI |
| JobSpec | interface | export interface JobSpec { /** 任务类型，同时作为 id 前缀（`cli`、`video`、`crawl`…）。 */ kind: string; /** 面向用户的一行描述。 */ label: string; /** 拥有者会话：用于结果投递、并发配额与访问边界。 */ owner?: |
| JobInfo | interface | export interface JobInfo { id: string; kind: string; label: string; status: JobStatus; owner?: string; progress?: string; output: string; startedAt: number; fin |
| JobEvent | type | export type JobEvent = \| { type: 'registered'; at: number; job: JobInfo } \| { type: 'output'; at: number; job: JobInfo; chunk: string } \| { type: 'settled'; at: |
| MessageTarget | interface | export interface MessageTarget { platform: string; sessionId: string; } |
| TurnRouting | interface | export interface TurnRouting { model?: ModelSlotValue; personaId?: string; systemPrompt?: string; allowedTools?: string[]; /** 非空即终止本轮（原因写入 step trace）。 */ halt |
| TurnRule | interface | export interface TurnRule { /** 规则所有者（插件名），写入 `decision.decidedBy` 做溯源。 */ readonly id: string; resolve( req: PipelineRequest, ): TurnRouting \| undefined \| void |
| TurnStarted | interface | export interface TurnStarted { event: UnifiedMessageEvent; scopeKey: ScopeKey; } |
| TurnCompleted | interface | export interface TurnCompleted { event: UnifiedMessageEvent; scopeKey: ScopeKey; /** `committed` 才会被治理/统计计入；blocked/failed 仅用于清理在途状态。 */ outcome: 'committed' \| |
| ModelInfoCapabilities | interface | export interface ModelInfoCapabilities { vision: boolean; tools: boolean; jsonMode: boolean; reasoning: boolean; embedding: boolean; decision?: boolean; } |
| ModelInfo | interface | export interface ModelInfo { uid: string; contextWindow?: number; maxTokens?: number; capabilities: ModelInfoCapabilities; } |
| PluginCache | interface | export interface PluginCache { get<T = unknown>(key: string): T \| undefined; set(key: string, value: unknown, ttlMs?: number): void; del(key: string): void; rea |
| ExtPage | interface | export interface ExtPage { pluginName: string; title: string; group?: 'extension'; icon?: string; tooltip?: string; /** * 内置 React 视图键（如 `cron` / `knowledge-bas |
| WebuiRequest | interface | export interface WebuiRequest { params?: Record<string, string>; query?: Record<string, string \| undefined>; body?: Record<string, unknown>; headers?: Record<st |
| WebuiResponse | interface | export interface WebuiResponse { writeHead?(status: number, headers?: Record<string, string \| number \| string[]>): unknown; write?(chunk: string \| Uint8Array): |
| Visibility | type | export type Visibility = 'public' \| 'group_shared' \| 'private'; |
| ScopeKey | type | export type ScopeKey = `${string}:${ChatType}:${string}`; |
| Endpoint | type | export type Endpoint = `${string}:${ChatType}:${string}`; |
| SenderRole | type | export type SenderRole = 'owner' \| 'admin' \| 'member'; |
| ScopeParts | interface | export interface ScopeParts { network: string; chatType: ChatType; targetId: string; } |
| EndpointParts | interface | export interface EndpointParts { adapterId: string; chatType: ChatType; targetId: string; } |
| PrivacyViewer | interface | export interface PrivacyViewer { scopeKey: ScopeKey; network: string; chatType: ChatType; /** 私聊视角的用户 uid；群聊视角可省略。 */ uid?: string; /** 回放/测试注入的当前时间（ms）；缺省用系统时间 |
| PrivacyClause | interface | export interface PrivacyClause { /** 可直接拼进 `WHERE` 的 SQL 片段；所有值走 params，绝不内联。 */ sql: string; params: unknown[]; } |
| MemberAliasInput | interface | export interface MemberAliasInput { uid: string; /** 群作用域（`<network>:group:<gid>`）。 */ scopeKey: ScopeKey; alias: string; /** 最近一次出现时间；TTL 与收权判定都以它为准。 */ lastSe |
| PrivacyWall | interface | export interface PrivacyWall { clause( viewer: PrivacyViewer, tableAlias?: string, options?: { memberAliasTtlMs?: number }, ): PrivacyClause; canRead(viewer: Pr |
| AtomKind | type | export type AtomKind = 'utterance' \| 'claim' \| 'directive'; |
| LinkRelation | type | export type LinkRelation = 'RELATES' \| 'SUPERSEDES' \| 'DERIVED_FROM'; |
| FollowupDirective | interface | export interface FollowupDirective { kind: 'followup'; /** 到期时间（ms）。 */ dueAt: number; reason: string; sourceAtomId?: string; status?: 'pending' \| 'acked' \| 'ca |
| AtomRecord | interface | export interface AtomRecord { /** 全局单调递增序号（SQLite AUTOINCREMENT），同时是 FTS/vec 的 rowid。 */ seq: number; id: string; kind: AtomKind; scopeKey: ScopeKey; visibility |
| UtteranceInput | interface | export interface UtteranceInput { id?: string; scopeKey: ScopeKey; visibility: Visibility; adapterId?: string; content: string; enrichedText?: string; mediaSha2 |
| ClaimInput | interface | export interface ClaimInput { id?: string; scopeKey: ScopeKey; visibility: Visibility; content: string; /** 更替匹配的实体键（如 `user:u1:favorite-drink`）。 */ subjectKey: |
| DirectiveInput | interface | export interface DirectiveInput { id?: string; scopeKey: ScopeKey; visibility: Visibility; directive: FollowupDirective; authorId?: string; createdAt?: number; |
| LinkRecord | interface | export interface LinkRecord { seq: number; srcId: string; dstId: string; relation: LinkRelation; scopeKey: ScopeKey; visibility: Visibility; weight: number; evi |
| LinkInput | interface | export interface LinkInput { srcId: string; dstId: string; relation: LinkRelation; scopeKey: ScopeKey; visibility: Visibility; weight?: number; evidence?: strin |
| SupersedeInput | interface | export interface SupersedeInput { scopeKey: ScopeKey; visibility: Visibility; content: string; subjectKey: string; anchors?: readonly string[]; sourceAtomIds?: |
| SupersedeResult | interface | export interface SupersedeResult { claim: AtomRecord; superseded: readonly AtomRecord[]; edges: readonly LinkRecord[]; } |
| SupersedeRollbackResult | interface | export interface SupersedeRollbackResult { edgeSeq: number; restored: boolean; restoredAtomId?: string; ftsRestored: boolean; vecRestored: boolean; } |
| ForgetClaimInput | interface | export interface ForgetClaimInput { atomId: string; scopeKey: ScopeKey; /** 可审计原因；写入 SUPERSEDES evidence。 */ reason?: string; now?: number; } |
| MemberAliasRecord | interface | export interface MemberAliasRecord { uid: string; alias: string; scopeKey: ScopeKey; visibility: 'group_shared'; firstSeen: number; lastSeen: number; } |
| LedgerKindStat | interface | export interface LedgerKindStat { kind: AtomKind; total: number; active: number; } |
| LedgerScopeOverview | interface | export interface LedgerScopeOverview { scopeKey: ScopeKey; activeClaims: number; totalAtoms: number; activeAtoms: number; coreBlocks: number; vectorizedAtoms: n |
| LedgerScopeHealth | interface | export interface LedgerScopeHealth extends LedgerScopeOverview { generatedAt: number; kinds: readonly LedgerKindStat[]; pendingVectors: number; members: number; |
| CoreBlock | interface | export interface CoreBlock { scopeKey: ScopeKey; key: string; visibility: Visibility; label: string; content: string; revision: number; updatedAt: number; meta: |
| CoreBlockUpsert | interface | export interface CoreBlockUpsert { scopeKey: ScopeKey; key: string; visibility: Visibility; label: string; content: string; meta?: Record<string, unknown>; expe |
| CoreBlockStore | interface | export interface CoreBlockStore { get(scopeKey: ScopeKey, key: string): CoreBlock \| undefined; list(scopeKey: ScopeKey): CoreBlock[]; upsert(input: CoreBlockUps |
| PersonaRecord | interface | export interface PersonaRecord { id: string; name: string; /** 人格正文（对应 v1 systemPrompt）。 */ body: string; beginDialogs: ChatMessage[]; revision: number; created |
| PersonaCreateInput | interface | export interface PersonaCreateInput { id: string; name: string; body: string; beginDialogs?: readonly ChatMessage[]; } |
| PersonaPatch | interface | export interface PersonaPatch { name?: string; body?: string; beginDialogs?: readonly ChatMessage[]; } |
| PersonaEvolutionRecord | interface | export interface PersonaEvolutionRecord { id: string; personaId: string; /** 受控演化区块：只允许 IRIS_EVOLUTION。 */ block: 'IRIS_EVOLUTION'; status: 'pending' \| 'approve |
| PersonaEvolutionInput | interface | export interface PersonaEvolutionInput { personaId: string; proposedBody: string; rationale?: string; baseRevision?: number; } |
| PersonaStore | interface | export interface PersonaStore { create(input: PersonaCreateInput): PersonaRecord; get(id: string): PersonaRecord \| undefined; list(): PersonaRecord[]; update(id |
| RecentAtomsOptions | interface | export interface RecentAtomsOptions { limit?: number; kinds?: readonly AtomKind[]; /** 默认 false：只返回活跃原子。 */ includeInactive?: boolean; } |
| CognitiveLedger | interface | export interface CognitiveLedger { appendUtterance(input: UtteranceInput): AtomRecord; appendClaim(input: ClaimInput): AtomRecord; appendDirective(input: Direct |
| WorkingMemorySegmentName | type | export type WorkingMemorySegmentName = \| 'stable_anchor' \| 'recent_window' \| 'auto_memory' \| 'current_impulse'; |
| WorkingMemorySegment | interface | export interface WorkingMemorySegment { /** 1 稳态锚点 → 2 近期现场窗 → 3 自动工作记忆 → 4 当前刺激。 */ index: 1 \| 2 \| 3 \| 4; name: WorkingMemorySegmentName; text: string; chars: |
| CurrentStimulus | interface | export interface CurrentStimulus { text: string; receivedAt?: number; messageId?: string; atomId?: string; seq?: number; enrichedText?: string; quoted?: QuotedM |
| WorkingMemoryInput | interface | export interface WorkingMemoryInput { personaId: string; /** 常驻工具表：只序列化 `resident === true` 的 Schema，并按 name 排序。 */ tools: readonly ToolSpec[]; scopeKey: ScopeK |
| WorkingMemoryFrame | interface | export interface WorkingMemoryFrame { segments: readonly WorkingMemorySegment[]; /** Segment 1 的独立边界（M3 直接在此打缓存断点，不需要再解析整帧）。 */ segment1: WorkingMemorySegment; |
| WorkingMemoryAssembler | interface | export interface WorkingMemoryAssembler { assemble(input: WorkingMemoryInput): WorkingMemoryFrame; readonly maxObserve: number; } |
| WorkingMemoryOptions | interface | export interface WorkingMemoryOptions { activeLimit?: number; observeLimit?: number; recentCharBudget?: number; coreBlockLimit?: number; } |
| RecallPath | type | export type RecallPath = 'fts' \| 'hot' \| 'cold' \| 'graph' \| 'alias'; |
| RecallQuery | interface | export interface RecallQuery { scopeKey: ScopeKey; viewer: PrivacyViewer; text: string; /** 查询向量；缺省时跳过热/冷向量两路（仍保留 FTS/图谱/别名）。 */ embedding?: Float32Array; limit |
| RecallHit | interface | export interface RecallHit { seq: number; atomId: string; scopeKey: ScopeKey; visibility: Visibility; content: string; enrichedText?: string; score: number; pat |
| RecallFunnel | interface | export interface RecallFunnel { path: RecallPath; candidates: number; allowed: number; added: number; supersededDropped: number; ms: number; } |
| RecallDebug | interface | export interface RecallDebug { paths: readonly RecallFunnel[]; aliases: readonly string[]; scopes: readonly ScopeKey[]; candidates: number; allowed: number; sup |
| RecallResult | interface | export interface RecallResult { hits: readonly RecallHit[]; text: string; debug: RecallDebug; } |
| RecallOptions | interface | export interface RecallOptions { rrfK?: number; weights?: Partial<Record<RecallPath, number>>; memberAliasTtlMs?: number; candidateLimit?: number; /** 结构化告警出口（默 |
| DistillClaimDraft | interface | export interface DistillClaimDraft { content: string; subjectKey: string; anchors?: readonly string[]; /** 证据来源 Utterance 的 seq；写入 DERIVED_FROM。 */ sourceSeqs?: |
| DistillRelationDraft | interface | export interface DistillRelationDraft { srcAtomId: string; dstAtomId: string; evidence?: string; weight?: number; } |
| DistillSupersedeDraft | interface | export interface DistillSupersedeDraft { content: string; subjectKey: string; anchors?: readonly string[]; targetAtomId?: string; sourceSeqs?: readonly number[] |
| DistillCoreBlockDraft | interface | export interface DistillCoreBlockDraft { key: string; label: string; content: string; visibility?: Visibility; } |
| DistillOutput | interface | export interface DistillOutput { claims?: readonly DistillClaimDraft[]; relations?: readonly DistillRelationDraft[]; supersedes?: readonly DistillSupersedeDraft |
| DistillSkipReason | type | export type DistillSkipReason = 'budget' \| 'backoff' \| 'empty'; |
| DistillBudgetSnapshot | interface | export interface DistillBudgetSnapshot { /** UTC 自然日 `YYYY-MM-DD`。 */ day: string; limit: number; spent: number; remaining: number; } |
| DistillResult | interface | export interface DistillResult { ok: boolean; skipped?: DistillSkipReason; error?: string; /** 指数退避后的下一次允许时间（ms）。 */ retryAt?: number; processed: number; /** 只在 |
| Distiller | interface | export interface Distiller { distill(scopeKey: ScopeKey): Promise<DistillResult>; budget(): DistillBudgetSnapshot; } |
| DistillerOptions | interface | export interface DistillerOptions { db: Database; llm: LlmService; now?: () => number; dailyTokenBudget?: number; batchSize?: number; model?: ModelSlotValue; /* |
| MediaRole | type | export type MediaRole = 'ephemeral' \| 'meme' \| 'pinned' \| 'file'; |
| MediaReviewStatus | type | export type MediaReviewStatus = 'pending' \| 'approved' \| 'rejected'; |
| MediaKind | type | export type MediaKind = 'image' \| 'audio' \| 'video' \| 'file'; |
| MediaAsset | interface | export interface MediaAsset { sha256: string; ext: string; mime: string; kind: MediaKind; bytes: number; role: MediaRole; /** 首次入库时的作用域；`ephemeral` 媒体严格绑定它。 */ |
| MediaPutInput | interface | export interface MediaPutInput { data: Uint8Array; mime?: string; ext?: string; scopeKey: ScopeKey; visibility: Visibility; role?: MediaRole; caption?: string; |
| MediaSearchQuery | interface | export interface MediaSearchQuery { text?: string; moodTags?: readonly string[]; /** 查询向量；缺省走纯 fts_media 检索。 */ embedding?: Float32Array; scopeKey: ScopeKey; vi |
| MediaMemeQuery | interface | export interface MediaMemeQuery { /** 语义/画面描述（可选）：与 `moodTags` 一起参与混合检索。 */ text?: string; /** 情绪/场景关键词：作为软加分，不再要求全部命中。 */ moodTags?: readonly string[]; scopeKe |
| MediaMemeDigest | interface | export interface MediaMemeDigest { total: number; /** 出现次数最多的标签（已按频次降序）。 */ topTags: readonly string[]; } |
| MediaEnrichOptions | interface | export interface MediaEnrichOptions { sha256: string; kind: 'vision' \| 'asr'; /** true 时忽略缓存强制重新富化（默认 false，同 sha256 0-token 复用）。 */ force?: boolean; /** 缓存命中时仍 |
| MediaEnricherInput | interface | export interface MediaEnricherInput { asset: MediaAsset; data: Uint8Array; } |
| MediaVisionResult | interface | export interface MediaVisionResult { caption: string; moodTags?: readonly string[]; ocrText?: string; enrichedText?: string; /** Vision 是否判定为表情包/梗图/配字反应图（缺省视为"未 |
| MediaAsrResult | interface | export interface MediaAsrResult { transcript: string; enrichedText?: string; } |
| MediaEnrichers | interface | export interface MediaEnrichers { vision?: (input: MediaEnricherInput) => Promise<MediaVisionResult>; asr?: (input: MediaEnricherInput) => Promise<MediaAsrResul |
| MediaEnrichOutcome | interface | export interface MediaEnrichOutcome { asset: MediaAsset; cached: boolean; /** 0 表示命中缓存，没有调用模型。 */ tokens: number; } |
| MediaImportResult | interface | export interface MediaImportResult { imported: number; skipped: number; /** 路径穿越/非法扩展名/sha 不匹配/host-sync 等被拒绝的条目名。 */ rejected: readonly string[]; /** 与 `reject |
| MediaRejectDetail | interface | export interface MediaRejectDetail { /** 导入包的条目路径或资产 sha256。 */ name: string; reason: string; } |
| MediaAssetPatch | interface | export interface MediaAssetPatch { caption?: string; ocrText?: string; moodTags?: readonly string[]; /** 仅在管理员显式晋升公共库时使用；其余场景只允许 `'global'`。 */ scopeKey?: Scope |
| MediaPruneOutcome | interface | export interface MediaPruneOutcome { deleted: number; bytes: number; dryRun: boolean; } |
| MediaStats | interface | export interface MediaStats { total: number; bytes: number; memes: number; ephemeral: number; pinned: number; untagged: number; pendingReview: number; } |
| MediaSort | type | export type MediaSort = 'created_desc' \| 'last_access_desc' \| 'bytes_desc'; |
| MediaListQuery | interface | export interface MediaListQuery { /** 空串表示不过滤（`global` / `all` 由 API 层展开）。 */ scopeKey?: string; role?: MediaRole; reviewStatus?: MediaReviewStatus; q?: string; |
| MediaListResult | interface | export interface MediaListResult { assets: MediaAsset[]; total: number; /** 全量（同一筛选条件）聚合摘要；分页不影响它。 */ stats: MediaStats; } |
| MediaBatchAction | type | export type MediaBatchAction = 'approve' \| 'reject' \| 'set_role' \| 'enrich'; |
| MediaBatchOutcome | interface | export interface MediaBatchOutcome { ok: number; failed: number; errors: readonly MediaRejectDetail[]; } |
| MediaBundleAsset | interface | export interface MediaBundleAsset { sha256: string; ext: string; mime: string; kind: MediaKind; bytes: number; role: MediaRole; scopeKey: ScopeKey; visibility: |
| MediaBundleManifest | interface | export interface MediaBundleManifest { version: 1; assets: readonly MediaBundleAsset[]; } |
| MediaVectorIndexOptions | interface | export interface MediaVectorIndexOptions { db: Database; dimension: number; vecAvailable?: boolean; loadExtension?: (db: Database) => void; } |
| MediaVectorStatus | interface | export interface MediaVectorStatus { available: boolean; table: string; dimension: number; created: boolean; rebuilt: boolean; reason?: string; } |
| MediaEmbedDocumentInput | interface | export interface MediaEmbedDocumentInput { text: string; kind: MediaKind; mime: string; sha256: string; /** 本地资产路径（图片配合视觉向量模型可走图文混合嵌入）。 */ blobPath: string; } |
| MediaVaultOptions | interface | export interface MediaVaultOptions { db: Database; dataDir: string; privacy?: PrivacyWall; now?: () => number; enrichers?: MediaEnrichers; /** `vec_media` 维度；缺省 |
| MediaVault | interface | export interface MediaVault { put(input: MediaPutInput): Promise<MediaAsset>; get(sha256: string): MediaAsset \| undefined; blobPath(sha256: string, ext: string) |
| PlatformCapability | type | export type PlatformCapability = \| 'streaming' \| 'quote' \| 'forward' \| 'segmentedReply' \| 'richSegments' \| 'actions'; |
| AdapterCapabilities | interface | export interface AdapterCapabilities { streaming: boolean; quote: boolean; forward: boolean; segmentedReply: boolean; richSegments: boolean; /** 适配器支持的原始动作白名单（c |
| DeliverableKind | type | export type DeliverableKind = 'markdown' \| 'code' \| 'image' \| 'table' \| 'file'; |
| Deliverable | interface | export interface Deliverable { path: string; title?: string; mime?: string; kind: DeliverableKind; } |
| ActionCardAction | type | export type ActionCardAction = \| { label: string; kind: 'prompt'; prompt: string } \| { label: string; kind: 'navigate'; route: string }; |
| ActionCard | interface | export interface ActionCard { title: string; description?: string; actions: ActionCardAction[]; } |
| OutboundMessage | interface | export interface OutboundMessage { text?: string; /** 分段气泡；需要 `segmentedReply` 能力，否则合并为单条。 */ segments?: readonly string[]; /** 与 `segments` 对齐的泡间延迟（毫秒）；首元素不参与等 |
| DeliveryTarget | interface | export interface DeliveryTarget { adapterId: string; endpoint: Endpoint; scopeKey: ScopeKey; chatType: ChatType; targetId: string; } |
| AdapterSendResult | interface | export interface AdapterSendResult { messageId?: string; } |
| PlatformReferenceOptions | interface | export interface PlatformReferenceOptions { signal?: AbortSignal; /** 单次拉取上限；适配器/PlatformManager 双保险。 */ timeoutMs?: number; } |
| ResolvedReplyMessage | interface | export interface ResolvedReplyMessage { messageId: string; senderId?: string; senderName?: string; text?: string; images?: readonly string[]; /** 语音/文件等非文本标记，避免 |
| ResolvedForwardNode | interface | export interface ResolvedForwardNode { senderName?: string; text?: string; images?: readonly string[]; flags?: readonly string[]; /** 嵌套合并转发 ID；由 TurnRunner 递归解 |
| PlatformAdapter | interface | export interface PlatformAdapter { readonly id: string; /** 逻辑记忆域：`qq` 或 `web`（不是适配器 ID，也不是 `webchat`）。 */ readonly network: string; /** Bot 自身账号 ID：用于入站防自回环。 * |
| AdapterInfo | interface | export interface AdapterInfo { id: string; network: string; selfId?: string; capabilities: AdapterCapabilities; } |
| PlatformNotice | interface | export interface PlatformNotice { adapterId: string; /** 归一化后的标准类型；未知原始类型统一为 `unknown` 并保留 raw。 */ kind: PlatformNoticeKind; /** 原始 notice_type（诊断用）。 */ rawKind |
| PlatformNoticeKind | type | export type PlatformNoticeKind = \| 'group_increase' \| 'group_decrease' \| 'group_admin' \| 'group_recall' \| 'group_mute' \| 'friend_add' \| 'friend_remove' \| 'unkno |
| InboundNoticeInput | interface | export interface InboundNoticeInput { adapterId: string; chatType?: ChatType; targetId?: string; groupId?: string; userId?: string; /** 平台原始事件；归一化在 PlatformMana |
| InboundFile | interface | export interface InboundFile { /** 原始文件名；落盘前必须再做 basename/字符清洗。 */ name: string; data?: Uint8Array; mime?: string; } |
| InboundMedia | interface | export interface InboundMedia { /** 远程地址（可选）；只允许 http(s) 且必须通过 SSRF 校验。 */ url?: string; /** 已下载字节（可选）；有它时做 10MB 上限与 magic bytes 校验。 */ data?: Uint8Array; /** 适 |
| InboundMessageInput | interface | export interface InboundMessageInput { adapterId: string; chatType: ChatType; /** 群号或用户 ID。 */ targetId: string; messageId: string; senderId: string; senderName |
| InboundMessage | interface | export interface InboundMessage { adapterId: string; endpoint: Endpoint; scopeKey: ScopeKey; chatType: ChatType; targetId: string; messageId: string; senderId: |
| InboundRejectReason | type | export type InboundRejectReason = \| 'duplicate' \| 'self-loop' \| 'adapter-unknown' \| 'invalid-endpoint' \| 'media-too-large' \| 'media-magic-mismatch' \| 'ssrf-bloc |
| InboundOutcome | interface | export interface InboundOutcome { accepted: boolean; reason?: InboundRejectReason; message?: InboundMessage; } |
| PlatformErrorCode | type | export type PlatformErrorCode = \| 'ADAPTER_UNKNOWN' \| 'ADAPTER_DUPLICATE' \| 'ENDPOINT_INVALID' \| 'SCOPE_INVALID' \| 'DELIVERY_FAILED' \| 'ACTION_UNSUPPORTED' \| 'A |
| PlatformError | interface | export interface PlatformError extends Error { readonly code: PlatformErrorCode; } |
| DeliveryRequest | interface | export interface DeliveryRequest { scopeKey: ScopeKey; content: OutboundMessage; /** 强制指定适配器；缺省按网络挑一个能力最匹配的。 */ adapterId?: string; /** 期望能力；缺能力时按降级策略处理并在回执里记录。 |
| DeliveryReceipt | interface | export interface DeliveryReceipt { ok: boolean; adapterId: string; endpoint: Endpoint; scopeKey: ScopeKey; messageId?: string; /** 本次实际被降级的能力（空数组表示原样投递）。 */ deg |
| PlatformManagerOptions | interface | export interface PlatformManagerOptions { now?: () => number; /** 入站幂等 LRU 容量（默认 2048）。 */ dedupeLimit?: number; /** 入站媒体上限（默认 10MB）。 */ maxInboundMediaBytes?: |
| PlatformManager | interface | export interface PlatformManager { registerAdapter(adapter: PlatformAdapter): () => void; removeAdapter(adapterId: string): Promise<void>; listAdapters(): reado |
| GraphNodeId | type | export type GraphNodeId = \| 'ingest_enrich' \| 'wake_or_pulse_gate' \| 'governance_gate' \| 'safety_gate' \| 'compile_working_memory' \| 'slash_bypass_or_reason_loop |
| GraphNodeSpec | interface | export interface GraphNodeSpec { id: GraphNodeId; label: string; /** 从 1 开始的执行序号（Flow Lens 布局用）。 */ index: number; description: string; /** 该节点负责的守卫/副作用清单（机器可读， |
| GraphTerminalId | type | export type GraphTerminalId = 'observe_branch' \| 'halt' \| 'done'; |
| GraphTerminalSpec | interface | export interface GraphTerminalSpec { id: GraphTerminalId; label: string; description: string; } |
| GraphEdgeSpec | interface | export interface GraphEdgeSpec { from: GraphNodeId; to: GraphNodeId \| GraphTerminalId; /** 迁移条件（用于图上标注；执行器另有类型化分支）。 */ when: string; } |
| GraphTopology | interface | export interface GraphTopology { version: number; entry: GraphNodeId; nodes: readonly GraphNodeSpec[]; edges: readonly GraphEdgeSpec[]; terminals: readonly Grap |
| GraphRoute | type | export type GraphRoute = 'chat' \| 'observe' \| 'pulse' \| 'slash' \| 'replay'; |
| GraphStepOutcome | type | export type GraphStepOutcome = 'continue' \| 'halt' \| 'branch' \| 'error'; |
| GraphStepRecord | interface | export interface GraphStepRecord { impulseId?: string; node: GraphNodeId; at: number; outcome: GraphStepOutcome; detail?: string; } |
| ExplicitStateGraph | interface | export interface ExplicitStateGraph { readonly topology: GraphTopology; nodeIds(): readonly GraphNodeId[]; /** 按节点结果给出下一节点；null 表示本轮终止。 */ next(node: GraphNodeI |
| ImpulseKind | type | export type ImpulseKind = 'message' \| 'group_event' \| 'proactive' \| 'scheduled' \| 'replay'; |
| ImpulseImage | interface | export interface ImpulseImage { url?: string; path?: string; sha256?: string; } |
| TurnIngress | interface | export interface TurnIngress { submit(event: UnifiedMessageEvent): Promise<void>; /** 由 `platform.onInbound` 注册，仅供 PlatformManager 在通过校验后调用。 */ deliver(inbound: |
| UnifiedImpulse | interface | export interface UnifiedImpulse { id: string; kind: ImpulseKind; scopeKey: ScopeKey; chatType: ChatType; /** 逻辑记忆域：qq / web。 */ network: string; adapterId?: str |
| KernelEffect | type | export type KernelEffect = \| { type: 'reply.send'; scopeKey: ScopeKey; content: OutboundMessage; impulseId?: string; /** * 幂等键：同一 (scopeKey, idempotencyKey) 只会向 |
| EffectOutcome | interface | export interface EffectOutcome { effect: KernelEffect; ok: boolean; atomIds: readonly string[]; receipt?: DeliveryReceipt; error?: string; } |
| EffectDispatcher | interface | export interface EffectDispatcher { dispatch( effects: readonly KernelEffect[], context?: { impulse?: UnifiedImpulse }, ): Promise<readonly EffectOutcome[]>; } |
| ActorJob | interface | export interface ActorJob { id: string; scopeKey: ScopeKey; actorUid: string; impulse: UnifiedImpulse; /** 带图消息立即 flush，不等待防抖窗口。 */ urgent?: boolean; } |
| ActorJobStatus | type | export type ActorJobStatus = 'completed' \| 'failed' \| 'aborted'; |
| ActorJobResult | interface | export interface ActorJobResult { ids: readonly string[]; status: ActorJobStatus; error?: string; startedAt: number; finishedAt: number; } |
| ActorRunnerContext | interface | export interface ActorRunnerContext { signal: AbortSignal; jobs: readonly ActorJob[]; } |
| ActorRunner | type | export type ActorRunner = (context: ActorRunnerContext) => Promise<void> \| void; |
| ActorSchedulerOptions | interface | export interface ActorSchedulerOptions { debounceMs?: number; /** * 单桶 runner 的看门狗超时（默认 300s）：超时 abort 并强制结算为 aborted， * 释放 scope 槽位继续消费后续队列，避免一个挂死任务永久卡住整条 scop |
| ActorScheduler | interface | export interface ActorScheduler { submit(job: ActorJob, run: ActorRunner): Promise<ActorJobResult>; flush(scopeKey?: ScopeKey): Promise<void>; stop(scopeKey?: S |
| BuiltinToolResult | interface | export interface BuiltinToolResult { ok: boolean; content?: string \| ReplyContent; reason?: string; truncated?: boolean; } |
| BuiltinToolOptions | interface | export interface BuiltinToolOptions { db: Database; privacy: PrivacyWall; recall?: RecallService; media?: MediaVault; platform?: PlatformManager; approval?: App |
| BuiltinToolRegistry | interface | export interface BuiltinToolRegistry { readonly tools: readonly ToolSpec[]; get(name: string): ToolSpec \| undefined; execute( name: string, args: Record<string, |
| GateTraceEntry | interface | export interface GateTraceEntry { node: GraphNodeId; allowed: boolean; reason?: string; /** 门控扣分（可解释漏斗）。 */ deduction?: number; detail?: Record<string, unknown> |
| TraceSegmentToken | interface | export interface TraceSegmentToken { index: 1 \| 2 \| 3 \| 4; name: string; chars: number; tokens: number; } |
| TurnTraceRecord | interface | export interface TurnTraceRecord { id: string; impulseId: string; scopeKey: ScopeKey; route: GraphRoute; nodePath: readonly GraphNodeId[]; segmentTokens: readon |
| ReplayOptions | interface | export interface ReplayOptions { /** * 精确源轨迹 ID（`turn_traces.id`）。提供时必须命中该行， * 修复旧实现按 `impulse_id + started_at DESC` 取"最新"导致分叉链自我漂移的问题。 */ traceId?: string; /** |
| ReplayPredictedRoute | type | export type ReplayPredictedRoute = 'chat' \| 'observe' \| 'blocked'; |
| ReplaySegment | interface | export interface ReplaySegment { index: 1 \| 2 \| 3 \| 4; name: string; chars: number; tokens: number; } |
| ReplayRecallHit | interface | export interface ReplayRecallHit { atomId: string; seq: number; scopeKey: ScopeKey; content: string; score: number; paths: readonly RecallPath[]; } |
| ReplaySegmentDiff | interface | export interface ReplaySegmentDiff { index: 1 \| 2 \| 3 \| 4; name: string; originalChars: number; previewChars: number; originalTokens: number; previewTokens: num |
| ReplayGateDiff | interface | export interface ReplayGateDiff { node: GraphNodeId; original?: { allowed: boolean; reason?: string }; preview?: { allowed: boolean; reason?: string }; } |
| ReplayDiffSummary | interface | export interface ReplayDiffSummary { originalRoute: GraphRoute; predictedRoute: ReplayPredictedRoute; routeChanged: boolean; originalRecallHits: number; preview |
| ReplayResult | interface | export interface ReplayResult { dryRun: true; persisted: false; sourceTraceId: string; predictedRoute: ReplayPredictedRoute; gateDecisions: readonly GateTraceEn |
| ProactiveQuietHours | interface | export interface ProactiveQuietHours { start: string; end: string; timezone?: string; } |
| ProactiveMotivation | type | export type ProactiveMotivation = 'watch' \| 'follow_up' \| 'chime_in' \| 'initiate'; |
| ProactiveConfig | interface | export interface ProactiveConfig { enabled: boolean; /** 白名单为空即全关；非空时只允许列出的 scope。 */ allowedScopes: readonly ScopeKey[]; quietHours?: ProactiveQuietHours; time |
| ProactivePolicyContext | interface | export interface ProactivePolicyContext { scopeKey: ScopeKey; now: number; kind: ProactiveMotivation; lastHumanAt?: number; lastBotAt?: number; unansweredCount? |
| ProactivePolicyDecision | interface | export interface ProactivePolicyDecision { allow: boolean; kind: ProactiveMotivation; reasons: readonly string[]; valueScore: number; mode: 'watch' \| 'local' \| |
| ProactivePolicy | interface | export interface ProactivePolicy { evaluate(config: ProactiveConfig, context: ProactivePolicyContext): ProactivePolicyDecision; } |
| ProactiveFeedbackRecord | interface | export interface ProactiveFeedbackRecord { id: number; impulseId: string; scopeKey: ScopeKey; status: 'sent' \| 'replied' \| 'ignored'; valueMultiplier: number; d |
| ProactiveFeedbackOptions | interface | export interface ProactiveFeedbackOptions { db: Database; now?: () => number; windowMs?: number; } |
| ProactiveTickResult | interface | export interface ProactiveTickResult { due: number; scopes: number; enqueued: number; /** 被策略/开关顺延（未消耗重试次数）的指令数。 */ deferred?: number; /** 本轮回收的僵尸 sending 数。 */ |
| ProactiveScheduler | interface | export interface ProactiveScheduler { tick(now?: number): Promise<ProactiveTickResult>; scheduleFollowup(input: { scopeKey: ScopeKey; visibility: Visibility; du |
| ProactiveFeedback | interface | export interface ProactiveFeedback { recordDelivery(input: { impulseId: string; scopeKey: ScopeKey; deliveredAt?: number; }): ProactiveFeedbackRecord; /** 反馈窗内收 |
| DecorateOptions | interface | export interface DecorateOptions { segmentThreshold?: number; splitMode?: 'regex' \| 'word'; splitRegex?: string; delayMode?: 'random' \| 'log'; delayRangeMs?: re |
| DecoratedReply | interface | export interface DecoratedReply { segments: readonly string[]; delaysMs: readonly number[]; forward: boolean; forwardNodes?: readonly ForwardNode[]; quote?: boo |
| V1MigrationOptions | interface | export interface V1MigrationOptions { /** 旧数据根目录（其下有 memory.db 与 plugin-data/）。 */ dataDir: string; /** 迁移产物根目录；缺省等于 dataDir。 */ outDir?: string; dryRun?: boole |
| V1MigrationReport | interface | export interface V1MigrationReport { alreadyMigrated: boolean; dryRun: boolean; /** 上次在换库与落标记之间中断，本次仅补写标记（数据已是 v2，未重复迁移）。 */ recovered?: boolean; /** 旧库与数据目录的备份 |
| SchemaField | type | export type SchemaField = \| { type: 'string' \| 'textarea' \| 'string[]'; label: string; default?: unknown; help?: string; secret?: boolean; } \| { type: 'number'; |
| PluginConfigSchema | interface | export interface PluginConfigSchema { title: string; fields: Record<string, SchemaField>; } |
---

**维护约定**：手改本文件的下次生成会被覆盖；要补说明请改 `scripts/gen-plugin-contract.mjs` 的模板段。
