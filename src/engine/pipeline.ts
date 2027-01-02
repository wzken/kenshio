import {
  Context,
  Service,
  type Decision,
  type PipelineRequest,
  type PipelineService,
  type PluginConfigSchema,
  type ReplyContent,
  type ToolCompletion,
  type ToolInfo,
  type ToolPolicy,
  type ToolSpec,
  type TurnRule,
  type TurnRouting,
  type UnifiedMessageEvent,
  type WaitNextReplyOptions,
} from '../contracts.ts';
import {
  clampToolResult,
  formatToolResultForLlm,
  withTimeout,
  type PipelineRuntimeConfig,
  type Segment4RuntimeConfig,
} from './reply-format.ts';
import {
  DEFAULT_REFERENCE_LIMITS,
  normalizeReferenceLimits,
  type ReferenceLimits,
} from './reference-context.ts';
import { bindSlashArgs, ToolDeniedError, ToolRegistry } from './tool-registry.ts';
import { runToolGuard, runToolPostHooks, runToolPreHooks } from './tool-interception.ts';
import { installControlTools, trackTurns, TurnControl } from './pipeline-control.ts';
import { createUpdateDialog, updateRequest } from './update-dialog.ts';
import { reserveReminderCheck } from './reminder-check.ts';
import { evaluateSafetyGate } from './nodes/safety-gate.ts';
import { createDeadline, raceWithSignal } from './timeout.ts';
import { matchCommandPrefix, normalizeWakePrefixes, stripLeadingBotMention } from './wake-prefix.ts';
import { redactLogText } from '../plugins/logging/index.ts';
import { DEFAULT_SEGMENT4, segment4Settings } from '../shared/turn-identity.ts';
import { containsLinkCode } from '../shared/linked-code.ts';

export const name = 'pipeline';
export const inject: string[] = [];

export type PipelinePluginConfig =
  Partial<Omit<PipelineRuntimeConfig, 'reference' | 'segment4'>> & {
    reference?: Partial<ReferenceLimits>;
    segment4?: Partial<Segment4RuntimeConfig>;
  };

export const DEFAULT_SEGMENT4_RUNTIME_CONFIG: Readonly<Segment4RuntimeConfig> = DEFAULT_SEGMENT4;

/** 由插件配置决定、参与本轮决策的受控字段。 */
const TURN_ROUTING_FIELDS = ['model', 'personaId'] as const;

export const DEFAULT_PIPELINE_RUNTIME_CONFIG: Readonly<PipelineRuntimeConfig> = {
  hookTimeoutMs: 3000,
  noPermissionReply: true,
  blockedWords: [],
  safetyReplyText: '内容不合规，已拦截',
  alsoUseInResponse: true,
  debounceMs: 800,
  maxToolTurns: 8,
  llmTimeoutMs: 120_000,
  toolResultMaxChars: 8000,
  wakePrefixes: normalizeWakePrefixes(),
  chatWakePrefix: '',
  privateWakePrefixRequired: false,
  wakeWords: [],
  cooldownMs: 0,
  replyPrefix: '',
  segmentedReply: true,
  forwardThreshold: 1500,
  replyWithMention: false,
  displayReasoningText: false,
  showToolUseStatus: true,
  showToolCallResult: false,
  ignoreAtAll: true,
  uniqueSession: false,
  emptyMentionWaiting: true,
  emptyMentionWaitingNeedReply: false,
  reference: DEFAULT_REFERENCE_LIMITS,
  segment4: DEFAULT_SEGMENT4_RUNTIME_CONFIG,
  emptyReplyFallback: '嗯……我这边没组织好语言，你再说一遍？',
};

