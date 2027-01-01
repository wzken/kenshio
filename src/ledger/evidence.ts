import type { Database } from 'better-sqlite3';
import type { PersonaContext, PrivacyViewer, PrivacyWall } from '../contracts.ts';
import { memoryConsentSnapshot, memoryConsentSql } from './memory-consent.ts';

interface EvidenceRow {
  id: string;
  content: string;
  created_at: number;
}

/** Only direct, authorized evidence of an active claim. Index pruning has no bearing on source visibility. */
export function readMemoryEvidence(
  db: Database,
  privacy: PrivacyWall,
  input: { atomId: string; viewer: PrivacyViewer; personaContext?: PersonaContext; now?: number },
): string {
  const claimClause = privacy.clause(input.viewer, 'c', { personaContext: input.personaContext });
  const sourceClause = privacy.clause(input.viewer, 's', { personaContext: input.personaContext });
  const consent = memoryConsentSnapshot(db, input.viewer.scopeKey);
  const claim = db.prepare(
    `SELECT c.id, substr(c.content, 1, 501) AS content, c.created_at
     FROM atoms c
     WHERE c.id = ? AND c.kind = 'claim' AND c.is_active = 1
       AND (c.expires_at IS NULL OR c.expires_at > ?)
        AND ${claimClause.sql} AND ${memoryConsentSql('c')} AND ${memoryConsentSql('c', 'viewer')}
       AND NOT EXISTS (SELECT 1 FROM links WHERE relation = 'SUPERSEDES' AND dst_id = c.id)`,
  ).get(input.atomId, input.now ?? Date.now(), ...claimClause.params, input.viewer.scopeKey) as EvidenceRow | undefined;
  if (!claim || consent.restricted(claim.content)) return 'not_found';

  const sources = db.prepare(
    `SELECT s.id, substr(s.content, 1, 501) AS content, s.created_at
     FROM links l JOIN atoms c ON c.id = l.src_id JOIN atoms s ON s.id = l.dst_id
     WHERE l.src_id = ? AND l.relation = 'DERIVED_FROM' AND s.kind = 'utterance'
       AND l.scope_key = c.scope_key AND l.visibility = c.visibility
       AND s.scope_key = c.scope_key AND s.visibility = c.visibility AND s.persona_id IS c.persona_id
        AND ${sourceClause.sql} AND ${memoryConsentSql('s')} AND ${memoryConsentSql('s', 'viewer')}
        AND CASE WHEN json_valid(s.meta) THEN COALESCE(json_type(s.meta,'$.sessionOnly'),'false')='false' ELSE 0 END
     ORDER BY s.seq ASC LIMIT 6`,
  ).all(claim.id, ...sourceClause.params, input.viewer.scopeKey) as EvidenceRow[];
  if (sources.some(source => consent.restricted(source.content))) return 'not_found';
  const format = (row: EvidenceRow) => ({
    atomId: row.id,
    content: row.content.length > 500 ? `${row.content.slice(0, 500)}…` : row.content,
    createdAt: row.created_at,
  });
  return JSON.stringify({
    claim: format(claim),
    sources: sources.slice(0, 5).map(format),
    truncated: sources.length > 5 || [claim, ...sources].some((row) => row.content.length > 500),
  });
}
