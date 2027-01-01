import { randomBytes } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { normalizeProactiveConfig, type Context, type ProactiveConfig, type ScopeKey, type UnifiedImpulse, type UnifiedMessageEvent } from '../contracts.ts';
import { createProactiveConfigStore } from '../ledger/proactive-config.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import { groupLimitSummary, newGroupDefaults } from '../shared/group-defaults.ts';
import type { Participation } from '../shared/social.ts';
import { proactiveVersion } from './proactive/config.ts';
import { boundOrDefaultPersona, DEFAULT_PERSONA_NAME } from './persona-resolve.ts';
import { networkOfPlatform, scopeKeyOf } from './scope.ts';

// Explicit opt-outs survive restarts. Do not keep group text, display names, scores or confirmation codes here.
const ddl = `CREATE TABLE social_member_boundaries (
  scope_key TEXT NOT NULL CHECK(length(scope_key) BETWEEN 1 AND 512),
  user_id TEXT NOT NULL CHECK(length(user_id) BETWEEN 1 AND 128),
  blocked_at INTEGER NOT NULL CHECK(typeof(blocked_at)='integer' AND blocked_at BETWEEN 0 AND 8640000000000000),
  PRIMARY KEY(scope_key, user_id)
)`;
const uid = /^[A-Za-z0-9_.@-]{1,128}$/u;
const validTime = (time: number) => Number.isSafeInteger(time) && time >= 0 && time <= 8.64e15;
const validScope = (key: ScopeKey) => {
  const scope = parseScopeKey(key);
  return scope?.chatType === 'group' && scope.network !== 'persona' && key.length <= 512;
};
const stale = '确认已失效或设置有变化。请在原群重新提出。';
const denied = '请由本人在原群直接 @我 发送一条文字，不要引用或转发。';
const adminOnly = '只有 Bot 管理员可以查看或调整本群相处方式。你可以说「不要主动跟我互动」。';
const labels = { called: '叫我再说', natural: '按人格自然参与', lively: '积极参与' } as const;
const label = (mode?: Participation) => mode ? labels[mode] : '原有定时策略';
const ttl = 120_000;
const limit = 512;

type Action = { kind: 'mode'; version: string; next?: Participation } | { kind: 'resume'; blockedAt: number };
interface Pending { action: Action; code: string; at: number; timer: ReturnType<typeof setTimeout> }
interface Owner {
  enabled: boolean;
  pending: Map<string, Pending>;
  previous: Map<ScopeKey, { version: string; mode?: Participation }>;
}
const owners = new WeakMap<Database, Owner>();

export function installSocialControl(ctx: Context, enabled: boolean): void {
  const db = ctx.storage.db;
  if (owners.has(db)) throw new Error('Group participation already installed');
  ctx.storage.ensureSchema('proactive-runtime', 1, ['social_member_boundaries'], [ddl]);
  const definition = db.prepare<[], string>("SELECT sql FROM main.sqlite_schema WHERE type='table' AND name='social_member_boundaries'").pluck().get();
  if (definition !== ddl) throw new Error('Invalid group participation storage');
  const owner: Owner = { enabled: enabled === true, pending: new Map(), previous: new Map() };
  const stop = () => {
    if (owners.get(db) !== owner) return;
    owners.delete(db);
    for (const request of owner.pending.values()) clearTimeout(request.timer);
    owner.pending.clear();
    owner.previous.clear();
  };
  ctx.effect(() => { owners.set(db, owner); return stop; });
  ctx.on('bot/before-shutdown', async () => stop());
}

export function socialEnabled(db: Database): boolean {
  return owners.get(db)?.enabled === true;
}

/** Fail closed: an unreadable veto list is never equivalent to an empty one. */
export function excludedSpeakers(db: Database, scopeKey: ScopeKey): string[] {
  if (!owners.has(db) || !validScope(scopeKey)) throw new Error('Group participation unavailable');
  const rows = db.prepare<[string], { speaker: string; at: number }>(`SELECT user_id AS speaker, blocked_at AS at
    FROM social_member_boundaries WHERE scope_key=? ORDER BY user_id LIMIT 4097`).all(scopeKey);
  if (rows.length > 4096 || rows.some(row => !uid.test(row.speaker) || !validTime(row.at))) throw new Error('Invalid group member exclusions');
  return rows.map(row => row.speaker);
}

type Intent = Participation | 'status' | 'restore' | 'stop' | 'resume' | 'cancel' | 'confirm';
const tidy = (text: string) => text.trim().replace(/^(?:请你|请|麻烦你)\s*/u, '')
  .replace(/[。.!！?？]+$/u, '').trim();
