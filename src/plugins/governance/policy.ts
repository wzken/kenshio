import type {
  ChatType,
  GovernanceRule,
  GovernanceWakeMode,
  UnifiedMessageEvent,
} from '../../contracts.ts';

export const MAX_TRACKED = 2000;
export const MAX_ACTIVE = 200;
export const WAKE_MODES = new Set<GovernanceWakeMode>(['inherit', 'always', 'at_only', 'command_only']);

/**
 * 连聊窗口长度：对齐 v2 唤醒门控 的 `continuousWindowMs` 默认值。
 * 同一会话+发送者在窗口内的普通群消息会被 v2 唤醒门控 放行进模型，限流也必须计入。
 */
export const CONTINUOUS_CHAT_WINDOW_MS = 45_000;

export interface Counters {
  [senderId: string]: { day: string; count: number; notified?: boolean };
}

/** 本地日期（按服务器时区）用于每日重置。 */
function today(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Match a transport family only for platform policy, never for admin identity. */
export function isBotPlatform(id: string, family: 'onebot' | 'telegram'): boolean {
  return id === family || (id.startsWith(`${family}-`) && /^[a-z][a-z0-9_]{0,23}$/.test(id.slice(family.length + 1)));
}

/** Telegram Bot API 无好友关系；OneBot 私聊根据 `sub_type` 判断。 */
export function isStrangerPrivate(ev: UnifiedMessageEvent): boolean {
  if (ev.chatType !== 'private') return false;
  if (isBotPlatform(ev.platform, 'telegram')) return true;
  const raw = ev.raw as Record<string, unknown> | undefined;
  const sub = typeof raw?.sub_type === 'string' ? raw.sub_type : '';
  if (sub === 'friend') return false;
  if (!raw) return false;
  return sub === 'group_temp' || sub === 'other' || sub === '';
}

/** 按 senderId 记当日次数，跨天自动归零；纯逻辑便于单测。 */
export class StrangerLimiter {
  private counters: Counters;
  readonly maxPerDay: number;
  private readonly maxTracked: number;

  constructor(maxPerDay: number, maxTracked = MAX_TRACKED, initial: Counters = {}) {
    this.maxPerDay = Math.max(0, Math.floor(maxPerDay));
    this.maxTracked = Math.max(1, maxTracked);
    this.counters = initial;
  }

  note(senderId: string, now = Date.now()): { allowed: boolean; firstOverflow: boolean; count: number } {
    const day = today(now);
    if (!this.counters[senderId] || this.counters[senderId]!.day !== day) {
      if (!this.counters[senderId] && Object.keys(this.counters).length >= this.maxTracked) {
        delete this.counters[Object.keys(this.counters)[0]!];
      }
      this.counters[senderId] = { day, count: 0 };
    }
    const entry = this.counters[senderId]!;
    entry.count += 1;
    if (this.maxPerDay === 0) return { allowed: true, firstOverflow: false, count: entry.count };
    if (entry.count > this.maxPerDay) {
      const firstOverflow = !entry.notified;
      entry.notified = true;
      return { allowed: false, firstOverflow, count: entry.count };
    }
    return { allowed: true, firstOverflow: false, count: entry.count };
  }

  snapshot(): Counters {
    return JSON.parse(JSON.stringify(this.counters)) as Counters;
  }

  /** 只读当日计数（不递增）；跨天视为 0。 */
  countOf(senderId: string, now = Date.now()): number {
    const entry = this.counters[senderId];
    if (!entry || entry.day !== today(now)) return 0;
    return Math.max(0, entry.count);
  }
}

export function resolveRule(
  rules: Record<string, GovernanceRule>,
  sessionId: string,
  chatType: ChatType,
): GovernanceRule | undefined {
  const pick = (key: string) => (Object.hasOwn(rules, key) && rules[key]?.enabled !== false ? rules[key] : undefined);
  const direct = pick(sessionId);
  const inherited = pick(`${chatType}:*`) ?? pick('*');
  if (!direct?.inheritPolicy) return direct ?? inherited;

  return {
    ...inherited,
    ...direct,
    mode: inherited?.mode ?? 'allow',
    wakeMode: inherited?.wakeMode ?? 'inherit',
    rateLimitPerMin: inherited?.rateLimitPerMin,
    disabledPlugins: inherited?.disabledPlugins,
    personaId: direct.personaId ?? inherited?.personaId,
    modelOverride: direct.modelOverride ?? inherited?.modelOverride,
    variables: direct.variables ?? inherited?.variables,
  };
}

export function sanitizeRule(input: Record<string, unknown>, now = new Date()): GovernanceRule {
  const sessionId = String(input.sessionId ?? '').trim();
  if (!sessionId) throw new Error('sessionId 不能为空');
  const rateRaw = input.rateLimitPerMin;
  const rate = rateRaw === '' || rateRaw == null ? undefined : Number(rateRaw);
  const wake = typeof input.wakeMode === 'string' && WAKE_MODES.has(input.wakeMode as GovernanceWakeMode)
    ? (input.wakeMode as GovernanceWakeMode)
    : 'inherit';
  const mo = (input.modelOverride ?? {}) as { uid?: unknown; params?: Record<string, unknown> };
  const modelUid = typeof mo.uid === 'string' ? mo.uid.trim() : '';
  const personaId = typeof input.personaId === 'string' ? input.personaId.trim() : '';
  const disabledPlugins = Array.isArray(input.disabledPlugins)
    ? input.disabledPlugins.map((x) => String(x).trim()).filter(Boolean)
    : [];
  const variables: Record<string, string> = {};
  if (input.variables && typeof input.variables === 'object' && !Array.isArray(input.variables)) {
    for (const [k, v] of Object.entries(input.variables as Record<string, unknown>).slice(0, 32)) {
      const key = String(k).trim().slice(0, 64);
      if (!/^[a-zA-Z0-9_.-]+$/.test(key)) continue;
      variables[key] = String(v ?? '').slice(0, 500);
    }
  }
  return {
    ...(typeof input.id === 'string' && input.id.trim() ? { id: input.id.trim() } : { id: sessionId }),
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 64) : undefined,
    sessionId,
    enabled: input.enabled !== false,
    mode: input.mode === 'deny' ? 'deny' : 'allow',
    wakeMode: wake,
    ...(input.inheritPolicy === true && !sessionId.includes('*') ? { inheritPolicy: true } : {}),
    rateLimitPerMin: Number.isFinite(rate) && rate !== undefined && rate >= 0 ? Math.floor(rate) : undefined,
    modelOverride: modelUid ? { uid: modelUid, ...(mo.params ? { params: mo.params } : {}) } : undefined,
    personaId: personaId || undefined,
    disabledPlugins: disabledPlugins.length ? disabledPlugins : undefined,
    variables: Object.keys(variables).length ? variables : undefined,
    updatedAt: now.toISOString(),
  };
}
