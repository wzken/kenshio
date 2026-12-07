import type { Database } from 'better-sqlite3';
import type { PrivacyClause } from '../contracts.ts';

const DAY_MS = 86_400_000;

export function memoryDate(at: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(at);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function localMidnight(civil: number, timezone: string): number {
  const clock = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, timeZoneName: 'longOffset' });
  const offsetAt = (at: number) => {
    const zone = clock.formatToParts(at).find((part) => part.type === 'timeZoneName')?.value;
    const match = /^GMT([+-])(\d\d):(\d\d)$/.exec(zone ?? '');
    return match ? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) * 60_000 : 0;
  };
  return civil - offsetAt(civil - offsetAt(civil));
}

function calendarRange(text: string, now: number, timezone: string): [number, number] | undefined {
  const week = /上(?:一)?周|本周|这周|上(?:一)?星期|这星期/.exec(text)?.[0];
  const month = /上(?:一|个)?月|本月|这个月/.exec(text)?.[0];
  const numbered = /(?<!\d)(?:(\d{4})年)?(1[0-2]|0?[1-9])月(初|上旬|中旬|下旬|末)?/.exec(text);
  const day = /昨天|昨日|今天|今日|前天/.exec(text)?.[0];
  if (!week && !month && !numbered && !day) return undefined;
  const today = new Date(`${memoryDate(now, timezone)}T00:00:00Z`);
  if (week) {
    const start = today.getTime() - ((today.getUTCDay() + 6) % 7 + (week.startsWith('上') ? 7 : 0)) * DAY_MS;
    return [start, start + 7 * DAY_MS];
  }
  if (month || numbered) {
    const year = numbered?.[1] ? Number(numbered[1]) : today.getUTCFullYear();
    const index = numbered ? Number(numbered[2]) - 1 : today.getUTCMonth() - (month?.startsWith('上') ? 1 : 0);
    const portion = numbered?.[3];
    const startDay = portion === '中旬' ? 11 : portion === '下旬' || portion === '末' ? 21 : 1;
    const end = portion === '初' || portion === '上旬' ? Date.UTC(year, index, 11)
      : portion === '中旬' ? Date.UTC(year, index, 21) : Date.UTC(year, index + 1, 1);
    return [Date.UTC(year, index, startDay), end];
  }
  if (!day) return undefined;
  const start = today.getTime() - (day === '前天' ? 2 : day === '昨天' || day === '昨日' ? 1 : 0) * DAY_MS;
  return [start, start + DAY_MS];
}

export function timeCandidateSeqs(
  db: Database, clause: PrivacyClause, text: string, now: number, timezone: string, limit: number,
): number[] | undefined {
  const range = calendarRange(text, now, timezone);
  if (!range) return undefined;
  const [start, end] = range.map((civil) => localMidnight(civil, timezone));
  const meta = "CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END";
  const from = `json_extract(${meta}, '$.validFrom')`;
  const until = `json_extract(${meta}, '$.validUntil')`;
  return db.prepare<unknown[], { seq: number }>(
    `SELECT a.seq FROM atoms a WHERE a.kind = 'claim' AND a.is_active = 1 AND ${clause.sql}
     AND COALESCE(CASE WHEN typeof(${from}) IN ('integer', 'real') THEN ${from} END, a.created_at) < ?
     AND COALESCE(CASE WHEN typeof(${until}) IN ('integer', 'real') THEN ${until} END,
       CASE WHEN typeof(${from}) IN ('integer', 'real') THEN ${from} END, a.created_at) >= ?
     ORDER BY json_extract(${meta}, '$.category') IS 'episode' DESC, COALESCE(${from}, a.created_at) DESC, a.seq DESC LIMIT ?`,
  ).all(...clause.params, end, start, limit).map((row) => row.seq);
}
