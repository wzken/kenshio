import {
  Context,
  Service,
  type Decision,
  type PipelineRequest,
  type PipelineService,
  type PluginConfigSchema,
  type ReplyContent,
  type ToolInfo,
  type ToolPolicy,
  type ToolSpec,
  type TurnRule,
  type TurnRouting,
  type UnifiedMessageEvent,
} from '../contracts.ts';
import {
  clampToolResult,
  formatToolResultForLlm,
  withTimeout,
  type PipelineRuntimeConfig,
} from './reply-format.ts';
import { bindSlashArgs, ToolDeniedError, ToolRegistry } from './tool-registry.ts';
import { runToolPostHooks, runToolPreHooks } from './tool-interception.ts';
import { installControlTools, trackTurns, TurnControl } from './pipeline-control.ts';
import { evaluateSafetyGate } from './nodes/safety-gate.ts';
import { raceWithSignal } from './timeout.ts';

export const name = 'pipeline';
export const inject: string[] = [];

export type PipelinePluginConfig = Partial<PipelineRuntimeConfig>;

/** 由插件配置决定、参与本轮决策的受控字段。 */
const TURN_ROUTING_FIELDS = ['model', 'personaId', 'systemPrompt'] as const;

export const schema: PluginConfigSchema = {
  title: '消息流水线',
  fields: {
    hookTimeoutMs: {
      type: 'number',
      label: '钩子超时（毫秒）',
      default: 3000,
    },
    noPermissionReply: {
      type: 'boolean',
      label: '无权限指令回复提示',
      default: true,
    },
    blockedWords: {
      type: 'string[]',
      label: 'SafetyGate 拦截词',
      default: [],
      help: '命中后在私聊/@Bot/回复 Bot 时提示，群旁听静默拦截；在全部插件守卫之前执行，不可被绕过。',
    },
    safetyReplyText: {
      type: 'string',
      label: 'SafetyGate 拦截回复',
      default: '内容不合规，已拦截',
    },
  },
};

export function buildRuntimeConfig(raw: PipelinePluginConfig = {}): PipelineRuntimeConfig {
  const timeout = Number(raw.hookTimeoutMs);
  const words = Array.isArray(raw.blockedWords) ? raw.blockedWords.map(String).filter(Boolean) : [];
  return {
    hookTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? Math.floor(timeout) : 3000,
    noPermissionReply: raw.noPermissionReply ?? true,
    blockedWords: words,
    safetyReplyText:
      typeof raw.safetyReplyText === 'string' && raw.safetyReplyText.trim()
        ? raw.safetyReplyText
        : '内容不合规，已拦截',
  };
}

export function parseSlashCommand(text: string): { cmd: string; args: string } | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/') || trimmed.length <= 1) return undefined;
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx === -1) {
    return { cmd: trimmed.slice(1), args: '' };
  }
  return {
    cmd: trimmed.slice(1, spaceIdx),
    args: trimmed.slice(spaceIdx + 1).trim(),
  };
}

/**
 * slash 工具进度摘要：与 reason-loop 的 tool_end 同口径（纯文本、200 字以内）。
 * slash 是 0-Token 直通、不进 LLM 工具循环，若不在这里补发事件，WebChat 聊天测试台
 * 就看不到工具 chip（只有 LLM 工具调用会发 tool_start/tool_end）。
 */
