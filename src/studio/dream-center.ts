import type { Database } from 'better-sqlite3';
import type { PrivacyWall, ScopeKey } from '../contracts.ts';
import { explicitState } from '../ledger/connection.ts';
import { dreamSchedulerFor, type DreamCommand } from '../ledger/dream-scheduler.ts';
import { LONG_TERM_SOURCE_SQL } from '../ledger/learning-policy.ts';
import { parseScopeKey } from '../ledger/privacy.ts';
import { eligibleReviewEvidenceSql } from '../ledger/review-evidence.ts';
import { memoryMeta } from '../ledger/source-trust.ts';
import { isStableProfileClaim, reservedPortrait } from '../ledger/temporal-claim.ts';
import { error, viewerFor } from './routes.ts';
import type { CognitiveApiOptions, StudioApiRequest, StudioApiResponse } from './types.ts';

function validScope(key: unknown): key is ScopeKey {
  const parsed = parseScopeKey(key);
  return !!parsed && parsed.network !== 'persona' && typeof key === 'string' && key.length <= 512;
}

/** Reflection is a local, read-only preview of corroboration and disagreement. No generated claims. */
function reflect(db: Database, privacy: PrivacyWall, scopeKey: ScopeKey) {
  const viewer = { ...viewerFor(scopeKey), now: Date.now() };
  const visibility = viewer.chatType === 'group' ? 'group_shared' : 'private';
  const wall = privacy.clause(viewer, 'a');
  const links = privacy.clause(viewer, 'l', { visibilityOnly: true });
  const reviews = privacy.clause(viewer, 'r');
  const local = `a.scope_key = ? AND a.visibility = ? AND a.persona_id IS NULL AND ${wall.sql}
    AND ${LONG_TERM_SOURCE_SQL} AND ${eligibleReviewEvidenceSql('a')}`;
  const params = [scopeKey, visibility, ...wall.params];
  const pending = db.prepare<unknown[], { count: number }>(`SELECT COUNT(*) AS count FROM atoms a WHERE ${local}
    AND a.is_active=1 AND a.kind='utterance' AND a.seq>COALESCE((SELECT last_seq FROM distill_cursor WHERE scope_key=?),0)`)
    .get(...params, scopeKey)!.count;
  const reviewCount = db.prepare<unknown[], { count: number }>(`SELECT COUNT(*) AS count FROM memory_review_queue r
    WHERE r.scope_key=? AND r.visibility=? AND r.persona_id IS NULL AND r.status='pending' AND ${reviews.sql}`)
    .get(scopeKey, visibility, ...reviews.params)!.count;
  const backoff = db.prepare<[ScopeKey], { nextAt: number }>('SELECT next_at AS nextAt FROM distill_backoff WHERE scope_key=?').get(scopeKey);
  const claims = db.prepare<unknown[], { id: string; subject: string; content: string; meta: string }>(`SELECT a.id,
    a.subject_key AS subject, a.content, a.meta FROM atoms a WHERE ${local} AND a.kind='claim' AND a.is_active=1
    AND a.expires_at IS NULL AND length(trim(a.content)) BETWEEN 1 AND 800 AND length(a.subject_key) BETWEEN 1 AND 256
    ORDER BY a.seq DESC LIMIT 80`).all(...params);
  type Quote = { id: string; author: string; at: number; content: string };
  const metaSql = "(CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END)";
  const requiredTrust = viewer.chatType === 'group' ? 'inbound_group' : 'inbound_private';
  const quotes = db.prepare<unknown[], Quote>(`SELECT a.id, a.author_id AS author, a.created_at AS at, a.content FROM links l
    JOIN atoms a ON a.id=l.dst_id AND a.scope_key=l.scope_key AND a.visibility=l.visibility
    WHERE l.src_id=? AND l.relation='DERIVED_FROM' AND ${links.sql} AND ${local} AND a.kind='utterance'
      AND length(trim(a.content)) BETWEEN 1 AND 1200 AND length(trim(a.author_id)) > 0
      AND a.is_active=1 AND a.created_at<=? AND (a.expires_at IS NULL OR a.expires_at>?)
      AND json_extract(${metaSql},'$.origin')='inbound'
      AND (json_type(${metaSql},'$.sourceTrust') IS NULL OR json_extract(${metaSql},'$.sourceTrust')=?)
    ORDER BY a.seq DESC LIMIT 4`);
  const groups = new Map<string, { atomId: string; content: string; proofs: Set<string>; versions: Set<string>; firstAt: number; lastAt: number }>();
  for (const claim of claims) {
    const meta = memoryMeta(claim.meta);
    if (reservedPortrait(claim.subject, meta) || !isStableProfileClaim(claim.content, meta)) continue;
    const sources = quotes.all(claim.id, ...links.params, ...params, viewer.now, viewer.now, requiredTrust);
    const member = /^user:([^:]+):/.exec(claim.subject)?.[1];
    if (!sources.length || sources.some(q => explicitState(q.content) || (member && member !== q.author))) continue;
    const group = groups.get(claim.subject) ?? { atomId: claim.id, content: claim.content.slice(0, 140),
      proofs: new Set<string>(), versions: new Set<string>(), firstAt: Infinity, lastAt: 0 };
    group.versions.add(claim.content.normalize('NFKC').replace(/\s+/g, ' ').trim());
    for (const q of sources) {
      group.proofs.add(q.id);
      group.firstAt = Math.min(group.firstAt, q.at);
      group.lastAt = Math.max(group.lastAt, q.at);
    }
    groups.set(claim.subject, group);
  }
  const insights = [...groups.values()].filter(item => item.proofs.size > 1)
    .sort((a, b) => b.proofs.size - a.proofs.size || b.lastAt - a.lastAt).slice(0, 5)
    .map(({ atomId, content, proofs, versions, firstAt, lastAt }) => ({
      atomId, content, sources: proofs.size, variants: versions.size, firstAt, lastAt,
    }));
  return { pending, reviewCount, retryAt: backoff?.nextAt ?? null, insights };
}

