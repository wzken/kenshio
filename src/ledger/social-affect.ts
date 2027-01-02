import type { SocialSignals } from '../shared/social.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Only the scoped, authorized projection in social-history may supply these rows. */
export interface SocialLine {
  id: string;
  at: number;
  sender: string | null;
  text: string;
  impulse: string;
  addressed: number | null;
  message: string | null;
  replyTo: string | null;
  feedback: string | null;
  tier: string | null;
  deliveredAt: number | null;
  question: number;
}

const positive = /^(?:哈{2,}|笑死(?:我了)?|好梗|绝了|有意思|接得好|太好笑了|[😂🤣👍]+)$/u;
const hush = /^(?:闭嘴|别吵|别插嘴|别说话|好吵|安静点|别接梗|别开玩笑|不要插话|别再说了)$/u;
const unwelcome = /^(?:(?:这(?:个梗|个玩笑|句话)?)?(?:一点[也都]?|真(?:的)?|有点)?(?:不好笑|没意思|不合适|过分了?|太尴尬了|适可而止|别刷屏|别复读|别再发了)|我不太?喜欢(?:这样|这个梗|这个玩笑))$/u;
const playful = /哈{2}|笑死|笑喷|绷不住|离谱|逆天|好耶|玩梗|接梗|斗图|吃瓜|捂脸|[🤣😂]/u;

// Full, first-person statements only. Later explicit recovery clears the cue;
// don't infer how someone feels from third-person stories, silence or a quote.
function selfReport(text: string): 'gentle' | 'bright' | 'clear' | undefined {
  const statement = /^(?:我(?:现在|今天|这会儿)?|(?:现在|今天|这会儿)我)(.+)$/u.exec(text)?.[1];
  if (!statement) return;
  if (/^(?:感觉|心情)?(?:有点|有些|好|很|特别|太|真)?(?:累|难过|紧张|难受|伤心|烦|心烦|不开心|委屈|低落|焦虑|疲惫|压力很大|心情不太?好)(?:了|啊|呀)?$/u.test(statement)) return 'gentle';
  if (/^(?:真的|好|很|挺|有点|特别|太|真)?(?:开心|高兴|心情很好|心情不错|兴奋)(?:了|啊|呀|的)?$/u.test(statement)) return 'bright';
  if (/^(?:已经)?(?:没事了|好多了|好些了|缓过来了|不累了|不难过了|心情好点了|没那么紧张了)$/u.test(statement)) return 'clear';
}

/** Discrete ages keep repeated validation of a live scene stable. Neither the
 * account nor the triggering text leaves this read-only, single-turn projection. */
export function socialAffect(rows: readonly SocialLine[], senderId: string, now: number, text: string, question = false): SocialSignals {
  const humans = new Map<string, SocialLine>();
  const delivered = new Map<string, SocialLine | null>();
  const welcomed = new Map<string, number>();
  const interactions = new Set<string>();
  let earliest = now, latest = 0, stopped = Infinity, discouraged = Infinity;
  let reportAt = -1;
  const signals: SocialSignals = {};
  for (const row of rows) {
    const age = now - row.at;
    const sinceDelivery = row.deliveredAt === null ? Infinity : now - row.deliveredAt;
    if (row.sender) {
      humans.set(row.id, row);
      // Native reactions have a success receipt but no assistant utterance.
      if (row.tier === 'react' && sinceDelivery < 5 * MINUTE) signals.rest = 'media';
      if (row.question) continue;
      if (row.sender === senderId && !row.replyTo && age < 45 * MINUTE && row.at >= reportAt) {
        const cue = selfReport(row.text);
        if (cue) {
          reportAt = row.at;
          if (cue === 'clear' || (cue === 'bright' && age >= 15 * MINUTE)) delete signals.toneCue;
          else signals.toneCue = age < 15 * MINUTE ? cue : 'ease';
        }
      }
      const answer = row.addressed && row.replyTo && delivered.get(row.replyTo);
      if (!answer || row.at < answer.at || row.at - answer.at > 15 * MINUTE || age >= 2 * DAY) continue;
      if (hush.test(row.text)) stopped = Math.min(stopped, age);
      if (row.sender !== senderId) continue;
      if (unwelcome.test(row.text)) discouraged = Math.min(discouraged, age);
      if (positive.test(row.text) && !welcomed.has(answer.impulse)) welcomed.set(answer.impulse, age);
      continue;
    }
    const source = humans.get(row.impulse);
    if (!source || source.at > row.at) continue;
    if (row.feedback === 'hushed' && age < 2 * DAY) stopped = Math.min(stopped, age);
    if (row.message) delivered.set(row.message, delivered.has(row.message) ? null : row);
    if (row.tier === 'meme' && sinceDelivery < 5 * MINUTE) signals.rest = 'media';
    if (row.tier === 'short_text' && !source.addressed && signals.rest !== 'media'
      && (row.text === source.text || playful.test(source.text))
      && sinceDelivery < (source.text === text ? 30 : 10) * MINUTE) signals.rest = 'play';
    // A volunteered action never establishes a relationship.
    if (source.addressed && source.sender === senderId) {
      interactions.add(source.id);
      earliest = Math.min(earliest, source.at);
      latest = Math.max(latest, source.at);
    }
  }
  // The current sentence may still be pending. It can veto an outdated cue,
  // never create a positive history signal before settlement.
  const current = question ? undefined : selfReport(text);
  const prior = signals.toneCue === 'ease' ? 'gentle' : signals.toneCue;
  if (current && current !== prior) delete signals.toneCue;
  if (interactions.size >= 3 && latest - earliest >= DAY) {
    if (now - latest < 7 * DAY) signals.familiar = true;
    else if (now - latest < 14 * DAY) signals.distant = true;
  }
  // A group hush is only a veto. Generic 'replied', 'sent' and 'ignored' are
  // not personal evidence. Require distinct direct replies and cap the boost.
  if (stopped < 2 * DAY) signals.adjustment = stopped < 3 * HOUR ? -0.25 : stopped < 12 * HOUR ? -0.2 : -0.16;
  else if (discouraged < 2 * DAY) signals.adjustment = discouraged < 3 * HOUR ? -0.2 : discouraged < 12 * HOUR ? -0.12 : -0.06;
  else if (welcomed.size >= 2) {
    const doses = [...welcomed.values()].sort((a, b) => a - b).slice(0, 3);
    signals.adjustment = doses.reduce((sum, age) => sum + (age < 3 * HOUR ? 4 : age < 12 * HOUR ? 2 : 1), 0) / 100;
  }
  return signals;
}
