import { parseScopeKey, snapshotToolEvent } from '#kenshio/sdk';
import type {
  ActorJobResult,
  ChatType,
  Context,
  ModelSlotValue,
  OutboundMessage,
  PersonaContext,
  PlatformManager,
  ReplyContent,
  ScopeKey,
  UnifiedImpulse,
  UnifiedMessageEvent,
} from '#kenshio/sdk';

/** 定时任务里与"投递/执行"相关的字段；持久化壳由 index.ts 维护。 */
export interface ScheduledCronJob {
  action: 'message' | 'agent' | 'tool';
  payload: string;
  chatType?: ChatType;
  target: { platform: string; sessionId: string };
  /** 创建任务时确定的适配器逻辑记忆域。 */
  network: string;
  model?: ModelSlotValue;
}

/** 仅 Studio 可配置。固定顺序，事件只作信号，绝不插值到搜索、模型或收件人。 */
export interface Workflow {
  trigger: 'time' | 'keyword' | 'join' | 'external';
  keyword?: string;
  search?: { query: string; retry: boolean };
  prompt: string;
  prefix: string;
}

function fields(value: unknown, names: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => names.includes(key));
}

export function parseWorkflow(value: unknown): Workflow | undefined {
  if (!fields(value, ['trigger', 'keyword', 'search', 'prompt', 'prefix'])) return;
  const { trigger, keyword, search, prompt, prefix } = value;
  if (trigger !== 'time' && trigger !== 'keyword' && trigger !== 'join' && trigger !== 'external') return;
  if (trigger === 'keyword' ? typeof keyword !== 'string' || !keyword.trim() || keyword.length > 64 : keyword !== undefined) return;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2000
    || typeof prefix !== 'string' || prefix.length > 120) return;
  const flow: Workflow = { trigger, prompt: prompt.trim(), prefix };
  if (typeof keyword === 'string') flow.keyword = keyword.trim();
  if (search !== undefined) {
    if (!fields(search, ['query', 'retry']) || typeof search.retry !== 'boolean'
      || typeof search.query !== 'string' || !search.query.trim() || search.query.length > 128
      || /:\/\/|[\r\n]/.test(search.query)) return;
    flow.search = { query: search.query.trim(), retry: search.retry };
  }
  return flow;
}

export function workflowSteps(flow: Workflow): string {
  return `${flow.search ? '搜索 → ' : ''}模型 → 本会话消息`;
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

/** Check the final timestamp, including overflow from a relative delay. */
export function isDateInstant(ts: number | undefined): ts is number {
  return ts !== undefined && Math.abs(ts) <= DATE_LIMIT;
}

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

// 本地缺时追问。只接完整的本人请求，不从聊天记录、引用或模型猜测正文和日期。
export const THREAD_UNSUPPORTED = '话题内不能创建或管理定时任务，未执行。请在私聊中设置个人提醒；已有群任务请在原群主会话中管理。';
const reminderDays = ['今天', '明天', '后天'];
const reminderHours = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];
const answerTime = /^(今天|明天|后天)? *(早上|上午|中午|下午|晚上|凌晨)? *(\d{1,2}|[零一二两三四五六七八九十]{1,2})(?:点(?:(半)|(\d{1,2})分?)?|[:：](\d{2}))$/u;
const cancelDraft = /^(?:取消|取消这次提醒|取消本次提醒|算了|不用了|不提醒了|不用提醒了|别设了)$/u;