export const schema: PluginConfigSchema = {
  title: '消息流水线与回复行为',
  fields: {
    hookTimeoutMs: {
      type: 'number',
      label: '钩子超时（毫秒）',
      default: 3000,
      slider: { min: 100, max: 30_000, step: 100 },
      help: '守卫、回合规则与工具拦截钩子的统一超时；超时按 fail-closed 处理。',
      group: '基础与安全',
    },
    noPermissionReply: {
      type: 'boolean',
      label: '无权限指令回复提示',
      default: true,
      help: '非管理员触发管理员指令时，是否回复一句可读提示。',
      group: '基础与安全',
    },
    blockedWords: {
      type: 'string[]',
      label: 'SafetyGate 拦截词',
      default: [],
      help: '命中后在私聊/@Bot/回复 Bot 时提示，群旁听静默拦截；在全部插件守卫之前执行，不可被绕过。',
      group: '基础与安全',
    },
    safetyReplyText: {
      type: 'string',
      label: 'SafetyGate 拦截回复',
      default: '内容不合规，已拦截',
      help: '命中拦截词且允许提示时发送的固定文案。',
      group: '基础与安全',
    },
    alsoUseInResponse: {
      type: 'boolean',
      label: '出站回复敏感词审查',
      default: DEFAULT_PIPELINE_RUNTIME_CONFIG.alsoUseInResponse,
      help: '开启后复用同一份拦截词检查最终回复；命中时整条替换为上方安全文案，不向平台投递命中内容。',
      group: '基础与安全',
    },
    debounceMs: {
      type: 'number',
      label: '同人碎句合并窗口（毫秒）',
      default: 800,
      slider: { min: 0, max: 5000, step: 100 },
      help: '同一会话、同一发送者的连续短句在该窗口内合并为一轮；0 = 关闭防抖。',
      group: '并发与推理护栏',
    },
    maxToolTurns: {
      type: 'number',
      label: '最大工具调用轮次',
      default: 8,
      slider: { min: 0, max: 32, step: 1 },
      help: '单轮回复最多执行多少次工具批次；达到上限后强制基于现有信息作答。',
      group: '并发与推理护栏',
    },
    llmTimeoutMs: {
      type: 'number',
      label: '单轮对话的模型时间预算（毫秒）',
      default: 120_000,
      slider: { min: 1000, max: 600_000, step: 1000 },
      help: '同一回合的模型调用、排队和重试共用，工具执行与审批等待不计入；超时停止请求并说明结果。',
      group: '并发与推理护栏',
    },
    toolResultMaxChars: {
      type: 'number',
      label: '工具结果注入上限（字符）',
      default: 8000,
      slider: { min: 500, max: 50_000, step: 500 },
      help: '工具输出回灌模型前的最大字符数；超出部分截断或落入受控 spill。',
      group: '并发与推理护栏',
    },
    wakePrefixes: {
      type: 'string[]',
      label: '唤醒词',
      default: DEFAULT_PIPELINE_RUNTIME_CONFIG.wakePrefixes,
      help: '填在消息开头，例如「/你好」或「/人格」。留空时使用「/」。',
      group: '唤醒与指令',
    },
    chatWakePrefix: {
      type: 'string',
      label: '额外聊天唤醒前缀',
      default: DEFAULT_PIPELINE_RUNTIME_CONFIG.chatWakePrefix,
      help: '填写后，需唤醒词的聊天使用组合前缀，例如「/chat 你好」。指令只用唤醒词。',
      group: '唤醒与指令',
    },
    privateWakePrefixRequired: {
      type: 'boolean',
      label: '私聊消息需要唤醒词',
      default: DEFAULT_PIPELINE_RUNTIME_CONFIG.privateWakePrefixRequired,
      help: '开启后，私聊与网页私聊都需要前缀。关闭时可直接聊天或输入指令名。',
      group: '唤醒与指令',
    },
    wakeWords: {
      type: 'string[]',
      label: '群聊唤醒词',
      default: [],
      help: '显式填写的唤醒词优先；留空时在句首呼叫当前人格名即可，依次采用本群绑定、机器人绑定或默认人格。',
      group: '唤醒与指令',
    },
    cooldownMs: {
      type: 'number',
      label: '群聊唤醒冷却（毫秒）',
      default: 0,
      slider: { min: 0, max: 600_000, step: 1000 },
      help: '距上次唤醒不足该时长时进入等待而不生成；0 = 关闭冷却。',
      group: '唤醒与指令',
    },
    replyPrefix: {
      type: 'string',
      label: '回复前缀',
      default: '',
      help: '拼接在回复正文最前面的固定文本，默认不加前缀。',
      group: '回复形态与展示',
    },
    segmentedReply: {
      type: 'boolean',
      label: '拟人分段回复',
      default: true,
      help: '按句读拆成多个气泡发送；关闭后每次回复只发一个气泡。',
      group: '回复形态与展示',
    },
    forwardThreshold: {
      type: 'number',
      label: '长文本合并转发阈值（字符）',
      default: 1500,
      slider: { min: 200, max: 20_000, step: 100 },
      help: '群聊正文达到该长度时改用合并转发节点发送。',
      group: '回复形态与展示',
    },
    replyWithMention: {
      type: 'boolean',
      label: '群聊回复自动 @ 发送者',
      default: false,
      help: '开启后群聊回复会 @ 当前发送者。关闭时不强制提醒，任务等需要明确对象时可引用原消息。私聊不受影响。',
      group: '回复形态与展示',
    },
    displayReasoningText: {
      type: 'boolean',
      label: '展示模型思考内容',
      default: false,
      help: '开启后 WebChat 等支持的前端才接收并展示思考折叠块；默认不下发。',
      group: '回复形态与展示',
    },
    showToolUseStatus: {
      type: 'boolean',
      label: '展示工具调用状态',
      default: true,
      help: '在支持进度展示的界面（如网页聊天）显示工具开始和完成状态，不会额外向普通群聊发进度通知。',
      group: '回复形态与展示',
    },
    showToolCallResult: {
      type: 'boolean',
      label: '展示工具结果摘要',
      default: false,
      help: '开启后工具完成状态会附带脱敏并截断的结果摘要；不会回灌到模型上下文。',
      group: '回复形态与展示',
    },
    ignoreAtAll: {
      type: 'boolean',
      label: '忽略 @全体成员',
      default: DEFAULT_PIPELINE_RUNTIME_CONFIG.ignoreAtAll,
      help: '开启后，平台标记为 @全体成员 的消息不触发聊天回复。',
      group: '群聊与会话',
    },
    uniqueSession: {
      type: 'boolean',
      label: '群聊成员独立会话',
      default: false,
      help: '开启后内部会话键按 platform:group:groupId:userId 隔离；对外投递目标不变。',
      group: '群聊与会话',
    },
    emptyMentionWaiting: {
      type: 'boolean',
      label: '空 @Bot 等待接续',
      default: true,
      help: '群聊仅 @Bot 且无正文/媒体时，为该发送者开启 60 秒接续窗口；窗口内下一条消息无需再次 @。',
      group: '群聊与会话',
    },
    emptyMentionWaitingNeedReply: {
      type: 'boolean',
      label: '空 @Bot 发送等待提示',
      default: DEFAULT_PIPELINE_RUNTIME_CONFIG.emptyMentionWaitingNeedReply,
      help: '默认静默等待同一人接着说。开启后会先回复一条短提示。',
      group: '群聊与会话',
    },
    reference: {
      type: 'json',
      label: '引用展开护栏',
      default: DEFAULT_REFERENCE_LIMITS,
      advanced: true,
      group: '记忆与上下文',
      help: '可配置链深度、转发深度、节点/图片上限、字符预算、超时和失败告警。',
    },
    segment4: {
      type: 'json',
      label: '发给聊天模型的信息',
      default: DEFAULT_SEGMENT4_RUNTIME_CONFIG,
      group: '记忆与上下文',
      help: '默认将当前发言者昵称与 UID、群名与群号、时间提供给聊天模型。使用远程服务时，这些信息也会发给上游。关闭仅影响当前消息的附加信息，不会改写聊天正文、引用或历史。',
    },
    emptyReplyFallback: {
      type: 'string',
      label: '空回复兜底文案',
      default: '嗯……我这边没组织好语言，你再说一遍？',
      help: '模型既没有正文也没有附件时发送的兜底提示。',
      group: '回复形态与展示',
    },
  },
};

