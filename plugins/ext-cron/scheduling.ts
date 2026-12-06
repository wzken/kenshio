import type {
  ActorJobResult,
  ChatType,
  Context,
  ModelSlotValue,
  OutboundMessage,
  PlatformManager,
  ReplyContent,
  ScopeKey,
  UnifiedImpulse,
} from '#kenshio/sdk';

/** 定时任务里与"投递/执行"相关的字段；持久化壳由 index.ts 维护。 */
export interface ScheduledCronJob {
  action: 'message' | 'agent' | 'tool';
  payload: string;
  chatType?: ChatType;
  target: { platform: string; sessionId: string };
  /** PlatformManager 适配器声明的逻辑记忆域；缺省时才使用目标平台回退。 */
  network?: string;
  model?: ModelSlotValue;
}

// ---------------------------------------------------------------------------
// 5 段标准 Cron 解析与匹配
// ---------------------------------------------------------------------------

/** 分 0-59、时 0-23、日 1-31、月 1-12、周 0-7（7=周日）；step 必须 >0，字段越界直接拒绝。 */
const FIELD_SPECS: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DATE_LIMIT = 8.64e15;
const GREGORIAN_CYCLE = 146_097 * DAY;
// Feb 29 can be eight years apart across a non-leap century.
const SEARCH_WINDOW = 8 * 366 * DAY;

type Cron = { matchesDay: (date: Date) => boolean; minutesUntilCandidate: (date: Date) => number };
const parsedCron = new Map<string, Cron | undefined>();

function remember<K, V>(cache: Map<K, V>, key: K, value: V, capacity: number): V {
  const oldest = cache.keys().next();
  if (cache.size >= capacity && !oldest.done) cache.delete(oldest.value);
  cache.set(key, value);
  return value;
}

/** Compile field membership once. A single number with a step still selects only that number. */
function parseCron(expression: string): Cron | undefined {
  const parts = expression.split(/\s+/);
  if (parts.length !== 5) return undefined;
  const fields: Set<number>[] = [];
  for (const [index, segment] of parts.entries()) {
    const [min, max] = FIELD_SPECS[index]!;
    const selected = new Set<number>();
    for (const item of segment.split(',')) {
      const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(item);
      if (!match) return undefined;
      const [, first, last, stepText] = match;
      const wildcard = first === '*';
      const start = wildcard ? min : Number(first);
      const end = wildcard ? max : Number(last ?? first);
      const step = Number(stepText ?? '1');
      if ((wildcard && last !== undefined) || start < min || end > max || start > end ||
          !Number.isInteger(step) || step <= 0) return undefined;
      for (let value = start; value <= end; value += step) {
        selected.add(index === 4 && value === 7 ? 0 : value);
      }
    }
    fields.push(selected);
  }
  const [minutes, hours, dates, months, weekdays] = fields as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  const bothDayFieldsRestricted = parts[2] !== '*' && parts[4] !== '*';

  const matchesDay = (date: Date) => {
    if (!months.has(date.getUTCMonth() + 1)) return false;
    const dayOfMonthMatches = dates.has(date.getUTCDate());
    const dayOfWeekMatches = weekdays.has(date.getUTCDay());
    return bothDayFieldsRestricted
      ? dayOfMonthMatches || dayOfWeekMatches
      : dayOfMonthMatches && dayOfWeekMatches;
  };
  // Return the distance to the earliest candidate in a continuous wall clock, or 0 on a match.
  const minutesUntilCandidate = (date: Date) => {
    const hour = date.getUTCHours();
    const minute = date.getUTCMinutes();
    if (!matchesDay(date)) return 24 * 60 - hour * 60 - minute;
    if (!hours.has(hour)) return 60 - minute;
    let nextMinute = minute;
    while (nextMinute < 60 && !minutes.has(nextMinute)) nextMinute++;
    return nextMinute - minute;
  };
  return { matchesDay, minutesUntilCandidate };
}

function compileCron(expression: string): Cron | undefined {
  const raw = String(expression ?? '').trim();
  if (parsedCron.has(raw)) return parsedCron.get(raw);
  return remember(parsedCron, raw, parseCron(raw), 128);
}

export function isValidCron(expression: string): boolean {
  return compileCron(expression) !== undefined;
}

/** Normalize exact Sunday aliases, keeping ranges and the order of distinct list items. */
export function normalizeCron(expression: string): string {
  const raw = String(expression ?? '').trim();
  if (!isValidCron(raw)) return raw;
  const parts = raw.split(/\s+/);
  parts[4] = [...new Set(parts[4]!.split(',').map((item) => item.replace(/^7(?:-7)?(?=\/|$)/, '0')))].join(',');
  return parts.join(' ');
}

