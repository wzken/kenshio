import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { Context, ScopeKey } from '../contracts.ts';
import type { QualityAction, QualityConsent, QualityKind } from '../shared/memory-quality.ts';
import { connectionClause } from './connection.ts';
import { LONG_TERM_SOURCE_SQL } from './learning-policy.ts';
import { memoryConsentSnapshot, memoryConsentSql } from './memory-consent.ts';
import { createPrivacyWall, parseScopeKey } from './privacy.ts';
import { eligibleReviewEvidenceSql } from './review-evidence.ts';

export const QUALITY_DAY = 86_400_000;
export const qualityStart = (at: number, days: number) => (Math.floor(at / QUALITY_DAY) - days + 1) * QUALITY_DAY;
const validAt = (at: number) => Number.isSafeInteger(at) && at >= 0 && at < 8.64e15;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const invalid = (): never => { throw new Error('Invalid quality state'); };

export function qualityPrivate(scopeKey: unknown): scopeKey is ScopeKey {
  const scope = parseScopeKey(scopeKey);
  return typeof scopeKey === 'string' && scopeKey.length <= 512 && scope?.chatType === 'private' && scope.network !== 'persona';
}

/** Installation-specific pseudonym, not encryption. There is no cross-installation or export ID. */
function ownerHash(db: Database, key: ScopeKey, initialize = false) {
  if (!qualityPrivate(key)) return invalid();
  let salt = db.prepare<[], string>('SELECT salt FROM quality_namespace WHERE singleton=1').pluck().get();
  if (salt === undefined && initialize) {
    if (!db.inTransaction || db.prepare('SELECT 1 FROM quality_consent LIMIT 1').get()) return invalid();
    salt = randomBytes(32).toString('hex');
    db.prepare('INSERT INTO quality_namespace (singleton,salt) VALUES (1,?)').run(salt);
  }
  if (salt === undefined) return;
  if (typeof salt !== 'string' || !/^[a-f0-9]{64}$/.test(salt)) return invalid();
  return createHash('sha256').update(salt).update(key).digest('hex');
}

type ConsentRow = { revision: number; armed: number; enabled: number; paused: number; since: number | null };
function consentFor(db: Database, owner?: string): QualityConsent {
  const row = owner ? db.prepare<[string], ConsentRow>(
    'SELECT revision,armed,enabled,paused,since FROM quality_consent WHERE owner_hash=?').get(owner) : undefined;
  if (!row) return { revision: 0, armed: false, enabled: false, paused: false, since: null };
  if (!Number.isSafeInteger(row.revision) || row.revision < 1 || ![row.armed, row.enabled, row.paused].every(n => n === 0 || n === 1)
    || row.paused > row.enabled || row.enabled > row.armed || (row.enabled ? row.since === null || !validAt(row.since) : row.since !== null)) return invalid();
  return { revision: row.revision, armed: !!row.armed, enabled: !!row.enabled, paused: !!row.paused, since: row.since };
}

export function qualityConsent(db: Database, key: ScopeKey) { return consentFor(db, ownerHash(db, key)); }

/** The controller may arm or stop collection, never grant the participant's consent. */
function transition(db: Database, key: ScopeKey, revision: number, action: QualityAction | 'accept' | 'withdraw', at: number) {
  if (!validAt(at) || !Number.isSafeInteger(revision + 1) || !Number.isSafeInteger(revision) || revision < 0) return false;
  return db.transaction(() => {
    const owner = ownerHash(db, key, action === 'arm' && revision === 0);
    const before = consentFor(db, owner);
    if (!owner || before.revision !== revision) return false;
    const next = { ...before, revision: revision + 1 };
    switch (action) {
      case 'arm':
        if (before.armed) return false;
        next.armed = true;
        break;
      case 'accept':
        if (!before.armed || before.enabled) return false;
        next.enabled = true;
        next.since = at;
        break;
      case 'pause': case 'resume':
        if (!before.enabled || before.paused === (action === 'pause')) return false;
        next.paused = action === 'pause';
        break;
      case 'disable': case 'withdraw': case 'clear':
        if (!before.armed || (!before.enabled && action !== 'disable')) return false;
        db.prepare('DELETE FROM quality_samples WHERE owner_hash=?').run(owner);
        if (action !== 'clear') {
          next.armed = action !== 'disable';
          next.enabled = next.paused = false;
          next.since = null;
        }
        break;
      default: return false;
    }
    db.prepare(`INSERT INTO quality_consent(owner_hash,revision,armed,enabled,paused,since) VALUES(?,?,?,?,?,?)
      ON CONFLICT(owner_hash) DO UPDATE SET revision=excluded.revision,armed=excluded.armed,
      enabled=excluded.enabled,paused=excluded.paused,since=excluded.since`)
      .run(owner, next.revision, Number(next.armed), Number(next.enabled), Number(next.paused), next.since);
    return true;
  }).immediate();
}

