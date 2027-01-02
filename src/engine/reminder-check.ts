import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { Context, Decision, PersonaContext, UnifiedImpulse, UnifiedMessageEvent } from '../contracts.ts';
import { readBoundary } from '../ledger/conversation-boundary.ts';
import { outsideLearningHoldSql } from '../ledger/learning-holds.ts';
import { learnableAtomSql } from '../ledger/learning-policy.ts';
import { memoryConsentSnapshot, memoryConsentText } from '../ledger/memory-consent.ts';
import { eligibleReviewEvidenceSql } from '../ledger/review-evidence.ts';
import { currentActionAllowed, verifyActionRead, type ActionReceipt } from './action-receipts.ts';
import { directPrivateAuthor } from './personal-memory-owner.ts';
import { turnPersonaContexts } from './persona-resolve.ts';
import { viewerOf } from './scope.ts';
import type { RegisteredToolEntry } from './tool-registry.ts';

const ttl = 15 * 60_000;
const unknown = '无法确认最近一次提醒的状态。请先查看我的提醒，避免重复创建。';
export const checkReminderText = (text: string) => /^核对(?:上次|最近(?:一次)?)提醒[。?？]?$/u.test(text.trim());

type Input = { event: UnifiedMessageEvent; impulse: UnifiedImpulse; personaContext: PersonaContext; signal: AbortSignal };
interface Pending {
  attempt: string;
  at: number;
  revision: number;
}
interface Pointer extends Pending {
  owner: string;
  sourceId: string;
  jobId: string;
  createdAt: number;
}

// The invalidation key is deliberately broader than read authority. Even a
// merged turn, untracked clarification or direct tool call must supersede an
// older success. They can clear evidence, never authorize someone to read it.
function slot(event: UnifiedMessageEvent) {
  return createHash('sha256').update(JSON.stringify([event.platform, event.senderId])).digest('hex');
}

export function reserveReminderCheck(ctx: Context, entry: RegisteredToolEntry, event: UnifiedMessageEvent, attempt?: string) {
  if (entry.plugin !== 'ext-cron' || entry.exposedName !== 'schedule_task' || entry.spec.action?.kind !== 'reminder.create'
    || event.chatType !== 'private' || event.synthetic || !/^(?:onebot|telegram)(?:-[a-z][a-z0-9_]{0,23})?$/.test(event.platform)) return;
  const storage = ctx.get('storage');
  if (!storage?.cache) return;
  const cache = storage.cache('reminder-check');
  const key = slot(event);
  if (!attempt || !event.botUid || !event.scopeKey || event.skipMemory || event.forwarded || event.forwardIds?.length
    || !turnPersonaContexts.has(event) || ctx.get('cognitive')?.longTermMode !== 'full') {
    cache.del(key);
    return;
  }
  // Only a short-lived write fence; no arguments, raw identity or prompt.
  cache.set(key, { attempt, at: Date.now(), revision: memoryConsentSnapshot(storage.db, event.scopeKey).revision }, ttl);
}

/** A cache pointer is never evidence by itself. Only the same currently online
 * account and author may verify a recent creation. In particular, do not pick
 * an arbitrary reminder when a task, owner, account or source disappeared. */
