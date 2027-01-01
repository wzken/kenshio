import type { Database } from 'better-sqlite3';
import type { PrivacyWall, ScopeKey } from '../contracts.ts';
import { changeQualityPolicy, QUALITY_DAY, qualityAccess, qualityEvidence, qualityPrivate, qualityStart, qualityTrace } from '../ledger/quality.ts';
import { connectionClause } from '../ledger/connection.ts';
import { LONG_TERM_SOURCE_SQL } from '../ledger/learning-policy.ts';
import { isMemoryRestricted, memoryConsentSql } from '../ledger/memory-consent.ts';
import { eligibleReviewEvidenceSql } from '../ledger/review-evidence.ts';
import { qualityChecks, type QualityAction, type QualityItem, type QualityLabels, type QualityReport, type QualityReview, type QualitySummary } from '../shared/memory-quality.ts';
import { error, viewerFor } from './routes.ts';
import type { CognitiveApiOptions, StudioApiRequest, StudioApiResponse } from './types.ts';

const pageSize = 10;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const success = (body: unknown) => ({ status: 200, headers: { 'Cache-Control': 'no-store' }, body });
const invalid = () => error(400, '请核对私聊、时段和确认内容');
const conflict = () => error(409, '授权或标注已变化，请刷新后重新核对');
const denied = () => error(403, '当前授权或学习模式不允许此操作');
const expired = () => error(410, '记录已过期或无法核实来源，请刷新后选择其他样本');
const integer = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const only = (data: object, ...fields: string[]) => Object.keys(data).every(k => fields.includes(k));

type Row = Omit<QualityItem, 'labels'> & { reviewed: number; positive: number };
const columns = `id,revision,kind,sampled_at AS at,latency_ms AS latencyMs,recall_ms AS recallMs,
  estimated_tokens AS estimatedTokens,hits,reviewed,positive`;

function item(row: Row): QualityItem {
  const { reviewed, positive, ...fields } = row;
  if (!uuid.test(row.id) || !['chat', 'care'].includes(row.kind) || ![row.revision, row.at, row.latencyMs, row.hits, reviewed, positive].every(integer)
    || row.hits > 8 || (row.estimatedTokens !== null && !integer(row.estimatedTokens))
    || (row.recallMs !== null && (!Number.isFinite(row.recallMs) || row.recallMs < 0))
    || reviewed > 511 || (reviewed & positive) !== positive || (row.kind === 'care' ? !!(reviewed & 255) : reviewed > 255)) {
    throw new Error('Invalid quality sample');
  }
  const labels: QualityLabels = {};
  qualityChecks.forEach(([name], index) => { if (reviewed & (1 << index)) labels[name] = !!(positive & (1 << index)); });
  return { ...fields, labels };
}

function summarize(items: QualityItem[]): QualitySummary {
  const chats = items.filter(it => it.kind === 'chat');
  const recalls = chats.flatMap(it => it.recallMs === null ? [] : [it.recallMs]);
  const tokens = chats.flatMap(it => it.estimatedTokens === null ? [] : [it.estimatedTokens]);
  const mean = (series: number[]) => series.length ? Math.round(100 * series.reduce((sum, n) => sum + n, 0) / series.length) / 100 : null;
  const metrics = {} as QualitySummary['metrics'];
  for (const [name] of qualityChecks) {
    const rated = items.filter(it => it.labels[name] !== undefined);
    metrics[name] = { rated: rated.length, yes: rated.filter(it => it.labels[name]).length };
  }
  return { total: items.length, chat: chats.length, care: items.length - chats.length,
    annotated: items.filter(it => Object.keys(it.labels).length).length, matched: chats.filter(it => it.hits > 0).length,
    latencyMs: mean(chats.map(it => it.latencyMs)), recallMs: mean(recalls), recallCount: recalls.length,
    estimatedTokens: mean(tokens), tokenCount: tokens.length, metrics };
}

function report(db: Database, scopeKey: ScopeKey, full: boolean, days: 7 | 30, page: number, now: number): QualityReport {
  const { owner, consent } = qualityAccess(db, scopeKey);
  const start = qualityStart(now, days);
  const samples = owner && consent.enabled && consent.since !== null ? db.prepare<unknown[], Row>(`SELECT ${columns} FROM quality_samples
    WHERE owner_hash=? AND sampled_at BETWEEN ? AND ? ORDER BY sampled_at DESC,id DESC LIMIT 1000`)
    .all(owner, Math.max(start, consent.since), now).map(item) : [];
  const pages = Math.max(1, Math.ceil(samples.length / pageSize));
  const selected = Math.min(page, pages);
  const groups = Array.from({ length: days }, (): QualityItem[] => []);
  for (const sample of samples) groups[Math.floor((sample.at - start) / QUALITY_DAY)]!.push(sample);
  return { scopeKey, consent, recording: full && consent.enabled && !consent.paused, days,
    summary: summarize(samples), trend: groups.map((group, i) => ({ day: day(start + i * QUALITY_DAY), ...summarize(group) })),
    page: selected, pages, items: samples.slice((selected - 1) * pageSize, selected * pageSize) };
}

