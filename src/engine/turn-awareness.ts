import type { Database } from 'better-sqlite3';
import type { Context, Decision, EffectOutcome, OutboundMessage, PersonaContext, ToolActionResult, UnifiedImpulse, UnifiedMessageEvent } from '../contracts.ts';
import { readBoundary } from '../ledger/conversation-boundary.ts';
import { outsideLearningHoldSql } from '../ledger/learning-holds.ts';
import { learnableAtomSql } from '../ledger/learning-policy.ts';
import { memoryConsentSnapshot, memoryConsentText } from '../ledger/memory-consent.ts';
import { eligibleReviewEvidenceSql } from '../ledger/review-evidence.ts';
import { actionReceipts, currentActionAllowed } from './action-receipts.ts';
import { isTurnMeme } from './builtin-tools.ts';
import type { SourceInvalidation } from './contracts.ts';
import { scopeKeyOf, viewerOf, visibilityOfChat } from './scope.ts';
import { excludedSpeakers } from './social-control.ts';
import { groupAddress } from './social-room.ts';
import { verifiedTaskProgress } from './task-progress.ts';
import { checkReminderText } from './reminder-check.ts';

const task = /^(?:查看)?后台任务\s+([a-zA-Z0-9_.:-]{1,128})\s*(?:的)?(?:进度|状态)[？?]?$/u;
const inquiry = /^(?:你)?(?:刚才|刚刚|上次)(?:你)?(?:都)?(?:干嘛了|(?:干|做)了(?:点|些)?什么|做什么了|为什么(?:没(?:有)?回(?:复)?我?|发(?:了)?(?:那张图|表情包|语音)|插话)|怎么没(?:有)?回(?:复)?我?|是不是发了(?:图|表情包|语音)|发了什么|提醒(?:设好|创建成功)了吗)[。？?！!]?$/u;
export function isActionInquiry(text: string) { return inquiry.test(text.trim()) || task.test(text.trim()) || checkReminderText(text); }

const reminderNames = new Map([['reminder.create', '创建提醒'], ['reminder.edit', '修改提醒'], ['reminder.cancel', '取消提醒']]);
const toolNames = new Map([['reminder.create', 'schedule_task'], ['reminder.edit', 'edit_task'], ['reminder.cancel', 'cancel_task']]);
export function reminderReceipts(event: UnifiedMessageEvent) {
  return actionReceipts(event).filter(r => r.plugin === 'ext-cron' && toolNames.get(r.kind) === r.toolName);
}

export function reminderAllowed(ctx: Context, event: UnifiedMessageEvent, decision: Decision, kind: string) {
  const name = toolNames.get(kind);
  if (!name || (decision.allowedTools && !decision.allowedTools.includes(name)) || !currentActionAllowed(event, 'ext-cron', name)) return false;
  const tool = ctx.pipeline.listTools().find(t => t.name === name && t.plugin === 'ext-cron');
  if (!tool || tool.spec.action?.kind !== kind || tool.policy?.enabled === false || tool.spec.slashOnly) return false;
  const scope = tool.policy?.scope ?? tool.spec.scope ?? 'all';
  return (scope === 'all' || scope === event.chatType) && (!(tool.policy?.adminOnly ?? tool.spec.adminOnly) || ctx.get('auth')?.isAdmin(event) === true);
}

interface Address { event: UnifiedMessageEvent; impulse: UnifiedImpulse; personaContext: PersonaContext }
interface Action { kind: string; status: ToolActionResult['status'] }
type Report = 'text' | 'image' | 'meme' | 'voice' | 'file' | 'react' | 'silent' | 'failed' | 'unknown' | 'generation' | 'noReply';
interface Entry {
  at: number;
  revision: number;
  sourceId?: string;
  messageId: string;
  replyId?: string;
  report: Report;
  actions: Action[];
}
const summary: Record<Report, string> = {
  text: '我回了文字，平台确认已发送。', image: '我发了图片，平台确认已发送。',
  meme: '我用表情包回应当时的对话，平台确认已发送。', voice: '我尝试了语音回复，平台确认已发送消息，但无法确认最终是语音还是文字。',
  file: '我发出了带文件的回复。平台确认收到了这条消息，但我不能据此确认你已下载。',
  react: '我在你那条消息上加了一个表情回应，没有另外发文字。',
  silent: '刚才那条群消息没有直接叫我，我没有插话。', failed: '我尝试回复，但消息没发出去。',
  unknown: '我尝试过回复，但没拿到明确的送达结果，所以没有自动重发。',
  generation: '刚才没能完成正常回复。', noReply: '刚才没有发出普通回复。',
};
const missing = '我现在没有能核实的近期记录，不能确认刚才做了什么。';
const idle = 15 * 60_000;

