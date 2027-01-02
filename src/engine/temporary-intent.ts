import type { Database } from 'better-sqlite3';
import type { PersonaContext, PrivacyViewer, PrivacyWall, UnifiedMessageEvent } from '../contracts.ts';
import { learnableAtomSql } from '../ledger/learning-policy.ts';
import { memoryConsentSnapshot, memoryConsentText } from '../ledger/memory-consent.ts';
import { memoryDate } from '../ledger/memory-time.ts';
import { createProactiveConfigStore } from '../ledger/proactive-config.ts';
import { eligibleReviewEvidenceSql } from '../ledger/review-evidence.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import { validProactiveTimezone } from './proactive/validation.ts';
import { networkOfPlatform, scopeKeyOf, visibilityOfChat } from './scope.ts';
import { excludedSpeakers } from './social-control.ts';

/** Vetoes only. A false bit says nothing about permission to send. */
export interface TemporaryIntent {
  skipMeme: boolean;
  skipVoice: boolean;
  quiet: boolean;
  brief: boolean;
}

interface Context {
  db: Database;
  privacy: PrivacyWall;
  viewer: PrivacyViewer;
  personaContext: PersonaContext;
  now: number;
  timezone?: string | (() => string | undefined);
}
interface Address { adapterId: string; senderId: string; threadId?: string }
type History = Context & Address;
type Topic = keyof TemporaryIntent | 'meeting';
type Lifetime = 'turn' | 'today' | 'cancel' | number;
interface Change { topic: Topic; lifetime: Lifetime }

const hour = 3_600_000;
const maxText = 160;
const uid = /^[A-Za-z0-9_.@-]{1,128}$/u;
const platform = /^(?:onebot|telegram)(?:-[a-z][a-z0-9_]{0,23})?$/u;
const requests: [Topic, RegExp][] = [
  ['skipMeme', /^(?:先)?(?:别|不要|不用|请勿)(?:再)?(?:给我)?(?:发|发送|用)(?:表情包|表情图|表情)$/u],
  ['skipVoice', /^(?:先)?(?:别|不要|不用|请勿)(?:再)?(?:给我)?(?:发|发送|用)语音(?:消息|回复)?$/u],
  ['quiet', /^(?:先)?(?:别|不要|请勿)(?:再)?(?:主动)?(?:打扰我|找我|联系我|跟我互动|和我互动|给我发消息)$/u],
  ['brief', /^(?:简单说(?:一下|说)?|简单点|简短点|简短(?:地)?回答|简洁点|说短点|长话短说|只说重点|回答简短一?点)$/u],
];
const cancellations: [Topic, RegExp][] = [
  ['skipMeme', /^(?:可以(?:继续|再)?发(?:表情包|表情图|表情)|恢复(?:发)?表情包|取消(?:临时)?表情包限制)$/u],
  ['skipVoice', /^(?:可以(?:继续|再)?发语音|恢复(?:发)?语音|取消(?:临时)?语音限制)$/u],
  ['quiet', /^(?:可以(?:继续|再)?主动(?:找我|联系我|打扰我|给我发消息)|取消(?:临时)?免打扰)$/u],
  ['brief', /^(?:可以详细说|不用简短回答|恢复正常长度|取消简短模式)$/u],
  ['meeting', /^(?:我?(?:已经)?开完会|我?散会|会议结束|我(?:已经)?不在开会)$/u],
];

function clause(line: string): Change | undefined {
  const body = line.replace(/^(?:请你|请|麻烦你|现在)/u, '').replace(/(?:了|吧|啦)$/u, '');
  if (/^我(?:正|正在|在|现在在)开会(?:中|呢)?$/u.test(body)) return { topic: 'meeting', lifetime: hour };
  const cancelled = cancellations.find(([, pattern]) => pattern.test(body));
  if (cancelled) return { topic: cancelled[0], lifetime: 'cancel' };
  // No implicit durable defaults. In particular, never reinterpret “以后” as a timer.
  const match = /^(这次|这回|本次|这轮|本轮|今天|今日|(?:接下来|未来|这)?(半|一|两|二|三|四|五|六|[1-9]\d?)(?:个)?(小时|分钟)(?:之?内)?)(?:请你|请|麻烦你)?(.+)$/u.exec(body);
  if (!match) return;
  const request = requests.find(([, pattern]) => pattern.test(match[4]!));
  if (!request) return;
  let lifetime: Lifetime = match[1]!.startsWith('今') ? 'today' : 'turn';
  if (match[2]) {
    const numeral = '零一二三四五六'.indexOf(match[2].replace('两', '二'));
    const count = match[2] === '半' ? 0.5 : numeral > 0 ? numeral : Number(match[2]);
    lifetime = count * (match[3] === '小时' ? hour : 60_000);
    if (lifetime > 24 * hour) return;
  }
  return { topic: request[0], lifetime };
}

