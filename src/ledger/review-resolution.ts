import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { PrivacyViewer, SupersedeInput } from '../contracts.ts';
import { approveCoreBlockReview } from './profile-synthesizer.ts';
import { permitsClaim } from './learning-policy.ts';
import { eligibleReviewEvidenceSql } from './review-evidence.ts';
import { enqueueMemoryReview, getMemoryReview, readReviewSources, readScopedUtterances } from './review-queue.ts';
import type { MemoryReview } from './review-queue.ts';
import { coreBlockStore } from './service.ts';
import { memoryMeta, persistedClaimTrustRank, sourceTrustRank } from './source-trust.ts';
import { applySupersede, explicitSupersedeTarget } from './supersede.ts';
import { classifyTemporalClaim, reservedPortrait } from './temporal-claim.ts';

interface Target {
  id: string;
  subject_key: string;
  content: string;
  expires_at: number | null;
  meta: string;
}

const ACTIVE_CLAIMS = `kind = 'claim' AND is_active = 1 AND (expires_at IS NULL OR expires_at > ?)
  AND scope_key = ? AND visibility = ? AND persona_id IS ?`;

export function readClaimReviewEvidence(db: Database, partition: Pick<SupersedeInput, 'scopeKey' | 'personaId' | 'visibility'>, targetAtomIds: readonly string[]): string[] {
  const find = db.prepare(`SELECT a.id FROM links l JOIN atoms a ON a.id = l.dst_id
    WHERE l.src_id = ? AND l.relation = 'DERIVED_FROM' AND l.scope_key = ? AND l.visibility = ?
    AND a.kind = 'utterance' AND a.scope_key = ? AND a.visibility = ? AND a.persona_id IS ?
    AND length(trim(a.content)) > 0 ORDER BY a.seq DESC LIMIT 5`);
  return [...new Set(targetAtomIds.flatMap((id) => (find.all(id, partition.scopeKey, partition.visibility,
    partition.scopeKey, partition.visibility, partition.personaId ?? null) as Array<{ id: string }>).map((row) => row.id)))];
}

function normalizedFact(content: string): string {
  return content.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Weak claims with a divergent value under a trusted subject must remain outside the ledger until review. */
export function writeUntrustedClaim(db: Database, rawInput: SupersedeInput, mode: 'append' | 'supersede'): { atomId: string } | { reviewId: string } | undefined {
  const input = { ...rawInput, subjectKey: rawInput.subjectKey.trim() };
  if (!input.subjectKey) throw new Error('Claim subjectKey must not be empty');
  if (reservedPortrait(input.subjectKey, input.meta ?? {})) throw new Error('Member portrait fields require the portrait editor');
  return db.transaction(() => {
    if (!permitsClaim(db, input)) return;
    const now = input.createdAt ?? Date.now();
    if (input.expiresAt !== undefined && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now)) {
      throw new Error('Claim expiresAt must be a safe integer later than createdAt');
    }
    if (sourceTrustRank(input.meta?.sourceTrust) <= 2) {
      if (input.targetAtomIds) throw new Error('Untrusted claims require a single explicit replacement target');
      const target = input.targetAtomId === undefined ? undefined : explicitSupersedeTarget(db, input, input.targetAtomId, now);
      // Explicit corrections can reschedule a plan, but cannot make it stand in for a current fact.
      const intent = classifyTemporalClaim(input.content, input.meta ?? {}).temporal;
      if (target && (reservedPortrait(target.subject_key ?? '', memoryMeta(target.meta))
        || classifyTemporalClaim(target.content, memoryMeta(target.meta)).temporal !== intent)) return undefined;
      const active = db.prepare(`SELECT id, content, meta, subject_key, expires_at FROM atoms WHERE ${ACTIVE_CLAIMS}
        AND subject_key = ? ORDER BY seq DESC`)
        .all(now, input.scopeKey, input.visibility, input.personaId ?? null, input.subjectKey) as Target[];
      const high = active.filter((row) => persistedClaimTrustRank(memoryMeta(row.meta)) >= 3);
      const proposed = normalizedFact(input.content);
      const comparisons = target && persistedClaimTrustRank(memoryMeta(target.meta)) >= 3 ? [target] : high;
      if (comparisons.some((row) => normalizedFact(row.content) === proposed)) return undefined;
      if (high.length > 0) {
        const comparedAtomIds = [...new Set([...comparisons, ...(target ? [target] : [])].map(({ id }) => id))];
        const sameLifetime = high.filter((row) => row.expires_at === (input.expiresAt ?? null)
          && classifyTemporalClaim(row.content, memoryMeta(row.meta)).temporal === 'current');
        const targetAtomIds = target ? [target.id] : intent === 'current' && sameLifetime.length === 1 ? [sameLifetime[0]!.id] : [];
        const dedupeKey = createHash('sha256').update(JSON.stringify([
          input.visibility, input.subjectKey, input.expiresAt ?? null, proposed, comparedAtomIds, targetAtomIds,
        ])).digest('hex');
        const review = enqueueMemoryReview(db, {
          kind: 'trust_conflict', scopeKey: input.scopeKey, personaId: input.personaId, visibility: input.visibility, dedupeKey,
          evidence: readClaimReviewEvidence(db, input, comparedAtomIds),
          payload: { targetAtomIds, comparedAtomIds, content: input.content, subjectKey: input.subjectKey, anchors: input.anchors,
            proposedSourceIds: input.sourceAtomIds ?? [], expiresAt: input.expiresAt, meta: input.meta },
        }, now, { reuseRejected: true });
        return review.status === 'rejected' ? undefined : { reviewId: review.id };
      }
    }
    return { atomId: applySupersede(db, input, mode === 'append' ? { match: 'explicit' } : undefined).claim.id };
  }).immediate();
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : undefined;
}