function parse(line: string): Intent | undefined {
  if (/^确认相处/u.test(line)) return 'confirm';
  if (line === '取消相处确认') return 'cancel';
  if (/^(?:查看|查询)(?:本群|这个群)(?:的)?相处方式$/u.test(line)) return 'status';
  if (/^恢复(?:本群|这个群)?之前的(?:相处|聊天)方式$/u.test(line)) return 'restore';
  if (/^(?:(?:以后|今后|在本群|在这个群)\s*)?(?:别|不要|停止)(?:再)?(?:主动(?:跟我互动|和我互动|找我|联系我|[＠@]我|艾特我|回应我)|拿我(?:这件事)?开玩笑|用我开玩笑|调侃我)(?:了|吧)?$/u.test(line)) return 'stop';
  if (/^恢复(?:本群)?(?:主动)?(?:跟我|和我)互动$/u.test(line)) return 'resume';
  const mode = line.replace(/^(?:你在这个群|你在本群|在这个群|这个群|在本群|本群)(?:里)?(?:平时)?(?:改成|改为|设为)?\s*/u, '');
  if (/^(?:安静一点|安静点|少说一?点话?|叫我再说|叫到再说|被叫到时再说|只在被叫到时回应|只在被叫到时再说)$/u.test(mode)) return 'called';
  if (/^(?:按(?:照)?人格自然参与|自然参与|自然参与聊天)$/u.test(mode)) return 'natural';
  if (/^(?:积极参与|积极参与聊天|更积极地参与|积极参与群聊)$/u.test(mode)) return 'lively';
}

function request(text: string, personaName = DEFAULT_PERSONA_NAME) {
  const line = tidy(text);
  const intent = parse(line);
  // Never let a persona named e.g. “确认相处” absorb the command itself.
  if (intent) return { line, intent };
  const name = personaName.trim();
  const input = text.trim();
  if (!name || /[\p{C}@＠]/u.test(name) || input.slice(0, name.length).toLowerCase() !== name.toLowerCase()) return;
  const rest = input.slice(name.length);
  if (!/^[，,：:\s]/u.test(rest)) return;
  const body = tidy(rest.replace(/^[，,：:\s]+/u, ''));
  const addressed = parse(body);
  if (addressed) return { line: body, intent: addressed };
}

export function isSocialControl(text: string, personaName?: string): boolean {
  return request(text, personaName) !== undefined;
}

interface ControlInput {
  ctx: Context;
  db: Database;
  event: UnifiedMessageEvent;
  impulse: UnifiedImpulse;
  now: number;
  signal: AbortSignal;
}

function isDirect({ ctx, db, event, impulse, now }: ControlInput): boolean {
  const scope = parseScopeKey(impulse.scopeKey);
  return !!scope && validScope(impulse.scopeKey) && validTime(now) && ctx.get('storage')?.db === db
    && /^(?:onebot|telegram)(?:-[a-z][a-z0-9_]{0,23})?$/u.test(event.platform) && impulse.adapterId === event.platform
    && scope.network === networkOfPlatform(event.platform) && scope.network === impulse.network
    && scopeKeyOf({ ...event, scopeKey: undefined }) === impulse.scopeKey && (!event.scopeKey || event.scopeKey === impulse.scopeKey)
    && event.groupId === scope.targetId && event.groupId !== 'unknown'
    && (event.sessionId === `group:${scope.targetId}` || event.sessionId === impulse.scopeKey)
    && event.chatType === 'group' && impulse.chatType === 'group' && event.text === impulse.text
    && impulse.kind === 'message' && impulse.meta?.origin === 'inbound' && !event.synthetic && !event.humanInput
    && !event.callerId && !event.onScheduledContext && !event.skipMemory && !impulse.skipMemory
    && typeof event.senderId === 'string' && uid.test(event.senderId) && event.senderId !== 'unknown'
    && event.senderId === impulse.senderId && event.senderId !== event.botUid
    && event.isAtBot === true && impulse.isAtBot === true && !event.mentionsAll && !impulse.mentionsAll
    && !event.observeOnly && !impulse.observeOnly && !event.isReplyToBot && !impulse.isReplyToBot
    && !event.replyToId && !event.quoted && !impulse.quoted && !event.forwarded && !event.forwardIds?.length && !impulse.enrichedText
    && !event.images?.length && !impulse.images?.length && !event.audios?.length && !event.files?.length
    && !event.segments?.some(segment => segment.type !== 'text'
      && !(segment.type === 'at' && !!event.botUid && String(segment.data.qq) === event.botUid));
}

function offer(owner: Owner, key: string, at: number, action: Action, preview: string) {
  if (owner.pending.size >= limit) return '待处理请求较多，请稍后重新提出。';
  const code = randomBytes(4).toString('hex').toUpperCase();
  const timer = setTimeout(() => { owner.pending.delete(key); }, ttl);
  timer.unref();
  owner.pending.set(key, { code, at, action, timer });
  return `${preview}请在 2 分钟内于本群 @我 回复「确认相处 ${code}」，或「取消相处确认」。`;
}

function gates(config: ProactiveConfig, scope: ScopeKey, enabled: boolean) {
  if (!enabled) return '主动总开关未开。';
  if (!config.enabled || !config.allowedScopes.includes(scope)) return '本群主动开关或允许范围尚未开放。';
  return '仍遵守免打扰、频率限制和成员意愿。';
}

