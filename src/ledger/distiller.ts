import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  ChatRequest,
  DistillBudgetSnapshot,
  DistillClaimCategory,
  DistillClaimDraft,
  DistillOutput,
  DistillRelationDraft,
  DistillResult,
  DistillSupersedeDraft,
  Distiller,
  DistillerOptions,
  LlmUsage,
  PersonaContext,
  ScopeKey,
  Visibility,
} from '../contracts.ts';
import { buildFtsQuery, indexAtomFts, removeAtomFts, segmentForFts } from './indexes.ts';
import { createPrivacyWall, parseScopeKey, SAFE_SCOPE_KEY_RE } from './privacy.ts';
import { applySupersede } from './supersede.ts';
import { raceWithSignal } from '../engine/timeout.ts';

/**
 * 单一云端 Distiller：
 * - UTC 日预算持久化（distill_budget），耗尽后 fail-closed；
 * - 游标持久化（distill_cursor），只有 JSON 合法且写库成功才推进；
 * - 非法 JSON / 结构错误写 distill_backoff 指数退避；
 * - 一次产出 Claim + RELATES + SUPERSEDES（DERIVED_FROM）。
 */

const DEFAULT_DAILY_BUDGET = 200_000;
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_BACKOFF_BASE_MS = 60_000;
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;
const MIN_CLAIM_CONFIDENCE = 0.75;
const MAX_EXISTING_CLAIMS = 20;
const MAX_EXISTING_CLAIM_CHARS = 800;
const DEFAULT_UTTERANCE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_RECENT_UTTERANCES_PER_SCOPE = 200;
const DEFAULT_UTTERANCE_PRUNE_BATCH = 1_000;
const DISTILL_CLAIM_CATEGORIES = new Set<DistillClaimCategory>([
  'preference',
  'identity',
  'project_fact',
  'correction',
  'temporary',
]);

const DISTILL_SYSTEM_PROMPT = [
  '你是 Kenshio 的长期记忆蒸馏器。只输出严格 JSON，不要输出 Markdown 或解释。',
  '仅允许提取以下长期稳定信息及有明确结束时间的临时事实，category 必须逐条给出：',
  '- preference：偏好与习惯（例如长期口味、称呼偏好、固定作息）。',
  '- identity：身份背景与关系（例如职业、所在地、与他人的长期关系）。',
  '- project_fact：持续项目或长期目标事实（例如正在推进的项目、长期计划、稳定约定）。',
  '- correction：对既有信息的纠错与双方明确约定。',
  '- temporary：有明确结束时间且届时失效的有用事实，expiresAt 必须为绝对 Unix 毫秒时间戳；必须有本批原话证据。',
  '必须拒绝寒暄、测试词（如“1”“你好”“连接确认”）、一次性指令、临时情绪和无法长期复用的闲聊。',
  '输入每行都带有消息时间（YYYY-MM-DD）与 [用户] / [Bot] 角色标注；[Bot] 是机器人自身的发言。',
  '硬性规则：绝不从 [Bot] 自身的主动搭话、客套回复或自问自答中提取用户事实、偏好、身份或约定。',
  '硬性规则：遇到“昨天/明天/上周/下周”等相对时间，必须按该条消息的时间锚定成 YYYY-MM-DD 绝对日期后再写入事实。',
  '每条 claim 必须包含 content、subjectKey、category、confidence（0 到 1）；没有高价值信息时 claims 必须返回空数组 []。',
  '已有事实列表仅用于关联、更替或避免重复，不是新事实的证据。sourceSeqs 只能引用本次输入的消息编号。',
  '长期事实省略 expiresAt；临时事实与长期事实不得互相更替，同类临时事实仅能更替具有相同 expiresAt 的事实。',
  '每条新事实的 ref 必须唯一，格式为 new:1、new:2 等。关系端点只能是上述新事实 ref 或已有事实列表的 id。',
  '更替只能用新事实的 ref 指向已有事实列表中同 subjectKey 的活跃事实，每条新事实最多更替一条。重复事实无需再次提取。',
  '输出结构：{"claims":[{"ref":string,"content":string,"subjectKey":string,"category":"preference|identity|project_fact|correction|temporary","expiresAt":number,"confidence":number,"anchors":string[],"sourceSeqs":number[]}],',
  '"relations":[{"srcRef":string,"dstRef":string,"evidence":string}],',
  '"supersedes":[{"srcRef":string,"targetAtomId":string}]}。',
].join('\n');