function activeTargets(db: Database, review: MemoryReview, ids: string[] | undefined, now: number): Target[] | undefined {
  if (!ids?.length || new Set(ids).size !== ids.length) return undefined;
  const find = db.prepare(`SELECT id, subject_key, content, expires_at, meta FROM atoms WHERE id = ? AND ${ACTIVE_CLAIMS}`);
  const targets = ids.map((id) => find.get(id, now, review.scopeKey, review.visibility, review.personaId) as Target | undefined);
  return targets.every((target): target is Target => target !== undefined) ? targets : undefined;
}

export function memoryReviewCard(db: Database, review: MemoryReview, caller: PrivacyViewer) {
  if (review.kind === 'core_block_proposal') {
    const { key, content, claimIds } = review.payload;
    const current = typeof key === 'string' ? coreBlockStore(db).get(review.scopeKey, key, review.personaId ?? undefined) : undefined;
    return { id: review.id, kind: review.kind, status: review.status, createdAt: review.createdAt, resolvedAt: review.resolvedAt,
      blockKey: typeof key === 'string' ? key : undefined,
      content: typeof content === 'string' ? content : '',
      previous: current?.visibility === review.visibility ? [{ id: current.key, content: current.content, willReplace: true }] : [],
      evidence: readReviewSources(db, review, caller, stringArray(claimIds) ?? []) ?? [], proposedEvidence: [] };
  }
  const targetIds = new Set(stringArray(review.payload.targetAtomIds) ?? []);
  const ids = stringArray(review.payload.comparedAtomIds) ?? [...targetIds];
  const target = db.prepare(`SELECT id, content FROM atoms WHERE id = ? AND kind = 'claim'
    AND scope_key = ? AND visibility = ? AND persona_id IS ?`);
  const previous = ids.flatMap((id) => {
    const row = target.get(id, review.scopeKey, review.visibility, review.personaId) as Pick<Target, 'id' | 'content'> | undefined;
    return row ? [{ ...row, willReplace: targetIds.has(id) }] : [];
  });
  const evidence = readReviewSources(db, review, caller, ids) ?? [];
  const proposedEvidence = readScopedUtterances(db, review, caller, stringArray(review.payload.proposedSourceIds) ?? []) ?? [];
  return { id: review.id, kind: review.kind, status: review.status, createdAt: review.createdAt, resolvedAt: review.resolvedAt,
    content: typeof review.payload.content === 'string' ? review.payload.content : '', previous, evidence, proposedEvidence,
    independentAddition: review.kind === 'trust_conflict' && targetIds.size === 0 };
}

