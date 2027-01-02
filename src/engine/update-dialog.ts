import { createHash, randomBytes } from 'node:crypto';
import type { Context, Decision, UnifiedMessageEvent } from '../contracts.ts';
import { versionChannel, type UpdateStatus, type UpdateTarget } from '../shared/update.ts';
import { containsLinkCode } from '../shared/linked-code.ts';
import { evaluateGovernanceGate } from './nodes/governance-gate.ts';
import type { PipelineRuntimeConfig } from './reply-format.ts';
import { impulseFromEvent, networkOfPlatform, scopeKeyOf } from './scope.ts';
import { runToolGuard, runToolPostHooks, runToolPreHooks } from './tool-interception.ts';
import type { RegisteredToolEntry, ToolRegistry } from './tool-registry.ts';
import { matchCommandPrefix } from './wake-prefix.ts';

type Request = { action: 'status' | 'check' | 'prepare' | 'preview' | 'defer' | 'reject' }
  | { action: 'apply'; code: string };
const refused = '更新请求未受理。请在管理员本人私聊中重新查看更新状态。';
const failed = '无法确认更新结果，请稍后查询更新状态，不要重复提交。';
const lifetime = 3 * 60_000;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

// A distinct, non-pairing token under the existing secret marker. This also protects
// delayed OneBot quote/forward expansion in TurnRunner, beyond the control ingress.
function containsUpdateCode(text?: string) {
  return text && containsLinkCode(text) && /KS-?L4-U-/iu.test(text.normalize('NFKC').replace(/[\s\p{Cf}]/gu, ''));
}

export function updateRequest(text: string, config: Pick<PipelineRuntimeConfig, 'wakePrefixes' | 'privateWakePrefixRequired'>,
  quoted?: string, enriched?: string): Request | undefined {
  if (containsUpdateCode(quoted) || containsUpdateCode(enriched)) return { action: 'reject' };
  const line = text.trim();
  const prefix = matchCommandPrefix(line, config.wakePrefixes);
  const command = prefix && /^update(?:[ \t]+(.*))?$/u.exec(prefix.rest);
  const body = command ? command[1] ?? '' : line;
  if (command || (!config.privateWakePrefixRequired && !prefix)) {
    if (command && !body) return { action: 'status' };
    if (body === '检查更新' || (command && body === 'check')) return { action: 'check' };
    if (body === '准备更新' || (command && body === 'prepare')) return { action: 'prepare' };
    if (body === '空闲时更新' || (command && body === 'apply')) return { action: 'preview' };
    if (body === '稍后提醒更新' || (command && ['defer', '稍后提醒'].includes(body))) return { action: 'defer' };
    const confirm = /^(确认更新|confirm) (KS-L4-U-[A-F0-9]{24})$/u.exec(body);
    if (confirm && (command || confirm[1] === '确认更新')) return { action: 'apply', code: confirm[2]! };
  }
  if (command || /^(?:\/update|确认更新)(?:\s|$)|^(?:检查更新|准备更新|空闲时更新|稍后提醒更新)$/u.test(line)
    || containsUpdateCode(line)) return { action: 'reject' };
}

