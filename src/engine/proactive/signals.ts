import type { Database } from 'better-sqlite3';
import { learnableAtomSql } from '../../ledger/learning-policy.ts';
import { memoryConsentSnapshot, memoryConsentSql, modelUseSql } from '../../ledger/memory-consent.ts';
import type {
  AtomRecord,
  LlmService,
  PersonaContext,
  PrivacyViewer,
  PrivacyWall,
  ProactiveConfig,
  ProactiveMotive,
  RecallService,
  ScopeKey,
} from '../../contracts.ts';

export interface ProactiveSignalHit {
  motive: ProactiveMotive;
  score: number;
  hint?: string;
}

export interface ProactiveSignalReport {
  signals: readonly ProactiveSignalHit[];
  motive?: ProactiveMotive;
  totalScore: number;
  signalHint: string;
  hasSignal: boolean;
  lastHumanAt?: number;
  lastBotAt?: number;
  pauseSec: number | null;
  latestHumanText: string;
  unansweredQuestion: boolean;
}

type ProactiveEmbedder = Pick<LlmService, 'embed'> & {
  embedProfile?: LlmService['embedProfile'];
};

export interface ProactiveSignalsOptions {
  personaContext?: PersonaContext;
  db: Database;
  privacy: PrivacyWall;
  recall?: Pick<RecallService, 'recall'>;
  llm?: ProactiveEmbedder;
  config: ProactiveConfig;
  scopeKey: ScopeKey;
  viewer: PrivacyViewer;
  now: number;
}

interface HumanRow {
  seq: number;
  id: string;
  kind: string;
  scope_key: string;
  persona_id: string | null;
  visibility: string;
  content: string;
  subject_key: string | null;
  anchors: string;
  meta: string;
  is_active: number;
  created_at: number;
}

const INTEREST_CACHE_LIMIT = 128;
const interestVectorCache = new WeakMap<object, Map<string, Float32Array>>();
const MOTIVE_PRIORITY: Readonly<Record<ProactiveMotive, number>> = {
  unanswered_question: 0,
  follow_up: 1,
  memory_surprise: 2,
  interest: 3,
  icebreak: 4,
};

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function looksLikeQuestion(text: string): boolean {
  const value = text.trim();
  if (!value) return false;
  return /[?？]\s*$/.test(value)
    || /(?:吗|呢|么|嘛|如何|怎么|多少|哪[儿里]?)\s*[?？]?\s*$/.test(value);
}

function atomRecordOf(row: HumanRow): AtomRecord {
  return {
    seq: Number(row.seq),
    id: row.id,
    kind: row.kind as AtomRecord['kind'],
    scopeKey: row.scope_key as ScopeKey,
    ...(row.persona_id ? { personaId: row.persona_id } : {}),
    visibility: row.visibility as AtomRecord['visibility'],
    content: row.content,
    anchors: String(row.anchors ?? '').split(/\s+/).filter(Boolean),
    meta: parseObject(row.meta),
    isActive: Number(row.is_active) === 1,
    createdAt: Number(row.created_at),
  };
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function vectorOf(value: unknown): Float32Array | undefined {
  return value instanceof Float32Array && value.length > 0 ? value : undefined;
}

function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let index = 0; index < a.length; index += 1) {
    const av = a[index] ?? 0;
    const bv = b[index] ?? 0;
    dot += av * bv;
    aa += av * av;
    bb += bv * bv;
  }
  if (aa === 0 || bb === 0) return 0;
  return dot / Math.sqrt(aa * bb);
}

function cachedVectors(embed: ProactiveEmbedder): Map<string, Float32Array> {
  const key = embed as unknown as object;
  let cache = interestVectorCache.get(key);
  if (!cache) {
    cache = new Map();
    interestVectorCache.set(key, cache);
  }
  return cache;
}

