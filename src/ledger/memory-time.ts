import type { Database } from 'better-sqlite3';
import type { PrivacyClause } from '../contracts.ts';

const DAY_MS = 86_400_000;
const DEFAULT_TIMEZONE = 'Asia/Shanghai';
const DEFAULT_DATE_FORMATTER = createDateFormatter(DEFAULT_TIMEZONE);
let lastDateFormatter: { timezone: string; formatter: Intl.DateTimeFormat } | undefined;
const WEEKDAYS = '一二三四五六日天';
const CALENDAR_EXPRESSION = /(?<iso>(?<!\d)(?<isoYear>\d{4})-(?<isoMonth>\d{2})-(?<isoDay>\d{2})(?!\d))|(?<numbered>(?<!\d)(?:(?<year>\d{4})年)?(?<month>\d{1,2})月(?:(?<date>\d{1,2})(?:日|号)|(?<portion>初|上旬|中旬|下旬|末)|份)?)|(?<week>[上下](?:一|个)?|[本这])(?:周|星期)(?<weekday>[一二三四五六日天])?|(?<monthWord>[上下](?:一|个)?月|本月|这个月)|(?<dayWord>前天|昨天|昨日|今天|今日|明天|后天)/gu;
const DAY_OFFSETS: Readonly<Record<string, number>> = {
  前天: -2, 昨天: -1, 昨日: -1, 今天: 0, 今日: 0, 明天: 1, 后天: 2,
};
const META = "CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END";
const FROM = `json_extract(${META}, '$.validFrom')`;
const UNTIL = `json_extract(${META}, '$.validUntil')`;
const EVENT_START = `COALESCE(CASE WHEN typeof(${FROM}) IN ('integer', 'real') THEN ${FROM} END, a.created_at)`;
const EVENT_END = `COALESCE(CASE WHEN typeof(${UNTIL}) IN ('integer', 'real') THEN ${UNTIL} END, ${EVENT_START})`;

interface CalendarRecallClause extends PrivacyClause {
  constrainRecall: boolean;
}

export function withoutCalendarExpression(text: string): string {
  return text.normalize('NFKC').replace(CALENDAR_EXPRESSION, ' ');
}

export function memoryDate(at: number, timezone: string): string {
  return formatDate(dateFormatter(timezone), at);
}

export function memoryDayBounds(date: string, timezone: string): [number, number] {
  const civil = Date.parse(`${date}T00:00:00Z`);
  const formatter = dateFormatter(timezone);
  return [localDayStart(civil, formatter), localDayStart(civil + DAY_MS, formatter)];
}

function createDateFormatter(timezone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  });
}

function dateFormatter(timezone?: string): Intl.DateTimeFormat {
  const normalized = timezone?.trim() || DEFAULT_TIMEZONE;
  if (normalized === DEFAULT_TIMEZONE) return DEFAULT_DATE_FORMATTER;
  if (lastDateFormatter?.timezone === normalized) return lastDateFormatter.formatter;

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = createDateFormatter(normalized);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    formatter = DEFAULT_DATE_FORMATTER;
  }
  lastDateFormatter = { timezone: normalized, formatter };
  return formatter;
}

function formatDate(formatter: Intl.DateTimeFormat, at: number): string {
  const parts = formatter.formatToParts(at);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value;
  return `${value('year')?.padStart(4, '0')}-${value('month')}-${value('day')}`;
}

function localDayStart(civil: number, formatter: Intl.DateTimeFormat): number {
  const date = new Date(civil).toISOString().slice(0, 10);
  let before = civil - DAY_MS;
  let after = civil + DAY_MS;
  // The calendar day can begin after 00:00 when the zone advances its clocks at midnight.
  while (after - before > 1) {
    const midpoint = before + Math.floor((after - before) / 2);
    if (formatDate(formatter, midpoint) < date) before = midpoint;
    else after = midpoint;
  }
  return after;
}

function calendarRange(parts: Record<string, string | undefined>, today: Date): [number, number] | undefined {
  if (parts.week) {
    const weekOffset = parts.week.startsWith('上') ? -7 : parts.week.startsWith('下') ? 7 : 0;
    const weekdayOffset = parts.weekday ? Math.min(6, WEEKDAYS.indexOf(parts.weekday)) : 0;
    const start = today.getTime() + (weekOffset - (today.getUTCDay() + 6) % 7 + weekdayOffset) * DAY_MS;
    return [start, start + (parts.weekday ? 1 : 7) * DAY_MS];
  }
  if (parts.iso || parts.numbered || parts.monthWord) {
    const numberedMonth = parts.isoMonth ?? parts.month;
    const index = numberedMonth ? Number(numberedMonth) - 1
      : today.getUTCMonth() + (parts.monthWord?.startsWith('上') ? -1 : parts.monthWord?.startsWith('下') ? 1 : 0);
    if (numberedMonth && (index < 0 || index > 11)) return undefined;
    const impliedYear = today.getUTCFullYear() - Number(!!numberedMonth && index > today.getUTCMonth());
    const year = Number(parts.isoYear ?? parts.year ?? impliedYear);
    const date = parts.isoDay ?? parts.date;
    if (date !== undefined) {
      const start = Date.UTC(year, index, Number(date));
      const civilDate = new Date(start);
      if (civilDate.getUTCFullYear() !== year || civilDate.getUTCMonth() !== index) return undefined;
      return [start, start + DAY_MS];
    }
    const { portion } = parts;
    const startDay = portion === '中旬' ? 11 : portion === '下旬' || portion === '末' ? 21 : 1;
    const end = portion === '初' || portion === '上旬' ? Date.UTC(year, index, 11)
      : portion === '中旬' ? Date.UTC(year, index, 21) : Date.UTC(year, index + 1, 1);
    return [Date.UTC(year, index, startDay), end];
  }
  if (!parts.dayWord) return undefined;
  const start = today.getTime() + DAY_OFFSETS[parts.dayWord]! * DAY_MS;
  return [start, start + DAY_MS];
}

