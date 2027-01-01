import { error, hasInvalidPathEncoding, matchPath, SCOPE_RE, text, viewerFor } from './routes.ts';
import { memoryPage } from './memory-page.ts';
import { memoryOverview } from './memory-overview.ts';
import { memoryPortraits } from './memory-portraits.ts';
import { memoryEval } from './memory-eval.ts';
import { memoryCost } from './memory-cost.ts';
import { memoryGuide } from './memory-guide.ts';
import { memoryQuality } from './memory-quality.ts';
import { memoryMaintenance } from './memory-maintenance.ts';
import { connection } from './connection.ts';
import { care } from './care.ts';
import { retention } from './retention.ts';
import { dreamCenter } from './dream-center.ts';
import { recallLab } from './recall-lab.ts';
import { portraitFields, isPortraitClaim } from './portrait-fields.ts';
import { messageStats } from './message-stats.ts';
import { parseScopeKey } from '../ledger/privacy.ts';
import { classifyTemporalClaim, claimTimeHint } from '../ledger/temporal-claim.ts';
import { reservedMemberKey } from '../ledger/member-portrait.ts';
import { PERSONA_ROUTES, handlePersonaRequest } from './persona-api.ts';
import { visibleMediaImage } from '../ledger/claim-media.ts';
import crypto from 'node:crypto';
import type {
  AtomRecord,
  CoreBlock,
  PrivacyViewer,
  ScopeKey,
  TurnTraceRecord,
  Visibility,
} from '../contracts.ts';
import { listMemoryReviews } from '../ledger/review-queue.ts';
import { memoryReviewCard, resolveMemoryReview } from '../ledger/review-resolution.ts';
import { SupersedeRollbackConflict } from '../ledger/supersede.ts';
import { isMemorySourceTrust, memoryMeta } from '../ledger/source-trust.ts';
import type { CognitiveApiOptions, StudioApi, StudioApiRequest, StudioApiResponse, StudioRouteSpec } from './types.ts';

