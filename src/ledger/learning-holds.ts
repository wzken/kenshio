import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { ScopeKey, StorageService } from '../contracts.ts';
import { learnableAtomSql } from './learning-policy.ts';
import { eligibleReviewEvidenceSql } from './review-evidence.ts';

type FilterStage = 'input' | 'output' | 'unknown';
type Task = 'distill' | 'episodes' | 'reconciliation' | 'profiles';
const installed = new WeakSet<Database>();

// A receipt describes one refused request, not a verdict about any of its members.
// seq is immutable and globally unique. Keep the exact set instead of a continuous
// range, which might include an unrelated conversation or an omitted source.
export function installLearningHolds(storage: Pick<StorageService, 'ensureSchema' | 'db'>) {
  storage.ensureSchema('memory-system', 1, ['memory_learning_holds'], [
    `CREATE TABLE memory_learning_holds (
      batch_id TEXT NOT NULL,
      task TEXT NOT NULL CHECK(task IN ('distill','episodes','reconciliation','profiles')),
      scope_key TEXT NOT NULL,
      persona_id TEXT,
      atom_seq INTEGER NOT NULL CHECK(typeof(atom_seq)='integer' AND atom_seq>0),
      filter_stage TEXT NOT NULL CHECK(filter_stage IN ('input','output','unknown')),
      created_at INTEGER NOT NULL,
      PRIMARY KEY(atom_seq,batch_id)
    )`,
    'CREATE INDEX idx_learning_holds_partition ON memory_learning_holds(scope_key,persona_id,created_at,batch_id)',
  ]);
  // ensureSchema validates the marker and table set, not the columns and index.
  // Compile a read-only probe before starting the workers; never repair partial state.
  storage.db.prepare(`SELECT batch_id,task,scope_key,persona_id,atom_seq,filter_stage,created_at
    FROM memory_learning_holds INDEXED BY idx_learning_holds_partition LIMIT 0`).all();
  installed.add(storage.db);
}

export function contentFilterStage(error: unknown): FilterStage | undefined {
  if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'CONTENT_FILTER') return;
  const stage = 'filterStage' in error && error.filterStage;
  return stage === 'input' || stage === 'output' ? stage : 'unknown';
}

// Raw ledger primitives also run without the optional memory-system plugin. In
// that case there is no hold history; a refusal must still fail to settle below.
export function outsideLearningHoldSql(db: Database, alias: 'a' | 's' | 'u' = 'a', purpose?: 'distill-context') {
  if (!installed.has(db) && !db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='memory_learning_holds'").get()) return '1';
  // A distill receipt for a claim (not an utterance) describes optional prompt context.
  // It must not withdraw the claim from unrelated maintenance or change its evidence.
  const relevant = purpose === 'distill-context' ? '' : `AND (h.task <> 'distill' OR ${alias}.kind <> 'claim')`;
  return `NOT EXISTS (SELECT 1 FROM memory_learning_holds h WHERE h.atom_seq=${alias}.seq
    AND h.scope_key=${alias}.scope_key AND h.persona_id IS ${alias}.persona_id ${relevant})`;
}

/** A second, clean citation cannot launder a restricted original into a new model request.
 * The caller still applies the privacy wall and the claim's own eligibility checks. */
export function availableLearningClaimSql(db: Database, purpose?: 'distill-context') {
  return `(${outsideLearningHoldSql(db, 'a', purpose)} AND NOT EXISTS (
    SELECT 1 FROM links l JOIN atoms u ON u.id=l.dst_id WHERE l.src_id=a.id AND l.relation='DERIVED_FROM'
      AND l.scope_key=a.scope_key AND l.visibility=a.visibility AND u.kind='utterance'
      AND u.scope_key=a.scope_key AND u.visibility=a.visibility AND u.persona_id IS a.persona_id
      AND NOT (${learnableAtomSql('u')} AND ${outsideLearningHoldSql(db, 'u')} AND ${eligibleReviewEvidenceSql('u')})
  ))`;
}

export function holdLearningBatch(db: Database, task: Task, stage: FilterStage, scopeKey: ScopeKey,
  personaId: string | null, sources: readonly { seq: number }[], at: number) {
  if (!db.inTransaction || !sources.length) throw new Error('Invalid learning hold');
  const batch = randomUUID();
  const save = db.prepare(`INSERT INTO memory_learning_holds
    (batch_id,task,scope_key,persona_id,atom_seq,filter_stage,created_at) VALUES (?,?,?,?,?,?,?)`);
  // One claim may be both a relevant FTS hit and an outstanding commitment.
  for (const seq of new Set(sources.map(source => source.seq))) save.run(batch, task, scopeKey, personaId, seq, stage, at);
}