export function buildRuntimeConfig(raw: PipelinePluginConfig = {}): PipelineRuntimeConfig {
  const integer = (value: unknown, fallback: number, min: number, max: number): number => {
    const parsed = typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : Number.NaN;
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(parsed)));
  };
  const bool = (value: unknown, fallback: boolean): boolean =>
    typeof value === 'boolean' ? value : fallback;
  const strings = (value: unknown): string[] => Array.isArray(value)
    ? [...new Set(value.map((item) => String(item ?? '').trim()).filter(Boolean))]
    : [];
  const trimmed = (value: unknown, fallback: string): string => {
    const text = typeof value === 'string' ? value.trim() : '';
    return text || fallback;
  };

  return {
    hookTimeoutMs: integer(raw.hookTimeoutMs, DEFAULT_PIPELINE_RUNTIME_CONFIG.hookTimeoutMs, 1, 300_000),
    noPermissionReply: bool(raw.noPermissionReply, DEFAULT_PIPELINE_RUNTIME_CONFIG.noPermissionReply),
    blockedWords: strings(raw.blockedWords),
    safetyReplyText: trimmed(raw.safetyReplyText, DEFAULT_PIPELINE_RUNTIME_CONFIG.safetyReplyText),
    alsoUseInResponse: bool(raw.alsoUseInResponse, DEFAULT_PIPELINE_RUNTIME_CONFIG.alsoUseInResponse),
    debounceMs: integer(raw.debounceMs, DEFAULT_PIPELINE_RUNTIME_CONFIG.debounceMs, 0, 300_000),
    maxToolTurns: integer(raw.maxToolTurns, DEFAULT_PIPELINE_RUNTIME_CONFIG.maxToolTurns, 0, 32),
    llmTimeoutMs: integer(raw.llmTimeoutMs, DEFAULT_PIPELINE_RUNTIME_CONFIG.llmTimeoutMs, 1, 3_600_000),
    toolResultMaxChars: integer(raw.toolResultMaxChars, DEFAULT_PIPELINE_RUNTIME_CONFIG.toolResultMaxChars, 1, 500_000),
    wakePrefixes: normalizeWakePrefixes(raw.wakePrefixes),
    chatWakePrefix: trimmed(raw.chatWakePrefix, DEFAULT_PIPELINE_RUNTIME_CONFIG.chatWakePrefix),
    privateWakePrefixRequired: raw.privateWakePrefixRequired === true,
    wakeWords: strings(raw.wakeWords),
    cooldownMs: integer(raw.cooldownMs, DEFAULT_PIPELINE_RUNTIME_CONFIG.cooldownMs, 0, 86_400_000),
    replyPrefix: typeof raw.replyPrefix === 'string' ? raw.replyPrefix : DEFAULT_PIPELINE_RUNTIME_CONFIG.replyPrefix,
    segmentedReply: bool(raw.segmentedReply, DEFAULT_PIPELINE_RUNTIME_CONFIG.segmentedReply),
    forwardThreshold: integer(raw.forwardThreshold, DEFAULT_PIPELINE_RUNTIME_CONFIG.forwardThreshold, 1, 1_000_000),
    replyWithMention: bool(raw.replyWithMention, DEFAULT_PIPELINE_RUNTIME_CONFIG.replyWithMention),
    displayReasoningText: bool(raw.displayReasoningText, DEFAULT_PIPELINE_RUNTIME_CONFIG.displayReasoningText),
    showToolUseStatus: bool(raw.showToolUseStatus, DEFAULT_PIPELINE_RUNTIME_CONFIG.showToolUseStatus),
    showToolCallResult: bool(raw.showToolCallResult, DEFAULT_PIPELINE_RUNTIME_CONFIG.showToolCallResult),
    ignoreAtAll: bool(raw.ignoreAtAll, DEFAULT_PIPELINE_RUNTIME_CONFIG.ignoreAtAll),
    uniqueSession: bool(raw.uniqueSession, DEFAULT_PIPELINE_RUNTIME_CONFIG.uniqueSession),
    emptyMentionWaiting: bool(raw.emptyMentionWaiting, DEFAULT_PIPELINE_RUNTIME_CONFIG.emptyMentionWaiting),
    emptyMentionWaitingNeedReply: bool(
      raw.emptyMentionWaitingNeedReply,
      DEFAULT_PIPELINE_RUNTIME_CONFIG.emptyMentionWaitingNeedReply,
    ),
    reference: normalizeReferenceLimits(raw.reference),
    segment4: segment4Settings(raw.segment4),
    emptyReplyFallback: trimmed(raw.emptyReplyFallback, DEFAULT_PIPELINE_RUNTIME_CONFIG.emptyReplyFallback),
  };
}