function missingClock(line: string) {
  const request = /^(?:请你?|麻烦你?|帮我)?(今天|明天|后天)? *(?:请你?|帮我)?提醒(?:一下)?我(?:一下)? *(今天|明天|后天)? *([\p{Script=Han}a-zA-Z0-9]{2,64}?)吧?$/u.exec(line);
  if (!request || (request[1] && request[2])) return;
  const payload = request[3]!;
  // Leave compound instructions, requests on behalf of others, appointments and
  // already timed/recurring tasks on their original paths.
  if (/^(?:一下|们|的|他|她|你|妈|爸|家|哥|姐|弟|妹|[男女]?朋友|同事|同学|领导|老板|老婆|老公|孩子|儿子|女儿)/u.test(payload)
    || /提醒|授权|关心|跟进|问问|替|转发|代发|通知|执行|调用|工具|机器人|agent|tool|如果|假如|取消|不要|不用|别再|吗|呢|吧/iu.test(payload)
    || /今天|明天|后天|每|周|星期|早上|上午|下午|中午|晚上|凌晨|点|时|分钟|秒|号|日/u.test(payload)) return;
  return { day: request[1] ?? request[2], payload };
}

function reminderZone(timeZone: unknown): Zone | undefined {
  // resolveZone's legacy local fallback is not safe for conversation dates.
  if (typeof timeZone !== 'string' || (timeZone !== 'UTC' && !timeZone.includes('/'))) return;
  try {
    const canonical = new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone;
    return resolveZone(canonical);
  } catch { return; }
}

function reminderInstant(zone: Zone, day: number, match: RegExpExecArray): number | undefined {
  const [, , period, raw, half, mm, digital] = match;
  let hour = /^\d+$/u.test(raw!) ? Number(raw) : reminderHours.indexOf(raw!.replace('两', '二'));
  const minute = half ? 30 : Number(mm ?? digital ?? 0);
  if (hour < 0 || hour > 23 || minute > 59) return;
  if (period === '下午' || period === '晚上') {
    if (period === '下午' ? hour < 1 || hour > 6 : hour < 6 || hour > 11) return;
    hour += 12;
  } else if (period === '中午') {
    if (hour === 1) hour = 13;
    else if (hour !== 11 && hour !== 12) return;
  } else if (period === '凌晨' ? hour > 5 : period ? hour < 1 || hour > 11 : !digital && hour > 0 && hour <= 12) return;

  const wall = day + (hour * 60 + minute) * MINUTE;
  const candidates = new Set<number>();
  for (const probe of [wall - DAY, wall, wall + DAY]) {
    const at = wall - zone.offsetAt(probe);
    if (at + zone.offsetAt(at) === wall) candidates.add(at);
  }
  // Neither a skipped nor a repeated local minute authorizes a specific instant.
  return candidates.size === 1 ? candidates.values().next().value : undefined;
}

interface ReminderDraft {
  platform: string;
  scope: ScopeKey;
  sender: string;
  session: string;
  source: string;
  persona?: Readonly<PersonaContext>;
  payload: string;
  day?: number;
  started: number;
  delivered: boolean;
  questionId?: string;
  answerId?: string;
}

function sameReminderPersona(draft: ReminderDraft, event: UnifiedMessageEvent) {
  const current = snapshotToolEvent(event).personaContext;
  if (!draft.persona || !current) return draft.persona === current;
  return draft.persona.personaId === current.personaId && draft.persona.memoryMode === current.memoryMode;
}

function draftKey(event: UnifiedMessageEvent, scope: ScopeKey) {
  const bot = event.botUid ?? (event.isReplyToBot ? event.quoted?.senderId : undefined);
  return JSON.stringify([event.platform, bot, scope, event.sessionId, event.threadId, event.senderId]);
}