type ZoneDay = { before: number; after: number; until: number };
type Zone = { offsetAt: (ts: number) => number; days: Map<number, ZoneDay> };
const zones = new Map<string, Zone>();

function resolveZone(timeZone: string): Zone {
  const cached = zones.get(timeZone);
  if (cached) return cached;
  const options = { timeZoneName: 'longOffset' } as const;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', { ...options, timeZone });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    formatter = new Intl.DateTimeFormat('en-US', options);
    // Keep the process-local fallback responsive to changes in the default time zone.
    return resolveZone(formatter.resolvedOptions().timeZone);
  }
  const offsetAt = formatter.resolvedOptions().timeZone === 'UTC'
    ? () => 0
    : (ts: number) => {
      const name = formatter.formatToParts(ts).find((part) => part.type === 'timeZoneName')!.value;
      if (name === 'GMT') return 0;
      const [hour, minute, second = 0] = name.slice(4).split(':').map(Number);
      // IANA historical offsets can have seconds as well as minutes.
      return (name[3] === '-' ? -1 : 1) * ((hour! * 60 + minute!) * MINUTE + second * 1000);
    };
  return remember(zones, timeZone, { offsetAt, days: new Map() }, 16);
}

function getZoneDay({ offsetAt, days }: Zone, start: number, end: number): ZoneDay {
  const cached = days.get(start);
  if (cached) return cached;
  const before = offsetAt(start);
  const after = offsetAt(end);
  let until = end + MINUTE;
  // Within a UTC day tzdb has at most one transition per zone (checked in
  // IANA 2026b and 2026f). Find the first affected UTC minute to cap jumps.
  if (before !== after) {
    let low = start / MINUTE;
    let high = end / MINUTE;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (offsetAt(mid * MINUTE) === before) low = mid;
      else high = mid;
    }
    until = high * MINUTE;
  }
  return remember(days, start, { before, after, until }, 512);
}

/** Local wall-clock fields on the UTC axis, including offsets at the edges of Date's range. */
function wallDate(ts: number, offset: number): Date {
  const wall = ts + offset;
  if (wall > DATE_LIMIT) return new Date(wall - GREGORIAN_CYCLE);
  if (wall < -DATE_LIMIT) return new Date(wall + GREGORIAN_CYCLE);
  return new Date(wall);
}

export function matchCron(expression: string, ts: number, timeZone = 'Asia/Shanghai'): boolean {
  const cron = compileCron(expression);
  return cron !== undefined && Math.abs(ts) <= DATE_LIMIT &&
    cron.minutesUntilCandidate(wallDate(ts, resolveZone(timeZone).offsetAt(ts))) === 0;
}