const NOISE_UTTERANCE_RE = /^(?:1|你好(?:呀|啊)?|您好|hi|hello|在吗|测试(?:一下)?|test|ping|连接确认|收到|好的|ok|嗯+|哦+|哈+|谢谢|再见)[\s!！?？。.~～]*$/iu;
const ENTITY_OR_CONVENTION_RE = /\d{2,}|\d+(?:号|点|天|周|月|年|人|次|版|区|群|键)|[a-z]{2,}\d+|\d+[a-z]{2,}|[@#][^\s]+/iu;

export interface DistilledUtterancePruneOptions {
  now?: number;
  maxAgeMs?: number;
  recentLimit?: number;
  limit?: number;
  signal?: AbortSignal;
}

/**
 * 软清理已被蒸馏过的旧 utterance：
 * - 只处理 `distill_cursor` 已覆盖的原话，绝不触碰 claim / core_blocks；
 * - 按会话与人格分区计算最近 200 条和 7 天边界，超限原文置为 inactive 并移出 FTS；
 * - atoms 是 append-only，正文行保留，仅清空可重建的富化/媒体列。
 */
export function pruneDistilledUtterances(
  db: Database,
  options: DistilledUtterancePruneOptions = {},
): number {
  options.signal?.throwIfAborted();
  const now = options.now ?? Date.now();
  const cutoff = now - Math.max(0, Math.floor(options.maxAgeMs ?? DEFAULT_UTTERANCE_MAX_AGE_MS));
  const recentLimit = Math.max(
    1,
    Math.floor(options.recentLimit ?? DEFAULT_RECENT_UTTERANCES_PER_SCOPE),
  );
  const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_UTTERANCE_PRUNE_BATCH));
  const rows = db.prepare(
    `SELECT a.seq
     FROM atoms a
     WHERE a.kind = 'utterance'
       AND a.is_active = 1
       AND a.seq <= COALESCE((
         SELECT dc.last_seq FROM distill_cursor dc
         WHERE dc.scope_key = CASE
           WHEN a.persona_id IS NULL THEN a.scope_key
           ELSE json_array(a.scope_key, a.persona_id)
         END
       ), -1)
       AND (
         a.created_at < ?
         OR a.seq NOT IN (
           SELECT seq FROM (
             SELECT seq, ROW_NUMBER() OVER (
               PARTITION BY scope_key, persona_id ORDER BY seq DESC
             ) AS rn
             FROM atoms
             WHERE kind = 'utterance' AND is_active = 1
           )
           WHERE rn <= ?
         )
       )
     ORDER BY a.seq ASC
     LIMIT ?`,
  ).all(cutoff, recentLimit, limit) as Array<{ seq: number }>;
  if (rows.length === 0) return 0;

  const prune = db.prepare(
    `UPDATE atoms
     SET is_active = 0,
         enriched_text = NULL,
         media_sha256 = NULL,
         meta = json_set(
           CASE WHEN json_valid(meta) THEN meta ELSE '{}' END,
           '$.pruned', 1,
           '$.prunedAt', ?
         )
     WHERE seq = ? AND kind = 'utterance' AND is_active = 1`,
  );
  let removed = 0;
  db.transaction(() => {
    options.signal?.throwIfAborted();
    for (const row of rows) {
      if (prune.run(now, row.seq).changes === 0) continue;
      removeAtomFts(db, row.seq);
      removed += 1;
    }
  })();
  return removed;
}

interface UtteranceRow {
  seq: number;
  id: string;
  content: string;
  scope_key: string;
  visibility: Visibility;
  author_id: string | null;
  author_name: string | null;
  created_at: number;
}

interface ExistingClaim {
  id: string;
  content: string;
  subject_key: string;
  expires_at: number | null;
}

