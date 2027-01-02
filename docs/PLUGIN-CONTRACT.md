# 插件契约速查（面向大模型 / 新接手者）

> 本文件由 `scripts/gen-plugin-contract.mjs` 从 `src/sdk.ts` 的显式导出及其领域声明 **自动生成 + 人工模板**拼装。
> 修改契约后跑 `npm run docs:contract` 更新；`npm run check` 会校验本文件与源码是否同步（不会悄悄腐烂）。

## 0. 一分钟上手

```ts
import { definePlugin, type Context, type PluginConfigSchema } from '#kenshio/sdk';

export const { name, inject, apply } = definePlugin('ext-example', ['pipeline'], setup);
export const schema: PluginConfigSchema = {
  title: '示例插件',
  fields: { enabled: { type: 'boolean', label: '启用', default: true } },
};

function setup(ctx: Context, config: Record<string, unknown> = {}): void {
  if (config.enabled === false) return;
  ctx.pipeline.registerTool({ /* 见 §3 */ });
}
```

**五条铁律**（违反会被 `npm run check` 拦下）：

1. 业务插件**不设单文件行数硬上限**（按职责拆分即可；核心模块同样不设行数硬限）；
2. 核心契约只能从 `#kenshio/sdk` 导入，**禁止**深引 `src/**` 或引入其他宿主容器；
3. 所有副作用必须可逆（`ctx.on` / `ctx.effect` / `registerXxx` 返回的 disposer）；
4. 禁止 `child_process` / `worker_threads` / `process.exit` / `createRequire` / `fs.rm*`；
5. 不给插件加运行时依赖（devDependencies 可加）。

## 1. 服务（`ctx.<service>`）