function slashProgressSummary(result: string | ReplyContent): string {
  const text = formatToolResultForLlm(result).content.replace(/\s+/g, ' ').trim();
  return clampToolResult(text || '已完成', 200);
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

/**
 * v2 流水线服务：工具注册/权限链、回合前守卫、显式回合规则、0-token 控制面。
 *
 * v2.1.11 起不再承载 v1 执行链（dispatch / 会话历史 / decider 优先级链 /
 * 适配器注册表 / waitSession）：LLM 主循环由 `turn-runner.ts` + `reason-loop.ts`
 * 负责，投递与动作调用统一走 `ctx.platform`。
 */
class PipelineServiceImpl extends Service implements PipelineService {
  private readonly ownerCtx: Context;
  private readonly config: PipelineRuntimeConfig;
  private readonly guards: RegisteredGuard[] = [];
  private readonly turnRules: RegisteredTurnRule[] = [];
  private readonly registry = new ToolRegistry({
    pre: (entry, args, event, signal) =>
      runToolPreHooks(this.ownerCtx, this.config.hookTimeoutMs, entry, args, event, signal),
    post: (entry, args, result, event, signal) =>
      runToolPostHooks(this.ownerCtx, this.config.hookTimeoutMs, entry, args, result, event, signal),
    settled: (completion) => this.ownerCtx.emit('tools/settled', Object.freeze(completion)),
  });
  /** 在途回合（/stop 归属校验）。 */
  private readonly turns = new TurnControl();
  private nextHookId = 1;
  private nextRuleSeq = 1;

  constructor(ctx: Context, config: PipelineRuntimeConfig) {
    super(ctx, 'pipeline');
    this.ownerCtx = ctx;
    this.config = config;

    const untrack = trackTurns(ctx, this.turns);
    ctx.effect(() => () => {
      untrack();
      this.turns.clearAll();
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
      this.emitToolDenial(view.entry.exposedName);
      throw new ToolDeniedError(view.entry.exposedName, reason);
    };
    if (!view.enabled) deny(`Tool "${toolName}" is not registered or disabled`);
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

  private emitToolDenial(toolName: string): void {
    try {
      this.ownerCtx.emit('tools/settled', Object.freeze({ toolName, outcome: 'denied', durationMs: 0, finishedAt: Date.now() }));
    } catch (error) {
      console.error('[pipeline] completion listener failed:', error);
    }
  }

  listTools(): ToolInfo[] {
    return this.registry.listTools();
  }

  setToolPolicy(toolName: string, policy: ToolPolicy | null): void {
    this.registry.setPolicy(toolName, policy);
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
    if (view.adminOnly && !this.isAdmin(event)) {
      this.emitToolDenial(view.entry.exposedName);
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
    const emitToolEnd = (text: string): void => {
      if (ended) return;
      ended = true;
      event.onProgress?.({ kind: 'tool_end', tool: progressTool, text });
    };
    // 回复失败只记日志：指令本身已执行完，不该走下面的失败分支（原实现会二次 reply + 二次 end）。
    const replySafely = async (content: string | ReplyContent): Promise<void> => {
      if (signal?.aborted) return;
      try {
        await event.reply(content);
      } catch (replyErr) {
        console.error(`[pipeline] slash command "/${parsed.cmd}" reply failed:`, replyErr);
      }
    };
    try {
      event.onProgress?.({ kind: 'tool_start', tool: progressTool });
      const result = await this.registry.executeView(
        view,
        bindSlashArgs(view.entry.spec, parsed.args),
        event,
        signal,
      );
      emitToolEnd(slashProgressSummary(result));
      if (result) await replySafely(result);
    } catch (err) {
      // 执行失败也要发 tool_end：否则前端工具 chip 会悬挂，等 done 才消失。
      emitToolEnd(signal?.aborted ? '已取消' : '执行失败');
      signal?.throwIfAborted();
      // 细节只进日志：slash 是 0-Token 直通，给用户看内部异常既难懂又可能泄漏实现细节。
      console.error(`[pipeline] slash command "/${parsed.cmd}" failed:`, err);
      await replySafely('这个指令没跑通，我先记下来了；你换个说法或稍后再试（细节已写进日志）。');
    }
  }

  /**
   * v2 主线唯一控制面入口：SafetyGate → 斜杠直通。
   * 返回 true 表示事件已被消费，不得再进 8 节点状态图。
   */
  async handleControl(event: UnifiedMessageEvent, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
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
      if (safety.reply && !safety.silent) {
        try { await event.reply(safety.reply); } catch { /* reply failure must not unblock */ }
      }
      return true;
    }
    const parsed = parseSlashCommand(event.text);
    if (!parsed) return false;
    const view = this.registry.findBySlash(parsed.cmd);
    if (!view) return false;
    if (view.scope !== 'all' && view.scope !== event.chatType) return false;
    // 斜杠直通也受当前会话回合规则约束；否则 disabledPlugins 只裁 LLM schema，
    // 用户仍能通过 0-token 指令调用被禁用插件。
    const decision: Decision = { decidedBy: {} };
    const halted = await raceWithSignal(this.runTurnRules({
      event,
      decision,
      contextSlots: {},
      tools: [],
      history: [],
    }, signal), signal);
    signal?.throwIfAborted();
    const allowedTools = Array.isArray(decision.allowedTools)
      ? new Set(decision.allowedTools)
      : undefined;
    const allowedBySession = !allowedTools || allowedTools.has(view.entry.exposedName);
    if (halted || decision.abort || !allowedBySession) {
      this.emitToolDenial(view.entry.exposedName);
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

  /**
   * 模型、人格和系统提示采用首个写入值，工具白名单取所有限制的交集。
   * 规则异常或超时只跳过该规则。
   * 返回 halt 原因（无则 undefined）。
   */
  async runTurnRules(req: PipelineRequest, signal?: AbortSignal): Promise<string | undefined> {
    const { decision } = req;
    const locked = new Set<string>();
    let halted: string | undefined;
    for (const { rule } of [...this.turnRules]) {
      signal?.throwIfAborted();
      let routing: TurnRouting | undefined | void;
      try {
        routing = await withTimeout(`turn-rule:${rule.id}`, this.config.hookTimeoutMs, () => rule.resolve(req));
      } catch (err) {
        console.error(`[pipeline] turn rule "${rule.id}" error:`, err);
        continue;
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
