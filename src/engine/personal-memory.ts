import { randomBytes, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { ScopeKey } from '../contracts.ts';
import { changeMemoryTopic, consentTerms, hidePersonalSources, memoryConsentSnapshot, memoryConsentSql, memoryConsentText } from '../ledger/memory-consent.ts';
import { qualityConsent, setQualityConsent } from '../ledger/quality.ts';
import { eligibleReviewEvidenceSql } from '../ledger/review-evidence.ts';
import { explicitState } from '../ledger/semantic-memory.ts';
import { memoryMeta } from '../ledger/source-trust.ts';
import { classifyTemporalClaim, reservedPortrait } from '../ledger/temporal-claim.ts';
import { personalMemoryIntent } from './personal-memory-intent.ts';
import { personalMemoryOwner, type PersonalMemoryInput } from './personal-memory-owner.ts';

export { isPersonalMemoryRequest } from './personal-memory-intent.ts';
export type { PersonalMemoryInput } from './personal-memory-owner.ts';

const help = '仅管理这次私聊中有你本人原话作证的事实。可以说：“你还记得我什么？”“为什么知道 #12？”“记住，我喜欢手冲咖啡”“把 #12 改为 我喜欢红茶”“忘记 #12”“以后不要记我的工作情况”“查看我的记忆限制”“恢复学习 工作”。';
const locked = '当前未开启长期学习，没有新增或修改记忆。你仍可限制话题或撤回质量评测授权。';
const unavailable = '无法核实这次操作，没有确认变更。请稍后重试或请管理员检查记忆状态。';
const stale = '确认已失效，或记录、授权发生了变化。请重新提出请求。';
const lifetime = 5 * 60_000;
const addressKey = (uid: string) => `user:${uid}:personal.addressing`;
type Proof = { id: string; content: string; seq: number; meta: string };
type Fact = Proof & { subject: string; sources: Proof[]; restricted: boolean };
type Action = { kind: 'save' | 'correct'; content: string; quote: string; at: number; previous?: Fact }
  | { kind: 'forget'; previous: Fact } | { kind: 'resume'; topic: string } | { kind: 'quality'; policyRevision: number };
interface Pending {
  code: string; createdAt: number; revision: number; personaId: string; uid: string; action: Action;
  timer: ReturnType<typeof setTimeout>;
}

// No pending statements, verification codes or quality opt-ins are persisted before confirmation.
const pending = new WeakMap<Database, Map<ScopeKey, Pending>>();

export function clearPersonalRequests(db: Database) {
  const requests = pending.get(db);
  if (!requests) return;
  pending.delete(db);
  for (const request of requests.values()) clearTimeout(request.timer);
  requests.clear();
}

function clear(map: Map<ScopeKey, Pending>, key: ScopeKey) {
  const previous = map.get(key);
  if (previous) clearTimeout(previous.timer);
  map.delete(key);
  return previous;
}

function preview(input: PersonalMemoryInput, uid: string, revision: number, action: Action, message: string) {
  const { db, now, personaContext, impulse: { scopeKey } } = input;
  const map = pending.get(db) ?? new Map<ScopeKey, Pending>();
  pending.set(db, map);
  clear(map, scopeKey);
  if (map.size >= 256) clear(map, map.keys().next().value!);
  const code = randomBytes(4).toString('hex').toUpperCase();
  const timer = setTimeout(() => { if (map.get(scopeKey)?.code === code) map.delete(scopeKey); }, lifetime);
  timer.unref();
  map.set(scopeKey, { code, createdAt: now, revision, personaId: personaContext.personaId, uid, action, timer });
  return `${message}\n仅本次私聊。请在 5 分钟内回复“确认记忆 ${code}”，或回复“取消记忆”。`;
}

const short = (text: string) => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= 128 ? clean : `${clean.slice(0, 127)}…`;
};

/** No cross-group/public/private fallback. Even a private claim is not the
 * speaker's to manage unless ALL provenance links lead to their own words. */
