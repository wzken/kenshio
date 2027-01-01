import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { PrivacyClause, PrivacyWall, ScopeKey } from '../contracts.ts';
import {
  CONNECTION_LIMIT, MEMBER_ID, appointmentClause, connectionCareUsed, connectionClause, connectionHours, connectionScope, connectionSources,
  connectionStop, connectionTopic, connectionVersion, explicitState, readConnectionBook, saveConnectionBook,
  releaseConnectionItem, revokeConnectionCare, connectionSourceRows, type ConnectionBook, type ConnectionItem, type ConnectionSource,
} from '../ledger/connection.ts';
import { LONG_TERM_SOURCE_SQL } from '../ledger/learning-policy.ts';
import { memoryConsentSnapshot, memoryConsentText } from '../ledger/memory-consent.ts';
import { companionPaused, hasCompanionConsent } from '../ledger/companion-consent.ts';
import { eligibleReviewEvidenceSql } from '../ledger/review-evidence.ts';
import { error, viewerFor } from './routes.ts';
import type { CognitiveApiOptions, StudioApiRequest, StudioApiResponse } from './types.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PER_PAGE = 15;
const headers = { 'Cache-Control': 'no-store' };
const fail = (status: number, reason: string) => ({ ...error(status, reason), headers });

function summary(db: Database, visible: PrivacyClause, now: number) {
  const days = Array.from({ length: 14 }, (_, i) => `count(*) FILTER (WHERE a.created_at>? AND a.created_at<=?) AS n${i}`);
  const bounds = days.flatMap((_, i) => [now - (14 - i) * DAY, now - (13 - i) * DAY]);
  const row = db.prepare<unknown[], Record<string, number>>(`SELECT min(a.created_at) AS firstAt, max(a.created_at) AS lastAt,
    count(*) AS messages, count(DISTINCT a.author_id) AS speakers, ${days.join(',')}
    FROM atoms a WHERE ${visible.sql}`).get(...bounds, ...visible.params)!;
  return { firstAt: row.firstAt, lastAt: row.lastAt, messages: row.messages, speakers: row.speakers,
    activity: days.map((_, i) => row[`n${i}`]) };
}

// The reply must actually identify this inbound impulse. Adjacency alone is not a relationship.
function replies(db: Database, privacy: PrivacyWall, scopeKey: ScopeKey, sources: ConnectionSource[], now: number) {
  if (!sources.length) return new Map<string, unknown>();
  const viewer = viewerFor(scopeKey);
  const wall = privacy.clause(viewer, 'a');
  const meta = `(CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END)`;
  const rows = db.prepare<unknown[], { impulse: string; id: string; seq: number; content: string; at: number }>(`
    SELECT json_extract(${meta},'$.impulseId') AS impulse, a.id, a.seq, substr(a.content,1,400) AS content,
      a.created_at AS at FROM atoms a
    WHERE a.scope_key=? AND a.visibility=? AND a.persona_id IS NULL AND (${wall.sql}) AND a.kind='utterance'
      AND a.created_at<=? AND a.is_active=1 AND a.author_id IS NULL AND ${LONG_TERM_SOURCE_SQL}
      AND json_extract(${meta},'$.source')='reply.send' AND ${eligibleReviewEvidenceSql('a')}
      AND json_extract(${meta},'$.impulseId') IN (SELECT value FROM json_each(?))
    ORDER BY a.seq DESC LIMIT 200`).all(scopeKey, viewer.chatType === 'private' ? 'private' : 'group_shared',
    ...wall.params, now, JSON.stringify(sources.map(item => item.id)));
  return new Map(rows.reverse().map(({ impulse, ...reply }) => [impulse, reply]));
}

interface Selection {
  db: Database; privacy: PrivacyWall; scopeKey: ScopeKey; personal: boolean; uid?: string; now: number;
  page: number; q: string; visible: PrivacyClause; book: ConnectionBook;
}

// Apply the same Unicode veto before counting and paginating, not just to the
// final page. Read only bounded batches of wall-approved rows in this transaction.
function timelineClause(db: Database, scopeKey: ScopeKey, visible: PrivacyClause): PrivacyClause {
  const { topics, restricted } = memoryConsentSnapshot(db, scopeKey);
  if (!topics.length) return visible;
  const denied: number[] = [];
  const batch = db.prepare<unknown[], { seq: number; text: string }>(`SELECT a.seq, ${memoryConsentText('a')} AS text
    FROM atoms a WHERE ${visible.sql} AND a.seq>? ORDER BY a.seq LIMIT 256`);
  let cursor = 0;
  for (;;) {
    const rows = batch.all(...visible.params, cursor);
    for (const { seq, text } of rows) if (restricted(text)) denied.push(seq);
    if (rows.length < 256) break;
    cursor = rows.at(-1)!.seq;
  }
  return denied.length ? { sql: `(${visible.sql}) AND a.seq NOT IN (SELECT value FROM json_each(?))`,
    params: [...visible.params, JSON.stringify(denied)] } : visible;
}