export function changeQualityPolicy(db: Database, key: ScopeKey, revision: number, action: QualityAction, at = Date.now()) {
  if (!['arm', 'pause', 'resume', 'clear', 'disable'].includes(action)) return false;
  return transition(db, key, revision, action, at);
}

/** Only the verified participant action in the private conversation calls this entry point. */
export function setQualityConsent(db: Database, key: ScopeKey, revision: number, enabled: boolean, at = Date.now()) {
  return typeof enabled === 'boolean' && transition(db, key, revision, enabled ? 'accept' : 'withdraw', at);
}

export interface QualityTicket { readonly scopeKey: ScopeKey; readonly revision: number; readonly startedAt: number }
export function beginQualitySample(db: Database, scopeKey: ScopeKey, at: number): QualityTicket | undefined {
  if (!qualityPrivate(scopeKey) || !validAt(at)) return;
  try {
    const { enabled, paused, since, revision } = qualityConsent(db, scopeKey);
    if (enabled && !paused && since !== null && since <= at) return { scopeKey, revision, startedAt: at };
  } catch { /* Missing or damaged telemetry never opts anyone in or interrupts a turn. */ }
}

interface Measurement {
  traceId: string; kind: QualityKind; finishedAt: number; latencyMs: number;
  recallMs?: number; estimatedTokens?: number; hitSeqs?: readonly number[];
}

/** Never inspect a trace body. An eligible shared, committed, delivered turn is required. */
export function qualityTrace(db: Database, key: ScopeKey, id: string, kind: QualityKind, since: number, now: number) {
  const prefix = kind === 'chat' ? 'trace-' : 'pulse-trace-care-attempt:';
  if (!id.startsWith(prefix) || !uuid.test(id.slice(prefix.length))) return;
  const trace = db.prepare<unknown[], { impulse: string; started: number; finished: number }>(`SELECT t.impulse_id AS impulse,
    t.started_at AS started,t.finished_at AS finished FROM turn_traces t LEFT JOIN personas p ON p.id=t.persona_id
    WHERE t.id=? AND t.scope_key=? AND t.outcome='committed' AND t.route=? AND (t.persona_id IS NULL OR p.memory_mode='shared')
      AND t.started_at>=? AND t.finished_at BETWEEN t.started_at AND ?
      AND EXISTS (SELECT 1 FROM json_each(t.effects) x WHERE json_extract(x.value,'$.type')='reply.send' AND json_type(x.value,'$.ok')='true')`)
    .get(id, key, kind === 'chat' ? 'chat' : 'pulse', since, now);
  if (!trace) return;
  if (kind === 'care') return id === `pulse-trace-${trace.impulse}` ? trace : undefined;
  const clause = connectionClause(createPrivacyWall(db), key, now);
  const policy = memoryConsentSnapshot(db, key);
  const input = db.prepare<unknown[], string>(`SELECT ${policy.topics.length ? 'a.content' : "''"} FROM atoms a
    WHERE a.id=? AND a.created_at>=? AND ${clause.sql} AND ${memoryConsentSql()}`).pluck().get(trace.impulse, since, ...clause.params);
  if (input === undefined || policy.restricted(input)) return;
  return trace;
}