function address(ctx: Context, { event, impulse, personaContext }: Address) {
  const { scopeKey } = impulse;
  if (!event.messageId || event.messageId !== impulse.messageId || event.senderId !== impulse.senderId || !event.senderId
    || event.senderId === 'unknown' || event.senderId === event.botUid || event.platform !== impulse.adapterId
    || !/^(?:onebot|telegram)(?:-[a-z][a-z0-9_]{0,23})?$/u.test(event.platform)
    || event.synthetic || event.humanInput || event.callerId || event.forwarded || event.forwardIds?.length || event.mentionsAll
    || event.skipMemory || impulse.skipMemory || impulse.meta?.origin !== 'inbound' || impulse.meta.sessionOnly
    || event.threadId !== impulse.meta.threadId || scopeKey !== scopeKeyOf({ ...event, scopeKey: undefined })
    || scopeKeyOf(event) !== scopeKey || event.chatType !== impulse.chatType) return;
  if (event.chatType === 'group' ? !groupAddress(event, scopeKey) : event.groupId || event.threadId
    || scopeKey !== `${impulse.network}:private:${event.senderId}`
    || (event.sessionId !== `private:${event.senderId}` && event.sessionId !== scopeKey)) return;
  const adapter = ctx.platform.listAdapters().find(a => a.id === event.platform && a.network === impulse.network);
  if (!adapter || (adapter.selfId && event.botUid && adapter.selfId !== event.botUid)) return;
  return JSON.stringify([scopeKey, event.platform, adapter.selfId ?? event.botUid, event.senderId, event.threadId,
    personaContext.memoryMode, personaContext.personaId]);
}

function report(event: UnifiedMessageEvent, outcome?: EffectOutcome, content?: OutboundMessage): Report {
  if (!outcome) return 'noReply';
  if (outcome.error === 'effect_delivery_unknown' || outcome.receipt?.deliveryUnknown) return 'unknown';
  if (!outcome.ok || !outcome.receipt?.ok) return 'failed';
  if (outcome.receipt.degraded.includes('richSegments')) return 'text';
  if (content?.images?.length) return isTurnMeme(event, content.images) ? 'meme' : 'image';
  if (content?.records?.length) return 'voice';
  if (content?.files?.length) return 'file';
  return 'text';
}

/** A bounded, volatile receipt pointer per author. No transcript, title, arguments,
 * filenames, platform diagnostics or model-generated claims enter this projection. */
