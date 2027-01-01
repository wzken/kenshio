import type { Database } from 'better-sqlite3';
import type { PersonaContext, UnifiedImpulse, UnifiedMessageEvent } from '../contracts.ts';
import { applyBoundary, type BoundaryAction } from '../ledger/conversation-boundary.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import { networkOfPlatform, scopeKeyOf } from './scope.ts';

export { installConversationBoundary, readBoundary, recordCheckpoint } from '../ledger/conversation-boundary.ts';

const numerals = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

function request(text: string): BoundaryAction | undefined {
  const line = text.trim();
  if (line === '/新话题' || line === '/重置') return { kind: 'reset' };
  if (line === '/恢复上下文') return { kind: 'restore' };
  if (line === '/上下文状态') return { kind: 'status' };
  const command = /^\/回退(?:[ \t]+([1-9]|10))?$/u.exec(line);
  if (command) return { kind: 'back', count: Number(command[1] ?? 1) };
  const body = line.replace(/^请(?:你)?/u, '').replace(/[。！!]$/u, '');
  if (/^(?:换(?:一?个)?话题|开始新话题|开启新话题|重置上下文)$/u.test(body)) return { kind: 'reset' };
  if (body === '恢复上下文') return { kind: 'restore' };
  if (body === '上下文状态' || body === '查看上下文状态') return { kind: 'status' };
  const back = /^回退(?:上|最近)?([1-9]|10|[一二三四五六七八九十两])轮$/u.exec(body);
  if (back) return { kind: 'back', count: Number(back[1]) || numerals.indexOf(back[1].replace('两', '二')) + 1 };
}

export function isBoundaryRequest(text: string): boolean {
  return request(text) !== undefined || /^\/回退[ \t]+[-+]?\d+$/u.test(text.trim());
}

interface BoundaryInput {
  db: Database;
  event: UnifiedMessageEvent;
  impulse: UnifiedImpulse;
  personaContext: PersonaContext;
  signal: AbortSignal;
  onReset?(): void;
}

/** 重新构造原平台地址，不授予转发人、昵称、群角色或覆写的认知域任何控制权。 */
function direct({ event, impulse, signal }: BoundaryInput): boolean {
  const scope = parseScopeKey(impulse.scopeKey);
  if (!scope || signal.aborted || !event.platform || event.platform !== impulse.adapterId
    || scope.network !== impulse.network || networkOfPlatform(event.platform) !== scope.network
    || scope.chatType !== impulse.chatType || scope.chatType !== event.chatType || scope.targetId === 'unknown'
    || (event.scopeKey !== undefined && event.scopeKey !== impulse.scopeKey)
    || scopeKeyOf({ ...event, scopeKey: undefined }) !== impulse.scopeKey
    || (event.sessionId !== `${scope.chatType}:${scope.targetId}` && event.sessionId !== impulse.scopeKey)
    || event.senderId !== impulse.senderId || event.senderId === event.botUid || event.text !== impulse.text
    || impulse.kind !== 'message' || impulse.meta?.origin !== 'inbound' || impulse.meta.threadId !== event.threadId
    || event.skipMemory || impulse.skipMemory || event.observeOnly || impulse.observeOnly || event.callerId || event.onScheduledContext
    || event.forwarded || event.forwardIds?.length || event.mentionsAll || impulse.mentionsAll || event.quoted || impulse.quoted
    || event.isReplyToBot || impulse.isReplyToBot || event.replyToId || impulse.meta.replyToMessageId || impulse.enrichedText
    || event.images?.length || impulse.images?.length || event.audios?.length || event.files?.length
    || event.segments?.some(part => part.type !== 'text' && !(scope.chatType === 'group' && part.type === 'at'
      && !!event.botUid && String(part.data.qq) === event.botUid))) return false;
  if (scope.chatType === 'private' && (event.groupId || event.threadId)) return false;
  if (event.platform === 'webchat') {
    return scope.chatType === 'private' && event.synthetic === true && event.humanInput === true && event.skipMemory === false
      && event.senderId === 'web-guest' && /^private:[A-Za-z0-9_.@-]{1,128}$/u.test(event.sessionId);
  }
  if (event.synthetic || event.humanInput || !/^(?:onebot|telegram)(?:-[a-z][a-z0-9_]{0,23})?$/u.test(event.platform)) return false;
  // Telegram 仅给未编辑、非引用、非转发的真人纯文本携带此证明。
  if (event.platform.startsWith('telegram') && !event.botUid) return false;
  if (scope.chatType === 'private') return scope.targetId === event.senderId;
  return scope.targetId === event.groupId && event.isAtBot === true && impulse.isAtBot === true
    && (!event.segments || event.segments.some(part => part.type === 'at'));
}

export function runBoundaryRequest(input: BoundaryInput): string {
  const { db, event, impulse, personaContext } = input;
  const action = request(event.text);
  if (!action) return '请单独发送 /回退 或 /回退 2，轮数只能是 1 到 10 的整数。';
  if (event.skipMemory || impulse.skipMemory) return '当前消息不保存会话记录，无法使用检查点。';
  try {
    if (!direct(input)) return '请本人在原私聊或原群直接 @我 发送一条文字，不要引用或转发。';
    const result = applyBoundary(db, impulse, personaContext, action);
    // Even when the recent window is empty there may be an unanswered draft.
    // Only direct, validated requests can withdraw it. Existing jobs are untouched.
    if (action.kind === 'reset') input.onReset?.();
    return result;
  } catch {
    return '暂时无法核实会话检查点，未确认变更。';
  }
}
