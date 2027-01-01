import type { Database } from 'better-sqlite3';
import type { PrivacyClause, PrivacyWall, ScopeKey } from '../contracts.ts';
import { LONG_TERM_SOURCE_SQL } from '../ledger/learning-policy.ts';
import { classifyTemporalClaim } from '../ledger/temporal-claim.ts';
import { parseScopeKey } from '../ledger/privacy.ts';
import { eligibleReviewEvidenceSql } from '../ledger/review-evidence.ts';
import { error, viewerFor } from './routes.ts';
import type { StudioApiResponse } from './types.ts';

const MEMBER = /^[A-Za-z0-9_.@-]{1,128}$/;
const DAY = 86_400_000;
const MEMBER_SIZE = 20;
const RECORD_SIZE = 10;
const categories = ['preference', 'identity', 'project_fact', 'correction', 'temporary', 'other'];
const queryKeys = new Set(['scopeKey', 'uid', 'page', 'memberPage', 'q', 'tab', 'category']);
const meta = "(CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END)";
// A membership grant is not a chat record. Use the name on an eligible message, never a nickname
// from another scope, an independent persona or a period in which learning was switched off.
const inbound = `a.kind = 'utterance' AND json_extract(${meta}, '$.origin') = 'inbound'
  AND COALESCE(json_extract(${meta}, '$.sourceTrust'), '') NOT IN ('external_tool', 'model_or_third_party')
  AND a.author_id IS NOT NULL AND trim(a.author_id) <> '' AND instr(a.author_id, char(0)) = 0`;
const groupId = "length(a.author_id) BETWEEN 1 AND 128 AND a.author_id NOT GLOB '*[^A-Za-z0-9_.@-]*'";
const nameSql = `substr(COALESCE(NULLIF(trim(a.author_name), ''), a.author_id), 1, 128)`;

function partition(privacy: PrivacyWall, scopeKey: ScopeKey, now: number): PrivacyClause {
  const viewer = { ...viewerFor(scopeKey), now };
  const wall = privacy.clause(viewer, 'a');
  return {
    sql: `a.scope_key = ? AND a.visibility = ? AND a.persona_id IS NULL AND (${wall.sql})
      AND a.is_active = 1 AND (a.expires_at IS NULL OR a.expires_at > ?) AND ${LONG_TERM_SOURCE_SQL}
      AND ${eligibleReviewEvidenceSql('a')}`,
    params: [scopeKey, viewer.chatType === 'group' ? 'group_shared' : 'private', ...wall.params, now],
  };
}

/** The writer calls this again inside the write transaction. Never authorize from a name/search result. */
export function validPortraitMember(db: Database, privacy: PrivacyWall, scopeKey: ScopeKey, uid: string): boolean {
  const scope = parseScopeKey(scopeKey);
  if (scope?.chatType !== 'group' || scope.network === 'persona' || scopeKey.length > 512
    || typeof uid !== 'string' || !MEMBER.test(uid)) return false;
  const visible = partition(privacy, scopeKey, Date.now());
  return !!db.prepare(`SELECT 1 FROM atoms a WHERE ${visible.sql} AND ${inbound} AND a.author_id = ? LIMIT 1`)
    .get(...visible.params, uid);
}

function directory(db: Database, visible: PrivacyClause, q: string, page: number) {
  // The join projects the name only from the eligible most recently inserted message, not an arbitrary GROUP BY row.
  const data = db.prepare<unknown[], { total: number; members: string }>(`
    WITH authors AS (
      SELECT a.author_id AS uid, count(*) AS messages, max(a.created_at) AS lastAt, max(a.seq) AS latest
      FROM atoms a INDEXED BY idx_atoms_scope_time WHERE ${visible.sql} AND ${inbound} AND ${groupId} GROUP BY a.author_id
    ), matching AS (
      SELECT uid, ${nameSql} AS name, messages, lastAt FROM authors JOIN atoms a ON a.seq = authors.latest
      WHERE instr(lower(${nameSql}), lower(?)) > 0 OR instr(lower(uid), lower(?)) > 0
    )
    SELECT (SELECT count(*) FROM matching) AS total,
      json_group_array(json_object('uid', uid, 'name', name, 'messages', messages, 'lastAt', lastAt)) AS members
    FROM (SELECT * FROM matching ORDER BY lastAt DESC, uid LIMIT ? OFFSET ?)`)
    .get(...visible.params, q, q, MEMBER_SIZE, (page - 1) * MEMBER_SIZE)!;
  return { members: JSON.parse(data.members) as unknown[], memberTotal: data.total, memberPageSize: MEMBER_SIZE };
}