export function createTurnAwareness(ctx: Context, db: Database, now: () => number) {
  const entries = new Map<string, Entry>();
  const clear = (input: Address) => {
    try { const key = address(ctx, input); if (key) entries.delete(key); } catch { /* optional */ }
  };
  function remember(input: Address & { outcome?: EffectOutcome; content?: OutboundMessage; mode?: 'react' | 'meme' | 'silent' | 'generation';
    control?: Action; sourceId?: string }) {
    try {
      const key = address(ctx, input);
      if (!key) return;
      entries.delete(key);
      const { event, impulse, outcome, mode, control } = input;
      if (ctx.cognitive.longTermMode !== 'full' || (!input.sourceId && !control)) return;
      const consent = memoryConsentSnapshot(db, impulse.scopeKey);
      if (consent.restricted(impulse.text) || (control && consent.topics.length)) return;
      const at = now();
      const actions = control ? [control] : reminderReceipts(event).slice(-3).map(({ kind, status }) => ({ kind, status }));
      const sent = report(event, outcome, outcome?.effect.type === 'reply.send' ? outcome.effect.content : input.content);
      const state = mode === 'meme' ? (sent === 'image' ? 'meme' : sent) : mode ?? sent;
      if (entries.size >= 1024) entries.delete(entries.keys().next().value!);
      entries.set(key, { at, revision: consent.revision, messageId: event.messageId!, sourceId: input.sourceId,
        replyId: outcome?.ok && outcome.effect.type === 'reply.send' ? outcome.atomIds[0] : undefined, report: state, actions });
    } catch { /* Never retry a send to repair optional context. */ }
  }
  function answer(input: Address, decision: Decision) {
    try {
      const key = address(ctx, input);
      const { impulse, event, personaContext } = input;
      const scope = impulse.scopeKey;
      if (!key || event.quoted || event.replyToId || event.isReplyToBot || event.observeOnly || event.files?.length
        || event.audios?.length || event.images?.length || impulse.enrichedText || (event.chatType === 'group' && !event.isAtBot)) return missing;
      const at = now();
      const taskId = task.exec(impulse.text.trim())?.[1];
      if (taskId) {
        if (event.chatType !== 'private' || personaContext.memoryMode !== 'shared'
          || (decision.allowedTools && !decision.allowedTools.includes('dispatch_background_task'))) return missing;
        return verifiedTaskProgress(db, { scopeKey: scope, senderId: event.senderId, personaId: personaContext.personaId, now: at, taskId })
          ?? '当前无法核实这项后台任务。请在原会话使用 /bg-tasks 查看。';
      }
      const entry = entries.get(key);
      if (!entry || ctx.cognitive.longTermMode !== 'full') return missing;
      if (at < entry.at || at - entry.at >= idle) { entries.delete(key); return missing; }
      const consent = memoryConsentSnapshot(db, scope);
      if (entry.revision !== consent.revision || consent.restricted(event.text)) return missing;
      const viewer = viewerOf(event, at);
      if (event.chatType === 'group' && excludedSpeakers(db, scope).includes(event.senderId)) return missing;
      const boundary = readBoundary(db, impulse, personaContext);
      if (entry.sourceId) {
        const wall = ctx.cognitive.privacy.clause(viewer, 'a', { personaContext });
        const rows = db.prepare<unknown[], { seq: number; body: string }>(`SELECT a.seq, ${memoryConsentText('a')} AS body FROM atoms a
          WHERE a.scope_key=? AND a.visibility=? AND a.persona_id IS ? AND a.adapter_id=? AND a.kind='utterance'
            AND a.is_active=1 AND (${wall.sql}) AND ${learnableAtomSql('a')} AND ${eligibleReviewEvidenceSql('a')}
            AND ${outsideLearningHoldSql(db)} AND json_extract(a.meta,'$.impulseId')=? AND (
              (a.id=? AND a.author_id=? AND a.message_id=? AND json_extract(a.meta,'$.threadId') IS ? AND json_extract(a.meta,'$.origin')='inbound')
              OR (a.id=? AND a.author_id IS NULL AND json_extract(a.meta,'$.source')='reply.send' AND EXISTS (
                SELECT 1 FROM effect_outbox o WHERE o.scope_key=a.scope_key AND o.atom_id=a.id
                AND o.status='delivered' AND o.idempotency_key=json_extract(a.meta,'$.idempotencyKey'))))`)
          .all(scope, visibilityOfChat(event.chatType), personaContext.memoryMode === 'persona' ? personaContext.personaId : null,
            event.platform, ...wall.params, entry.sourceId, entry.sourceId, event.senderId, entry.messageId, event.threadId ?? null, entry.replyId ?? null);
        if (rows.length !== (entry.replyId ? 2 : 1) || rows.some(row => consent.restricted(row.body)
          || (boundary && (row.seq <= boundary.floorSeq || boundary.excludedSeqs.includes(row.seq))))) return missing;
      } else if (boundary || consent.topics.length) return missing;
      const lines: string[] = [];
      for (const action of entry.actions) {
        if (!reminderAllowed(ctx, event, decision, action.kind)) return missing;
        const label = reminderNames.get(action.kind)!;
        lines.push(action.status === 'confirmed' ? `当时已确认${label}。` : action.status === 'rejected'
          ? `${label}的请求被拒绝了。` : `${label}的结果无法确认，请先查看我的提醒，不要重复提交。`);
      }
      lines.push(summary[entry.report]);
      const text = lines.join('');
      return consent.restricted(text) ? missing : text;
    } catch { return missing; }
  }
  return { remember, answer, clear, close: () => entries.clear(), invalidate(notice: SourceInvalidation) {
    for (const [key, entry] of entries) {
      if (entry.messageId !== notice.messageId) continue;
      const [scope, adapter, , sender, thread] = JSON.parse(key) as (string | null)[];
      if (scope === notice.scopeKey && adapter === notice.platform && sender === notice.senderId && thread === (notice.threadId ?? null)) entries.delete(key);
    }
  } };
}