const numeric = /^[1-9]\d{0,19}$/u;
function owner(ctx: Context, event: UnifiedMessageEvent): string | undefined {
  const { platform, senderId, botUid, messageId, sessionId } = event;
  if (!/^(?:onebot|telegram)(?:-[a-z][a-z0-9_]{0,23})?$/u.test(platform) || event.chatType !== 'private'
    || event.groupId !== undefined || event.threadId !== undefined || event.synthetic || event.humanInput || event.skipMemory
    || event.observeOnly || event.mentionsAll || event.callerId !== undefined || event.onScheduledContext || event.onProgress
    || event.forwarded || event.forwardIds?.length || event.quoted || event.replyToId !== undefined || event.isReplyToBot
    || event.images?.length || event.files?.length || event.audios?.length || 'enrichedText' in event
    || typeof botUid !== 'string' || !numeric.test(botUid) || typeof senderId !== 'string' || !numeric.test(senderId)
    || senderId === botUid || typeof messageId !== 'string') return;
  const network = networkOfPlatform(platform);
  const scope = `${network}:private:${senderId}`;
  if (scopeKeyOf(event) !== scope || sessionId !== (platform === 'onebot' ? `private:${senderId}` : scope)) return;
  const adapter = ctx.get('platform')?.listAdapters().find(item => item.id === platform && item.network === network);
  if (!adapter || (adapter.selfId && adapter.selfId !== botUid)) return;
  if (platform.startsWith('telegram')) {
    // The adapter sets botUid only for unedited, original human text. It never retains raw Telegram data.
    if (adapter.selfId !== botUid || event.raw !== undefined || event.segments !== undefined || event.scopeKey !== scope
      || !event.isAtBot || !numeric.test(messageId)) return;
  } else {
    const gate = ctx.bail('platform/delivery-gate', platform);
    const raw = event.raw as Record<string, unknown> | undefined;
    const sender = raw?.sender as Record<string, unknown> | undefined;
    const segment = event.segments?.[0];
    const body = raw?.message ?? raw?.raw_message;
    const plain = Array.isArray(body) ? body.length === 1 && body[0]?.type === 'text' && body[0].data?.text : body;
    if (!gate?.ready || gate.signal.aborted || gate.accountId !== botUid || !/^-?[1-9]\d{0,19}$/u.test(messageId)
      || raw?.post_type !== 'message' || raw.message_type !== 'private' || raw.sub_type !== 'friend'
      || raw.group_id !== undefined || String(raw.user_id) !== senderId || String(raw.self_id) !== botUid
      || String(raw.message_id) !== messageId || (sender?.user_id !== undefined && String(sender.user_id) !== senderId)
      || sender?.is_bot || raw.is_bot || event.segments?.length !== 1 || segment?.type !== 'text'
      || typeof plain !== 'string' || plain !== segment.data.text || plain.trim() !== event.text.trim()) return;
  }
  return JSON.stringify([platform, botUid, senderId, sessionId]);
}

// Policy projection only: no registration, invocation, slash alias or model schema.
const control: RegisteredToolEntry = {
  id: 0, plugin: 'maintenance-runtime', exposedName: 'update',
  spec: { name: 'update', description: '管理员私聊更新', parameters: { type: 'object', properties: {} },
    slashOnly: true, adminOnly: true, scope: 'private', execute: async () => refused },
};

function admitted(ctx: Context, event: UnifiedMessageEvent, config: PipelineRuntimeConfig) {
  const governance = ctx.get('governance');
  if (!governance) return;
  const { sessionId, senderId } = event;
  const impulse = impulseFromEvent(event);
  const rule = governance.getRule(sessionId, 'private');
  if (rule && (!rule.enabled || rule.mode !== 'allow' || rule.disabledPlugins?.includes(control.plugin))) return;
  const state = governance.counters({ sessionId, senderId, scopeKey: impulse.scopeKey, now: impulse.receivedAt });
  if (![state.sentThisMinute, state.privateMessagesToday].every(n => Number.isSafeInteger(n) && n >= 0)) return;
  const daily = governance.strangerPrivateDailyLimit;
  const gate = evaluateGovernanceGate({ impulse, state, config: {
    wakePrefixes: config.wakePrefixes, wakeMode: rule?.wakeMode, rateLimitPerMin: rule?.rateLimitPerMin,
    strangerPrivateDailyLimit: daily > 0 ? daily : undefined,
  } });
  return gate.route === 'allow' ? governance : undefined;
}