export function parseSlashCommand(
  text: string,
  prefixes?: readonly string[],
): { cmd: string; args: string } | undefined {
  const match = matchCommandPrefix(text.trimEnd(), prefixes);
  return match ? parseCommandBody(match.rest) : undefined;
}

function parseCommandBody(rest: string): { cmd: string; args: string } | undefined {
  if (!rest || /^\s/.test(rest)) return undefined;
  const spaceIdx = rest.search(/\s/);
  if (spaceIdx === -1) {
    return { cmd: rest, args: '' };
  }
  return {
    cmd: rest.slice(0, spaceIdx),
    args: rest.slice(spaceIdx + 1).trim(),
  };
}

/**
 * slash 工具进度摘要：与 reason-loop 的 tool_end 同口径（纯文本、200 字以内）。
 * slash 是 0-Token 直通、不进 LLM 工具循环，若不在这里补发事件，WebChat 聊天测试台
 * 就看不到工具 chip（只有 LLM 工具调用会发 tool_start/tool_end）。
 */
function slashProgressSummary(
  result: string | ReplyContent,
  showToolCallResult: boolean,
): string | undefined {
  if (!showToolCallResult) return undefined;
  const text = formatToolResultForLlm(result).content.replace(/\s+/g, ' ').trim();
  return clampToolResult(redactLogText(text || '已完成'), 200);
}

interface RegisteredGuard {
  readonly id: number;
  readonly name: string;
  readonly fn: (event: UnifiedMessageEvent) => boolean | void | Promise<boolean | void>;
}

interface RegisteredTurnRule {
  readonly seq: number;
  readonly rule: TurnRule;
}

interface PendingReplyWaiter {
  readonly key: string;
  readonly sessionId: string;
  readonly senderId?: string;
  readonly resolve: (event: UnifiedMessageEvent | null) => void;
  readonly cancelWords: ReadonlySet<string>;
  readonly filter?: (event: UnifiedMessageEvent) => boolean;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled?: boolean;
}

const DEFAULT_CANCEL_WORDS = ['取消', '/cancel', '算了'] as const;
const DEFAULT_WAIT_NEXT_REPLY_TIMEOUT_MS = 60_000;
const MIN_WAIT_NEXT_REPLY_TIMEOUT_MS = 1_000;
const MAX_WAIT_NEXT_REPLY_TIMEOUT_MS = 300_000;

/**
 * v2 流水线服务：工具注册/权限链、回合前守卫、显式回合规则、0-token 控制面。
 *
 * v2.1.11 起不再承载 v1 执行链（dispatch / 会话历史 / decider 优先级链 /
 * 适配器注册表 / waitSession）：LLM 主循环由 `turn-runner.ts` + `reason-loop.ts`
 * 负责，投递与动作调用统一走 `ctx.platform`。
 */
class PipelineServiceImpl extends Service implements PipelineService {
  private readonly ownerCtx: Context;
  private config: PipelineRuntimeConfig;
  private readonly guards: RegisteredGuard[] = [];
  private readonly turnRules: RegisteredTurnRule[] = [];
  private readonly registry = new ToolRegistry({
    isAdmin: (event) => this.isAdmin(event),
    guard: (exec) => runToolGuard(this.ownerCtx, this.config.hookTimeoutMs, exec),
    pre: (entry, args, event, signal) =>
      runToolPreHooks(this.ownerCtx, this.config.hookTimeoutMs, entry, args, event, signal),
    post: (entry, args, result, event, signal) =>
      runToolPostHooks(this.ownerCtx, this.config.hookTimeoutMs, entry, args, result, event, signal),
    scopedResult: (completion, facts, event) => this.reportTool(completion, facts, event),
    beforeWrite: (entry, event, intentId) => reserveReminderCheck(this.ownerCtx, entry, event, intentId),
    settled: completion => this.ownerCtx.emit('tools/settled', completion),
  });
  /** 在途回合（/stop 归属校验）。 */
  private readonly turns = new TurnControl();
  private readonly updateDialog: ReturnType<typeof createUpdateDialog>;
  private readonly waiters = new Map<string, PendingReplyWaiter>();
  private nextHookId = 1;
  private nextRuleSeq = 1;