function approveClaimReview(db: Database, review: MemoryReview, caller: PrivacyViewer, now: number): boolean {
  const { content, subjectKey, expiresAt, reason, meta } = review.payload;
  if (typeof content !== 'string' || !content.trim() || typeof subjectKey !== 'string' || !subjectKey.trim()) return false;
  if (expiresAt !== undefined && (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= now)) return false;
  const targetIds = stringArray(review.payload.targetAtomIds);
  const targets = activeTargets(db, review, stringArray(review.payload.comparedAtomIds) ?? targetIds, now);
  if (!targetIds || new Set(targetIds).size !== targetIds.length) return false;
  if (!targets?.length) return false;
  const ids = targets.map(({ id }) => id);
  if (targetIds.some((id) => !targets.some((target) => target.id === id && target.expires_at === (expiresAt ?? null)))) return false;
  const sources = readReviewSources(db, review, caller, ids);
  if (!sources) return false;
  const cross = review.kind === 'cross_subject_merge';
  const safeMeta = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta as Record<string, unknown> : {};
  if (reservedPortrait(subjectKey, safeMeta) || targets.some(t => reservedPortrait(t.subject_key, memoryMeta(t.meta)))) return false;
  const intent = classifyTemporalClaim(content, safeMeta).temporal;
  if (targetIds.length && ((review.kind !== 'trust_conflict' && intent !== 'current')
    || targets.some(t => targetIds.includes(t.id) && classifyTemporalClaim(t.content, memoryMeta(t.meta)).temporal !== intent))) return false;
  const contradiction = safeMeta.reconciled === 'contradiction';
  const duplicate = cross || safeMeta.reconciled === 'duplicate';
  const proposed = readScopedUtterances(db, review, caller, stringArray(review.payload.proposedSourceIds) ?? []);
  if (!proposed) return false;
  let sourceAtomIds = proposed.map(({ id }) => id);
  if (duplicate || contradiction) {
    const linked = db.prepare(`SELECT 1 FROM links WHERE relation = 'DERIVED_FROM'
      AND src_id = ? AND dst_id = ? AND scope_key = ? AND visibility = ?`);
    const supports = (targetId: string, sourceId: string) => linked.get(targetId, sourceId, review.scopeKey, review.visibility);
    const checkedIds = [...new Set([...targetIds, ...[...sources, ...proposed].map(({ id }) => id)])];
    const quarantined = db.prepare(`SELECT 1 FROM atoms a WHERE a.id IN (SELECT value FROM json_each(?))
      AND NOT (${eligibleReviewEvidenceSql('a', '?')}) LIMIT 1`).get(JSON.stringify(checkedIds), review.id);
    if (targets.length < 2 || targetIds.length !== targets.length ||
        cross !== targets.some((target) => target.subject_key !== subjectKey) ||
        !targets.some((target) => target.subject_key === subjectKey && target.content === content) ||
        quarantined ||
        targets.some((target) => !sources.some(({ id }) => supports(target.id, id)))) return false;
    if (duplicate) {
      sourceAtomIds = sources.map(({ id }) => id);
    } else {
      const winner = targets.find((target) => target.id === review.payload.winnerId
        && target.subject_key === subjectKey && target.content === content);
      const cited = stringArray(review.payload.citedSourceIds);
      const evidenceIds = new Set(sources.map(({ id }) => id));
      if (!winner || !cited?.length || cited.some((id) => !evidenceIds.has(id) || !supports(winner.id, id))) return false;
      sourceAtomIds = cited;
    }
  } else if (targetIds.length > 1 || targets.some((target) => target.subject_key !== subjectKey)) return false;
  const approved: SupersedeInput = {
    scopeKey: review.scopeKey, visibility: review.visibility, personaId: review.personaId ?? undefined,
    content, subjectKey, expiresAt, anchors: stringArray(review.payload.anchors), createdAt: now,
    targetAtomIds: targetIds.length > 0 ? targetIds : undefined,
    sourceAtomIds: [...new Set(sourceAtomIds)],
    evidence: typeof reason === 'string' ? reason : 'Approved in Studio',
    meta: { ...safeMeta, sourceTrust: 'admin_explicit', reviewId: review.id },
  };
  if (!permitsClaim(db, approved)) return false;
  applySupersede(db, approved, { match: 'explicit', ...(cross ? { allowCrossSubject: true, reviewId: review.id } : {}) });
  return true;
}

export function resolveMemoryReview(db: Database, input: {
  id: string;
  caller: PrivacyViewer;
  personaId: string | null;
  action: 'approve' | 'reject';
  now?: number;
}): 'approved' | 'rejected' | 'stale' | 'missing' | 'resolved' {
  const now = input.now ?? Date.now();
  return db.transaction(() => {
    const review = getMemoryReview(db, input.id, input.caller, input.personaId);
    if (!review) return 'missing';
    if (review.status !== 'pending') return 'resolved';
    const apply = review.kind === 'core_block_proposal' ? approveCoreBlockReview : approveClaimReview;
    const status = input.action === 'reject' ? 'rejected'
      : apply(db, review, input.caller, now) ? 'approved' : 'stale';
    if (status === 'approved' && review.kind === 'cross_subject_merge') return status;
    const update = db.prepare("UPDATE memory_review_queue SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'")
      .run(status, now, review.id);
    if (update.changes !== 1) throw new Error('Memory review changed during resolution');
    return status;
  }).immediate();
}