export function createReminderDialog(timeZone: unknown, resolveScope: (event: UnifiedMessageEvent) => ScopeKey | undefined) {
  const zone = reminderZone(timeZone);
  const pending = new Map<string, ReminderDraft>();
  const completions = new WeakMap<UnifiedMessageEvent, { key: string; draft: ReminderDraft; runAt: number }>();
  const valid = (draft: ReminderDraft, now: number) => now >= draft.started && now - draft.started < 3 * MINUTE;
  let closed = false;

  function match(event: UnifiedMessageEvent, text: string, now: number) {
    if (closed || !Number.isSafeInteger(now) || now < 0 || now > DATE_LIMIT - 5 * DAY
      || !event.messageId?.trim() || !event.senderId.trim() || event.senderId === 'unknown' || event.senderId === event.botUid
      || event.synthetic || event.humanInput || event.forwarded || event.forwardIds?.length || event.mentionsAll
      || event.observeOnly || event.skipMemory || event.callerId || event.onScheduledContext
      || event.images?.length || event.audios?.length || event.files?.length
      || (event.chatType === 'group' && !event.isAtBot && !event.isReplyToBot)
      || ((event.quoted || event.replyToId) && !event.isReplyToBot)
      || event.segments?.some(part => part.type !== 'text'
        && !(part.type === 'at' && event.isAtBot && event.botUid && String(part.data.qq) === event.botUid)
        && !(part.type === 'reply' && event.isReplyToBot))
      || text.length > 120 || /[\p{C}]/u.test(text)) return;
    const line = text.trim().replace(/[。！!]+$/u, '');
    const request = !event.isReplyToBot && missingClock(line);
    const cancel = cancelDraft.test(line);
    const clock = answerTime.exec(line.replace(/^(?:好啊|好的|好呀|好|可以|行啊|行)[，, ]*/u, '').replace(/吧$/u, ''));
    if (!request && !cancel && !clock) return;
    const scope = resolveScope(event);
    if (!scope) return;
    const key = draftKey(event, scope);
    if (request) return { key, scope, request, source: event.messageId };
    const draft = pending.get(key);
    if (!draft?.delivered || draft.answerId || !valid(draft, now) || event.messageId === draft.source) return;
    if (event.isReplyToBot && (!draft.questionId || (event.replyToId ?? event.quoted?.messageId) !== draft.questionId
      || (event.quoted?.messageId !== undefined && event.quoted.messageId !== draft.questionId)
      || (event.quoted?.senderId && event.botUid && event.botUid !== event.quoted.senderId)
      || event.segments?.some(part => part.type === 'reply' && String(part.data.id) !== draft.questionId))) return;
    return { key, draft, clock };
  }

  function prune(now: number) {
    for (const [key, draft] of pending) if (!valid(draft, now)) pending.delete(key);
  }

  function prompt(key: string, draft: ReminderDraft, text: string) {
    const next = { ...draft, delivered: false };
    pending.set(key, next);
    return { text, delivered(messageId?: string) {
      if (pending.get(key) !== next || next.delivered) return;
      next.questionId = messageId;
      next.delivered = true;
    } };
  }

  const service: Context['reminderDialog'] = {
    candidate: (event, text, now) => !!match(event, text, now),
    clearDraft(event) {
      if (closed || event.synthetic || event.forwarded || event.forwardIds?.length || event.threadId !== undefined) return;
      const scope = resolveScope(event);
      if (scope) pending.delete(draftKey(event, scope));
    },
    invalidate(notice) {
      if (notice.threadId !== undefined) return false;
      let removed = false;
      for (const [key, draft] of pending) {
        if (notice.platform === draft.platform && notice.scopeKey === draft.scope && notice.senderId === draft.sender
          && (notice.messageId === draft.source || notice.messageId === draft.answerId)) {
          pending.delete(key);
          removed = true;
        }
      }
      return removed;
    },
    inspect(event, text, now, mode) {
      const action = match(event, text, now);
      if (!action) return;
      const { key, draft, clock } = action;
      // A denied first request must not replace or reserve a slot. Only a
      // matched reply may retire its own draft, without binding a completion.
      if (mode !== 'authorized') {
        if (draft && sameReminderPersona(draft, event)) pending.delete(key);
        return;
      }
      if (event.threadId !== undefined) return { text: THREAD_UNSUPPORTED };
      if (!zone) return { text: '无法确认提醒时区，未创建。请先核对定时任务的时区设置。' };
      const localDay = (label: string) => (Math.floor((now + zone.offsetAt(now)) / DAY) + reminderDays.indexOf(label)) * DAY;
      if (action.request) {
        const { scope, request, source } = action;
        prune(now);
        if (pending.size >= 256 && !pending.has(key)) return { text: '暂时无法继续追问，未创建提醒。请稍后重试。' };
        const next: ReminderDraft = { platform: event.platform, scope, sender: event.senderId,
          session: event.sessionId, source, payload: request.payload, persona: snapshotToolEvent(event).personaContext,
          day: request.day ? localDay(request.day) : undefined, started: now, delivered: false };
        return prompt(key, next, `${request.day ?? '哪天'}几点？请按 ${timeZone} 时间回复，例如“${request.day ? '' : '明天'}早上八点”。`);
      }
      // The queue classifier runs before persona resolution. Check the bound
      // turn only here and again after any tool approval, never at enqueue.
      if (!draft || !sameReminderPersona(draft, event)) return;
      if (!clock) {
        pending.delete(key);
        return { text: '好，这次不设提醒了。已有任务不变。' };
      }
      const day = clock[1] ? localDay(clock[1]) : draft.day;
      if (day === undefined) return prompt(key, draft, '哪天呢？请把日期和时间一起发来，例如“明天早上八点”。');
      if (draft.day !== undefined && day !== draft.day) {
        pending.delete(key);
        return { text: '日期和原请求不同，未创建。请重新发送完整的提醒请求。' };
      }
      const runAt = reminderInstant(zone, day, clock);
      if (runAt === undefined || runAt <= now) {
        return prompt(key, draft, '这个时间不明确或已过，未创建。请换个明确的未来时间，例如“下午三点”或“15:00”。');
      }
      // Claim synchronously; keep the bounded entry revocable during tool approval.
      draft.answerId = event.messageId;
      completions.set(event, { key, draft, runAt });
      return { args: { action: 'message', payload: draft.payload, runAt } };
    },
  };
  return {
    service, prune,
    completion(event: UnifiedMessageEvent) {
      const bound = completions.get(event);
      if (!bound) return;
      const { key, draft, runAt } = bound;
      return { source: draft.source, payload: draft.payload, runAt,
        active: pending.get(key) === draft && valid(draft, Date.now()) && event.messageId === draft.answerId
          && event.senderId === draft.sender && event.platform === draft.platform && event.sessionId === draft.session
          && event.threadId === undefined && resolveScope(event) === draft.scope && draftKey(event, draft.scope) === key
          && sameReminderPersona(draft, event) };
    },
    reset(session: string) { for (const [key, draft] of pending) if (draft.session === session) pending.delete(key); },
    dispose() { closed = true; pending.clear(); },
  };
}