/** The ordinary report and export never query message bodies. Only a single confirmed review does. */
function review(db: Database, privacy: PrivacyWall, scopeKey: ScopeKey, row: Row & { trace: string; evidence: string }, since: number, now: number): QualityReview | undefined {
  const trace = qualityTrace(db, scopeKey, row.trace, row.kind, since, row.at);
  if (!trace) return;
  const inbound = connectionClause(privacy, scopeKey, now);
  const question = row.kind === 'chat' ? db.prepare<unknown[], string>(`SELECT substr(a.content,1,640) FROM atoms a
    WHERE a.id=? AND a.created_at>=? AND ${inbound.sql}`).pluck().get(trace.impulse, since, ...inbound.params) : null;
  if (row.kind === 'chat' && !question) return;
  const wall = privacy.clause({ ...viewerFor(scopeKey), now }, 'a');
  const metadata = "(CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END)";
  const reply = db.prepare<unknown[], string>(`SELECT a.content FROM atoms a
    JOIN effect_outbox o ON o.scope_key=a.scope_key AND o.idempotency_key=json_extract(${metadata},'$.idempotencyKey')
    AND o.atom_id=a.id AND o.status='delivered'
    WHERE a.scope_key=? AND a.visibility='private' AND a.persona_id IS NULL AND (${wall.sql})
      AND a.created_at BETWEEN ? AND ? AND a.kind='utterance' AND a.author_id IS NULL AND a.is_active=1
      AND json_extract(${metadata},'$.source')='reply.send' AND json_extract(${metadata},'$.impulseId')=?
      AND ${LONG_TERM_SOURCE_SQL} AND ${memoryConsentSql()} AND ${eligibleReviewEvidenceSql('a')} ORDER BY a.seq DESC LIMIT 1`)
    .pluck().get(scopeKey, ...wall.params, trace.started, trace.finished, trace.impulse);
  if (!reply || isMemoryRestricted(db, scopeKey, reply) || row.evidence.length > 256) return;
  const seqs: unknown = JSON.parse(row.evidence);
  if (!Array.isArray(seqs) || seqs.length > row.hits || !seqs.every(seq => integer(seq) && seq > 0)) return;
  const evidence = qualityEvidence(db, scopeKey, seqs, since, row.at, now).map(e => e.content);
  return { scopeKey, id: row.id, question: question ?? null, reply: reply.slice(0, 800), evidence };
}

export function memoryQuality({ db, cognitive }: CognitiveApiOptions, request: StudioApiRequest): StudioApiResponse {
  if (!cognitive) return error(503, '会话服务未就绪，请稍后刷新');
  const read = request.method === 'GET';
  if (!read && request.method !== 'POST') return error(405, '不支持的操作');
  const input = (read ? request.query : request.body) ?? {};
  const { scopeKey, action, revision, id, sampleRevision } = input;
  if (!qualityPrivate(scopeKey) || (!read && (Object.keys(request.query ?? {}).length || input.confirm !== true || !integer(revision)))) return invalid();
  const span = input.days ?? '7';
  if (span !== '7' && span !== '30') return invalid();
  const days = span === '7' ? 7 : 30;
  const full = cognitive.longTermMode === 'full';
  const now = Date.now();
  const accepted = (...fields: string[]) => only(input, 'scopeKey', 'action', 'confirm', 'revision', ...fields);
  try {
    const perform = db.transaction(() => {
      if (read) {
        const page = input.page ?? '1';
        if (!only(input, 'scopeKey', 'days', 'page') || typeof page !== 'string' || !/^[1-9]\d{0,2}$/.test(page)) return invalid();
        return success(report(db, scopeKey, full, days, Number(page), now));
      }
      if (typeof action !== 'string' || !integer(revision)) return invalid();
      if (['arm', 'disable', 'pause', 'resume', 'clear'].includes(action)) {
        if (!accepted()) return invalid();
        if (!full && (action === 'arm' || action === 'resume')) return denied();
        return changeQualityPolicy(db, scopeKey, revision, action as QualityAction, now) ? success({ ok: true }) : conflict();
      }
      const { owner, consent } = qualityAccess(db, scopeKey);
      if (consent.revision !== revision) return conflict();
      if (!owner || !consent.enabled || consent.since === null) return denied();
      if (action === 'export' && accepted('days')) {
        const { summary, trend } = report(db, scopeKey, full, days, 1, now);
        return success({ days, summary, trend });
      }
      if (!full) return denied();
      if (typeof id !== 'string' || !uuid.test(id) || !integer(sampleRevision)
        || (action === 'review' ? !accepted('id', 'sampleRevision') : action !== 'rate' || !accepted('id', 'sampleRevision', 'labels'))) return invalid();
      const row = db.prepare<unknown[], Row & { trace: string; evidence: string }>(`SELECT ${columns}, trace_id AS trace,evidence FROM quality_samples
        WHERE owner_hash=? AND id=? AND sampled_at BETWEEN ? AND ?`).get(owner, id, Math.max(consent.since, qualityStart(now, 30)), now);
      if (!row) return expired();
      if (item(row).revision !== sampleRevision || !Number.isSafeInteger(sampleRevision + 1)) return conflict();
      const details = review(db, cognitive.privacy, scopeKey, row, consent.since, now);
      if (!details) return expired();
      if (action === 'review') return success(details);
      const { labels } = input;
      if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return invalid();
      let reviewed = 0, positive = 0;
      for (const [name, answer] of Object.entries(labels)) {
        const index = qualityChecks.findIndex(([k]) => k === name);
        if (index < 0 || (row.kind === 'care') !== (name === 'disturbing') || typeof answer !== 'boolean') return invalid();
        reviewed |= 1 << index;
        if (answer) positive |= 1 << index;
      }
      const updated = db.prepare(`UPDATE quality_samples SET reviewed=?,positive=?,revision=revision+1 WHERE owner_hash=? AND id=? AND revision=?`)
        .run(reviewed, positive, owner, id, sampleRevision);
      return updated.changes ? success({ ok: true }) : conflict();
    });
    return read || action === 'review' || action === 'export' ? perform() : perform.immediate();
  } catch { return error(503, '无法核实采样记录，请检查数据库和授权后刷新。'); }
}