function rememberVector(cache: Map<string, Float32Array>, key: string, vector: Float32Array): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, vector);
  while (cache.size > INTEREST_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function matchInterestByVector(
  options: ProactiveSignalsOptions,
  recentText: string,
  topics: readonly string[],
): Promise<{ topic: string; similarity: number } | undefined> {
  const embed = options.llm;
  if (!embed || !recentText.trim() || topics.length === 0) return undefined;
  try {
    const profileId = embed.embedProfile?.('text')?.id ?? 'default';
    const cache = cachedVectors(embed);
    const missing = topics.filter((topic) => !cache.has(`${profileId}\u0000${topic}`));
    if (missing.length > 0) {
      const result = await embed.embed({
        texts: [...missing, recentText],
        kind: 'query',
      });
      if (result.vectors.length !== missing.length + 1) return undefined;
      missing.forEach((topic, index) => {
        const vector = vectorOf(result.vectors[index]);
        if (vector) rememberVector(cache, `${profileId}\u0000${topic}`, vector);
      });
      const recentVector = vectorOf(result.vectors[missing.length]);
      if (!recentVector) return undefined;
      let best: { topic: string; similarity: number } | undefined;
      for (const topic of topics) {
        const vector = cache.get(`${profileId}\u0000${topic}`);
        if (!vector) continue;
        const similarity = cosine(recentVector, vector);
        if (!best || similarity > best.similarity) best = { topic, similarity };
      }
      return best;
    }
    const result = await embed.embed({ texts: [recentText], kind: 'query' });
    const recentVector = vectorOf(result.vectors[0]);
    if (!recentVector) return undefined;
    let best: { topic: string; similarity: number } | undefined;
    for (const topic of topics) {
      const vector = cache.get(`${profileId}\u0000${topic}`);
      if (!vector) continue;
      const similarity = cosine(recentVector, vector);
      if (!best || similarity > best.similarity) best = { topic, similarity };
    }
    return best;
  } catch {
    return undefined;
  }
}

function primarySignal(signals: readonly ProactiveSignalHit[]): ProactiveSignalHit | undefined {
  return [...signals].sort((left, right) =>
    right.score - left.score || MOTIVE_PRIORITY[left.motive] - MOTIVE_PRIORITY[right.motive],
  )[0];
}

/**
 * 0-Token 信号优先：未答提问来自本地词法，Follow-Up/破冰来自沉默时长；
 * Memory-Surprise 只通过当前 scope 的 PrivacyViewer 调用 RecallService。
 */
export async function evaluateProactiveSignals(
  options: ProactiveSignalsOptions,
): Promise<ProactiveSignalReport> {
  const clause = options.privacy.clause(options.viewer, 'a', { personaContext: options.personaContext });
  const consent = memoryConsentSnapshot(options.db, options.scopeKey);
  const eligible = options.viewer.chatType === 'private' ? learnableAtomSql('a') : modelUseSql('a');
  const dedupLimit = Math.max(3, options.config.memorySurprise?.dedupRecentMessages ?? 12);
  // A private control request can still delay follow-ups. It can never seed a model
  // query, nor may we silently fall back to the previous human message as a trigger.
  const rows = options.db
    .prepare<unknown[], { created_at: number; content: string | null }>(
      `SELECT a.created_at, CASE WHEN ${eligible} THEN a.content END AS content
       FROM atoms a
       WHERE a.kind = 'utterance' AND a.author_id IS NOT NULL AND a.is_active = 1
         AND a.scope_key = ? AND ${clause.sql}
       ORDER BY a.created_at DESC, a.seq DESC LIMIT ?`,
    )
    .all(options.scopeKey, ...clause.params, dedupLimit);
  const latest = rows[0];
  const recent = rows.filter(row => row.content !== null && !consent.restricted(row.content));
  const lastBot = options.db
    .prepare(
      `SELECT MAX(a.created_at) AS at FROM atoms a
       WHERE a.kind = 'utterance' AND a.author_id IS NULL AND a.is_active = 1
         AND a.scope_key = ? AND ${clause.sql}`,
    )
    .get(options.scopeKey, ...clause.params) as { at: number | null } | undefined;

  const lastHumanAt = latest ? Number(latest.created_at) : undefined;
  const lastBotAt = lastBot?.at === null || lastBot?.at === undefined ? undefined : Number(lastBot.at);
  const pauseSec = lastHumanAt === undefined
    ? null
    : Math.max(0, Math.floor((options.now - lastHumanAt) / 1_000));
  if (latest && latest !== recent[0]) {
    return { signals: [], totalScore: 0, signalHint: '', hasSignal: false, pauseSec,
      lastHumanAt, lastBotAt, latestHumanText: '', unansweredQuestion: false };
  }
  const latestHumanText = latest?.content ?? '';
  const recentText = recent.map((row) => row.content).join('\n').slice(0, 2_000);
  const recentDedupText = recent.map((row) => row.content).join('\n').slice(0, 4_000);
  const signals: ProactiveSignalHit[] = [];

  const unansweredConfig = options.config.unansweredQuestion;
  const unansweredQuestion = unansweredConfig?.enabled === true
    && looksLikeQuestion(latestHumanText)
    && lastHumanAt !== undefined
    && (lastBotAt === undefined || lastHumanAt > lastBotAt)
    && pauseSec !== null
    && pauseSec >= (unansweredConfig.minSilenceSec ?? 90);
  if (unansweredQuestion) {
    signals.push({
      motive: 'unanswered_question',
      score: unansweredConfig?.boost ?? 0.4,
      hint: `未回答的问题：${latestHumanText.slice(0, 120)}`,
    });
  }

  const followUp = options.config.followUp;
  if (
    followUp?.enabled === true &&
    pauseSec !== null &&
    pauseSec >= (followUp.minSilenceMinutes ?? 20) * 60
  ) {
    signals.push({
      motive: 'follow_up',
      score: 0.4,
      hint: `已安静 ${Math.round(pauseSec / 60)} 分钟，可以自然接回之前的话题`,
    });
  }

  const memory = options.config.memorySurprise;
  if (memory?.enabled === true && options.recall && recentText.trim()) {
    try {
      const recalled = options.recall.recall({
        scopeKey: options.scopeKey,
        viewer: options.viewer,
        personaContext: options.personaContext,
        text: recent
          .slice(0, 3)
          .map((row) => row.content)
          .join(' ')
          .slice(0, 300),
        limit: 4,
      });
      const ids = recalled.hits.map((hit) => hit.atomId);
      if (ids.length > 0) {
        const placeholders = ids.map(() => '?').join(',');
        const hits = options.db
          .prepare(
            `SELECT a.seq, a.id, a.kind, a.scope_key, a.persona_id, a.visibility, a.content, a.subject_key,
                    a.anchors, a.meta, a.is_active, a.created_at
             FROM atoms a WHERE a.id IN (${placeholders}) AND ${clause.sql} AND ${learnableAtomSql('a')}
              AND ${memoryConsentSql('a', 'viewer')} AND a.is_active=1 AND (a.expires_at IS NULL OR a.expires_at>?)`,
          )
          .all(...ids, ...clause.params, options.scopeKey, options.now) as HumanRow[];
        const byId = new Map(hits.filter(row => !consent.restricted(row.content)).map((row) => [row.id, row]));
        for (const hit of recalled.hits) {
          const row = byId.get(hit.atomId);
          if (!row) continue;
          if (row.kind !== 'claim' && row.kind !== 'core_block') continue;
          if (!options.privacy.canRead(options.viewer, atomRecordOf(row), { personaContext: options.personaContext })) continue;
          const meta = parseObject(row.meta);
          if (meta.openLoop != null) continue;
          const score = clamp01(Number(meta.confidence ?? hit.score));
          if (score < (memory.minRecallScore ?? 0.55)) continue;
          const subject = String(row.subject_key ?? '').trim();
          const snippet = row.content.slice(0, 48);
          if (
            (subject && recentDedupText.toLowerCase().includes(subject.toLowerCase())) ||
            (snippet && recentDedupText.toLowerCase().includes(snippet.toLowerCase()))
          ) {
            continue;
          }
          signals.push({
            motive: 'memory_surprise',
            score: memory.boost ?? 0.35,
            hint: `记忆增量：${row.content.slice(0, 120)}`,
          });
          break;
        }
      }
    } catch {
      // 召回失败不阻断其它本地信号。
    }
  }

  const interest = options.config.interest;
  const topics = interest?.topics.filter(topic => !consent.restricted(topic)) ?? [];
  if (interest?.enabled === true && topics.length > 0) {
    const matchedTopic = topics.find((topic) =>
      recentText.toLowerCase().includes(topic.toLowerCase()),
    );
    if (matchedTopic) {
      signals.push({
        motive: 'interest',
        score: interest.boost ?? 0.35,
        hint: `兴趣话题：${matchedTopic}`,
      });
    } else if ((interest.matcher ?? 'auto') === 'auto') {
      const vectorMatch = await matchInterestByVector(options, recentText, topics);
      if (vectorMatch && vectorMatch.similarity >= (interest.threshold ?? 0.58)) {
        signals.push({
          motive: 'interest',
          score: interest.boost ?? 0.35,
          hint: `兴趣话题：${vectorMatch.topic}`,
        });
      }
    }
  }

  const icebreak = options.config.icebreak;
  if (
    icebreak?.enabled === true &&
    pauseSec !== null &&
    pauseSec >= (icebreak.minSilenceMinutes ?? 180) * 60
  ) {
    signals.push({
      motive: 'icebreak',
      score: icebreak.boost ?? 0.35,
      hint: `冷场 ${Math.round(pauseSec / 60)} 分钟，可以轻轻破冰`,
    });
  }

  const primary = primarySignal(signals);
  const signalHint = signals
    .flatMap((signal) => signal.hint ? [signal.hint] : [])
    .join('；')
    .slice(0, 500);
  return {
    signals,
    ...(primary ? { motive: primary.motive } : {}),
    totalScore: clamp01(signals.reduce((sum, signal) => sum + signal.score, 0)),
    signalHint,
    hasSignal: signals.length > 0,
    ...(lastHumanAt !== undefined ? { lastHumanAt } : {}),
    ...(lastBotAt !== undefined ? { lastBotAt } : {}),
    pauseSec,
    latestHumanText,
    unansweredQuestion,
  };
}