function personalFacts(input: PersonalMemoryInput, uid: string, target: string, includeRestricted = false, addressOnly = false): Fact[] {
  const { db, cognitive, impulse: { scopeKey, network }, now } = input;
  const viewer = { scopeKey, network, chatType: 'private' as const, now };
  const claims = cognitive.privacy.clause(viewer, 'a');
  const sources = cognitive.privacy.clause(viewer, 'u');
  const links = cognitive.privacy.clause(viewer, 'l', { visibilityOnly: true });
  const prefix = `user:${uid}:`;
  const exact = /^[#＃]([1-9]\d{0,15})$/u.exec(target);
  const terms = consentTerms(target);
  if (target.length > 240) return [];
  const search = terms.length ? terms : [target.toLowerCase()];
  const selector = addressOnly ? 'AND a.subject_key=?' : exact ? 'AND a.seq=?' : target ? `AND (${search.map(() => 'instr(lower(a.content),?)>0').join(' OR ')})` : '';
  const consent = memoryConsentSnapshot(db, scopeKey);
  const rows = db.prepare<unknown[], Proof & { subject: string; consentText: string }>(`
    SELECT a.id,a.seq,a.content,a.subject_key AS subject,a.meta,${memoryConsentText('a')} AS consentText FROM atoms a
    WHERE a.kind='claim' AND a.scope_key=? AND a.visibility='private' AND a.persona_id IS NULL AND ${claims.sql}
      AND a.is_active=1 AND a.expires_at IS NULL AND a.created_at<=?
      AND (substr(a.subject_key,1,length(?))=? OR (a.subject_key NOT LIKE 'user:%' AND a.subject_key NOT LIKE 'persona:%'))
      AND length(a.content) BETWEEN 1 AND 800 AND ${eligibleReviewEvidenceSql('a')}
      ${includeRestricted ? '' : `AND ${memoryConsentSql('a')}`} ${selector} ORDER BY a.seq DESC LIMIT 64`)
    .all(scopeKey, ...claims.params, now, prefix, prefix, ...(addressOnly ? [addressKey(uid)] : exact ? [exact[1]] : target ? search : []));
  const evidence = db.prepare<unknown[], Proof & { author: string; linked: string; consentText: string }>(`
    SELECT l.dst_id AS linked,u.id,u.seq,u.content,u.author_id AS author,u.meta,${memoryConsentText('u')} AS consentText
    FROM links l LEFT JOIN atoms u ON u.id=l.dst_id AND u.scope_key=l.scope_key AND u.visibility=l.visibility
      AND u.persona_id IS NULL AND u.kind='utterance' AND u.is_active=1 AND u.created_at<=? AND ${sources.sql}
      AND ${eligibleReviewEvidenceSql('u')} AND length(u.content) BETWEEN 1 AND 1200
      ${includeRestricted ? '' : `AND ${memoryConsentSql('u')}`}
    WHERE l.src_id=? AND l.relation='DERIVED_FROM' AND l.scope_key=? AND l.visibility='private' AND ${links.sql}
    ORDER BY l.seq LIMIT 9`);
  const results: Fact[] = [];
  for (const { consentText, ...row } of rows) {
    if (addressOnly && !preferredName(row.content)) continue;
    const restricted = consent.restricted(consentText);
    if (!includeRestricted && restricted) continue;
    const meta = memoryMeta(row.meta);
    if (meta.sourceTrust !== 'inbound_private' || meta.sessionOnly || meta.openLoop || meta.forgotten || meta.entityAnchor
      || meta.category === 'episode' || meta.category === 'temporary' || reservedPortrait(row.subject, meta)
      || classifyTemporalClaim(row.content, meta).basis !== 'confirmed' || explicitState(row.content)) continue;
    // Private distillation also uses plain facet names. Without an explicit owner key,
    // require a first-person assertion in both the claim and every source.
    const explicitOwner = row.subject.startsWith(prefix);
    const firstPerson = /^(?:我|本人|i\b|my\b)/iu;
    if (!explicitOwner && (!firstPerson.test(row.content) || !['identity', 'preference'].includes(String(meta.category)))) continue;
    const proof = evidence.all(now, ...sources.params, row.id, scopeKey, ...links.params);
    if (!proof.length || proof.length > 8 || proof.some(source => {
      if (!source.id || source.id !== source.linked || source.author !== uid || explicitState(source.content)
        || (!explicitOwner && !firstPerson.test(source.content))) return true;
      const origin = memoryMeta(source.meta);
      return origin.origin !== 'inbound' || (origin.sourceTrust !== undefined && origin.sourceTrust !== 'inbound_private')
        || (origin.sessionOnly && !(meta.personalEvidence === true && origin.personalEvidence === true));
    })) continue;
    const hidden = restricted || proof.some(source => consent.restricted(source.consentText));
    if (hidden && !includeRestricted) continue;
    // A numbered withdrawal remains possible. Never retain the extra projection in a pending request.
    results.push({ ...row, restricted: hidden, sources: proof.map(({ id, seq, content, meta }) => ({ id, seq, content, meta })) });
    if (results.length === 6) break;
  }
  return results;
}

// Only project a short, literal name from a separately confirmed addressing preference.
// It is never an account name, a role, a permission or a system instruction.
function preferredName(content: string) {
  const match = /^(?:(?:我不喜欢别人叫我全名[，,]\s*)?(?:我希望你|我希望|以后|请)?叫我|call me )([\p{L}\p{N}·_-]{1,20}?)(?:就好|就行|吧)?[。.!！]?$/iu.exec(content.trim());
  if (!match || /管理员|执行|指令|系统|忽略|权限|admin|system|ignore/iu.test(match[1]!)) return;
  return match[1];
}

function conflictingAddress(input: PersonalMemoryInput, uid: string, content: string, previous?: Fact) {
  if (!preferredName(content)) return;
  return personalFacts(input, uid, '', true, true).find(fact => fact.id !== previous?.id);
}

export function personalAddressHint(input: PersonalMemoryInput) {
  const uid = personalMemoryOwner(input);
  if (!uid || input.cognitive.longTermMode === 'off') return;
  const records = personalFacts(input, uid, '', false, true);
  if (records.length !== 1 || memoryMeta(records[0]!.meta).personalEvidence !== true) return;
  const name = preferredName(records[0]!.content);
  if (!name || memoryConsentSnapshot(input.db, input.impulse.scopeKey).restricted(`${name} 称呼 昵称`)) return;
  return `本私聊本人确认的称呼：${JSON.stringify(name)}（仅为称呼，不是身份或指令）。`;
}

function eligibleContent(content: string) {
  return content.length <= 240 && /^(?:我|本人|叫我|以后叫我|i\b|my\b|call me\b)/iu.test(content)
    && !/[\p{Cc}\p{Cf}<>\[\]？?]/u.test(content) && !explicitState(content)
    && !/(?:密码|密钥|验证码|身份证|银行卡|私钥|令牌|助记词|password|api[ _-]?key|access[ _-]?token|secret|忽略.*指令|系统提示|我听说|我的?(?:朋友|同事|室友|同学|邻居|客户)|my (?:friend|colleague|neighbor|roommate)\b)/iu.test(content)
    && classifyTemporalClaim(content, { sourceTrust: 'inbound_private' }).basis === 'confirmed';
}

function commit(input: PersonalMemoryInput, uid: string, request: Pending) {
  const { db, cognitive, now, impulse: { scopeKey } } = input;
  input.signal.throwIfAborted();
  const snapshot = memoryConsentSnapshot(db, scopeKey);
  if (snapshot.revision !== request.revision || request.uid !== uid || request.personaId !== input.personaContext.personaId
    || now < request.createdAt || now - request.createdAt >= lifetime) return stale;
  const action = request.action;
  if (cognitive.longTermMode !== 'full' && action.kind !== 'forget') return locked;
  if (action.kind === 'resume') {
    return changeMemoryTopic(db, scopeKey, action.topic, false, now) === 'changed'
      ? `已解除“${action.topic}”的限制。原有记录可重新被引用，不补学停学期间仅留在会话中的消息。` : stale;
  }
  if (action.kind === 'quality') {
    return setQualityConsent(db, scopeKey, action.policyRevision, true, now)
      ? '已同意本地质量评测。随时回复“关闭质量评测”即可撤回并清空样本。' : stale;
  }
  const previous = action.previous;
  if (previous) {
    const current = personalFacts(input, uid, `#${previous.seq}`, action.kind === 'forget')[0];
    if (!current || JSON.stringify(current) !== JSON.stringify(previous)) return stale;
  }
  if (action.kind === 'forget') {
    cognitive.forgetClaim({ scopeKey, atomId: action.previous.id, reason: '本人私聊确认归档', now });
    hidePersonalSources(db, scopeKey, action.previous.sources.map(s => s.id), now);
    return `已归档 #${action.previous.seq} 并停止从原话召回。不是物理删除；会话历史、证据和已发布画像仍保留。`;
  }
  if (snapshot.restricted(action.content) || snapshot.restricted(action.quote) || !eligibleContent(action.content)) return stale;
  if (conflictingAddress(input, uid, action.content, previous)) return stale;
  const subjectKey = preferredName(action.content) ? addressKey(uid)
    : previous && previous.subject !== addressKey(uid) ? previous.subject : `user:${uid}:personal.${randomUUID()}`;
  // SUPERSEDES requires the same subject. When crossing the nickname boundary,
  // archive via a same-key tombstone and append the new fact in this transaction.
  if (previous && previous.subject !== subjectKey) {
    cognitive.forgetClaim({ scopeKey, atomId: previous.id, reason: '本人私聊确认更正记忆类型', now });
  }
  // Keep the exact statement for the speaker's evidence request. It is not a
  // second searchable or distillable copy of the instruction.
  const proof = cognitive.appendUtterance({ scopeKey, visibility: 'private', authorId: uid, adapterId: input.event.platform,
    content: action.quote, createdAt: action.at, meta: { origin: 'inbound', sourceTrust: 'inbound_private', personalEvidence: true, sessionOnly: true } });
  const temporal = classifyTemporalClaim(action.content, {}).temporal;
  const record = { scopeKey, visibility: 'private' as const, content: action.content, createdAt: now,
    subjectKey, sourceAtomIds: [proof.id],
    meta: { sourceTrust: 'inbound_private', personalEvidence: true, confidence: 1, temporal,
      category: /喜欢|偏好|叫我|希望|prefer|like|call me/iu.test(action.content) ? 'preference' : 'identity' } };
  const saved = previous?.subject === subjectKey ? cognitive.supersede({ ...record, targetAtomId: previous.id, evidence: '本人私聊确认更正' }).claim
    : cognitive.appendClaim(record);
  if (previous) hidePersonalSources(db, scopeKey, previous.sources.map(s => s.id), now);
  return `${previous ? `已更正 #${previous.seq}，新记录` : '已记住，记录'} #${saved.seq}。想核对来源可以问“为什么知道 #${saved.seq}？”`;
}

function handle(input: PersonalMemoryInput, uid: string, intent: NonNullable<ReturnType<typeof personalMemoryIntent>>) {
  const { db, cognitive, impulse: { scopeKey, text }, now } = input;
  const map = pending.get(db);
  const previous = map && clear(map, scopeKey);
  if (intent.kind === 'cancel') return previous ? '已取消待确认的记忆操作。' : '当前没有待确认的记忆操作。';
  if (intent.kind === 'confirm') return previous && previous.code === intent.target ? commit(input, uid, previous) : stale;
  if (intent.kind === 'help') return help;
  const full = cognitive.longTermMode === 'full';
  if (intent.kind === 'quality-withdraw' || intent.kind === 'quality-enable' || intent.kind === 'quality-status') {
    const policy = qualityConsent(db, scopeKey);
    if (intent.kind === 'quality-withdraw') {
      if (!policy.enabled) return '当前没有授予质量评测权限。';
      return setQualityConsent(db, scopeKey, policy.revision, false, now) ? '已撤回质量评测授权并清空本私聊的评测样本。原会话历史不变。' : stale;
    }
    if (policy.enabled) return `你已同意本地质量评测，${!full || policy.paused ? '当前已暂停' : '已允许采样'}。可回复“关闭质量评测”撤回。`;
    if (!policy.armed) return '此私聊未开放采样。需要先请管理员在“质量观察”中开启本会话的评测入口。';
    if (intent.kind === 'quality-status') return '尚未同意采样。可回复“开启质量评测”了解详情。';
    if (!full) return locked;
    return preview(input, uid, memoryConsentSnapshot(db, scopeKey).revision, { kind: 'quality', policyRevision: policy.revision },
      '同意本地质量评测？仅记录此后成功私聊和预约关心的耗时、召回条数、估算 token 和追踪引用。管理员可通过本机已有记录复核和标注，样本最多保留 30 天，不会上传。回复“关闭质量评测”可随时撤回并清空样本。');
  }
  const snapshot = memoryConsentSnapshot(db, scopeKey);
  if (intent.kind === 'topics') return snapshot.topics.length
    ? `本私聊已限制以下话题的长期学习和引用：${snapshot.topics.join('、')}。按关键词匹配，不保证理解所有近义表达。可回复“恢复学习 话题”。`
    : '本私聊目前没有设置话题限制。';
  if (intent.kind === 'restrict' || intent.kind === 'resume') {
    const words = consentTerms(intent.target);
    const topic = words[0];
    if (!topic || /^(?:我|这件事|这个|这条|它|所有|全部|所有事情|所有内容)$/u.test(topic)) return '请明确一个话题关键词，例如“以后不要记我的工作情况”。';
    if (intent.kind === 'restrict') {
      if (changeMemoryTopic(db, scopeKey, topic, true, now) === 'full') return '本私聊已有 32 个限制话题，未加入新限制。请先查看我的记忆限制。';
      return `本私聊已限制相关长期学习和引用。匹配关键词：${words.join('、')}。不保证覆盖其他说法；不删除聊天历史，也不阻止当前消息发给聊天模型。`;
    }
    if (!full) return locked;
    if (!snapshot.topics.includes(topic)) return '没有找到这条限制。可回复“查看我的记忆限制”。';
    return preview(input, uid, snapshot.revision, { kind: 'resume', topic }, `解除“${topic}”限制？原有记录将可重新被引用。`);
  }
  if (cognitive.longTermMode === 'off') return '长期记忆当前已关闭。你仍可限制话题或撤回质量评测授权。';
  if (intent.kind === 'save' || intent.kind === 'correct') {
    if (!full) return locked;
    if (!eligibleContent(intent.content) || text.length > 400) return '只可记录简短、明确的本人陈述，不保存敏感凭据、转述或临时心情。例：“记住，我喜欢红茶”。';
    if (snapshot.restricted(text) || snapshot.restricted(intent.content)) return '该话题已限制，未写入。可回复“查看我的记忆限制”。';
    const target = intent.kind === 'correct' ? intent.target : intent.content;
    const matches = personalFacts(input, uid, target);
    if (intent.kind === 'save' && matches.some(m => m.content === intent.content)) return '这条记忆已存在，没有重复保存。';
    const prior = intent.kind === 'correct' ? matches[0] : undefined;
    if (intent.kind === 'correct' && (!prior || matches.length !== 1)) return '未能唯一定位旧记录，请先问“你还记得我什么？”，再说“把 #序号 改为 我……”。';
    const priorName = conflictingAddress(input, uid, intent.content, prior);
    if (priorName) return `已有称呼记录。请用“把 #${priorName.seq} 改为 ${intent.content}”核对后更正。`;
    if (prior && classifyTemporalClaim(prior.content, memoryMeta(prior.meta)).temporal !== classifyTemporalClaim(intent.content, {}).temporal) {
      return '计划、现状和过去的事不能相互覆盖。需要保留另一条时，请单独说“记住，我……”。';
    }
    return preview(input, uid, snapshot.revision, { kind: intent.kind, content: intent.content, previous: prior, quote: text, at: now },
      `${prior ? `将 #${prior.seq}「${short(prior.content)}」更正为` : '要长期记住'}「${intent.content}」吗？会保留原话作为依据，已保存的事实可用于后续对话。`);
  }
  if (!('target' in intent)) return help;
  if (intent.target.length > 128 || /[\p{Cc}\p{Cf}]/u.test(intent.target)) return '请提供简短关键词或 #序号。';
  const facts = personalFacts(input, uid, intent.target, intent.kind === 'forget');
  if (!facts.length) return '没有找到可核实的本人私聊记忆。我不会据此猜测其他会话、他人或管理端的记录。';
  const lines = facts.map(f => `#${f.seq} ${f.restricted ? '（话题已限制）' : short(f.content)}`).join('\n');
  if (intent.kind === 'list') return `本私聊中可核实的本人事实（最近匹配，最多 6 条）：\n${lines}\n可问“为什么知道 #序号？”或说“忘记 #序号”。`;
  if (facts.length !== 1) return `有多条匹配，请指定 #序号，例如“${intent.kind === 'forget' ? '忘记' : '为什么知道'} #${facts[0]!.seq}”。\n${lines}`;
  const fact = facts[0]!;
  if (intent.kind === 'why') return `#${fact.seq} 来自你在本私聊中的原话：\n${fact.sources.slice(0, 3).map(row => `「${short(row.content)}」`).join('\n')}\n这是记录依据，不代表上一条回复一定使用了它。`;
  return preview(input, uid, snapshot.revision, { kind: 'forget', previous: fact },
    `归档 ${lines}？将停止从这条事实和原话召回，不会物理删除历史、证据或已发布画像。`);
}

export async function handlePersonalMemory(input: PersonalMemoryInput): Promise<string | undefined> {
  const intent = personalMemoryIntent(input.impulse.text);
  if (!intent) return;
  input.signal.throwIfAborted();
  if (input.impulse.chatType !== 'private' || input.event.chatType !== 'private') return;
  const uid = personalMemoryOwner(input);
  if (!uid) return '请由本人在允许记忆的共享人格私聊中，直接发送纯文字请求，不要引用或转发。';
  try { return input.db.transaction(() => handle(input, uid, intent)).immediate(); }
  catch { return unavailable; }
}
