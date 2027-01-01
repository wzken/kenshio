import fs from 'node:fs';
import path from 'node:path';
import {
  Service,
  pluginLogger,
  type ChatType,
  type Context,
  type GovernanceActiveSession,
  type GovernanceCounters,
  type GovernanceRule,
  type GovernanceService,
  type PluginConfigSchema,
  type ScopeKey,
  type UnifiedMessageEvent,
} from '../../contracts.ts';
import { scopeKeyOf } from '../../sdk.ts';
import { matchCommandPrefix } from '../../engine/wake-prefix.ts';
import { CONTINUOUS_CHAT_WINDOW_MS, isStrangerPrivate, MAX_ACTIVE, resolveRule, sanitizeRule, StrangerLimiter } from './policy.ts';
import { GovernanceStore } from './store.ts';
import { installSessionTools } from './tools.ts';

export const name = 'governance';
export const inject: string[] = ['pipeline'];

export const schema: PluginConfigSchema = {
  title: '会话治理（白名单/限流/陌生会话）',
  fields: {
    defaultRateLimitPerMin: {
      type: 'number',
      label: '单会话每分钟最大触发次数',
      default: 12,
      slider: { min: 0, max: 120, step: 1 },
      help: '0 表示默认不限流；单条会话规则可覆盖。',
    },
    strangerGuardEnabled: { type: 'boolean', label: '启用陌生会话保护', default: true },
    strangerMaxRepliesPerDay: {
      type: 'number',
      label: '每个陌生会话每日最多回复次数（0 = 不限）',
      default: 5,
      slider: { min: 0, max: 50, step: 1 },
    },
    strangerBlockAll: { type: 'boolean', label: '完全拒绝非好友私聊', default: false },
    strangerNotifyAdmins: { type: 'boolean', label: '首次超限通知 Bot 管理员', default: true },
    enableIdWhitelist: {
      type: 'boolean',
      label: '启用 ID 白名单',
      default: true,
      group: '统一黑白名单',
      help: '白名单为空时放行全部会话；仅在填入内容后拦截。',
    },
    idWhitelist: {
      type: 'string[]',
      label: 'ID 白名单',
      default: [],
      group: '统一黑白名单',
      help: '可填群号、用户 ID、会话键或 platform:chatType:id。',
    },
    idBlacklist: {
      type: 'string[]',
      label: 'ID 黑名单',
      default: [],
      group: '统一黑白名单',
      help: '优先级高于白名单与管理员豁免。',
    },
    idWhitelistLog: {
      type: 'boolean',
      label: '记录白名单拦截',
      default: true,
      group: '统一黑白名单',
      advanced: true,
    },
    wlIgnoreAdminOnGroup: {
      type: 'boolean',
      label: '群聊中管理员跳过白名单',
      default: true,
      group: '统一黑白名单',
      advanced: true,
    },
    wlIgnoreAdminOnFriend: {
      type: 'boolean',
      label: '私聊中管理员跳过白名单',
      default: true,
      group: '统一黑白名单',
      advanced: true,
    },
  },
};

export interface GovernanceConfig {
  dataDir?: string;
  defaultRateLimitPerMin?: number;
  strangerGuardEnabled?: boolean;
  strangerMaxRepliesPerDay?: number;
  strangerBlockAll?: boolean;
  strangerNotifyAdmins?: boolean;
  enableIdWhitelist?: boolean;
  idWhitelist?: string[];
  idBlacklist?: string[];
  idWhitelistLog?: boolean;
  wlIgnoreAdminOnGroup?: boolean;
  wlIgnoreAdminOnFriend?: boolean;
  /** 可注入时钟（测试用）；默认 Date.now。 */
  now?: () => number;
}

type PolicyAddress = Pick<UnifiedMessageEvent, 'platform' | 'sessionId' | 'senderId' | 'chatType' | 'groupId'>;

function privateSenderKey(scopeKey: ScopeKey, senderId: string): string {
  return `${scopeKey.split(':', 1)[0]}:private:${senderId}`;
}

function idList(value: unknown, field: string): Set<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`治理配置 ${field} 必须是非空 ID 字符串组成的数组`);
  }
  return new Set(value.map(item => item.trim()));
}

