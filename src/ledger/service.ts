import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { PERSONA_SELF_SCOPE_RE } from '../contracts.ts';
import type {
  AtomRecord,
  ClaimInput,
  CognitiveLedger,
  CoreBlock,
  CoreBlockStore,
  CoreBlockUpsert,
  DirectiveInput,
  ForgetClaimInput,
  LedgerKindStat,
  LedgerScopeHealth,
  LedgerScopeOverview,
  LinkInput,
  LinkRecord,
  MemberAliasRecord,
  PersonaContext,
  RecentAtomsOptions,
  ScopeKey,
  SupersedeResult,
  UtteranceInput,
} from '../contracts.ts';
import { indexAtomFts, removeAtomFts } from './indexes.ts';
import { createPersonaStore, validatePersonaSelfMemoryContent } from './personas.ts';
import { createPrivacyWall, parseScopeKey } from './privacy.ts';
import { applySupersede, rollbackSupersede, rollbackSupersedeBatch } from './supersede.ts';
import { persistedClaimTrustRank } from './source-trust.ts';
import { retireBlock, retiredRevision } from './maintenance-store.ts';
import { memoryConsentSnapshot } from './memory-consent.ts';
import { permitsClaim } from './learning-policy.ts';
import { journalCoreChange } from './portrait-journal.ts';
import { assertMemberWrite } from './member-portrait.ts';
import { classifyTemporalClaim } from './temporal-claim.ts';

type Row = Record<string, unknown>;

