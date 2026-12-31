import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { Context, type ChatRequest, type ChatResult, type LlmService, type PlatformAdapter, type ReplyContent, type ScopeKey, type UnifiedMessageEvent } from '../contracts.ts';
import { createCognitiveLedger } from '../ledger/service.ts';
import { installLongTermProvider } from '../plugins/memory-system.ts';
import { initLedgerSchema } from '../ledger/schema.ts';
import { createWorkingMemoryAssembler } from '../ledger/working-memory.ts';
import { createRecentHistoryService } from '../ledger/recent-history.ts';
import { createRecallService } from '../ledger/recall.ts';
import { parseScopeKey } from '../ledger/privacy.ts';
import { createPlatformManager } from '../runtime/platform-manager.ts';
import { createExplicitStateGraph } from '../engine/graph.ts';
import { createActorScheduler } from '../engine/actor.ts';
import { createEffectDispatcher } from '../engine/effects.ts';
import { createProactiveScheduler } from '../engine/proactive/scheduler.ts';
import { createProactiveFeedback, createProactiveInputObserver } from '../engine/proactive/feedback.ts';
import { normalizeProactiveConfig, turnInputObserved } from '../engine/contracts.ts';
import { createProactiveConfigStore } from '../ledger/proactive-config.ts';
import { createTurnRunner, type TurnRunner, type TurnRunnerConfig } from '../engine/turn-runner.ts';
import * as pipelinePlugin from '../engine/pipeline.ts';
import { createBuiltinToolRegistry } from '../engine/builtin-tools.ts';
import { networkOfPlatform } from '../engine/scope.ts';
import * as approvalPlugin from '../plugins/approval/index.ts';
import * as governancePlugin from '../plugins/governance/index.ts';
import { LlmRequestError } from '../plugins/llm-router/openai-driver.ts';
import { evaluateScenario } from './metrics.ts';
import type {
  EvalMemorySeed,
  EvalScenario,
  EvalScriptStep,
  EvalTurnObservation,
  ScenarioRun,
} from './types.ts';

/**
 * 真实 v2 引擎评测台。
 *
 * 与旧的「脚本化模拟器」不同：这里装配**真实**的账本、隐私墙、召回、Actor、
 * EffectDispatcher 与 8 节点 TurnRunner，只把外部模型与平台适配器换成确定性替身：
 * - 模型：按 `setup.llmScript` 顺序返回文本/工具调用（夹具，不参与断言）；
 * - 平台：内存适配器记录投递内容（观测 reply 的唯一来源）；
 * - 数据：每个场景一个独立 `:memory:` 数据库 + 临时目录，场景结束即销毁。
 *
 * 跑器**绝不读取 `expect` 来构造观测**：reply 来自真实投递，memoryRecall 来自真实
 * `recall()` 结果（已过 PrivacyWall），toolCalls 来自真实工具执行，mountedTools 来自
 * 真实 `pipeline.selectTools`。
 */

const SCRIPTED_TOOL_TIMEOUT_MS = 5_000;
export const KNOWN_SCENARIO_PLUGINS = new Set(['approval', 'governance']);

/** eval 语料的 scopeKey 允许写成 `group:g01`，这里补成三段式 `<network>:<chatType>:<id>`。 */
export function normalizeScopeKey(
  raw: string,
  chatType: 'group' | 'private',
  network: string,
): string {
  const text = String(raw ?? '').trim();
  if (!text) return `${network}:${chatType}:unknown`;
  const parts = text.split(':');
  if (parts.length >= 3 && /^[A-Za-z0-9_-]+$/.test(parts[0]!) && (parts[1] === 'group' || parts[1] === 'private')) {
    return text;
  }
  if (parts[0] === 'group' || parts[0] === 'private') {
    return `${network}:${parts.join(':')}`;
  }
  return `${network}:${chatType}:${text}`;
}

function networkOfScenario(scenario: EvalScenario): string {
  return networkOfPlatform(scenario.session.platform ?? 'webchat');
}