/** Only a single grounded date/period can be projected onto a distilled event. Do not guess a missing year. */
export function evidencePeriod(text: string, at: number, timezone: string) {
  const matches = [...text.normalize('NFKC').matchAll(CALENDAR_EXPRESSION)];
  if (matches.length !== 1) return;
  const parts = matches[0]!.groups!;
  if (parts.numbered && !parts.year) return;
  const today = new Date(`${memoryDate(at, timezone)}T00:00:00Z`);
  const bounds = calendarRange(parts, today);
  if (!bounds) return;
  const formatter = dateFormatter(timezone);
  const validFrom = localDayStart(bounds[0], formatter);
  const validUntil = localDayStart(bounds[1], formatter) - 1;
  if (validFrom > validUntil) return;
  return { validFrom, validUntil };
}

export function calendarRecallClause(text: string, now: number, timezone: string | undefined): CalendarRecallClause | undefined {
  const normalized = text.normalize('NFKC');
  const matches = [...normalized.matchAll(CALENDAR_EXPRESSION)];
  if (matches.length === 0) return undefined;
  const formatter = dateFormatter(timezone);
  const date = formatDate(formatter, now);
  const today = new Date(`${date}T00:00:00Z`);
  const ranges = matches.map((match) => calendarRange(match.groups!, today));
  const invalid = { sql: '0 = 1', params: [], constrainRecall: true };
  if (ranges.some((range) => !range)) return invalid;
  // Present and future relative expressions can describe plans around timeless facts.
  const constrainRecall = matches.every((match, index) => {
    const parts = match.groups!;
    return parts.iso !== undefined || parts.numbered !== undefined || ranges[index]![1] <= today.getTime();
  });
  const intervals: Array<[number, number]> = [];
  for (const [index, match] of matches.entries()) {
    const range = ranges[index]!;
    const previous = matches[index - 1];
    const connector = previous && normalized.slice(previous.index + previous[0].length, match.index).replace(/\s/g, '');
    if (connector && /^(?:到|至|[-~—])$/u.test(connector)) {
      const interval = intervals.at(-1)!;
      if (range[0] < interval[0]) return invalid;
      interval[1] = Math.max(interval[1], range[1]);
    } else {
      if (previous && !/^(?:和|与|及|以及|或|、|,)$/u.test(connector ?? '')) return undefined;
      intervals.push(range);
    }
  }
  const bounds = intervals.map(([start, end]) => [localDayStart(start, formatter), localDayStart(end, formatter)]);
  if (bounds.length === 1) {
    const [start, end] = bounds[0]!;
    return { sql: `${EVENT_START} < ? AND ${EVENT_END} >= ?`, params: [end, start], constrainRecall };
  }
  return {
    sql: `EXISTS (SELECT 1 FROM json_each(?) period
      WHERE ${EVENT_START} < json_extract(period.value, '$[1]') AND ${EVENT_END} >= json_extract(period.value, '$[0]'))`,
    params: [JSON.stringify(bounds)],
    constrainRecall,
  };
}

export function timeCandidateSeqs(
  db: Database, clause: PrivacyClause, calendar: PrivacyClause, limit: number, topicalSeqs?: readonly number[],
): number[] {
  if (topicalSeqs?.length === 0) return [];
  return db.prepare<unknown[], { seq: number }>(
    `SELECT a.seq FROM atoms a WHERE a.kind = 'claim' AND a.is_active = 1 AND (${clause.sql}) AND (${calendar.sql})
     ${topicalSeqs ? 'AND a.seq IN (SELECT value FROM json_each(?))' : ''}
     ORDER BY json_extract(${META}, '$.category') IS 'episode' DESC, ${EVENT_START} DESC, a.seq DESC LIMIT ?`,
  ).all(...clause.params, ...calendar.params, ...(topicalSeqs ? [JSON.stringify(topicalSeqs)] : []), limit).map((row) => row.seq);
}
