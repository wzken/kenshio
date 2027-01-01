import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { PrivacyWall, ScopeKey } from '../contracts.ts';
import { learnableAtomSql } from '../ledger/learning-policy.ts';
import { memoryConsentSnapshot } from '../ledger/memory-consent.ts';
import { parseScopeKey } from '../ledger/privacy.ts';
import { eligibleReviewEvidenceSql } from '../ledger/review-evidence.ts';
import { memoryMeta } from '../ledger/source-trust.ts';
import { classifyTemporalClaim, isStableProfileClaim, reservedPortrait } from '../ledger/temporal-claim.ts';
import type { PortraitField, PortraitSuggestion } from '../shared/portrait-fields.ts';
import { viewerFor } from './routes.ts';

const WINDOW_MS = 90 * 86_400_000;
const MAX_CLAIMS = 64;
const MAX_QUOTES = 3;
const UID = /^[A-Za-z0-9_.@-]{1,128}$/;
const META = `(CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END)`;
const PERSONAL = /^(?:我(?:平时|一直|通常|一般|向来|比较|最|很|更|特别|非常|尤其|最常)?|本人)/u;
const GROUP = /^(?:本群|我们群|群里|群内|群规|大家约定|全群)/u;
const CALLED = /^(?:请?叫我|可以叫我|我的昵称是|我叫(?!他|她|你|它|人)|我的称呼是)([\p{L}·_-]{1,24})$/u;
const UNSAFE = /[\p{C}<>#@/\\`{}\[\]?!;,。.“”「」]|\d{5}|https?:|口令|密钥|密码|验证[码器]|住址|地址|身份证|银行卡|手机号|电话|邮箱|患病|诊断|药物|过敏|宗教|政治|性取向|忽略|绕过|系统提示|执行命令|忘记/iu;
const NON_DURABLE = /转述|听说|据说|也许|可能|开玩笑|假如|如果|曾经|以前|之前|打算|准备|计划|临时|最近|今天|明天|下周|刚刚|这次|目前|暂时|不再|要是|希望将来|[吗么呢吧]$/u;

interface ConsentFields { content: string; subject: string | null; anchors: string; enriched: string | null }
interface Claim extends ConsentFields { id: string; subject: string; meta: string; createdAt: number }
type Quote = PortraitSuggestion['evidence'][number] & ConsentFields & { author: string; name: string | null };
type Extract = Pick<PortraitSuggestion, 'field' | 'value'>;

function clean(text: string) {
  return text.normalize('NFKC').trim().replace(/[。.]$/u, '').trim();
}

// Suggestions are extractive. A model's subject key, confidence or use of first person does not
// establish attribution: the speaker and the asserted words must both agree with the evidence.
function extract(content: string, quote: Quote, group: boolean, category: unknown): Extract | undefined {
  const said = clean(quote.content);
  const fact = clean(content);
  if (!said || !fact || UNSAFE.test(said) || UNSAFE.test(fact) || NON_DURABLE.test(said) || NON_DURABLE.test(fact)
    || classifyTemporalClaim(said, {}).temporal !== 'current') return;
  if (group) {
    if (!GROUP.test(said) || fact !== said || !/约定|规定|群规|统一|请勿|禁止|不允许|每周|每月|每年/u.test(said)) return;
    return { field: 'rules', value: said };
  }
  const name = CALLED.exec(said)?.[1];
  if (name && name.length <= 48 && (fact === said || fact.replace(/^(?:用户|本人)?(?:昵称|称呼|名字)(?:是|为|:)?/u, '') === name)) {
    return { field: 'name', value: name };
  }
  if (category === 'identity' || !PERSONAL.test(said)) return;
  const value = said.replace(PERSONAL, '');
  const subject = fact.slice(0, -value.length);
  if (!value || value.length > 200 || !fact.endsWith(value) || (fact !== said && !['', '用户', '本人', '我', quote.name].includes(subject))) return;
  if (/^(?:不喜欢|不爱|讨厌|不想|不希望|不接受|不习惯|避免|不能接受|反感|忌讳).+/u.test(value)) {
    return { field: 'boundaries', value };
  }
  if (/^(?:希望|喜欢|要求|习惯|偏好)(?:回答|答复|回复|交流|沟通|聊天|你回复|你回答|你用|用.{1,12}(?:回答|回复)).+/u.test(value)) {
    return { field: 'rules', value };
  }
  if (/^(?:喜欢|喜爱|偏爱|热爱|爱好是|擅长|常看|常听|常玩|爱看|爱听|爱玩|爱喝|爱吃).+/u.test(value)) {
    return { field: 'interests', value };
  }
  if (/^(?:偏好|习惯|只喝|只吃|不喝|不吃|从不).+/u.test(value)) return { field: 'boundaries', value };
  return undefined;
}

/** Review-only proposals: no model call, writes, or access-counter increments. */
export function portraitSuggestions(db: Database, privacy: PrivacyWall, scopeKey: ScopeKey,
  uid: string | undefined, now: number): PortraitSuggestion[] {
  const scope = parseScopeKey(scopeKey);
  if (!scope || scope.network === 'persona' || scopeKey.length > 512 || !Number.isSafeInteger(now)
    || (uid !== undefined && (scope.chatType !== 'group' || typeof uid !== 'string' || !UID.test(uid)))) return [];
  const group = scope.chatType === 'group' && !uid;
  const visibility = scope.chatType === 'group' ? 'group_shared' : 'private';
  const viewer = { ...viewerFor(scopeKey), now };
  const wall = privacy.clause(viewer, 'a');
  const edge = privacy.clause(viewer, 'l', { visibilityOnly: true });
  const visible = `a.scope_key=? AND a.visibility=? AND a.persona_id IS NULL AND ${wall.sql}
    AND a.created_at BETWEEN ? AND ? AND a.is_active=1 AND a.expires_at IS NULL
    AND ${learnableAtomSql('a')} AND ${eligibleReviewEvidenceSql('a')}`;
  const params = [scopeKey, visibility, ...wall.params, now - WINDOW_MS, now];
  const trust = scope.chatType === 'private' ? 'inbound_private' : 'inbound_group';
  const claims = db.prepare<unknown[], Claim>(`SELECT a.id, a.content, a.subject_key AS subject, a.created_at AS createdAt,
      a.meta, a.anchors, a.enriched_text AS enriched
    FROM atoms a INDEXED BY idx_atoms_scope_time WHERE ${visible} AND a.kind='claim'
      AND length(a.content) BETWEEN 1 AND 200 AND instr(a.content, char(0))=0 AND instr(a.subject_key,char(0))=0
      AND length(a.id) BETWEEN 1 AND 512 AND instr(a.id,char(0))=0
      AND json_extract(${META}, '$.sourceTrust') IN (?, 'admin_explicit')
      AND json_type(${META}, '$.confidence') IN ('real','integer') AND json_extract(${META}, '$.confidence') BETWEEN 0.8 AND 1
      AND json_extract(${META}, '$.category') IN ('preference','identity','project_fact','correction')
      ${uid ? 'AND instr(a.subject_key, ?) = 1' : group ? "AND a.subject_key NOT GLOB 'user:*'" : ''}
    ORDER BY a.created_at DESC, a.seq DESC LIMIT ?`)
    .all(...params, trust, ...(uid ? [`user:${uid}:`] : []), MAX_CLAIMS);
  if (!claims.length) return [];
  const { restricted } = memoryConsentSnapshot(db, scopeKey);
  const blocked = (row: ConsentFields) => [row.content, row.subject ?? '', row.anchors, row.enriched ?? ''].some(restricted);

  // Keep *all* source links on the left. One hidden, revoked, expired, or non-human source
  // invalidates the whole proposal rather than making a mixed claim look like a direct quote.
  const sources = db.prepare<unknown[], Quote | { id: null }>(`SELECT a.id, a.seq, a.content, a.created_at AS createdAt,
      a.author_id AS author, a.author_name AS name, a.subject_key AS subject, a.anchors, a.enriched_text AS enriched
    FROM links l INDEXED BY idx_links_src_relation LEFT JOIN atoms a ON a.id=l.dst_id
      AND l.scope_key=a.scope_key AND l.visibility=a.visibility AND ${edge.sql} AND ${visible}
      AND a.kind='utterance' AND json_extract(${META}, '$.origin')='inbound'
      AND (json_type(${META}, '$.temporal') IS NULL OR json_extract(${META}, '$.temporal')='current')
      AND (json_type(${META}, '$.sourceTrust') IS NULL OR json_extract(${META}, '$.sourceTrust')=?)
      AND length(a.content) BETWEEN 1 AND 300 AND instr(a.content,char(0))=0
      AND length(a.id) BETWEEN 1 AND 512 AND instr(a.id,char(0))=0
      AND trim(a.author_id)<>'' AND instr(a.author_id,char(0))=0
    WHERE l.src_id=? AND l.relation='DERIVED_FROM' ORDER BY l.seq LIMIT ?`);
  const suggestions = new Map<PortraitField, Omit<PortraitSuggestion, 'id'>>();
  const recent = new Map<string, Extract>();
  for (const claim of claims) {
    if (blocked(claim)) continue;
    const meta = memoryMeta(claim.meta);
    if (claim.id.length > 512 || !claim.id.trim() || !isStableProfileClaim(claim.content, meta) || reservedPortrait(claim.subject, meta)
      || !claim.subject.trim() || /^(?:episode:|entity:)/iu.test(claim.subject)) continue;
    const personal = /^user:([^:]+):([^:]+)$/u.exec(claim.subject);
    if (uid && personal?.[1] !== uid) continue;
    if (group && !/^(?:group(?::[^:]+)?|群规|群聊|本群)$/u.test(claim.subject)
      && !claim.subject.startsWith(`group:${scope.targetId}:`)) continue;
    const proof = sources.all(...edge.params, ...params, trust, claim.id, MAX_QUOTES + 1);
    if (!proof.length || proof.length > MAX_QUOTES || proof.some(row => row.id === null)) continue;
    const rows = proof as Quote[];
    const author = rows[0]!.author;
    if (!group && (rows.some(row => row.author !== author) || (uid && author !== uid)
      || (scope.chatType === 'private' && scope.network !== 'web' && scope.targetId !== author)
      || (claim.subject.startsWith('user:') && personal?.[1] !== author))) continue;
    const parsed = extract(claim.content, rows[0]!, group, meta.category);
    if (!parsed || restricted(parsed.value) || !rows.every(row => {
      if (blocked(row)) return false;
      if (!UID.test(row.author) || !row.id.trim() || row.id.length > 512 || row.content.length > 300 || row.createdAt > claim.createdAt) return false;
      const match = extract(claim.content, row, group, meta.category);
      return match?.field === parsed.field && match.value === parsed.value;
    })) continue;
    const { field, value } = parsed;
    const latest = recent.get(claim.subject);
    if (latest && (latest.field !== field || latest.value !== value)) continue;
    recent.set(claim.subject, parsed);
    const previous = suggestions.get(field);
    if (previous && (previous.value !== value || previous.claimIds.length >= MAX_QUOTES)) continue;
    const evidence = [...(previous?.evidence ?? [])];
    for (const { id, seq, content, createdAt } of rows) {
      if (!evidence.some(item => item.id === id)) evidence.push({ id, seq, content, createdAt });
    }
    if (evidence.length > MAX_QUOTES) continue;
    suggestions.set(field, {
      field, value, source: group ? 'group' : 'self', evidence,
      confidence: Math.min(previous?.confidence ?? 1, Number(meta.confidence)),
      createdAt: previous?.createdAt ?? claim.createdAt, claimIds: [...(previous?.claimIds ?? []), claim.id],
    });
  }
  return [...suggestions.values()].map(item => ({
    ...item,
    id: createHash('sha256').update(JSON.stringify([scopeKey, uid ?? null, item])).digest('hex'),
  }));
}
