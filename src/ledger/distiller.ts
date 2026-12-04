import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  ChatRequest,
  DistillBudgetSnapshot,
  DistillClaimCategory,
  DistillClaimDraft,
  DistillCoreBlockDraft,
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
import { indexAtomFts, removeAtomFts, segmentForFts } from './indexes.ts';
import { SAFE_SCOPE_KEY_RE } from './privacy.ts';
import { getLedgerMeta, setLedgerMetaValue } from './schema.ts';
import { applySupersede } from './supersede.ts';

/**
 * 单一云端 Distiller：
 * - UTC 日预算持久化（distill_budget），耗尽后 fail-closed；
 * - 游标持久化（distill_cursor），只有 JSON 合法且写库成功才推进；
 * - 非法 JSON / 结构错误写 distill_backoff 指数退避；
 * - 一次产出 Claim + RELATES + SUPERSEDES（DERIVED_FROM）并低频刷新 core_blocks。
 */

const DEFAULT_DAILY_BUDGET = 200_000;
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_BACKOFF_BASE_MS = 60_000;
const DEFAULT_CORE_REFRESH_MS = 6 * 60 * 60 * 1000;
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;
const MIN_CLAIM_CONFIDENCE = 0.75;
const DEFAULT_UTTERANCE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_RECENT_UTTERANCES_PER_SCOPE = 200;
const DEFAULT_UTTERANCE_PRUNE_BATCH = 1_000;
const DISTILL_CLAIM_CATEGORIES = new Set<DistillClaimCategory>([
  'preference',
  'identity',
  'project_fact',
  'correction',
]);

const DISTILL_SYSTEM_PROMPT = [
  '你是 Kenshio 的长期记忆蒸馏器。只输出严格 JSON，不要输出 Markdown 或解释。',
  '仅允许提取以下 4 类长期稳定信息，category 必须逐条给出：',
  '- preference：偏好与习惯（例如长期口味、称呼偏好、固定作息）。',
  '- identity：身份背景与关系（例如职业、所在地、与他人的长期关系）。',
  '- project_fact：持续项目或长期目标事实（例如正在推进的项目、长期计划、稳定约定）。',
  '- correction：对既有信息的纠错与双方明确约定。',
  '必须拒绝寒暄、测试词（如“1”“你好”“连接确认”）、一次性指令、临时情绪和无法长期复用的闲聊。',
  '输入每行都带有消息时间（YYYY-MM-DD）与 [用户] / [Bot] 角色标注；[Bot] 是机器人自身的发言。',
  '硬性规则：绝不从 [Bot] 自身的主动搭话、客套回复或自问自答中提取用户事实、偏好、身份或约定。',
  '硬性规则：遇到“昨天/明天/上周/下周”等相对时间，必须按该条消息的时间锚定成 YYYY-MM-DD 绝对日期后再写入事实。',
  '每条 claim 必须包含 content、subjectKey、category、confidence（0 到 1）；没有高价值信息时 claims 必须返回空数组 []。',
  '输出结构：{"claims":[{"content":string,"subjectKey":string,"category":"preference|identity|project_fact|correction","confidence":number,"anchors":string[],"sourceSeqs":number[]}],',
  '"relations":[{"srcAtomId":string,"dstAtomId":string,"evidence":string}],',
  '"supersedes":[{"content":string,"subjectKey":string,"anchors":string[],"targetAtomId":string,"sourceSeqs":number[]}],',
  '"coreBlocks":[{"key":string,"label":string,"content":string}]}。',
].join('\n');