function activity(db: Database, spoken: PrivacyClause, now: number) {
  const buckets = Array.from({ length: 7 }, (_, i) => `count(*) FILTER (WHERE a.created_at > ? AND a.created_at <= ?) AS day${i}`);
  const times = buckets.flatMap((_, i) => [now - (7 - i) * DAY, now - (6 - i) * DAY]);
  const row = db.prepare<unknown[], Record<string, number>>(`SELECT count(*) AS messages,
    min(a.created_at) AS firstAt, max(a.created_at) AS lastAt, count(DISTINCT a.author_id) AS speakers,
    ${buckets.join(', ')} FROM atoms a WHERE ${spoken.sql}`).get(...times, ...spoken.params)!;
  return { messages: row.messages, firstAt: row.firstAt, lastAt: row.lastAt, speakers: row.speakers,
    activity: buckets.map((_, i) => row[`day${i}`]) };
}

function messages(db: Database, spoken: PrivacyClause, page: number) {
  return db.prepare(`SELECT a.id, a.seq, a.created_at AS createdAt, a.author_id AS uid, ${nameSql} AS name,
    substr(a.content, 1, 1200) AS content, length(a.content) > 1200 AS truncated
    FROM atoms a WHERE ${spoken.sql} ORDER BY a.created_at DESC, a.seq DESC LIMIT ? OFFSET ?`)
    .all(...spoken.params, RECORD_SIZE, (page - 1) * RECORD_SIZE);
}

interface Fact {
  temporal: string | null;
  id: string; seq: number; content: string; createdAt: number; expiresAt: number | null;
  category: string; trust: string; sources: number; distinctAuthors: number; author: string | null;
}

function facts(db: Database, visible: PrivacyClause, uid: string | undefined, category: string | undefined, page: number, includePage: boolean) {
  const prefix = uid && `user:${uid}:`;
  // A group assertion is associated with a person only by its exact, unambiguous subject. A quote by
  // another person is reported as such. Never classify all facts in a private conversation as self-disclosure.
  const member = prefix ? `AND instr(a.subject_key, ?) = 1 AND trim(substr(a.subject_key, ?)) <> ''
    AND instr(substr(a.subject_key, ?), ':') = 0 AND instr(a.subject_key, char(0)) = 0` : '';
  const memberParams = prefix ? [prefix, prefix.length + 1, prefix.length + 1] : [];
  const filter = category ? 'WHERE category = ?' : '';
  const read = db.prepare<unknown[], { counts: string; items: string }>(`
    WITH candidates AS (
      SELECT a.id, a.created_at, a.seq, a.expires_at,
        CASE WHEN json_extract(${meta}, '$.category') IN ('preference','identity','project_fact','correction','temporary')
          THEN json_extract(${meta}, '$.category') ELSE 'other' END AS category,
        json_extract(${meta}, '$.sourceTrust') AS trust
      FROM atoms a WHERE ${visible.sql} AND a.kind = 'claim' AND trim(a.content) <> ''
        AND COALESCE(json_extract(${meta}, '$.entityAnchor'),0)=0 AND COALESCE(json_extract(${meta}, '$.portrait'),0)=0
        AND COALESCE(json_extract(${meta}, '$.forgotten'),0)=0 AND a.subject_key NOT GLOB 'episode:*'
        AND json_extract(${meta}, '$.sourceTrust') IN ('admin_explicit','inbound_private','inbound_group','model_or_third_party')
        ${member}
    ), qualified AS MATERIALIZED (
      SELECT c.*, count(a.id) AS sources, count(DISTINCT a.author_id) AS distinctAuthors, min(a.author_id) AS author
      FROM candidates c LEFT JOIN links l ON l.src_id = c.id AND l.relation = 'DERIVED_FROM'
      LEFT JOIN atoms a ON a.id = l.dst_id AND a.scope_key = l.scope_key AND a.visibility = l.visibility
        AND ${visible.sql} AND ${inbound}
      GROUP BY c.id HAVING count(l.dst_id) = count(a.id) AND (c.trust = 'admin_explicit' OR count(a.id) > 0)
    )
    SELECT (SELECT json_group_object(category, n) FROM (SELECT category, count(*) AS n FROM qualified GROUP BY category)) AS counts,
      json_group_array(json_object('id', f.id, 'seq', f.seq, 'content', substr(b.content,1,4000),
        'createdAt', f.created_at, 'expiresAt', f.expires_at, 'category', f.category, 'trust', f.trust,
        'temporal', CASE WHEN json_valid(b.meta) THEN CASE json_extract(b.meta,'$.openLoop.status')
          WHEN 'open' THEN 'plan' WHEN 'resolved' THEN 'past' ELSE json_extract(b.meta,'$.temporal') END END,
        'sources', f.sources, 'distinctAuthors', f.distinctAuthors, 'author', f.author)) AS items
    FROM (SELECT * FROM qualified ${filter} ORDER BY created_at DESC, seq DESC LIMIT ? OFFSET ?) f
      JOIN atoms b ON b.id = f.id`)
    .get(...visible.params, ...memberParams, ...visible.params, ...(category ? [category] : []),
      includePage ? RECORD_SIZE : 0, (page - 1) * RECORD_SIZE)!;
  const counts: Record<string, number> = JSON.parse(read.counts);
  const rows: Fact[] = JSON.parse(read.items);
  // Keep links as the outer loop. Otherwise SQLite may scan the entire conversation by timestamp for each card.
  const quotes = db.prepare(`SELECT a.id, a.seq, a.created_at AS createdAt, ${nameSql} AS name, a.author_id AS uid,
    substr(a.content,1,500) AS content, length(a.content) > 500 AS truncated
    FROM links l INDEXED BY idx_links_src_relation CROSS JOIN atoms a ON a.id = l.dst_id
    WHERE l.src_id = ? AND l.relation = 'DERIVED_FROM' AND l.visibility = a.visibility AND l.scope_key = a.scope_key
      AND ${visible.sql} AND ${inbound} ORDER BY a.created_at DESC, a.seq DESC LIMIT 5`);
  const items = rows.map(({ distinctAuthors, author, trust, temporal, ...fact }) => {
    const meaning = classifyTemporalClaim(fact.content, { temporal, sourceTrust: trust });
    const direct = uid && trust === 'inbound_group' && distinctAuthors === 1 && author === uid;
    const source = meaning.basis === 'reported' ? 'reported' : trust === 'admin_explicit' ? 'manual' : direct ? 'self' : uid ? 'reported' : 'conversation';
    return { ...fact, ...meaning, source, evidence: fact.sources ? quotes.all(fact.id, ...visible.params) : [] };
  });
  return { counts, items, count: Object.values(counts).reduce((total, n) => total + n, 0) };
}

