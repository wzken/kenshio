import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { PERSONA_SELF_SCOPE_RE } from '../contracts.ts';
import type {
  AtomKind,
  AtomRecord,
  FollowupDirective,
  LinkRecord,
  LinkRelation,
  SenderRole,
  SupersedeBatchRollbackResult,
  SupersedeInput,
  SupersedeResult,
  SupersedeRollbackResult,
  Visibility,
} from '../contracts.ts';
import { validatePersonaSelfMemoryContent } from './personas.ts';
import { claimMediaForSources } from './claim-media.ts';
import { assertMemberWrite, reservedMemberKey } from './member-portrait.ts';
import { permitsClaim } from './learning-policy.ts';
import { memoryMeta, persistedClaimTrustRank, sourceTrustRank } from './source-trust.ts';
import { classifyTemporalClaim, type ClaimTime } from './temporal-claim.ts';
import {
  archiveAtomVector,
  indexAtomFts,
  removeAtomFts,
  restoreAtomVector,
  segmentForFts,
} from './indexes.ts';

/**
 * 确定性 SUPERSEDES 硬更替。
 *
 * 规则（不可被模型自由发挥）：
 * 1. 候选必须与新 Claim 同 `scope_key`、同 `visibility`、同 `subject_key`、同时间性质且活跃；
 * 2. 剔除主体词、停用词与纯数字后，新旧锚点**交集非空**（`|新 ∩ 旧| >= 1`）即命中；
 *    真实更新必然引入新词，禁止使用子集判定；
 * 3. 显式 `targetAtomId` 表示调用方已完成判定，跳过锚点启发式；目标不存在或已失效时拒绝写入；
 * 4. 命中后写入 `new -> old` 的 SUPERSEDES 边；触发器自动置 `old.is_active = 0`；
 * 5. 被更替 Claim 立即从活跃 FTS 索引删除，并从 `vec_atoms_hot` 与 `vec_atoms_cold`
 *    **双双删除**；原始向量字节归档到 `atom_embeddings`（回滚零 embedding 成本）；
 * 6. 原文、DERIVED_FROM 证据链与 meta 一律保留；
 * 7. 删除 SUPERSEDES 边（回滚）时恢复活跃态并重建 FTS/热向量索引。
 *
 * 多候选时取 `seq` 最大（最近）的活跃 Claim，保证确定性。
 */

const ANCHOR_STOPWORDS = new Set([
  '的', '了', '吗', '呢', '啊', '吧', '呀', '哦', '嘛', '在', '是', '我', '你', '他', '她', '它',
  '这', '那', '有', '就', '都', '也', '很', '和', '与', '着', '过', '把', '被', '给', '到', '说',
  '去', '来', '个', '不', '没', '太',
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'to', 'of', 'and', 'or', 'in', 'on', 'at', 'for',
  'with',
]);

interface AtomRow {
  seq: number;
  id: string;
  kind: AtomKind;
  scope_key: string;
  persona_id: string | null;
  visibility: Visibility;
  adapter_id: string | null;
  content: string;
  subject_key: string | null;
  anchors: string;
  author_id: string | null;
  author_name: string | null;
  sender_role: SenderRole | null;
  message_id: string | null;
  enriched_text: string | null;
  media_sha256: string | null;
  directive_json: string | null;
  meta: string;
  is_active: number;
  expires_at: number | null;
  access_count: number;
  last_access_at: number | null;
  superseded_at: number | null;
  created_at: number;
}