/** Only complete requests. Do not search a quote, question, example or conditional for a matching substring. */
function changes(text: string): Change[] {
  if (text.length > maxText || /[\r\n]/u.test(text)) return [];
  const line = text.normalize('NFKC').replace(/\s+/gu, '').replace(/[。.!~]+$/u, '')
    .replace(/^(这次|这回|本次|这轮|本轮|今天|今日),/u, '$1');
  if (/^(?:请)?(?:取消|撤销)(?:刚才的|所有)?临时(?:限制|要求)$/u.test(line)) {
    return cancellations.map(([topic]) => ({ topic, lifetime: 'cancel' }));
  }
  const parts = line.split(/[,;。]/u);
  if (parts.length > 4) return [];
  const result: Change[] = [];
  for (const part of parts) {
    const change = clause(part);
    if (!change) return [];
    result.push(change);
  }
  return result;
}

function validAddress(viewer: PrivacyViewer, { adapterId, senderId, threadId }: Address): boolean {
  const scope = parseScopeKey(viewer.scopeKey);
  if (!scope || !platform.test(adapterId) || !uid.test(senderId) || senderId === 'unknown'
    || scope.network !== viewer.network || scope.network !== networkOfPlatform(adapterId) || scope.chatType !== viewer.chatType
    || (viewer.uid !== undefined && viewer.uid !== senderId)) return false;
  return scope.chatType === 'private' ? scope.targetId === senderId && threadId === undefined
    : scope.targetId !== 'unknown' && (threadId === undefined || uid.test(threadId));
}

function human(event: UnifiedMessageEvent) {
  if (event.synthetic || event.humanInput || event.observeOnly || event.skipMemory || event.mentionsAll
    || event.senderId === event.botUid || event.callerId || event.onScheduledContext
    || !platform.test(event.platform)) return false;
  const key = scopeKeyOf(event);
  const target = event.chatType === 'group' ? event.groupId : event.senderId;
  return !!target && (event.chatType !== 'private' || (!event.groupId && !event.threadId)) && key === scopeKeyOf({ ...event, scopeKey: undefined })
    && (event.sessionId === `${event.chatType}:${target}` || event.sessionId === key)
    && key === `${networkOfPlatform(event.platform)}:${event.chatType}:${target}`;
}

function directChanges(event: UnifiedMessageEvent): Change[] {
  if (event.quoted || event.replyToId || event.isReplyToBot
    || event.forwarded || event.forwardIds?.length || event.images?.length || event.files?.length || event.audios?.length
    || (event.chatType === 'group' && (!event.isAtBot || (event.segments && !event.segments.some(part => part.type === 'at'))))
    || event.segments?.some(part => part.type !== 'text' && !(part.type === 'at' && event.isAtBot
      && event.botUid && String(part.data.qq) === event.botUid))) return [];
  return changes(event.text);
}

/** Added by the gated ingress only. The shared-memory partition alone cannot prove which persona was addressed. */
export function temporaryIntentSource(event: UnifiedMessageEvent, personaContext: PersonaContext): { intentPersona: string } | undefined {
  if (!human(event) || !personaContext.personaId.trim() || !event.messageId?.trim()) return;
  if (directChanges(event).some(change => change.lifetime !== 'turn')) return { intentPersona: personaContext.personaId };
}