  constructor(ctx: Context, config: PipelineRuntimeConfig) {
    super(ctx, 'pipeline');
    this.ownerCtx = ctx;
    this.config = config;
    this.updateDialog = createUpdateDialog(ctx, this.registry);

    const untrack = trackTurns(ctx, this.turns);
    ctx.effect(() => () => {
      untrack();
      this.turns.clearAll();
    });
    ctx.effect(() => {
      const offReset = ctx.on('bot/session-reset', (sessionId) => {
        this.cancelWaitersForSession(sessionId);
      });
      return () => {
        offReset();
        this.cancelAllWaiters();
      };
    });

    // 0-Token 停止/新会话指令：斜杠在进入状态图之前处理，不占模型轮次。
    installControlTools(this.ctx, this.turns, (event) => this.isAdmin(event), (sessionId) => {
      this.newConversation(sessionId);
    });
  }

  private isAdmin(event: UnifiedMessageEvent): boolean {
    const auth = this.ownerCtx.get('auth');
    return auth ? auth.isAdmin(event) : false;
  }

  newConversation(sessionId: string): void {
    // v2 会话历史来自只增账本，没有可清空的 v1 短期历史；广播信号让适配器与
    // 插件清理各自持有的短程状态（如 WebChat 会话索引）。
    this.ctx.emit('bot/session-reset', sessionId);
  }

  registerGuard(
    guardName: string,
    fn: (event: UnifiedMessageEvent) => boolean | void | Promise<boolean | void>,
  ): () => void {
    const guard: RegisteredGuard = { id: this.nextHookId++, name: guardName, fn };
    // 绑定到**调用方插件**的 fiber：插件卸载/热重载时自动摘除，避免幽灵守卫。
    return this.ctx.effect(() => {
      this.guards.push(guard);
      return () => {
        const index = this.guards.findIndex((item) => item.id === guard.id);
        if (index >= 0) this.guards.splice(index, 1);
      };
    });
  }

  registerTurnRule(rule: TurnRule): () => void {
    const entry: RegisteredTurnRule = { seq: this.nextRuleSeq++, rule };
    return this.ctx.effect(() => {
      this.turnRules.push(entry);
      return () => {
        const index = this.turnRules.findIndex((item) => item.seq === entry.seq);
        if (index >= 0) this.turnRules.splice(index, 1);
      };
    });
  }

  registerTool(spec: ToolSpec): () => void {
    const pluginName = this.ctx.fiber.name || 'anonymous';
    // 与 v1 兼容层一致：工具随注册它的插件 fiber 一起卸载（热重载不残留工具）。
    return this.ctx.effect(() => {
      const { dispose } = this.registry.register(pluginName, spec);
      return dispose;
    });
  }

  async invokeTool(
    toolName: string,
    args: unknown,
    event?: UnifiedMessageEvent,
    signal?: AbortSignal,
  ): Promise<string | ReplyContent> {
    const view = this.registry.findByName(toolName);
    if (!view) throw new Error(`Tool "${toolName}" is not registered or disabled`);
    const deny = (reason: string): never => {
      this.emitToolDenial(view.entry.exposedName, event);
      throw new ToolDeniedError(view.entry.exposedName, reason);
    };
    if (!view.enabled) deny(`Tool "${toolName}" is not registered or disabled`);
    if (view.entry.spec.slashOnly) deny(`Tool "${toolName}" requires a human slash command`);
    // 无 event 表示"系统内部调用"，缺少任何可验证的身份上下文：不能据此绕过
    // adminOnly（契约：管理员权限只认 ctx.auth.isAdmin(event)）。scope 同理，
    // 无法判定会话类型时仅允许 'all' 工具。
    if (view.adminOnly && !event) {
      deny(
        `Permission denied: tool "${toolName}" is admin-only and requires an event context`,
      );
    }
    if (!event && view.scope !== 'all') {
      deny(
        `Tool "${toolName}" is restricted to the "${view.scope}" chat type and requires an event context`,
      );
    }
    if (event) {
      if (view.scope !== 'all' && view.scope !== event.chatType) {
        deny(`Tool "${toolName}" is not allowed in ${event.chatType} chat`);
      }
      if (view.adminOnly && !this.isAdmin(event)) {
        deny(`Permission denied: tool "${toolName}" is restricted to Bot admins`);
      }
    }
    return this.registry.executeView(view, args, event, signal);
  }

  private emitToolDenial(toolName: string, event?: UnifiedMessageEvent): void {
    const completion = Object.freeze({ toolName, outcome: 'denied' as const, durationMs: 0, finishedAt: Date.now() });
    this.reportTool(completion, { executed: false }, event);
    try { this.ownerCtx.emit('tools/settled', completion); }
    catch (error) { console.error('[pipeline] completion listener failed:', error); }
  }

  private reportTool(completion: ToolCompletion, facts: { executed: boolean; actionStatus?: 'confirmed' | 'rejected' | 'unknown' }, event?: UnifiedMessageEvent) {
    // Never put the event, arguments or business status on the global statistics bus.
    if (this.config.showToolUseStatus && event?.platform === 'webchat' && event.humanInput === true) {
      try { event.onToolSettled?.(Object.freeze({ ...completion, ...facts })); }
      catch { /* Observation cannot change a tool's outcome or cause a second execution. */ }
    }
  }

