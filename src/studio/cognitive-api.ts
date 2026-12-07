import { error, hasInvalidPathEncoding, matchPath, SCOPE_RE, text, viewerFor } from './routes.ts';
import { parseScopeKey } from '../ledger/privacy.ts';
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
export const LEDGER_ROUTES: readonly StudioRouteSpec[] = Object.freeze([
  { method: 'GET', path: '/api/cognitive/graph', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/atoms/:id/evidence', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/supersede/:linkId/rollback', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/cognitive/supersede/batch/:atomId/rollback', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/reviews', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/reviews/:id/resolve', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/scopes', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/core-blocks', auth: 'session', csrf: 'none' },
  { method: 'PUT', path: '/api/cognitive/core-blocks', auth: 'session', csrf: 'same-origin' },
  { method: 'DELETE', path: '/api/cognitive/core-blocks', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/metrics', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/claims', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/cognitive/claims/:atomId/forget', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/members', auth: 'session', csrf: 'none' },
  { method: 'DELETE', path: '/api/cognitive/members', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/health', auth: 'session', csrf: 'none' },
] satisfies StudioRouteSpec[]);

export const RECALL_ROUTES: readonly StudioRouteSpec[] = Object.freeze([
  { method: 'POST', path: '/api/cognitive/recall-sandbox', auth: 'session', csrf: 'same-origin' },
] satisfies StudioRouteSpec[]);

export const DISTILL_ROUTES: readonly StudioRouteSpec[] = Object.freeze([
  { method: 'POST', path: '/api/cognitive/distill', auth: 'session', csrf: 'same-origin' },
] satisfies StudioRouteSpec[]);

export const COGNITIVE_ROUTES: readonly StudioRouteSpec[] = Object.freeze([
  ...LEDGER_ROUTES, ...RECALL_ROUTES, ...DISTILL_ROUTES,
]);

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
  const { category, sourceTrust, validFrom, validUntil, openLoop: rawLoop } = memoryMeta(String(row.meta ?? '{}'));
  const loop = coreBlockMeta(rawLoop);
  const openLoop = typeof loop?.dueAt === 'number' && (loop.status === 'open' || loop.status === 'resolved')
    ? { dueAt: loop.dueAt, status: loop.status, ...(typeof loop.resolvedAt === 'number' ? { resolvedAt: loop.resolvedAt } : {}) }
    : undefined;
  return {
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
  const recall = options.recall;
  const routes = [
    ...LEDGER_ROUTES,
    ...(recall ? RECALL_ROUTES : []),
    ...(options.distiller ? DISTILL_ROUTES : []),
  ].filter((route) => declaredRoutes.includes(route));

  function graphPayload(request: StudioApiRequest): StudioApiResponse {
    const scopeKey = text(request.query?.scopeKey);
    if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
    const hops = CLAMP(request.query?.hops, 1, 2, 1);
    const maxNodes = CLAMP(request.query?.maxNodes, 1, 300, 100);
    const atSeq = request.query?.atSeq === undefined ? undefined : Number(request.query.atSeq);
    const viewer = viewerFor(scopeKey as ScopeKey);
    const clause = privacy.clause(viewer, 'a');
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
    const atFilter = atSeq !== undefined && Number.isFinite(atSeq) ? ' AND a.seq <= ?' : '';
    const category = request.query?.category;
    const sourceTrust = request.query?.sourceTrust;
    const access = request.query?.access;
    if (category !== undefined && category !== 'episode' && category !== 'open' && category !== 'resolved') return error(400, 'invalid category');
    if (sourceTrust !== undefined && !isMemorySourceTrust(sourceTrust)) return error(400, 'invalid sourceTrust');
    if (access !== undefined && access !== 'accessed' && access !== 'unaccessed') return error(400, 'invalid access');
    const predicates: string[] = [];
    const params: unknown[] = atFilter ? [atSeq] : [];
    // 旧条目的 meta 可能不是合法 JSON，先在 SQL 层隔离再筛选。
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
        CASE WHEN EXISTS (SELECT 1 FROM links l WHERE l.src_id = a.id OR l.dst_id = a.id) THEN 1 ELSE 0 END AS has_edge
       FROM atoms a
       WHERE a.scope_key = ?${graphFilter}
       ORDER BY has_edge DESC,
         CASE
           WHEN a.meta LIKE '%"entityAnchor":true%' THEN 0
           WHEN a.kind = 'claim' THEN 1
           ELSE 2
         END,
         a.seq DESC
       LIMIT ?`,
    ).all(scopeKey, ...params, maxNodes + 1) as Array<Record<string, unknown>>;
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
         ORDER BY l.seq`,
      ).all(...ids, ...ids) as Array<Record<string, unknown>>;
    }
    if (hops === 2) {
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
          `SELECT a.* FROM atoms a WHERE a.id IN (${placeholders})${graphFilter}${semanticFilter ? ' AND a.scope_key = ?' : ''} ORDER BY a.seq DESC LIMIT ?`,
        ).all(...neighborIds, ...params, ...(semanticFilter ? [scopeKey] : []), Math.max(0, maxNodes - visibleRows.length)) as Array<Record<string, unknown>>;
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
          const id = String(row.id);
          const entityAnchor = String(row.meta ?? '').includes('"entityAnchor":true');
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
            label: labelSource.slice(0, GRAPH_LABEL_MAX),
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
            isActive: Number(row.is_active) === 1 && (row.expires_at == null || Number(row.expires_at) > Date.now()),
            ...(row.expires_at != null ? { expiresAt: Number(row.expires_at) } : {}),
            accessCount: Number(row.access_count ?? 0),
            ...graphClaimMetadata(row),
            entityAnchor,
            hasEdge: Number(row.has_edge) === 1,
            degree: degreeByNode.get(id) ?? 0,
            createdAt: Number(row.created_at),
            ...(mediaSha256 ? { mediaSha256 } : {}),
          };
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
    const atom = {
      id: String(row.id), kind: row.kind, scopeKey: row.scope_key, visibility: row.visibility,
      content: String(row.content), seq: Number(row.seq), createdAt: Number(row.created_at), meta,
      ...(row.expires_at != null ? { expiresAt: Number(row.expires_at) } : {}),
      accessCount: Number(row.access_count ?? 0),
      ...(typeof meta.confidence === 'number' ? { confidence: meta.confidence } : {}),
      ...(mediaSha256 ? { mediaSha256 } : {}),
    };
    const links = db.prepare('SELECT * FROM links WHERE src_id = ? OR dst_id = ? ORDER BY seq').all(atomId, atomId) as Array<Record<string, unknown>>;
    const evidence = links
      .filter((link) => link.src_id === atomId && link.relation === 'DERIVED_FROM')
      .map((link) => {
        const source = db.prepare('SELECT * FROM atoms WHERE id = ?').get(String(link.dst_id)) as Record<string, unknown> | undefined;
        if (!source) return undefined;
        // 证据原文再校验一次：跨作用域的 DERIVED_FROM 内容一律不返回。
        if (!privacy.canRead(viewer, atomRecordOf(source))) return undefined;
        return {
          atomId: String(source.id),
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
    return { status: 200, body: { atom, evidence, supersedes } };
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

    if (supersedeAtomId) {
      const target = cognitive.getAtom(supersedeAtomId);
      if (!target) return error(404, 'supersedeAtomId not found');
      if (target.scopeKey !== scopeKey || !cognitive.privacy.canRead(viewer, target)) {
        return error(403, 'supersedeAtomId is outside this scope');
      }
      if (target.kind !== 'claim') return error(400, 'supersedeAtomId must reference a claim');
      if (!target.isActive) return error(409, 'supersedeAtomId is already inactive');
      if (!target.subjectKey) return error(400, 'target claim has no subjectKey');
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
          meta: { manual: true, source: 'studio', sourceTrust: 'admin_explicit' },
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
        meta: { manual: true, source: 'studio', sourceTrust: 'admin_explicit' },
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
      const params = matchPath(route.path, request.path) ?? {};
      switch (`${route.method} ${route.path}`) {
        case 'GET /api/cognitive/graph':
          return graphPayload(request);
        case 'GET /api/cognitive/atoms/:id/evidence':
          return evidencePayload(params.id ?? '', text(request.query?.scopeKey));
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
            `SELECT scope_key, COUNT(*) AS atoms, MAX(created_at) AS lastAt FROM atoms
             WHERE persona_id IS NULL AND scope_key NOT GLOB 'persona:*'
             GROUP BY scope_key ORDER BY lastAt DESC LIMIT 200`,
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
          const removed = cognitive.coreBlocks.remove(scopeKey as ScopeKey, key, personaId);
          return { status: 200, body: { ok: removed, key } };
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
        case 'POST /api/cognitive/recall-sandbox': {
          if (!recall) return error(404, 'route not found');
          const body = request.body ?? {};
          const scopeKey = text(body.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const queryText = text(body.text);
          // 沙盒必须复刻真实召回：有嵌入模型就补上向量，否则热/冷两路恒空，用户会误判"向量召回坏了"。
          let embedding: Float32Array | undefined;
          if (options.embedQuery && queryText.trim()) {
            try {
              const vector = await options.embedQuery(queryText);
              if (vector instanceof Float32Array && vector.length > 0) embedding = vector;
            } catch {
              // 嵌入侧失败不阻断沙盒：降级为 fts/graph/alias 三路，并在响应体里如实标注。
              embedding = undefined;
            }
          }
          const embeddingAvailable = embedding !== undefined;
          const recallQuery = {
            scopeKey: scopeKey as ScopeKey,
            viewer: viewerFor(scopeKey as ScopeKey),
            text: queryText,
            limit: CLAMP(body.limit, 1, 50, 8),
            ...(embedding ? { embedding } : {}),
          };
          const result = await (recall.recallAsync?.(recallQuery, new AbortController().signal) ?? recall.recall(recallQuery));
          return { status: 200, body: { ...result, embeddingAvailable } };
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