class GovernanceServiceImpl extends Service implements GovernanceService {
  private readonly ownerCtx: Context;
  private readonly dataDir: string;
  private readonly store: GovernanceStore;
  private readonly log: ReturnType<typeof pluginLogger>;
  private limiter: StrangerLimiter;
  private defaultRateLimit = 12;
  private strangerGuardEnabled = true;
  private strangerBlockAll = false;
  private strangerNotifyAdmins = true;
  private enableIdWhitelist = true;
  private idWhitelist = new Set<string>();
  private idBlacklist = new Set<string>();
  private idWhitelistLog = true;
  private wlIgnoreAdminOnGroup = true;
  private wlIgnoreAdminOnFriend = true;
  private readonly whitelistNoticeAt = new Map<string, number>();
  private readonly active = new Map<string, GovernanceActiveSession>();
  private readonly rateWindows = new Map<string, number[]>();
  private readonly rateNoticeAt = new Map<string, number>();
  /** 连聊窗口：key = sessionId:senderId，value = 最近一次「明确唤醒」或 bot 已回复的时间。 */
  private readonly continuousWindows = new Map<string, number>();
  private readonly now: () => number;

  constructor(ctx: Context, config: GovernanceConfig) {
    super(ctx, 'governance');
    this.ownerCtx = ctx;
    this.now = config.now ?? (() => Date.now());
    this.dataDir = config.dataDir ?? path.resolve('data');
    this.log = pluginLogger(ctx, name);
    this.store = new GovernanceStore(this.dataDir);
    this.limiter = new StrangerLimiter(
      Math.max(0, Math.floor(Number(config.strangerMaxRepliesPerDay ?? 5))),
      undefined,
      this.store.counters,
    );
    this.updateConfig(config as unknown as Record<string, unknown>);

    ctx.effect(() => () => {
      this.store.replaceCounters(this.limiter.snapshot());
      this.store.dispose();
      this.rateWindows.clear();
      this.rateNoticeAt.clear();
      this.continuousWindows.clear();
      this.active.clear();
    });

    // bot 一旦真的回复过某人，45s 内该用户在同会话的普通群消息会被 v2 唤醒门控 连聊窗口放行；
    // 用「本轮已提交」作为观测信号记录窗口（唤醒词触发时 governance 看不到明确 @）。
    // v2.1.11 起消费 `turn/completed`，只有真正投递成功的回合才计数。
    ctx.on('turn/completed', (turn) => {
      if (turn.outcome !== 'committed') return;
      if (turn.event.chatType !== 'group') return;
      this.markContinuousWindow(this.windowKey(turn.event), this.now());
    });

    ctx.pipeline.registerGuard(name, async (ev) => this.filter(ev));
    installSessionTools(ctx, this);
  }

  get defaultRateLimitPerMin(): number {
    return this.defaultRateLimit;
  }

  get strangerPrivateDailyLimit(): number {
    return this.limiter.maxPerDay;
  }