  listTools(): ToolInfo[] {
    return this.registry.listTools();
  }

  setToolPolicy(toolName: string, policy: ToolPolicy | null): void {
    this.registry.setPolicy(toolName, policy);
  }

  setToolPolicySourceAvailable(source: string, available: boolean | null): boolean | undefined {
    return this.registry.setPolicySourceAvailable(source, available);
  }

  suspendToolPolicySource(source: string): void {
    this.registry.suspendPolicySource(source);
  }

  /**
   * 斜杠执行错误转为用户提示。调用方取消时立即停止。
   */
  private async runSlash(
    event: UnifiedMessageEvent,
    parsed: { cmd: string; args: string },
    view: ReturnType<ToolRegistry['findBySlash']> & object,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if ((view.entry.spec.slashOnly && event.synthetic === true && event.humanInput !== true)
      || (view.adminOnly && !this.isAdmin(event))) {
      this.emitToolDenial(view.entry.exposedName, event);
      if (this.config.noPermissionReply) {
        try { await event.reply('这个指令要管理员才能用，你可以在群里找管理员帮忙。'); } catch { /* 回复失败不影响判定 */ }
      }
      return;
    }
    // 0-Token 直通同样要发工具进度：WebChat 等前端据此渲染工具 chip，
    // 未发 tool_end 会让 chip 一直挂到本轮结束。这里只加旁路事件，不改执行/超时/权限语义。
    const progressTool = view.entry.exposedName;
    // 同一个 tool_start 最多一个 tool_end：reply 抛错（平台写入失败）不得被当成
    // 执行失败再补发一次 tool_end，否则前端会看到重复的结束事件。
    let ended = false;
    const emitToolEnd = (text?: string): void => {
      if (ended) return;
      ended = true;
      if (this.config.showToolUseStatus) {
        event.onProgress?.({ kind: 'tool_end', tool: progressTool, text });
      }
    };
    // 回复失败只记日志：指令本身已执行完，不该走下面的失败分支（原实现会二次 reply + 二次 end）。
    const replySafely = async (content: string | ReplyContent): Promise<void> => {
      if (signal?.aborted) return;
      try {
        await event.reply(content);
      } catch (replyErr) {
        if (view.entry.spec.slashOnly) console.error('[pipeline] human slash command reply failed');
        else console.error(`[pipeline] slash command "${parsed.cmd}" reply failed:`, replyErr);
      }
    };
    try {
      if (this.config.showToolUseStatus) {
        event.onProgress?.({ kind: 'tool_start', tool: progressTool });
      }
      const result = await this.registry.executeView(
        view,
        bindSlashArgs(view.entry.spec, parsed.args),
        event,
        signal,
      );
      emitToolEnd(slashProgressSummary(result, this.config.showToolCallResult));
      if (result) await replySafely(result);
    } catch (err) {
      // 执行失败也要发 tool_end：否则前端工具 chip 会悬挂，等 done 才消失。
      emitToolEnd(signal?.aborted ? '已取消' : '执行失败');
      signal?.throwIfAborted();
      // 细节只进日志：slash 是 0-Token 直通，给用户看内部异常既难懂又可能泄漏实现细节。
      if (view.entry.spec.slashOnly) console.error('[pipeline] human slash command failed');
      else console.error(`[pipeline] slash command "${parsed.cmd}" failed:`, err);
      await replySafely('这个指令没跑通，我先记下来了；你换个说法或稍后再试（细节已写进日志）。');
    }
  }

  private commandOf(text: string, chatType?: UnifiedMessageEvent['chatType'], isAtBot?: boolean) {
    const commandText = chatType === 'group' && isAtBot ? stripLeadingBotMention(text, 'Bot') : text;
    const match = matchCommandPrefix(commandText.trimEnd(), this.config.wakePrefixes);
    if (match) {
      const parsed = parseCommandBody(match.rest);
      return parsed && { ...parsed, prefixed: true };
    }
    if (chatType === 'private' && !this.config.privateWakePrefixRequired) {
      const parsed = parseCommandBody(text.trim());
      return parsed && { ...parsed, prefixed: false };
    }
  }

  isSlashOnlyCommand(text: string, chatType?: UnifiedMessageEvent['chatType'], isAtBot?: boolean): boolean {
    if (updateRequest(text, this.config)) return true;
    const parsed = this.commandOf(text, chatType, isAtBot);
    return parsed !== undefined && this.registry.findBySlash(parsed.cmd)?.entry.spec.slashOnly === true;
  }