interface BackoffRow {
  attempts: number;
  next_at: number;
  last_error: string | null;
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function scopeVisibility(scopeKey: string): Visibility {
  // fail-closed：无法解析的 scopeKey 绝不能落成 `public`（那等于跨域广播）。
  const scope = parseScopeKey(scopeKey);
  if (!scope) {
    throw new Error(`Invalid scopeKey for distillation: ${String(scopeKey)}`);
  }
  return scope.chatType === 'private' ? 'private' : 'group_shared';
}

function normalizeAnchors(anchors: readonly string[] | undefined, content: string): string[] {
  const raw = anchors && anchors.length > 0 ? anchors : segmentForFts(content).split(/\s+/);
  return [...new Set(raw.map((anchor) => anchor.trim().toLowerCase()).filter(Boolean))];
}

function normalizeClaimText(content: string): string {
  return content.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function messageDate(timestamp: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(timestamp);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

const RELATIVE_DATE_RE = /([0-9]{1,4})天(前|后)|(?:上|本|这|下)(?:周|星期)([一二三四五六日天])?|前天|昨天|昨日|今天|今日|明天|后天/g;
const RELATIVE_OFFSETS: Record<string, number> = { 前天: -2, 昨天: -1, 昨日: -1, 今天: 0, 今日: 0, 明天: 1, 后天: 2 };
const WEEKDAY_OFFSETS: Record<string, number> = { 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 };

function resolveRelativeDates(content: string, date: string): string {
  return content.replace(RELATIVE_DATE_RE, (word, days: string | undefined, direction: string | undefined, weekday: string | undefined) => {
    const anchor = new Date(`${date}T00:00:00Z`);
    if (days !== undefined) {
      anchor.setUTCDate(anchor.getUTCDate() + Number(days) * (direction === '前' ? -1 : 1));
      return anchor.toISOString().slice(0, 10);
    }
    if (word.includes('周') || word.includes('星期')) {
      const weekOffset = word.startsWith('下') ? 7 : word.startsWith('上') ? -7 : 0;
      anchor.setUTCDate(anchor.getUTCDate() - (anchor.getUTCDay() + 6) % 7 + weekOffset + (WEEKDAY_OFFSETS[weekday ?? ''] ?? 0));
      const start = anchor.toISOString().slice(0, 10);
      if (weekday !== undefined) return start;
      anchor.setUTCDate(anchor.getUTCDate() + 6);
      return `${start}至${anchor.toISOString().slice(0, 10)}`;
    }
    anchor.setUTCDate(anchor.getUTCDate() + RELATIVE_OFFSETS[word]!);
    return anchor.toISOString().slice(0, 10);
  });
}

function utterancePromptLine(row: UtteranceRow, timezone: string): string {
  const role = row.author_id ? '[用户]' : '[Bot]';
  const date = messageDate(row.created_at, timezone);
  const anchored = resolveRelativeDates(row.content, date);
  return `[${row.seq}] [时间锚定：${date}] ${role} ${row.content}${anchored === row.content ? '' : ` [相对日期换算：${anchored}]`}`;
}

function isObviousNoiseText(content: string): boolean {
  const compact = content.normalize('NFKC').replace(/\s+/g, '').trim();
  if (!compact) return true;
  if (/^[\p{P}\p{S}]+$/u.test(compact)) return true;
  return NOISE_UTTERANCE_RE.test(compact);
}

function isLowValueUtterance(content: string): boolean {
  const compact = content.normalize('NFKC').replace(/\s+/g, '').trim();
  if (isObviousNoiseText(compact)) return true;
  return compact.length < 4 && !ENTITY_OR_CONVENTION_RE.test(compact);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseOutput(text: string): DistillOutput | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  const output: {
    claims: DistillClaimDraft[];
    relations: DistillRelationDraft[];
    supersedes: DistillSupersedeDraft[];
  } = { claims: [], relations: [], supersedes: [] };

  const readArray = (name: keyof DistillOutput): unknown[] | undefined => {
    const value = parsed[name];
    if (value === undefined) return [];
    if (!Array.isArray(value)) return undefined;
    return value;
  };

  const claims = readArray('claims');
  const relations = readArray('relations');
  const supersedes = readArray('supersedes');
  if (!claims || !relations || !supersedes) return undefined;

  const refs = new Set<string>();
  for (const item of claims) {
    if (!isRecord(item) || typeof item.content !== 'string' || typeof item.subjectKey !== 'string') {
      return undefined;
    }
    if (!item.content.trim() || !item.subjectKey.trim()) return undefined;
    if (typeof item.ref !== 'string' || !/^new:[1-9]\d*$/.test(item.ref) || refs.has(item.ref)) return undefined;
    refs.add(item.ref);
    const category = typeof item.category === 'string' && DISTILL_CLAIM_CATEGORIES.has(item.category as DistillClaimCategory)
      ? item.category as DistillClaimCategory
      : undefined;
    if (!category || typeof item.confidence !== 'number' || !Number.isFinite(item.confidence)) continue;
    if (category === 'temporary' && (typeof item.expiresAt !== 'number' || !Number.isSafeInteger(item.expiresAt))) continue;
    if (category !== 'temporary' && item.expiresAt != null) continue;
    const sourceSeqs = Array.isArray(item.sourceSeqs)
      ? item.sourceSeqs.filter(
          (value): value is number =>
            typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
        )
      : [];
    const confidence = Math.min(1, Math.max(0, item.confidence));
    output.claims.push({
      ref: item.ref,
      content: item.content,
      subjectKey: item.subjectKey,
      category,
      ...(category === 'temporary' && typeof item.expiresAt === 'number' ? { expiresAt: item.expiresAt } : {}),
      confidence,
      ...(Array.isArray(item.anchors)
        ? { anchors: item.anchors.filter((value): value is string => typeof value === 'string') }
        : {}),
      ...(sourceSeqs.length > 0 ? { sourceSeqs } : {}),
    });
  }

  for (const item of relations) {
    if (
      !isRecord(item) ||
      typeof item.srcRef !== 'string' ||
      typeof item.dstRef !== 'string'
    ) {
      return undefined;
    }
    output.relations.push({
      srcRef: item.srcRef,
      dstRef: item.dstRef,
      ...(typeof item.evidence === 'string' ? { evidence: item.evidence } : {}),
      ...(typeof item.weight === 'number' ? { weight: item.weight } : {}),
    });
  }

  const supersedingRefs = new Set<string>();
  for (const item of supersedes) {
    if (!isRecord(item) || typeof item.srcRef !== 'string' || typeof item.targetAtomId !== 'string') return undefined;
    if (!item.targetAtomId.trim() || supersedingRefs.has(item.srcRef)) return undefined;
    supersedingRefs.add(item.srcRef);
    output.supersedes.push({ srcRef: item.srcRef, targetAtomId: item.targetAtomId });
  }

  return output;
}

export function createDistiller(options: DistillerOptions): Distiller {
  const { db, llm } = options;
  const nowFn = options.now ?? (() => Date.now());
  const dailyBudget = Math.max(0, Math.floor(options.dailyTokenBudget ?? DEFAULT_DAILY_BUDGET));
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE));
  const backoffBase = Math.max(1, Math.floor(options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS));
  const inFlightScopes = new Set<string>();
  const privacy = createPrivacyWall(db);

  function budgetSnapshot(now: number): DistillBudgetSnapshot {
    const day = utcDay(now);
    const row = db.prepare('SELECT tokens FROM distill_budget WHERE day = ?').get(day) as
      | { tokens: number }
      | undefined;
    const spent = row?.tokens ?? 0;
    return { day, limit: dailyBudget, spent, remaining: Math.max(0, dailyBudget - spent) };
  }

  function recordUsage(now: number, usage: LlmUsage | undefined): number {
    options.signal?.throwIfAborted();
    const promptTokens =
      usage && Number.isFinite(usage.promptTokens) ? Math.max(0, Math.floor(usage.promptTokens)) : 0;
    const completionTokens =
      usage && Number.isFinite(usage.completionTokens)
        ? Math.max(0, Math.floor(usage.completionTokens))
        : 0;
    const tokens = promptTokens + completionTokens;
    if (tokens === 0) return 0;
    const day = utcDay(now);
    db.prepare(
      `INSERT INTO distill_budget (day, tokens, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET
         tokens = distill_budget.tokens + excluded.tokens,
         updated_at = excluded.updated_at`,
    ).run(day, tokens, now);
    return tokens;
  }

  function readCursor(scopeKey: string): number {
    const row = db
      .prepare('SELECT last_seq FROM distill_cursor WHERE scope_key = ?')
      .get(scopeKey) as { last_seq: number } | undefined;
    return row?.last_seq ?? 0;
  }

  function writeCursor(scopeKey: string, lastSeq: number, now: number): void {
    options.signal?.throwIfAborted();
    db.prepare(
      `INSERT INTO distill_cursor (scope_key, last_seq, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET
         last_seq = excluded.last_seq,
         updated_at = excluded.updated_at`,
    ).run(scopeKey, lastSeq, now);
  }

  function readBackoff(scopeKey: string): BackoffRow | undefined {
    return db
      .prepare('SELECT attempts, next_at, last_error FROM distill_backoff WHERE scope_key = ?')
      .get(scopeKey) as BackoffRow | undefined;
  }

  function recordBackoff(
    scopeKey: string,
    now: number,
    error: string,
  ): { attempts: number; nextAt: number } {
    options.signal?.throwIfAborted();
    const previous = readBackoff(scopeKey);
    const attempts = (previous?.attempts ?? 0) + 1;
    const exponent = Math.min(30, Math.max(0, attempts - 1));
    const delay = Math.min(MAX_BACKOFF_MS, backoffBase * 2 ** exponent);
    const nextAt = now + delay;
    db.prepare(
      `INSERT INTO distill_backoff (scope_key, attempts, next_at, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET
         attempts = excluded.attempts,
         next_at = excluded.next_at,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
    ).run(scopeKey, attempts, nextAt, error, now);
    return { attempts, nextAt };
  }

  function existingClaims(scopeKey: ScopeKey, visibility: Visibility, personaId: string | null, batch: readonly UtteranceRow[], now: number): ExistingClaim[] {
    const match = buildFtsQuery(batch.map((row) => row.content).join('\n'));
    if (!match) return [];
    const scope = parseScopeKey(scopeKey);
    if (!scope) return [];
    const clause = privacy.clause({ scopeKey, network: scope.network, chatType: scope.chatType }, 'a',
      personaId === null ? undefined : { personaContext: { personaId, memoryMode: 'persona' } });
    return db.prepare(
      `SELECT a.id, substr(a.content, 1, ?) AS content, a.subject_key, a.expires_at
       FROM fts_atoms JOIN atoms a ON a.seq = fts_atoms.rowid
       WHERE fts_atoms MATCH ? AND ${clause.sql}
         AND a.kind = 'claim' AND a.is_active = 1 AND (a.expires_at IS NULL OR a.expires_at > ?)
         AND a.scope_key = ? AND a.visibility = ? AND a.persona_id IS ?
       ORDER BY rank, a.seq DESC LIMIT ?`,
    ).all(MAX_EXISTING_CLAIM_CHARS, match, ...clause.params, now, scopeKey, visibility, personaId, MAX_EXISTING_CLAIMS) as ExistingClaim[];
  }

  function activeClaim(scopeKey: string, visibility: Visibility, personaId: string | null, id: string, now: number): boolean {
    return Boolean(db.prepare(`SELECT 1 FROM atoms WHERE id = ? AND scope_key = ? AND visibility = ?
      AND persona_id IS ? AND kind = 'claim' AND is_active = 1 AND (expires_at IS NULL OR expires_at > ?)`).get(id, scopeKey, visibility, personaId, now));
  }

  function insertRelation(
    scopeKey: string,
    visibility: Visibility,
    srcId: string,
    dstId: string,
    relation: DistillRelationDraft,
    now: number,
  ): boolean {
    if (srcId === dstId) return false;
    const weight =
      typeof relation.weight === 'number' && Number.isFinite(relation.weight) ? relation.weight : 1;
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO links (src_id, dst_id, relation, scope_key, visibility, weight, evidence, meta, created_at)
         VALUES (?, ?, 'RELATES', ?, ?, ?, ?, '{}', ?)`,
      )
      .run(
        srcId,
        dstId,
        scopeKey,
        visibility,
        weight,
        relation.evidence ?? null,
        now,
      );
    return info.changes > 0;
  }

  function insertClaim(
    scopeKey: string,
    visibility: Visibility,
    personaId: string | null,
    claim: DistillClaimDraft,
    sourceIds: readonly string[],
    now: number,
    targetAtomId?: string,
  ): string | undefined {
    if (claim.confidence < MIN_CLAIM_CONFIDENCE) return undefined;
    if (isObviousNoiseText(claim.content)) return undefined;
    const normalized = normalizeClaimText(claim.content);
    if (!normalized) return undefined;
    const existing = db
      .prepare(
        `SELECT content FROM atoms
         WHERE kind = 'claim' AND is_active = 1 AND (expires_at IS NULL OR expires_at > ?) AND expires_at IS ? AND scope_key = ? AND visibility = ? AND persona_id IS ? AND subject_key = ?`,
      )
      .all(now, claim.expiresAt ?? null, scopeKey, visibility, personaId, claim.subjectKey) as Array<{ content: string }>;
    if (existing.some((row) => normalizeClaimText(row.content) === normalized)) return undefined;

    const meta = { distilled: true, category: claim.category, confidence: claim.confidence };
    if (targetAtomId) {
      return applySupersede(db, {
        scopeKey: scopeKey as ScopeKey,
        visibility,
        ...(personaId === null ? {} : { personaId }),
        content: claim.content,
        subjectKey: claim.subjectKey,
        anchors: normalizeAnchors(claim.anchors, claim.content),
        sourceAtomIds: sourceIds,
        targetAtomId,
        createdAt: now,
        ...(claim.expiresAt !== undefined ? { expiresAt: claim.expiresAt } : {}),
        meta,
      }).claim.id;
    }
    const id = `dclaim-${randomUUID()}`;
    db.prepare(
      `INSERT INTO atoms (id, kind, scope_key, visibility, content, subject_key, anchors, meta, created_at, persona_id, expires_at)
       VALUES (?, 'claim', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      scopeKey,
      visibility,
      claim.content,
      claim.subjectKey,
      normalizeAnchors(claim.anchors, claim.content).join(' '),
      JSON.stringify(meta),
      now,
      personaId,
      claim.expiresAt ?? null,
    );
    const seq = Number(
      (db.prepare('SELECT seq FROM atoms WHERE id = ?').get(id) as { seq: number }).seq,
    );
    indexAtomFts(db, { seq, content: claim.content });
    for (const sourceId of sourceIds) {
      db.prepare(
        `INSERT OR IGNORE INTO links (src_id, dst_id, relation, scope_key, visibility, meta, created_at)
         VALUES (?, ?, 'DERIVED_FROM', ?, ?, '{}', ?)`,
      ).run(id, sourceId, scopeKey, visibility, now);
    }
    return id;
  }

  async function distillPartition(scopeKey: ScopeKey, personaId: string | null): Promise<DistillResult> {
    options.signal?.throwIfAborted();
    const partitionKey = personaId === null ? scopeKey : JSON.stringify([scopeKey, personaId]);
    const now = nowFn();
    const emptyBudget = budgetSnapshot(now);
    const base = {
      processed: 0,
      claims: 0,
      relations: 0,
      supersedes: 0,
      tokensUsed: 0,
      budget: emptyBudget,
    };
    // 入口先做 scope 合法性校验：非法 scope 一律拒绝写入并告警，绝不 fail-open 成 public。
    if (!SAFE_SCOPE_KEY_RE.test(String(scopeKey ?? ''))) {
      console.warn('[distiller] 非法 scopeKey，已拒绝蒸馏（fail-closed）', {
        scopeKey: String(scopeKey ?? ''),
      });
      return { ok: false, error: `invalid scopeKey: ${String(scopeKey ?? '')}`, ...base };
    }
    if (inFlightScopes.has(partitionKey)) {
      return { ok: false, error: `distillation already in flight: ${scopeKey}`, ...base };
    }
    inFlightScopes.add(partitionKey);
    try {
      const visibility = scopeVisibility(scopeKey);
      const cursor = readCursor(partitionKey);
      const pending = db
        .prepare(
          `SELECT seq, id, content, scope_key, visibility, author_id, author_name, created_at FROM atoms
           WHERE kind = 'utterance' AND is_active = 1
             AND scope_key = ? AND visibility = ? AND persona_id IS ? AND seq > ?
           ORDER BY seq ASC LIMIT ?`,
        )
        .all(scopeKey, visibility, personaId, cursor, batchSize) as UtteranceRow[];
      if (pending.length === 0) {
        return { ok: true, skipped: 'empty', ...base };
      }
      const lastSeq = pending[pending.length - 1]!.seq;
      const meaningful = pending.filter((row) => !isLowValueUtterance(row.content));
      if (meaningful.length === 0) {
        writeCursor(partitionKey, lastSeq, now);
        return {
          ok: true,
          skipped: 'empty',
          cursor: lastSeq,
          ...base,
          processed: pending.length,
        };
      }

      const backoff = readBackoff(partitionKey);
      if (backoff && backoff.next_at > now) {
        return {
          ok: false,
          skipped: 'backoff',
          retryAt: backoff.next_at,
          ...base,
        };
      }
      if (emptyBudget.spent >= emptyBudget.limit) {
        return { ok: false, skipped: 'budget', ...base };
      }

      const timezone = (typeof options.timezone === 'function' ? options.timezone() : options.timezone)?.trim() || 'Asia/Shanghai';
      const candidates = existingClaims(scopeKey, visibility, personaId, meaningful, now);
      const request: ChatRequest = {
        task: 'distill',
        priority: 'background',
        sessionId: `distill:${partitionKey}`,
        messages: [
          {
            role: 'system',
            content: DISTILL_SYSTEM_PROMPT,
          },
          {
            role: 'user',
            content: [meaningful.map((row) => utterancePromptLine(row, timezone)).join('\n'), ...(candidates.length > 0 ? [
              '已有相关活跃事实：',
              ...candidates.map(({ id, content, subject_key, expires_at }) => JSON.stringify({ id, subjectKey: subject_key, content, expiresAt: expires_at })),
            ] : [])].join('\n'),
          },
        ],
        ...(options.model ? { model: options.model } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      };

      let responseText: string;
      let usage: LlmUsage | undefined;
      try {
        const response = await raceWithSignal(llm.chat(request), options.signal);
        options.signal?.throwIfAborted();
        responseText = response.text;
        usage = response.usage;
      } catch (err) {
        options.signal?.throwIfAborted();
        const error = err instanceof Error ? err.message : String(err);
        const backoffState = recordBackoff(partitionKey, now, error);
        return {
          ok: false,
          error,
          retryAt: backoffState.nextAt,
          ...base,
          budget: budgetSnapshot(now),
        };
      }

      const tokensUsed = recordUsage(now, usage);
      const budget = budgetSnapshot(now);
      const output = parseOutput(responseText);
      if (!output) {
        const backoffState = recordBackoff(partitionKey, now, 'invalid distill JSON');
        return {
          ok: false,
          error: 'invalid distill JSON',
          retryAt: backoffState.nextAt,
          ...base,
          tokensUsed,
          budget,
        };
      }

      try {
        const applied = db.transaction(() => {
          options.signal?.throwIfAborted();
          const writeNow = nowFn();
          const candidateIds = new Set(candidates.map((candidate) => candidate.id));
          const newIds = new Map<string, string>();
          const sourceIds = new Map(meaningful.map((row) => [row.seq, row.id]));
          const replacements = new Map((output.supersedes ?? []).map((item) => [item.srcRef, item.targetAtomId]));
          let claims = 0;
          let supersedes = 0;
          for (const draft of output.claims ?? []) {
            const evidenceRows = meaningful.filter((row) => draft.sourceSeqs?.includes(row.seq));
            const dates = new Set(evidenceRows.map((row) => messageDate(row.created_at, timezone)));
            const content = dates.size === 1 ? resolveRelativeDates(draft.content, [...dates][0]!) : draft.content;
            if (content.match(RELATIVE_DATE_RE)) continue;
            const claim = { ...draft, content };
            if (claim.expiresAt !== undefined && (claim.expiresAt <= writeNow || !evidenceRows.some((row) => row.author_id))) continue;
            if (candidateIds.has(claim.ref)) continue;
            const target = replacements.get(claim.ref);
            if (target && (!candidateIds.has(target) || !activeClaim(scopeKey, visibility, personaId, target, writeNow))) continue;
            if (target && !candidates.some((candidate) => candidate.id === target && candidate.subject_key === claim.subjectKey && candidate.expires_at === (claim.expiresAt ?? null))) continue;
            const evidence = [...new Set(claim.sourceSeqs ?? [])].flatMap((seq) => {
              const id = sourceIds.get(seq);
              return id ? [id] : [];
            });
            const id = insertClaim(scopeKey, visibility, personaId, claim, evidence, writeNow, target);
            if (!id) continue;
            newIds.set(claim.ref, id);
            claims += 1;
            if (target) supersedes += 1;
          }

          const resolveRef = (ref: string): string | undefined => {
            const id = newIds.get(ref) ?? (candidateIds.has(ref) ? ref : undefined);
            return id && activeClaim(scopeKey, visibility, personaId, id, writeNow) ? id : undefined;
          };
          let relations = 0;
          for (const relation of output.relations ?? []) {
            const srcId = resolveRef(relation.srcRef);
            const dstId = resolveRef(relation.dstRef);
            if (srcId && dstId && insertRelation(scopeKey, visibility, srcId, dstId, relation, now)) relations += 1;
          }

          writeCursor(partitionKey, lastSeq, now);
          db.prepare('DELETE FROM distill_backoff WHERE scope_key = ?').run(partitionKey);
          return { claims, relations, supersedes };
        })();

        return {
          ok: true,
          processed: pending.length,
          cursor: lastSeq,
          claims: applied.claims,
          relations: applied.relations,
          supersedes: applied.supersedes,
          tokensUsed,
          budget,
        };
      } catch (err) {
        options.signal?.throwIfAborted();
        const error = err instanceof Error ? err.message : String(err);
        const backoffState = recordBackoff(partitionKey, now, error);
        return {
          ok: false,
          error,
          retryAt: backoffState.nextAt,
          ...base,
          tokensUsed,
          budget,
        };
      }
    } finally {
      inFlightScopes.delete(partitionKey);
    }
  }

  return {
    budget(): DistillBudgetSnapshot {
      options.signal?.throwIfAborted();
      return budgetSnapshot(nowFn());
    },

    async distill(scopeKey: ScopeKey, personaContext?: PersonaContext): Promise<DistillResult> {
      options.signal?.throwIfAborted();
      if (personaContext) {
        if (personaContext.memoryMode === 'persona' && !personaContext.personaId) {
          return {
            ok: false, error: 'invalid personaId', processed: 0, claims: 0, relations: 0,
            supersedes: 0, tokensUsed: 0, budget: budgetSnapshot(nowFn()),
          };
        }
        return distillPartition(scopeKey, personaContext.memoryMode === 'persona' ? personaContext.personaId : null);
      }
      const partitions = db.prepare(
        "SELECT persona_id FROM atoms WHERE kind = 'utterance' AND scope_key = ? GROUP BY persona_id ORDER BY MIN(seq)",
      ).all(scopeKey) as Array<{ persona_id: string | null }>;
      if (partitions.length <= 1) return distillPartition(scopeKey, partitions[0]?.persona_id ?? null);
      const results: DistillResult[] = [];
      for (const partition of partitions) {
        results.push(await distillPartition(scopeKey, partition.persona_id));
      }
      options.signal?.throwIfAborted();
      const failed = results.find((result) => !result.ok);
      return {
        ok: !failed,
        ...(failed?.error ? { error: failed.error } : {}),
        ...(failed?.retryAt ? { retryAt: failed.retryAt } : {}),
        ...(failed?.skipped ? { skipped: failed.skipped } : {}),
        ...(results.every((result) => result.skipped === 'empty') ? { skipped: 'empty' as const } : {}),
        processed: results.reduce((sum, result) => sum + result.processed, 0),
        claims: results.reduce((sum, result) => sum + result.claims, 0),
        relations: results.reduce((sum, result) => sum + result.relations, 0),
        supersedes: results.reduce((sum, result) => sum + result.supersedes, 0),
        tokensUsed: results.reduce((sum, result) => sum + result.tokensUsed, 0),
        budget: budgetSnapshot(nowFn()),
      };
    },
  };
}
