import { memoryDate } from '../ledger/memory-time.ts';
import { createProactiveConfigStore } from '../ledger/proactive-config.ts';
import type { PersonalMemoryInput } from './personal-memory-owner.ts';
import { validProactiveTimezone } from './proactive/validation.ts';

const day = 86_400_000;
const numerals = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];

/** Appointments use the conversation's day, not the optional quiet-hours clock. */
export function companionTimezone({ db, impulse, timezone }: PersonalMemoryInput): string | undefined {
  try {
    const { effective } = createProactiveConfigStore(db).get(impulse.scopeKey);
    const zone = effective.timezone ?? (typeof timezone === 'function' ? timezone() : timezone ?? 'Asia/Shanghai');
    if (zone && validProactiveTimezone(zone)) return zone.trim();
  } catch { /* Do not guess the local day if configuration is unreadable. */ }
}

/** Convert a local wall clock to an instant. Gaps and duplicate DST times require clarification. */
export function companionTime(time: string, now: number, timezone: string, prior?: { at: number; content: string }) {
  if (!validProactiveTimezone(timezone)) return;
  const match = /^(今天|明天|后天|今|明|后|today|tomorrow|\d{4}-\d{2}-\d{2})? *(上午|下午|晚上|早上|中午|晚|早)? *([零〇一二两三四五六七八九十0-9]{1,3})(?:([点时])(?:(半)|([0-5]?\d)分?)?|:([0-5]\d))$/u.exec(time);
  if (!match) return;
  const [, when, period, raw, , half, mm, isoMinute] = match;
  const minute = half ? 30 : Number(mm ?? isoMinute ?? 0);
  let hour = /^\d{1,2}$/u.test(raw!) ? Number(raw) : numerals.indexOf(raw!.replace('两', '二').replace('〇', '零'));
  if (hour < 0 || hour > 23 || (period && (hour === 0 || hour > 12))) return;
  if (period && period !== '中午' && hour === 12) return; // midnight may refer to the start or end of the date.
  if (period === '中午') {
    if (hour <= 2) hour += 12;
    else if (hour < 11) return;
  } else if (period === '下午' || period === '晚上' || period === '晚') {
    if (period === '下午' ? hour > 6 : hour < 6) return;
    hour += 12;
  } else if (!period && !isoMinute && hour <= 12) return; // 七点 may mean either 07:00 or 19:00.
  const inherited = !when && prior && /今天|明天|后天|\btoday\b|\btomorrow\b/iu.exec(prior.content)?.[0].toLowerCase();
  const date = when ?? inherited;
  if (!date) return;
  const base = memoryDate(inherited ? prior!.at : now, timezone);
  const dateStamp = date.includes('-') ? Date.parse(`${date}T00:00:00Z`)
    : Date.parse(`${base}T00:00:00Z`) + day * (/^(?:明|tomorrow)/u.test(date) ? 1 : date.startsWith('后') ? 2 : 0);
  if (!Number.isFinite(dateStamp) || (date.includes('-') && new Date(dateStamp).toISOString().slice(0, 10) !== date)) return;
  const target = dateStamp + hour * 3_600_000 + minute * 60_000;
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const wall = (at: number) => {
    const [d, m, y, h, min] = clock.formatToParts(at).filter(part => part.type !== 'literal').map(part => Number(part.value));
    return Date.UTC(y!, m! - 1, d!, h!, min!);
  };
  const results = new Set<number>();
  for (const point of [target - day, target, target + day]) {
    const value = target + point - wall(point);
    if (wall(value) === target) results.add(value);
  }
  const value = [...results][0];
  if (results.size === 1 && value && value > now && value <= now + day * 30) return value;
}

export function companionTimeLabel(at: number, timezone: string) {
  return `${memoryDate(at, timezone)} ${new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hourCycle: 'h23',
    hour: '2-digit', minute: '2-digit' }).format(at)}（${timezone}）`;
}
