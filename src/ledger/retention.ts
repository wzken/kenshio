import type { Database, Statement } from 'better-sqlite3';
import type { PrivacyClause, PrivacyWall, ScopeKey, Visibility } from '../contracts.ts';
import { learnableAtomSql } from './learning-policy.ts';
import { createPrivacyWall, parseScopeKey } from './privacy.ts';
import { eligibleReviewEvidenceSql } from './review-evidence.ts';
import { isMemorySourceTrust, memoryMeta, persistedClaimTrustRank } from './source-trust.ts';

export type RetentionMode = 'auto' | 'boost' | 'lower';
export const retentionMode = (mode: unknown): mode is RetentionMode => mode === 'auto' || mode === 'boost' || mode === 'lower';
export const dayMs = 86_400_000;
const meta = "(CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END)";
export const protectedRetentionSql = `json_extract(${meta},'$.sourceTrust') IN ('admin_explicit','inbound_group','inbound_private')
  OR json_extract(${meta},'$.openLoop.status')='open'
  OR (json_type(${meta},'$.sourceTrust') IS NULL AND json_type(${meta},'$.manual')='true' AND json_extract(${meta},'$.source')='studio')`;

export interface RetentionRow {
  id: string;
  seq: number;
  visibility: Visibility;
  createdAt: number;
  accessCount: number;
  lastAccessAt: number | null;
  expiresAt: number | null;
  meta: string;
  preference: RetentionMode | null;
  preferenceRevision: number | null;
  preferenceScope: string | null;
  preferenceAtom: string | null;
  preferenceAt: number | null;
}

export const retentionColumns = `a.id, a.seq, a.visibility, a.created_at AS createdAt, a.access_count AS accessCount,
  a.last_access_at AS lastAccessAt, a.expires_at AS expiresAt, a.meta, p.mode AS preference,
  p.revision AS preferenceRevision, p.scope_key AS preferenceScope, p.atom_id AS preferenceAtom, p.updated_at AS preferenceAt`;
export const preferenceJoin = 'LEFT JOIN memory_retention p ON p.atom_seq = a.seq';

// Narrower than recall: public hits from another conversation and authorized group hits in a
// private session must NOT acquire a cross-session preference, or appear in the local list.
export function retentionClause(privacy: PrivacyWall, scopeKey: ScopeKey, now: number): PrivacyClause {
  const scope = parseScopeKey(scopeKey);
  if (!scope || scope.network === 'persona' || !Number.isSafeInteger(now)) return { sql: '0', params: [] };
  const wall = privacy.clause({ scopeKey, network: scope.network, chatType: scope.chatType, now }, 'a');
  return {
    sql: `a.scope_key = ? AND a.kind = 'claim' AND a.persona_id IS NULL AND a.is_active = 1
      AND (a.expires_at IS NULL OR a.expires_at > ?) AND (${wall.sql}) AND ${learnableAtomSql('a')}
      AND a.subject_key NOT GLOB 'user:*:portrait.*' AND length(trim(a.content)) > 0
      AND COALESCE(json_type(${meta}, '$.portrait'),'false')='false'
      AND COALESCE(json_type(${meta}, '$.entityAnchor'),'false')='false'
      AND COALESCE(json_type(${meta}, '$.forgotten'),'false')='false'
      AND ${eligibleReviewEvidenceSql('a')}`,
    params: [scopeKey, now, ...wall.params],
  };
}

function invalid(): never { throw new Error('Invalid retention preference'); }

function readPreference(scopeKey: ScopeKey, row: RetentionRow): { mode: RetentionMode; revision: number } {
  const { preference: mode, preferenceRevision: revision, preferenceAt: at } = row;
  if (mode === null && revision === null) return { mode: 'auto', revision: 0 };
  if (!retentionMode(mode) || row.preferenceScope !== scopeKey || row.preferenceAtom !== row.id
    || revision === null || !Number.isSafeInteger(revision) || revision < 1
    || at === null || !Number.isSafeInteger(at) || at < 0) invalid();
  return { mode, revision };
}