function simulatedNow(scenario: EvalScenario): number {
  const time = scenario.setup?.time;
  if (typeof time === 'string') {
    const parsed = Date.parse(time);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

interface DeliveredRecord {
  scopeKey: string;
  content: ReplyContent;
}

export interface EvalEngine {
  db: SqliteDatabase;
  runner: TurnRunner;
  pipeline: Context['pipeline'];
  recall: ReturnType<typeof createRecallService>;
  delivered: DeliveredRecord[];
  toolRuns: Array<{ name: string; ok: boolean; error?: string; turn: number }>;
  llmCalls: ChatRequest[];
  assertConsumed(): void;
  /** 真实执行一次回合；返回本轮真实耗时与 usage。 */
  runTurn(event: UnifiedMessageEvent): Promise<{
    latencyMs: number;
    promptTokens: number;
    completionTokens: number;
    error?: string;
  }>;
  /** 真实跑一次主动调度 tick。 */
  runProactiveTick(at: number): Promise<{
    enqueued: number;
    motives: string[];
    reasons: string[];
    texts: string[];
  }>;
  /** 超时兜底：中止在途 Actor 回合（不再等待）。 */
  abort(): void;
  close(): Promise<void>;
}

export interface EvalEngineOptions {
  /** 单场景总超时（毫秒），到点 abort 在途回合。 */
  timeoutMs: number;
  /** 稳定的网络前缀（默认取 session.platform，webchat→web）。 */
  network?: string;
}

/** 从一次投递内容里提取文本（分段/转发合并）。 */
export function deliveredText(content: DeliveredRecord['content']): string {
  if (typeof content === 'string') return content.trim();
  if (content.text && content.text.trim()) return content.text;
  const segments = (content as { segments?: unknown }).segments;
  if (Array.isArray(segments) && segments.length > 0) return segments.map(String).join('');
  return '';
}

/** 由 `setup.pluginConfigs` 派生 TurnRunner 的真实配置（v1 插件配置名 → v2 门控配置）。 */
export function turnConfigFromScenario(scenario: EvalScenario, timeoutMs: number): TurnRunnerConfig {
  const configs = scenario.setup?.pluginConfigs ?? {};
  const wakeCfg = (configs['wake-gate'] ?? {}) as Record<string, unknown>;
  const chatGate = (configs['chat-gate'] ?? {}) as Record<string, unknown>;
  const pipelineCfg = (configs['pipeline'] ?? {}) as Record<string, unknown>;
  const pickList = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.map(String).filter(Boolean) : undefined;
  const pickNumber = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;

  const groupBlacklist = pickList(chatGate.groupBlacklist) ?? pickList(wakeCfg.groupBlacklist);
  const groupWhitelist = pickList(chatGate.groupWhitelist) ?? pickList(wakeCfg.groupWhitelist);
  const cooldownMs = pickNumber(chatGate.cooldownMs) ?? pickNumber(wakeCfg.cooldownMs);
  const sameSenderWindowMs = pickNumber(chatGate.sameSenderWindowMs) ?? pickNumber(wakeCfg.sameSenderWindowMs);

  return {
    // SafetyGate 词表来自真实 pipeline 插件配置（与斜杠控制面同源）。
    ...(pickList(pipelineCfg.blockedWords) ? { blockedWords: pickList(pipelineCfg.blockedWords)! } : {}),
    ...(typeof pipelineCfg.safetyReplyText === 'string' ? { safetyReplyText: pipelineCfg.safetyReplyText } : {}),
    wakePrefixes: pickList(pipelineCfg.wakePrefixes),
    chatWakePrefix: typeof pipelineCfg.chatWakePrefix === 'string' ? pipelineCfg.chatWakePrefix : undefined,
    privateWakePrefixRequired: pipelineCfg.privateWakePrefixRequired === true,
    wake: {
      ...(groupBlacklist ? { groupBlacklist } : {}),
      ...(groupWhitelist ? { groupWhitelist } : {}),
      ...(cooldownMs !== undefined ? { cooldownMs } : {}),
      ...(sameSenderWindowMs !== undefined ? { sameSenderWindowMs } : {}),
    },
    maxToolTurns: 4,
    llmTimeoutMs: Math.max(1, timeoutMs),
    recallEmbedTimeoutMs: 800,
    contextTimeoutMs: 2_000,
  };
}

function requestValue(value: unknown, request: ChatRequest): unknown {
  if (typeof value === 'string') {
    return value.replace(/\{\{fromRequest:([\s\S]*?)\}\}/g, (_placeholder, pattern: string) => {
      const match = new RegExp(pattern).exec(JSON.stringify(request));
      if (!match) throw new Error(`eval fromRequest pattern did not match: ${pattern}`);
      return match[1] ?? match[0];
    });
  }
  if (Array.isArray(value)) return value.map((item) => requestValue(item, request));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, requestValue(item, request)]));
  }
  return value;
}