| 服务 | 成员 | 签名 |
| :--- | :--- | :--- |
| LocalSandboxService | available | available(): Promise<boolean>; |
| LocalSandboxService | unavailableReason | unavailableReason?(): string \| undefined; |
| LocalSandboxService | execute | execute(request: LocalSandboxRequest): Promise<SandboxResponse>; |
| ApprovalService | request | request(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome>; |
| ApprovalService | listPending | listPending(): PendingApproval[]; |
| ApprovalService | registerProposal | registerProposal(input: ApprovalProposalInput): ApprovalProposalRegistration; |
| ApprovalService | claimBlocking | claimBlocking(requestId: string, allow: boolean, reason?: string): boolean; |
| ApprovalService | decideWithResult | decideWithResult(requestId: string, allow: boolean, reason?: string): Promise<ApprovalDecisionResult>; |
| ApprovalService | registerAnswerer | registerAnswerer(answerer: ApprovalAnswerer, priority?: number): () => void; |
| ApprovalService | effectivePolicy | effectivePolicy(sessionId?: string): ApprovalPolicy; |
| ApprovalService | setPolicy | setPolicy(sessionId: string, policy: ApprovalPolicy): void; |
| ApprovalService | updateConfig | updateConfig(config: Record<string, unknown>): void; |
| AuthService | isAdmin | isAdmin(event: Pick<UnifiedMessageEvent, 'platform' \| 'senderId'>): boolean; |
| GovernanceService | getRule | getRule(sessionId: string, chatType: ChatType): GovernanceRule \| undefined; |
| GovernanceService | permitsGroupInteraction | permitsGroupInteraction?(event: UnifiedMessageEvent): boolean; |
| GovernanceService | permitsPrivateInteraction | permitsPrivateInteraction?(sessionId: string, senderId: string, platform: string): boolean; |
| GovernanceService | permitsPendingAction | permitsPendingAction?(event: UnifiedMessageEvent, plugin: string): boolean; |
| GovernanceService | listRules | listRules(): GovernanceRule[]; |
| GovernanceService | upsertRule | upsertRule(input: Record<string, unknown>): GovernanceRule; |
| GovernanceService | deleteRule | deleteRule(id: string): boolean; |
| GovernanceService | listActive | listActive(): GovernanceActiveSession[]; |
| GovernanceService | defaultRateLimitPerMin | readonly defaultRateLimitPerMin: number; |
| GovernanceService | strangerPrivateDailyLimit | readonly strangerPrivateDailyLimit: number; |
| GovernanceService | counters | counters(input: { sessionId: string; scopeKey: ScopeKey; senderId?: string; now: number }): GovernanceCounters; |
| GovernanceService | updateConfig | updateConfig(config: Record<string, unknown>): void; |
| JobService | start | start(spec: JobSpec): string; |
| JobService | list | list(filter?: { owner?: string; status?: JobStatus }): JobInfo[]; |
| JobService | get | get(id: string): JobInfo \| undefined; |
| JobService | cancel | cancel(id: string, reason?: string): boolean; |
| JobService | subscribe | subscribe(listener: (event: JobEvent) => void): () => void; |
| JobService | updateConfig | updateConfig(config: Record<string, unknown>): void; |
| LifecycleService | safeMode | readonly safeMode: boolean; |
| LifecycleService | restartBot | restartBot(opt?: { exitCode?: 42 \| 43; reason?: string; replyTo?: MessageTarget; }): Promise<never>; |
| LlmService | chat | chat(req: ChatRequest): Promise<ChatResult>; |
| LlmService | resolveModelInfo | resolveModelInfo(task: ModelTaskRole, model?: string): ModelInfo; |
| LlmService | judge | judge(req: JudgeRequest): Promise<Record<string, JudgeAnswer>>; |
| LlmService | embed | embed(req: EmbedRequest): Promise<EmbedResult>; |
| LlmService | embedProfile | embedProfile(modality?: 'text' \| 'vision'): EmbedProfile \| undefined; |
| LlmService | transcribe | transcribe(req: LlmTranscribeRequest): Promise<LlmTranscribeResult>; |
| LlmService | updateConfig | updateConfig?(config: Record<string, unknown>): void; |
| LoggerService | forPlugin | forPlugin(name: string): PluginLogger; |
| LoggerService | setLevel | setLevel(name: string, level: LogLevel \| null): void; |
| LoggerService | listLevels | listLevels(): Record<string, LogLevel>; |
| LoggerService | defaultLevel | readonly defaultLevel: LogLevel; |
| LoggerService | updateConfig | updateConfig(config: Record<string, unknown>): void; |
| PipelineService | newConversation | newConversation(sessionId: string): void; |
| PipelineService | registerGuard | registerGuard( name: string, fn: (event: UnifiedMessageEvent) => boolean \| void \| Promise<boolean \| void>, ): () => void; |
| PipelineService | runGuards | runGuards(event: UnifiedMessageEvent): Promise<string \| undefined>; |
| PipelineService | registerTurnRule | registerTurnRule(rule: TurnRule): () => void; |
| PipelineService | registerTool | registerTool(spec: ToolSpec): () => void; |
| PipelineService | invokeTool | invokeTool(name: string, args: unknown, event?: UnifiedMessageEvent, signal?: AbortSignal): Promise<string \| ReplyContent>; |
| PipelineService | listTools | listTools(): ToolInfo[]; |
| PipelineService | setToolPolicy | setToolPolicy(name: string, policy: ToolPolicy \| null): void; |
| PipelineService | setToolPolicySourceAvailable | setToolPolicySourceAvailable(source: string, available: boolean \| null): boolean \| undefined; |
| PipelineService | suspendToolPolicySource | suspendToolPolicySource(source: string): void; |
| PipelineService | isSlashOnlyCommand | isSlashOnlyCommand(text: string, chatType?: ChatType, isAtBot?: boolean): boolean; |
| PipelineService | handleControl | handleControl(event: UnifiedMessageEvent, signal?: AbortSignal): Promise<boolean>; |
| PipelineService | getSafetyPolicy | getSafetyPolicy?(): { blockedWords: readonly string[]; replyText: string }; |
| PipelineService | getConfig | getConfig?(): PipelineRuntimeConfig; |
| PipelineService | updateConfig | updateConfig?(raw: Record<string, unknown>): void; |
| PipelineService | runTurnRules | runTurnRules(req: PipelineRequest, signal?: AbortSignal): Promise<string \| undefined>; |
| PipelineService | selectTools | selectTools( event: UnifiedMessageEvent, decision: Decision, isAdmin: boolean, ): { tools: ToolSpec[]; droppedTools: number }; |
| PipelineService | waitNextReply | waitNextReply(options: WaitNextReplyOptions): Promise<UnifiedMessageEvent \| null>; |
| PipelineService | consumePendingWaiter | consumePendingWaiter?(event: UnifiedMessageEvent): boolean; |
| PipelineService | runTool | runTool( name: string, args: unknown, event: UnifiedMessageEvent, signal?: AbortSignal, ): Promise<string \| ReplyContent>; |
| PluginManagerService | inspectPackage | inspectPackage(request: Record<string, unknown>): Promise<import('./plugins/webui/plugin-install.ts').PackagePreview>; |
| PluginManagerService | installPackage | installPackage(request: Record<string, unknown>): Promise<{ ok: true; id: string; enabled: boolean }>; |
| PluginManagerService | previewRemoval | previewRemoval(id: string): Promise<import('./plugins/webui/plugin-removal.ts').RemovalPreview>; |
| PluginManagerService | removePlugin | removePlugin(id: string, request: Record<string, unknown>): Promise<import('./plugins/webui/plugin-removal.ts').RemovalResult>; |
| PluginManagerService | loadAllUserPlugins | loadAllUserPlugins(): Promise<void>; |
| PluginManagerService | list | list(): { file: string; enabled: boolean; status: 'running' \| 'failed' \| 'disabled' }[]; |
| PluginManagerService | listDetailed | listDetailed(): import('./plugins/webui/plugin-utils.ts').DetailedPluginInfo[]; |
| PluginManagerService | listSnapshots | listSnapshots(file: string): string[]; |
| PluginManagerService | savePluginConfig | savePluginConfig(idOrFile: string, config: Record<string, unknown>, expectedConfig?: Record<string, unknown>): Promise<import('./plugins/webui/plugin-utils.ts') |
| PluginManagerService | reloadSavedConfigs | reloadSavedConfigs(): Promise<Omit<import('./plugins/webui/plugin-utils.ts').ConfigActivationResult, 'reloaded'>>; |
| PluginManagerService | readSavedConfigsForUpdate | readSavedConfigsForUpdate(): Record<string, import('./runtime/plugin-config-file.ts').SavedPluginConfig>; |
| PluginManagerService | secretKeysForPlugin | secretKeysForPlugin(idOrName: string): string[] \| undefined; |
| PluginManagerService | reload | reload(file: string): Promise<void>; |
| PluginManagerService | setEnabled | setEnabled(file: string, on: boolean): Promise<void>; |
| PluginManagerService | snapshot | snapshot(file: string): Promise<string>; |
| PluginManagerService | rollback | rollback(file: string, ts?: string): Promise<void>; |
| PluginManagerService | getConfigFields | getConfigFields(idOrFile: string, fields: readonly string[]): Record<string, unknown>; |
| PluginManagerService | patchConfigFields | patchConfigFields(idOrFile: string, patch: Record<string, unknown>, expected: Record<string, unknown>): Promise<{ reloaded: boolean; requiresRestart: boolean }> |
| StorageService | db | db: Database; |
| StorageService | dataDir | readonly dataDir: string; |
| StorageService | vecAvailable | readonly vecAvailable: boolean; |
| StorageService | ensureSchema | ensureSchema(owner: string, version: number, tables: readonly string[], ddl: readonly string[]): void; |
| StorageService | getMeta | getMeta(key: string): string \| undefined; |
| StorageService | setMeta | setMeta(key: string, value: string): void; |
| StorageService | cache | cache(owner: string): PluginCache; |
| StorageService | pluginDataDir | pluginDataDir(owner: string): string; |
| StorageService | segment | segment(text: string): string; |
| StorageService | privacyClause | privacyClause(event: UnifiedMessageEvent, alias?: string): { sql: string; params: unknown[] }; |
| StorageService | createVectorTable | createVectorTable(name: string, dim: number, type: 'float' \| 'int8'): void; |
| StorageService | pruneExpiredCache | pruneExpiredCache(): number; |
| StorageService | pruneTurnTraces | pruneTurnTraces(cutoffMs: number, batchLimit: number): number; |
| StorageService | pruneCacheStorage | pruneCacheStorage(maxMb: number): number; |
| StorageService | pruneWorkspaces | pruneWorkspaces(maxAgeMs: number): number; |
| WebuiService | totpState | readonly totpState?: import('./plugins/webui/totp-state.ts').TotpStateStore; |
| WebuiService | registerPage | registerPage(page: ExtPage): () => void; |
| WebuiService | isAuthDisabled | isAuthDisabled(): boolean; |
| WebuiService | registerRoute | registerRoute( plugin: string, method: string, subPath: string, handler: (req: WebuiRequest, res: WebuiResponse) => unknown, options?: { maxBodyBytes?: number; |
| WebuiService | registerAction | registerAction( plugin: string, action: { id: string; label: string; run(): Promise<string> }, ): () => void; |
| WebuiService | registerAuthHook | registerAuthHook(fn: (req: WebuiRequest) => Promise<boolean>): () => void; |
| WebuiService | invalidateSessions | invalidateSessions(): void; |
## 2. 事件（`ctx.on('<name>', handler)`）

| 事件 | 签名 |
| :--- | :--- |
| internal/plugin | 'internal/plugin'(instance: PluginScope): void; |
| platform/delivery-gate | 'platform/delivery-gate'(adapterId: string): DeliveryGate \| undefined; |
| platform/delivery-ready | 'platform/delivery-ready'(adapterId: string): void; |
| bot/inbound-sanitize | 'bot/inbound-sanitize'(event: UnifiedMessageEvent): void; |
| bot/message-observe | 'bot/message-observe'(event: UnifiedMessageEvent): void; |
| bot/platform-event | 'bot/platform-event'(event: PlatformNoticeEvent): void \| Promise<void>; |
| bot/prepare-context | 'bot/prepare-context'(req: PipelineRequest): void \| Promise<void>; |
| bot/after-llm | 'bot/after-llm'( req: PipelineRequest, reply: ReplyContent, meta?: TurnMeta, ): ReplyContent \| null \| void \| Promise<ReplyContent \| null \| void>; |
| turn/started | 'turn/started'(turn: TurnStarted): void; |
| turn/observed | 'turn/observed'(turn: { event: UnifiedMessageEvent; scopeKey: ScopeKey }): void; |
| turn/completed | 'turn/completed'(turn: TurnCompleted): void; |
| bot/trace | 'bot/trace'(trace: TraceRecord): void; |
| qq/sense-control | 'qq/sense-control'(request: { op: 'snapshot' \| 'configure' \| 'clear'; config?: Record<string, unknown>; reply(state: Record<string, unknown>): void; }): void; |
| qq/actions-control | 'qq/actions-control'(request: { op: 'snapshot' \| 'audit' \| 'decide'; action?: string; groupId?: string; id?: string; approve?: boolean; /** * 裁决来源（v2.1.10）：由**已 |
| persona/learn-control | 'persona/learn-control'(request: { op: 'summary' \| 'learn' \| 'propose' \| 'clear-samples' \| 'delete-feature' \| 'verify'; scopeKey?: string; featureId?: string; p |
| persona/evolution-submit | 'persona/evolution-submit'(request: { input: Record<string, unknown>; reply(result: string): void; }): void; |
| bot/session-reset | 'bot/session-reset'(sessionId: string): void; |
| bot/before-shutdown | 'bot/before-shutdown'(): Promise<void>; |
| llm/usage | 'llm/usage'(usage: LlmUsage): void; |
| llm/attempt | 'llm/attempt'(attempt: { modelUid: string; sessionId?: string; callerId?: string; botId?: string; success: boolean; latencyMs: number; ttftMs?: number; code?: s |
| plugin/reloaded | 'plugin/reloaded'(file: string): void; |
| log/entry | 'log/entry'(entry: { level: LogLevel; plugin: string; message: string; ts: number }): void; |
| approval/asked | 'approval/asked'(request: ApprovalRequest & { requestId: string }): void; |
| approval/decided | 'approval/decided'(result: { requestId: string; outcome: ApprovalOutcome; action: string; /** 人工拒绝/批准时填写的原因，脱敏后进入审计事件。 */ reason?: string; }): void; |
| tools/pre-execute | 'tools/pre-execute'(exec: ToolExecution): ToolDecision \| undefined \| Promise<ToolDecision \| undefined>; |
| tools/guard | 'tools/guard'(exec: ToolExecution): { deny: string } \| void; |
| tools/settled | 'tools/settled'(completion: ToolCompletion): void; |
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
| 目录形态子模块导入 | 相对路径随目录深度变化而失效 | 统一从 `#kenshio/sdk` 导入插件契约 |
| 扩展页用 `confirm()` | 沙箱里静默失效 | 用两次点击确认 + 行内状态文本 |
| 扩展页直接 `fetch('/api/...')` | 跨源被拒 | 只用 `window.KenshioBridge` |
| 工具里同步等长任务 | 超时后仍产生副作用 | `ctx.jobs.start()` 后立即返回 |
| 定时器里 `void async()` | 未捕获异常 → 进程退出 | `void fn().catch(log)` |
| 业务 JSON 用 `writeFileSync` | 半截文件被当空数据 | 用 `writeJsonAtomic` |

## 5. 高频方法语义（该用 / 不该用）

发行包的 minCoreVersion 必须等于当前 SDK 契约版本 3。存储仅支持 ensureSchema(owner, version, tables, ddl) 首次建表或校验；不要用默认值覆盖无法解析的私有状态。详见[当前格式边界](changes/strict-2.4.md)。

> **v2 优先**：新代码先看 v2 核心服务 —— `ctx.cognitive`（认知账本）、`ctx.platform`（统一接入）、`ctx.media`（多模态资产库）、`ctx.actor`（按 `scopeKey` 串行调度）、`ctx.graph`（8 节点状态图）。`ctx.pipeline` 是正式流水线服务（`src/engine/pipeline.ts`）：工具注册/权限链、守卫与**显式回合规则**（`registerTurnRule`）在这里；v1 的 `filter` / `decide` 优先级链与 `bot/reply-committed` 已在 2.1.11 删除。`bot/prepare-context`、`bot/after-llm` 分别用于上下文注入和回复处理。

| 方法 / 服务 | 该用 | 不该用 | 错误示例后果 |
| :--- | :--- | :--- | :--- |
| `ctx.cognitive` | 读写认知原子/核心块/人格、`SUPERSEDES` 更替与召回 | 自己拼 SQL 访问 `atoms` / `links` | 绕过隐私墙与更替一致性（`ISOL-01` 禁止），旧事实复活或跨群串台 |
| `ctx.platform` | 发消息、`endpoint` ↔ `scopeKey` 映射、适配器动作 | 写死 `platform: 'onebot'` 或用 sessionId 猜作用域 | 换协议丢记忆、把消息投到错误会话 |
| `ctx.media` | 媒体入库/富化复用/角色（`ephemeral`/`meme`/`pinned`）/GC | 自己往 `data/media` 或临时目录写文件 | 绕过内容寻址去重、角色权限与免 GC 规则 |
| `ctx.actor` / `ctx.graph` | 需要按 `scopeKey` 串行、读取状态图轨迹或 `Replay/Fork` | 自建并发队列、改写图节点顺序 | 与状态图竞争，破坏 0-token 重演与串行互斥 |
| `ctx.pipeline.registerTool` | 需要模型或用户触发的**动作**（发消息、查数据、改状态） | 只是想拦截/改写一条已有消息时 | 用工具做门控会把逻辑塞进模型回路，token 翻倍 |
| `ctx.pipeline.registerGuard` | 前置拦截：按**注册顺序**执行，返回 `false` 即终止 | 在 guard 里做副作用（发送/写库） | `SafetyGate` 先于所有 guard 且不可绕过；guard 内发送会重复回复 |
| `ctx.pipeline.registerTurnRule` | 需要按会话规则设置模型/人格并收紧工具白名单（`id` + `resolve(req)`） | 注册多条规则抢优先级或改写不属于自己的字段 | `allowedTools` 取集合交集，其余字段「首个写入者锁定」；安全拦截请用 guard |
| `ctx.pipeline.registerGuard` | 前置拦截：按**注册顺序**执行，返回 `false` 即终止 | 在 guard 里做副作用（发送/写库） | `SafetyGate` 先于所有 guard 且不可绕过；guard 内发送会重复回复 |
| `ctx.jobs.start` | 任何**可能超过 120s** 的工作（CLI 演进、批量抓取、外部轮询） | 几秒内能完成的查询（直接 await 更快，省调度开销） | 在工具里同步等长任务 → 120s 超时，副作用还在跑 |

### 生命周期

- `bot/message-observe`：只读观察（记录活跃、统计），**不许**回复；
- `bot/prepare-context`：在 Node 5 的 `selectTools` 之后触发，可读取本轮真实 `req.tools`；只写 `req.contextSlots[<插件名>]`，不要改 `history`；
- `bot/after-llm`：返回 `null` 可取消发送/回写（慎用）；新插件由状态图 `decorate_effects` 统一处理；
- `ctx.effect(fn)`：注册卸载回调，定时器/监听器必须在这里清理。

> 硬边界：`src/engine/pipeline.ts` 中 `SafetyGate` 先于所有 guard 执行，`registerGuard` 按注册顺序串行且不恢复优先级竞争，任何插件都**不能**绕过 `SafetyGate`；同步消息守卫（`registerGuard`）由 TurnRunner 在 8 节点内执行，`handleControl` 的 0-token 控制面同样先过 `SafetyGate`。

## 6. 类型索引（供检索，不含实现细节）

| 类型 | 种类 | 签名 |
| :--- | :--- | :--- |
| Context | interface | interface Context { onebotAdapter: OneBotAdapterService } |
| PluginJsonStore | interface | export interface PluginJsonStore<T> { readonly filePath: string; load(): T; save(value: T): void; update(mutator: (current: T) => T): T; } |
| PluginJsonStoreOptions | interface | export interface PluginJsonStoreOptions<T> { /** 仅文件不存在时返回的新值；每次都会重新调用并做深拷贝。 */ defaultValue: () => T; /** 可选的结构校验；失败时拒绝读写。 */ validate?: (value: unknown) => bo |
| RankedCandidate | interface | export interface RankedCandidate { id: number; score?: number; } |
| HostAddressResolver | type | export type HostAddressResolver = (host: string) => Promise<readonly string[]>; |
| SystemProxyConfig | interface | export interface SystemProxyConfig { httpProxy?: string; noProxy?: readonly string[]; } |
| SandboxDriverMode | type | export type SandboxDriverMode = 'auto' \| 'local' \| 'sidecar'; |
| LocalSandboxRequest | interface | export interface LocalSandboxRequest { scopeHash: string; language: 'python' \| 'bash'; code: string; timeoutSec: number; signal: AbortSignal; } |
| SandboxResponse | interface | export interface SandboxResponse { ok: boolean; exitCode: number; timedOut: boolean; stdout: string; stderr: string; changedFiles: Array<{ path: string; size: n |
| ActionCard | interface | export interface ActionCard { title: string; description?: string; actions: ActionCardAction[]; } |
| ActionCardAction | type | export type ActionCardAction = \| { label: string; kind: 'prompt'; prompt: string } \| { label: string; kind: 'navigate'; route: string } \| { label: string; kind: |
| ActorJobResult | interface | export interface ActorJobResult { ids: readonly string[]; status: ActorJobStatus; error?: string; startedAt: number; finishedAt: number; } |
| AdapterCapabilities | interface | export interface AdapterCapabilities { streaming: boolean; quote: boolean; forward: boolean; segmentedReply: boolean; richSegments: boolean; nativeImages?: bool |
| ApprovalAnswerer | type | export type ApprovalAnswerer = (request: ApprovalRequest) => Promise<ApprovalOutcome> \| ApprovalOutcome; |
| ApprovalDecisionResult | type | export type ApprovalDecisionResult = { ok: boolean; allow: boolean; kind?: 'blocking' \| 'proposal'; applied?: boolean; summary?: string; requiresRestart?: boole |
| ApprovalDiffEntry | interface | export interface ApprovalDiffEntry { readonly field: string; readonly before: unknown; readonly after: unknown; } |
| ApprovalOutcome | type | export type ApprovalOutcome = 'allowed-once' \| 'rejected' \| 'cancelled' \| 'unavailable'; |
| ApprovalPolicy | type | export type ApprovalPolicy = 'ask' \| 'never'; |
| ApprovalProposalApplication | interface | export interface ApprovalProposalApplication { applied: boolean; summary?: string; requiresRestart?: boolean; error?: string; } |
| ApprovalProposalInput | interface | export interface ApprovalProposalInput { action: string; summary: string; category?: string; sessionId?: string; requesterId?: string; /** Defaults to five minu |
| ApprovalProposalRegistration | type | export type ApprovalProposalRegistration = \| { ok: true; requestId: string; expiresAt: number } \| { ok: false; error: string }; |
| ApprovalRequest | interface | export interface ApprovalRequest { /** 请求来源（工具名、操作名），用于审计与人读 */ readonly action: string; /** 面向审批人的简要说明 */ readonly summary: string; /** 结构化参数（会被截断/序列化后展示），不要放密 |
| AtomKind | type | export type AtomKind = 'utterance' \| 'claim' \| 'directive'; |
| AtomRecord | interface | export interface AtomRecord { /** 全局单调递增序号（SQLite AUTOINCREMENT），同时是 FTS/vec 的 rowid。 */ seq: number; id: string; kind: AtomKind; scopeKey: ScopeKey; visibility |
| ChatFinishReason | type | export type ChatFinishReason = \| 'stop' \| 'length' \| 'tool_calls' \| 'content_filter' \| 'unknown'; |
| ChatMessage | interface | export interface ChatMessage { role: 'system' \| 'user' \| 'assistant' \| 'tool'; content: string \| ContentPart[]; toolCallId?: string; toolCalls?: ToolCall[]; /** |
| ChatRequest | interface | export interface ChatRequest { /** Host-only counter shared across attempts; never serialized to a provider. */ attemptBudget?: { take(): void }; /** Actual tra |
| ChatResult | interface | export interface ChatResult { text: string; reasoning?: string; toolCalls?: ToolCall[]; /** 各协议归一化后的停止原因；`length` 时 toolCalls 已被驱动剥离。 */ finishReason?: ChatFini |
| ChatType | type | export type ChatType = 'group' \| 'private'; |
| ClaimInput | interface | export interface ClaimInput { id?: string; scopeKey: ScopeKey; visibility: Visibility; personaId?: string; content: string; /** 更替匹配的实体键（如 `user:u1:favorite-dri |
| CognitiveLedger | interface | export interface CognitiveLedger { /** 当前长期提供者授权；未提供服务时必须是 off。 */ readonly longTermMode: 'full' \| 'readonly' \| 'off'; appendUtterance(input: UtteranceInput): A |
| ContentPart | type | export type ContentPart = \| { type: 'text'; text: string } \| { type: 'image'; path?: string; url?: string }; |
| CoreBlock | interface | export interface CoreBlock { scopeKey: ScopeKey; personaId?: string; key: string; visibility: Visibility; label: string; content: string; revision: number; upda |
| CoreBlockStore | interface | export interface CoreBlockStore { get(scopeKey: ScopeKey, key: string, personaId?: string): CoreBlock \| undefined; list(scopeKey: ScopeKey, personaId?: string): |
| CoreBlockUpsert | interface | export interface CoreBlockUpsert { scopeKey: ScopeKey; personaId?: string; key: string; visibility: Visibility; label: string; content: string; meta?: Record<st |
| Decision | interface | export interface Decision { model?: ModelSlotValue; personaId?: string; allowedTools?: string[]; /** 人格自定义报错文案（模型调用失败时优先于默认提示）。 */ customErrorMessage?: string; |
| Deliverable | interface | export interface Deliverable { path: string; title?: string; mime?: string; kind: DeliverableKind; } |
| DeliverableKind | type | export type DeliverableKind = 'markdown' \| 'code' \| 'image' \| 'table' \| 'file'; |
| DeliveryReceipt | interface | export interface DeliveryReceipt { ok: boolean; adapterId: string; endpoint: Endpoint; scopeKey: ScopeKey; messageId?: string; /** 本次实际被降级的能力（空数组表示原样投递）。 */ deg |
| DeliveryRequest | interface | export interface DeliveryRequest { scopeKey: ScopeKey; content: OutboundMessage; signal?: AbortSignal; threadId?: string; replyToMessageId?: string; /** 强制指定适配器 |
| DeliveryTarget | interface | export interface DeliveryTarget { adapterId: string; endpoint: Endpoint; scopeKey: ScopeKey; chatType: ChatType; targetId: string; threadId?: string; /** 原入站消息， |
| DirectiveInput | interface | export interface DirectiveInput { id?: string; scopeKey: ScopeKey; visibility: Visibility; personaId?: string; directive: FollowupDirective; authorId?: string; |
| EmbedProfile | interface | export interface EmbedProfile { id: string; modality: 'text' \| 'vision'; /** 实际使用的模型 uid（`endpointId/modelId`）。换同名同维度模型时靠它触发向量重建。 */ modelUid?: string; dim: num |
| EmbedRequest | interface | export interface EmbedRequest { texts: string[]; kind: 'query' \| 'document'; modality?: 'text' \| 'vision'; signal?: AbortSignal; } |
| EmbedResult | interface | export interface EmbedResult { vectors: Float32Array[]; profile: EmbedProfile; } |
| Endpoint | type | export type Endpoint = `${string}:${ChatType}:${string}`; |
| ExtPage | interface | export interface ExtPage { pluginName: string; title: string; group?: 'extension' \| 'cognitive'; icon?: string; tooltip?: string; /** * 内置 React 视图键（如 `cron` / |
| ForgetClaimInput | interface | export interface ForgetClaimInput { atomId: string; scopeKey: ScopeKey; personaId?: string; /** 可审计原因；写入 SUPERSEDES evidence。 */ reason?: string; now?: number; |
| ForwardNode | interface | export interface ForwardNode extends RichMessageParts { uin?: string; name?: string; text?: string; images?: string[]; videos?: string[]; } |
| GovernanceActiveSession | interface | export interface GovernanceActiveSession { sessionId: string; platform: string; chatType: ChatType; groupId?: string; groupName?: string; lastSender?: string; l |
| GovernanceCounters | interface | export interface GovernanceCounters { /** 该会话最近 60s 内已放行的触发次数。 */ sentThisMinute: number; /** 该网络内该发送者当日已放行的陌生私聊回复次数。 */ privateMessagesToday: number; } |
| GovernanceRule | interface | export interface GovernanceRule { id?: string; name?: string; sessionId: string; enabled: boolean; mode: 'allow' \| 'deny'; wakeMode: GovernanceWakeMode; /** 仅覆盖 |
| GovernanceWakeMode | type | export type GovernanceWakeMode = 'inherit' \| 'always' \| 'at_only' \| 'command_only'; |
| InboundFile | interface | export interface InboundFile { /** 原始文件名；落盘前必须再做 basename/字符清洗。 */ name: string; data?: Uint8Array; mime?: string; } |
| InboundMedia | interface | export interface InboundMedia { /** 通过回合初步门控后才解析的语音；返回值仍须通过媒体校验。 */ resolve?: (signal: AbortSignal) => Promise<InboundMedia \| undefined>; /** 远程地址（可选）；只允许 http( |
| InboundMessage | interface | export interface InboundMessage { adapterId: string; endpoint: Endpoint; scopeKey: ScopeKey; chatType: ChatType; targetId: string; messageId: string; senderId: |
| InboundMessageInput | interface | export interface InboundMessageInput { adapterId: string; chatType: ChatType; /** 群号或用户 ID。 */ targetId: string; messageId: string; senderId: string; senderName |
| InboundOutcome | interface | export interface InboundOutcome { accepted: boolean; reason?: InboundRejectReason; message?: InboundMessage; } |
| JobEvent | type | export type JobEvent = \| { type: 'registered'; at: number; job: JobInfo } \| { type: 'output'; at: number; job: JobInfo; chunk: string } \| { type: 'settled'; at: |
| JobHandle | interface | export interface JobHandle { readonly id: string; /** 取消/超时/关机信号：长任务必须透传给 fetch/worker 并尽快退出。 */ readonly signal: AbortSignal; /** 覆盖式进度行（如 `3/10 上传中`），供 WebUI |
| JobInfo | interface | export interface JobInfo { id: string; kind: string; label: string; status: JobStatus; owner?: string; progress?: string; output: string; startedAt: number; fin |
| JobSpec | interface | export interface JobSpec { /** 任务类型，同时作为 id 前缀（`cli`、`video`、`crawl`…）。 */ kind: string; /** 面向用户的一行描述。 */ label: string; /** 拥有者会话：用于结果投递、并发配额与访问边界。 */ owner?: |
| JobStatus | type | export type JobStatus = 'running' \| 'stopping' \| 'completed' \| 'killed' \| 'failed'; |
| JsonSchema | type | export type JsonSchema = Record<string, unknown>; |
| JudgeAnswer | type | export type JudgeAnswer = \| { kind: 'choice'; choice: string; confidence: number; probabilities?: Record<string, number> } \| { kind: 'boolean'; probability: num |
| JudgeQuestion | type | export type JudgeQuestion = \| { kind: 'choice'; instruction: string; criteria: Record<string, string> } \| { kind: 'boolean'; instruction: string } \| { kind: 'sc |
| JudgeRequest | interface | export interface JudgeRequest { attemptBudget?: ChatRequest['attemptBudget']; priority?: LlmPriority; questions: Record<string, JudgeQuestion>; state: unknown; |
| LedgerScopeHealth | interface | export interface LedgerScopeHealth extends LedgerScopeOverview { generatedAt: number; kinds: readonly LedgerKindStat[]; pendingVectors: number; members: number; |
| LedgerScopeOverview | interface | export interface LedgerScopeOverview { scopeKey: ScopeKey; activeClaims: number; totalAtoms: number; activeAtoms: number; coreBlocks: number; vectorizedAtoms: n |
| LinkInput | interface | export interface LinkInput { srcId: string; dstId: string; relation: LinkRelation; scopeKey: ScopeKey; visibility: Visibility; weight?: number; evidence?: strin |
| LinkRecord | interface | export interface LinkRecord { seq: number; srcId: string; dstId: string; relation: LinkRelation; scopeKey: ScopeKey; visibility: Visibility; weight: number; evi |
| LinkRelation | type | export type LinkRelation = 'RELATES' \| 'SUPERSEDES' \| 'DERIVED_FROM'; |
| LlmTranscribeRequest | interface | export interface LlmTranscribeRequest { audio: Uint8Array \| Buffer; mimeType: string; filename?: string; language?: string; prompt?: string; /** 显式模型 uid（`endpo |
| LlmTranscribeResult | interface | export interface LlmTranscribeResult { text: string; language?: string; durationSec?: number; /** 实际使用的模型 uid。 */ model: string; } |
| LlmUsage | interface | export interface LlmUsage { botId?: string; modelUid: string; task: ModelTaskRole; sessionId: string; /** 调用方归因；缺省按 task/session 推导，用于观测聚合。 */ callerId?: string |
| LogLevel | type | export type LogLevel = 'debug' \| 'info' \| 'warn' \| 'error'; |
| MediaAsset | interface | export interface MediaAsset { sha256: string; ext: string; mime: string; kind: MediaKind; bytes: number; role: MediaRole; /** 首次入库时的作用域；`ephemeral` 媒体严格绑定它。 */ |
| MediaAssetPatch | interface | export interface MediaAssetPatch { caption?: string; ocrText?: string; moodTags?: readonly string[]; } |
| MediaBatchAction | type | export type MediaBatchAction = 'approve' \| 'reject' \| 'set_role' \| 'enrich' \| 'add_tag' \| 'remove_tag'; |
| MediaBatchOutcome | interface | export interface MediaBatchOutcome { ok: number; failed: number; errors: readonly MediaRejectDetail[]; } |
| MediaEnrichOptions | interface | export interface MediaEnrichOptions { sha256: string; kind: 'vision' \| 'asr'; scopeKey?: string; signal?: AbortSignal; /** Inbound callers defer atom writes unt |
| MediaImportResult | interface | export interface MediaImportResult { imported: number; skipped: number; /** 路径穿越/非法扩展名/sha 不匹配/host-sync 等被拒绝的条目名。 */ rejected: readonly string[]; /** 与 `reject |
| MediaListQuery | interface | export interface MediaListQuery { /** 空串表示不过滤（`global` / `all` 由 API 层展开）。 */ scopeKey?: string; role?: MediaRole; reviewStatus?: MediaReviewStatus; q?: string; |
| MediaListResult | interface | export interface MediaListResult { assets: MediaAsset[]; total: number; /** 全量（同一筛选条件）聚合摘要；分页不影响它。 */ stats: MediaStats; } |
| MediaRole | type | export type MediaRole = 'ephemeral' \| 'meme' \| 'pinned' \| 'file'; |
| MediaSort | type | export type MediaSort = 'created_desc' \| 'last_access_desc' \| 'bytes_desc'; |
| MediaStats | interface | export interface MediaStats { total: number; bytes: number; memes: number; ephemeral: number; pinned: number; untagged: number; pendingReview: number; /** 图片分类按 |
| MediaVault | interface | export interface MediaVault { readonly proactiveMemeEnabled?: boolean; /** Whether a protocol hint may turn an incoming image into a collection candidate. */ re |
| MemberAliasInput | interface | export interface MemberAliasInput { uid: string; /** 群作用域（`<network>:group:<gid>`）。 */ scopeKey: ScopeKey; alias: string; /** 最近一次出现时间；TTL 与收权判定都以它为准。 */ lastSe |
| MemberAliasRecord | interface | export interface MemberAliasRecord { uid: string; alias: string; scopeKey: ScopeKey; visibility: 'group_shared'; firstSeen: number; lastSeen: number; } |
| MessageSegment | interface | export interface MessageSegment { type: string; data: Record<string, unknown>; } |
| MessageTarget | interface | export interface MessageTarget { platform: string; sessionId: string; } |
| ModelCallParams | interface | export interface ModelCallParams { temperature?: number; maxTokens?: number; topP?: number; /** * 思考程度（provider-specific）。语义由各 provider/网关决定：OpenAI 支持 * minimal |
| ModelInfo | interface | export interface ModelInfo { uid: string; contextWindow?: number; maxTokens?: number; capabilities: ModelInfoCapabilities; } |
| ModelInfoCapabilities | interface | export interface ModelInfoCapabilities { vision: boolean; tools: boolean; jsonMode: boolean; reasoning: boolean; embedding: boolean; decision?: boolean; } |
| ModelSlotValue | interface | export interface ModelSlotValue { uid: string; fallbackUid?: string; params?: ModelCallParams; } |
| ModelTaskRole | type | export type ModelTaskRole = typeof MODEL_TASK_ROLES[number]; |
| OutboundMessage | interface | export interface OutboundMessage { text?: string; textAsVoiceFallback?: boolean; /** 分段气泡；需要 `segmentedReply` 能力，否则合并为单条。 */ segments?: readonly string[]; /** 与 |
| PendingApproval | interface | export interface PendingApproval { requestId: string; action: string; summary: string; details?: unknown; sessionId?: string; requesterId?: string; createdAt: n |
| PersonaCreateInput | interface | export interface PersonaCreateInput { preferences?: PersonaPreferences; id: string; name: string; body: string; memoryMode?: PersonaMemoryMode; beginDialogs?: r |
| PersonaEvolutionInput | interface | export interface PersonaEvolutionInput { personaId: string; proposedBody: string; rationale?: string; baseRevision?: number; } |
| PersonaEvolutionRecord | interface | export interface PersonaEvolutionRecord { id: string; personaId: string; /** 受控演化区块：只允许 IRIS_EVOLUTION。 */ block: 'IRIS_EVOLUTION'; status: 'pending' \| 'approve |
| PersonaPatch | interface | export interface PersonaPatch { preferences?: PersonaPreferences; memoryMode?: PersonaMemoryMode; name?: string; body?: string; beginDialogs?: readonly ChatMess |
| PersonaRecord | interface | export interface PersonaRecord { preferences?: PersonaPreferences; id: string; name: string; isDefault: boolean; /** 人格正文（对应 v1 systemPrompt）。 */ body: string; |
| PersonaPreferences | interface | export interface PersonaPreferences { modelUid?: string; fallbackUid?: string; knowledgeBaseIds?: number[]; voiceProfileId?: string; /** Missing means all permi |
| PersonaMemoryMode | type | export type PersonaMemoryMode = 'shared' \| 'persona'; |
| PersonaContext | interface | export interface PersonaContext { personaId: string; memoryMode: PersonaMemoryMode; } |
| PersonaStore | interface | export interface PersonaStore { create(input: PersonaCreateInput): PersonaRecord; get(id: string): PersonaRecord \| undefined; list(): PersonaRecord[]; getDefaul |
| PersonaToolMode | type | export type PersonaToolMode = 'all' \| 'selected' \| 'none'; |
| PipelineRequest | interface | export interface PipelineRequest { signal?: AbortSignal; platformScopeKey?: ScopeKey; event: UnifiedMessageEvent; decision: Decision; contextSlots: Record<strin |
| PipelineRuntimeConfig | interface | export interface PipelineRuntimeConfig { /** 钩子/守卫/回合规则的统一超时（毫秒）。 */ hookTimeoutMs: number; /** 无权限指令是否回一句提示。 */ noPermissionReply: boolean; /** v2 SafetyGate 拦 |
| PlatformAdapter | interface | export interface PlatformAdapter { readonly id: string; /** 逻辑记忆域，例如 `qq`、`web` 或 `telegram`，可与适配器 ID 不同。 */ readonly network: string; /** Bot 自身账号 ID：用于入站防自回环。 |
| PlatformCapability | type | export type PlatformCapability = \| 'streaming' \| 'quote' \| 'forward' \| 'segmentedReply' \| 'richSegments' \| 'actions'; |
| PlatformManager | interface | export interface PlatformManager { registerAdapter(adapter: PlatformAdapter): () => void; removeAdapter(adapterId: string): Promise<void>; listAdapters(): reado |
| PlatformNotice | interface | export interface PlatformNotice { adapterId: string; /** 归一化后的标准类型；未知原始类型统一为 `unknown` 并保留 raw。 */ kind: PlatformNoticeKind; /** 原始 notice_type（诊断用）。 */ rawKind |
| PlatformNoticeEvent | interface | export interface PlatformNoticeEvent { platform: string; kind: string; sessionId?: string; groupId?: string; userId?: string; targetId?: string; messageId?: str |
| PluginCache | interface | export interface PluginCache { get<T = unknown>(key: string): T \| undefined; set(key: string, value: unknown, ttlMs?: number): void; del(key: string): void; rea |
| PluginConfigSchema | interface | export interface PluginConfigSchema { title: string; fields: Record<string, SchemaField>; } |
| PluginLogger | interface | export interface PluginLogger { debug(message: string, ...rest: unknown[]): void; info(message: string, ...rest: unknown[]): void; warn(message: string, ...rest |
| PluginManifest | interface | export interface PluginManifest { id?: string; permissions?: string[]; /** 插件自身版本（语义化版本字符串，自由格式） */ version?: string; /** 发行包必填，必须等于 CONTRACT_VERSION。 */ minCor |
| PrivacyViewer | interface | export interface PrivacyViewer { scopeKey: ScopeKey; network: string; chatType: ChatType; /** 私聊视角的用户 uid；群聊视角可省略。 */ uid?: string; /** 回放/测试注入的当前时间（ms）；缺省用系统时间 |
| ProgressEvent | type | export type ProgressEvent = { kind: 'delta' \| 'reasoning' \| 'tool_start' \| 'tool_end'; text?: string; tool?: string; }; |
| QuotedMessage | interface | export interface QuotedMessage { messageId?: string; senderId?: string; senderName?: string; text?: string; images?: { url?: string; path?: string }[]; videos?: |
| ReplyContent | type | export type ReplyContent = \| string \| (RichMessageParts & { text?: string; images?: string[]; /** * 显式交稿产物：由 `present_artifact` 等工具返回。 * WebChat 用它在右侧产物抽屉中打开预览； |
| RichMessageParts | interface | export interface RichMessageParts { /** 仅在语音确定未发出时回退到已审核文本。 */ textAsVoiceFallback?: boolean; /** @ 目标 QQ（OneBot `at` 段）。 */ ats?: string[]; /** QQ 表情 ID（OneBot |
| SchemaField | type | export type SchemaField = SchemaFieldCommon & ( \| { type: 'string' \| 'textarea' \| 'string[]'; default?: unknown; secret?: boolean; } \| { type: 'number'; default |
| ScopeKey | type | export type ScopeKey = `${string}:${ChatType}:${string}` \| `persona:${string}`; |
| SenderRole | type | export type SenderRole = 'owner' \| 'admin' \| 'member'; |
| SupersedeInput | interface | export interface SupersedeInput { scopeKey: ScopeKey; visibility: Visibility; personaId?: string; content: string; subjectKey: string; anchors?: readonly string |
| SupersedeResult | interface | export interface SupersedeResult { claim: AtomRecord; superseded: readonly AtomRecord[]; edges: readonly LinkRecord[]; } |
| ToolActionResult | interface | export interface ToolActionResult { status: 'confirmed' \| 'rejected' \| 'unknown'; summary: string; resourceId?: string; resourceCreatedAt?: number; nextRunAt?: |
| ToolCall | interface | export interface ToolCall { id: string; /** Only carried between Gemini's matching call and response; never synthesize it. */ geminiCallId?: string; name: strin |
| ToolCallContext | interface | export interface ToolCallContext { event?: UnifiedMessageEvent; signal: AbortSignal; reportAction?(result: ToolActionResult): void; /** Recheck the live executi |
| ToolCompletion | interface | export interface ToolCompletion { toolName: string; outcome: 'success' \| 'error' \| 'timeout' \| 'denied' \| 'cancelled'; durationMs: number; finishedAt: number; } |
| ToolDecision | type | export type ToolDecision = \| { kind: 'allow' } \| { kind: 'deny'; reason: string } \| { kind: 'ask'; reason?: string }; |
| ToolExecution | interface | export interface ToolExecution { readonly toolName: string; readonly plugin: string; readonly args: unknown; readonly event?: UnifiedMessageEvent; /** `/stop`、A |
| ToolInfo | interface | export interface ToolInfo { name: string; plugin: string; spec: ToolSpec; policy?: ToolPolicy; conflictAlias?: string; } |
| ToolPolicy | type | export type ToolPolicy = Partial< Pick<ToolSpec, 'scope' \| 'adminOnly' \| 'triggers' \| 'resident' \| 'timeoutMs'> > & { enabled?: boolean; slashAlias?: string; }; |
| ToolResultDecision | type | export type ToolResultDecision = \| { kind: 'accept' } \| { kind: 'block'; feedback: string }; |
| ToolSchema | interface | export interface ToolSchema { name: string; description: string; parameters: JsonSchema; } |
| ToolSpec | interface | export interface ToolSpec<A = Record<string, unknown>> extends ToolSchema { /** Optional write intent. Not a grant and not part of the tool schema sent to a mod |
| TraceRecord | interface | export interface TraceRecord { sessionId: string; stages: { name: string; ms: number; note?: string }[]; droppedTools: number; usage?: LlmUsage; } |
| TurnCompleted | interface | export interface TurnCompleted { event: UnifiedMessageEvent; scopeKey: ScopeKey; /** `committed` 才会被治理/统计计入；blocked/failed 仅用于清理在途状态。 */ outcome: 'committed' \| |
| TurnMeta | interface | export interface TurnMeta { usage?: LlmUsage; timings: { compileMs: number; reasonMs: number; totalMs: number; }; } |
| TurnRouting | interface | export interface TurnRouting { model?: ModelSlotValue; personaId?: string; allowedTools?: string[]; /** 非空即终止本轮（原因写入 step trace）。 */ halt?: string; } |
| TurnRule | interface | export interface TurnRule { /** 规则所有者（插件名），写入 `decision.decidedBy` 做溯源。 */ readonly id: string; resolve( req: PipelineRequest, ): TurnRouting \| undefined \| void |
| TurnStarted | interface | export interface TurnStarted { event: UnifiedMessageEvent; platformScopeKey: ScopeKey; scopeKey: ScopeKey; } |
| UnifiedImpulse | interface | export interface UnifiedImpulse { id: string; kind: ImpulseKind; scopeKey: ScopeKey; chatType: ChatType; /** 逻辑记忆域：qq / web。 */ network: string; adapterId?: str |
| UnifiedMessageEvent | interface | export interface UnifiedMessageEvent { platform: string; chatType: ChatType; /** 适配器视角的会话键（`group:<gid>` / `private:<uid>`）；仅供插件历史与 WebChat 使用。 */ sessionId: st |
| UtteranceInput | interface | export interface UtteranceInput { id?: string; scopeKey: ScopeKey; visibility: Visibility; personaId?: string; adapterId?: string; content: string; enrichedText |
| Visibility | type | export type Visibility = 'public' \| 'group_shared' \| 'private'; |
| WaitNextReplyOptions | interface | export interface WaitNextReplyOptions { sessionId: string; senderId?: string; /** 默认 60s，最终钳制在 1s..300s。 */ timeoutMs?: number; signal?: AbortSignal; filter?: ( |
| WebuiRequest | interface | export interface WebuiRequest { params?: Record<string, string>; query?: Record<string, string \| undefined>; body?: Record<string, unknown>; headers?: Record<st |
| WebuiResponse | interface | export interface WebuiResponse { writeHead?(status: number, headers?: Record<string, string \| number \| string[]>): unknown; write?(chunk: string \| Uint8Array): |
---

**维护约定**：手改本文件的下次生成会被覆盖；要补说明请改 `scripts/gen-plugin-contract.mjs` 的模板段。