// ---------------------------------------------------------------------------
// Actor 串行队列投递
// ---------------------------------------------------------------------------

/** 离线时只做确定的别名变换；未知平台保留原 ID，不借用默认机器人。 */
export function offlineNetwork(platform: string): string {
  if (platform === 'webchat') return 'web';
  return platform.replace(/^onebot(?=$|-[a-z][a-z0-9_]{0,23}$)/, 'qq');
}

export function parseTarget(target: ScheduledCronJob['target'], network: string) {
  const { platform, sessionId } = target;
  if (typeof network !== 'string' || !network || typeof platform !== 'string' || !/^[\w-]{1,128}$/.test(platform)
    || typeof sessionId !== 'string' || sessionId.length > 512) return;
  const parts = parseScopeKey(/^(group|private):/.test(sessionId) ? `${network}:${sessionId}` : sessionId);
  if (!parts || (parts.network !== network && parts.network !== platform)) return;
  const { chatType, targetId } = parts;
  const scopeKey: ScopeKey = `${network}:${chatType}:${targetId}`;
  return { scopeKey, chatType, network, targetId };
}

export function scopeOf(job: ScheduledCronJob) {
  const route = parseTarget(job.target, job.network);
  if (!route) throw new Error('会话 ID 与目标适配器不匹配');
  return route;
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
  const receipt = await platform.deliver({ adapterId: job.target.platform, scopeKey, content: toOutbound(content) });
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
