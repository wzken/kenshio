import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { Context, LlmService, PersonaContext, PipelineRequest, PipelineService, PrivacyViewer, RecallResult,
  RecallService, ScopeKey, UnifiedImpulse, WorkingMemoryAssembler } from '../contracts.ts';
import { connectionContext } from '../ledger/connection.ts';
import { readRecallPolicy } from '../ledger/recall-policy.ts';
import { LONG_MEMORY_PRESETS } from '../shared/long-memory.ts';
import { memoryConsentRevision, memoryConsentSnapshot } from '../ledger/memory-consent.ts';
import { companionPaused } from '../ledger/companion-consent.ts';
import { careInspectors } from './proactive/care.ts';
import { companionHint } from './companion-dialog.ts';
import { personalAddressHint } from './personal-memory.ts';
import { linkedDialogHint } from './linked-dialog.ts';
import { privateAffectHint } from './private-affect.ts';
import { readBoundary } from '../ledger/conversation-boundary.ts';
import type { TemporaryIntent } from './temporary-intent.ts';
import { turnContextHint } from './contracts.ts';
import { estimateTextTokens } from './token-estimate.ts';
import { wakeTextOf } from './nodes/wake-gate.ts';
import { compactConversation, socialMemoryPlan, socialRouteHint, type SocialTurn } from './social-routing.ts';
import type { TurnBatchEntry, TurnRunnerConfig, TurnRunnerOptions } from './turn-runner.ts';

const COMPACT_RECALL = LONG_MEMORY_PRESETS.find(preset => preset.id === 'compact')!;

const AUTOMATIC_RECALL_SMALL_TALK_RE = /^(?:你好(?:呀|啊)?|您好|早(?:安|上好)|晚上好|晚安|嗨|哈喽|在吗|谢谢(?:你)?|再见|拜拜|收到|好(?:的|呀|啊)?|嗯+|哦+|啊+|哈+|ok|hi|hey|hello|thanks|good (?:morning|evening|night)|lol|bye)[\s!。,.，~…]*$/iu;

function suppressAutomaticRecall(impulse: UnifiedImpulse, entries: readonly TurnBatchEntry[], botUid?: string): boolean {
  if (impulse.isReplyToBot || impulse.mentionsAll || impulse.images?.length || impulse.enrichedText) return false;
  const hasContext = entries.some(({ event, inbound }) => {
    if (event.mentionsAll || event.quoted || event.replyToId || event.forwardIds?.length || event.audios?.length
      || event.files?.length || inbound?.media.length) return true;
    const ownUid = event.botUid ?? botUid;
    return event.segments?.some((part) => {
      if (part.type === 'reply' || part.type === 'mention') return true;
      return part.type === 'at' && (!ownUid || String(part.data.qq ?? '') !== ownUid);
    });
  });
  if (hasContext) return false;
  const text = wakeTextOf(impulse, botUid).normalize('NFKC').trim();
  if (/[?@]/.test(text)) return false;
  return !text || /^[\p{P}\p{S}\p{M}\s\u200D]+$/u.test(text) || AUTOMATIC_RECALL_SMALL_TALK_RE.test(text);
}

/** 动态槽位总字符上限：默认 3000，随目标上下文窗口缩放并限制在 1000–6000。 */
function slotCharLimit(contextWindow?: number): number {
  if (!contextWindow || contextWindow <= 0) return 3000;
  return Math.max(1000, Math.min(6000, Math.round((3000 * contextWindow) / 128_000)));
}

interface CompileInput {
  ctx: Context; db: Database; pipeline: PipelineService; llm?: LlmService; workingMemory: WorkingMemoryAssembler;
  req: PipelineRequest; impulse: UnifiedImpulse; entries: readonly TurnBatchEntry[]; viewer: PrivacyViewer;
  scopeKey: ScopeKey; personaContext: PersonaContext; getRecall: () => RecallService | undefined;
  selectedRecall?: RecallService; signal: AbortSignal; log: NonNullable<TurnRunnerOptions['log']>;
  now: () => number; scheduled: boolean; botUid?: string; turnConfig: TurnRunnerConfig;
  social?: SocialTurn;
  cleanWindow?: boolean;
  recheckSocial?: () => SocialTurn | undefined;
  temporary?: TemporaryIntent;
}

