import { describe, expect, it } from 'vitest';
import { isValidCron, matchCron, nextCronRunAt, normalizeCron } from '../../plugins/ext-cron/scheduling.ts';
import { forall } from '../helpers/property.ts';

const minute = 60_000;
const day = 1440 * minute;

/** Use calendar fields directly from Intl and visit every minute in order. */
function oracle(
  timeZone: string,
  from: number,
  limit: number,
  matches: (m: number, h: number, d: number, month: number, weekday: string) => boolean,
): number | undefined {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone, minute: 'numeric', hour: 'numeric', day: 'numeric', month: 'numeric', weekday: 'short', hourCycle: 'h23',
  });
  for (let ts = (Math.floor(from / minute) + 1) * minute; ts <= limit; ts += minute) {
    const parts = Object.fromEntries(formatter.formatToParts(ts).map(({ type, value }) => [type, value]));
    if (matches(Number(parts.minute), Number(parts.hour), Number(parts.day), Number(parts.month), parts.weekday!)) {
      return ts;
    }
  }
  return undefined;
}

describe('cron calendar search', () => {
  it('returns the exact first minute for generated lists, ranges, steps, and day OR rules', () => {
    forall('cron-first-occurrence', (rng) => ({
      from: Date.UTC(2026, 0, 4, rng.int(0, 23), rng.int(0, 59), rng.int(0, 59)),
      zone: rng.pick(['UTC', 'Asia/Shanghai', 'Pacific/Chatham', 'America/New_York']),
      step: rng.int(1, 21),
      extraMinute: rng.int(0, 59),
      firstHour: rng.int(0, 11),
      lastHour: rng.int(12, 23),
      dom: rng.int(3, 5),
      sunday: rng.pick(['0', '7', '7-7', '1-7/6', '0-7/3']),
    }), ({ from, zone, step, extraMinute, firstHour, lastHour, dom, sunday }) => {
      const cron = `*/${step},${extraMinute} ${firstHour}-${lastHour} ${dom} 1 ${sunday}`;
      const weekdays = sunday === '1-7/6' ? ['Mon', 'Sun'] : sunday === '0-7/3' ? ['Sun', 'Wed', 'Sat'] : ['Sun'];
      const expected = oracle(zone, from, from + 3 * day, (m, h, d, month, weekday) =>
        (m % step === 0 || m === extraMinute) && h >= firstHour && h <= lastHour &&
        month === 1 && (d === dom || weekdays.includes(weekday)));
      if (expected !== undefined) {
        expect(nextCronRunAt(cron, from, zone)).toBe(expected);
        expect(matchCron(cron, expected, zone)).toBe(true);
        expect(nextCronRunAt(normalizeCron(cron), from, zone)).toBe(expected);
      } else {
        const found = nextCronRunAt(cron, from, zone);
        expect(found === undefined || found > from + 3 * day).toBe(true);
      }
    }, { runs: 40 });
  });

  it.each([
    ['Pacific/Chatham', '2026-09-26T14:00:00Z'],
    ['America/New_York', '2026-11-01T06:00:00Z'],
    ['Australia/Lord_Howe', '2026-04-04T15:00:00Z'],
    ['Pacific/Apia', '2011-12-30T10:00:00Z'],
    ['Africa/Monrovia', '1972-01-07T00:44:30Z'],
  ])('agrees with a minute oracle around the transition in %s', (zone, transition) => {
    const at = Date.parse(transition);
    forall('cron-offset-change', (rng) => ({
      from: at + rng.int(-90, 20) * minute + rng.int(0, 59_999),
      target: at + rng.int(0, 95) * minute,
    }), ({ from, target }) => {
      const [hour, mins] = new Intl.DateTimeFormat('en-GB', {
        timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).format(target).split(':').map(Number);
      const expected = oracle(zone, from, from + 2 * day, (m, h) => h === hour && m === mins);
      expect(expected).toBeDefined();
      expect(nextCronRunAt(`${mins} ${hour} * * *`, from, zone)).toBe(expected);
    }, { runs: 16 });
  });

  it('finds the first valid minute after a gap and both UTC minutes in a fold', () => {
    const spring = Date.parse('2026-09-26T13:44:00Z');
    expect(nextCronRunAt('45 3 * * *', spring, 'Pacific/Chatham')).toBe(spring + 16 * minute);

    const first = Date.parse('2026-11-01T05:30:00Z');
    expect(nextCronRunAt('30 1 * * *', first - minute, 'America/New_York')).toBe(first);
    expect(nextCronRunAt('30 1 * * *', first, 'America/New_York')).toBe(first + 60 * minute);
  });

  it('continues leap schedules across ordinary years and skipped leap centuries', () => {
    forall('cron-leap-date', (rng) => ({
      year: rng.pick([1996, 2000, 2024, 2028, 2096, 2104, 2296, 2400]),
      hour: rng.int(0, 23),
      mins: rng.int(0, 59),
    }), ({ year, hour, mins }) => {
      const cron = `${mins} ${hour} 29 2 *`;
      const run = Date.UTC(year, 1, 29, hour, mins);
      const nextYear = year === 2096 || year === 2296 ? year + 8 : year + 4;
      expect(nextCronRunAt(cron, run - 366 * day, 'UTC')).toBe(run);
      expect(nextCronRunAt(cron, run - 1, 'UTC')).toBe(run);
      expect(nextCronRunAt(cron, run, 'UTC')).toBe(Date.UTC(nextYear, 1, 29, hour, mins));
    }, { runs: 30 });
    expect(nextCronRunAt('0 0 29 2 *', Date.UTC(2100, 0, 1), 'Asia/Shanghai')).toBe(Date.UTC(2104, 1, 28, 16));
    expect(nextCronRunAt('0 0 30 2 *', Date.UTC(2026, 0, 1), 'America/New_York')).toBeUndefined();
  });

  it('rejects generated extra slash components and preserves stepped Sunday aliases', () => {
    forall('cron-field-grammar', (rng) => ({ step: rng.int(1, 60), extra: rng.int(0, 60) }), ({ step, extra }) => {
      const invalid = `*/${step}/${extra} * * * *`;
      expect(isValidCron(invalid)).toBe(false);
      expect(nextCronRunAt(invalid, Date.UTC(2026, 0, 1), 'UTC')).toBeUndefined();
      expect(normalizeCron(`0 9 * * 7/${step},7-7/${step},0/${step}`)).toBe(`0 9 * * 0/${step}`);
    });
  });
});
