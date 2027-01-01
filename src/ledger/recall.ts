import type { Database } from 'better-sqlite3';
import { PERSONA_SELF_SCOPE_RE } from '../contracts.ts';
import type {
  AtomKind,
  PrivacyClause,
  PrivacyViewer,
  PrivacyWall,
  RecallDebug,
  RecallFunnel,
  RecallHit,
  RecallOptions,
  RecallPath,
  RecallQuery,
  RecallResult,
  RecallService,
  ScopeKey,
  Visibility,
} from '../contracts.ts';
import { quoteFtsTerms, segmentText } from './fts-tokenizer.ts';
import { buildFtsQuery, readVectorIndexMarker, segmentForFts } from './indexes.ts';
import { calendarRecallClause, timeCandidateSeqs, withoutCalendarExpression } from './memory-time.ts';
import { memoryMeta } from './source-trust.ts';
import { createPrivacyWall, MEMBER_ALIAS_TTL_MS } from './privacy.ts';
import { claimMediaText } from './claim-media.ts';
import { learnableAtomSql } from './learning-policy.ts';
import { memoryConsentSnapshot, memoryConsentSql } from './memory-consent.ts';
import { eligibleReviewEvidenceSql } from './review-evidence.ts';
import { classifyTemporalClaim, temporalIntent, temporalPrefix } from './temporal-claim.ts';
import { retentionFactors } from './retention.ts';
import { explicitState } from './connection.ts';

const DAY_MS = 86_400_000;
const MIN_AUTOMATIC_COSINE = 0.35;
// A unit-weight two-hop path through a degree-two intermediary reaches ~0.295.
const MIN_GRAPH_RESERVE_STRENGTH = 0.25;
const QUESTION_WORDS = new Set(['请问', '什么', '怎么', '如何', '多少', '哪', '哪里', '哪儿', '哪些', '哪个', '是否',
  '知道', '记得', '想起', '告诉', '一下', '一下子', '现在', '目前', '我的', '你的', '记忆',
  '为什么', '觉得', '这个', '那个', '情况', '样', '还', '我吗', '之前', '说的', '发生', '出', '出了', '事', '事情', '回事', '记录', '我们', '聊',
  '从', '至', '及', '以及', '或', '期间',
  'a', 'about', 'am', 'an', 'and', 'are', 'can', 'could', 'do', 'did', 'help', 'how', 'i', 'is', 'it', 'me', 'my',
  'of', 'please', 'some', 'tell', 'that', 'the', 'them', 'these', 'this', 'those', 'to', 'us', 'was', 'we',
  'what', 'when', 'where', 'which', 'who', 'why', 'will', 'would', 'you', 'your']);

/**
 * 本地召回：FTS5 + 热/冷 vec0 + 加权双跳 RELATES + 别名扩展，RRF 融合与 MMR 去冗余。
 * 所有路径统一过 PrivacyWall、剔除失效 Claim、按字符预算封顶，并产出 Studio 漏斗。
 */

interface AtomRow {
  seq: number;
  id: string;
  kind: AtomKind;
  access_count: number;
  confidence: number | null;
  scope_key: string;
  visibility: Visibility;
  content: string;
  enriched_text: string | null;
  media_sha256: string | null;
  meta: string;
  is_active: number;
  author_id: string | null;
  created_at: number;
}

interface PathResult {
  path: RecallPath;
  rows: AtomRow[];
  candidates: number;
  allowed: number;
  supersededDropped: number;
  ms: number;
}

interface AliasExpansion {
  uids: Set<string>;
  aliases: string[];
}

interface ScoredAtom {
  score: number;
  paths: Set<RecallPath>;
  row: AtomRow;
}

function transientState(row: Pick<AtomRow, 'kind' | 'meta' | 'content'>): boolean {
  return row.kind === 'utterance' && memoryMeta(row.meta).origin === 'inbound' && !!explicitState(row.content);
}

export interface RecallDecision {
  atomId: string;
  seq: number;
  scopeKey: ScopeKey;
  kind: AtomKind;
  preview: string;
  contributions: { path: RecallPath; rank: number; score: number }[];
  factors: Record<'base' | 'retention' | 'intent' | 'source' | 'date', number>;
  score: number;
  outcome: 'selected' | 'clipped' | 'budget' | 'rank' | 'corrected' | 'temporal' | 'reserved' | 'weak';
  ageDays: number;
  accessCount: number;
  confidence: number | null;
  retentionEligible?: boolean;
  injected?: string;
  reserved?: boolean;
  rank?: number;
}

interface Inspection {
  privacy: PrivacyWall;
  decisions: Map<number, RecallDecision>;
  degraded: boolean;
}

function lexicalTokens(text: string): string[] {
  return segmentForFts(withoutCalendarExpression(text)).split(' ').filter((token) => token && !QUESTION_WORDS.has(token));
}

const QUALIFIERS = new Set(['临时', '近期', '长期', '相关', '其他', '最新', '原先', '目前', '以前', '本次', '当时', '最近']);

/** FTS uses OR and includes bigrams. A shared character, modifier or project name alone
 * is not evidence for an unknown attribute. Only abstain if *none* of the visible rows
 * provides the requested clue; independent vector, alias, calendar and graph paths stand. */
function weakLexicalOnly(text: string, scores: Map<number, ScoredAtom>): boolean {
  if (!scores.size) return false;
  for (const { paths } of scores.values()) if (paths.size !== 1 || !paths.has('fts')) return false;
  const normalized = withoutCalendarExpression(text).trim();
  const attribute = /的([\p{Script=Han}]{4,16})(?:是|为)(?:谁|什么|哪位|多少)[呢吗啊？?。.!！]*$/u.exec(normalized)?.[1];
  const words = segmentText(attribute ?? normalized).split(' ').filter(word => word && !QUESTION_WORDS.has(word));
  let terms = words.filter(word => word.length > 1 && !QUALIFIERS.has(word));
  if (attribute && words.length >= 2) {
    const last = words.at(-1)!;
    terms = [last.length === 1 ? words.at(-2)! + last : last];
  }
  if (!terms.length || words.length < 2 || !/\p{Script=Han}/u.test(normalized)) return false;
  for (const { row } of scores.values()) {
    const body = `${row.content}\n${row.enriched_text ?? ''}`.toLowerCase();
    if (terms.some(term => body.includes(term))) return false;
  }
  return true;
}