/** Called only after the turn's persona, controls and permitted tool set have been resolved. */
export async function compileTurnMemory(input: CompileInput) {
  const { ctx, db, pipeline, workingMemory, req, impulse, entries, viewer, scopeKey, personaContext,
    getRecall, selectedRecall, signal, log, now, scheduled, turnConfig } = input;
  const { event } = req;
  if (signal.aborted) return;
  const { personaId } = personaContext;
  const boundary = scheduled ? undefined : readBoundary(db, impulse, personaContext);
  const consent = memoryConsentSnapshot(db, scopeKey);
  const restricted = consent.restricted(`${impulse.text}\n${impulse.enrichedText ?? ''}`);
  const social = viewer.chatType === 'group' && viewer.scopeKey === scopeKey && event.chatType === 'group'
    && !scheduled && (!event.synthetic || event.humanInput) ? input.social : undefined;
  const enriched = !!(impulse.enrichedText || impulse.quoted);
  const plan = social && socialMemoryPlan(event, social, enriched);
  // An Agent wake has an explicit task, not a human query. Keep its authorized
  // context slots and tools; never use the task text as an implicit lookup.
  const skipAutomaticRecall = scheduled || !!input.cleanWindow || restricted || plan?.skipRecall === true
    || suppressAutomaticRecall(impulse, entries, input.botUid);
  const recall = getRecall();
  let recalled: RecallResult | undefined;
  let matchingPersonaSelfMemories: import('../ledger/contracts.ts').WorkingMemoryInput['matchingPersonaSelfMemories'];
  if (!skipAutomaticRecall && recall) {
    try {
      const embedding = await recall.queryEmbedding?.(impulse.text, signal, turnConfig.recallEmbedTimeoutMs);
      if (signal.aborted) return;
      if (getRecall() === recall) {
        const saved = personaContext.memoryMode === 'shared' ? readRecallPolicy(db, scopeKey) : undefined;
        const compact = saved?.revision === 0 && entries.length === 1 && viewer.scopeKey === scopeKey
          && entries[0]?.platformScopeKey === scopeKey && !impulse.skipMemory && event.text === impulse.text
          && (plan?.compactRecall ?? compactConversation(event, enriched));
        const { limit, charBudget } = compact
          ? COMPACT_RECALL : saved ?? LONG_MEMORY_PRESETS[0];
        const query = {
          scopeKey, viewer, personaContext, text: impulse.text, limit, charBudget,
          automatic: { inboundAtomIds: [...entries.map((entry) => entry.impulse.id), impulse.id], ...(boundary ? { boundary } : {}),
            ...(event.platform.startsWith('telegram') ? { nativeThread: event.threadId ?? null } : {}) },
          ...(embedding ? { embedding } : {}),
        };
        const result = await (recall.recallAsync?.(query, signal) ?? recall.recall(query));
        if (getRecall() === recall) {
          matchingPersonaSelfMemories = recall.recallPersonaSelf?.(personaId, query);
          recalled = result;
        }
      }
    } catch (error) {
      if ((error as { code?: string } | null)?.code === 'CONTENT_FILTER') throw error;
      if (!signal.aborted) log.warn('长期召回不可用，仅保留当前会话上下文', error);
    }
  }
  if (signal.aborted) return;
  // A topic can be revoked by another authenticated session while encoding the question.
  if (memoryConsentRevision(db, scopeKey) !== consent.revision) throw new Error('会话记忆权限已改变，请重试');
  if (selectedRecall !== getRecall()) {
    // A provider was removed while preparing this turn. Only narrow the
    // preselected set; never grant extra tools after the context hooks.
    const available = new Set(pipeline.listTools().map(tool => tool.name));
    req.tools = req.tools.filter(tool => available.has(tool.name));
  }
  let modelContextWindow: number | undefined;
  let nativeTools = true;
  if (input.llm) {
    try {
      const info = input.llm.resolveModelInfo('chat', req.decision.model?.uid);
      modelContextWindow = info.contextWindow;
      nativeTools = info.capabilities.tools;
    } catch {
      // 模型尚未配置时仍允许完成编译；容量回落到默认值。
    }
  }
  const slotLimit = slotCharLimit(modelContextWindow);
  let slotText = Object.entries(req.contextSlots)
    .map(([key, value]) => {
      const text = String(value);
      const bounded = text.length > slotLimit ? `${text.slice(0, slotLimit)}…` : text;
      return `### ${key}\n${bounded}`;
    })
    .join('\n\n');
  if (slotText.length > slotLimit) slotText = `${slotText.slice(0, slotLimit)}…`;
  const autoMemory = [recalled?.text ?? '', slotText].filter(part => part.trim() && !consent.restricted(part)).join('\n\n');
  const hints: string[] = [];
  let linkedStillAllowed: (() => boolean) | undefined;
  if (input.temporary?.brief) hints.push('对方希望简短回答。直接给重点，任务必要信息仍须保留。');
  if (input.temporary?.skipMeme || input.temporary?.skipVoice) hints.push('尊重对方刚才的要求，不用已暂停的表情或语音。');
  const finalSocial = social && (input.recheckSocial ? input.recheckSocial() : social);
  const focus = finalSocial && socialMemoryPlan(event, finalSocial, enriched);
  if (plan) {
    hints.push(socialRouteHint(plan.route));
    const hint = plan.route !== 'task' && !impulse.skipMemory && finalSocial?.hint?.trim();
    if (hint && !restricted && !consent.restricted(hint)) hints.push(hint.slice(0, 512));
  }
  if (!input.cleanWindow && !restricted && !scheduled && !impulse.skipMemory && viewer.chatType === 'private'
    && entries.length === 1 && entries[0]?.platformScopeKey === scopeKey && viewer.scopeKey === scopeKey) {
    const personal = { db, cognitive: ctx.cognitive, event, impulse, personaContext, signal, now: now() };
    const affect = privateAffectHint(personal);
    if (affect) hints.push(affect);
    const linked = linkedDialogHint(personal);
    if (linked && !consent.restricted(linked)) {
      hints.push(linked.slice(0, 256));
      linkedStillAllowed = () => linkedDialogHint({ ...personal, now: now() }) === linked;
    }
  }
  if (recall && getRecall() === recall && !skipAutomaticRecall && !impulse.skipMemory && !scheduled
    && viewer.chatType === 'private' && viewer.scopeKey === scopeKey && personaContext.memoryMode === 'shared'
    && entries.every(({ impulse: item, event: source, platformScopeKey: origin }) => origin === scopeKey && !item.skipMemory
      && (!source.synthetic || source.humanInput === true) && source.chatType !== 'group'
      && (viewer.network === 'web' || `${viewer.network}:private:${source.senderId}` === scopeKey))) {
    try {
      const address = entries.length === 1 && personalAddressHint({ db, cognitive: ctx.cognitive, event, impulse, personaContext, signal, now: now() });
      if (address) hints.push(address);
      const hint = !boundary && connectionContext(db, scopeKey, now());
      if (hint && !consent.restricted(hint)) hints.push(hint.slice(0, 512));
      const invitation = companionHint(impulse.text);
      if (invitation && ctx.cognitive.longTermMode === 'full' && !companionPaused(db, scopeKey)) {
        const care = careInspectors.get(db)?.(scopeKey, now());
        if (care?.managed && care.policy.enabled && care.proactive && care.allowed && care.followUp && care.timezone) {
          hints.push(invitation);
        }
      }
    } catch {
      // No optional relationship context if the recorded consent or evidence cannot be verified.
      log.warn('本轮未能核实私聊经历授权，已跳过相关上下文');
    }
  }
  const selectedTools = new Set(req.tools.map(tool => tool.name));
  for (const contribute of scheduled ? [] : ctx.events.dispatch('serial', [turnContextHint])) {
    try {
      const hint = contribute({ scopeKey, viewer, selectedTools });
      if (typeof hint === 'string' && hint.trim() && !consent.restricted(hint)) hints.push(hint.slice(0, 512));
    } catch {
      // An optional capability cannot block a normal turn.
    }
  }
  const frame = workingMemory.assemble({
    personaId,
    personaContext,
    tools: req.tools.filter((tool) => tool.resident === true),
    scopeKey,
    viewer,
    ...(boundary ? { boundary } : {}),
    current: {
      text: impulse.text,
      receivedAt: impulse.receivedAt,
      ...(impulse.messageId ? { messageId: impulse.messageId } : {}),
      ...(impulse.senderId ? { senderId: impulse.senderId } : {}),
      ...(impulse.senderName ? { senderName: impulse.senderName } : {}),
      atomId: impulse.id,
      // No preceding utterance (including its elapsed time) for a synthetic wake.
      ...(scheduled ? { seq: 0 } : {}),
      ...(impulse.enrichedText ? { enrichedText: impulse.enrichedText } : {}),
      ...(impulse.quoted ? { quoted: impulse.quoted } : {}),
      ...(event.chatType === 'group' ? { groupId: event.groupId, groupName: event.groupName } : {}),
    },
    autoMemory: input.cleanWindow ? '' : autoMemory,
    skipAutomaticRecall,
    ...(event.platform.startsWith('telegram') ? { recentFocus: { threadId: event.threadId, groupReview: true } } : {}),
    ...focus?.window,
    ...(scheduled || input.cleanWindow || (plan && !focus) ? { recentCharBudget: 0 } : {}),
    ...(scheduled ? { coreBlockLimit: 0 } : {}),
    matchingPersonaSelfMemories,
    nativeTools,
    ...(hints.length && !input.cleanWindow ? { capabilityHints: hints } : {}),
    ...(turnConfig.segment4 ? { segment4: turnConfig.segment4 } : {}),
  });
  const cacheToolSchemas = req.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
  const cachePrefixHash = createHash('sha256')
    .update(frame.segment1.text)
    .update(JSON.stringify(cacheToolSchemas))
    .digest('hex')
    .slice(0, 16);
  const segmentTokens = frame.segments.map((segment) => ({
    index: segment.index,
    name: segment.name,
    chars: segment.chars,
    tokens: estimateTextTokens(segment.text),
  }));
  return { frame, recalled, recall, modelContextWindow, cachePrefixHash, segmentTokens, restricted, linkedStillAllowed };
}