  /**
   * v2 主线唯一控制面入口：SafetyGate → 本地更新控制 → 斜杠直通。
   * 返回 true 表示事件已被消费，不得再进 8 节点状态图。
   */
  async handleControl(event: UnifiedMessageEvent, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const ignoredBroadcast = this.config.ignoreAtAll && event.chatType === 'group' && event.mentionsAll;
    const enrichedText =
      typeof (event as UnifiedMessageEvent & { enrichedText?: unknown }).enrichedText === 'string'
        ? (event as UnifiedMessageEvent & { enrichedText: string }).enrichedText
        : undefined;
    const safety = evaluateSafetyGate({
      impulse: {
        text: event.text,
        chatType: event.chatType,
        isAtBot: event.isAtBot,
        isReplyToBot: event.isReplyToBot,
        ...(event.quoted ? { quoted: event.quoted } : {}),
        ...(enrichedText ? { enrichedText } : {}),
      },
      config: { blockedWords: this.config.blockedWords, replyText: this.config.safetyReplyText },
    });
    if (!safety.allowed) {
      if (safety.reply && !safety.silent && !ignoredBroadcast) {
        try { await event.reply(safety.reply); } catch { /* reply failure must not unblock */ }
      }
      return true;
    }
    // Even rejected, pasted or quoted confirmations stop here, before tools, waiters and memory.
    const update = updateRequest(event.text, this.config, event.quoted?.text, enrichedText);
    if (update) {
      await this.updateDialog(event, update, signal);
      return true;
    }
    // 已注册的同名指令在聊天唤醒判断前执行。
    if (containsLinkCode(event.text) || containsLinkCode(event.quoted?.text)) return false;
    const parsed = this.commandOf(event.text, event.chatType, event.isAtBot);
    if (!parsed) return false;
    const view = this.registry.findBySlash(parsed.cmd);
    if (!view) return false;
    // A forwarded or ignored broadcast command is not a direct request. Consume
    // without running a tool or leaking its arguments into an ordinary model turn.
    if (event.forwarded === true || ignoredBroadcast) return true;
    if (view.scope !== 'all' && view.scope !== event.chatType) {
      if (!parsed.prefixed) return false;
      try { await event.reply('这个指令不能在当前会话中使用。'); } catch { /* 回复失败不影响拒绝 */ }
      return true;
    }
    // 斜杠直通也受当前会话回合规则约束；否则 disabledPlugins 只裁 LLM schema，
    // 用户仍能通过 0-token 指令调用被禁用插件。
    const decision: Decision = { decidedBy: {} };
    const halted = await this.runTurnRules({
      event,
      decision,
      contextSlots: {},
      tools: [],
      history: [],
    }, signal);
    signal?.throwIfAborted();
    const allowedTools = Array.isArray(decision.allowedTools)
      ? new Set(decision.allowedTools)
      : undefined;
    const allowedBySession = !allowedTools || allowedTools.has(view.entry.exposedName);
    if (halted || decision.abort || !allowedBySession) {
      this.emitToolDenial(view.entry.exposedName, event);
      try {
        await event.reply('拒绝执行：这个指令已在当前会话策略中禁用。');
      } catch {
        // 回复失败不影响拒绝；控制面仍已被消费。
      }
      return true;
    }
    await this.runSlash(event, parsed, view, signal);
    return true;
  }

  /**
   * SafetyGate 实时策略：返回**当前实例**的词表与文案（同一份配置既服务斜杠
   * 控制面也服务 8 节点主链，配置重载后本方法立即返回新值）。
   */
  getSafetyPolicy(): { blockedWords: readonly string[]; replyText: string } {
    return {
      blockedWords: this.config.blockedWords,
      replyText: this.config.safetyReplyText,
    };
  }

  getConfig(): PipelineRuntimeConfig {
    return {
      ...this.config,
      blockedWords: [...this.config.blockedWords],
      wakePrefixes: [...this.config.wakePrefixes],
      wakeWords: [...this.config.wakeWords],
      reference: { ...this.config.reference },
      segment4: { ...this.config.segment4 },
    };
  }

  updateConfig(raw: Record<string, unknown>): void {
    this.config = buildRuntimeConfig(raw as PipelinePluginConfig);
  }

  /**
   * 模型、人格和系统提示采用首个写入值，工具白名单取所有限制的交集。
   * 规则异常或超时终止本轮，避免绕过会话策略。
   * 返回 halt 原因（无则 undefined）。
   */
  async runTurnRules(req: PipelineRequest, signal?: AbortSignal): Promise<string | undefined> {
    const { decision } = req;
    const locked = new Set<string>();
    let halted: string | undefined;
    for (const { rule } of [...this.turnRules]) {
      signal?.throwIfAborted();
      let routing: TurnRouting | undefined | void;
      const deadline = createDeadline(signal, this.config.hookTimeoutMs, 'TURN_RULE');
      try {
        routing = await raceWithSignal(Promise.resolve().then(() => {
          deadline.signal.throwIfAborted();
          return rule.resolve(req);
        }), deadline.signal);
        deadline.signal.throwIfAborted();
      } catch (err) {
        signal?.throwIfAborted();
        console.error(`[pipeline] turn rule "${rule.id}" error:`, err);
        decision.abort = true;
        decision.decidedBy.abort ??= rule.id;
        return 'turn_rule_unavailable';
      } finally {
        deadline.dispose();
      }
      if (!routing) continue;
      if (routing.halt && !halted) {
        halted = routing.halt;
        decision.abort = true;
        decision.decidedBy.abort ??= rule.id;
        continue;
      }
      if (Array.isArray(routing.allowedTools)) {
        const allowed = new Set(routing.allowedTools);
        decision.allowedTools = decision.allowedTools
          ? [...new Set(decision.allowedTools)].filter((name) => allowed.has(name))
          : [...allowed];
        decision.decidedBy.allowedTools ??= rule.id;
      }
      for (const field of TURN_ROUTING_FIELDS) {
        const value = routing[field];
        if (value === undefined) continue;
        if (locked.has(field) || field in decision.decidedBy) continue;
        (decision as unknown as Record<string, unknown>)[field] = value;
        decision.decidedBy[field] = rule.id;
        locked.add(field);
      }
    }
    return halted;
  }