/** Return the first matching UTC minute strictly after from, within 8 × 366 days. */
export function nextCronRunAt(
  expression: string,
  from = Date.now(),
  timeZone = 'Asia/Shanghai',
): number | undefined {
  const cron = compileCron(expression);
  if (!cron || !(Math.abs(from) <= DATE_LIMIT)) return undefined;
  const zone = resolveZone(timeZone);
  const base = Math.floor(from / MINUTE) * MINUTE;
  const limit = Math.min(base + SEARCH_WINDOW, DATE_LIMIT);
  let ts = base + MINUTE;
  while (ts <= limit) {
    const dayStart = Math.floor(ts / DAY) * DAY;
    const dayEnd = Math.min(dayStart + DAY - MINUTE, DATE_LIMIT);
    let zoneDay = zone.days.get(dayStart);
    if (!zoneDay) {
      // IANA and fixed offsets have magnitude below a day. One of these
      // three dates must match before this UTC day needs any offset lookups.
      if (!cron.matchesDay(wallDate(dayStart, 0)) &&
          !cron.matchesDay(wallDate(dayStart - DAY, 0)) &&
          !cron.matchesDay(wallDate(dayStart + DAY, 0))) {
        ts = dayEnd + MINUTE;
        continue;
      }
      zoneDay = getZoneDay(zone, dayStart, dayEnd);
    }
    const { before, after, until } = zoneDay;
    while (ts <= dayEnd && ts <= limit) {
      const beforeTransition = ts < until;
      const distance = cron.minutesUntilCandidate(wallDate(ts, beforeTransition ? before : after));
      if (distance === 0) return ts;
      ts = Math.min(ts + distance * MINUTE, beforeTransition ? until : dayEnd + MINUTE);
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Actor 串行队列投递
// ---------------------------------------------------------------------------

/** 由任务目标推导认知作用域（与 PlatformManager 的 scopeKey 约定一致）。 */
export function scopeOf(job: ScheduledCronJob): { scopeKey: ScopeKey; chatType: ChatType; network: string } {
  const chatType = job.chatType ?? (job.target.sessionId.includes('group') ? 'group' : 'private');
  const targetId = job.target.sessionId.split(':').filter(Boolean).at(-1) ?? 'unknown';
  const network = job.network ?? (job.target.platform === 'webchat' ? 'web' : 'qq');
  return { scopeKey: `${network}:${chatType}:${targetId}` as ScopeKey, chatType, network };
}

function toOutbound(content: ReplyContent): OutboundMessage {
  if (typeof content === 'string') return { text: content };
  return {
    ...(content.text ? { text: content.text } : {}),
    ...(content.images?.length ? { images: content.images } : {}),
    ...(content.videos?.length ? { videos: content.videos } : {}),
    ...(content.records?.length ? { records: content.records } : {}),
  };
}

async function deliverContent(
  ctx: Context,
  job: ScheduledCronJob,
  scopeKey: ScopeKey,
  content: ReplyContent,
): Promise<void> {
  const platform = ctx.get('platform') as PlatformManager | undefined;
  if (!platform) throw new Error('平台枢纽未装配，定时任务无法投递');
  const receipt = await platform.deliver({ scopeKey, content: toOutbound(content) });
  if (!receipt.ok) throw new Error(receipt.error ?? `平台投递失败: ${scopeKey}`);
}

/**
 * 将定时 message 任务提交到 Actor 串行队列；只有 run 内真实投递成功才算完成。
 *
 * `agent` 任务必须走 v2 入站主链（ingress → platform.ingest → TurnRunner），
 * 由 TurnRunner 自己进 Actor 队列；若在这里再包一层 Actor.submit 会自锁，
 * 因此直接返回 false 交给调用方走 ingress。
 */
export async function submitScheduledPulseViaActor(
  ctx: Context,
  job: ScheduledCronJob,
  run: () => Promise<void>,
  text = job.payload,
  signal?: AbortSignal,
): Promise<boolean> {
  const actor = ctx.get('actor') as
    | {
        submit(job: unknown, run: () => Promise<void>): Promise<ActorJobResult>;
      }
    | undefined;
  if (!actor) return false;

  const { scopeKey, chatType, network } = scopeOf(job);
  const impulse: UnifiedImpulse = {
    id: `cron-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'scheduled',
    scopeKey,
    chatType,
    network,
    text,
    receivedAt: Date.now(),
    isAtBot: true,
    meta: { source: 'ext-cron', action: job.action, ...(job.model?.uid ? { model: job.model } : {}) },
  };

  const result = await actor.submit({ id: impulse.id, scopeKey, actorUid: 'ext-cron', impulse, signal }, async () => {
    await run();
  });

  if (result?.status && result.status !== 'completed') {
    throw new Error(result.error ?? `定时任务 Actor 执行失败: ${result.status}`);
  }
  return true;
}

/**
 * 将单条定时 message 任务提交到 Actor 串行队列；只有 run 内真实投递成功才算完成。
 *
 * `agent` 任务必须走 v2 入站主链（ingress → platform.ingest → TurnRunner），
 * 由 TurnRunner 自己进 Actor 队列；若在这里再包一层 Actor.submit 会自锁，
 * 因此直接返回 false 交给调用方走 ingress。
 */
export async function submitScheduledViaActor(ctx: Context, job: ScheduledCronJob): Promise<boolean> {
  if (job.action !== 'message') return false;
  const { scopeKey } = scopeOf(job);
  return submitScheduledPulseViaActor(ctx, job, async () => {
    await deliverContent(ctx, job, scopeKey, job.payload);
  });
}

/**
 * agent 唤醒文本的唯一 Framing：整行 JSON，动态字段再次 JSON.stringify。
 * 正文中的换行/引号/伪造指令头都会被编码进字符串值，不能跨出数据边界。
 */
export function buildScheduledFraming(
  scheduleIds: readonly string[],
  prompts: readonly string[],
  occurrenceAt: number,
): string {
  const single = scheduleIds.length === 1;
  return JSON.stringify({
    schedule_id_json: JSON.stringify(single ? (scheduleIds[0] ?? '') : scheduleIds),
    reminder_prompt_json: JSON.stringify(single ? (prompts[0] ?? '') : prompts),
    occurrence_at: new Date(occurrenceAt).toISOString(),
  });
}