/** Called after the turn runner has passed governance, guards, safety and turn rules. */
export function runSocialControl(input: ControlInput): string {
  const { db, ctx, event, impulse: { scopeKey }, now, signal } = input;
  signal.throwIfAborted();
  try {
    const owner = owners.get(db);
    if (!owner) return '相处方式服务未启用，没有更改。';
    if (!isDirect(input)) return denied;
    const current = boundOrDefaultPersona(ctx.cognitive.personas, scopeKey);
    const parsed = request(event.text, current?.name);
    if (!parsed) return denied;
    const { line, intent } = parsed;
    const sender = event.senderId;
    const key = JSON.stringify([scopeKey, event.platform, event.threadId ?? null, sender]);
    const pending = owner.pending.get(key);
    if (pending) { clearTimeout(pending.timer); owner.pending.delete(key); }
    if (intent === 'cancel') return pending ? '已取消待确认操作。' : '没有待确认操作。';
    const action = pending?.action;
    if (intent === 'confirm' && (!pending || now < pending.at || now >= pending.at + ttl
      || /^确认相处\s+([A-F0-9]{8})$/iu.exec(line)?.[1]?.toUpperCase() !== pending.code)) return stale;
    // Tightening a boundary is immediate, works with the master switch off and
    // never depends on chat-admin status, persona, model or system settings.
    if (intent === 'stop') {
      db.prepare(`INSERT INTO social_member_boundaries(scope_key,user_id,blocked_at) VALUES (?,?,?)
        ON CONFLICT(scope_key,user_id) DO UPDATE SET blocked_at=max(blocked_at+1,excluded.blocked_at)`).run(scopeKey, sender, now);
      return '已在本群停止针对你的临场互动，也不再拿你的发言接梗。不影响普通对话、原有定时策略、提醒和其他群。';
    }
    if (intent === 'resume') {
      const blockedAt = db.prepare<[string, string], number>('SELECT blocked_at FROM social_member_boundaries WHERE scope_key=? AND user_id=?')
        .pluck().get(scopeKey, sender);
      if (blockedAt === undefined) return '你在本群没有设置临场互动限制。';
      if (!validTime(blockedAt)) return stale;
      return offer(owner, key, now, { kind: 'resume', blockedAt }, '解除你在本群的临场互动限制？不会开启主动策略或改变记忆权限。');
    }
    if (intent === 'confirm' && action?.kind === 'resume') {
      const applied = db.prepare('DELETE FROM social_member_boundaries WHERE scope_key=? AND user_id=? AND blocked_at=?')
        .run(scopeKey, sender, action.blockedAt);
      return applied.changes === 1 ? '已解除你在本群的临场互动限制。未开启任何额外权限。' : stale;
    }
    if (ctx.get('auth')?.isAdmin(event) !== true) return adminOnly;
    const store = createProactiveConfigStore(db);
    const { effective, version } = store.get(scopeKey);
    const token = proactiveVersion(scopeKey, version);
    const mode = effective.participation;
    const status = gates(effective, scopeKey, owner.enabled);
    if (intent === 'status') return `本群相处方式：${label(mode)}。${status}`;
    if (intent === 'confirm') {
      if (action?.kind !== 'mode' || action.version !== token) return stale;
      const defaults = !version && newGroupDefaults(action.next);
      const next = defaults ? normalizeProactiveConfig(defaults, effective) : { ...effective };
      if (action.next) next.participation = action.next;
      else delete next.participation;
      if (!store.replace(scopeKey, next, version)) return stale;
      if (owner.previous.size >= limit) owner.previous.delete(owner.previous.keys().next().value!);
      owner.previous.set(scopeKey, { mode, version: proactiveVersion(scopeKey, store.get(scopeKey).version) });
      return `已将本群相处方式改为「${label(action.next)}」。${status}其他群不变。`;
    }
    const previous = owner.previous.get(scopeKey);
    if (intent === 'restore' && previous?.version !== token) return '本次运行没有可恢复的同版群内调整，请直接指定相处方式。';
    const next = intent === 'restore' ? previous?.mode : intent;
    if (next === mode) return `本群已是「${label(mode)}」。${status}`;
    const effect = next === 'called' ? '不再主动插话' : next ? '可能在没被叫到时参与' : '按原有定时策略决定是否搭话';
    const defaults = !version && newGroupDefaults(next);
    const limits = defaults
      ? `${groupLimitSummary(defaults)}热聊时退让，收到明确制止会暂停，${defaults.quietHours.start}–${defaults.quietHours.end} 免打扰。`
      : '保留原来的频率和免打扰设置。';
    return offer(owner, key, now, { kind: 'mode', version: token, next },
      `仅本群：「${label(mode)}」改为「${label(next)}」，${effect}。${limits}不改主动开关、白名单、提醒和其他权限。${status}`);
  } catch { return '无法核实本群设置，请检查后重试。'; }
}