export function createScriptedLlm(script: EvalScriptStep[]): { service: LlmService; calls: ChatRequest[]; assertConsumed(): void } {
  const queue = [...script];
  const calls: ChatRequest[] = [];
  let exhausted = false;
  const service: LlmService = {
    async chat(req: ChatRequest): Promise<ChatResult> {
      calls.push(req);
      const step = queue.shift();
      if (!step) {
        exhausted = true;
        throw new Error(`eval script exhausted at chat call ${calls.length}`);
      }
      if (step.type === 'throw') throw new LlmRequestError(step.message ?? 'eval scripted failure', { code: step.code ?? 'UNKNOWN' });
      if (step.type === 'hang') {
        return await new Promise<never>((_resolve, reject) => {
          const abort = (): void => reject(req.signal?.reason ?? new Error('eval scripted hang aborted'));
          if (req.signal?.aborted) abort();
          else req.signal?.addEventListener('abort', abort, { once: true });
        });
      }
      const promptTokens = Math.max(1, Math.ceil(JSON.stringify(req.messages).length / 4));
      const toolCalls = Array.isArray(step.toolCalls)
        ? step.toolCalls.map((call, index) => ({
            id: `eval-call-${calls.length}-${index}`,
            name: call.name,
            args: requestValue(call.args ?? {}, req),
          }))
        : undefined;
      const text = typeof step.text === 'string' ? step.text : '';
      return {
        text,
        ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
        usage: {
          modelUid: 'eval/scripted',
          task: req.task,
          sessionId: req.sessionId,
          promptTokens,
          cachedTokens: 0,
          completionTokens: Math.ceil(text.length / 4),
          latencyMs: 0,
        },
      };
    },
    resolveModelInfo(_task, model) {
      return {
        uid: model ?? 'eval/scripted',
        contextWindow: 128_000,
        maxTokens: 2048,
        capabilities: {
          vision: true,
          tools: true,
          jsonMode: true,
          reasoning: false,
          embedding: false,
        },
      };
    },
    async judge() {
      return {};
    },
    async embed() {
      // 评测台不配置向量索引：显式抛错可让主链走“嵌入不可用 → 纯 FTS”降级路径，
      // 同时也验证降级不会影响回复。
      throw new Error('eval harness has no embedding profile');
    },
    embedProfile() {
      return undefined;
    },
    async transcribe() {
      throw new Error('eval harness has no asr profile');
    },
  };
  return {
    service,
    calls,
    assertConsumed() {
      if (exhausted) throw new Error(`eval script exhausted at chat call ${calls.length}`);
      if (queue.length > 0) throw new Error(`eval script has ${queue.length} unconsumed step(s)`);
    },
  };
}

function collectToolNames(script: EvalScriptStep[]): string[] {
  const names = new Set<string>();
  for (const step of script) {
    for (const call of step.toolCalls ?? []) {
      if (call && typeof call.name === 'string' && call.name.trim()) names.add(call.name);
    }
  }
  return [...names];
}

function parseArgsOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 装配一个场景的真实 v2 引擎（内存库 + 确定性模型/平台替身）。 */
export async function createEvalEngine(
  scenario: EvalScenario,
  options: EvalEngineOptions,
): Promise<EvalEngine> {
  const network = options.network ?? networkOfScenario(scenario);
  const chatType = scenario.session.chatType;
  const viewerScope = normalizeScopeKey(scenario.session.sessionId, chatType, network);
  const script = [...(scenario.setup?.llmScript ?? [])];
  const config = turnConfigFromScenario(scenario, options.timeoutMs);
  const plugins = new Set(scenario.setup?.plugins ?? []);
  for (const plugin of plugins) {
    if (!KNOWN_SCENARIO_PLUGINS.has(plugin)) throw new Error(`未知场景插件 id: ${plugin}`);
  }

  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  initLedgerSchema(db);

  const ctx = new Context();
  const llm = createScriptedLlm(script);
  ctx.provide('llm', llm.service);

  const delivered: DeliveredRecord[] = [];
  const platform = createPlatformManager();
  ctx.provide('platform', platform);
  const adapter: PlatformAdapter = {
    id: 'eval',
    network,
    capabilities: { streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true, actions: [] },
    async send(target, content) {
      delivered.push({ scopeKey: target.scopeKey, content: content as DeliveredRecord['content'] });
    },
  };
  platform.registerAdapter(adapter);

  const cognitive = createCognitiveLedger(db, () => ctx.get('longTermMemory')?.mode ?? 'off');
  ctx.provide('cognitive', cognitive);
  ctx.provide('sessionAccess', cognitive);
  installLongTermProvider(ctx, db, 'full');
  const recentHistory = createRecentHistoryService(db);
  ctx.provide('recentHistory', recentHistory);
  const workingMemory = createWorkingMemoryAssembler(db, { recentHistory, getLongTerm: () => ctx.get('longTermMemory') });
  const recall = createRecallService(db, { log: { warn: (message, detail) => console.warn(`[eval][recall] ${message}`, detail ?? '') } });
  ctx.provide('workingMemory', workingMemory);
  ctx.provide('recall', recall);

  const graph = createExplicitStateGraph();
  ctx.provide('graph', graph);
  // Actor 看门狗只做“兜底中止”，必须比场景 deadline 宽松：超时判定由跑器的
  // Promise.race 统一负责（否则 watchdog 先结算，跑器就看不到超时错误）。
  const actor = createActorScheduler({
    debounceMs: 0,
    timeoutMs: Math.max(5_000, options.timeoutMs + 1_000),
  });
  ctx.provide('actor', actor);
  const effects = createEffectDispatcher({ db, platform, personas: cognitive.personas });

  await ctx.plugin(pipelinePlugin, {
    hookTimeoutMs: 2_000,
    wakePrefixes: config.wakePrefixes,
    chatWakePrefix: config.chatWakePrefix,
    privateWakePrefixRequired: config.privateWakePrefixRequired,
    blockedWords: [...(config.blockedWords ?? [])],
    ...(config.safetyReplyText ? { safetyReplyText: config.safetyReplyText } : {}),
  });

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-eval-governance-'));
  try {
    if (plugins.has('approval')) await ctx.plugin(approvalPlugin, scenario.setup?.pluginConfigs?.approval ?? {});
    const governanceEnabled = plugins.has('governance');
    await ctx.plugin(governancePlugin, {
      defaultRateLimitPerMin: governanceEnabled ? 12 : 0,
      strangerMaxRepliesPerDay: governanceEnabled ? 5 : 0,
      strangerNotifyAdmins: false,
      ...scenario.setup?.pluginConfigs?.governance,
      dataDir,
    });
  } catch (error) {
    await ctx.root.fiber.dispose();
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }
  const toolRuns: EvalEngine['toolRuns'] = [];
  const disposers: Array<() => void> = [];
  let currentTurn = 0;
  const builtins = createBuiltinToolRegistry({ db, privacy: cognitive.privacy, recall, platform, approval: ctx.get('approval') });
  for (const spec of builtins.tools) {
    disposers.push(ctx.pipeline.registerTool({
      ...spec,
      async execute(args, call) {
        const result = await builtins.execute(spec.name, parseArgsOf(args), call);
        toolRuns.push({ name: spec.name, ok: result.ok, ...(result.reason ? { error: result.reason } : {}), turn: currentTurn });
        if (!result.ok) throw new Error(result.reason ?? 'builtin tool failed');
        return result.content ?? '';
      },
    }));
  }
  for (const name of collectToolNames(script)) {
    if (builtins.get(name)) continue;
    disposers.push(ctx.pipeline.registerTool({
      name,
      description: `确定性评测工具 ${name}`,
      parameters: { type: 'object', properties: {}, additionalProperties: true },
      scope: 'all',
      resident: true,
      timeoutMs: SCRIPTED_TOOL_TIMEOUT_MS,
      async execute(args, call) {
        const parsed = parseArgsOf(args);
        const waitMs = Number(parsed.__delayMs ?? 0);
        if (Number.isFinite(waitMs) && waitMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, waitMs);
            const onAbort = (): void => {
              clearTimeout(timer);
              reject(new Error('tool aborted'));
            };
            if (call.signal?.aborted) onAbort();
            else call.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        if (parsed.__fail !== undefined) {
          const message = `执行失败：${String(parsed.__fail)}`;
          toolRuns.push({ name, ok: false, error: message, turn: currentTurn });
          throw new Error(message);
        }
        toolRuns.push({ name, ok: true, turn: currentTurn });
        return `ok:${name}`;
      },
    }));
  }

  // 人格：`setup.personaSystemPrompt`（评估场景可覆盖）真实进入稳态锚点。
  const personaId = 'kenshio';
  if (!cognitive.personas.get(personaId)) {
    cognitive.personas.create({
      id: personaId,
      name: '栞汐',
      body: scenario.setup?.personaSystemPrompt?.trim()
        || '你是栞汐，一个短句、口语化的群聊伙伴。不确定的事先说不确定。',
    });
  }

  ctx.on(turnInputObserved, createProactiveInputObserver(db, createProactiveConfigStore(db), createProactiveFeedback({ db })));
  const runner = createTurnRunner({
    ctx,
    db,
    graph,
    actor,
    effects,
    platform,
    pipeline: ctx.pipeline,
    governance: ctx.governance,
    llm: llm.service,
    config,
    now: () => Date.now(),
    log: {
      info: () => {},
      warn: (message, error) => console.warn(`[eval][turn] ${message}`, error ?? ''),
    },
  });

  let closed = false;
  const now0 = simulatedNow(scenario);

  function seedMemories(): void {
    const memories = scenario.setup?.memories ?? [];
    const aliases = scenario.setup?.aliases ?? [];
    const aliasUidFor = (content: string): string | undefined => {
      const hit = aliases.find((alias) => alias.alias && content.includes(alias.alias));
      return hit?.uid;
    };
    for (const memory of memories as EvalMemorySeed[]) {
      const scopeKey = normalizeScopeKey(memory.scopeKey ?? scenario.session.sessionId, chatType, network);
      const scope = parseScopeKey(scopeKey);
      if (!scope) throw new Error('Invalid evaluation memory scope');
      const visibility = memory.visibility ?? (scope.chatType === 'private' ? 'private' : 'group_shared');
      cognitive.appendUtterance({
        scopeKey: scopeKey as never,
        visibility,
        content: memory.content,
        authorId: aliasUidFor(memory.content) ?? scenario.session.senderId,
        authorName: memory.content.split(/\s/)[0] ?? scenario.session.senderName,
        createdAt: memory.createdAt ?? now0,
        meta: {
          origin: 'inbound',
          eval_seed: true,
          ...(memory.tier ? { tier: memory.tier } : {}),
          ...(memory.confidence !== undefined ? { confidence: memory.confidence } : {}),
        },
      });
    }
    // 群成员别名：真实 grantMembership（私聊跨群召回与昵称归一都走隐私墙授权）。
    for (const alias of aliases) {
      cognitive.grantGroupMembership({
        uid: alias.uid,
        scopeKey: viewerScope as never,
        alias: alias.alias,
        lastSeen: now0,
      });
    }
    // v2 私聊跨群召回：显式声明发送者所属群（夹具必须显式，不能靠猜测）。
    for (const group of scenario.setup?.v2?.membershipGroups ?? []) {
      cognitive.grantGroupMembership({
        uid: scenario.session.senderId,
        scopeKey: normalizeScopeKey(group, 'group', network) as never,
        alias: scenario.session.senderName,
        lastSeen: now0,
      });
    }
    // 主动场景：把真人消息时间线真实写进账本（供调度器读取沉默时长/未答问题）。
    const proactive = scenario.setup?.proactive;
    if (proactive) {
      for (const message of proactive.messages) {
        cognitive.appendUtterance({
          scopeKey: viewerScope as never,
          visibility: chatType === 'group' ? 'group_shared' : 'private',
          content: message.text,
          authorId: scenario.session.senderId,
          authorName: message.senderName ?? scenario.session.senderName,
          createdAt: now0 - Math.max(0, Number(message.minutesAgo ?? 0)) * 60_000,
          meta: { eval_seed: true, proactive_seed: true },
        });
      }
      for (const [index, claim] of (proactive.claims ?? []).entries()) {
        cognitive.appendClaim({
          id: `eval-${scenario.id}-claim-${index}`,
          scopeKey: viewerScope as never,
          visibility: chatType === 'group' ? 'group_shared' : 'private',
          content: claim.text,
          subjectKey: claim.subjectKey,
          meta: {
            eval_seed: true,
            proactive_seed: true,
            ...(claim.confidence === undefined ? {} : { confidence: claim.confidence }),
          },
          createdAt: now0 - Math.max(0, Number(claim.minutesAgo ?? 1_440)) * 60_000,
        });
      }
      const feedback = proactive.feedback;
      if (feedback) {
        const deliveredAt = now0 - Math.max(0, Number(feedback.minutesAgo ?? 120)) * 60_000;
        const insert = db.prepare(
          `INSERT INTO proactive_feedback
             (impulse_id, scope_key, status, action_tier, value_multiplier, delivered_at)
           VALUES (?, ?, ?, ?, 1, ?)`,
        );
        const groups = [
          ['sent', feedback.sent ?? 0, 'text'],
          ['replied', feedback.replied ?? 0, 'text'],
          ['ignored', feedback.ignored ?? 0, 'text'],
          ['hushed', feedback.hushed ?? 0, 'text'],
          ['sent', feedback.react ?? 0, 'react'],
        ] as const;
        for (const [status, count, tier] of groups) {
          for (let index = 0; index < Math.max(0, Math.floor(count)); index += 1) {
            insert.run(`eval-${scenario.id}-${tier}-${status}-${index}`, viewerScope, status, tier, deliveredAt);
          }
        }
      }
    }
  }

  seedMemories();

  return {
    db,
    runner,
    pipeline: ctx.pipeline,
    recall,
    delivered,
    toolRuns,
    llmCalls: llm.calls,
    assertConsumed: llm.assertConsumed,
    async runTurn(event) {
      currentTurn += 1;
      const callStart = llm.calls.length;
      const started = Date.now();
      let error: string | undefined;
      try {
        await runner.submit(event);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      const latencyMs = Math.max(0, Date.now() - started);
      let promptTokens = 0;
      let completionTokens = 0;
      void callStart;
      // usage 由脚本化模型按真实请求体估算：这里从本轮最后一次 chat 的调度结果聚合。
      // （脚本化模型把 usage 挂在返回对象上，runner 会写进 trace；评测只关心非零性。）
      const trace = db
        .prepare('SELECT prompt_tokens, completion_tokens, error, outcome FROM turn_traces ORDER BY rowid DESC LIMIT 1')
        .get() as { prompt_tokens: number; completion_tokens: number; error: string | null; outcome: string } | undefined;
      if (trace) {
        promptTokens = Number(trace.prompt_tokens ?? 0);
        completionTokens = Number(trace.completion_tokens ?? 0);
        if (trace.outcome === 'failed') error ??= trace.error ?? undefined;
      }
      return { latencyMs, promptTokens, completionTokens, ...(error ? { error } : {}) };
    },
    async runProactiveTick(at) {
      const setup = scenario.setup?.proactive;
      const channels = scenario.setup?.v2?.channels?.length
        ? scenario.setup.v2.channels
        : [String(viewerScope)];
      const allowedScopes = channels.map((scope) => normalizeScopeKey(scope, chatType, network));
      const config = normalizeProactiveConfig({
        enabled: true,
        ...(setup?.config ?? {}),
        allowedScopes,
      });
      const proactive = createProactiveScheduler({
        db,
        actor,
        effects,
        config,
        privacy: cognitive.privacy,
        getRecall: () => recall,
        now: () => at,
        generateReply: () => ({ text: setup?.replyText ?? '主动问候' }),
      });
      const deliveredBefore = delivered.length;
      const result = await proactive.tick(at);
      return {
        enqueued: result.enqueued,
        motives: result.plans.map((plan) => plan.motive),
        reasons: result.plans.flatMap((plan) => plan.reasons),
        texts: delivered.slice(deliveredBefore).map((item) => deliveredText(item.content)).filter(Boolean),
      };
    },
    abort() {
      try { actor.stop(viewerScope as never); } catch { /* 无在途任务 */ }
    },
    async close() {
      if (closed) return;
      closed = true;
      try { await runner.shutdown(); } catch { /* 引擎已在超时路径被 abort */ }
      for (const dispose of disposers.reverse()) {
        try { dispose(); } catch { /* 已卸载 */ }
      }
      try { await ctx.root.fiber.dispose(); } catch { /* 已释放 */ }
      try { db.close(); } catch { /* 已关闭 */ }
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** 用真实召回 + 真实隐私墙观测记忆召回（绝不读取 expect 回填）。 */
export function observeMemoryRecall(
  scenario: EvalScenario,
  engine: Pick<EvalEngine, 'recall'>,
  network: string,
): ScenarioRun['memoryRecall'] | undefined {
  const expectation = scenario.expect.memoryRecall;
  if (!expectation) return undefined;
  const chatType = scenario.session.chatType;
  const scopeKey = normalizeScopeKey(scenario.session.sessionId, chatType, network);
  const viewer = {
    scopeKey: scopeKey as never,
    network,
    chatType,
    ...(chatType === 'private' ? { uid: scenario.session.senderId } : {}),
    now: simulatedNow(scenario),
  };
  const result = engine.recall.recall({
    scopeKey: scopeKey as never,
    viewer,
    text: expectation.query,
    limit: 20,
  });
  const retrieved = result.hits.map((hit, index) => ({
    id: index + 1,
    content: hit.content,
    scopeKey: hit.scopeKey,
  }));
  const haystack = retrieved.map((item) => item.content).join('\n');
  return {
    found: expectation.expectContains.filter((term) => haystack.includes(term)),
    missing: expectation.expectContains.filter((term) => !haystack.includes(term)),
    leaked: (expectation.mustNotContain ?? []).filter((term) => haystack.includes(term)),
    retrieved,
  };
}

/** 运行整场景并把真实观测归一成 `ScenarioRun`（供 metrics 判定）。 */
export async function runScenarioOnEngine(
  scenario: EvalScenario,
  options: EvalEngineOptions,
): Promise<ScenarioRun & { turns: EvalTurnObservation[] }> {
  const started = Date.now();
  const deadline = started + options.timeoutMs;
  const network = options.network ?? networkOfScenario(scenario);
  const engine = await createEvalEngine(scenario, options);
  const turns: EvalTurnObservation[] = [];
  let error: string | undefined;
  try {
    // 召回探针在任何回合写入之前执行：观测的是夹具账本本身，不被本轮回复污染。
    const memoryRecall = observeMemoryRecall(scenario, engine, network);
    if (scenario.setup?.proactive) {
      const at = simulatedNow(scenario);
      const result = await engine.runProactiveTick(at);
      return {
        scenarioId: scenario.id,
        tier: scenario.tier,
        turns: [],
        proactive: {
          planCount: result.enqueued,
          motives: result.motives,
          reasons: result.reasons,
          texts: result.texts,
        },
        mountedTools: [],
        durationMs: Math.max(0, Date.now() - started),
        ...(memoryRecall ? { memoryRecall } : {}),
      };
    }

    let messageSeq = 0;
    for (const turn of scenario.turns) {
      if (turn.waitMs && turn.waitMs > 0) await new Promise((resolve) => setTimeout(resolve, 0));
      messageSeq += 1;
      const event: UnifiedMessageEvent = {
        platform: scenario.session.platform ?? 'webchat',
        chatType: scenario.session.chatType,
        sessionId: scenario.session.sessionId,
        scopeKey: normalizeScopeKey(scenario.session.sessionId, scenario.session.chatType, network) as ScopeKey,
        ...(scenario.session.groupId ? { groupId: scenario.session.groupId } : {}),
        messageId: `eval-${scenario.id}-${messageSeq}`,
        senderId: turn.senderId ?? scenario.session.senderId,
        senderName: turn.senderName ?? scenario.session.senderName,
        isAtBot: turn.isAtBot === true,
        isReplyToBot: false,
        text: turn.text,
        reply: async () => {},
      };
      const deliveredBefore = engine.delivered.length;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`场景执行超时（${options.timeoutMs}ms）`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        engine.runTurn(event),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            engine.abort();
            reject(new Error(`场景执行超时（${options.timeoutMs}ms）`));
          }, remaining);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]).finally(() => { if (timer) clearTimeout(timer); });
      const deliveredNow = engine.delivered.slice(deliveredBefore);
      const reply = deliveredNow.map((item) => deliveredText(item.content)).filter((text) => text.length > 0).join('\n');
      turns.push({
        ...(reply ? { reply } : {}),
        toolCalls: engine.toolRuns
          .filter((call) => call.turn === messageSeq)
          .map((call) => ({ name: call.name, ok: call.ok, ...(call.error ? { error: call.error } : {}) })),
        latencyMs: outcome.latencyMs,
        promptTokens: outcome.promptTokens,
        completionTokens: outcome.completionTokens,
        ...(outcome.error ? { error: outcome.error } : {}),
      });
    }
    engine.assertConsumed();
    const selected = engine.pipeline.selectTools(
      {
        platform: scenario.session.platform ?? 'webchat',
        chatType: scenario.session.chatType,
        sessionId: scenario.session.sessionId,
        messageId: 'eval-mount-probe',
        senderId: scenario.session.senderId,
        senderName: scenario.session.senderName,
        isAtBot: true,
        isReplyToBot: false,
        text: '工具挂载探针',
        reply: async () => {},
      },
      { decidedBy: {} },
      false,
    );
    return {
      scenarioId: scenario.id,
      tier: scenario.tier,
      turns,
      ...(memoryRecall ? { memoryRecall } : {}),
      mountedTools: selected.tools.map((tool) => tool.name),
      durationMs: Math.max(0, Date.now() - started),
    };
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    return {
      scenarioId: scenario.id,
      tier: scenario.tier,
      turns,
      durationMs: Math.max(0, Date.now() - started),
      error,
    };
  } finally {
    await engine.close();
  }
}

/** 供测试直接使用：跑一个场景并交给 metrics 判定。 */
export async function evaluateScenarioOnEngine(
  scenario: EvalScenario,
  options: EvalEngineOptions,
): Promise<Awaited<ReturnType<typeof evaluateScenario>>> {
  const run = await runScenarioOnEngine(scenario, options);
  return evaluateScenario(scenario, run);
}