function scoreMultiplier(entry: ScoredAtom, now: number): number {
  const { row, paths } = entry;
  const kind = { claim: 1.15, directive: 1.05, utterance: 0.85 }[row.kind];
  const layer = paths.has('hot') ? 1.05 : paths.has('cold') ? 0.9 : 1;
  const visibility = row.visibility === 'public' ? 0.85 : 1;
  const ageDays = Math.max(0, (now - row.created_at) / DAY_MS);
  const freshness = 0.95 + 0.1 * Math.exp(-ageDays / 45);
  const access = 1 + 0.06 * Math.min(1, Math.log1p(row.access_count) / Math.log(21));
  const confidence = row.confidence === null ? 1 : 0.95 + 0.1 * Math.max(0, Math.min(1, row.confidence));
  return Math.max(0.75, Math.min(1.35, kind * layer * visibility * freshness * access * confidence));
}

function diversify(ordered: Array<[number, ScoredAtom]>, limit: number): Array<[number, ScoredAtom]> {
  if (ordered.length < 2) return ordered.slice(0, limit);
  const maxScore = Math.max(Number.EPSILON, ordered[0]![1].score);
  const remaining = ordered.map((entry) => ({
    entry,
    tokens: topicTokens(`${entry[1].row.content}\n${entry[1].row.enriched_text ?? ''}`, false),
    redundancy: 0,
  }));
  const selected: Array<[number, ScoredAtom]> = [];
  while (remaining.length > 0 && selected.length < limit) {
    let best = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const item = remaining[i]!;
      const score = 0.75 * item.entry[1].score / maxScore - 0.25 * item.redundancy;
      if (score > bestScore) {
        best = i;
        bestScore = score;
      }
    }
    const chosen = remaining.splice(best, 1)[0]!;
    selected.push(chosen.entry);
    for (const item of remaining) {
      let intersection = 0;
      for (const token of chosen.tokens) if (item.tokens.has(token)) intersection += 1;
      const union = chosen.tokens.size + item.tokens.size - intersection;
      if (union > 0) item.redundancy = Math.max(item.redundancy, intersection / union);
    }
  }
  return selected;
}

