import { reservedMemberKey } from './member-portrait.ts';
import { explicitState } from './connection.ts';

/** Time and provenance are independent. A person can confirm their intention, not its outcome. */
export type ClaimTime = 'current' | 'plan' | 'past';
export type ClaimBasis = 'confirmed' | 'reported' | 'unknown';

const PLAN = /打算|(?:计划|准备|想要?|考虑)(?:要|于|在|去|搬|换|改|做|将|从|下|明|开|前往|参与|参加|到|出|转|离|学|成为|买|购|入手|养|申请|\d)|将要|即将|预计|拟于|有意向|下(?:一|个)?(?:月|周|星期)|明(?:天|年)|后天|\d+天后|\b(?:plans? to|planning to|going to|intends? to|wants? to|would like to|will be|tomorrow|next (?:week|month|year))\b/iu;
const HISTORY = /曾(?:在|经|是|去|做|住|任|用|喜欢|就读)|以前|之前(?:在|是|住|喜欢)|过去(?:在|是|的|曾|住|喜欢)|原先|当时|此前|去年|上(?:个|一)?(?:月|周|星期)|昨天|昨日|前天|\d+天前|\b(?:used to|formerly|previously|yesterday|last (?:week|month|year))\b/iu;
// “已经 / already” marks completion, not the continued validity of a dated event.
const NOW = /现在|目前|如今|现已|\b(?:now|currently)\b/iu;
const REPORTED = /听说|据说|听.{1,10}说|转述|传闻|好像|大概是|似乎|也许|可能(?:是|在|会|要|喜欢|买)|推测|猜测|不确定|(?:朋友|同事|同学|室友|家人|别人|他|她)(?:告诉我|说|表示|提到)|(?:朋友|同事|同学|室友|他|她)(?:昨天|已经|最近|现在)?(?:买了|喜欢|住在|搬到)|\b(?:allegedly|reportedly|apparently|maybe|might be|i heard|(?:he|she|my friend) said)\b/iu;

/** Hypotheticals and in-character biographies are not even weak real-world assertions. */
export function fictionalOrConditional(content: string, meta: Record<string, unknown> = {}): boolean {
  return meta.personaSelfMemory === true || /假如|假设|假若|如果|要是我|假装|设想一下|想象一下|纯属虚构|角色扮演|扮演(?:的|一个|一名|的是)|(?:角色|人格|人物)(?:设定|背景|故事)|(?:人设|剧本|小说|故事|游戏)(?:里|中|设定|是|[:：])|\b(?:what if|if i (?:had|were|owned)|hypothetically|pretend|role[ -]?play(?:ing)?|in character)\b/iu.test(content.normalize('NFKC'));
}

export function claimTimeHint(value: unknown): value is ClaimTime {
  return value === 'current' || value === 'past' || value === 'plan';
}

export function hasPresentMarker(content: string): boolean {
  return NOW.test(content.normalize('NFKC'));
}

/** Narrow lexical fallback for existing rows. Do not make a plan current when its date passes. */
export function classifyTemporalClaim(content: string, meta: Record<string, unknown>): { temporal: ClaimTime; basis: ClaimBasis } {
  const line = content.normalize('NFKC');
  const loop = meta.openLoop as { status?: unknown } | undefined;
  const temporal = loop?.status === 'resolved' ? 'past'
    : loop?.status === 'open' || meta.temporal === 'plan' || PLAN.test(line) ? 'plan'
      : meta.temporal === 'past' || (HISTORY.test(line) && !NOW.test(line)) ? 'past' : 'current';
  const trust = meta.sourceTrust;
  const basis = trust === 'model_or_third_party' || trust === 'external_tool' || meta.reported === true
    || REPORTED.test(line) || fictionalOrConditional(line, meta) ? 'reported'
    : trust === 'admin_explicit' || trust === 'inbound_private' || trust === 'inbound_group' ? 'confirmed' : 'unknown';
  return { temporal, basis };
}

export function isStableProfileClaim(content: string, meta: Record<string, unknown>, expiresAt?: number | null): boolean {
  if (expiresAt != null || meta.openLoop || meta.category === 'temporary' || meta.category === 'episode'
    || meta.sessionOnly || meta.forgotten || meta.entityAnchor || meta.portrait || explicitState(content)
    || (meta.temporal !== undefined && !claimTimeHint(meta.temporal))) return false;
  const { temporal, basis } = classifyTemporalClaim(content, meta);
  return temporal === 'current' && basis === 'confirmed';
}

export function temporalIntent(query: string): ClaimTime | undefined {
  if (/是否已|还住|已搬|已经|是否完成|完成了吗|\balready\b/iu.test(query)) return 'current';
  if (/计划|打算|准备去|将来|未来|原定|\b(?:plans?|planning|intentions?)\b/iu.test(query)) return 'plan';
  if (NOW.test(query)) return 'current';
  if (HISTORY.test(query) || /之前|从前|那时候/u.test(query)) return 'past';
  if (PLAN.test(query)) return 'plan';
  return undefined;
}

export function temporalPrefix(content: string, meta: Record<string, unknown>): string {
  const { temporal, basis } = classifyTemporalClaim(content, meta);
  const time = temporal === 'plan' ? '〔计划·未证实完成〕' : temporal === 'past' ? '〔历史·非当前〕' : '';
  return time + (basis === 'reported' ? '〔转述或推断〕' : '');
}

export function reservedPortrait(subjectKey: string, meta: Record<string, unknown>): boolean {
  return meta.portrait === true || reservedMemberKey(subjectKey);
}
