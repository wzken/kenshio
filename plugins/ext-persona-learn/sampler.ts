/** 人格自迭代语料：采集过滤 + 分层均衡抽样（对标 iris_memory persona_evolution/sampler）。 */
export interface PersonaSample {
  id: number;
  groupId: string;
  userId: string;
  text: string;
  createdAt: number;
  /** 学习作用域（qq:group:... / web:group:...）；旧样本缺省时按 qq 群推导。 */
  scopeKey?: string;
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
  const groups = new Set(samples.map((s) => s.groupId));
  const users = new Set(samples.map((s) => s.userId));
  const groupCap = groups.size > 1 ? Math.max(1, Math.floor(maxCount * groupMaxRatio)) : maxCount;
  const userCap = users.size > 1 ? Math.max(1, Math.floor(maxCount * userMaxRatio)) : maxCount;

  const buckets = new Map<string, PersonaSample[]>();
  for (const sample of samples) {
    const key = `${sample.groupId}\u0000${sample.userId}`;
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