const NOISE_UTTERANCE_RE = /^(?:1|你好(?:呀|啊)?|您好|hi|hello|在吗|测试(?:一下)?|test|ping|连接确认|收到|好的|ok|嗯+|哦+|哈+|谢谢|再见)[\s!！?？。.~～]*$/iu;
const ENTITY_OR_CONVENTION_RE = /\d{2,}|\d+(?:号|点|天|周|月|年|人|次|版|区|群|键)|[a-z]{2,}\d+|\d+[a-z]{2,}|[@#][^\s]+/iu;

export interface DistilledUtterancePruneOptions {
  now?: number;
  maxAgeMs?: number;
  recentLimit?: number;
  limit?: number;
}

/**
 * 软清理已被蒸馏过的旧 utterance：
 * - 只处理 `distill_cursor` 已覆盖的原话，绝不触碰 claim / core_blocks；
 * - 保留单空间最近 200 条与最近 7 天，之外的原文置为 inactive 并移出 FTS；
 * - atoms 是 append-only，正文行保留，仅清空可重建的富化/媒体列。
 */
export function pruneDistilledUtterances(
  db: Database,
  options: DistilledUtterancePruneOptions = {},
): number {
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
               PARTITION BY scope_key ORDER BY seq DESC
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
  if (!SAFE_SCOPE_KEY_RE.test(String(scopeKey))) {
    throw new Error(`Invalid scopeKey for distillation: ${String(scopeKey)}`);
  }
  if (scopeKey.includes(':private:')) return 'private';
  return 'group_shared';
}

function normalizeAnchors(anchors: readonly string[] | undefined, content: string): string[] {
  const raw = anchors && anchors.length > 0 ? anchors : segmentForFts(content).split(/\s+/);
  return [...new Set(raw.map((anchor) => anchor.trim().toLowerCase()).filter(Boolean))];
}

function normalizeClaimText(content: string): string {
  return content.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function messageDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function utterancePromptLine(row: UtteranceRow): string {
  const role = row.author_id ? '[用户]' : '[Bot]';
  return `[${row.seq}] ${messageDate(row.created_at)} ${role} ${row.content}`;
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
    coreBlocks: DistillCoreBlockDraft[];
  } = { claims: [], relations: [], supersedes: [], coreBlocks: [] };

  const readArray = (name: keyof DistillOutput): unknown[] | undefined => {
    const value = parsed[name];
    if (value === undefined) return [];
    if (!Array.isArray(value)) return undefined;
    return value;
  };

  const claims = readArray('claims');
  const relations = readArray('relations');
  const supersedes = readArray('supersedes');
  const coreBlocks = readArray('coreBlocks');
  if (!claims || !relations || !supersedes || !coreBlocks) return undefined;

  for (const item of claims) {
    if (!isRecord(item) || typeof item.content !== 'string' || typeof item.subjectKey !== 'string') {
      return undefined;
    }
    if (!item.content.trim() || !item.subjectKey.trim()) return undefined;
    const category = typeof item.category === 'string' && DISTILL_CLAIM_CATEGORIES.has(item.category as DistillClaimCategory)
      ? item.category as DistillClaimCategory
      : undefined;
    if (!category || typeof item.confidence !== 'number' || !Number.isFinite(item.confidence)) continue;
    const sourceSeqs = Array.isArray(item.sourceSeqs)
      ? item.sourceSeqs.filter(
          (value): value is number =>
            typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
        )
      : [];
    const confidence = Math.min(1, Math.max(0, item.confidence));
    output.claims.push({
      content: item.content,
      subjectKey: item.subjectKey,
      category,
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
      typeof item.srcAtomId !== 'string' ||
      typeof item.dstAtomId !== 'string'
    ) {
      return undefined;
    }
    output.relations.push({
      srcAtomId: item.srcAtomId,
      dstAtomId: item.dstAtomId,
      ...(typeof item.evidence === 'string' ? { evidence: item.evidence } : {}),
      ...(typeof item.weight === 'number' ? { weight: item.weight } : {}),
    });
  }

  for (const item of supersedes) {
    if (!isRecord(item) || typeof item.content !== 'string' || typeof item.subjectKey !== 'string') {
      return undefined;
    }
    if (!item.content.trim() || !item.subjectKey.trim()) return undefined;
    const sourceSeqs = Array.isArray(item.sourceSeqs)
      ? item.sourceSeqs.filter(
          (value): value is number =>
            typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
        )
      : [];
    output.supersedes.push({
      content: item.content,
      subjectKey: item.subjectKey,
      ...(typeof item.targetAtomId === 'string' ? { targetAtomId: item.targetAtomId } : {}),
      ...(Array.isArray(item.anchors)
        ? { anchors: item.anchors.filter((value): value is string => typeof value === 'string') }
        : {}),
      ...(sourceSeqs.length > 0 ? { sourceSeqs } : {}),
    });
  }

  for (const item of coreBlocks) {
    if (
      !isRecord(item) ||
      typeof item.key !== 'string' ||
      typeof item.label !== 'string' ||
      typeof item.content !== 'string'
    ) {
      return undefined;
    }
    output.coreBlocks.push({
      key: item.key,
      label: item.label,
      content: item.content,
      ...(item.visibility === 'public' ||
      item.visibility === 'group_shared' ||
      item.visibility === 'private'
        ? { visibility: item.visibility }
        : {}),
    });
  }

  return output;
}

export function createDistiller(options: DistillerOptions): Distiller {
  const { db, llm } = options;
  const nowFn = options.now ?? (() => Date.now());
  const dailyBudget = Math.max(0, Math.floor(options.dailyTokenBudget ?? DEFAULT_DAILY_BUDGET));
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE));
  const backoffBase = Math.max(1, Math.floor(options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS));
  const coreRefreshMs = Math.max(0, Math.floor(options.coreBlockRefreshMs ?? DEFAULT_CORE_REFRESH_MS));
  const inFlightScopes = new Set<string>();

  function budgetSnapshot(now: number): DistillBudgetSnapshot {
    const day = utcDay(now);
    const row = db.prepare('SELECT tokens FROM distill_budget WHERE day = ?').get(day) as
      | { tokens: number }
      | undefined;
    const spent = row?.tokens ?? 0;
    return { day, limit: dailyBudget, spent, remaining: Math.max(0, dailyBudget - spent) };
  }

  function recordUsage(now: number, usage: LlmUsage | undefined): number {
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

  function sourceAtomIds(
    scopeKey: string,
    visibility: Visibility,
    personaId: string | null,
    seqs: readonly number[] | undefined,
  ): string[] {
    if (!seqs || seqs.length === 0) return [];
    const rows = db
      .prepare(
        `SELECT id FROM atoms
         WHERE seq IN (${seqs.map(() => '?').join(', ')})
           AND scope_key = ? AND visibility = ? AND persona_id IS ?`,
      )
      .all(...seqs, scopeKey, visibility, personaId) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  function insertRelation(
    scopeKey: string,
    visibility: Visibility,
    personaId: string | null,
    relation: { srcAtomId: string; dstAtomId: string; evidence?: string; weight?: number },
    now: number,
  ): boolean {
    if (relation.srcAtomId === relation.dstAtomId) return false;
    const exists = (id: string) =>
      Boolean(
        db
          .prepare('SELECT 1 AS hit FROM atoms WHERE id = ? AND scope_key = ? AND visibility = ? AND persona_id IS ?')
          .get(id, scopeKey, visibility, personaId),
      );
    if (!exists(relation.srcAtomId) || !exists(relation.dstAtomId)) return false;
    const weight =
      typeof relation.weight === 'number' && Number.isFinite(relation.weight) ? relation.weight : 1;
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO links (src_id, dst_id, relation, scope_key, visibility, weight, evidence, meta, created_at)
         VALUES (?, ?, 'RELATES', ?, ?, ?, ?, '{}', ?)`,
      )
      .run(
        relation.srcAtomId,
        relation.dstAtomId,
        scopeKey,
        visibility,
        weight,
        relation.evidence ?? null,
        now,
      );
    return info.changes > 0;
  }

  function applyCoreBlocks(
    scopeKey: string,
    visibility: Visibility,
    personaId: string | null,
    partitionKey: string,
    blocks: readonly DistillCoreBlockDraft[],
    now: number,
  ): number {
    if (blocks.length === 0) return 0;
    const refreshKey = `distill:core-refresh:${partitionKey}`;
    const last = Number(getLedgerMeta(db, refreshKey) ?? 0);
    if (last > 0 && now - last < coreRefreshMs) return 0;
    const upsert = db.prepare(
      `INSERT INTO core_blocks (scope_key, key, visibility, label, content, revision, updated_at, meta, persona_id)
       VALUES (?, ?, ?, ?, ?, 1, ?, '{}', ?)
       ON CONFLICT DO UPDATE SET
         visibility = excluded.visibility,
         label = excluded.label,
         content = excluded.content,
         revision = core_blocks.revision + 1,
         updated_at = excluded.updated_at`,
    );
    let applied = 0;
    for (const block of blocks) {
      upsert.run(
        scopeKey,
        block.key,
        visibility,
        block.label,
        block.content,
        now,
        personaId,
      );
      applied += 1;
    }
    setLedgerMetaValue(db, refreshKey, String(now), now);
    return applied;
  }

  function insertClaim(
    scopeKey: string,
    visibility: Visibility,
    personaId: string | null,
    claim: DistillClaimDraft,
    now: number,
  ): string | undefined {
    if (claim.confidence < MIN_CLAIM_CONFIDENCE) return undefined;
    if (isObviousNoiseText(claim.content)) return undefined;
    const normalized = normalizeClaimText(claim.content);
    if (!normalized) return undefined;
    const existing = db
      .prepare(
        `SELECT content FROM atoms
         WHERE kind = 'claim' AND scope_key = ? AND persona_id IS ?`,
      )
      .all(scopeKey, personaId) as Array<{ content: string }>;
    if (existing.some((row) => normalizeClaimText(row.content) === normalized)) return undefined;

    const id = `dclaim-${randomUUID()}`;
    db.prepare(
      `INSERT INTO atoms (id, kind, scope_key, visibility, content, subject_key, anchors, meta, created_at, persona_id)
       VALUES (?, 'claim', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      scopeKey,
      visibility,
      claim.content,
      claim.subjectKey,
      normalizeAnchors(claim.anchors, claim.content).join(' '),
      JSON.stringify({ distilled: true, category: claim.category, confidence: claim.confidence }),
      now,
      personaId,
    );
    const seq = Number(
      (db.prepare('SELECT seq FROM atoms WHERE id = ?').get(id) as { seq: number }).seq,
    );
    indexAtomFts(db, { seq, content: claim.content });
    for (const sourceId of sourceAtomIds(scopeKey, visibility, personaId, claim.sourceSeqs)) {
      db.prepare(
        `INSERT OR IGNORE INTO links (src_id, dst_id, relation, scope_key, visibility, meta, created_at)
         VALUES (?, ?, 'DERIVED_FROM', ?, ?, '{}', ?)`,
      ).run(id, sourceId, scopeKey, visibility, now);
    }
    return id;
  }

  async function distillPartition(scopeKey: ScopeKey, personaId: string | null): Promise<DistillResult> {
    const partitionKey = personaId === null ? scopeKey : JSON.stringify([scopeKey, personaId]);
    const now = nowFn();
    const emptyBudget = budgetSnapshot(now);
    const base = {
      processed: 0,
      claims: 0,
      relations: 0,
      supersedes: 0,
      coreBlocks: 0,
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
      const cursor = readCursor(partitionKey);
      const pending = db
        .prepare(
          `SELECT seq, id, content, scope_key, visibility, author_id, author_name, created_at FROM atoms
           WHERE kind = 'utterance' AND is_active = 1
             AND scope_key = ? AND persona_id IS ? AND seq > ?
           ORDER BY seq ASC LIMIT ?`,
        )
        .all(scopeKey, personaId, cursor, batchSize) as UtteranceRow[];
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

      const request: ChatRequest = {
        task: 'distill',
        sessionId: `distill:${partitionKey}`,
        messages: [
          {
            role: 'system',
            content: DISTILL_SYSTEM_PROMPT,
          },
          {
            role: 'user',
            content: meaningful.map(utterancePromptLine).join('\n'),
          },
        ],
        ...(options.model ? { model: options.model } : {}),
      };

      let responseText: string;
      let usage: LlmUsage | undefined;
      try {
        const response = await llm.chat(request);
        responseText = response.text;
        usage = response.usage;
      } catch (err) {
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

      const visibility = scopeVisibility(scopeKey);
      try {
        const applied = db.transaction(() => {
          let claims = 0;
          for (const claim of output.claims ?? []) {
            if (insertClaim(scopeKey, visibility, personaId, claim, now)) claims += 1;
          }

          let relations = 0;
          for (const relation of output.relations ?? []) {
            if (insertRelation(scopeKey, visibility, personaId, relation, now)) relations += 1;
          }

          let supersedes = 0;
          for (const supersede of output.supersedes ?? []) {
            try {
              const result = applySupersede(db, {
                scopeKey,
                ...(personaId === null ? {} : { personaId }),
                visibility,
                content: supersede.content,
                subjectKey: supersede.subjectKey,
                anchors: normalizeAnchors(supersede.anchors, supersede.content),
                sourceAtomIds: sourceAtomIds(scopeKey, visibility, personaId, supersede.sourceSeqs),
                ...(supersede.targetAtomId ? { targetAtomId: supersede.targetAtomId } : {}),
                createdAt: now,
              });
              if (result.edges.length > 0) supersedes += 1;
            } catch (err) {
              console.warn('[distiller] 跳过无效 SUPERSEDES 目标，批次继续', {
                scopeKey,
                targetAtomId: supersede.targetAtomId ?? '',
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }

          const coreBlocks = applyCoreBlocks(scopeKey, visibility, personaId, partitionKey, output.coreBlocks ?? [], now);
          writeCursor(partitionKey, lastSeq, now);
          db.prepare('DELETE FROM distill_backoff WHERE scope_key = ?').run(partitionKey);
          return { claims, relations, supersedes, coreBlocks };
        })();

        return {
          ok: true,
          processed: pending.length,
          cursor: lastSeq,
          claims: applied.claims,
          relations: applied.relations,
          supersedes: applied.supersedes,
          coreBlocks: applied.coreBlocks,
          tokensUsed,
          budget,
        };
      } catch (err) {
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
      return budgetSnapshot(nowFn());
    },

    async distill(scopeKey: ScopeKey, personaContext?: PersonaContext): Promise<DistillResult> {
      if (personaContext) {
        if (personaContext.memoryMode === 'persona' && !personaContext.personaId) {
          return {
            ok: false, error: 'invalid personaId', processed: 0, claims: 0, relations: 0,
            supersedes: 0, coreBlocks: 0, tokensUsed: 0, budget: budgetSnapshot(nowFn()),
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
        coreBlocks: results.reduce((sum, result) => sum + result.coreBlocks, 0),
        tokensUsed: results.reduce((sum, result) => sum + result.tokensUsed, 0),
        budget: budgetSnapshot(nowFn()),
      };
    },
  };
}