const phases: Record<UpdateStatus['phase'], string> = {
  idle: '尚未检查', checking: '正在检查', current: '已是最新版本', available: '发现更新', preparing: '正在准备',
  ready: '已准备好', waiting: '等待宿主处理', applying: '正在切换', verified: '已通过验证', blocked: '暂不可更新',
  failed: '更新失败', 'rolled-back': '已回退',
};
function targetOf(status: UpdateStatus) {
  const t = status.target;
  const channel = typeof t?.version === 'string' && versionChannel(t.version);
  if (t && channel && (channel === t.channel || t.channel === 'dev')
    && (t.channel === status.channel || (status.channel === 'beta' && t.channel === 'stable'))
    && typeof t.id === 'string' && /^[a-f0-9]{64}$/u.test(t.id) && typeof t.revision === 'string' && /^[a-f0-9]{40}$/u.test(t.revision)) return t;
}
function summary(status: UpdateStatus) {
  const v = status.current.version;
  const current = typeof v === 'string' && versionChannel(v) ? v : '未知';
  const target = targetOf(status);
  const phase = Object.hasOwn(phases, status.phase) ? phases[status.phase] : '状态未知';
  return `当前版本：${current}。${phase}。${target ? `目标：${target.version}（摘要 ${target.id.slice(0, 12)}）。` : ''}`;
}
function binding(status: UpdateStatus, t: UpdateTarget) {
  return JSON.stringify(['apply', status.current.version, status.current.revision, status.channel, t.channel, t.version, t.revision, t.id]);
}
interface Pending {
  hash: string;
  binding: string;
  service: Context['updates'];
  since: number;
  deadline: number;
  source: string;
  delivered: boolean;
}
interface Answer { message: string; draft?: Pending }