  selectTools(
    event: UnifiedMessageEvent,
    decision: Decision,
    isAdmin: boolean,
  ): { tools: ToolSpec[]; droppedTools: number } {
    return this.registry.selectForRequest(event, decision, isAdmin);
  }

  private waiterKey(sessionId: string, senderId?: string): string {
    return JSON.stringify([sessionId, senderId ?? null]);
  }

  private settleWaiter(waiter: PendingReplyWaiter, event: UnifiedMessageEvent | null): void {
    if (waiter.settled) return;
    waiter.settled = true;
    if (waiter.timer) clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    if (this.waiters.get(waiter.key) === waiter) {
      this.waiters.delete(waiter.key);
    }
    waiter.resolve(event);
  }

  private cancelWaitersForSession(sessionId: string): void {
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.sessionId === sessionId) this.settleWaiter(waiter, null);
    }
  }

  private cancelAllWaiters(): void {
    for (const waiter of [...this.waiters.values()]) this.settleWaiter(waiter, null);
  }

  waitNextReply(options: WaitNextReplyOptions): Promise<UnifiedMessageEvent | null> {
    const sessionId = options.sessionId;
    if (!sessionId || !sessionId.trim()) return Promise.resolve(null);
    if (options.signal?.aborted) return Promise.resolve(null);
    const rawTimeout = options.timeoutMs ?? DEFAULT_WAIT_NEXT_REPLY_TIMEOUT_MS;
    const timeoutMs = Math.max(
      MIN_WAIT_NEXT_REPLY_TIMEOUT_MS,
      Math.min(
        MAX_WAIT_NEXT_REPLY_TIMEOUT_MS,
        Number.isFinite(rawTimeout)
          ? Math.trunc(rawTimeout)
          : DEFAULT_WAIT_NEXT_REPLY_TIMEOUT_MS,
      ),
    );
    const cancelWords = new Set(
      (options.cancelWords ?? [...DEFAULT_CANCEL_WORDS])
        .map((word) => word.trim().toLowerCase())
        .filter(Boolean),
    );
    const key = this.waiterKey(sessionId, options.senderId);
    const previous = this.waiters.get(key);
    if (previous) this.settleWaiter(previous, null);

    return new Promise((resolve) => {
      const waiter: PendingReplyWaiter = {
        key,
        sessionId,
        ...(options.senderId !== undefined ? { senderId: options.senderId } : {}),
        resolve,
        cancelWords,
        ...(options.filter ? { filter: options.filter } : {}),
      };
      waiter.timer = setTimeout(() => this.settleWaiter(waiter, null), timeoutMs);
      waiter.timer.unref?.();
      if (options.signal) {
        const onAbort = () => this.settleWaiter(waiter, null);
        waiter.signal = options.signal;
        waiter.onAbort = onAbort;
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiters.set(key, waiter);
    });
  }

  consumePendingWaiter(event: UnifiedMessageEvent): boolean {
    const exact = this.waiters.get(this.waiterKey(event.sessionId, event.senderId));
    const wildcard = this.waiters.get(this.waiterKey(event.sessionId));
    for (const waiter of exact === wildcard ? [exact] : [exact, wildcard]) {
      if (!waiter) continue;
      const text = event.text.trim().toLowerCase();
      if (waiter.cancelWords.has(text)) {
        this.settleWaiter(waiter, null);
        return true;
      }
      let matched = true;
      if (waiter.filter) {
        try {
          matched = waiter.filter(event);
        } catch (err) {
          console.error('[pipeline] waitNextReply filter error:', err);
          matched = false;
        }
      }
      if (matched) {
        this.settleWaiter(waiter, event);
        return true;
      }
    }
    return false;
  }

  /**
   * v2 主线工具执行入口：权限链与 `invokeTool` 完全一致，额外支持 signal 与必填 event。
   */
  async runTool(
    toolName: string,
    args: unknown,
    event: UnifiedMessageEvent,
    signal?: AbortSignal,
  ): Promise<string | ReplyContent> {
    return this.invokeTool(toolName, args, event, signal);
  }

  /** 顺序执行的全部回合前守卫；返回首个终止者的名字。 */
  async runGuards(event: UnifiedMessageEvent): Promise<string | undefined> {
    for (const guard of [...this.guards]) {
      try {
        const verdict = await withTimeout(`guard:${guard.name}`, this.config.hookTimeoutMs, () => guard.fn(event));
        if (verdict === false) return guard.name;
      } catch (err) {
        console.error(`[pipeline] guard "${guard.name}" error:`, err);
        return guard.name;
      }
    }
    return undefined;
  }
}

export function apply(ctx: Context, rawConfig: PipelinePluginConfig = {}): void {
  new PipelineServiceImpl(ctx, buildRuntimeConfig(rawConfig));
}