interface LinkRow {
  seq: number;
  src_id: string;
  dst_id: string;
  relation: LinkRelation;
  scope_key: string;
  visibility: Visibility;
  weight: number;
  evidence: string | null;
  meta: string;
  created_at: number;
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseDirective(raw: string | null): FollowupDirective | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && (parsed as { kind?: unknown }).kind === 'followup') {
      return parsed as FollowupDirective;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function toAtomRecord(row: AtomRow): AtomRecord {
  const directive = parseDirective(row.directive_json);
  return {
    seq: row.seq,
    id: row.id,
    kind: row.kind,
    scopeKey: row.scope_key as AtomRecord['scopeKey'],
    visibility: row.visibility,
    ...(row.persona_id ? { personaId: row.persona_id } : {}),
    ...(row.adapter_id ? { adapterId: row.adapter_id } : {}),
    content: row.content,
    ...(row.subject_key ? { subjectKey: row.subject_key } : {}),
    anchors: row.anchors ? row.anchors.split(/\s+/).filter(Boolean) : [],
    ...(row.author_id ? { authorId: row.author_id } : {}),
    ...(row.author_name ? { authorName: row.author_name } : {}),
    ...(row.sender_role ? { senderRole: row.sender_role } : {}),
    ...(row.message_id ? { messageId: row.message_id } : {}),
    ...(row.enriched_text ? { enrichedText: row.enriched_text } : {}),
    ...(row.media_sha256 ? { mediaSha256: row.media_sha256 } : {}),
    ...(directive ? { directive } : {}),
    meta: parseObject(row.meta),
    isActive: row.is_active === 1,
    ...(row.superseded_at !== null ? { supersededAt: row.superseded_at } : {}),
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    accessCount: row.access_count,
    ...(row.last_access_at !== null ? { lastAccessAt: row.last_access_at } : {}),
    createdAt: row.created_at,
  };
}

function toLinkRecord(row: LinkRow): LinkRecord {
  return {
    seq: row.seq,
    srcId: row.src_id,
    dstId: row.dst_id,
    relation: row.relation,
    scopeKey: row.scope_key as LinkRecord['scopeKey'],
    visibility: row.visibility,
    weight: row.weight,
    ...(row.evidence ? { evidence: row.evidence } : {}),
    meta: parseObject(row.meta),
    createdAt: row.created_at,
  };
}

function getAtomRow(db: Database, id: string): AtomRow | undefined {
  return db.prepare('SELECT * FROM atoms WHERE id = ?').get(id) as AtomRow | undefined;
}

function getLinkRow(db: Database, seq: number): LinkRow | undefined {
  return db.prepare('SELECT * FROM links WHERE seq = ?').get(seq) as LinkRow | undefined;
}

function normalizeToken(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function subjectTokens(subjectKey: string): Set<string> {
  const tokens = new Set<string>();
  for (const part of subjectKey.split(/[^\p{L}\p{N}]+/u)) {
    const token = normalizeToken(part);
    if (token) tokens.add(token);
  }
  return tokens;
}

/** 剔除主体词、停用词与纯数字后的锚点词（保持输入顺序、去重）。 */
function meaningfulAnchors(anchors: readonly string[], subjectKey: string): string[] {
  const subjects = subjectTokens(subjectKey);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of anchors) {
    const token = normalizeToken(raw);
    if (!token || seen.has(token)) continue;
    if (/^\d+$/.test(token)) continue;
    if (ANCHOR_STOPWORDS.has(token)) continue;
    if (subjects.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

export function extractClaimAnchors(content: string, anchors?: readonly string[]): string[] {
  const provided = anchors?.length ? anchors : segmentForFts(content).split(/\s+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of provided) {
    const token = normalizeToken(raw);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

export function explicitSupersedeTarget(db: Database, input: SupersedeInput, id: string, now: number, allowCrossSubject = false): AtomRow {
  const row = getAtomRow(db, id);
  if (!row) throw new Error(`SUPERSEDES target not found: ${id}`);
  if (row.kind !== 'claim') throw new Error(`SUPERSEDES target must be a claim: ${id}`);
  if (row.scope_key !== input.scopeKey || row.visibility !== input.visibility) {
    throw new Error(`SUPERSEDES target scope/visibility mismatch: ${id}`);
  }
  if (row.persona_id !== (input.personaId ?? null)) throw new Error(`SUPERSEDES target persona mismatch: ${id}`);
  if (row.subject_key !== input.subjectKey && !allowCrossSubject) throw new Error(`SUPERSEDES target subject mismatch: ${id}`);
  if (row.is_active !== 1) throw new Error(`SUPERSEDES target is inactive: ${id}`);
  if (row.expires_at !== null && row.expires_at <= now) throw new Error(`SUPERSEDES target is expired: ${id}`);
  if (row.expires_at !== (input.expiresAt ?? null)) throw new Error('SUPERSEDES target expiry mismatch');
  return row;
}

function findSupersedeTarget(db: Database, input: SupersedeInput, anchors: readonly string[], now: number, temporal: ClaimTime): AtomRow | undefined {
  const subjects = subjectTokens(input.subjectKey);
  const wanted = meaningfulAnchors(anchors, input.subjectKey);
  if (wanted.length === 0) return undefined;
  const wantedSet = new Set(wanted);
  const rows = db
    .prepare(
      `SELECT id, anchors, content, meta FROM atoms
       WHERE kind = 'claim' AND is_active = 1
         AND (expires_at IS NULL OR expires_at > ?) AND expires_at IS ?
         AND scope_key = ? AND visibility = ? AND subject_key = ? AND persona_id IS ?
       ORDER BY seq DESC`,
    )
    .all(now, input.expiresAt ?? null, input.scopeKey, input.visibility, input.subjectKey, input.personaId ?? null) as Array<Pick<AtomRow, 'id' | 'anchors' | 'content' | 'meta'>>;
  for (const row of rows) {
    if (!row.anchors) continue;
    for (const raw of row.anchors.split(/\s+/)) {
      const token = normalizeToken(raw);
      if (!token || /^\d+$/.test(token) || ANCHOR_STOPWORDS.has(token) || subjects.has(token)) continue;
      if (!wantedSet.has(token)) continue;
      if (classifyTemporalClaim(row.content, memoryMeta(row.meta)).temporal === temporal) return getAtomRow(db, row.id);
      break;
    }
  }
  return undefined;
}

function insertLink(
  db: Database,
  input: {
    srcId: string;
    dstId: string;
    relation: LinkRelation;
    scopeKey: string;
    visibility: Visibility;
    evidence?: string;
    meta?: Record<string, unknown>;
    createdAt: number;
  },
): LinkRecord {
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO links (src_id, dst_id, relation, scope_key, visibility, evidence, meta, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.srcId,
      input.dstId,
      input.relation,
      input.scopeKey,
      input.visibility,
      input.evidence ?? null,
      JSON.stringify(input.meta ?? {}),
      input.createdAt,
    );
  const inserted = info.changes > 0 ? getLinkRow(db, Number(info.lastInsertRowid)) : undefined;
  const existing = inserted ?? db.prepare(
    `SELECT * FROM links WHERE src_id = ? AND dst_id = ? AND relation = ?`,
  ).get(input.srcId, input.dstId, input.relation) as LinkRow | undefined;
  if (!existing) throw new Error('failed to insert ledger link');
  return toLinkRecord(existing);
}

interface SupersedeOptions {
  /** Internal only: the service immediately deactivates this marker in its outer transaction. */
  tombstone?: true;
  match?: 'explicit';
  allowCrossSubject?: boolean;
  reviewId?: string;
}

export function applySupersede(db: Database, rawInput: SupersedeInput, options: SupersedeOptions = {}): SupersedeResult {
  const input = { ...rawInput, subjectKey: rawInput.subjectKey.trim() };
  if (!input.content.trim()) throw new Error('SUPERSEDES content must not be empty');
  if (!input.subjectKey) throw new Error('SUPERSEDES subjectKey must not be empty');
  const createdAt = input.createdAt ?? Date.now();
  if (input.expiresAt !== undefined && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= createdAt)) {
    throw new Error('SUPERSEDES expiresAt must be a safe integer later than createdAt');
  }

  if (String(input.scopeKey).startsWith('persona:')) {
    if (!PERSONA_SELF_SCOPE_RE.test(input.scopeKey) || !input.personaId || input.scopeKey !== `persona:${input.personaId}` || input.visibility !== 'public') {
      throw new Error('persona self memory scope/persona/visibility mismatch');
    }
    if (!db.prepare('SELECT 1 FROM personas WHERE id = ?').get(input.personaId)) {
      throw new Error(`persona not found: ${input.personaId}`);
    }
    validatePersonaSelfMemoryContent(input.content);
  }

  const run = db.transaction((): SupersedeResult => {
    assertMemberWrite(db, input.scopeKey, input.subjectKey, input.personaId);
    if (!options.tombstone && !permitsClaim(db, input)) throw new Error('当前私聊对该主题或记忆来源有限制');
    const anchors = extractClaimAnchors(input.content, input.anchors);
    const claimId = input.newClaimId ?? `claim-${randomUUID()}`;
    if (input.targetAtomIds !== undefined && (input.targetAtomId !== undefined || input.targetAtomIds.length === 0 || new Set(input.targetAtomIds).size !== input.targetAtomIds.length)) {
      throw new Error('SUPERSEDES requires distinct explicit target IDs');
    }
    if (options.allowCrossSubject) {
      const review = db.prepare(`SELECT payload_json FROM memory_review_queue WHERE id = ? AND scope_key = ?
        AND visibility = ? AND persona_id IS ? AND kind = 'cross_subject_merge' AND status = 'pending'`)
        .get(options.reviewId ?? null, input.scopeKey, input.visibility, input.personaId ?? null) as { payload_json: string } | undefined;
      const payload = review && memoryMeta(review.payload_json);
      if (!payload || !input.targetAtomIds || input.targetAtomIds.length < 2 ||
          JSON.stringify(payload.targetAtomIds) !== JSON.stringify(input.targetAtomIds) ||
          payload.subjectKey !== input.subjectKey || payload.content !== input.content) {
        throw new Error('Cross-subject SUPERSEDES requires the matching pending review');
      }
    }
    const explicitIds = input.targetAtomIds ?? (input.targetAtomId === undefined ? undefined : [input.targetAtomId]);
    const temporal = classifyTemporalClaim(input.content, input.meta ?? {}).temporal;
    const targets = explicitIds
      ? explicitIds.map((id) => explicitSupersedeTarget(db, input, id, createdAt, options.allowCrossSubject))
      : options.match === 'explicit' ? [] : [findSupersedeTarget(db, input, anchors, createdAt, temporal)].filter((target) => target !== undefined);
    for (const target of targets) {
      if (target.subject_key) assertMemberWrite(db, input.scopeKey, target.subject_key, input.personaId);
      // Managed member fields are versioned slots, not event claims. Both keys
      // are checked by assertMemberWrite above, not by caller-controlled meta.
      const memberEdit = !input.personaId && target.subject_key === input.subjectKey && reservedMemberKey(input.subjectKey);
      if (!memberEdit && classifyTemporalClaim(target.content, memoryMeta(target.meta)).temporal !== temporal) {
        throw new Error('更替目标与新记录的时间性质不同，请分开录入现状、计划和过去的情况');
      }
    }
    if (sourceTrustRank(input.meta?.sourceTrust) <= 2 && targets.some((target) => persistedClaimTrustRank(memoryMeta(target.meta)) >= 3)) {
      throw new Error('Higher-trust claim requires memory review');
    }

    const media = claimMediaForSources(db, input, input.sourceAtomIds ?? []);
    const meta = { ...input.meta };
    delete meta.relatedMediaShas;
    if (media.relatedMediaShas.length) meta.relatedMediaShas = media.relatedMediaShas;
    db.prepare(
      `INSERT INTO atoms (id, kind, scope_key, visibility, content, subject_key, anchors, meta, created_at, persona_id, expires_at, media_sha256)
       VALUES (?, 'claim', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      claimId,
      input.scopeKey,
      input.visibility,
      input.content,
      input.subjectKey,
      anchors.join(' '),
      JSON.stringify(meta),
      createdAt,
      input.personaId ?? null,
      input.expiresAt ?? null,
      media.mediaSha256 ?? null,
    );

    const edges: LinkRecord[] = [];
    const superseded: AtomRecord[] = [];
    for (const target of targets) {
      removeAtomFts(db, target.seq);
      archiveAtomVector(db, target.seq);
      edges.push(
        insertLink(db, {
          srcId: claimId,
          dstId: target.id,
          relation: 'SUPERSEDES',
          scopeKey: input.scopeKey,
          visibility: input.visibility,
          ...(input.evidence ? { evidence: input.evidence } : {}),
          meta: options.allowCrossSubject
            ? { crossSubject: 1, mergeBatch: 1, reviewId: options.reviewId }
            : targets.length > 1 ? { mergeBatch: 1 } : {},
          createdAt,
        }),
      );
      const refreshed = getAtomRow(db, target.id);
      if (refreshed) superseded.push(toAtomRecord(refreshed));
    }

    for (const sourceId of input.sourceAtomIds ?? []) {
      const exists = db
        .prepare('SELECT 1 AS hit FROM atoms WHERE id = ? AND scope_key = ? AND visibility = ? AND persona_id IS ?')
        .get(sourceId, input.scopeKey, input.visibility, input.personaId ?? null);
      if (!exists || sourceId === claimId) continue;
      insertLink(db, {
        srcId: claimId,
        dstId: sourceId,
        relation: 'DERIVED_FROM',
        scopeKey: input.scopeKey,
        visibility: input.visibility,
        ...(input.evidence ? { evidence: input.evidence } : {}),
        createdAt,
      });
    }

    const claimRow = getAtomRow(db, claimId);
    if (!claimRow) throw new Error('failed to write supersede claim');
    // 新 claim 必须在同一事务内进 FTS：否则 supersede 产生的事实会"存在但检索不到"。
    indexAtomFts(db, { seq: claimRow.seq, content: input.content });
    if (options.allowCrossSubject) {
      const update = db.prepare("UPDATE memory_review_queue SET status = 'approved', resolved_at = ? WHERE id = ? AND status = 'pending'")
        .run(createdAt, options.reviewId ?? null);
      if (update.changes !== 1) throw new Error('Cross-subject memory review changed during approval');
    }
    return { claim: toAtomRecord(claimRow), superseded, edges };
  });

  return run();
}

export function rollbackSupersede(db: Database, edgeSeq: number): SupersedeRollbackResult {
  const run = db.transaction((): SupersedeRollbackResult => {
    const edge = getLinkRow(db, edgeSeq);
    if (!edge || edge.relation !== 'SUPERSEDES') {
      return { edgeSeq, restored: false, ftsRestored: false, vecRestored: false };
    }
    if (memoryMeta(edge.meta).mergeBatch === 1 || outgoingSupersedes(db, edge.src_id).length > 1) {
      throw new SupersedeRollbackConflict('Merge batches must be rolled back together');
    }

    const target = getAtomRow(db, edge.dst_id);
    assertNotPortrait(target);
    assertNotPortrait(getAtomRow(db, edge.src_id));
    db.prepare('DELETE FROM links WHERE seq = ?').run(edgeSeq);
    if (!target) {
      return { edgeSeq, restored: true, ftsRestored: false, vecRestored: false };
    }

    const refreshed = getAtomRow(db, target.id);
    if (refreshed?.is_active !== 1 || (refreshed.expires_at !== null && refreshed.expires_at <= Date.now())) {
      return {
        edgeSeq,
        restored: true,
        restoredAtomId: target.id,
        ftsRestored: false,
        vecRestored: false,
      };
    }
    indexAtomFts(db, {
      seq: target.seq,
      content: target.content,
      ...(target.enriched_text ? { enrichedText: target.enriched_text } : {}),
    });
    const vecRestored = restoreAtomVector(db, target.seq);
    return {
      edgeSeq,
      restored: true,
      restoredAtomId: target.id,
      ftsRestored: true,
      vecRestored,
    };
  });

  return run();
}

export class SupersedeRollbackConflict extends Error {}

function assertNotPortrait(atom?: AtomRow) {
  if (atom && !atom.persona_id && reservedMemberKey(atom.subject_key ?? '')) {
    throw new SupersedeRollbackConflict('请在画像管理的版本记录中恢复字段');
  }
}

function outgoingSupersedes(db: Database, atomId: string): Array<{ dst_id: string }> {
  return db.prepare("SELECT dst_id FROM links WHERE src_id = ? AND relation = 'SUPERSEDES' ORDER BY seq")
    .all(atomId) as Array<{ dst_id: string }>;
}

export function rollbackSupersedeBatch(db: Database, mergedAtomId: string): SupersedeBatchRollbackResult {
  return db.transaction(() => {
    const merged = getAtomRow(db, mergedAtomId);
    const now = Date.now();
    const edges = outgoingSupersedes(db, mergedAtomId);
    if (!merged || merged.kind !== 'claim' || edges.length < 2) {
      throw new SupersedeRollbackConflict('Atom is not a merge batch');
    }
    assertNotPortrait(merged);
    for (const edge of edges) assertNotPortrait(getAtomRow(db, edge.dst_id));
    if (merged.is_active !== 1 || db.prepare("SELECT 1 FROM links WHERE dst_id = ? AND relation = 'SUPERSEDES'").get(mergedAtomId)) {
      throw new SupersedeRollbackConflict('Merge batch is inactive or superseded');
    }
    db.prepare('UPDATE atoms SET is_active = 0, meta = ? WHERE id = ?')
      .run(JSON.stringify({ ...memoryMeta(merged.meta), rolledBackAt: now }), mergedAtomId);
    removeAtomFts(db, merged.seq);
    archiveAtomVector(db, merged.seq);
    db.prepare("DELETE FROM links WHERE src_id = ? AND relation = 'SUPERSEDES'").run(mergedAtomId);
    const restoredAtomIds: string[] = [];
    for (const { dst_id } of edges) {
      const atom = getAtomRow(db, dst_id);
      if (!atom || atom.is_active !== 1) continue;
      restoredAtomIds.push(atom.id);
      if (atom.expires_at !== null && atom.expires_at <= now) continue;
      indexAtomFts(db, { seq: atom.seq, content: atom.content, enrichedText: atom.enriched_text ?? undefined });
      restoreAtomVector(db, atom.seq);
    }
    return { mergedAtomId, restoredAtomIds };
  }).immediate();
}
