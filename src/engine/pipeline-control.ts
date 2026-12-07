import { type Context, type ScopeKey, type UnifiedMessageEvent, type TurnStarted, type TurnCompleted } from '../contracts.ts';
import { scopeKeyOf } from './scope.ts';

interface ActiveTurn {
  readonly senderId: string;
  readonly platformScopeKey: ScopeKey;
}

/**
 * 在途回合登记：`/stop` 的取消目标与归属校验来源。
 *
 * v2 主链没有 v1 的会话锁/生成控制器：TurnRunner 在进入 8 节点后发
 * `turn/started`，提交成功后发 `turn/completed`。这里只维护
 * `scopeKey → 触发者` 的最小映射，停止动作统一落到 Actor 调度器。
 */
export class TurnControl {
  private readonly active = new Map<ScopeKey, ActiveTurn>();

  begin(scopeKey: ScopeKey, platformScopeKey: ScopeKey, senderId: string): void {
    this.active.set(scopeKey, { senderId, platformScopeKey });
  }

  finish(scopeKey: ScopeKey, senderId: string): void {
    const current = this.active.get(scopeKey);
    if (current?.senderId === senderId) this.active.delete(scopeKey);
  }

  ownerOf(scopeKey: ScopeKey): string | undefined {
    return this.active.get(scopeKey)?.senderId;
  }

  clearAll(): void {
    this.active.clear();
  }

  /** 使用回合登记时的 Actor 键，配置热更新不会改变已经开始的队列归属。 */
  targetOf(event: UnifiedMessageEvent): ScopeKey | undefined {
    const platformScopeKey = scopeKeyOf(event);
    for (const [scopeKey, turn] of this.active) {
      if (turn.platformScopeKey === platformScopeKey && turn.senderId === event.senderId && scopeKey !== platformScopeKey) {
        return scopeKey;
      }
    }
    return this.active.get(platformScopeKey)?.platformScopeKey === platformScopeKey ? platformScopeKey : undefined;
  }
}

export function installControlTools(
  ctx: Context,
  control: TurnControl,
  isAdmin: (event: UnifiedMessageEvent) => boolean,
  newConversation: (sessionId: string) => void,
): void {
  ctx.pipeline.registerTool({
    name: 'stop_generation',
    slashCommand: 'stop',
    scope: 'all',
    timeoutMs: 5_000,
    description: '停止当前会话正在生成的回复（仅触发者本人或 Bot 管理员可用）',
    parameters: { type: 'object', properties: {} },
    execute: async (_args, { event }) => {
      if (!event) return '当前没有会话上下文。';
      const scopeKey = control.targetOf(event);
      if (!scopeKey) return '当前没有正在生成的回复。';
      if (control.ownerOf(scopeKey) !== event.senderId && !isAdmin(event)) {
        return '只有触发本次回复的 Bot 用户或管理员可以停止。';
      }
      const actor = ctx.get('actor');
      const stopped = actor?.stop(scopeKey) ?? 0;
      return stopped > 0 || control.ownerOf(scopeKey)
        ? '已停止当前会话的生成。'
        : '当前没有正在生成的回复。';
    },
  });

  ctx.pipeline.registerTool({
    name: 'conversation_new',
    slashCommand: 'new',
    scope: 'all',
    adminOnly: true,
    timeoutMs: 5_000,
    description: '开始一段新对话（广播会话重置信号，适配器/插件清理各自短程状态；仅 Bot 管理员）',
    parameters: { type: 'object', properties: {} },
    execute: async (_args, { event }) => {
      if (!event?.sessionId) return '当前无会话上下文。';
      newConversation(event.sessionId);
      return `已开始新对话：${event.sessionId}。`;
    },
  });
}

/** 把 `turn/started` / `turn/completed` 事件桥接进 `TurnControl`。 */
export function trackTurns(ctx: Context, control: TurnControl): () => void {
  const offStart = ctx.on('turn/started', (turn: TurnStarted) => {
    control.begin(turn.scopeKey, turn.platformScopeKey, turn.event.senderId);
  });
  const offDone = ctx.on('turn/completed', (turn: TurnCompleted) => {
    control.finish(turn.scopeKey, turn.event.senderId);
  });
  // `bot/session-reset` 不结束回合：重置只清理短程状态，不中止在途生成。
  return () => {
    offStart();
    offDone();
  };
}
