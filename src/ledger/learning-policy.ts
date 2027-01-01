import type { Database } from 'better-sqlite3';
import type { ClaimInput } from '../contracts.ts';
import { memoryConsentSnapshot, memoryConsentSql, modelUseSql } from './memory-consent.ts';
import { createPrivacyWall, parseScopeKey } from './privacy.ts';

/**
 * 只读/停用期间的会话仍有原话与隐私分区，但不是长期记忆来源。
 * 逐原子记录而非跳动蒸馏游标，避免丢掉切换前尚未处理的分区积压。
 * 所有使用处使用 atoms a；无标记的 v2 历史沿用原策略，损坏的元数据拒绝学习。
 */
function eligibleSource(alias: string) {
  return `(CASE WHEN json_valid(${alias}.meta) THEN
    json_type(${alias}.meta) = 'object' AND COALESCE(json_type(${alias}.meta, '$.sessionOnly'), 'false') = 'false'
    ELSE 0 END)`;
}
export const LONG_TERM_SOURCE_SQL = `(${eligibleSource('a')} AND ${modelUseSql('a')})`;

/** Only for model-facing maintenance. A withdrawal is not permission to read a private row.
 * Callers must also apply the exact partition/visibility checks and the applicable wall. */
export function learnableAtomSql(alias: string, current?: 'current'): string {
  const consent = memoryConsentSql(alias, undefined, current);
  return `(${eligibleSource(alias)} AND ${consent})`;
}

/** Call inside the same transaction as the insert / proposal. Check the response and
 * the cited originals, including a private confirmation proof that is never distilled. */
export function permitsClaim(db: Database, input: ClaimInput & { evidence?: string }): boolean {
  const { revision, restricted } = memoryConsentSnapshot(db, input.scopeKey);
  if (!revision && !input.sourceAtomIds?.length) return true;
  if ([input.content, input.subjectKey, input.evidence ?? '', ...(input.anchors ?? [])].some(restricted)) return false;
  if (!input.sourceAtomIds?.length) return true;
  const scope = parseScopeKey(input.scopeKey);
  if (!scope) return false;
  const filter = createPrivacyWall(db).clause({ scopeKey: input.scopeKey, network: scope.network, chatType: scope.chatType }, 'a', input.personaId
    ? { personaContext: { personaId: input.personaId, memoryMode: 'persona' } } : undefined);
  // appendClaim historically ignores out-of-partition links. Veto a held
  // in-partition source even if no private topic preference was registered.
  if (!revision) return !db.prepare(`SELECT 1 FROM atoms a WHERE a.id IN (SELECT value FROM json_each(?))
    AND a.scope_key=? AND a.visibility=? AND a.persona_id IS ? AND ${filter.sql} AND NOT ${modelUseSql('a')}`)
    .get(JSON.stringify(input.sourceAtomIds), input.scopeKey, input.visibility, input.personaId ?? null, ...filter.params);
  const sources = db.prepare<unknown[], { content: string; enriched_text: string | null }>(`SELECT a.content,a.enriched_text FROM atoms a
    WHERE a.id IN (SELECT value FROM json_each(?)) AND a.scope_key=? AND a.visibility=? AND a.persona_id IS ?
      AND ${filter.sql} AND ${memoryConsentSql('a')}`)
    .all(JSON.stringify(input.sourceAtomIds), input.scopeKey, input.visibility, input.personaId ?? null, ...filter.params);
  return sources.length === new Set(input.sourceAtomIds).size
    && sources.every(row => !restricted(row.content) && !restricted(row.enriched_text ?? ''));
}