function tableExists(db: Database, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function uniqueNumbers(values: readonly number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const value of values) {
    if (!Number.isFinite(value) || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function recallBody(hit: RecallHit): string {
  const content = hit.content.trimStart();
  const enriched = hit.enrichedText?.trimStart() ?? '';
  return content && enriched ? `${content}\n  ${enriched}` : content || enriched;
}

function recallLine(hit: RecallHit): string {
  return `[${hit.seq}] ${recallBody(hit)}`;
}

export function isGraphReserve(hit: RecallHit): boolean {
  return hit.paths.length === 1 && hit.paths[0] === 'graph'
    && (hit.graphStrength ?? 0) >= MIN_GRAPH_RESERVE_STRENGTH;
}

function minimumRecallLineLength(hit: RecallHit): number {
  const prefixLength = `[${hit.seq}] `.length;
  const firstCharacter = recallBody(hit)[Symbol.iterator]().next().value;
  return firstCharacter ? prefixLength + firstCharacter.length : Infinity;
}

function clipRecallLine(line: string, budget: number): string {
  return line.slice(0, budget).replace(/[\uD800-\uDBFF]$/u, '');
}

export function packRecallHits(ranked: readonly RecallHit[], limit: number, budget: number, reserve?: RecallHit,
  onPacked?: (hit: RecallHit, line: string, clipped: boolean, reserved: boolean) => void) {
  const hasDirectPath = (hit: RecallHit) => hit.paths.some((path) => path !== 'graph');
  const reserveCandidate = limit >= 6 ? reserve : undefined;
  const direct = reserveCandidate && ranked.find((hit) => hasDirectPath(hit) && minimumRecallLineLength(hit) <= budget);
  const graphMinimum = reserve ? minimumRecallLineLength(reserve) : Infinity;
  const directMinimum = direct ? minimumRecallLineLength(direct) + 1 : 0;
  const reserved = graphMinimum + directMinimum <= budget ? reserveCandidate : undefined;
  const graphBudget = reserved ? Math.min(
    recallLine(reserved).length,
    Math.max(graphMinimum, Math.floor(budget / 6)),
    budget - directMinimum,
  ) : 0;
  const slots = limit - (reserved ? 1 : 0);
  const selected = new Map<string, string>();
  let remaining = budget - graphBudget - (reserved ? 1 : 0);
  let truncated = false;

  function select(hit: RecallHit, maxLength: number): void {
    if (maxLength < minimumRecallLineLength(hit)) return;
    const fullLine = recallLine(hit);
    const line = clipRecallLine(fullLine, maxLength);
    remaining -= line.length + (selected.size > 0 ? 1 : 0);
    selected.set(hit.atomId, line);
    truncated ||= line.length < fullLine.length;
  }

  if (direct) select(direct, remaining);
  const candidates = reserved && !ranked.some((hit) => hit.atomId === reserved.atomId) ? [...ranked, reserved] : ranked;
  const packingOrder = reserved
    ? [...ranked.filter(hasDirectPath), ...ranked.filter((hit) => !hasDirectPath(hit))]
    : ranked;
  for (const hit of packingOrder) {
    if (selected.size >= slots) break;
    if (hit.atomId === reserved?.atomId || selected.has(hit.atomId)) continue;
    const available = remaining - (selected.size > 0 ? 1 : 0);
    if (selected.size === 0 || recallLine(hit).length <= available) select(hit, available);
  }
  if (reserved) select(reserved, remaining + graphBudget + (selected.size === 0 ? 1 : 0));

  const hits: RecallHit[] = [];
  const lines: string[] = [];
  for (const hit of candidates) {
    const line = selected.get(hit.atomId);
    if (line === undefined) continue;
    hits.push(hit);
    lines.push(line);
    onPacked?.(hit, line, line.length < recallLine(hit).length, reserved?.atomId === hit.atomId);
    selected.delete(hit.atomId);
  }
  return { hits, text: lines.join('\n'), truncated: truncated || candidates.length > hits.length };
}

function toHit(row: AtomRow, score: number, paths: RecallPath[], graphStrength: number | undefined, enrichedText: string): RecallHit {
  const meta = memoryMeta(row.meta);
  return {
    seq: row.seq,
    atomId: row.id,
    scopeKey: row.scope_key as ScopeKey,
    visibility: row.visibility,
    // The same qualified text reaches prompt packing, explicit memory tools and optional reranking.
    content: (row.kind === 'claim' || meta.origin === 'tool_memory_save' ? temporalPrefix(row.content, meta) : '') + row.content,
    ...(enrichedText ? { enrichedText } : {}),
    score,
    paths,
    ...(graphStrength !== undefined ? { graphStrength } : {}),
  };
}

/**
 * 冲突/过时消解（v2.2 工单 2）：
 *
 * 同一作者在同一作用域内先说过 A、后改口成 B 时，旧事实即使没有被显式写上
 * SUPERSEDES 边，也不应继续出现在召回里。这里依据「较新表述含明确变更动词」
 * 或「新表述含现在时标记且旧表述含过去/否定标记」+「主题重叠」做保守判定；
 * 宁可漏删，也不因同作者泛泛相关而误删独立事实。
 */
const CHANGE_VERBS = [
  '改成', '换成', '改名', '改喝', '改吃', '换到', '搬到', '变成', '变为', '后来', '不再',
];
const NOW_MARKERS = ['现在', '最近', '如今', '目前', '刚刚'];
const PAST_MARKERS = ['以前', '之前', '原来', '过去', '曾经', '曾'];

function stripAuthorPrefix(text: string): string {
  const value = text.trim();
  const match = /^([^\s，。,:：]{1,16})\s+([\s\S]+)$/.exec(value);
  return match && match[2] ? match[2] : value;
}

function topicTokens(text: string, stripAuthor = true): Set<string> {
  const tokens = new Set<string>();
  const stripped = (stripAuthor ? stripAuthorPrefix(text) : text).toLowerCase();
  for (const word of stripped.split(/[^0-9a-zA-Z\u4e00-\u9fa5]+/)) {
    if (word) tokens.add(word);
  }
  const cjk = stripped.replace(/[^\u4e00-\u9fa5]/g, '\n').split('\n');
  for (const run of cjk) {
    for (let i = 0; i + 1 < run.length; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return tokens;
}

/** 主题重叠：共享 2-gram/词，或查询里的实词同时出现在新旧两条里。 */
function sharesTopic(oldContent: string, newContent: string, query: string): boolean {
  const oldTokens = topicTokens(oldContent);
  const newTokens = topicTokens(newContent);
  for (const token of oldTokens) {
    if (token.length >= 2 && newTokens.has(token)) return true;
  }
  const queryTokens = query
    .toLowerCase()
    .split(/[^0-9a-zA-Z\u4e00-\u9fa5]+/)
    .filter((word) => word.length >= 2 || /^[\u4e00-\u9fa5]$/.test(word));
  if (queryTokens.length === 0) return false;
  const oldText = oldContent.toLowerCase();
  const newText = newContent.toLowerCase();
  return queryTokens.some((word) => oldText.includes(word) && newText.includes(word));
}

function newerSupersedesOlder(oldContent: string, newContent: string, query: string): boolean {
  if (!sharesTopic(oldContent, newContent, query)) return false;
  if (CHANGE_VERBS.some((marker) => newContent.includes(marker))) return true;
  const nowMarked = NOW_MARKERS.some((marker) => newContent.includes(marker));
  const oldMarked = PAST_MARKERS.some((marker) => oldContent.includes(marker))
    || /(?:不|没|只)/.test(oldContent);
  return nowMarked && oldMarked;
}

export function createRecallService(db: Database, options: RecallOptions = {}): RecallService {
  return createEngine(db, options);
}

/** A read-only, exact-scope simulation. The normal service never exposes candidate traces. */
export function inspectScopedRecall(db: Database, privacy: PrivacyWall, query: RecallQuery, timezone?: RecallOptions['timezone']) {
  if (query.scopeKey !== query.viewer.scopeKey || query.viewer.uid !== undefined || query.personaContext || !query.automatic) {
    throw new Error('Shared conversation required');
  }
  const inspection: Inspection = { privacy, decisions: new Map(), degraded: false };
  const engine = createEngine(db, { timezone, log: { warn() { inspection.degraded = true; } } }, inspection);
  const { hits, debug, text } = engine.recall(query);
  const decisions = Array.from(inspection.decisions.values());
  if (decisions.some(row => row.scopeKey !== query.scopeKey) || hits.some(hit => hit.scopeKey !== query.scopeKey)) {
    throw new Error('Scope mismatch');
  }
  const { paths, deduped, ms, chars, charBudget, truncated } = debug;
  return { paths, deduped, ms, chars, charBudget, truncated, text, decisions, degraded: inspection.degraded };
}

function createEngine(db: Database, options: RecallOptions, inspection?: Inspection): RecallService {
  const privacy = inspection?.privacy ?? createPrivacyWall(db, { memberAliasTtlMs: options.memberAliasTtlMs });
  const warn = options.log?.warn ?? ((message: string, detail?: unknown) => {
    console.warn(message, detail ?? '');
  });
  /** 同一类向量层告警只打一次，避免每个回合都刷屏；不同原因各自留痕。 */
  const warned = new Set<string>();
  const warnOnce = (key: string, message: string, detail?: unknown): void => {
    if (warned.has(key)) return;
    warned.add(key);
    warn(message, detail);
  };
  const rrfK = Math.max(1, Math.floor(options.rrfK ?? 60));
  const defaultCandidateLimit = Math.max(1, Math.floor(options.candidateLimit ?? 30));
  const aliasTtlMs = Math.max(0, Math.floor(options.memberAliasTtlMs ?? MEMBER_ALIAS_TTL_MS));
  const weights: Record<RecallPath, number> = {
    fts: 1,
    hot: 1,
    cold: 1,
    graph: 0.8,
    alias: 1.1,
    time: 1,
    ...options.weights,
  };

  interface HydrateCache {
    checked: Set<number>;
    allowedBySeq: Map<number, AtomRow>;
    supersededIds: Set<string>;
  }

  function prefetchHydrate(
    clause: PrivacyClause,
    seqs: readonly number[],
    cache: HydrateCache,
  ): void {
    const missing = uniqueNumbers(seqs).filter((seq) => !cache.checked.has(seq));
    if (missing.length === 0) return;
    for (const seq of missing) cache.checked.add(seq);

    const rows = db
      .prepare(
        `SELECT a.seq, a.id, a.scope_key, a.visibility, a.content, a.enriched_text, a.is_active,
                a.author_id, a.created_at, a.kind, a.access_count, a.media_sha256, a.meta,
                CASE WHEN json_valid(a.meta) THEN
                  CASE WHEN json_type(a.meta, '$.confidence') IN ('integer', 'real')
                    THEN json_extract(a.meta, '$.confidence') END
                END AS confidence
         FROM atoms a WHERE a.seq IN (${placeholders(missing.length)}) AND ${clause.sql}`,
      )
      .all(...missing, ...clause.params) as AtomRow[];

    const atomIds: string[] = [];
    for (const row of rows) {
      // A momentary self-report belongs to the scoped, expiring state channel only.
      if (transientState(row)) continue;
      cache.allowedBySeq.set(row.seq, row);
      atomIds.push(row.id);
    }
    if (atomIds.length > 0) {
      const edges = db
        .prepare(
          `SELECT dst_id FROM links WHERE relation = 'SUPERSEDES' AND dst_id IN (${placeholders(atomIds.length)})`,
        )
        .all(...atomIds) as Array<{ dst_id: string }>;
      for (const edge of edges) cache.supersededIds.add(edge.dst_id);
    }
  }

  function pathResultFromCache(
    path: RecallPath,
    seqs: readonly number[],
    cache: HydrateCache,
    elapsedMs: number,
  ): PathResult {
    const ids = uniqueNumbers(seqs);
    const allowedRows = ids
      .map((seq) => cache.allowedBySeq.get(seq))
      .filter((row): row is AtomRow => Boolean(row));
    const kept = allowedRows.filter((row) => row.is_active === 1 && !cache.supersededIds.has(row.id));
    return {
      path,
      rows: kept,
      candidates: ids.length,
      allowed: allowedRows.length,
      supersededDropped: allowedRows.length - kept.length,
      ms: Math.max(0, Number(elapsedMs.toFixed(3))),
    };
  }

  function loadAliasExpansion(
    viewer: PrivacyViewer,
    scopes: readonly ScopeKey[],
    text: string,
  ): AliasExpansion {
    if (scopes.length === 0 || !text.trim()) return { uids: new Set(), aliases: [] };
    const cutoff = (viewer.now ?? Date.now()) - aliasTtlMs;
    const ttlClause = aliasTtlMs > 0 ? 'AND last_seen >= ?' : '';
    const ttlParams = aliasTtlMs > 0 ? [cutoff] : [];
    const rows = db
      .prepare(
        `SELECT uid, alias FROM member_aliases
         WHERE scope_key IN (${placeholders(scopes.length)})
           AND length(alias) >= 2 ${ttlClause}
         ORDER BY last_seen DESC, alias ASC
         LIMIT 200`,
      )
      .all(...scopes, ...ttlParams) as Array<{ uid: string; alias: string }>;
    const lower = text.toLowerCase();
    const matchedUids = new Set<string>();
    for (const row of rows) {
      if (row.alias && lower.includes(row.alias.toLowerCase())) matchedUids.add(row.uid);
    }
    if (matchedUids.size === 0) return { uids: matchedUids, aliases: [] };
    const uids = [...matchedUids];
    const aliasRows = db
      .prepare(
        `SELECT DISTINCT alias FROM member_aliases
         WHERE scope_key IN (${placeholders(scopes.length)}) AND uid IN (${placeholders(uids.length)})
           AND length(alias) >= 2 ${ttlClause}
         ORDER BY alias ASC
         LIMIT 200`,
      )
      .all(...scopes, ...uids, ...ttlParams) as Array<{ alias: string }>;
    const aliases = [...new Set(aliasRows.map((row) => row.alias).filter(Boolean))].sort();
    return { uids: matchedUids, aliases };
  }

  function ftsSeqs(clause: PrivacyClause, match: string, limit: number): number[] {
    if (!match || !tableExists(db, 'fts_atoms')) return [];
    const rows = db.prepare(
      `SELECT f.rowid AS seq FROM fts_atoms f
       JOIN atoms a ON a.seq = f.rowid
       WHERE fts_atoms MATCH ? AND ${clause.sql}
       ORDER BY bm25(fts_atoms), a.seq LIMIT ?`,
    ).all(match, ...clause.params, Math.max(1, Math.min(200, limit))) as Array<{ seq: number }>;
    return rows.map((row) => row.seq);
  }

  function vectorSeqs(
    table: 'vec_atoms_hot' | 'vec_atoms_cold',
    embedding: Float32Array,
    limit: number,
    clause: PrivacyClause,
    minCosine?: number,
  ): number[] {
    if (!tableExists(db, table) || embedding.length === 0) return [];
    // 维度/编码口径必须与建表、回填完全一致；不一致时宁可这一路 0 命中并告警，
    // 也绝不把错误向量塞进 MATCH（那会抛出 SQL 错误或悄悄命中错误邻居）。
    const marker = readVectorIndexMarker(db);
    if (!marker || marker.degraded) {
      warnOnce(
        `vector:${table}:no-marker`,
        `[recall][vector] ${table} 缺少可用向量索引标记（已降级纯 FTS）`,
        { table },
      );
      return [];
    }
    if (marker.dimension !== embedding.length) {
      warnOnce(
        `vector:${table}:dim:${marker.dimension}:${embedding.length}`,
        '[recall][vector] 查询向量维度与索引不一致（已降级纯 FTS）',
        { table, indexDim: marker.dimension, queryDim: embedding.length, modelId: marker.modelId },
      );
      return [];
    }
    const bytes = Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength);
    try {
      const rows = db
        .prepare(
          `SELECT rowid, distance FROM ${table}
           WHERE embedding MATCH ? AND k = CAST(? AS INTEGER)
             AND rowid IN (SELECT a.seq FROM atoms a WHERE ${clause.sql})
           ORDER BY distance ASC`,
        )
        .all(bytes, Math.min(4096, Math.max(limit * 3, 30)), ...clause.params) as Array<{
        rowid: number | bigint; distance: number | null;
      }>;
      return rows.filter(({ distance }) => distance !== null && Number.isFinite(distance) && (minCosine === undefined || 1 - distance >= minCosine))
        .map((row) => Number(row.rowid));
    } catch (err) {
      warnOnce(
        `vector:${table}:query-failed`,
        '[recall][vector] 向量查询失败（已降级纯 FTS）',
        {
          table,
          dim: marker.dimension,
          modelId: marker.modelId,
          message: err instanceof Error ? err.message : String(err),
        },
      );
      return [];
    }
  }

  function graphSeqs(
    seedRows: readonly AtomRow[],
    clause: PrivacyClause,
    edgeClause: PrivacyClause,
    limit: number,
  ): Map<number, number> {
    const seedIds = [...new Set(seedRows.map((row) => row.id))];
    let frontier = new Map(seedIds.map((id) => [id, 1]));
    const visited = new Set(seedIds);
    const candidates = new Map<number, number>();
    for (let hop = 0; hop < 2 && frontier.size > 0; hop += 1) {
      const ids = [...frontier.keys()];
      const rows = db.prepare(
        `SELECT l.src_id, l.dst_id, l.weight, a.id, a.seq, a.kind,
            CASE WHEN a.kind='utterance' THEN a.meta ELSE '{}' END AS meta,
            CASE WHEN a.kind='utterance' THEN a.content ELSE '' END AS content FROM links l
         JOIN atoms a ON a.id = CASE WHEN l.src_id IN (${placeholders(ids.length)}) THEN l.dst_id ELSE l.src_id END
         WHERE l.relation = 'RELATES' AND l.weight > 0
           AND (l.src_id IN (${placeholders(ids.length)}) OR l.dst_id IN (${placeholders(ids.length)}))
           AND a.id NOT IN (${placeholders(visited.size)})
           AND ${edgeClause.sql} AND ${clause.sql} AND a.is_active = 1
         ORDER BY l.weight DESC, l.seq ASC LIMIT 200`,
      ).all(...ids, ...ids, ...ids, ...visited, ...edgeClause.params, ...clause.params) as Array<Pick<AtomRow, 'kind' | 'meta' | 'content'> & {
        src_id: string; dst_id: string; weight: number; id: string; seq: number;
      }>;
      if (rows.length === 0) break;
      const destinations = [...new Set(rows.map((row) => row.id))];
      const degrees = db.prepare(`
        WITH endpoints AS (
          SELECT l.src_id AS id, l.dst_id AS neighbor FROM links l
          WHERE l.relation = 'RELATES' AND l.weight > 0
            AND l.src_id IN (${placeholders(destinations.length)}) AND ${edgeClause.sql}
          UNION ALL
          SELECT l.dst_id AS id, l.src_id AS neighbor FROM links l
          WHERE l.relation = 'RELATES' AND l.weight > 0
            AND l.dst_id IN (${placeholders(destinations.length)}) AND ${edgeClause.sql}
        )
        SELECT endpoints.id, COUNT(DISTINCT a.id) AS degree FROM endpoints
        JOIN atoms a ON a.id = endpoints.neighbor
        WHERE ${clause.sql} AND a.is_active = 1 GROUP BY endpoints.id
      `).all(...destinations, ...edgeClause.params, ...destinations, ...edgeClause.params, ...clause.params) as Array<{ id: string; degree: number }>;
      const degreeById = new Map(degrees.map(({ id, degree }) => [id, degree]));
      const next = new Map<string, { seq: number; strength: number }>();
      for (const row of rows) {
        if (transientState(row)) continue;
        const parent = frontier.get(row.src_id) ?? frontier.get(row.dst_id) ?? 0;
        const degree = Math.max(1, degreeById.get(row.id) ?? 0);
        const damping = 1 / (1 + Math.log(degree));
        const strength = parent * Math.min(1, row.weight) * damping * (hop === 0 ? 1 : 0.5);
        if (strength > (next.get(row.id)?.strength ?? 0)) next.set(row.id, { seq: row.seq, strength });
      }
      const ranked = [...next.entries()].sort((a, b) => b[1].strength - a[1].strength || a[1].seq - b[1].seq);
      frontier = new Map(ranked.slice(0, Math.min(limit, 30)).map(([id, item]) => [id, item.strength]));
      for (const [id, item] of ranked) {
        visited.add(id);
        candidates.set(item.seq, item.strength);
      }
    }
    return new Map([...candidates].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, limit));
  }

  function aliasAuthorSeqs(expansion: AliasExpansion, clause: PrivacyClause, limit: number): number[] {
    if (expansion.uids.size === 0) return [];
    const uids = [...expansion.uids];
    const rows = db
      .prepare(
        `SELECT a.seq FROM atoms a
         WHERE a.author_id IN (${placeholders(uids.length)}) AND ${clause.sql}
         ORDER BY a.seq DESC LIMIT ?`,
      )
      .all(...uids, ...clause.params, limit) as Array<{ seq: number }>;
    return rows.map((row) => row.seq);
  }

  return {
    recallPersonaSelf(personaId, { text, embedding, viewer }) {
      const scopeKey = `persona:${personaId}`;
      if (!embedding || !PERSONA_SELF_SCOPE_RE.test(scopeKey) || privacy.recallScopes(viewer).length === 0) return [];
      const clause: PrivacyClause = {
        sql: `a.scope_key = ? AND a.persona_id = ? AND a.kind = 'claim' AND a.visibility = 'public' AND a.is_active = 1
              AND (a.expires_at IS NULL OR a.expires_at > ?) AND NOT EXISTS (
                SELECT 1 FROM links WHERE relation = 'SUPERSEDES' AND dst_id = a.id
              )`,
        params: [scopeKey, personaId, viewer.now ?? Date.now()],
      };
      const scores = new Map<number, number>();
      const vectorLists = [
        vectorSeqs('vec_atoms_hot', embedding, 8, clause, MIN_AUTOMATIC_COSINE),
        vectorSeqs('vec_atoms_cold', embedding, 8, clause, MIN_AUTOMATIC_COSINE),
      ];
      for (const seqs of [ftsSeqs(clause, quoteFtsTerms(lexicalTokens(text).join(' ')), 8), ...vectorLists]) {
        seqs.forEach((seq, index) => scores.set(seq, (scores.get(seq) ?? 0) + 1 / (rrfK + index + 1)));
      }
      const seqs = [...scores].sort((a, b) => b[1] - a[1] || b[0] - a[0]).slice(0, 4).map(([seq]) => seq);
      if (seqs.length === 0) return [];
      const rows = db.prepare(`SELECT a.seq, a.id, a.content FROM atoms a
        WHERE a.seq IN (${placeholders(seqs.length)}) AND ${clause.sql}`).all(...seqs, ...clause.params) as
        Array<Pick<AtomRow, 'seq' | 'id' | 'content'>>;
      const bySeq = new Map(rows.map((row) => [row.seq, { id: row.id, content: row.content }]));
      return seqs.flatMap((seq) => bySeq.get(seq) ?? []);
    },
    recall(query: RecallQuery): RecallResult {
      const startedAt = performance.now();
      const candidateLimit = Math.max(1, Math.floor(query.candidateLimit ?? defaultCandidateLimit));
      const viewer = { ...query.viewer, now: query.viewer.now ?? Date.now() };
      const consent = memoryConsentSnapshot(db, viewer.scopeKey);
      const viewerVeto = viewer.chatType === 'private' && consent.topics.length > 0;
      const scopes = privacy.recallScopes(viewer);
      // Public records in other scopes are still outside this experiment. Constrain every
      // path before scoring, including FTS limits, vector neighbors, time and graph seeds.
      const wall = privacy.clause(viewer, 'a', { personaContext: query.personaContext });
      const privacyClause = inspection ? {
        sql: `a.scope_key = ? AND a.persona_id IS NULL AND (${wall.sql})`, params: [query.scopeKey, ...wall.params],
      } : wall;
      const reviewedEvidence = query.automatic ? `AND ${eligibleReviewEvidenceSql('a')}` : '';
      const excluded = [...new Set(query.automatic?.inboundAtomIds ?? [])];
      const boundary = query.automatic?.boundary;
      const thread = query.automatic?.nativeThread;
      const timezone = typeof options.timezone === 'function' ? options.timezone() : options.timezone;
      const timeStarted = performance.now();
      const calendar = calendarRecallClause(query.text, viewer.now, timezone);
      const intent = temporalIntent(query.text);
      const dateFilter = query.automatic && calendar?.constrainRecall ? calendar : undefined;
      const calendarMs = performance.now() - timeStarted;
      const baseClause: PrivacyClause = {
        sql: `(${privacyClause.sql}) AND ${learnableAtomSql('a')}
              ${viewerVeto ? `AND ${memoryConsentSql('a', 'viewer')}` : ''} AND (a.expires_at IS NULL OR a.expires_at > ?)
              ${excluded.length > 0 ? `AND a.id NOT IN (${placeholders(excluded.length)})` : ''} ${reviewedEvidence}
              ${boundary ? `AND (a.kind<>'utterance' OR a.scope_key<>? OR
                (a.seq>? AND a.seq NOT IN (SELECT value FROM json_each(?))))` : ''}
              ${thread === undefined ? '' : `AND (a.kind<>'utterance' OR a.scope_key<>? OR
                CASE WHEN a.author_id IS NULL AND json_extract(a.meta,'$.source')='reply.send' THEN EXISTS (
                  SELECT 1 FROM atoms parent WHERE parent.id=json_extract(a.meta,'$.impulseId')
                    AND parent.scope_key=a.scope_key AND parent.visibility=a.visibility AND parent.persona_id IS a.persona_id
                    AND CASE WHEN json_valid(parent.meta) THEN json_extract(parent.meta,'$.threadId') IS ? ELSE 0 END)
                  ELSE json_extract(a.meta,'$.threadId') IS ? END)`}
              ${intent === 'current' ? `AND (a.kind <> 'claim' OR (CASE WHEN json_valid(a.meta) THEN
                COALESCE(json_extract(a.meta,'$.temporal'),'current')='current' AND json_extract(a.meta,'$.openLoop.status') IS NULL ELSE 0 END))` : ''}`,
        params: [...privacyClause.params, ...(viewerVeto ? [viewer.scopeKey] : []), viewer.now, ...excluded,
          ...(boundary ? [query.scopeKey, boundary.floorSeq, JSON.stringify(boundary.excludedSeqs)] : []),
          ...(thread === undefined ? [] : [query.scopeKey, thread, thread])],
      };
      const clause: PrivacyClause = dateFilter ? {
        sql: `${baseClause.sql} AND (${dateFilter.sql})`,
        params: [...baseClause.params, ...dateFilter.params],
      } : baseClause;
      const edgeWall = privacy.clause(viewer, 'l', { visibilityOnly: true });
      const edgeClause = inspection ? {
        sql: `l.scope_key = ? AND (${edgeWall.sql})`, params: [query.scopeKey, ...edgeWall.params],
      } : edgeWall;
      const expansion = loadAliasExpansion(viewer, inspection ? [query.scopeKey] : scopes, query.text);
      const cache: HydrateCache = {
        checked: new Set(),
        allowedBySeq: new Map(),
        supersededIds: new Set(),
      };
      const paths: PathResult[] = [];

      const searchText = query.automatic ? lexicalTokens(query.text).join(' ') : query.text;
      const ftsMatch = query.automatic
        ? quoteFtsTerms([searchText, ...expansion.aliases.map(segmentForFts)].join(' '))
        : buildFtsQuery([query.text, ...expansion.aliases].join(' '));
      const minCosine = query.automatic ? MIN_AUTOMATIC_COSINE : undefined;
      const ftsStarted = performance.now();
      const ftsSeq = ftsSeqs(clause, ftsMatch, candidateLimit);
      const ftsMs = performance.now() - ftsStarted;

      const hotStarted = performance.now();
      const hotSeq = query.embedding
        ? vectorSeqs('vec_atoms_hot', query.embedding, candidateLimit, clause, minCosine)
        : [];
      const hotMs = performance.now() - hotStarted;

      const coldStarted = performance.now();
      const coldSeq = query.embedding
        ? vectorSeqs('vec_atoms_cold', query.embedding, candidateLimit, clause, minCosine)
        : [];
      const coldMs = performance.now() - coldStarted;

      // Batch-hydrate primary paths (fts/hot/cold) in one round-trip before graph expansion.
      const hydrate1Started = performance.now();
      prefetchHydrate(clause, [...ftsSeq, ...hotSeq, ...coldSeq], cache);
      const hydrate1Ms = performance.now() - hydrate1Started;

      paths.push(pathResultFromCache('fts', ftsSeq, cache, ftsMs + hydrate1Ms));
      paths.push(pathResultFromCache('hot', hotSeq, cache, hotMs));
      paths.push(pathResultFromCache('cold', coldSeq, cache, coldMs));

      const seedRows = paths.flatMap((path) => path.rows.slice(0, 2));
      const graphStarted = performance.now();
      const graphStrengths = graphSeqs(seedRows, clause, edgeClause, candidateLimit);
      const graphSeq = [...graphStrengths.keys()];
      const graphMs = performance.now() - graphStarted;

      const aliasStarted = performance.now();
      const aliasSeq = [
        ...(expansion.aliases.length > 0
          ? ftsSeqs(clause, buildFtsQuery(expansion.aliases.join(' ')), candidateLimit)
          : []),
        ...aliasAuthorSeqs(expansion, clause, candidateLimit),
      ];
      const aliasMs = performance.now() - aliasStarted;

      // Batch-hydrate only unseen seqs from graph & alias paths.
      const hydrate2Started = performance.now();
      prefetchHydrate(clause, [...graphSeq, ...aliasSeq], cache);
      const hydrate2Ms = performance.now() - hydrate2Started;

      paths.push(pathResultFromCache('graph', graphSeq, cache, graphMs + hydrate2Ms));
      paths.push(pathResultFromCache('alias', aliasSeq, cache, aliasMs));

      if (calendar) {
        const timeStarted = performance.now();
        // A question about the time period itself can recall by date alone.
        const topicalSeqs = query.automatic && (searchText || expansion.aliases.length)
          ? uniqueNumbers([...ftsSeq, ...hotSeq, ...coldSeq, ...aliasSeq]) : undefined;
        const timeSeq = timeCandidateSeqs(db, baseClause, calendar, candidateLimit, topicalSeqs);
        prefetchHydrate(clause, timeSeq, cache);
        paths.push(pathResultFromCache('time', timeSeq, cache, calendarMs + performance.now() - timeStarted));
      }

      const scores = new Map<number, ScoredAtom>();
      const addedByPath = new Map<RecallPath, number>();
      for (const result of paths) {
        const weight = weights[result.path];
        let added = 0;
        result.rows.forEach((row, rank) => {
          // SQLite lower() is ASCII-only; apply the owner's Unicode-normalized veto before exposing a preview.
          if (viewerVeto && consent.restricted(`${row.content}\n${row.enriched_text ?? ''}`)) return;
          const strength = result.path === 'graph' ? graphStrengths.get(row.seq) ?? 0 : 1;
          const increment = weight * strength / (rrfK + rank + 1);
          if (inspection) {
            let decision = inspection.decisions.get(row.seq);
            if (!decision) {
              decision = {
                seq: row.seq, atomId: row.id, kind: row.kind, scopeKey: row.scope_key as ScopeKey,
                preview: row.content.slice(0, 180), contributions: [], score: 0, outcome: 'temporal',
                ageDays: Math.max(0, Math.floor((viewer.now - row.created_at) / DAY_MS)),
                accessCount: row.access_count, confidence: row.confidence,
                factors: { base: 1, retention: 1, intent: 1, source: 1, date: 1 },
              };
              inspection.decisions.set(row.seq, decision);
            }
            decision.contributions.push({ path: result.path, rank: rank + 1, score: increment });
          }
          const existing = scores.get(row.seq);
          if (existing) {
            existing.score += increment;
            existing.paths.add(result.path);
          } else {
            scores.set(row.seq, { score: increment, paths: new Set([result.path]), row });
            added += 1;
          }
        });
        addedByPath.set(result.path, added);
      }

      const local = query.personaContext?.memoryMode === 'persona' ? [] : Array.from(scores.values())
        .filter(({ row }) => row.kind === 'claim' && row.scope_key === query.scopeKey && row.scope_key === viewer.scopeKey)
        .map(({ row }) => ({ id: row.id, seq: row.seq }));
      const retention = local.length ? retentionFactors(db, query.scopeKey, local, viewer.now) : undefined;
      const weak = query.automatic && weakLexicalOnly(query.text, scores);
      const eligible = new Set<number>();
      for (const [seq, entry] of scores) {
        if (weak) {
          if (inspection) inspection.decisions.get(seq)!.outcome = 'weak';
          continue;
        }
        const { temporal, basis } = classifyTemporalClaim(entry.row.content, memoryMeta(entry.row.meta));
        // A direct request for the current state cannot be answered by an old statement or a plan.
        if (intent === 'current' && temporal !== 'current' && entry.row.kind !== 'directive') continue;
        eligible.add(seq);
        const factors = {
          base: scoreMultiplier(entry, viewer.now),
          retention: retention?.get(entry.row.id) ?? 1,
          intent: intent && intent !== 'current' ? (temporal === intent ? 1.4 : 0.85) : 1,
          source: basis === 'reported' && entry.row.kind === 'claim' ? 0.9 : 1,
          date: entry.paths.has('time') ? 1.25 : 1,
        };
        entry.score = entry.score * factors.base * factors.retention * factors.intent * factors.source * factors.date;
        const decision = inspection?.decisions.get(seq);
        if (decision) {
          decision.factors = factors;
          decision.retentionEligible = retention?.has(entry.row.id) === true;
          decision.score = entry.score;
          decision.outcome = 'rank';
        }
      }

      let ordered = [...scores.entries()].filter(([seq]) => eligible.has(seq)).sort(
        (a, b) => b[1].score - a[1].score || a[0] - b[0],
      );

      // 同作者冲突/过时事实消解：较新的改口让旧事实退出本轮召回。
      const byAuthor = new Map<string, Array<{ seq: number; content: string }>>();
      for (const [seq, entry] of ordered) {
        if (!entry.row.author_id || entry.row.kind !== 'utterance' || memoryMeta(entry.row.meta).origin !== 'inbound'
          || intent === 'past' || intent === 'plan') continue;
        const authorKey = `${entry.row.scope_key}:${entry.row.author_id}`;
        const list = byAuthor.get(authorKey) ?? [];
        list.push({ seq, content: entry.row.content });
        byAuthor.set(authorKey, list);
      }
      if (byAuthor.size > 0) {
        const dropped = new Set<number>();
        for (const list of byAuthor.values()) {
          if (list.length < 2) continue;
          list.sort((a, b) => b.seq - a.seq);
          for (let newer = 0; newer < list.length; newer += 1) {
            const meaning = classifyTemporalClaim(list[newer]!.content, {});
            if (meaning.temporal !== 'current' || meaning.basis === 'reported') continue;
            for (let older = newer + 1; older < list.length; older += 1) {
              if (newerSupersedesOlder(list[older]!.content, list[newer]!.content, query.text)) {
                dropped.add(list[older]!.seq);
              }
            }
          }
        }
        if (dropped.size > 0) {
          ordered = ordered.filter(([seq]) => !dropped.has(seq));
          if (inspection) for (const seq of dropped) inspection.decisions.get(seq)!.outcome = 'corrected';
        }
      }
      const limit = Math.max(1, Math.floor(query.limit ?? 10));
      const hitsBySeq = new Map(ordered.map(([seq, entry]) => {
        const row = entry.row;
        const media = row.kind === 'claim' ? claimMediaText(db, privacy, viewer, {
          scopeKey: row.scope_key as ScopeKey, visibility: row.visibility,
        }, row.media_sha256, row.meta) : '';
        const enrichedText = [row.enriched_text, consent.restricted(media) ? '' : media].filter(Boolean).join('\n  ');
        return [seq, toHit(row, Number(entry.score.toFixed(6)), [...entry.paths], graphStrengths.get(seq), enrichedText)];
      }));
      const reserve = [...hitsBySeq.values()].find(isGraphReserve);
      const diversified = diversify(ordered, limit).map(([seq]) => hitsBySeq.get(seq)!);
      const charBudget = Math.max(0, Math.floor(query.charBudget ?? 2000));
      if (inspection) {
        for (const hit of diversified) inspection.decisions.get(hit.seq)!.outcome = 'budget';
      }
      const { hits, text, truncated } = packRecallHits(diversified, limit, charBudget, reserve, inspection ?
        (hit, line, clipped, reserved) => {
          const decision = inspection.decisions.get(hit.seq)!;
          decision.outcome = clipped ? 'clipped' : 'selected';
          decision.injected = line;
          decision.reserved = reserved;
        } : undefined);
      if (inspection) {
        hits.forEach((hit, index) => { inspection.decisions.get(hit.seq)!.rank = index + 1; });
        if (hits.length === limit && reserve && inspection.decisions.get(reserve.seq)?.reserved) {
          for (const hit of diversified) {
            const decision = inspection.decisions.get(hit.seq)!;
            if (decision.outcome === 'budget') decision.outcome = 'reserved';
          }
        }
      }

      const funnels: RecallFunnel[] = paths.map((result) => ({
        path: result.path,
        candidates: result.candidates,
        allowed: result.allowed,
        added: addedByPath.get(result.path) ?? 0,
        supersededDropped: result.supersededDropped,
        ms: result.ms,
      }));
      const debug: RecallDebug = {
        paths: funnels,
        aliases: expansion.aliases,
        scopes: scopes,
        candidates: paths.reduce((sum, result) => sum + result.candidates, 0),
        allowed: paths.reduce((sum, result) => sum + result.allowed, 0),
        supersededDropped: paths.reduce((sum, result) => sum + result.supersededDropped, 0),
        deduped:
          paths.reduce((sum, result) => sum + result.rows.length, 0) - scores.size,
        final: hits.length,
        truncated: truncated || ordered.length > hits.length,
        charBudget,
        chars: text.length,
        ms: Math.max(0, Number((performance.now() - startedAt).toFixed(3))),
      };

      return { hits, text, debug };
    },
  };
}