function project({ db, scopeKey, personal, uid, now, page, q, privacy, visible, book }: Selection) {
  if (personal) visible = timelineClause(db, scopeKey, visible);
  const info = summary(db, visible, now);
  if (uid && !info.messages) return fail(404, '暂无该成员可核实的发言');
  const matching = `${visible.sql}${q ? ' AND (instr(lower(a.content),lower(?)) OR instr(lower(a.author_name),lower(?)) OR instr(lower(a.author_id),lower(?)))' : ''}`;
  const params = q ? [...visible.params, q, q, q] : visible.params;
  const total = q ? db.prepare<unknown[], { n: number }>(`SELECT count(*) AS n FROM atoms a WHERE ${matching}`).get(...params)!.n : info.messages;
  const offset = (page - 1) * PER_PAGE;
  const rows = offset >= total ? [] : connectionSourceRows(db, {
    sql: `${matching} ORDER BY a.created_at DESC, a.seq DESC LIMIT ? OFFSET ?`, params: [...params, PER_PAGE, offset],
  });
  const saved = connectionSources(db, visible, book.items.map(item => item.sourceId));
  const replyMap = replies(db, privacy, scopeKey, [...rows, ...saved.values()], now);
  const bySource = new Map(book.items.map(item => [item.sourceId, item]));
  const describe = (row: ConnectionSource) => {
    const item = bySource.get(row.id);
    const topic = personal && !row.truncated ? connectionTopic(row.content) : undefined;
    const state = personal && !row.truncated && (!topic || item?.until) ? explicitState(row.content) : undefined;
    const eligible = !!(state || topic);
    const stop = eligible ? connectionStop(db, privacy, scopeKey, now, row, !!state) : undefined;
    const expired = !!(item?.until && item.until <= now);
    const inactive = !!(expired || item?.closedAt || stop);
    const referenceUntil = item?.until ?? (topic && item ? item.savedAt + 7 * DAY : undefined);
    const care = item?.care;
    return { ...row, reply: replyMap.get(row.id), state, topic, stop, expired,
      careUsed: !!(topic && item && connectionCareUsed(db, scopeKey, item)),
      savedAt: item?.savedAt, until: item?.until, closedAt: item?.closedAt, referenceUntil,
      allowed: !!(item?.allow && !inactive && referenceUntil && now < referenceUntil),
      care: care ? { dueAt: care.dueAt, expiresAt: care.expiresAt,
        confirmed: care.status === 'scheduled' && !inactive && hasCompanionConsent(db, scopeKey, row.id, care.id, care.dueAt, now),
        status: care.status === 'scheduled' && (inactive || care.expiresAt <= now) ? 'ended' : care.status } : undefined };
  };
  const marked = [...saved.values()].sort((a,b) => b.at-a.at || b.seq-a.seq).map(describe);
  return { status: 200, headers, body: {
    scopeKey, uid, version: connectionVersion(book, uid), generatedAt: now, summary: info, page, total, pageSize: PER_PAGE,
    items: rows.map(describe), saved: marked.filter(row => !row.until), states: marked.filter(row => row.until),
  } };
}