export function createReminderCheck(ctx: Context, db: Database, now: () => number) {
  function address(input: Input) {
    const { event, impulse, personaContext } = input;
    const cognitive = ctx.get('cognitive');
    if (cognitive?.longTermMode !== 'full' || ctx.get('storage')?.db !== db
      || !event.messageId || event.messageId !== impulse.messageId || !event.botUid || !/^[1-9]\d{0,19}$/.test(event.botUid)
      || !/^(?:onebot|telegram)(?:-[a-z][a-z0-9_]{0,23})?$/.test(event.platform)
      || !directPrivateAuthor({ ...input, db, cognitive, now: now() })) return;
    const adapter = ctx.platform.listAdapters().find(item => item.id === event.platform && item.network === impulse.network);
    if (!adapter || (adapter.selfId && adapter.selfId !== event.botUid)) return;
    if (event.platform.startsWith('onebot')) {
      const gate = ctx.bail('platform/delivery-gate', event.platform);
      if (!gate?.ready || gate.signal.aborted || gate.accountId !== event.botUid) return;
    } else if (adapter.selfId !== event.botUid) return;
    return createHash('sha256').update(JSON.stringify([event.platform, event.botUid, impulse.scopeKey,
      event.senderId, personaContext.memoryMode, personaContext.personaId])).digest('hex');
  }

  const store = () => ctx.storage.cache('reminder-check');
  function confirm(input: Input, receipts: readonly ActionReceipt[]) {
    if (receipts.length !== 1) return;
    const [receipt] = receipts;
    if (receipt.kind !== 'reminder.create' || receipt.status !== 'confirmed' || receipt.turnId !== input.impulse.id
      || !Number.isSafeInteger(receipt.resourceCreatedAt)
      || !receipt.resourceId || !/^cron_\d{1,16}_[a-z0-9]{1,4}$/.test(receipt.resourceId)) return;
    try {
      const owner = address(input);
      if (!owner || !currentActionAllowed(input.event, 'ext-cron', 'schedule_task')) return;
      const key = slot(input.event);
      const mark = store().get<Pending>(key);
      if (!mark || mark.attempt !== receipt.intentId) return;
      const consent = memoryConsentSnapshot(db, input.impulse.scopeKey);
      const left = ttl - (now() - mark.at);
      if (left > 0 && left <= ttl && consent.revision === mark.revision && !consent.restricted(input.impulse.text)) {
        store().set(key, { ...mark, owner, sourceId: input.impulse.id, jobId: receipt.resourceId, createdAt: receipt.resourceCreatedAt }, left);
      }
    } catch { /* Never rerun a write to repair unavailable evidence. */ }
  }

  function visible(input: Input, mark: Pointer, decision: Decision) {
    const { event, impulse, personaContext } = input;
    const scope = impulse.scopeKey;
    const at = now();
    if (!Number.isSafeInteger(mark.at) || at < mark.at || at - mark.at >= ttl || typeof mark.sourceId !== 'string'
      || !Number.isSafeInteger(mark.createdAt) || mark.createdAt < mark.at || mark.createdAt > at
      || !mark.jobId || !/^cron_\d{1,16}_[a-z0-9]{1,4}$/.test(mark.jobId)) return false;
    for (const name of ['schedule_task', 'list_tasks']) {
      const tool = ctx.pipeline.listTools().find(t => t.name === name && t.plugin === 'ext-cron');
      if (!tool || tool.policy?.enabled === false || tool.spec.slashOnly || (tool.policy?.scope ?? tool.spec.scope) === 'group'
        || ((tool.policy?.adminOnly ?? tool.spec.adminOnly) && ctx.get('auth')?.isAdmin(event) !== true)
        || (decision.allowedTools && !decision.allowedTools.includes(name)) || !currentActionAllowed(event, 'ext-cron', name)) return false;
    }
    const consent = memoryConsentSnapshot(db, scope);
    if (consent.revision !== mark.revision || consent.restricted(event.text)) return false;
    const boundary = readBoundary(db, impulse, personaContext);
    const wall = ctx.cognitive.privacy.clause(viewerOf(event, at), 'a', { personaContext });
    const source = db.prepare<unknown[], { seq: number; body: string }>(`SELECT a.seq, ${memoryConsentText('a')} AS body FROM atoms a
      WHERE a.id=? AND a.scope_key=? AND a.adapter_id=? AND a.author_id=? AND a.visibility='private' AND a.kind='utterance'
      AND a.is_active=1 AND ${wall.sql} AND ${learnableAtomSql('a')} AND ${eligibleReviewEvidenceSql('a')}
      AND ${outsideLearningHoldSql(db)} AND json_extract(a.meta,'$.origin')='inbound' AND json_type(a.meta,'$.threadId') IS NULL`)
      .get(mark.sourceId, scope, event.platform, event.senderId, ...wall.params);
    return !!source && !consent.restricted(source.body) && (!boundary || (source.seq > boundary.floorSeq && !boundary.excludedSeqs.includes(source.seq)));
  }

  async function answer(input: Input, decision: Decision) {
    try {
      const owner = ctx.get('reminderDialog');
      const key = slot(input.event);
      const binding = address(input);
      if (!binding || !owner?.checkCreation) return unknown;
      const mark = store().get<Pointer>(key);
      if (mark?.owner !== binding || !visible(input, mark, decision)) return unknown;
      const result = await verifyActionRead(input.event, 'ext-cron', 'list_tasks', () =>
        owner.checkCreation!(input.event, mark.jobId, mark.createdAt, input.signal));
      if (owner !== ctx.get('reminderDialog') || address(input) !== binding || store().get<Pointer>(key)?.attempt !== mark.attempt
        || !visible(input, mark, decision)) return unknown;
      const text = result === 'enabled' ? '已核对最近创建的个人提醒：任务仍在，当前已启用。这不代表提醒已送达。'
        : result === 'disabled' ? '已核对最近创建的个人提醒：任务仍在，当前未启用。无法据此判断是否已送达。' : unknown;
      return memoryConsentSnapshot(db, input.impulse.scopeKey).restricted(text) ? unknown : text;
    } catch { return unknown; }
  }
  return { answer, confirm };
}