/** `/api/cognitive/*` 按插件声明，由 check-api-wiring 检查前端调用。 */
export const CONVERSATION_ROUTES: readonly StudioRouteSpec[] = Object.freeze([
  ...PERSONA_ROUTES,
  { method: 'GET', path: '/api/cognitive/message-stats', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/memories', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/memory-overview', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/graph', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/atoms/:id/evidence', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/scopes', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/metrics', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/members', auth: 'session', csrf: 'none' },
  { method: 'DELETE', path: '/api/cognitive/members', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/health', auth: 'session', csrf: 'none' },
] satisfies StudioRouteSpec[]);

const MANAGEMENT_ROUTES: readonly StudioRouteSpec[] = Object.freeze([
  { method: 'GET', path: '/api/cognitive/memory-guide', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/memory-guide', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/memory-quality', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/memory-quality', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/memory-maintenance', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/memory-maintenance', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/memory-eval', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/memory-eval', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/memory-cost', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/connection', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/connection', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/care', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/care', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/retention', auth: 'session', csrf: 'none' },
  { method: 'PUT', path: '/api/cognitive/retention', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/dream-center', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/dream-center', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/portraits', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/portrait-fields', auth: 'session', csrf: 'none' },
  { method: 'PUT', path: '/api/cognitive/portrait-fields', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/cognitive/supersede/:linkId/rollback', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/cognitive/supersede/batch/:atomId/rollback', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/reviews', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/reviews/:id/resolve', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/core-blocks', auth: 'session', csrf: 'none' },
  { method: 'PUT', path: '/api/cognitive/core-blocks', auth: 'session', csrf: 'same-origin' },
  { method: 'DELETE', path: '/api/cognitive/core-blocks', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/cognitive/claims', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/cognitive/claims/:atomId/forget', auth: 'session', csrf: 'same-origin' },
] satisfies StudioRouteSpec[]);

export const LEDGER_ROUTES = Object.freeze([...CONVERSATION_ROUTES, ...MANAGEMENT_ROUTES]);

export const RECALL_ROUTES: readonly StudioRouteSpec[] = Object.freeze([
  { method: 'POST', path: '/api/cognitive/recall-lab', auth: 'session', csrf: 'same-origin' },
] satisfies StudioRouteSpec[]);

export const DISTILL_ROUTES: readonly StudioRouteSpec[] = Object.freeze([
  { method: 'POST', path: '/api/cognitive/distill', auth: 'session', csrf: 'same-origin' },
] satisfies StudioRouteSpec[]);

export const MEMORY_ROUTES = Object.freeze([...MANAGEMENT_ROUTES, ...RECALL_ROUTES, ...DISTILL_ROUTES]);
export const COGNITIVE_ROUTES = Object.freeze([...CONVERSATION_ROUTES, ...MEMORY_ROUTES]);

const CORE_BLOCK_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const CLAMP = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
};

/** 核心块可见性必须与作用域自洽：群作用域写 private、私聊作用域写 group_shared 都读不回来。 */
function visibilityReadableInScope(scopeKey: string, visibility: Visibility): boolean {
  const scope = parseScopeKey(scopeKey);
  return scope !== undefined && (visibility === 'public' || visibility === (scope.chatType === 'group' ? 'group_shared' : 'private'));
}

function visibilityOf(value: unknown, scopeKey: string): Visibility | undefined {
  if (value === 'public' || value === 'group_shared' || value === 'private') return value;
  if (value !== undefined && value !== null && value !== '') return undefined;
  const scope = parseScopeKey(scopeKey);
  if (!scope) return undefined;
  return scope.chatType === 'group' ? 'group_shared' : 'private';
}

/** meta 只接受纯对象；数组 / 标量 / 非法 JSON 一律 400，避免把字符串硬塞进 JSON 列。 */
function coreBlockMeta(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * 把 atoms 行还原成 `PrivacyWall.canRead` 需要的记录形状。
 * `canRead` 同时检查可见性、作用域和人格分区，
 * 其余字段按行原样映射，避免为了过墙而伪造一个"看起来可信"的对象。
 */
function atomRecordOf(row: Record<string, unknown>): AtomRecord {
  return {
    seq: Number(row.seq),
    id: String(row.id),
    kind: String(row.kind) as AtomRecord['kind'],
    scopeKey: String(row.scope_key) as ScopeKey,
    ...(row.persona_id != null ? { personaId: String(row.persona_id) } : {}),
    visibility: String(row.visibility) as AtomRecord['visibility'],
    content: String(row.content),
    anchors: String(row.anchors ?? '').split(/\s+/).filter(Boolean),
    meta: {},
    isActive: Number(row.is_active ?? 1) === 1 && (row.expires_at == null || Number(row.expires_at) > Date.now()),
    ...(row.expires_at != null ? { expiresAt: Number(row.expires_at) } : {}),
    createdAt: Number(row.created_at),
  };
}

/** 图谱节点标签上限：与既有的 `content.slice(0, 80)` 保持一致，避免前端二次截断。 */
const GRAPH_LABEL_MAX = 80;

/** 换行/连续空白压成单空格：图谱标签里出现换行会直接压线。 */
function cleanGraphText(raw: unknown): string {
  return String(raw ?? '').replace(/\s+/g, ' ').trim();
}

function graphClaimMetadata(row: Record<string, unknown>) {
  if (row.kind !== 'claim') return {};
  const meta = memoryMeta(String(row.meta ?? '{}'));
  const { category, confidence, sourceTrust, validFrom, validUntil, openLoop: rawLoop } = meta;
  const loop = coreBlockMeta(rawLoop);
  const openLoop = typeof loop?.dueAt === 'number' && (loop.status === 'open' || loop.status === 'resolved')
    ? { dueAt: loop.dueAt, status: loop.status, ...(typeof loop.resolvedAt === 'number' ? { resolvedAt: loop.resolvedAt } : {}) }
    : undefined;
  return {
    ...classifyTemporalClaim(String(row.content), meta),
    ...(reservedMemberKey(String(row.subject_key)) ? { memberField: true } : {}),
    ...(typeof meta.temporalSourceAt === 'number' ? { temporalSourceAt: meta.temporalSourceAt } : {}),
    ...(category !== 'episode' && typeof validFrom === 'number' && typeof validUntil === 'number' && validFrom <= validUntil
      ? { eventWindow: { from: validFrom, until: validUntil } } : {}),
    ...(typeof category === 'string' && category.length <= 64 ? { category } : {}),
    ...(typeof confidence === 'number' && confidence >= 0 && confidence <= 1 ? { confidence } : {}),
    ...(row.last_access_at != null ? { lastAccessedAt: Number(row.last_access_at) } : {}),
    ...(category === 'episode' && typeof validFrom === 'number' && typeof validUntil === 'number'
      ? { episode: { validFrom, validUntil } }
      : {}),
    ...(openLoop ? { openLoop } : {}),
    ...(isMemorySourceTrust(sourceTrust) ? { sourceTrust } : {}),
  };
}

/**
 * 把 `content` / `subject_key` 解析成可读人名：
 * 命中本群 `member_aliases`（uid → 昵称）则用昵称，否则原样返回。
 * 只做一次 `qq:` 前缀剥离，命中失败就保留原值——绝不做模糊匹配。
 */
function resolveGraphName(raw: unknown, aliasByUid: ReadonlyMap<string, string>): string | undefined {
  const value = cleanGraphText(raw);
  if (!value) return undefined;
  const direct = aliasByUid.get(value);
  if (direct) return direct;
  const stripped = value.replace(/^qq:/i, '').trim();
  return aliasByUid.get(stripped) ?? value;
}

function coreBlockFromRow(row: Record<string, unknown>): CoreBlock {
  return {
    scopeKey: String(row.scope_key) as ScopeKey,
    ...(row.persona_id != null ? { personaId: String(row.persona_id) } : {}),
    key: String(row.key),
    visibility: row.visibility as CoreBlock['visibility'],
    label: String(row.label),
    content: String(row.content),
    revision: Number(row.revision),
    updatedAt: Number(row.updated_at),
    meta: row.meta ? (JSON.parse(String(row.meta)) as Record<string, unknown>) : {},
  };
}

export function createCognitiveApi(options: CognitiveApiOptions, declaredRoutes = COGNITIVE_ROUTES): StudioApi {
  const { db } = options;
  if (!options.cognitive) return { routes: [], handle: async () => error(503, 'cognitive service unavailable') };
  const cognitive = options.cognitive;
  const privacy = cognitive.privacy;
  const learning = cognitive.longTermMode === 'full';
  const recall = learning || cognitive.longTermMode === 'readonly' ? options.recall : undefined;
  const routes = [
    ...LEDGER_ROUTES,
    ...(recall ? RECALL_ROUTES : []),
    ...(learning && options.distiller ? DISTILL_ROUTES : []),
  ].filter((route) => declaredRoutes.includes(route));

  const tools = new Map<string, (opts: CognitiveApiOptions, req: StudioApiRequest) => StudioApiResponse | Promise<StudioApiResponse>>([
    ['/api/cognitive/recall-lab', recallLab], ['/api/cognitive/dream-center', dreamCenter],
    ['/api/cognitive/retention', retention], ['/api/cognitive/connection', connection], ['/api/cognitive/care', care],
    ['/api/cognitive/memory-eval', memoryEval], ['/api/cognitive/memory-cost', memoryCost],
    ['/api/cognitive/memory-guide', memoryGuide], ['/api/cognitive/memory-quality', memoryQuality],
    ['/api/cognitive/memory-maintenance', memoryMaintenance],
  ]);

  function nodePresenter(viewer: PrivacyViewer, now: number, labelLimit: number) {
    const scopeKey = viewer.scopeKey;
    // 本群别名映射：严格 `scope_key = ?`，绝不跨群读取成员昵称。
    // `ORDER BY last_seen DESC` + 首见即锁，保证同一 uid 取最近一次使用的昵称。
    const aliasByUid = new Map<string, string>();
    const aliasRows = db
      .prepare(
        `SELECT uid, alias FROM member_aliases
         WHERE scope_key = ? ORDER BY last_seen DESC LIMIT 500`,
      )
      .all(scopeKey) as Array<{ uid: string; alias: string }>;
    for (const row of aliasRows) {
      const uid = String(row.uid ?? '').trim();
      const alias = String(row.alias ?? '').trim();
      if (uid && alias && !aliasByUid.has(uid)) aliasByUid.set(uid, alias);
    }
    return (row: Record<string, unknown>, degree = 0) => {
      const id = String(row.id);
      const entityAnchor = memoryMeta(String(row.meta ?? '{}')).entityAnchor === true;
      const subjectName = resolveGraphName(row.subject_key, aliasByUid);
      // 实体锚点：`content` 本身即实体名，命中本群别名则换成群昵称，再退到 `subject_key`；
      // 其余类型：展示清洗换行后的正文摘要。两者皆空时才留空，由前端兜底 `类型 #seq`。
      const labelSource = entityAnchor
        ? resolveGraphName(row.content, aliasByUid) ?? cleanGraphText(row.subject_key)
        : cleanGraphText(row.content) || cleanGraphText(row.subject_key);
      const authorId = row.author_id === null || row.author_id === undefined
        ? undefined
        : cleanGraphText(row.author_id);
      const authorRole = authorId ? 'user' : 'bot';
      const authorName = resolveGraphName(row.author_name ?? authorId, aliasByUid)
        ?? (authorRole === 'user' ? authorId : 'Bot');
      const mediaSha256 = visibleMediaImage(db, privacy, viewer, atomRecordOf(row), row.media_sha256);
      return {
        id,
        atomId: id,
        label: labelSource.slice(0, labelLimit),
        ...(subjectName ? { subjectName } : {}),
        ...(String(row.kind) === 'utterance'
          ? {
              authorRole,
              ...(authorId ? { authorId } : {}),
              ...(authorName ? { authorName } : {}),
            }
          : {}),
        kind: row.kind,
        scopeKey: row.scope_key,
        visibility: row.visibility,
        seq: Number(row.seq),
        isActive: Number(row.is_active) === 1 && (row.expires_at == null || Number(row.expires_at) > now),
        ...(row.expires_at != null ? { expiresAt: Number(row.expires_at) } : {}),
        accessCount: Number(row.access_count ?? 0),
        ...graphClaimMetadata(row),
        entityAnchor,
        hasEdge: Number(row.has_edge) === 1,
        degree,
        createdAt: Number(row.created_at),
        ...(mediaSha256 ? { mediaSha256 } : {}),
      };
    };
  }

  // Graph and list share eligibility, but only the graph is capped at 300 nodes.
  function graphPayload(request: StudioApiRequest, list = false): StudioApiResponse {
    const scopeKey = text(request.query?.scopeKey);
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    const hops = CLAMP(request.query?.hops, 1, 2, 1);
    const maxNodes = CLAMP(request.query?.maxNodes, 1, 300, 100);
    const atSeq = request.query?.atSeq === undefined ? undefined : Number(request.query.atSeq);
    const viewer = viewerFor(scopeKey as ScopeKey);
    const clause = privacy.clause(viewer, 'a');
    const now = Date.now();
    const graphNode = nodePresenter(viewer, now, list ? 320 : GRAPH_LABEL_MAX);
    const focus = request.query?.focusAtomId;
    if (focus !== undefined && (!focus.trim() || focus.length > 256)) return error(400, 'invalid focusAtomId');
    if (request.query?.personaId !== undefined) return error(400, 'shared partition only');
    if (atSeq !== undefined && (!Number.isSafeInteger(atSeq) || atSeq < 0)) return error(400, 'invalid atSeq');
    const atFilter = atSeq !== undefined && Number.isFinite(atSeq) ? ' AND a.seq <= ?' : '';
    const category = request.query?.category;
    const sourceTrust = request.query?.sourceTrust;
    const access = request.query?.access;
    if (category !== undefined && category !== 'episode' && category !== 'open' && category !== 'resolved') return error(400, 'invalid category');
    if (sourceTrust !== undefined && !isMemorySourceTrust(sourceTrust)) return error(400, 'invalid sourceTrust');
    if (access !== undefined && access !== 'accessed' && access !== 'unaccessed') return error(400, 'invalid access');
    const predicates: string[] = [];
    const params: unknown[] = atFilter ? [atSeq] : [];
    // 筛选条件不能因损坏的非结构化元数据而破坏整页。
    const metadata = "CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END";
    if (category === 'episode') {
      predicates.push(`json_extract(${metadata}, '$.category') = 'episode'
        AND json_type(${metadata}, '$.validFrom') IN ('integer', 'real')
        AND json_type(${metadata}, '$.validUntil') IN ('integer', 'real')`);
    } else if (category !== undefined) {
      predicates.push(`json_extract(${metadata}, '$.openLoop.status') = ?
        AND json_type(${metadata}, '$.openLoop.dueAt') IN ('integer', 'real')`);
      params.push(category);
    }
    if (sourceTrust !== undefined) {
      predicates.push(`json_extract(${metadata}, '$.sourceTrust') = ?`);
      params.push(sourceTrust);
    }
    if (access) predicates.push(access === 'accessed' ? 'a.access_count > 0' : 'a.access_count = 0');
    const semanticFilter = predicates.length ? ` AND a.kind = 'claim' AND ${predicates.join(' AND ')}` : '';
    const graphFilter = `${atFilter}${semanticFilter} AND ${clause.sql}`;
    params.push(...clause.params);
    const edgeVisibility = privacy.clause(viewer, 'l', { visibilityOnly: true });
    const otherVisibility = privacy.clause(viewer, 'o');
    // Keep the two endpoint probes separate. A correlated OR otherwise scans
    // the entire scope's link index once per atom in a large graph.
    const directions = ['src', 'dst'] as const;
    const hasEdge = `EXISTS (${directions.map(side => `SELECT 1 FROM links l INDEXED BY idx_links_${side}_relation
      JOIN atoms o ON o.id = l.${side === 'src' ? 'dst' : 'src'}_id
      WHERE l.${side}_id=a.id AND l.scope_key=a.scope_key AND o.scope_key=a.scope_key
      AND ${edgeVisibility.sql} AND ${otherVisibility.sql}${atFilter ? ' AND o.seq <= ?' : ''}`).join(' UNION ALL ')})`;
    const edgeParams = directions.flatMap(() => [...edgeVisibility.params, ...otherVisibility.params, ...(atFilter ? [atSeq] : [])]);
    if (list) {
      return memoryPage(db, request.query ?? {}, now, { sql: `a.scope_key = ?${graphFilter}`, params: [scopeKey, ...params] },
        { sql: hasEdge, params: edgeParams }, row => graphNode(row));
    }
    // Space Lens 优先选“有边节点 + claim/实体锚点”，再用近期孤立节点填满额度。
    // 这样大群不会被最近的 utterance 占满导致图谱看不到关系。
    const totalNodes = Number(
      (db.prepare(
        `SELECT COUNT(*) AS c FROM atoms a WHERE a.scope_key = ?${graphFilter}`,
      ).get(scopeKey, ...params) as { c: number }).c,
    );
    // atSeq 滑块的合法上界：不受 maxNodes 截断影响。
    const maxSeq = Number(
      (db.prepare(
        `SELECT COALESCE(MAX(a.seq), 0) AS seq FROM atoms a WHERE a.scope_key = ? AND ${clause.sql}`,
      ).get(scopeKey, ...clause.params) as { seq: number }).seq,
    );
    const rows = db.prepare(
      `SELECT a.*,
        ${hasEdge} AS has_edge
       FROM atoms a
       WHERE a.scope_key = ?${graphFilter}
       ORDER BY ${focus ? '(a.id = ?) DESC,' : ''} has_edge DESC,
         CASE
           WHEN a.meta LIKE '%"entityAnchor":true%' THEN 0
           WHEN a.kind = 'claim' THEN 1
           ELSE 2
         END,
         a.seq DESC
       LIMIT ?`,
    ).all(...edgeParams, scopeKey, ...params, ...(focus ? [focus] : []), maxNodes + 1) as Array<Record<string, unknown>>;
    let truncated = rows.length > maxNodes;
    const visibleRows = rows.slice(0, maxNodes);
    const ids = new Set(visibleRows.map((row) => String(row.id)));
    let links: Array<Record<string, unknown>> = [];
    if (ids.size > 0) {
      const placeholders = [...ids].map(() => '?').join(',');
      links = db.prepare(
        `SELECT l.* FROM links l
         JOIN atoms s ON s.id = l.src_id
         JOIN atoms d ON d.id = l.dst_id
         WHERE (l.src_id IN (${placeholders}) OR l.dst_id IN (${placeholders}))
           AND l.scope_key=? AND s.scope_key=l.scope_key AND d.scope_key=l.scope_key
           AND s.persona_id IS NULL AND d.persona_id IS NULL AND ${edgeVisibility.sql}
         ORDER BY l.seq`,
      ).all(...ids, ...ids, scopeKey, ...edgeVisibility.params) as Array<Record<string, unknown>>;
    }
    if (hops === 2 && visibleRows.length < maxNodes) {
      const neighborIds = new Set<string>();
      for (const link of links) {
        const src = String(link.src_id), dst = String(link.dst_id);
        if (ids.has(src) && !ids.has(dst)) neighborIds.add(dst);
        if (ids.has(dst) && !ids.has(src)) neighborIds.add(src);
      }
      if (neighborIds.size > 0) {
        const placeholders = [...neighborIds].map(() => '?').join(',');
        // 邻居是 2 跳扩展，同样受时间回溯约束：漏掉 atFilter 会把 atSeq 之后的未来节点混进历史视图。
        const neighbors = db.prepare(
          `SELECT a.* FROM atoms a WHERE a.id IN (${placeholders})${graphFilter} AND a.scope_key = ? ORDER BY a.seq DESC LIMIT ?`,
        ).all(...neighborIds, ...params, scopeKey, Math.max(0, maxNodes - visibleRows.length)) as Array<Record<string, unknown>>;
        for (const row of neighbors) {
          if (visibleRows.length >= maxNodes) { truncated = true; break; }
          visibleRows.push(row);
          ids.add(String(row.id));
        }
      }
    }
    const finalIds = new Set(visibleRows.map((row) => String(row.id)));
    links = links.filter((link) => finalIds.has(String(link.src_id)) && finalIds.has(String(link.dst_id)));
    // 度数：只统计**当前返回集合内**的连边，供前端按 `mapData(degree, …)` 放大节点。
    const degreeByNode = new Map<string, number>();
    for (const link of links) {
      const src = String(link.src_id);
      const dst = String(link.dst_id);
      degreeByNode.set(src, (degreeByNode.get(src) ?? 0) + 1);
      degreeByNode.set(dst, (degreeByNode.get(dst) ?? 0) + 1);
    }
    return {
      status: 200,
      body: {
        nodes: visibleRows.map((row) => {
          return graphNode(row, degreeByNode.get(String(row.id)) ?? 0);
        }),
        edges: links.map((link) => ({
          id: String(link.seq),
          linkId: String(link.seq),
          src: String(link.src_id),
          dst: String(link.dst_id),
          relation: String(link.relation),
          kind: String(link.relation),
          weight: Number(link.weight),
          ...(link.evidence ? { evidence: String(link.evidence) } : {}),
        })),
        meta: { hops, maxNodes, truncated, totalNodes, maxSeq, ...(Number.isFinite(atSeq) ? { atSeq } : {}) },
      },
    };
  }

  function evidencePayload(atomId: string, scopeKey: string): StudioApiResponse {
    // 作用域是授权依据，不是筛选条件：缺参数直接拒，绝不能退化成"读全库"。
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    const viewer = viewerFor(scopeKey as ScopeKey);
    const row = db.prepare('SELECT * FROM atoms WHERE id = ?').get(atomId) as Record<string, unknown> | undefined;
    if (!row) return error(404, 'atom not found');
    const self = atomRecordOf(row);
    // 双条件：请求作用域必须就是该原子的作用域，且必须通过隐私墙（visibility + scope_key）。
    if (self.scopeKey !== scopeKey || !privacy.canRead(viewer, self)) {
      return error(403, 'atom is not visible in this scope');
    }
    let meta: Record<string, unknown> = {};
    try {
      const parsed = row.meta ? JSON.parse(String(row.meta)) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
    } catch {
      meta = {};
    }
    const mediaSha256 = visibleMediaImage(db, privacy, viewer, self, row.media_sha256);
    delete meta.inboundMediaShas;
    delete meta.relatedMediaShas;
    delete meta.rejectedMediaShas;
    const atom = {
      id: String(row.id), kind: row.kind, scopeKey: row.scope_key, visibility: row.visibility,
      ...graphClaimMetadata(row),
      content: String(row.content), seq: Number(row.seq), createdAt: Number(row.created_at), meta,
      anchors: self.anchors,
      ...(row.subject_key ? { subjectKey: String(row.subject_key) } : {}),
      ...(row.expires_at != null ? { expiresAt: Number(row.expires_at) } : {}),
      accessCount: Number(row.access_count ?? 0),
      ...(typeof meta.confidence === 'number' ? { confidence: meta.confidence } : {}),
      ...(mediaSha256 ? { mediaSha256 } : {}),
    };
    const visibleLink = privacy.clause(viewer, 'l', { visibilityOnly: true });
    const visiblePeer = privacy.clause(viewer, 'peer');
    const links = db.prepare(`SELECT l.* FROM links l
      JOIN atoms peer ON peer.id=CASE WHEN l.src_id=? THEN l.dst_id ELSE l.src_id END
      WHERE (l.src_id=? OR l.dst_id=?) AND l.scope_key=? AND peer.scope_key=l.scope_key
      AND ${visibleLink.sql} AND ${visiblePeer.sql} ORDER BY l.seq`)
      .all(atomId, atomId, atomId, scopeKey, ...visibleLink.params, ...visiblePeer.params) as Array<Record<string, unknown>>;
    const evidence = links
      .filter((link) => link.src_id === atomId && link.relation === 'DERIVED_FROM')
      .map((link) => {
        const source = db.prepare('SELECT * FROM atoms WHERE id = ?').get(String(link.dst_id)) as Record<string, unknown> | undefined;
        if (!source) return undefined;
        // 证据原文再校验一次：跨作用域的 DERIVED_FROM 内容一律不返回。
        if (source.scope_key !== scopeKey || !privacy.canRead(viewer, atomRecordOf(source))) return undefined;
        return {
          atomId: String(source.id),
          seq: Number(source.seq), createdAt: Number(source.created_at), kind: String(source.kind),
          ...(source.kind === 'utterance' && source.author_id ? { authorId: String(source.author_id),
            ...(source.author_name ? { authorName: String(source.author_name) } : {}) } : {}),
          content: String(source.content),
          relation: String(link.relation),
          linkId: String(link.seq),
        };
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    const supersedes = links
      .filter((link) => link.dst_id === atomId && link.relation === 'SUPERSEDES')
      .map((link) => ({ linkId: String(link.seq), src: link.src_id, dst: link.dst_id, relation: link.relation,
        mergeBatch: memoryMeta(String(link.meta)).mergeBatch === 1 || Boolean(db.prepare(`SELECT 1 FROM links
          WHERE src_id = ? AND relation = 'SUPERSEDES' AND seq <> ? LIMIT 1`).get(link.src_id, link.seq)) }));
    // A time line is a history of statements about this exact topic, not proof of a transition.
    const timeline = row.kind === 'claim' && row.subject_key ? db.prepare<unknown[], Record<string, unknown>>(`
      SELECT peer.id, peer.seq, peer.content, peer.meta, peer.subject_key, peer.kind, peer.created_at,
        peer.is_active, peer.expires_at, peer.superseded_at
      FROM atoms peer WHERE peer.scope_key=? AND peer.visibility=? AND peer.subject_key=? AND peer.kind='claim'
        AND ${visiblePeer.sql} ORDER BY peer.created_at DESC, peer.seq DESC LIMIT 30`)
      .all(scopeKey, self.visibility, row.subject_key, ...visiblePeer.params).map(item => ({
        id: item.id, seq: item.seq, content: String(item.content).slice(0, 320), createdAt: item.created_at,
        isActive: atomRecordOf(item).isActive, expiresAt: item.expires_at, supersededAt: item.superseded_at,
        ...graphClaimMetadata(item),
      })) : [];
    return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: { atom, evidence, supersedes, timeline } };
  }

  function documentKeywords(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean).slice(0, 32);
  }

  function documentSources(value: unknown, scopeKey: ScopeKey, viewer: PrivacyViewer): string[] | StudioApiResponse {
    if (!Array.isArray(value)) return [];
    const ids: string[] = [];
    for (const item of value.slice(0, 32)) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const atom = cognitive.getAtom(item.trim());
      if (!atom) return error(400, 'sourceAtomId not found');
      if (atom.scopeKey !== scopeKey || !cognitive.privacy.canRead(viewer, atom)) {
        return error(403, 'sourceAtomId is outside this scope');
      }
      ids.push(atom.id);
    }
    return ids;
  }

  function claimPayload(request: StudioApiRequest): StudioApiResponse {
    const body = request.body ?? {};
    const scopeKey = text(body.scopeKey) as ScopeKey;
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    const content = text(body.content).trim();
    if (!content) return error(400, 'content is required');
    if (content.length > 4000) return error(400, 'content is too long (max 4000)');
    const viewer = viewerFor(scopeKey);
    const sources = documentSources(body.sourceAtomIds, scopeKey, viewer);
    if (!Array.isArray(sources)) return sources;
    const anchors = documentKeywords(body.anchors);
    const supersedeAtomId = text(body.supersedeAtomId).trim();
    if (body.temporal !== undefined && !claimTimeHint(body.temporal)) return error(400, '无效的时间性质');
    const manualMeta = { manual: true, source: 'studio', sourceTrust: 'admin_explicit',
      ...(body.temporal !== undefined ? { temporal: body.temporal } : {}) };

    if (supersedeAtomId) {
      const target = cognitive.getAtom(supersedeAtomId);
      if (!target) return error(404, 'supersedeAtomId not found');
      if (target.scopeKey !== scopeKey || !cognitive.privacy.canRead(viewer, target)) {
        return error(403, 'supersedeAtomId is outside this scope');
      }
      if (target.kind !== 'claim') return error(400, 'supersedeAtomId must reference a claim');
      if (!target.isActive) return error(409, 'supersedeAtomId is already inactive');
      if (!target.subjectKey) return error(400, 'target claim has no subjectKey');
      if (isPortraitClaim(target.meta) || reservedMemberKey(target.subjectKey)) return error(409, '请在画像管理中修改成员画像字段');
      if (classifyTemporalClaim(target.content, target.meta).temporal === 'current'
        && classifyTemporalClaim(content, manualMeta).temporal !== 'current') {
        return error(409, '计划或过去的情况不能直接替换当前记录，请单独录入');
      }
      try {
        const result = cognitive.supersede({
          scopeKey,
          visibility: target.visibility,
          content,
          subjectKey: target.subjectKey,
          ...(anchors.length > 0 ? { anchors } : {}),
          ...(sources.length > 0 ? { sourceAtomIds: sources } : {}),
          targetAtomId: target.id,
          expiresAt: target.expiresAt,
          meta: manualMeta,
          evidence: 'manual claim via Studio',
        });
        options.backfill?.kick(result.claim.seq);
        return {
          status: 200,
          body: { atom: result.claim, superseded: result.superseded, links: result.edges },
        };
      } catch (err) {
        return error(409, err instanceof Error ? err.message : 'supersede failed');
      }
    }

    const visibility = visibilityOf(body.visibility, scopeKey);
    if (!visibility) return error(400, 'invalid visibility');
    if (!visibilityReadableInScope(scopeKey, visibility)) {
      return error(400, 'visibility is not readable in this scope');
    }
    const subjectKey = text(body.subjectKey).trim()
      || `manual:${crypto.createHash('sha1').update(`${scopeKey}\0${content}`).digest('hex').slice(0, 16)}`;
    try {
      const atom = cognitive.appendClaim({
        scopeKey,
        visibility,
        content,
        subjectKey,
        ...(anchors.length > 0 ? { anchors } : {}),
        ...(sources.length > 0 ? { sourceAtomIds: sources } : {}),
        meta: manualMeta,
      });
      options.backfill?.kick(atom.seq);
      return { status: 200, body: { atom, superseded: [], links: [] } };
    } catch (err) {
      return error(400, err instanceof Error ? err.message : 'claim write failed');
    }
  }

  /**
   * 手工遗忘：只走 `SUPERSEDES + tombstone`，绝不物理删除 atoms。
   * 返回 linkId 供前端提示与二次确认回滚；tombstone 自身保持 inactive，不会重新进入召回。
   */
  function forgetPayload(request: StudioApiRequest, atomId: string): StudioApiResponse {
    const body = request.body ?? {};
    const scopeKey = text(body.scopeKey || request.query?.scopeKey) as ScopeKey;
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    const row = db.prepare('SELECT * FROM atoms WHERE id = ?').get(atomId) as Record<string, unknown> | undefined;
    if (!row) return error(404, 'atom not found');
    const self = atomRecordOf(row);
    // 与 evidence 同一授权口径：作用域必须精确匹配，且必须过隐私墙（visibility + scope_key）。
    if (self.scopeKey !== scopeKey || !privacy.canRead(viewerFor(scopeKey), self)) {
      return error(403, 'atom is not visible in this scope');
    }
    if (self.kind !== 'claim') return error(400, 'only claims can be forgotten');
    if (reservedMemberKey(String(row.subject_key))) return error(409, '请在画像管理中清空该字段');
    const reason = text(body.reason).trim().slice(0, 200);
    try {
      const result = cognitive.forgetClaim({
        atomId,
        scopeKey,
        ...(reason ? { reason } : {}),
      });
      const link = result.edges.find((edge) => edge.relation === 'SUPERSEDES');
      return {
        status: 200,
        body: {
          ok: true,
          atomId,
          linkId: link ? String(link.seq) : '',
          tombstoneAtomId: result.claim.id,
          tombstoneSeq: result.claim.seq,
          supersededAt: result.claim.supersededAt ?? null,
        },
      };
    } catch (err) {
      return error(409, err instanceof Error ? err.message : 'forget failed');
    }
  }

  async function distillPayload(request: StudioApiRequest): Promise<StudioApiResponse> {
    const scopeKey = text(request.body?.scopeKey) as ScopeKey;
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    if (!options.distiller) {
      return {
        status: 200,
        body: {
          ok: false,
          skipped: 'unavailable',
          message: '未配置记忆蒸馏模型：请在「模型与路由」为 distill 绑定模型后再试。',
        },
      };
    }
    try {
      const result = await options.distiller.distill(scopeKey);
      if (result.claims + result.supersedes > 0) options.backfill?.kick();
      const message = result.ok
        ? `蒸馏完成：处理 ${result.processed} 条，新增 ${result.claims} 条，更替 ${result.supersedes} 条。`
        : result.skipped === 'empty'
          ? '没有待蒸馏的新消息。'
          : result.skipped === 'budget'
            ? '今日蒸馏预算已用尽，请明日再试。'
            : result.skipped === 'backoff'
              ? '蒸馏正在退避窗口内，请稍后再试。'
              : `蒸馏失败：${result.error ?? '未知错误'}`;
      return { status: 200, body: { ...result, message } };
    } catch (err) {
      return { status: 200, body: { ok: false, error: err instanceof Error ? err.message : String(err), message: '蒸馏失败，请查看服务端日志。' } };
    }
  }

  function membersPayload(request: StudioApiRequest): StudioApiResponse {
    const scopeKey = text(request.query?.scopeKey) as ScopeKey;
    if (parseScopeKey(scopeKey)?.chatType !== 'group') return error(400, 'group scopeKey is required');
    return { status: 200, body: { members: cognitive.listGroupMembers(scopeKey) } };
  }

  function revokeMemberPayload(request: StudioApiRequest): StudioApiResponse {
    const body = request.body ?? {};
    const scopeKey = text(body.scopeKey || request.query?.scopeKey) as ScopeKey;
    if (parseScopeKey(scopeKey)?.chatType !== 'group') return error(400, 'group scopeKey is required');
    const uid = text(body.uid || request.query?.uid).trim();
    if (!uid) return error(400, 'uid is required');
    const removed = cognitive.withdrawGroupMembership(uid, scopeKey);
    return { status: 200, body: { ok: true, removed } };
  }

  function healthPayload(request: StudioApiRequest): StudioApiResponse {
    const scopeKey = text(request.query?.scopeKey) as ScopeKey;
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    const health = cognitive.scopeHealth(scopeKey);
    return {
      status: 200,
      body: {
        ...health,
        backfill: {
          available: Boolean(options.backfill),
          running: options.backfill?.running === true,
        },
      },
    };
  }

  return {
    routes,
    async handle(request: StudioApiRequest): Promise<StudioApiResponse> {
      if (hasInvalidPathEncoding(request.path)) return error(400, 'invalid path encoding');
      const route = routes.find((item) => item.method === request.method && matchPath(item.path, request.path));
      if (!route) {
        const methodMismatch = routes.some((item) => matchPath(item.path, request.path));
        return error(methodMismatch ? 405 : 404, methodMismatch ? 'method not allowed' : 'route not found');
      }
      // 管理员仍可核对历史、撤销授权、遗忘和回滚；禁止新增或批准长期事实。
      if (!learning && (
        route.path === '/api/cognitive/claims'
        || (route.method === 'PUT' && route.path === '/api/cognitive/portrait-fields')
        || (route.method === 'PUT' && route.path === '/api/cognitive/core-blocks')
        || (route.path === '/api/cognitive/reviews/:id/resolve' && request.body?.action === 'approve')
      )) return error(403, '长期记忆写入已关闭');
      const params = matchPath(route.path, request.path) ?? {};
      const tool = tools.get(route.path);
      if (tool) {
        try {
          const response = await tool(options, request);
          return { ...response, headers: { ...response.headers, 'Cache-Control': 'no-store' } };
        } catch {
          return error(500, '记忆服务未能完成请求，请检查当前设置与数据状态。');
        }
      }
      if (route.path.startsWith('/api/cognitive/personas')) {
        try {
          return handlePersonaRequest(cognitive, route, { ...request, params }, options.personaTools);
        } catch {
          return { status: 500, body: { ok: false, error: '人格操作失败，请检查仓库状态后重试。' } };
        }
      }
      switch (`${route.method} ${route.path}`) {
        case 'GET /api/cognitive/memory-overview':
          return memoryOverview(db, privacy, request.query ?? {}, Date.now());
        case 'GET /api/cognitive/portraits':
          return memoryPortraits(db, privacy, request.query ?? {}, Date.now());
        case 'GET /api/cognitive/portrait-fields':
        case 'PUT /api/cognitive/portrait-fields':
          return portraitFields(db, cognitive, request, options.backfill);
        case 'GET /api/cognitive/message-stats':
          return messageStats(db, privacy, request.query?.range ?? '24h');
        case 'GET /api/cognitive/memories':
        case 'GET /api/cognitive/graph':
          return db.transaction(() => graphPayload(request, route.path === '/api/cognitive/memories'))();
        case 'GET /api/cognitive/atoms/:id/evidence':
          return db.transaction(() => evidencePayload(params.id ?? '', text(request.query?.scopeKey)))();
        case 'GET /api/cognitive/reviews': {
          const scopeKey = text(request.query?.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const status = request.query?.status ?? 'pending';
          if (status !== 'pending' && status !== 'approved' && status !== 'rejected' && status !== 'stale') return error(400, 'invalid review status');
          const caller = viewerFor(scopeKey as ScopeKey);
          const personaId = text(request.query?.personaId).trim() || null;
          const reviews = listMemoryReviews(db, caller, personaId, status).map((review) => memoryReviewCard(db, review, caller));
          return { status: 200, body: { reviews } };
        }
        case 'POST /api/cognitive/reviews/:id/resolve': {
          const scopeKey = text(request.body?.scopeKey ?? request.query?.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const action = request.body?.action;
          if (action !== 'approve' && action !== 'reject') return error(400, 'action must be approve or reject');
          const caller = viewerFor(scopeKey as ScopeKey);
          const personaId = text(request.body?.personaId ?? request.query?.personaId).trim() || null;
          const status = resolveMemoryReview(db, { id: params.id ?? '', caller, personaId, action });
          if (status === 'missing') return error(404, 'review not found');
          if (status === 'resolved' || status === 'stale') return error(409, status === 'stale' ? 'review is stale' : 'review already resolved');
          if (status === 'approved') options.backfill?.kick();
          return { status: 200, body: { status } };
        }
        case 'POST /api/cognitive/supersede/batch/:atomId/rollback': {
          const scopeKey = text(request.body?.scopeKey ?? request.query?.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const merged = cognitive.getAtom(params.atomId ?? '');
          const personaId = text(request.body?.personaId ?? request.query?.personaId).trim();
          const context = personaId ? { personaContext: { personaId, memoryMode: 'persona' as const } } : undefined;
          if (!merged) return error(404, 'merge batch not found');
          if (merged.scopeKey !== scopeKey || !privacy.canRead(viewerFor(scopeKey as ScopeKey), merged, context)) {
            return error(403, 'merge batch is not visible in this scope');
          }
          try {
            return { status: 200, body: { ok: true, result: cognitive.rollbackSupersedeBatch(merged.id) } };
          } catch (err) {
            if (err instanceof SupersedeRollbackConflict) return error(409, err.message);
            throw err;
          }
        }
        case 'POST /api/cognitive/supersede/:linkId/rollback': {
          const seq = Number(params.linkId);
          if (!Number.isInteger(seq) || seq <= 0) return error(400, 'linkId must be a positive integer');
          // 回滚是写操作：必须指明作用域，且只能回滚该作用域内的 SUPERSEDES 边。
          const scopeKey = text(request.body?.scopeKey) || text(request.query?.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const link = db
            .prepare('SELECT seq, relation, scope_key, src_id, dst_id FROM links WHERE seq = ?')
            .get(seq) as { seq: number; relation: string; scope_key: string; src_id: string; dst_id: string } | undefined;
          if (!link) return error(404, 'link not found');
          if (link.relation !== 'SUPERSEDES') return error(400, 'only SUPERSEDES links can be rolled back');
          if (link.scope_key !== scopeKey) return error(403, 'link is not in this scope');
          const viewer = viewerFor(scopeKey as ScopeKey);
          const personaId = text(request.body?.personaId ?? request.query?.personaId).trim();
          const context = personaId ? { personaContext: { personaId, memoryMode: 'persona' as const } } : undefined;
          const source = cognitive.getAtom(link.src_id);
          const target = cognitive.getAtom(link.dst_id);
          if (!source || !target || !privacy.canRead(viewer, source, context) || !privacy.canRead(viewer, target, context)) {
            return error(403, 'link is not visible in this scope');
          }
          try {
            const result = cognitive.rollbackSupersede(seq);
            return { status: 200, body: { ok: result.restored, result } };
          } catch (err) {
            if (err instanceof SupersedeRollbackConflict) return error(409, err.message);
            throw err;
          }
        }
        case 'GET /api/cognitive/scopes': {
          // LIMIT 必须有：atoms 是 append-only，无界 GROUP BY 会在请求线程里同步阻塞事件循环。
          const rows = db.prepare(
            `SELECT scope_key, SUM(n) AS atoms, MAX(last_seen) AS lastAt FROM (
               SELECT scope_key, COUNT(*) AS n, MAX(created_at) AS last_seen FROM atoms
               WHERE persona_id IS NULL AND scope_key NOT GLOB 'persona:*' GROUP BY scope_key
               UNION ALL
               SELECT scope_key, 0, MAX(updated_at) FROM core_blocks WHERE persona_id IS NULL
                 AND ((scope_key GLOB '*:group:*' AND visibility='group_shared')
                   OR (scope_key GLOB '*:private:*' AND visibility='private')) AND scope_key NOT GLOB 'persona:*'
                 AND key IN ('profile:summary','profile:name','profile:interests','profile:boundaries','procedural:rules')
               GROUP BY scope_key
             ) GROUP BY scope_key ORDER BY lastAt DESC, scope_key LIMIT 200`,
          ).all() as Array<{ scope_key: string; atoms: number; lastAt: number }>;
          return { status: 200, body: { scopes: rows.map((row) => ({ scopeKey: row.scope_key, atoms: Number(row.atoms), lastAt: Number(row.lastAt) })) } };
        }
        case 'GET /api/cognitive/core-blocks': {
          // 核心块是高敏画像（群概况/成员画像）：必须指明作用域，不能退化成全库读取。
          const scopeKey = text(request.query?.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const rawPersona = request.query?.personaId;
          const personaId = text(rawPersona).trim() || undefined;
          if (rawPersona != null && !personaId) return error(400, 'invalid personaId');
          if (personaId && !db.prepare('SELECT 1 FROM personas WHERE id = ?').get(personaId)) return error(400, 'invalid personaId');
          const viewer = viewerFor(scopeKey as ScopeKey);
          const clause = privacy.clause(viewer, 'b', { personaContext: personaId ? { personaId, memoryMode: 'persona' } : undefined });
          const rows = db
            .prepare(`SELECT b.* FROM core_blocks b WHERE b.scope_key = ? AND ${clause.sql} ORDER BY b.key`)
            .all(scopeKey, ...clause.params) as Array<Record<string, unknown>>;
          return { status: 200, body: { blocks: rows.map(coreBlockFromRow) } };
        }
        case 'PUT /api/cognitive/core-blocks': {
          const body = request.body ?? {};
          const scopeKey = text(body.scopeKey);
          const key = text(body.key).trim();
          if (!SCOPE_RE.test(scopeKey) || !CORE_BLOCK_KEY_RE.test(key)) return error(400, 'scopeKey/key required');
          const personaId = text(body.personaId).trim() || undefined;
          if (personaId && !db.prepare('SELECT 1 FROM personas WHERE id = ?').get(personaId)) return error(400, 'invalid personaId');
          if (body.personaId != null && !personaId) return error(400, 'invalid personaId');
          const meta = coreBlockMeta(body.meta);
          if (!meta) return error(400, 'meta must be a JSON object');
          if (JSON.stringify(meta).length > 16_384) return error(400, 'meta is too large (max 16KB)');
          const visibility = visibilityOf(body.visibility, scopeKey);
          if (!visibility) return error(400, 'invalid visibility');
          if (!visibilityReadableInScope(scopeKey, visibility)) {
            return error(400, 'visibility is not readable in this scope');
          }
          const content = text(body.content);
          if (content.length > 20_000) return error(400, 'content is too long (max 20000)');
          const label = (text(body.label).trim() || key).slice(0, 120);
          const expected = body.expectedRevision === undefined ? undefined : Number(body.expectedRevision);
          if (expected !== undefined && (!Number.isInteger(expected) || expected < 0)) {
            return error(400, 'expectedRevision must be a non-negative integer');
          }
          try {
            const block = cognitive.coreBlocks.upsert({
              scopeKey: scopeKey as ScopeKey,
              personaId,
              key,
              visibility,
              label,
              content,
              meta,
              ...(expected !== undefined ? { expectedRevision: expected } : {}),
            });
            return { status: 200, body: { block } };
          } catch (err) {
            const message = err instanceof Error ? err.message : 'core block write failed';
            if (message === 'portrait field locked') return error(409, '此字段已在画像管理中锁定，请先解锁');
            return /revision conflict/.test(message) ? error(409, 'revision conflict') : error(400, message);
          }
        }
        case 'DELETE /api/cognitive/core-blocks': {
          const body = request.body ?? {};
          const scopeKey = text(body.scopeKey || request.query?.scopeKey);
          const key = text(body.key || request.query?.key).trim();
          if (!SCOPE_RE.test(scopeKey) || !CORE_BLOCK_KEY_RE.test(key)) return error(400, 'scopeKey/key required');
          const rawPersona = body.personaId ?? request.query?.personaId;
          const personaId = text(rawPersona).trim() || undefined;
          if (rawPersona != null && !personaId) return error(400, 'invalid personaId');
          if (personaId && !db.prepare('SELECT 1 FROM personas WHERE id = ?').get(personaId)) return error(400, 'invalid personaId');
          const viewer = viewerFor(scopeKey as ScopeKey);
          const clause = privacy.clause(viewer, 'b', { personaContext: personaId ? { personaId, memoryMode: 'persona' } : undefined });
          const visible = db
            .prepare(`SELECT 1 AS hit FROM core_blocks b WHERE b.scope_key = ? AND b.key = ? AND ${clause.sql}`)
            .get(scopeKey, key, ...clause.params);
          if (!visible) {
            const exists = db
              .prepare('SELECT 1 AS hit FROM core_blocks WHERE scope_key = ? AND key = ? AND persona_id IS ?')
              .get(scopeKey, key, personaId ?? null);
            return exists ? error(403, 'core block is not visible in this scope') : error(404, 'core block not found');
          }
          try {
            const removed = cognitive.coreBlocks.remove(scopeKey as ScopeKey, key, personaId);
            return { status: 200, body: { ok: removed, key } };
          } catch (cause) {
            if (cause instanceof Error && cause.message === 'portrait field locked') return error(409, '此字段已在画像管理中锁定，请先解锁');
            return error(500, '无法确认核心块状态，请刷新核对');
          }
        }
        case 'GET /api/cognitive/metrics': {
          const scopeKey = text(request.query?.scopeKey);
          if (scopeKey && !SCOPE_RE.test(scopeKey)) return error(400, 'invalid scopeKey');
          const days = CLAMP(request.query?.days, 1, 365, 7);
          const since = Date.now() - days * 24 * 60 * 60 * 1000;
          const rows = db.prepare(
            `SELECT id, outcome, started_at, segment_tokens, cached_tokens, prompt_tokens, completion_tokens
             FROM turn_traces WHERE outcome != 'replayed' AND started_at >= ?
             ${scopeKey ? 'AND scope_key = ?' : ''}
             ORDER BY started_at DESC LIMIT 20000`,
          ).all(...(scopeKey ? [since, scopeKey] : [since])) as Array<Record<string, unknown>>;
          const samples = rows.reverse().map((row) => ({
            traceId: String(row.id),
            outcome: String(row.outcome),
            startedAt: Number(row.started_at),
            segmentTokens: JSON.parse(String(row.segment_tokens)) as TurnTraceRecord['segmentTokens'],
            cachedTokens: Number(row.cached_tokens),
            promptTokens: Number(row.prompt_tokens),
            completionTokens: Number(row.completion_tokens),
          }));
          const totals = samples.reduce(
            (acc, sample) => ({
              cachedTokens: acc.cachedTokens + sample.cachedTokens,
              promptTokens: acc.promptTokens + sample.promptTokens,
              completionTokens: acc.completionTokens + sample.completionTokens,
            }),
            { cachedTokens: 0, promptTokens: 0, completionTokens: 0 },
          );
          return { status: 200, body: { samples, totals } };
        }
        case 'POST /api/cognitive/claims':
          return claimPayload(request);
        case 'POST /api/cognitive/claims/:atomId/forget':
          return forgetPayload(request, params.atomId ?? '');
        case 'POST /api/cognitive/distill':
          return distillPayload(request);
        case 'GET /api/cognitive/members':
          return membersPayload(request);
        case 'DELETE /api/cognitive/members':
          return revokeMemberPayload(request);
        case 'GET /api/cognitive/health':
          return healthPayload(request);
        default:
          return error(404, 'route not found');
      }
    },
  };
}