export function memoryPortraits(db: Database, privacy: PrivacyWall, query: Record<string, string | undefined>, now: number): StudioApiResponse {
  const { scopeKey, uid, q = '', page = '1', memberPage = '1', tab = 'facts', category } = query;
  const scope = parseScopeKey(scopeKey);
  if (!scope || scope.network === 'persona' || !scopeKey || scopeKey.length > 512 || Object.keys(query).some(key => !queryKeys.has(key))
    || Object.values(query).some(value => value !== undefined && typeof value !== 'string')
    || ![page, memberPage].every(n => /^[1-9]\d{0,5}$/.test(n)) || q.length > 128 || q.includes('\0')
    || !['facts', 'messages', 'directory'].includes(tab) || (category !== undefined && (!categories.includes(category) || tab !== 'facts'))
    || (uid !== undefined && (!MEMBER.test(uid) || tab === 'directory'))
    || (scope.chatType !== 'group' && (uid !== undefined || q || tab === 'directory' || memberPage !== '1'))) {
    return error(400, '画像仅能按具体会话和有效成员查询');
  }
  const visible = partition(privacy, scopeKey as ScopeKey, now);
  const body = db.transaction(() => {
    const isGroup = scope.chatType === 'group';
    const members = isGroup ? directory(db, visible, q.trim(), Number(memberPage)) : undefined;
    if (tab === 'directory') return { scopeKey, ...members };
    const spoken = {
      sql: `${visible.sql} AND ${inbound}${isGroup ? ` AND ${groupId}` : ''}${uid ? ' AND a.author_id = ?' : ''}`,
      params: uid ? [...visible.params, uid] : visible.params,
    };
    const stats = activity(db, spoken, now);
    if (uid && !stats.messages) return;
    const name = uid ? db.prepare<unknown[], { name: string }>(`SELECT ${nameSql} AS name FROM atoms a
      WHERE ${spoken.sql} ORDER BY a.seq DESC LIMIT 1`).get(...spoken.params)?.name : undefined;
    const related = facts(db, visible, uid, category, Number(page), tab === 'facts');
    return { scopeKey, uid, name, ...members, summary: { ...stats, facts: related.count }, categories: related.counts,
      total: tab === 'messages' ? stats.messages : category ? related.counts[category] ?? 0 : related.count,
      pageSize: RECORD_SIZE, items: tab === 'messages' ? messages(db, spoken, Number(page)) : related.items };
  })();
  return body ? { status: 200, body, headers: { 'Cache-Control': 'no-store' } } : error(404, '当前群聊没有该成员可用的发言记录');
}
