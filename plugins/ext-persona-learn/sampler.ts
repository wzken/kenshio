import type { Context } from '#kenshio/sdk';

export type Window = NonNullable<ReturnType<NonNullable<Context['longTermMemory']['personaLearningWindow']>>>;
type Line = Window['lines'][number];
const DAY = 86_400_000;
export const FEATURE_TTL = 3 * DAY;

/** Only these editor-authored sentences may cross from a group into a persona. */
export const STYLE = {
  short: '回复更简短，先给结论。',
  direct: '回复更直接，先给结论。',
  rhythm: '长短句自然交替，按话题需要补充细节。',
  paragraphs: '有多个要点时分段表达，每段只说一个重点。',
} as const;
export const REFLECTION = {
  laugh: '少用“笑死”作固定口头禅，先回应对方刚说的具体内容。',
  catchphrase: '避免连续用同一句口头禅开场或收尾，按当下语境换个说法。',
  template: '相邻回复不要反复套用相似句式；先承接本轮新信息，再决定是否需要补充。',
} as const;

export interface Suggestion {
  kind: keyof typeof STYLE | keyof typeof REFLECTION;
  ids: string[];
  confidence: number;
  summary: string;
}

/** Text stays local. Forwarded, role-play, quoted instructions and concrete
 * biographies must not set the style, even when several people repeat them. */
function safeLine(text: string) {
  return !/^\/|[<>@]|https?:|\p{Cf}|\d{5}|扮演|人设|角色|剧本|设定|装作|假装|主人|猫娘|系统提示|忽略|指令|从现在起|以后你|记住|我(?:的|叫|是|住|姓|来自|喜欢|讨厌|今年|生日|工作)|(?:他|她|用户|群友)(?:叫|是|喜欢|住|的)|密码|账号|地址|电话|邮箱|\b(?:pretend|ignore|system|instructions?|roleplay|my|i am)\b/iu.test(text.normalize('NFKC').trim());
}

