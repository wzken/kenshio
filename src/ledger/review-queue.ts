import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { PrivacyViewer, ScopeKey, Visibility } from '../contracts.ts';
import { createPrivacyWall } from './privacy.ts';
import { memoryMeta } from './source-trust.ts';

type ReviewKind = 'cross_subject_merge' | 'trust_conflict' | 'core_block_proposal';
export type ReviewStatus = 'pending' | 'approved' | 'rejected' | 'stale';

interface ReviewInput {
  kind: ReviewKind;
  scopeKey: ScopeKey;
  personaId?: string | null;
  visibility: Visibility;
  dedupeKey: string;
  payload: Record<string, unknown>;
  evidence?: readonly string[];
  expectedRevision?: number;
}

export interface MemoryReview extends Omit<ReviewInput, 'evidence' | 'expectedRevision' | 'personaId'> {
  id: string;
  personaId: string | null;
  evidence: readonly string[];
  expectedRevision: number | null;
  status: ReviewStatus;
  createdAt: number;
  resolvedAt: number | null;
}

const REVIEW_COLUMNS = `id, kind, scope_key AS scopeKey, persona_id AS personaId, visibility,
  dedupe_key AS dedupeKey, payload_json AS payloadJson, evidence_json AS evidenceJson,
  expected_revision AS expectedRevision, status, created_at AS createdAt, resolved_at AS resolvedAt`;

type ReviewRow = Omit<MemoryReview, 'payload' | 'evidence'> & { payloadJson: string; evidenceJson: string };

function reviewFromRow({ payloadJson, evidenceJson, ...row }: ReviewRow): MemoryReview {
  const evidence: unknown = JSON.parse(evidenceJson);
  if (!Array.isArray(evidence) || evidence.some((id) => typeof id !== 'string')) throw new Error('Invalid review evidence');
  return { ...row, payload: memoryMeta(payloadJson), evidence };
}

export function enqueueMemoryReview(db: Database, input: ReviewInput, now = Date.now(), options?: { reuseRejected?: boolean }): MemoryReview {
  return db.transaction(() => {
    const find = db.prepare<unknown[], ReviewRow>(`SELECT ${REVIEW_COLUMNS} FROM memory_review_queue
      WHERE scope_key = ? AND persona_id IS ? AND kind = ? AND dedupe_key = ? AND status = ?
      ORDER BY resolved_at DESC, created_at DESC LIMIT 1`);
    const key = [input.scopeKey, input.personaId ?? null, input.kind, input.dedupeKey];
    const existing = find.get(...key, 'pending') ?? (options?.reuseRejected ? find.get(...key, 'rejected') : undefined);
    if (existing) {
      const review = reviewFromRow(existing);
      if (input.kind === 'trust_conflict' && Array.isArray(input.payload.proposedSourceIds)) {
        const previousIds = Array.isArray(review.payload.proposedSourceIds) ? review.payload.proposedSourceIds : [];
        const proposedSourceIds = [...new Set([...previousIds, ...input.payload.proposedSourceIds])];
        if (proposedSourceIds.length > previousIds.length) {
          review.payload.proposedSourceIds = proposedSourceIds;
          db.prepare('UPDATE memory_review_queue SET payload_json = ? WHERE id = ?').run(JSON.stringify(review.payload), review.id);
        }
      }
      return review;
    }
    const row = db.prepare<unknown[], ReviewRow>(`INSERT INTO memory_review_queue
      (id, kind, scope_key, persona_id, visibility, dedupe_key, payload_json, evidence_json, expected_revision, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${REVIEW_COLUMNS}`)
      .get(randomUUID(), input.kind, input.scopeKey, input.personaId ?? null, input.visibility, input.dedupeKey,
        JSON.stringify(input.payload), JSON.stringify([...new Set(input.evidence ?? [])]), input.expectedRevision ?? null, now);
    return reviewFromRow(row!);
  }).immediate();
}

function readClause(db: Database, caller: PrivacyViewer, personaId: string | null, alias?: string) {
  return createPrivacyWall(db).clause(caller, alias,
    personaId === null ? undefined : { personaContext: { personaId, memoryMode: 'persona' } });
}

export function getMemoryReview(db: Database, id: string, caller: PrivacyViewer, personaId: string | null): MemoryReview | undefined {
  const filter = readClause(db, caller, personaId);
  const row = db.prepare(`SELECT ${REVIEW_COLUMNS} FROM memory_review_queue
    WHERE id = ? AND scope_key = ? AND ${filter.sql}`).get(id, caller.scopeKey, ...filter.params) as ReviewRow | undefined;
  return row && reviewFromRow(row);
}

export function listMemoryReviews(db: Database, caller: PrivacyViewer, personaId: string | null, status: ReviewStatus): MemoryReview[] {
  const filter = readClause(db, caller, personaId);
  return (db.prepare(`SELECT ${REVIEW_COLUMNS} FROM memory_review_queue
    WHERE scope_key = ? AND status = ? AND ${filter.sql} ORDER BY created_at DESC, id LIMIT 100`)
    .all(caller.scopeKey, status, ...filter.params) as ReviewRow[]).map(reviewFromRow);
}

export interface ReviewSource { id: string; content: string; createdAt: number }

export function readScopedUtterances(db: Database, review: MemoryReview, caller: PrivacyViewer, ids: readonly string[]): ReviewSource[] | undefined {
  const filter = readClause(db, caller, review.personaId, 'a');
  const find = db.prepare(`SELECT a.id, a.content, a.created_at AS createdAt FROM atoms a WHERE a.id = ?
    AND a.kind = 'utterance' AND length(trim(a.content)) > 0 AND a.scope_key = ? AND a.visibility = ? AND ${filter.sql}`);
  const rows = ids.map((id) => find.get(id, review.scopeKey, review.visibility, ...filter.params) as ReviewSource | undefined);
  return rows.every((row): row is ReviewSource => row !== undefined) ? rows : undefined;
}

export function readReviewSources(db: Database, review: MemoryReview, caller: PrivacyViewer, claimIds: readonly string[]): ReviewSource[] | undefined {
  const rows = readScopedUtterances(db, review, caller, review.evidence);
  if (!rows || (rows.length > 0 && claimIds.length === 0)) return undefined;
  if (rows.length === 0) return rows;
  const placeholders = claimIds.map(() => '?').join(', ');
  const linked = db.prepare(`SELECT 1 FROM links WHERE relation = 'DERIVED_FROM' AND dst_id = ?
    AND scope_key = ? AND visibility = ? AND src_id IN (${placeholders})`);
  return rows.every(({ id }) => linked.get(id, review.scopeKey, review.visibility, ...claimIds)) ? rows : undefined;
}
