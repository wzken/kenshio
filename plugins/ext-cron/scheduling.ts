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

function isValidCronItem(item: string, min: number, max: number): boolean {
  const [range, stepText] = item.split('/');
  if (stepText !== undefined && !/^\d+$/.test(stepText)) return false;

  const step = stepText === undefined ? 1 : Number(stepText);
  if (!Number.isInteger(step) || step <= 0 || !range) return false;
  if (range === '*') return true;

  const match = range.match(/^(\d+)(?:-(\d+))?$/);
  const start = match ? Number(match[1]) : Number.NaN;
  const end = match && match[2] !== undefined ? Number(match[2]) : start;
  return Boolean(match) && start >= min && end <= max && start <= end;
}

export function isValidCron(expression: string): boolean {
  const parts = String(expression ?? '').trim().split(/\s+/);
  return (
    parts.length === 5 &&
    parts.every((segment, index) =>
      segment
        .split(',')
        .every((item) => isValidCronItem(item, FIELD_SPECS[index]![0], FIELD_SPECS[index]![1])),
    )
  );
}

function normalizeDayOfWeekItem(item: string): string {
  const [range, stepText] = item.split('/');
  if (range !== '7' && range !== '7-7') return item;
  return stepText === undefined ? '0' : `0/${stepText}`;
}

/**
 * 归一化 POSIX 周字段：0 与 7 都表示周日，持久化统一写 0。
 *
 * 范围（如 `0-7`）保留原样，因为其语义是整周而不是单个周日；只把精确的
 * `7` / `7-7`（含 step）折叠为 `0`。重复项去重但保持原顺序。
 */
export function normalizeCron(expression: string): string {
  const raw = String(expression ?? '').trim();
  if (!isValidCron(raw)) return raw;
  const parts = raw.split(/\s+/);
  const dayOfWeek = parts[4]!.split(',');
  const normalized = [...new Set(dayOfWeek.map(normalizeDayOfWeekItem))];
  return [...parts.slice(0, 4), normalized.join(',')].join(' ');
}

/** 取某个时间戳在指定时区下的 [分, 时, 日, 月, 周]。时区非法时回退进程本地时间。 */
function getZonedParts(ts: number, timeZone: string): [number, number, number, number, number] {
  const date = new Date(ts);
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour12: false,
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        weekday: 'short',
      })
        .formatToParts(date)
        .map((part) => [part.type, part.value]),
    );
    const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
    return [
      Number(parts.minute),
      Number(parts.hour) % 24,
      Number(parts.day),
      Number(parts.month),
      weekday >= 0 ? weekday : date.getDay(),
    ];
  } catch {
    return [date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()];
  }
}

function matchCronField(segment: string, value: number, index: number): boolean {
  const min = FIELD_SPECS[index]![0];
  const isDayOfWeek = index === 4;

  return segment.split(',').some((item) => {
    const [range, stepText] = item.split('/');
    const step = stepText ? Number(stepText) : 1;
    const numeric = Number(range);

    if (range === '*') return (value - min) % step === 0;
    if (range!.includes('-')) {
      const [start, end] = range!.split('-').map(Number) as [number, number];
      // 周字段 0 与 7 都是周日：范围写到 0-7 时把 0 当 7 比较
      const candidate = isDayOfWeek && value === 0 && end === 7 ? 7 : value;
      return candidate >= start && candidate <= end && (candidate - start) % step === 0;
    }
    return numeric === value || (isDayOfWeek && value === 0 && numeric === 7);
  });
}

/**
 * 标准 5 段 Cron 匹配：日/周同时被限定时按 POSIX/Vixie 语义取 **OR**（符合任一即触发），
 * 只有其中一个为 `*` 时才按 AND。
 *
 * 旧实现用 `.every()` 对 5 段一律 AND，`0 9 23 * 1` 变成"既 23 号又周一"才触发，
 * 漏掉绝大多数预期时间。
 */
export function matchCron(expression: string, ts: number, timeZone = 'Asia/Shanghai'): boolean {
  if (!isValidCron(expression)) return false;

  const parts = expression.trim().split(/\s+/);
  const values = getZonedParts(ts, timeZone);
  const dayMatches =
    parts[2] === '*' || parts[4] === '*'
      ? matchCronField(parts[2]!, values[2], 2) && matchCronField(parts[4]!, values[4], 4)
      : matchCronField(parts[2]!, values[2], 2) || matchCronField(parts[4]!, values[4], 4);

  return (
    matchCronField(parts[0]!, values[0], 0) &&
    matchCronField(parts[1]!, values[1], 1) &&
    matchCronField(parts[3]!, values[3], 3) &&
    dayMatches
  );
}

/**
 * 从 from 之后寻找下一次 5 段 Cron 命中时间；最多 366 天。
 *
 * 先按本地日/小时跳步，再在匹配的小时内逐分钟检查，避免旧实现无条件遍历
 * 527,040 个分钟。时区/夏令时导致跳步偏差时，用 matchCron 兜底并前进一分钟。
 */
export function nextCronRunAt(
  expression: string,
  from = Date.now(),
  timeZone = 'Asia/Shanghai',
): number | undefined {
  if (!isValidCron(expression)) return undefined;
  const parts = expression.trim().split(/\s+/);
  const base = Math.floor(from / 60_000) * 60_000;
  const maxTs = base + 366 * 24 * 60 * 60_000;
  let ts = base + 60_000;
  let guard = 0;
  while (ts <= maxTs && guard < 600_000) {
    guard += 1;
    const values = getZonedParts(ts, timeZone);
    const dayMatches = parts[2] === '*' || parts[4] === '*'
      ? matchCronField(parts[2]!, values[2], 2) && matchCronField(parts[4]!, values[4], 4)
      : matchCronField(parts[2]!, values[2], 2) || matchCronField(parts[4]!, values[4], 4);
    if (!matchCronField(parts[3]!, values[3], 3)) {
      ts += (24 * 60 - (values[1] * 60 + values[0])) * 60_000;
      continue;
    }
    if (!dayMatches) {
      ts += (24 * 60 - (values[1] * 60 + values[0])) * 60_000;
      continue;
    }
    if (!matchCronField(parts[1]!, values[1], 1)) {
      ts += (60 - values[0]) * 60_000;
      continue;
    }
    if (matchCron(expression, ts, timeZone)) return ts;
    ts += 60_000;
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
