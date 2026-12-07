/** Pending, stale and rejected trust reviews quarantine proposed evidence and the episodes that cite it. */
export function eligibleReviewEvidenceSql(atomAlias: string, excludedReviewIdPlaceholder?: '?'): string {
  const episode = `(${atomAlias}.kind = 'claim' AND ${atomAlias}.subject_key GLOB 'episode:*')`;
  return `NOT EXISTS (
    SELECT 1 FROM memory_review_queue review
    WHERE review.scope_key = ${atomAlias}.scope_key AND review.persona_id IS ${atomAlias}.persona_id
      AND review.visibility = ${atomAlias}.visibility AND review.kind = 'trust_conflict'
      AND review.status IN ('pending', 'rejected', 'stale')
      ${excludedReviewIdPlaceholder ? 'AND review.id <> ?' : ''}
      AND (json_extract(review.payload_json, '$.proposedAtomId') = ${atomAlias}.id
        OR ((${atomAlias}.kind = 'utterance' OR ${episode}) AND EXISTS (
          SELECT 1 FROM json_each(review.payload_json, '$.proposedSourceIds') source
          WHERE source.value = ${atomAlias}.id OR (${episode} AND EXISTS (
            SELECT 1 FROM links evidence WHERE evidence.src_id = ${atomAlias}.id AND evidence.dst_id = source.value
              AND evidence.relation = 'DERIVED_FROM'
          ))
        )))
  )`;
}