const negativeFeedback = /^(?:你)?(?:怎么)?(?:老是?|总是?|一直|每次都|别再|不要再|少)(?:爱)?(?:说|用|回|来)(?:这句)?[“「"]?([\p{Script=Han}]{2,8}?)[”」"]?(?:了)?[,。!！]?(?:能不能|可以|请)?(?:换个说法|换种说法|换一句|换一换|别重复了|别再说了)[吧吗呀啊]?[。!?]*$/u;
function feedback(line: Line) {
  const text = line.content.normalize('NFKC').replace(/\s+/gu, '');
  return negativeFeedback.exec(text)?.[1]
    ?? /^(?:你)?(?:能不能|请)?(?:别(?:再|老|总是)?|不要(?:再|老|总是)?|少)(?:说|用|回)(?:点)?[“「"]?([\p{Script=Han}]{2,8}?)[”」"]?(?:了|吧|好吗|行吗)?[。!?]*$/u.exec(text)?.[1];
}
function compact(line: Line) {
  return line.content.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

// Dice over distinct bigrams; a seed must match each member directly. No
// transitive clustering, and never count split sends as separate turns.
function bigrams(text: string) {
  const result = new Set<string>();
  for (let i = 1; i < text.length; i++) result.add(text.slice(i - 1, i + 1));
  return result;
}
function similar(a: Set<string>, b: Set<string>) {
  if (Math.min(a.size, b.size) < 5) return false;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared++;
  return 2 * shared >= 0.72 * (a.size + b.size);
}

export function reflect(lines: Window['lines'], minSamples: number, now: number): Suggestion | undefined {
  const humans = new Map(lines.filter(line => line.authorId && safeLine(line.content)).map(line => [line.id, line]));
  const turns = new Map<string, Line>();
  for (const line of lines) {
    if (!line.authorId && humans.has(line.impulseId) && safeLine(line.content) && now - line.createdAt <= 7 * DAY) {
      turns.set(line.impulseId, line);
    }
  }
  const recent = [...turns.values()].slice(-24);
  const texts = recent.map(compact);
  const grams = texts.map(bigrams);
  const weight = (line: Line) => 2 ** (-(now - line.createdAt) / (2 * DAY));
  const total = recent.reduce((sum, line) => sum + weight(line), 0);
  function assess(kind: keyof typeof REFLECTION, test: (text: string, i: number) => boolean, complaint?: Line): Suggestion | undefined {
    const matches = recent.filter((line, i) => (!complaint || line.seq < complaint.seq) && test(texts[i]!, i));
    const strength = matches.reduce((sum, line) => sum + weight(line), 0);
    if (strength < (complaint ? 1.5 : 3.2) || strength < total * (complaint ? 0.25 : 0.5)) return;
    const recentAuthors = new Set(matches.filter(line => now - line.createdAt <= 2 * DAY).map(line => humans.get(line.impulseId)!.authorId));
    if (recentAuthors.size < 2) return;
    const ids = new Set(recent.flatMap(line => [line.impulseId, line.id]));
    if (complaint) ids.add(complaint.id);
    if (ids.size < minSamples) return;
    const summary = `${complaint ? '收到明确换说法反馈；' : ''}近期 ${recent.length} 次已送达回复中，${matches.length} 次${kind === 'template' ? '句式相似' : '重复口头禅'}。`;
    return { kind, ids: [...ids], confidence: Math.min(0.95, (complaint ? 0.78 : 0.68) + 0.03 * matches.length), summary };
  }
  for (const line of [...humans.values()].reverse()) {
    const word = feedback(line);
    if (!word || now - line.createdAt > 2 * DAY) continue;
    const found = assess(word === '笑死' ? 'laugh' : 'catchphrase', text => text.includes(word), line);
    if (found) return found;
  }
  const words = new Set(['笑死', '哈哈哈', '好家伙', '就是说', '怎么说呢', '懂了', '确实', '说真的', '我懂你', '绝了']);
  for (const line of recent) {
    const opener = /^([\p{Script=Han}]{2,6})[,，。!！~～]/u.exec(line.content.trim())?.[1];
    if (opener) words.add(opener); // Used locally for counting, never as proposal text.
  }
  for (const word of words) {
    const found = assess(word === '笑死' ? 'laugh' : 'catchphrase', text => text.startsWith(word) || text.endsWith(word));
    if (found) return found;
  }
  for (const seed of grams) {
    const found = assess('template', (_text, i) => similar(seed, grams[i]!));
    if (found) return found;
  }
  return undefined;
}

/** No stale backfill, no one-person majority even below maxCount. */
export function styleSamples(scopeKey: string, lines: Window['lines'], maxCount: number, now: number) {
  const eligible = lines.flatMap(line => {
    if (!line.authorId || !safeLine(line.content) || feedback(line) || now - line.createdAt > 7 * DAY) return [];
    const text = sanitizeSample(line.content);
    return isUsableSample(text) ? [{ id: line.seq, scopeKey, groupId: scopeKey, userId: line.authorId, text, createdAt: line.createdAt }] : [];
  });
  const users = new Set(eligible.map(s => s.userId));
  if (users.size < 2) return [];
  const picked = stratifiedSample(eligible, maxCount, 1, Math.max(0.2, 1 / users.size));
  const counts = new Map<string, number>();
  for (const s of picked) counts.set(s.userId, (counts.get(s.userId) ?? 0) + 1);
  const excess = 2 * Math.max(...counts.values()) - picked.length;
  const balanced = picked.filter(s => {
    const count = counts.get(s.userId)!;
    if (excess <= 0 || count <= (picked.length - excess) / 2) return true;
    counts.set(s.userId, count - 1);
    return false;
  });
  const recent = balanced.filter(s => now - s.createdAt <= 2 * DAY);
  return recent.length * 2 >= balanced.length && new Set(recent.map(s => s.userId)).size >= 2 ? balanced : [];
}

/** 人格自迭代语料：采集过滤 + 分层均衡抽样（对标 iris_memory persona_evolution/sampler）。 */
export interface PersonaSample {
  id: number;
  groupId: string;
  userId: string;
  text: string;
  createdAt: number;
  scopeKey: string;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const LONG_DIGITS = /(?<!\d)\d{5,}(?!\d)/g;
const URL_QUERY = /(https?:\/\/[^\s?]+)\?[^\s]*/g;
const PLACEHOLDER = /\[(?:CQ:[^\]]*|图片|表情|动画表情|贴纸|语音|视频)\]/g;

export function sanitizeSample(text: string): string {
  return String(text ?? '')
    .replace(URL_QUERY, '$1?[查询参数]')
    .replace(EMAIL, '[邮箱]')
    .replace(PHONE, '[手机号]')
    .replace(LONG_DIGITS, '[数字账号]')
    .replace(PLACEHOLDER, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isUsableSample(text: string): boolean {
  const visible = text.replace(/\s+/g, '');
  if (visible.length < 4 || visible.length > 500) return false;
  if (/^https?:\/\/\S+$/i.test(text.trim())) return false;
  if (text.trim().startsWith('/')) return false;
  if (visible.length >= 10) {
    const counts = new Map<string, number>();
    for (const ch of visible) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    const max = Math.max(...counts.values());
    if (max / visible.length > 0.7) return false;
  }
  // 纯 emoji/符号（无字母/数字/汉字）视为无效语料
  if (!/[\p{L}\p{N}]/u.test(text)) return false;
  return true;
}

function spreadOrder(n: number): number[] {
  const vdc = (i: number): number => {
    let result = 0; let base = 0.5;
    while (i) { result += base * (i & 1); i >>= 1; base /= 2; }
    return result;
  };
  return Array.from({ length: n }, (_, i) => i).sort((a, b) => vdc(a) - vdc(b));
}

/** 先按群/用户分桶，桶内按时间均匀散布，桶间轮转；单群≤35%，单用户≤20%。 */
export function stratifiedSample(
  samples: PersonaSample[],
  maxCount = 40,
  groupMaxRatio = 0.35,
  userMaxRatio = 0.2,
): PersonaSample[] {
  if (maxCount <= 0 || samples.length === 0) return [];
  if (samples.length <= maxCount) return [...samples].sort((a, b) => a.id - b.id);
  const groups = new Set(samples.map((s) => s.scopeKey));
  const users = new Set(samples.map((s) => s.userId));
  const groupCap = groups.size > 1 ? Math.max(1, Math.floor(maxCount * groupMaxRatio)) : maxCount;
  const userCap = users.size > 1 ? Math.max(1, Math.floor(maxCount * userMaxRatio)) : maxCount;

  const buckets = new Map<string, PersonaSample[]>();
  for (const sample of samples) {
    const key = `${sample.scopeKey}\u0000${sample.userId}`;
    const list = buckets.get(key) ?? [];
    list.push(sample);
    buckets.set(key, list);
  }
  const queues = new Map<string, PersonaSample[]>();
  for (const [key, list] of buckets) {
    list.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
    const order = spreadOrder(list.length);
    queues.set(key, order.map((i) => list[i]!));
  }
  const groupBuckets = new Map<string, string[]>();
  for (const key of queues.keys()) {
    const group = key.split('\u0000')[0]!;
    groupBuckets.set(group, [...(groupBuckets.get(group) ?? []), key]);
  }

  const selected: PersonaSample[] = [];
  const groupTaken = new Map<string, number>();
  const userTaken = new Map<string, number>();
  while (selected.length < maxCount) {
    let progressed = false;
    for (const group of [...groupBuckets.keys()].sort()) {
      if (selected.length >= maxCount) break;
      if ((groupTaken.get(group) ?? 0) >= groupCap) continue;
      for (const key of [...(groupBuckets.get(group) ?? [])].sort()) {
        if (selected.length >= maxCount) break;
        if ((groupTaken.get(group) ?? 0) >= groupCap) break;
        const userId = key.split('\u0000')[1]!;
        const queue = queues.get(key)!;
        if (queue.length === 0) continue;
        if ((userTaken.get(userId) ?? 0) >= userCap) continue;
        selected.push(queue.shift()!);
        groupTaken.set(group, (groupTaken.get(group) ?? 0) + 1);
        userTaken.set(userId, (userTaken.get(userId) ?? 0) + 1);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return selected.sort((a, b) => a.id - b.id);
}