/** Per-pipeline, local-only, bounded state. Neither a model tool nor a delivery subscription. */
export function createUpdateDialog(ctx: Context, registry: ToolRegistry) {
  const pending = new Map<string, Pending>();
  const reminders = new Map<string, { revision: string; at: number }>();
  ctx.effect(() => () => { pending.clear(); reminders.clear(); });

  async function perform(updates: Context['updates'], key: string, request: Request, source: string, prefix: string): Promise<Answer> {
    const { action } = request;
    const now = Date.now();
    for (const [id, item] of pending) {
      if (now < item.since || now - item.since >= lifetime || performance.now() >= item.deadline) pending.delete(id);
    }
    // Claim before reading the service or yielding: even a failed/uncertain submission consumes this attempt.
    const previous = pending.get(key);
    if (action === 'preview' || action === 'apply' || action === 'defer') pending.delete(key);
    const status = action === 'check' ? await updates.act({ action: 'check' }) : updates.status();
    const target = targetOf(status);
    if (action === 'status' || action === 'check') {
      const reminder = reminders.get(key);
      const due = reminder && reminder.at <= now && reminder.revision === target?.revision
        && (status.snoozedUntil ?? 0) <= now && (status.phase === 'available' || status.phase === 'ready');
      if (due || (target && reminder?.revision !== target.revision)) reminders.delete(key);
      const help = ['检查更新', '准备更新', '空闲时更新', '稍后提醒更新'].map(word => prefix + word).join('、');
      return { message: (due ? '你上次推迟的更新仍可用。' : '') + summary(status)
        + `\n可发送：${help}（全局静默 24 小时，与网页同步）。` };
    }
    if (!target) return { message: refused };
    if (action === 'prepare' && status.canPrepare === true && status.phase === 'available' && status.hostManaged === true) {
      const result = await updates.act({ action: 'prepare', targetId: target.id });
      return { message: result.phase === 'preparing' ? '已提交准备请求，尚未切换版本。' : summary(result) };
    }
    if (action === 'defer' && (status.phase === 'available' || status.phase === 'ready')) {
      const result = await updates.act({ action: 'defer', targetId: target.id });
      if (result.snoozedUntil && result.snoozedUntil > now && targetOf(result)?.id === target.id) {
        if (reminders.size >= 256) reminders.delete(reminders.keys().next().value!);
        reminders.set(key, { revision: target.revision, at: result.snoozedUntil });
        return { message: '此版本的全局提醒已推迟，与网页同步。到期后在这里查询更新时提醒一次，不会取消已提交的请求。' };
      }
    }
    if (status.canApply !== true || status.hostManaged !== true || status.phase !== 'ready'
      || status.compatibility !== 'compatible' || target.channel === 'dev') return { message: refused };
    const identity = binding(status, target);
    if (action === 'preview' && pending.size < 256) {
      const code = `KS-L4-U-${randomBytes(12).toString('hex').toUpperCase()}`;
      const draft = { hash: digest(code), binding: identity, service: updates, since: now,
        deadline: performance.now() + lifetime, source, delivered: false };
      pending.set(key, draft);
      return { draft, message: `${summary(status)}\n仅提交空闲时更新请求，由宿主决定何时切换。3 分钟内单独发送「${prefix}确认更新 ${code}」。不要引用或转发。` };
    }
    if (request.action === 'apply' && previous?.delivered && previous.hash === digest(request.code)
      && previous.binding === identity && previous.service === updates && previous.source !== source) {
      const result = await updates.act({ action: 'apply', targetId: target.id });
      return { message: result.phase === 'waiting' ? '已提交空闲时更新请求，等待宿主处理。' : summary(result) };
    }
    return { message: refused };
  }

  return async (event: UnifiedMessageEvent, request: Request, signal?: AbortSignal) => {
    const { action } = request;
    if (action === 'reject') return;
    const original = event.text;
    try {
      const key = owner(ctx, event);
      if (!key) return;
      const pipeline = ctx.pipeline;
      const config = pipeline.getConfig?.();
      if (!config) return;
      // No confirmation token in plugin events, errors, progress or policy arguments.
      const text = request.action === 'apply' ? original.replace(request.code, '[确认码]') : original;
      const safe = { ...event, text, segments: undefined, raw: event.raw ? { sub_type: 'friend' } : undefined };
      const governance = admitted(ctx, safe, config);
      if (!governance || await pipeline.runGuards(safe) !== undefined || signal?.aborted) return;
      const decision: Decision = { decidedBy: {} };
      if (await pipeline.runTurnRules({ event: safe, decision, contextSlots: {}, tools: [], history: [], signal }, signal)
        || decision.abort || (decision.allowedTools && !decision.allowedTools.includes(control.exposedName))) return;
      const authorized = () => {
        const view = registry.resolveView(control);
        return !signal?.aborted && ctx.get('pipeline') === pipeline && ctx.get('governance') === governance
          && view.enabled && view.scope !== 'group' && safe.text === text && event.text === original && owner(ctx, event) === key
          && safe.senderId === event.senderId && safe.sessionId === event.sessionId && safe.platform === event.platform
          && safe.chatType === 'private' && !safe.synthetic && safe.botUid === event.botUid
          && governance.permitsPendingAction?.(event, control.plugin) === true && ctx.get('auth')?.isAdmin(event) === true;
      };
      const args = Object.freeze({ action });
      const timeout = config.hookTimeoutMs;
      if (!authorized() || await runToolPreHooks(ctx, timeout, control, args, safe, signal)
        || runToolGuard(ctx, timeout, { toolName: control.exposedName, plugin: control.plugin, args, event: safe, signal })
        || !authorized()) return;
      const updates = ctx.get('updates');
      const prefix = matchCommandPrefix(original, config.wakePrefixes)?.prefix;
      const { message, draft }: Answer = updates
        ? await perform(updates, key, request, event.messageId!, prefix ? `${prefix}update ` : '').catch(() => ({ message: failed }))
        : { message: refused };
      try {
        if (await runToolPostHooks(ctx, timeout, control, args, draft ? '待本人确认空闲时更新' : message, safe, signal)
          || !authorized() || ctx.get('updates') !== updates || (draft && pending.get(key) !== draft)) return;
        await event.reply({ text: message, quote: false });
        if (draft && authorized() && ctx.get('updates') === updates) draft.delivered = true;
      } finally {
        if (draft && !draft.delivered && pending.get(key) === draft) pending.delete(key);
      }
    } catch {
      // Never log a provider error, transport payload or confirmation. A failed reply is not retried.
      signal?.throwIfAborted();
    }
  };
}