function history(input: History): { text: string; at: number }[] {
  const { db, privacy, viewer, personaContext, now, senderId, adapterId, threadId } = input;
  const { scopeKey, chatType } = viewer;
  if (chatType === 'group' && excludedSpeakers(db, scopeKey).includes(senderId)) return [];
  const wall = privacy.clause({ ...viewer, now }, 'a', { personaContext });
  const consent = memoryConsentSnapshot(db, scopeKey);
  const membership = chatType === 'group' ? `AND EXISTS (SELECT 1 FROM member_aliases m
    WHERE m.scope_key=a.scope_key AND m.uid=a.author_id AND m.first_seen<=a.created_at AND m.last_seen>=a.created_at)` : '';
  const rows = db.prepare<unknown[], { text: string; at: number; checkText: string }>(`
    SELECT a.content AS text, a.created_at AS at, ${memoryConsentText('a')} AS checkText
    FROM atoms a WHERE a.scope_key=? AND a.visibility=? AND a.persona_id IS ? AND a.adapter_id=? AND a.author_id=?
      AND a.is_active=1 AND a.kind='utterance' AND length(trim(a.message_id))>0 AND a.created_at BETWEEN ? AND ?
      AND (${wall.sql}) ${membership} AND length(a.content) BETWEEN 1 AND ${maxText} AND instr(a.content,char(0))=0
      AND CASE WHEN json_valid(a.meta) THEN json_extract(a.meta,'$.intentPersona')=?
        AND json_extract(a.meta,'$.origin')='inbound' AND json_extract(a.meta,'$.impulseId')=a.id
        AND json_extract(a.meta,'$.threadId') IS ? AND json_type(a.meta,'$.replyToMessageId') IS NULL
        AND json_type(a.meta,'$.source') IS NULL AND json_type(a.meta,'$.observed') IS NULL
        AND json_type(a.meta,'$.forwarded') IS NULL AND json_type(a.meta,'$.synthetic') IS NULL END
      AND ${learnableAtomSql('a')} AND ${eligibleReviewEvidenceSql('a')}
    ORDER BY a.created_at DESC, a.seq DESC LIMIT 256`)
    .all(scopeKey, visibilityOfChat(chatType), personaContext.memoryMode === 'persona' ? personaContext.personaId : null,
      adapterId, senderId, Math.max(0, now - 26 * hour), now, ...wall.params, personaContext.personaId, threadId ?? null);
  return rows.reverse().filter(row => Number.isSafeInteger(row.at) && !consent.restricted(row.checkText));
}

function resolve(input: History, current?: Change[]): TemporaryIntent {
  const active = new Set<Topic>();
  const { now, viewer, personaContext } = input;
  let zone: string | undefined;
  const apply = (items: Change[], at?: number) => {
    for (const { topic, lifetime } of items) {
      if (lifetime === 'cancel') { active.delete(topic); continue; }
      if (at !== undefined) {
        if (lifetime === 'turn' || (typeof lifetime === 'number' && now - at >= lifetime)) continue;
        if (lifetime === 'today') {
          if (zone === undefined) {
            try {
              zone = createProactiveConfigStore(input.db).get(viewer.scopeKey).effective.timezone
                ?? (typeof input.timezone === 'function' ? input.timezone() : input.timezone) ?? 'Asia/Shanghai';
            }
            catch { zone = ''; } // An invalid day clock must not also discard elapsed-time vetoes.
          }
          if (!validProactiveTimezone(zone) || memoryDate(now, zone) !== memoryDate(at, zone)) continue;
        }
      }
      active.add(topic);
    }
  };
  if (validAddress(viewer, input) && Number.isSafeInteger(now) && now >= 0 && now <= 8.64e15
    && personaContext.personaId.trim() && ['shared', 'persona'].includes(personaContext.memoryMode)) {
    try {
      for (const row of history(input)) apply(changes(row.text), row.at);
    } catch {
      // Do not derive preferences from an unreadable source or partially verified history.
      active.clear();
    }
    if (current) apply(current);
  }
  const meeting = active.has('meeting');
  return { skipMeme: active.has('skipMeme'), skipVoice: meeting || active.has('skipVoice'),
    quiet: meeting || active.has('quiet'), brief: meeting || active.has('brief') };
}

export function readTemporaryIntent(input: History): TemporaryIntent {
  return resolve(input);
}

/** A debounce bucket can inherit a restriction, but is not a single declaration. */
export function batchTemporaryIntent(input: Context, events: readonly UnifiedMessageEvent[]): TemporaryIntent | undefined {
  const first = events[0];
  if (!first || !events.every(event => human(event) && scopeKeyOf(event) === input.viewer.scopeKey
    && event.platform === first.platform && event.threadId === first.threadId && event.senderId === first.senderId)) return;
  return readTemporaryIntent({ ...input, adapterId: first.platform, senderId: first.senderId, threadId: first.threadId });
}

export function resolveTemporaryIntent(input: Context & { event: UnifiedMessageEvent }): TemporaryIntent {
  const { event, viewer } = input;
  if (!human(event) || viewer.scopeKey !== scopeKeyOf(event)) {
    return { skipMeme: false, skipVoice: false, quiet: false, brief: false };
  }
  return resolve({ ...input, adapterId: event.platform, senderId: event.senderId, threadId: event.threadId }, directChanges(event));
}