// Decay only after the existing hot-to-cold grace period. A recent read can bring a
// neglected record back to normal priority; frequent use cannot turn hearsay into a fact.
export function retentionScore(scopeKey: ScopeKey, row: RetentionRow, now: number) {
  const { mode, revision } = readPreference(scopeKey, row);
  const data = memoryMeta(row.meta);
  const rank = persistedClaimTrustRank(data);
  const trust = isMemorySourceTrust(data.sourceTrust) ? data.sourceTrust : rank >= 3 ? 'admin_explicit' : null;
  const confidence = typeof data.confidence === 'number' && data.confidence >= 0 && data.confidence <= 1 ? data.confidence : null;
  const pending = (data.openLoop as { status?: unknown } | null)?.status === 'open';
  const protectedReason = pending ? 'open' : rank >= 3 ? 'trusted' : null;
  if (mode === 'lower' && protectedReason) invalid();
  const age = Math.max(0, Math.floor((now - row.createdAt) / dayMs));
  const idle = Math.max(0, Math.floor((now - Math.max(row.createdAt, row.lastAccessAt ?? row.createdAt)) / dayMs));
  const expiring = row.expiresAt !== null && row.expiresAt <= now + 7 * dayMs;
  const frequency = Math.min(1, Math.log1p(Math.max(0, row.accessCount)) / Math.log(21));
  const stability = 1 + frequency + (confidence ?? 0.5) * 0.5;
  const timeLoss = Math.min(1, Math.max(0, idle - 14) / (90 * stability));
  const maxLoss = rank === 1 ? 0.24 : rank === 2 ? 0.2 : 0.06;
  const loss = pending || trust === 'admin_explicit' ? 0 : Math.min(maxLoss, maxLoss * timeLoss + (expiring ? 0.04 : 0));
  const automatic = Math.round((1 - loss) * 1000) / 1000;
  const factor = mode === 'boost' ? 1.16 : mode === 'lower' ? 0.72 : automatic;
  return { mode, revision, trust, confidence, age, idle, expiring, protectedReason, automatic, factor };
}

/** The caller re-reads the eligible row and verifies its version within this immediate transaction. */
export function setRetentionPreference(db: Database, scopeKey: ScopeKey, row: RetentionRow, mode: RetentionMode, now: number) {
  const score = retentionScore(scopeKey, row, now);
  if (!db.inTransaction || !retentionMode(mode) || (mode === 'lower' && score.protectedReason)
    || mode === score.mode || !Number.isSafeInteger(score.revision + 1)) invalid();
  // Retain revision even after reset so that an old confirmation cannot survive an ABA cycle.
  const written = db.prepare(`INSERT INTO memory_retention (atom_seq, atom_id, scope_key, mode, revision, updated_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(atom_seq) DO UPDATE SET mode=excluded.mode, revision=excluded.revision, updated_at=excluded.updated_at
    WHERE atom_id=excluded.atom_id AND scope_key=excluded.scope_key AND revision=excluded.revision-1`)
    .run(row.seq, row.id, scopeKey, mode, score.revision + 1, now);
  if (written.changes !== 1) invalid();
}

type Lookup = { privacy: PrivacyWall; statements: Map<string, Statement<unknown[], RetentionRow>> };
const lookups = new WeakMap<Database, Lookup>();

/** Bounded to the existing candidate set. A single indexed rowid probe per candidate,
 * followed by a primary-key preference lookup; no full-scope scan on the hot path. */
export function retentionFactors(db: Database, scopeKey: ScopeKey, atoms: readonly { id: string; seq: number }[], now: number): Map<string, number> {
  const factors = new Map<string, number>();
  const scope = parseScopeKey(scopeKey);
  if (!atoms.length || !scope || scope.network === 'persona' || !Number.isSafeInteger(now)) return factors;
  let lookup = lookups.get(db);
  if (!lookup) {
    lookup = { privacy: createPrivacyWall(db), statements: new Map() };
    lookups.set(db, lookup);
  }
  const clause = retentionClause(lookup.privacy, scopeKey, now);
  // The exact-scope viewer has no uid, so the only shapes are group and private.
  // Keep the SQL, not the previous viewer's parameters, across calls.
  let statement = lookup.statements.get(clause.sql);
  if (!statement) {
    statement = db.prepare<unknown[], RetentionRow>(`SELECT ${retentionColumns}
      FROM json_each(?) candidate CROSS JOIN atoms a ON a.seq=candidate.value
      ${preferenceJoin} WHERE ${clause.sql}`);
    lookup.statements.set(clause.sql, statement);
  }
  const bySeq = new Map(atoms.map(atom => [atom.seq, atom.id]));
  const rows = statement.all(JSON.stringify([...bySeq.keys()]), ...clause.params);
  for (const row of rows) {
    if (bySeq.get(row.seq) === row.id) factors.set(row.id, retentionScore(scopeKey, row, now).factor);
  }
  return factors;
}
