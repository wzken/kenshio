import type { Database } from 'better-sqlite3';
import { boundOrDefaultPersona, personaContextOf } from '../engine/persona-resolve.ts';
import { networkOfPlatform } from '../engine/scope.ts';
import type { CognitiveLedger, LongTermMemoryService, ScopeKey } from './contracts.ts';
import { outsideLearningHoldSql } from './learning-holds.ts';
import { learnableAtomSql } from './learning-policy.ts';
import { eligibleReviewEvidenceSql } from './review-evidence.ts';
import { parseScopeKey } from './scope-key.ts';
import { fictionalOrConditional } from './temporal-claim.ts';

type Reader = NonNullable<LongTermMemoryService['personaLearningWindow']>;
type Line = NonNullable<ReturnType<Reader>>['lines'][number];
const LIMIT = 300;

/** The event is a lookup key, never a source of text. At collection time an observed
 * turn may still be running; any model-use hold vetoes it even then. At use time
 * resolve the current binding again and require the linked inbound for every reply. */
export function personaLearningWindow(db: Database, access: Pick<CognitiveLedger, 'personas' | 'privacy'>,
  ...[scopeKey, source]: Parameters<Reader>): ReturnType<Reader> {
  const scope = parseScopeKey(scopeKey);
  if (scope?.chatType !== 'group' || scope.network === 'persona' || scopeKey.length > 512) return;
  const persona = boundOrDefaultPersona(access.personas, scopeKey as ScopeKey);
  if (!persona) return;
  const capture = 'messageId' in source;
  if (capture ? !source.messageId?.trim() || !source.authorId?.trim() || !source.adapterId?.trim()
    : !Array.isArray(source.atomIds) || !source.atomIds.length || source.atomIds.length > LIMIT
      || source.atomIds.some(id => typeof id !== 'string' || !id || id.length > 128)) return;
  const now = Date.now();
  const wall = access.privacy.clause({ scopeKey: scopeKey as ScopeKey, ...scope, now }, 'a', { personaContext: personaContextOf(persona) });
  const partition = persona.memoryMode === 'persona' ? persona.id : null;
  const meta = `(CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END)`;
  const impulse = `json_extract(${meta},'$.impulseId')`;
  const committed = `EXISTS (SELECT 1 FROM turn_traces t WHERE t.impulse_id=${impulse} AND t.scope_key=a.scope_key
    AND t.route IN ('chat','pulse') AND t.outcome='committed' AND t.persona_id=? AND t.finished_at BETWEEN a.created_at AND ?)`;
  // Use the unique adapter key in the per-message hot path. Bound the batch
  // before provenance checks, including in rooms full of ineligible messages.
  const window = capture
    ? `SELECT seq FROM atoms WHERE scope_key=? AND adapter_id=? AND message_id=? AND author_id=?`
    : `SELECT seq FROM atoms INDEXED BY idx_atoms_scope_persona WHERE scope_key=? AND persona_id IS ? AND is_active=1
       ORDER BY seq DESC LIMIT ${LIMIT}`;
  const rows = db.prepare<unknown[], Line & { adapterId: string }>(`WITH window AS MATERIALIZED (${window})
    SELECT a.seq,a.id,a.author_id AS authorId,a.content,a.created_at AS createdAt,a.adapter_id AS adapterId,
      ${impulse} AS impulseId,json_extract(${meta},'$.threadId') AS threadId
    FROM window w CROSS JOIN atoms a ON a.seq=w.seq
    WHERE a.kind='utterance' AND a.is_active=1 AND a.visibility='group_shared' AND (${wall.sql})
      AND a.created_at BETWEEN ? AND ? AND length(a.content) BETWEEN 1 AND 512 AND instr(a.content,char(0))=0
      AND ${learnableAtomSql('a')} AND ${outsideLearningHoldSql(db)} AND ${eligibleReviewEvidenceSql('a')}
      ${capture ? '' : `AND ${impulse} IN (SELECT value FROM json_each(?))`}
      AND ((a.author_id IS NOT NULL AND length(trim(a.message_id))>0 AND ${impulse}=a.id
        AND json_extract(${meta},'$.origin')='inbound' AND json_type(${meta},'$.source') IS NULL
        AND (json_type(${meta},'$.socialTarget') IS NULL OR json_extract(${meta},'$.socialTarget') IN ('bot','open'))
        AND (json_type(${meta},'$.sourceTrust') IS NULL OR json_extract(${meta},'$.sourceTrust')='inbound_group')
        AND ((json_type(${meta},'$.observed')='true' AND NOT EXISTS (
          SELECT 1 FROM turn_traces t WHERE t.impulse_id=a.id AND t.scope_key=a.scope_key
            AND t.outcome NOT IN ('observed'${capture ? ",'running'" : ''}))) OR ${committed}))
      ${capture ? '' : `OR (a.author_id IS NULL AND json_extract(${meta},'$.source')='reply.send' AND ${committed}
        AND EXISTS (SELECT 1 FROM effect_outbox o WHERE o.scope_key=a.scope_key AND o.atom_id=a.id
          AND o.idempotency_key=json_extract(${meta},'$.idempotencyKey') AND o.status='delivered'))`})
    ORDER BY a.seq`).all(scopeKey, ...(capture ? [source.adapterId, source.messageId, source.authorId] : [partition]),
    ...wall.params, now - 14 * 86_400_000, now, ...(capture ? [] : [JSON.stringify(source.atomIds)]),
    persona.id, now, ...(capture ? [] : [persona.id, now]));
  const inputs = new Map<string, Line>();
  const lines: Line[] = [];
  for (const { adapterId, ...line } of rows) {
    if (!adapterId || !/^[A-Za-z0-9_-]+$/.test(adapterId) || networkOfPlatform(adapterId) !== scope.network || fictionalOrConditional(line.content)
      || (line.threadId !== null && typeof line.threadId !== 'string')) continue;
    if (line.authorId !== null) {
      if (!/^[A-Za-z0-9_.@-]{1,128}$/.test(line.authorId)) continue;
      inputs.set(line.id, line);
    } else {
      const input = inputs.get(line.impulseId);
      if (!input || input.createdAt > line.createdAt) continue;
      line.threadId = input.threadId;
    }
    lines.push(line);
  }
  return { personaId: persona.id, revision: persona.revision, lines };
}