function parseJson(value: unknown, fallback: unknown): unknown {
  if (typeof value !== 'string' || !value) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function atomFromRow(row: Row): AtomRecord {
  return {
    seq: Number(row.seq),
    id: String(row.id),
    kind: String(row.kind) as AtomRecord['kind'],
    scopeKey: String(row.scope_key) as ScopeKey,
    visibility: String(row.visibility) as AtomRecord['visibility'],
    ...(row.persona_id ? { personaId: String(row.persona_id) } : {}),
    ...(row.adapter_id ? { adapterId: String(row.adapter_id) } : {}),
    content: String(row.content),
    ...(row.subject_key ? { subjectKey: String(row.subject_key) } : {}),
    anchors: String(row.anchors ?? '').split(/\s+/).filter(Boolean),
    ...(row.author_id ? { authorId: String(row.author_id) } : {}),
    ...(row.author_name ? { authorName: String(row.author_name) } : {}),
    ...(row.sender_role ? { senderRole: String(row.sender_role) as AtomRecord['senderRole'] } : {}),
    ...(row.message_id ? { messageId: String(row.message_id) } : {}),
    ...(row.enriched_text ? { enrichedText: String(row.enriched_text) } : {}),
    ...(row.media_sha256 ? { mediaSha256: String(row.media_sha256) } : {}),
    ...(row.directive_json ? { directive: parseJson(row.directive_json, undefined) as AtomRecord['directive'] } : {}),
    meta: parseJson(row.meta, {}) as Record<string, unknown>,
    isActive: Number(row.is_active) === 1,
    ...(row.superseded_at ? { supersededAt: Number(row.superseded_at) } : {}),
    ...(row.expires_at != null ? { expiresAt: Number(row.expires_at) } : {}),
    accessCount: Number(row.access_count),
    ...(row.last_access_at != null ? { lastAccessAt: Number(row.last_access_at) } : {}),
    createdAt: Number(row.created_at),
  };
}

function linkFromRow(row: Row): LinkRecord {
  return {
    seq: Number(row.seq),
    srcId: String(row.src_id),
    dstId: String(row.dst_id),
    relation: String(row.relation) as LinkRecord['relation'],
    scopeKey: String(row.scope_key) as ScopeKey,
    visibility: String(row.visibility) as LinkRecord['visibility'],
    weight: Number(row.weight),
    ...(row.evidence ? { evidence: String(row.evidence) } : {}),
    meta: parseJson(row.meta, {}) as Record<string, unknown>,
    createdAt: Number(row.created_at),
  };
}

function normalizeAnchors(anchors: readonly string[] | undefined): string {
  return (anchors ?? []).map((anchor) => anchor.trim().toLowerCase()).filter(Boolean).join(' ');
}

export function coreBlockStore(db: Database): CoreBlockStore {
  const blockAt = (scopeKey: ScopeKey, key: string, personaId?: string) =>
    db.prepare<unknown[], Pick<CoreBlock, 'revision' | 'content' | 'visibility'>>(
      'SELECT revision, content, visibility FROM core_blocks WHERE scope_key = ? AND key = ? AND persona_id IS ?')
      .get(scopeKey, key, personaId ?? null);
  const list = (scopeKey: ScopeKey, personaId?: string): CoreBlock[] =>
    (db.prepare('SELECT * FROM core_blocks WHERE scope_key = ? AND persona_id IS ? ORDER BY key').all(scopeKey, personaId ?? null) as Row[]).map((row) => ({
      scopeKey: String(row.scope_key) as ScopeKey,
      key: String(row.key),
      visibility: String(row.visibility) as CoreBlock['visibility'],
      ...(row.persona_id ? { personaId: String(row.persona_id) } : {}),
      label: String(row.label),
      content: String(row.content),
      revision: Number(row.revision),
      updatedAt: Number(row.updated_at),
      meta: parseJson(row.meta, {}) as Record<string, unknown>,
    }));
  return {
    get(scopeKey, key, personaId) { return list(scopeKey, personaId).find((block) => block.key === key); },
    list,
    upsert(input: CoreBlockUpsert): CoreBlock {
      const run = db.transaction((): CoreBlock => {
        if (String(input.scopeKey).startsWith('persona:')) {
          if (!PERSONA_SELF_SCOPE_RE.test(input.scopeKey) || !input.personaId || input.scopeKey !== `persona:${input.personaId}` || input.visibility !== 'public') {
            throw new Error('persona self memory scope/persona/visibility mismatch');
          }
          if (!db.prepare('SELECT 1 FROM personas WHERE id = ?').get(input.personaId)) {
            throw new Error(`persona not found: ${input.personaId}`);
          }
          validatePersonaSelfMemoryContent(input.content);
          validatePersonaSelfMemoryContent(input.label);
        }
        const priorBlock = blockAt(input.scopeKey, input.key, input.personaId);
        const current = priorBlock?.revision;
        if (input.expectedRevision !== undefined && (current ?? 0) !== input.expectedRevision) {
          throw new Error(`core block revision conflict: expected ${input.expectedRevision}`);
        }
        journalCoreChange(db, input.scopeKey, input.key, input.personaId, priorBlock, input);
        const previous = current ?? retiredRevision(db, input.scopeKey, input.key, input.personaId);
        const revision = previous + 1;
        if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid core revision');
        db.prepare(
          `INSERT INTO core_blocks (scope_key, key, visibility, label, content, revision, updated_at, meta, persona_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET
             visibility=excluded.visibility, label=excluded.label, content=excluded.content,
             revision=excluded.revision, updated_at=excluded.updated_at, meta=excluded.meta`,
        ).run(input.scopeKey, input.key, input.visibility, input.label, input.content, revision, Date.now(), JSON.stringify(input.meta ?? {}), input.personaId ?? null);
        const block = list(input.scopeKey, input.personaId).find((item) => item.key === input.key);
        if (!block) throw new Error('failed to read core block');
        return block;
      });
      return run.immediate();
    },
    remove(scopeKey, key, personaId) {
      return db.transaction(() => {
        const priorBlock = blockAt(scopeKey, key, personaId);
        if (!priorBlock) return false;
        journalCoreChange(db, scopeKey, key, personaId, priorBlock);
        retireBlock(db, scopeKey, key, personaId, priorBlock.revision);
        db.prepare('DELETE FROM core_blocks WHERE scope_key = ? AND key = ? AND persona_id IS ?').run(scopeKey, key, personaId ?? null);
        db.prepare(`UPDATE memory_review_queue SET status = 'stale', resolved_at = ?
          WHERE scope_key = ? AND persona_id IS ? AND dedupe_key = ? AND kind = 'core_block_proposal' AND status = 'pending'`)
          .run(Date.now(), scopeKey, personaId ?? null, key);
        return true;
      }).immediate();
    },
  };
}

function tableExists(db: Database, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

/** 向量回填覆盖率只统计非空、活跃且未过期的 Claim，热/冷表都算“已向量化”。 */
function vectorCoverage(
  db: Database,
  scopeKey: ScopeKey,
  personaId: string | null,
): { eligible: number; vectorized: number; pending: number; ratio: number } {
  const eligible = db
    .prepare(
      "SELECT seq FROM atoms WHERE scope_key = ? AND persona_id IS ? AND kind = 'claim' AND is_active = 1 AND (expires_at IS NULL OR expires_at > ?) AND length(trim(content)) > 0",
    )
    .all(scopeKey, personaId, Date.now()) as Array<{ seq: number | bigint }>;
  if (eligible.length === 0) return { eligible: 0, vectorized: 0, pending: 0, ratio: 0 };

  const vectorSeqs = new Set<number>();
  for (const table of ['vec_atoms_hot', 'vec_atoms_cold'] as const) {
    if (!tableExists(db, table)) continue;
    try {
      const rows = db.prepare(`SELECT rowid FROM ${table}`).all() as Array<{ rowid: number | bigint }>;
      for (const row of rows) vectorSeqs.add(Number(row.rowid));
    } catch {
      // 向量表损坏时按未回填统计，健康接口仍可用。
    }
  }
  const vectorized = eligible.filter((row) => vectorSeqs.has(Number(row.seq))).length;
  return {
    eligible: eligible.length,
    vectorized,
    pending: eligible.length - vectorized,
    ratio: eligible.length > 0 ? Number((vectorized / eligible.length).toFixed(4)) : 0,
  };
}

function scopeCounts(db: Database, scopeKey: ScopeKey, personaId: string | null): {
  totalAtoms: number;
  activeAtoms: number;
  activeClaims: number;
  coreBlocks: number;
  kinds: LedgerKindStat[];
} {
  const totalAtoms = Number(
    (db.prepare('SELECT COUNT(*) AS c FROM atoms WHERE scope_key = ? AND persona_id IS ?').get(scopeKey, personaId) as { c: number }).c,
  );
  const active = db
    .prepare(
      `SELECT kind, COUNT(*) AS total, SUM(CASE WHEN is_active = 1 AND (expires_at IS NULL OR expires_at > ?) THEN 1 ELSE 0 END) AS active
       FROM atoms WHERE scope_key = ? AND persona_id IS ? GROUP BY kind`,
    )
    .all(Date.now(), scopeKey, personaId) as Array<{ kind: string; total: number; active: number | null }>;
  const byKind = new Map(active.map((row) => [row.kind, row]));
  const kinds: LedgerKindStat[] = (['utterance', 'claim', 'directive'] as const).map((kind) => ({
    kind,
    total: Number(byKind.get(kind)?.total ?? 0),
    active: Number(byKind.get(kind)?.active ?? 0),
  }));
  return {
    totalAtoms,
    activeAtoms: kinds.reduce((sum, row) => sum + row.active, 0),
    activeClaims: kinds.find((row) => row.kind === 'claim')?.active ?? 0,
    coreBlocks: Number(
      (db.prepare('SELECT COUNT(*) AS c FROM core_blocks WHERE scope_key = ? AND persona_id IS ?').get(scopeKey, personaId) as { c: number }).c,
    ),
    kinds,
  };
}

export type LearningPolicy = () => CognitiveLedger['longTermMode'];

export function createCognitiveLedger(db: Database, mode: LearningPolicy = () => 'full'): CognitiveLedger {
  const privacy = createPrivacyWall(db);
  const personas = createPersonaStore(db, mode);
  const blocks = coreBlockStore(db);
  function requireLearning(): void {
    if (mode() !== 'full') throw new Error('长期记忆写入已关闭');
  }

  function insertAtom(input: {
    id?: string; kind: AtomRecord['kind']; scopeKey: ScopeKey; visibility: AtomRecord['visibility'];
    content: string; subjectKey?: string; anchors?: readonly string[]; authorId?: string; authorName?: string;
    adapterId?: string; messageId?: string; enrichedText?: string; mediaSha256?: string;
    directiveJson?: string; createdAt?: number; expiresAt?: number; meta?: Record<string, unknown>; personaId?: string;
  }): AtomRecord {
    if (String(input.scopeKey).startsWith('persona:')) {
      if (input.kind !== 'claim') throw new Error('persona self memory only supports claims');
      if (!PERSONA_SELF_SCOPE_RE.test(input.scopeKey) || !input.personaId || input.scopeKey !== `persona:${input.personaId}` || input.visibility !== 'public') {
        throw new Error('persona self memory scope/persona/visibility mismatch');
      }
      if (!personas.get(input.personaId)) throw new Error(`persona not found: ${input.personaId}`);
      validatePersonaSelfMemoryContent(input.content);
    }
    const sessionOnly = mode() !== 'full' || input.meta?.sessionOnly === true || (input.kind === 'utterance'
      && [input.content, input.enrichedText ?? ''].some(memoryConsentSnapshot(db, input.scopeKey).restricted));
    const meta = sessionOnly ? { ...input.meta, sessionOnly: true } : input.meta ?? {};
    const id = input.id ?? `${input.kind}-${randomUUID()}`;
    const info = db.prepare(
      `INSERT INTO atoms (id, kind, scope_key, visibility, adapter_id, content, subject_key, anchors,
        author_id, author_name, message_id, enriched_text, media_sha256, directive_json, meta, created_at, persona_id, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, input.kind, input.scopeKey, input.visibility, input.adapterId ?? null, input.content,
      input.subjectKey ?? null, normalizeAnchors(input.anchors), input.authorId ?? null,
      input.authorName ?? null, input.messageId ?? null, input.enrichedText ?? null,
      input.mediaSha256 ?? null, input.directiveJson ?? null, JSON.stringify(meta),
      input.createdAt ?? Date.now(), input.personaId ?? null, input.expiresAt ?? null,
    );
    const row = db.prepare('SELECT * FROM atoms WHERE id = ?').get(id) as Row;
    if (!sessionOnly) indexAtomFts(db, { seq: Number(info.lastInsertRowid), content: input.content, ...(input.enrichedText ? { enrichedText: input.enrichedText } : {}) });
    return atomFromRow(row);
  }

  return {
    get longTermMode() { return mode(); },
    appendUtterance(input: UtteranceInput): AtomRecord {
      return db.transaction(() => insertAtom({
        ...input,
        kind: 'utterance',
      }))();
    },
    appendClaim(input: ClaimInput): AtomRecord {
      requireLearning();
      return db.transaction(() => {
        if (!permitsClaim(db, input)) throw new Error('当前私聊对该主题或记忆来源有限制');
        if (input.subjectKey) assertMemberWrite(db, input.scopeKey, input.subjectKey, input.personaId);
        const atom = insertAtom({ ...input, kind: 'claim' });
        for (const sourceId of input.sourceAtomIds ?? []) {
          if (!db.prepare('SELECT 1 FROM atoms WHERE id = ? AND scope_key = ? AND visibility = ? AND persona_id IS ?').get(sourceId, input.scopeKey, input.visibility, input.personaId ?? null)) continue;
          db.prepare(
            "INSERT OR IGNORE INTO links (src_id, dst_id, relation, scope_key, visibility, meta, created_at) VALUES (?, ?, 'DERIVED_FROM', ?, ?, '{}', ?)",
          ).run(atom.id, sourceId, input.scopeKey, input.visibility, input.createdAt ?? Date.now());
        }
        return atom;
      })();
    },
    appendDirective(input: DirectiveInput): AtomRecord {
      return db.transaction(() => insertAtom({
        id: input.id,
        kind: 'directive',
        personaId: input.personaId,
        scopeKey: input.scopeKey,
        visibility: input.visibility,
        content: input.directive.reason,
        authorId: input.authorId,
        directiveJson: JSON.stringify(input.directive),
        createdAt: input.createdAt,
        meta: input.meta,
      }))();
    },
    link(input: LinkInput): LinkRecord {
      requireLearning();
      if (input.relation === 'SUPERSEDES' && input.meta?.crossSubject !== undefined) {
        throw new Error('Cross-subject SUPERSEDES must be approved through memory review');
      }
      if (input.relation === 'SUPERSEDES') {
        const replacement = this.getAtom(input.srcId);
        const target = this.getAtom(input.dstId);
        if (replacement?.subjectKey) assertMemberWrite(db, replacement.scopeKey, replacement.subjectKey, replacement.personaId);
        if (target?.subjectKey) assertMemberWrite(db, target.scopeKey, target.subjectKey, target.personaId);
        if (replacement && target && persistedClaimTrustRank(replacement.meta) <= 2 && persistedClaimTrustRank(target.meta) >= 3) {
          throw new Error('Higher-trust claim requires memory review');
        }
      }
      const source = db.prepare('SELECT scope_key, visibility, persona_id FROM atoms WHERE id = ?').get(input.srcId) as Row | undefined;
      const target = db.prepare('SELECT scope_key, visibility, persona_id FROM atoms WHERE id = ?').get(input.dstId) as Row | undefined;
      if (!source || !target || source.scope_key !== input.scopeKey || target.scope_key !== input.scopeKey ||
          source.visibility !== input.visibility || target.visibility !== input.visibility || source.persona_id !== target.persona_id) {
        throw new Error('link endpoints must share scope, visibility and persona');
      }
      db.prepare(
        `INSERT OR IGNORE INTO links (src_id, dst_id, relation, scope_key, visibility, weight, evidence, meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.srcId, input.dstId, input.relation, input.scopeKey, input.visibility, input.weight ?? 1, input.evidence ?? null, JSON.stringify(input.meta ?? {}), input.createdAt ?? Date.now());
      const row = db.prepare(
        'SELECT * FROM links WHERE src_id = ? AND dst_id = ? AND relation = ?',
      ).get(input.srcId, input.dstId, input.relation) as Row;
      return linkFromRow(row);
    },
    supersede(input) { requireLearning(); return applySupersede(db, input); },
    rollbackSupersede(edgeSeq) { return rollbackSupersede(db, edgeSeq); },
    rollbackSupersedeBatch(mergedAtomId) { return rollbackSupersedeBatch(db, mergedAtomId); },
    getAtom(id) {
      const row = db.prepare('SELECT * FROM atoms WHERE id = ?').get(id) as Row | undefined;
      return row ? atomFromRow(row) : undefined;
    },
    recentAtoms(scopeKey, options: RecentAtomsOptions = {}) {
      const conditions = ['scope_key = ?', 'persona_id IS ?'];
      const personaId = options.personaContext?.memoryMode === 'persona' ? options.personaContext.personaId : null;
      const params: unknown[] = [scopeKey, personaId];
      if (!options.includeInactive) {
        conditions.push('is_active = 1', '(expires_at IS NULL OR expires_at > ?)');
        params.push(Date.now());
      }
      if (options.kinds?.length) {
        conditions.push(`kind IN (${options.kinds.map(() => '?').join(',')})`);
        params.push(...options.kinds);
      }
      params.push(Math.max(1, Math.min(500, options.limit ?? 20)));
      return (db.prepare(`SELECT * FROM atoms WHERE ${conditions.join(' AND ')} ORDER BY seq DESC LIMIT ?`).all(...params) as Row[]).map(atomFromRow);
    },
    forgetClaim(input: ForgetClaimInput): SupersedeResult {
      const run = db.transaction((): SupersedeResult => {
        const targetRow = db.prepare('SELECT * FROM atoms WHERE id = ?').get(input.atomId) as Row | undefined;
        if (!targetRow) throw new Error(`forget target not found: ${input.atomId}`);
        const target = atomFromRow(targetRow);
        if (target.scopeKey !== input.scopeKey) throw new Error('forget target is outside this scope');
        if (target.personaId !== input.personaId) throw new Error('forget target is outside this persona');
        if (target.kind !== 'claim') throw new Error('only claims can be forgotten');
        if (!target.isActive) throw new Error('claim is already inactive');
        if (!target.subjectKey) throw new Error('claim has no subject key');
        const result = applySupersede(db, {
          scopeKey: input.scopeKey,
          personaId: input.personaId,
          visibility: target.visibility,
          content: '（已忘记）',
          subjectKey: target.subjectKey,
          anchors: target.anchors,
          targetAtomId: target.id,
          meta: { sourceTrust: 'admin_explicit', temporal: classifyTemporalClaim(target.content, target.meta).temporal },
          ...(target.expiresAt !== undefined ? { expiresAt: target.expiresAt } : {}),
          evidence: input.reason ?? 'manual forget',
          ...(input.now !== undefined ? { createdAt: input.now } : {}),
        }, { tombstone: true });
        // tombstone 自身不再活跃：它只是 SUPERSEDES 边的载体，不能重新出现在召回里。
        const tombstone = db.prepare('SELECT * FROM atoms WHERE id = ?').get(result.claim.id) as Row;
        const meta = { ...(parseJson(tombstone.meta, {}) as Record<string, unknown>), forgotten: true };
        db.prepare('UPDATE atoms SET is_active = 0, superseded_at = ?, meta = ? WHERE id = ?').run(
          input.now ?? Date.now(),
          JSON.stringify(meta),
          result.claim.id,
        );
        removeAtomFts(db, result.claim.seq);
        return { ...result, claim: atomFromRow(db.prepare('SELECT * FROM atoms WHERE id = ?').get(result.claim.id) as Row) };
      });
      return run();
    },
    scopeOverview(scopeKey: ScopeKey, personaContext?: PersonaContext): LedgerScopeOverview {
      const personaId = personaContext?.memoryMode === 'persona' ? personaContext.personaId : null;
      const counts = scopeCounts(db, scopeKey, personaId);
      const coverage = vectorCoverage(db, scopeKey, personaId);
      const persona = personaContext ? personas.get(personaContext.personaId) : personas.personaForSession(scopeKey);
      return {
        scopeKey,
        activeClaims: counts.activeClaims,
        totalAtoms: counts.totalAtoms,
        activeAtoms: counts.activeAtoms,
        coreBlocks: counts.coreBlocks,
        vectorizedAtoms: coverage.vectorized,
        vectorEligibleAtoms: coverage.eligible,
        vectorCoverage: coverage.ratio,
        ...(persona ? { persona: { id: persona.id, name: persona.name } } : {}),
      };
    },
    scopeHealth(scopeKey: ScopeKey): LedgerScopeHealth {
      const counts = scopeCounts(db, scopeKey, null);
      const coverage = vectorCoverage(db, scopeKey, null);
      const members = Number(
        (db.prepare('SELECT COUNT(*) AS c FROM member_aliases WHERE scope_key = ?').get(scopeKey) as { c: number }).c,
      );
      const persona = personas.personaForSession(scopeKey);
      return {
        scopeKey,
        generatedAt: Date.now(),
        kinds: counts.kinds,
        totalAtoms: counts.totalAtoms,
        activeAtoms: counts.activeAtoms,
        activeClaims: counts.activeClaims,
        coreBlocks: counts.coreBlocks,
        vectorizedAtoms: coverage.vectorized,
        vectorEligibleAtoms: coverage.eligible,
        pendingVectors: coverage.pending,
        vectorCoverage: coverage.ratio,
        members,
        ...(persona ? { persona: { id: persona.id, name: persona.name } } : {}),
      };
    },
    listGroupMembers(scopeKey: ScopeKey): MemberAliasRecord[] {
      if (parseScopeKey(scopeKey)?.chatType !== 'group') return [];
      const rows = db
        .prepare(
          `SELECT uid, scope_key, alias, visibility, first_seen, last_seen
           FROM member_aliases WHERE scope_key = ? ORDER BY last_seen DESC LIMIT 500`,
        )
        .all(scopeKey) as Array<Record<string, unknown>>;
      return rows.map((row) => ({
        uid: String(row.uid),
        scopeKey: String(row.scope_key) as ScopeKey,
        alias: String(row.alias),
        visibility: 'group_shared' as const,
        firstSeen: Number(row.first_seen),
        lastSeen: Number(row.last_seen),
      }));
    },
    grantGroupMembership(input) { privacy.grantMembership(input); },
    withdrawGroupMembership(uid, groupScopeKey) { return privacy.revokeMembership(uid, groupScopeKey); },
    coreBlocks: { ...blocks, upsert(input) { requireLearning(); return blocks.upsert(input); } },
    personas,
    privacy,
  };
}
