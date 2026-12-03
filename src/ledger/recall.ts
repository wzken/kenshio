import type { Database } from 'better-sqlite3';
import type {
  PersonaContext,
  PrivacyViewer,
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
import { buildFtsQuery } from './indexes.ts';
import { readVectorIndexMarker } from './indexes.ts';
import { createPrivacyWall, MEMBER_ALIAS_TTL_MS } from './privacy.ts';

/**
 * 本地四路同源召回：FTS5 + 热/冷 vec0 + DAG 1 跳 RELATES + 别名扩展，RRF 融合。
 * 所有路径统一过 PrivacyWall、剔除失效 Claim、按字符预算封顶，并产出 Studio 漏斗。
 */

interface AtomRow {
  seq: number;
  id: string;
  scope_key: string;
  visibility: Visibility;
  content: string;
  enriched_text: string | null;
  is_active: number;
  author_id: string | null;
  created_at: number;
}

interface PathResult {
  path: RecallPath;
  ids: number[];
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

function toHit(row: AtomRow, score: number, paths: RecallPath[]): RecallHit {
  return {
    seq: row.seq,
    atomId: row.id,
    scopeKey: row.scope_key as ScopeKey,
    visibility: row.visibility,
    content: row.content,
    ...(row.enriched_text ? { enrichedText: row.enriched_text } : {}),
    score,
    paths,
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

function topicTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const stripped = stripAuthorPrefix(text).toLowerCase();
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
  const privacy = createPrivacyWall(db, { memberAliasTtlMs: options.memberAliasTtlMs });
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
    ...options.weights,
  };

  function hydrate(
    viewer: PrivacyViewer,
    seqs: readonly number[],
    personaContext?: PersonaContext,
  ): { rows: AtomRow[]; candidates: number; allowed: number; supersededDropped: number } {
    const ids = uniqueNumbers(seqs);
    if (ids.length === 0) return { rows: [], candidates: 0, allowed: 0, supersededDropped: 0 };
    const clause = privacy.clause(viewer, 'a', { personaContext });
    const rows = db
      .prepare(
        `SELECT a.seq, a.id, a.scope_key, a.visibility, a.content, a.enriched_text, a.is_active,
                a.author_id, a.created_at
         FROM atoms a WHERE a.seq IN (${placeholders(ids.length)}) AND ${clause.sql}`,
      )
      .all(...ids, ...clause.params) as AtomRow[];
    const bySeq = new Map(rows.map((row) => [row.seq, row]));
    const allowedRows = ids.map((seq) => bySeq.get(seq)).filter((row): row is AtomRow => Boolean(row));

    const atomIds = allowedRows.map((row) => row.id);
    const superseded = new Set<string>();
    if (atomIds.length > 0) {
      const edges = db
        .prepare(
          `SELECT dst_id FROM links WHERE relation = 'SUPERSEDES' AND dst_id IN (${placeholders(atomIds.length)})`,
        )
        .all(...atomIds) as Array<{ dst_id: string }>;
      for (const edge of edges) superseded.add(edge.dst_id);
    }

    const kept = allowedRows.filter((row) => row.is_active === 1 && !superseded.has(row.id));
    return {
      rows: kept,
      candidates: ids.length,
      allowed: allowedRows.length,
      supersededDropped: allowedRows.length - kept.length,
    };
  }

  function pathResult(
    path: RecallPath,
    viewer: PrivacyViewer,
    seqs: readonly number[],
    startedAt: number,
    personaContext?: PersonaContext,
  ): PathResult {
    const hydrated = hydrate(viewer, seqs, personaContext);
    return {
      path,
      ids: hydrated.rows.map((row) => row.seq),
      rows: hydrated.rows,
      candidates: hydrated.candidates,
      allowed: hydrated.allowed,
      supersededDropped: hydrated.supersededDropped,
      ms: Math.max(0, Number((performance.now() - startedAt).toFixed(3))),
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

  function ftsSeqs(query: RecallQuery, text: string, limit: number): number[] {
    const match = buildFtsQuery(text);
    if (!match || !tableExists(db, 'fts_atoms')) return [];
    const clause = privacy.clause(query.viewer, 'a', { personaContext: query.personaContext });
    const rows = db.prepare(
      `SELECT f.rowid AS seq FROM fts_atoms f
       JOIN atoms a ON a.seq = f.rowid
       WHERE fts_atoms MATCH ? AND ${clause.sql}
       ORDER BY bm25(fts_atoms) LIMIT ?`,
    ).all(match, ...clause.params, Math.max(1, Math.min(200, limit))) as Array<{ seq: number }>;
    return rows.map((row) => row.seq);
  }

  function vectorSeqs(
    table: 'vec_atoms_hot' | 'vec_atoms_cold',
    embedding: Float32Array,
    limit: number,
    query: RecallQuery,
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
    const clause = privacy.clause(query.viewer, 'a', { personaContext: query.personaContext });
    try {
      const rows = db
        .prepare(
          `SELECT rowid FROM ${table}
           WHERE embedding MATCH ? AND k = CAST(? AS INTEGER)
             AND rowid IN (SELECT a.seq FROM atoms a WHERE ${clause.sql})
           ORDER BY distance ASC`,
        )
        .all(bytes, Math.min(4096, Math.max(limit * 3, 30)), ...clause.params) as Array<{ rowid: number | bigint }>;
      return rows.map((row) => Number(row.rowid));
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

  function graphSeqs(seedRows: readonly AtomRow[], limit: number): number[] {
    if (seedRows.length === 0) return [];
    const seedIds = seedRows.slice(0, 5).map((row) => row.id);
    const seedSet = new Set(seedIds);
    const links = db
      .prepare(
        `SELECT src_id, dst_id FROM links
         WHERE relation = 'RELATES'
           AND (src_id IN (${placeholders(seedIds.length)}) OR dst_id IN (${placeholders(seedIds.length)}))
         LIMIT 200`,
      )
      .all(...seedIds, ...seedIds) as Array<{ src_id: string; dst_id: string }>;
    const neighborIds = new Set<string>();
    for (const link of links) {
      if (seedSet.has(link.src_id) && !seedSet.has(link.dst_id)) neighborIds.add(link.dst_id);
      if (seedSet.has(link.dst_id) && !seedSet.has(link.src_id)) neighborIds.add(link.src_id);
    }
    if (neighborIds.size === 0) return [];
    const ids = [...neighborIds].slice(0, limit);
    const rows = db
      .prepare(`SELECT id, seq FROM atoms WHERE id IN (${placeholders(ids.length)})`)
      .all(...ids) as Array<{ id: string; seq: number }>;
    const seqById = new Map(rows.map((row) => [row.id, row.seq]));
    return ids.map((id) => seqById.get(id)).filter((seq): seq is number => typeof seq === 'number');
  }

  function aliasAuthorSeqs(expansion: AliasExpansion, viewer: PrivacyViewer, limit: number, personaContext?: PersonaContext): number[] {
    if (expansion.uids.size === 0) return [];
    const uids = [...expansion.uids];
    const clause = privacy.clause(viewer, 'a', { personaContext });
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
    recall(query: RecallQuery): RecallResult {
      const startedAt = performance.now();
      const candidateLimit = Math.max(1, Math.floor(query.candidateLimit ?? defaultCandidateLimit));
      const scopes = privacy.recallScopes(query.viewer);
      const expansion = loadAliasExpansion(query.viewer, scopes, query.text);
      const paths: PathResult[] = [];

      const ftsText = [query.text, ...expansion.aliases].filter((part) => part.trim()).join(' ');
      const ftsStarted = performance.now();
      const ftsSeq = ftsSeqs(query, ftsText, candidateLimit);
      paths.push(pathResult('fts', query.viewer, ftsSeq, ftsStarted, query.personaContext));

      const hotStarted = performance.now();
      const hotSeq = query.embedding
        ? vectorSeqs('vec_atoms_hot', query.embedding, candidateLimit, query)
        : [];
      paths.push(pathResult('hot', query.viewer, hotSeq, hotStarted, query.personaContext));

      const coldStarted = performance.now();
      const coldSeq = query.embedding
        ? vectorSeqs('vec_atoms_cold', query.embedding, candidateLimit, query)
        : [];
      paths.push(pathResult('cold', query.viewer, coldSeq, coldStarted, query.personaContext));

      const seedRows = [...paths[0]!.rows, ...paths[1]!.rows, ...paths[2]!.rows];
      const graphStarted = performance.now();
      paths.push(pathResult('graph', query.viewer, graphSeqs(seedRows, candidateLimit), graphStarted, query.personaContext));

      const aliasStarted = performance.now();
      const aliasSeq = [
        ...(expansion.aliases.length > 0
          ? ftsSeqs(query, expansion.aliases.join(' '), candidateLimit)
          : []),
        ...aliasAuthorSeqs(expansion, query.viewer, candidateLimit, query.personaContext),
      ];
      paths.push(pathResult('alias', query.viewer, aliasSeq, aliasStarted, query.personaContext));

      const scores = new Map<number, { score: number; paths: Set<RecallPath>; row: AtomRow }>();
      const addedByPath = new Map<RecallPath, number>();
      for (const result of paths) {
        const weight = weights[result.path];
        let added = 0;
        result.rows.forEach((row, rank) => {
          const increment = weight / (rrfK + rank + 1);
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

      // 平滑时间新近度：仅做温和加成，不压制高相关长期核心事实。
      if (scores.size > 1) {
        const stamps = [...scores.values()].map((entry) => entry.row.created_at).filter((value) => value > 0);
        if (stamps.length > 1) {
          const newest = Math.max(...stamps);
          const oldest = Math.min(...stamps);
          const span = Math.max(1, newest - oldest);
          for (const entry of scores.values()) {
            const freshness = entry.row.created_at > 0 ? (entry.row.created_at - oldest) / span : 0.5;
            entry.score *= 1 + 0.12 * freshness;
          }
        }
      }

      let ordered = [...scores.entries()].sort(
        (a, b) => b[1].score - a[1].score || a[0] - b[0],
      );

      // 同作者冲突/过时事实消解：较新的改口让旧事实退出本轮召回。
      const byAuthor = new Map<string, Array<{ seq: number; content: string }>>();
      for (const [seq, entry] of ordered) {
        if (!entry.row.author_id) continue;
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
            for (let older = newer + 1; older < list.length; older += 1) {
              if (newerSupersedesOlder(list[older]!.content, list[newer]!.content, query.text)) {
                dropped.add(list[older]!.seq);
              }
            }
          }
        }
        if (dropped.size > 0) ordered = ordered.filter(([seq]) => !dropped.has(seq));
      }
      const limit = Math.max(1, Math.floor(query.limit ?? 10));
      const charBudget = Math.max(0, Math.floor(query.charBudget ?? 2000));
      const hits: RecallHit[] = [];
      let text = '';
      let truncated = false;
      for (const [seq, entry] of ordered.slice(0, limit)) {
        const line = `[${seq}] ${entry.row.content}${entry.row.enriched_text ? `\n  ${entry.row.enriched_text}` : ''}`;
        const next = text ? `${text}\n${line}` : line;
        if (next.length > charBudget) {
          truncated = true;
          if (hits.length === 0 && charBudget > 0) {
            text = line.slice(0, charBudget);
            hits.push(toHit(entry.row, Number(entry.score.toFixed(6)), [...entry.paths]));
          }
          continue;
        }
        text = next;
        hits.push(toHit(entry.row, Number(entry.score.toFixed(6)), [...entry.paths]));
      }
      if (ordered.length > hits.length) truncated = true;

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
        truncated,
        charBudget,
        chars: text.length,
        ms: Math.max(0, Number((performance.now() - startedAt).toFixed(3))),
      };

      return { hits, text, debug };
    },
  };
}