/** Sequence references only: no prompt, account identifier, provider secret or message text. */
export function qualityEvidence(db: Database, scopeKey: ScopeKey, seqs: readonly number[], since: number, at: number, reviewAt?: number) {
  if (!seqs.length) return [];
  const now = reviewAt ?? at;
  const scope = parseScopeKey(scopeKey)!;
  const policy = memoryConsentSnapshot(db, scopeKey);
  const wall = createPrivacyWall(db).clause({ scopeKey, network: scope.network, chatType: 'private', now }, 'a');
  return db.prepare<unknown[], { seq: number; content: string }>(`SELECT a.seq,${reviewAt !== undefined || policy.topics.length ? 'a.content' : "''"} AS content
    FROM json_each(?) x JOIN atoms a ON a.seq=x.value WHERE a.scope_key=? AND a.visibility='private' AND a.persona_id IS NULL
    AND a.kind IN ('claim','utterance') AND a.is_active=1 AND a.created_at BETWEEN ? AND ? AND (a.expires_at IS NULL OR a.expires_at>?)
    AND (${wall.sql}) AND ${LONG_TERM_SOURCE_SQL} AND ${memoryConsentSql()} AND ${eligibleReviewEvidenceSql('a')} ORDER BY x.key`)
    .all(JSON.stringify(seqs), scopeKey, since, at, now, ...wall.params)
    .filter(row => !policy.restricted(row.content)).map(row => ({ seq: row.seq, content: reviewAt ? row.content.slice(0, 240) : '' }));
}

function measured(n: number) { return Number.isFinite(n) && n >= 0 && n <= 1_000_000_000; }

export function finishQualitySample(db: Database, ticket: QualityTicket | undefined, result: Measurement): void {
  if (!ticket) return;
  const { scopeKey, revision, startedAt } = ticket;
  const { traceId, kind, finishedAt, latencyMs, recallMs, estimatedTokens, hitSeqs = [] } = result;
  if (!qualityPrivate(scopeKey) || !validAt(finishedAt) || !validAt(startedAt) || finishedAt < startedAt || !measured(latencyMs)
    || (recallMs !== undefined && !measured(recallMs)) || (estimatedTokens !== undefined && (!measured(estimatedTokens) || !Number.isInteger(estimatedTokens)))
    || hitSeqs.length > 8 || !hitSeqs.every(n => Number.isSafeInteger(n) && n > 0) || new Set(hitSeqs).size !== hitSeqs.length) return;
  try {
    db.transaction(() => {
      const owner = ownerHash(db, scopeKey);
      const current = consentFor(db, owner);
      if (!owner || !current.enabled || current.paused || current.since === null || current.since > startedAt || current.revision !== revision) return;
      const trace = qualityTrace(db, scopeKey, traceId, kind, current.since, finishedAt);
      if (!trace || trace.started < startedAt) return;
      const evidence = qualityEvidence(db, scopeKey, hitSeqs, current.since, finishedAt).map(row => row.seq);
      const inserted = db.prepare(`INSERT INTO quality_samples(id,owner_hash,trace_id,kind,sampled_at,latency_ms,recall_ms,estimated_tokens,hits,evidence)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(trace_id) DO NOTHING`)
        .run(randomUUID(), owner, traceId, kind, finishedAt, Math.round(latencyMs), recallMs ?? null, estimatedTokens ?? null,
          hitSeqs.length, JSON.stringify(evidence));
      if (inserted.changes) db.prepare(`DELETE FROM quality_samples WHERE id IN (SELECT id FROM quality_samples
        WHERE owner_hash=? ORDER BY sampled_at DESC,id DESC LIMIT -1 OFFSET 1000)`).run(owner);
    }).immediate();
  } catch { /* Telemetry is optional. A successful response must not be sent twice. */ }
}

export function installQualityRetention(ctx: Context) {
  const db = ctx.storage.db;
  const prune = () => {
    try { db.prepare('DELETE FROM quality_samples WHERE sampled_at<?').run(qualityStart(Date.now(), 30)); }
    catch { /* Reads also enforce the retention window. */ }
  };
  ctx.effect(() => {
    prune();
    const timer = setInterval(prune, 3_600_000);
    timer.unref();
    return () => clearInterval(timer);
  });
}

/** Used only by the authenticated, scope-bound report controller. */
export function qualityAccess(db: Database, scopeKey: ScopeKey) {
  const owner = ownerHash(db, scopeKey);
  return { owner, consent: consentFor(db, owner) };
}