  updateConfig(config: Record<string, unknown>): void {
    this.store.validateOnDisk();
    for (const key of Object.keys(config)) {
      if (key === 'dataDir' || key === 'now') continue;
      if (!Object.hasOwn(schema.fields, key)) throw new Error(`不支持的治理配置字段：${key}`);
      const value = config[key];
      if (value === undefined) continue;
      const type = schema.fields[key]!.type;
      if ((type === 'boolean' && typeof value !== 'boolean') ||
        (type === 'number' && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0))) {
        throw new Error(`治理配置 ${key} 格式无效`);
      }
    }
    const whitelist = idList(config.idWhitelist, 'idWhitelist');
    const blacklist = idList(config.idBlacklist, 'idBlacklist');
    this.defaultRateLimit = Number(config.defaultRateLimitPerMin ?? 12);
    this.strangerGuardEnabled = config.strangerGuardEnabled !== false;
    this.strangerBlockAll = config.strangerBlockAll === true;
    this.strangerNotifyAdmins = config.strangerNotifyAdmins !== false;
    this.enableIdWhitelist = config.enableIdWhitelist !== false;
    this.idWhitelist = whitelist;
    this.idBlacklist = blacklist;
    this.idWhitelistLog = config.idWhitelistLog !== false;
    this.wlIgnoreAdminOnGroup = config.wlIgnoreAdminOnGroup !== false;
    this.wlIgnoreAdminOnFriend = config.wlIgnoreAdminOnFriend !== false;
    const maxPerDay = Number(config.strangerMaxRepliesPerDay ?? 5);
    if (this.limiter.maxPerDay !== maxPerDay) {
      this.limiter = new StrangerLimiter(maxPerDay, undefined, this.limiter.snapshot());
    }
  }

  getRule(sessionId: string, chatType: ChatType): GovernanceRule | undefined {
    return resolveRule(this.store.rules, sessionId, chatType);
  }

  permitsGroupInteraction(event: UnifiedMessageEvent): boolean {
    if (event.chatType !== 'group' || event.synthetic || !this.filterIdLists(event, false)) return false;
    const rule = this.getRule(event.sessionId, 'group');
    return !rule || (rule.enabled && rule.mode !== 'deny' && rule.wakeMode !== 'at_only' && rule.wakeMode !== 'command_only');
  }

  permitsPendingAction(event: UnifiedMessageEvent, plugin: string): boolean {
    if (!event.synthetic && !this.filterIdLists(event, false)) return false;
    const rule = this.getRule(event.sessionId, event.chatType);
    if (rule && (!rule.enabled || rule.mode === 'deny' || rule.disabledPlugins?.includes(plugin))) return false;
    if (!event.synthetic && this.strangerGuardEnabled && this.strangerBlockAll && isStrangerPrivate(event)) {
      const scopeKey = scopeKeyOf(event);
      if (!scopeKey.startsWith('telegram:') || (this.ownerCtx.get('cognitive')?.privacy.recallScopes(
        { scopeKey, network: 'telegram', chatType: 'private', uid: event.senderId }, { memberAliasTtlMs: 0 },
      ).length ?? 0) <= 1) return false;
    }
    return true;
  }

  permitsPrivateInteraction(sessionId: string, senderId: string, platform: string): boolean {
    try {
      if (typeof senderId !== 'string' || !/^[1-9]\d{0,19}$/.test(senderId)
        || (platform !== 'onebot' && platform !== 'telegram')
        || sessionId !== (platform === 'onebot' ? `private:${senderId}` : `telegram:private:${senderId}`)) return false;
      if (!this.filterIdLists({ sessionId, senderId, platform, chatType: 'private' }, false)) return false;
      // QQ callers must separately prove a friend message. Never read group
      // membership to turn a Telegram stranger into an exception for a link.
      if (platform === 'telegram' && this.strangerGuardEnabled && this.strangerBlockAll) return false;
      const rule = this.getRule(sessionId, 'private');
      return !rule || (rule.enabled && rule.mode === 'allow' && (rule.wakeMode === 'inherit' || rule.wakeMode === 'always'));
    } catch { return false; }
  }

  /**
   * `GovernanceGate` 的状态源：与守卫共用同一份内存计数（限流窗口 + 陌生私聊
   * 当日计数），只读快照、绝不递增，避免同一条消息被门控与守卫双倍计数。
   */
  counters(input: { sessionId: string; scopeKey: ScopeKey; senderId?: string; now: number }): GovernanceCounters {
    const stamps = this.rateWindows.get(input.sessionId) ?? [];
    const sentThisMinute = stamps.filter((t) => input.now - t < 60_000).length;
    const privateMessagesToday = input.senderId
      ? this.limiter.countOf(privateSenderKey(input.scopeKey, input.senderId), input.now)
      : 0;
    return { sentThisMinute, privateMessagesToday };
  }

  listRules(): GovernanceRule[] {
    return Object.values(this.store.rules);
  }

  upsertRule(input: Record<string, unknown>): GovernanceRule {
    const rule = sanitizeRule(input);
    this.store.replaceRules({ ...this.store.rules, [rule.sessionId]: rule });
    return rule;
  }

  deleteRule(id: string): boolean {
    const key = String(id ?? '').trim();
    if (!key) return false;
    const rules = { ...this.store.rules };
    const target = key in rules ? key : Object.keys(rules).find((k) => rules[k]?.id === key);
    if (!target) return false;
    delete rules[target];
    this.store.replaceRules(rules);
    return true;
  }

  listActive(): GovernanceActiveSession[] {
    return [...this.active.values()].reverse();
  }

  private touchActive(ev: UnifiedMessageEvent): void {
    const prev = this.active.get(ev.sessionId);
    this.active.delete(ev.sessionId);
    this.active.set(ev.sessionId, {
      sessionId: ev.sessionId,
      platform: ev.platform,
      chatType: ev.chatType,
      groupId: ev.groupId,
      groupName: ev.groupName,
      lastSender: ev.senderName || ev.senderId,
      lastSeenAt: new Date().toISOString(),
      messageCount: (prev?.messageCount ?? 0) + 1,
    });
    if (this.active.size > MAX_ACTIVE) {
      this.active.delete(this.active.keys().next().value!);
    }
  }

  private async notifyAdminOnce(ev: UnifiedMessageEvent, count: number): Promise<void> {
    if (!this.strangerNotifyAdmins) return;
    const target = this.readAdminIds(ev.platform)[0];
    if (!target) return;
    try {
      const platform = this.ownerCtx.get('platform');
      if (!platform) return;
      await platform.deliverToSession(
        ev.platform,
        `private:${target}`,
        `[governance] 陌生会话 ${ev.senderId}（${ev.senderName}）今日消息已达 ${count} 条上限，后续消息将不再回复。可在控制台「会话映射」为该会话放行。`,
      );
    } catch {
      // 通知失败不影响拦截
    }
  }

  private readAdminIds(platform: string): string[] {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dataDir, 'admins.json'), 'utf8')) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((it): it is Record<string, unknown> => !!it && typeof it === 'object')
        .filter((it) => it.platform === platform)
        .map((it) => String(it.uid ?? '').trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  private idCandidates(ev: PolicyAddress): string[] {
    const target = ev.groupId
      ?? ev.sessionId.replace(/^(?:[^:]+:)?(?:group|private):/, '');
    return [...new Set([
      ev.sessionId,
      target,
      ev.groupId,
      ev.senderId,
      `${ev.platform}:${ev.chatType}:${target}`,
    ].filter((item): item is string => typeof item === 'string' && item.trim() !== ''))];
  }

  private filterIdLists(ev: PolicyAddress, notify = true): boolean {
    const candidates = this.idCandidates(ev);
    if (candidates.some(id => this.idBlacklist.has(id))) return false;

    if (!this.enableIdWhitelist) return true;
    // WebChat 是本地调试入口：全局白名单面向外部 IM 群/用户，不应连带拦截网页会话。
    if (ev.platform === 'webchat') return true;
    if (!this.idWhitelist.size || candidates.some(id => this.idWhitelist.has(id))) return true;

    const admin = this.ownerCtx.get('auth')?.isAdmin(ev) === true;
    const adminExempt = admin
      && (ev.chatType === 'group' ? this.wlIgnoreAdminOnGroup : this.wlIgnoreAdminOnFriend);
    if (adminExempt) return true;
    if (notify && this.idWhitelistLog) {
      const now = this.now();
      const target = ev.groupId ?? ev.sessionId.replace(/^(?:[^:]+:)?(?:group|private):/, '');
      const key = `${ev.platform}:${ev.chatType}:${target}`;
      const last = this.whitelistNoticeAt.get(key) ?? 0;
      if (now - last >= 60_000) {
        this.whitelistNoticeAt.set(key, now);
        if (this.whitelistNoticeAt.size > 500) {
          this.whitelistNoticeAt.delete(this.whitelistNoticeAt.keys().next().value!);
        }
        this.log.info(`ID 白名单拦截会话 ${key}`);
      }
    }
    return false;
  }

  private windowKey(ev: UnifiedMessageEvent): string {
    return `${ev.sessionId}:${ev.senderId}`;
  }

  /** v2 唤醒门控 的连聊窗口同样按「会话+发送者」计算；窗口内消息会绕过 @ 门控进模型。 */
  private inContinuousWindow(key: string, now: number): boolean {
    const last = this.continuousWindows.get(key);
    if (last === undefined) return false;
    if (now - last <= CONTINUOUS_CHAT_WINDOW_MS) return true;
    this.continuousWindows.delete(key);
    return false;
  }

  private markContinuousWindow(key: string, now: number): void {
    this.continuousWindows.set(key, now);
    if (this.continuousWindows.size <= 500) return;
    for (const [k, ts] of this.continuousWindows) {
      if (now - ts > CONTINUOUS_CHAT_WINDOW_MS) this.continuousWindows.delete(k);
    }
    if (this.continuousWindows.size > 500) {
      this.continuousWindows.delete(this.continuousWindows.keys().next().value!);
    }
  }

  private filterRateLimit(ev: UnifiedMessageEvent, rule: GovernanceRule | undefined, hasPrefix: boolean): boolean {
    const limit = rule?.rateLimitPerMin ?? this.defaultRateLimitPerMin;
    const wake = rule?.wakeMode ?? 'inherit';
    const now = this.now();
    const windowKey = this.windowKey(ev);
    // 显式触发（私聊/@/回复/斜杠/waiter/规则强唤醒）保持既有语义：无论有无连聊窗口都计入限流。
    const explicitTrigger = wake !== 'inherit' || rule?.rateLimitPerMin !== undefined
      || ev.chatType === 'private' || ev.isAtBot || ev.isReplyToBot || hasPrefix;
    // 连聊窗口触发的普通群消息以前完全绕过计数；现在同样计入，否则连聊阶段可无限触发。
    const inContinuousWindow = this.inContinuousWindow(windowKey, now);
    const shouldLimit = limit > 0 && (explicitTrigger || inContinuousWindow);
    if (!shouldLimit) return true;

    const stamps = (this.rateWindows.get(ev.sessionId) ?? []).filter((t) => now - t < 60_000);
    if (stamps.length >= limit) {
      this.rateWindows.set(ev.sessionId, stamps);
      const waitSec = Math.max(1, Math.ceil((stamps[0]! + 60_000 - now) / 1000));
      const lastNotice = this.rateNoticeAt.get(ev.sessionId) ?? 0;
      if (now - lastNotice >= 60_000) {
        this.rateNoticeAt.set(ev.sessionId, now);
        if (this.rateNoticeAt.size > 500) this.rateNoticeAt.delete(this.rateNoticeAt.keys().next().value!);
        void ev.reply(`我有点跟不上啦，${waitSec} 秒后再叫我～`).catch(() => {});
      }
      return false;
    }
    stamps.push(now);
    this.rateWindows.set(ev.sessionId, stamps);
    if (this.rateWindows.size > 500) this.rateWindows.delete(this.rateWindows.keys().next().value!);
    // 只有 v2 唤醒门控 也会开窗的显式唤醒（@/回复）才开启窗口；斜杠/waiter 不额外放行普通消息。
    const opensChatWindow = ev.chatType === 'group' && (ev.isAtBot || ev.isReplyToBot);
    if (opensChatWindow || (ev.chatType === 'group' && inContinuousWindow)) {
      this.markContinuousWindow(windowKey, now);
    }
    return true;
  }

  private async filter(ev: UnifiedMessageEvent): Promise<boolean | void> {
    this.touchActive(ev);
    if (ev.synthetic) return undefined;
    if (!this.filterIdLists(ev)) return false;
    const rule = this.getRule(ev.sessionId, ev.chatType);
    if (rule?.mode === 'deny') return false;

    if (this.strangerGuardEnabled && isStrangerPrivate(ev)) {
      const scopeKey = scopeKeyOf(ev);
      const [network = 'unknown'] = scopeKey.split(':', 1);
      const knownTelegramUser = network === 'telegram' && (this.ownerCtx.get('cognitive')?.privacy.recallScopes(
        { scopeKey, network, chatType: 'private', uid: ev.senderId }, { memberAliasTtlMs: 0 },
      ).length ?? 0) > 1;
      if (!knownTelegramUser) {
        if (this.strangerBlockAll) return false;
        const verdict = this.limiter.note(privateSenderKey(scopeKey, ev.senderId), this.now());
        this.store.replaceCounters(this.limiter.snapshot());
        if (!verdict.allowed) {
          // 通知是旁路动作：不能 await，否则 filter 3s 超时会被流水线当作放行。
          if (verdict.firstOverflow) void this.notifyAdminOnce(ev, verdict.count).catch(() => {});
          return false;
        }
      }
    }

    const wake = rule?.wakeMode ?? 'inherit';
    const hasPrefix = Boolean(matchCommandPrefix(ev.text, this.ownerCtx.pipeline.getConfig?.().wakePrefixes));
    if (wake === 'command_only' && !hasPrefix) return false;
    if (wake === 'at_only' && !(ev.isAtBot || ev.isReplyToBot || hasPrefix)) {
      return false;
    }
    // 只补唤醒，不跳过 v2 唤醒门控 的白名单/黑名单/冷却。
    if (wake === 'always') ev.isAtBot = true;

    if (!this.filterRateLimit(ev, rule, hasPrefix)) return false;
    return undefined;
  }
}

export function apply(ctx: Context, config: GovernanceConfig = {}): void {
  new GovernanceServiceImpl(ctx, config);
}