function validCommand(value: Record<string, unknown>): value is Record<string, unknown> & DreamCommand {
  if (typeof value.revision !== 'string' || !value.revision || typeof value.action !== 'string') return false;
  const { action, scopeKey, runId, confirm } = value;
  const only = (...keys: string[]) => Object.keys(value).every(k => ['action', 'revision', 'confirm', ...keys].includes(k));
  if (action === 'pause' || action === 'resume') return only() && confirm === 'global';
  if (action === 'run') return only('scopeKey') && confirm === 'shared' && validScope(scopeKey);
  if (typeof runId !== 'string' || !runId) return false;
  if (action === 'cancel' && confirm === 'global') return only('runId');
  return (action === 'cancel' || action === 'retry') && only('scopeKey', 'runId') && confirm === 'shared' && validScope(scopeKey);
}

export function dreamCenter({ db, cognitive }: CognitiveApiOptions, request: StudioApiRequest): StudioApiResponse {
  if (!cognitive) return error(503, '记忆服务不可用');
  const scheduler = dreamSchedulerFor(db);
  const writable = cognitive.longTermMode === 'full' && !!scheduler;
  const headers = { 'Cache-Control': 'no-store' };
  try {
    if (request.method === 'GET') {
      const scopeKey = request.query?.scopeKey;
      if (Object.keys(request.query ?? {}).some(key => key !== 'scopeKey') || (scopeKey !== undefined && !validScope(scopeKey))) {
        return error(400, '请选择具体会话的共享分区');
      }
      const local = scopeKey ? db.transaction(() => reflect(db, cognitive.privacy, scopeKey))() : null;
      return { status: 200, headers, body: { scopeKey: scopeKey ?? null, local, schedule: writable ? scheduler.snapshot(scopeKey) : null } };
    }
    if (request.method !== 'POST') return error(405, '请求方法无效');
    if (!writable) return error(403, '仅允许在学习模式下控制已加载的整理服务');
    const body = request.body ?? {};
    if (Object.keys(request.query ?? {}).length || !validCommand(body)) return error(400, '请核对操作范围和确认信息');
    return scheduler.command(body) ? { status: 200, headers, body: { ok: true } } : error(409, '任务状态已变化，请刷新后重新确认');
  } catch {
    return error(503, '无法核对记忆整理状态，请检查存储或稍后刷新');
  }
}