function change(selection: Selection, body: Record<string, unknown>) {
  const { db, book, uid, visible, personal, now, scopeKey, privacy } = selection;
  const { version, sourceId, action, confirm, hours, dueAt } = body;
  if (confirm !== true || typeof sourceId !== 'string' || !sourceId || sourceId.length > 512 || sourceId.includes('\0')
    || typeof action !== 'string' || Object.keys(body).some(key => !['scopeKey', 'uid', 'version', 'sourceId', 'action', 'confirm',
      ...(action === 'state' ? ['hours'] : action === 'schedule' ? ['dueAt'] : [])].includes(key))) return fail(400, '请核对操作对象并确认');
  if (version !== connectionVersion(book, uid)) return fail(409, '记录已更新，请刷新后再确认');
  const source = connectionSources(db, visible, [sourceId]).get(sourceId);
  const current = book.items.find(item => item.sourceId === sourceId);
  // A stale reference may still be revoked by its exact book version. Never let a
  // member-filtered operation act on a hidden or different member's reference.
  if (!source && (!current || uid || !['remove', 'cancel', 'deny', 'close'].includes(action))) return fail(404, '来源已不可用，请重新核对会话');
  const topic = personal && source && !source.truncated ? connectionTopic(source.content) : undefined;
  const state = personal && source && !source.truncated && (!topic || current?.until) ? explicitState(source.content) : undefined;
  const stop = personal && source && connectionStop(db, privacy, scopeKey, now, source, !!state);
  const inactive = !!(stop || current?.closedAt || (current?.until && current.until <= now));
  if (action === 'state' || action === 'bookmark') {
    if (current) return fail(409, '这条记录已存在');
    const item: ConnectionItem = { sourceId, savedAt: now, allow: false };
    if (action === 'state') {
      if (!source || !state || typeof hours !== 'number' || !connectionHours.includes(hours)) return fail(400, '只能登记私聊中的明确短时自述');
      item.until = source.at + hours * HOUR;
      if (stop || item.until <= now) return fail(409, '这条自述已有更新或超出有效期');
    } else if (state) return fail(400, '请用短期状态记录这条自述');
    book.items = book.items.filter(row => !row.until || (row.until > now && !row.closedAt));
    if (book.items.length >= CONNECTION_LIMIT) {
      // The cap is per conversation, not per selected speaker. Reclaim only a
      // missing source, never another speaker's valid bookmark or an active state.
      const eligibility = personal ? appointmentClause(privacy, scopeKey, now) : connectionClause(privacy, scopeKey, now);
      const all = connectionSources(db, eligibility, book.items.map(row => row.sourceId));
      const orphan = book.items.find(row => !all.has(row.sourceId));
      if (orphan) releaseConnectionItem(db, book, orphan, now);
    }
    if (book.items.length >= CONNECTION_LIMIT) return fail(409, '当前会话已标记 100 项，请先取消不需要的收藏');
    book.items.unshift(item);
  } else if (!current) return fail(404, '这条记录不存在，请刷新');
  else if (action === 'remove') {
    releaseConnectionItem(db, book, current, now);
  } else if (action === 'close') {
    if (current.closedAt) return fail(409, '这条记录已经结束');
    current.closedAt = now;
    current.allow = false;
    revokeConnectionCare(db, book, current, now);
  } else if (action === 'allow' || action === 'deny') {
    if (!personal || (action === 'allow' && (inactive || !(current.until ? state : topic)
      || (!current.until && current.savedAt + 7 * DAY <= now)))) return fail(403, '当前记录不可用于私聊');
    current.allow = action === 'allow';
  } else if (action === 'schedule') {
    if (!personal || !topic || current.until || inactive || connectionCareUsed(db, scopeKey, current)) return fail(403, '仅支持尚未结束、未尝试发送关心的私聊活动');
    if (companionPaused(db, scopeKey)) return fail(403, '本人已暂停主动联系，请尊重对方的选择');
    if (typeof dueAt !== 'number' || !Number.isSafeInteger(dueAt) || dueAt <= now || dueAt > now + 30 * DAY) return fail(400, '请选择未来 30 天内的时间');
    current.care = { id: randomUUID(), dueAt, expiresAt: dueAt + DAY, status: 'scheduled' };
  } else if (action === 'cancel') {
    if (current.care?.status !== 'scheduled') return fail(409, '没有待处理的关心安排');
    revokeConnectionCare(db, book, current, now);
  } else return fail(400, '未知的经历操作');
  selection.book = saveConnectionBook(db, book, now);
}

/** All writes are explicit, scoped to the authenticated studio and optimistic-version checked. */
export function connection(options: CognitiveApiOptions, request: StudioApiRequest): StudioApiResponse {
  if (!options.cognitive) return fail(503, '记忆服务未开启');
  const writing = request.method === 'POST';
  if (!writing && request.method !== 'GET') return fail(405, '不支持的操作');
  const { db, cognitive } = options;
  const query = request.query ?? {};
  const data = writing ? request.body ?? {} : query;
  const { scopeKey: key, uid } = data;
  const scope = connectionScope(key);
  const { q = '', page = '1' } = query;
  if (!scope || Object.keys(query).some(k => writing || !['scopeKey', 'uid', 'q', 'page'].includes(k))
    || typeof q !== 'string' || q.length > 128 || q.includes('\0') || typeof page !== 'string' || !/^[1-9]\d{0,5}$/.test(page)
    || (uid !== undefined && (scope.chatType !== 'group' || typeof uid !== 'string' || !MEMBER_ID.test(uid)))) return fail(400, '请指定有效的会话、成员和检索范围');
  const scopeKey = key as ScopeKey;
  const run = db.transaction(() => {
    if (writing && cognitive.longTermMode !== 'full') return fail(403, '仅在读写与学习模式下允许更改');
    const now = Date.now();
    const selection: Selection = { db, privacy: cognitive.privacy, scopeKey, personal: scope.chatType === 'private', uid, now,
      q: q.trim(), page: Number(page), visible: connectionClause(cognitive.privacy, scopeKey, now, uid), book: readConnectionBook(db, scopeKey) };
    if (writing) {
      const failure = change(selection, data);
      if (failure) return failure;
    }
    return project(selection);
  });
  try { return writing ? run.immediate() : run(); }
  catch { return fail(500, '无法核实经历记录，已停止操作。请检查数据并刷新。'); }
}
