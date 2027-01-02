import { openLoopKey, openLoopIsDue } from '../../ledger/open-loops.ts';
import { readCare } from '../../ledger/care.ts';
import { cancelCompanionFollowups, companionPaused } from '../../ledger/companion-consent.ts';
import { careKey, invalidCareTimezone, type CareInspector } from './care.ts';
import { ProactiveTimezoneError, validProactiveTimezone } from './validation.ts';
import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  ActorJob,
  ActorScheduler,
  EffectDispatcher,
  LlmService,
  MediaVault,
  OutboundMessage,
  PersonaContext,
  PersonaStore,
  PlatformManager,
  PrivacyWall,
  ProactiveActionTier,
  ProactiveConfig,
  ProactiveFeedback,
  ProactiveMotive,
  ProactivePolicyContext,
  RecallService,
  ScopeKey,
  UnifiedImpulse,
  Visibility,
} from '../../contracts.ts';
import { createProactiveConfigStore } from '../../ledger/proactive-config.ts';
import { createPersonaStore } from '../../ledger/personas.ts';
import { createPersonaResolver, personaContextOf } from '../persona-resolve.ts';
import { createPrivacyWall } from '../../ledger/privacy.ts';
import type { OutboundSafetyPolicy } from '../outbound-safety.ts';
import { createProactivePlanner, chatTypeOf, networkOf, viewerOf, withFollowupSignal } from './planning.ts';
import { createProactiveDelivery } from './delivery.ts';
import {
  evaluateProactiveHardGates,
  evaluateProactivePolicy,
} from './policy.ts';
import { evaluateProactiveRhythm } from './rhythm.ts';
import { actorWork } from '../../runtime/update-idle.ts';

export interface FollowupDirectiveRecord {
  personaId?: string;
  atomId: string;
  scopeKey: ScopeKey;
  visibility: Visibility;
  dueAt: number;
  reason: string;
  attempts: number;
}

export interface NativeProactivePlan {
  scopeKey: ScopeKey;
  motive: ProactiveMotive;
  tier: ProactiveActionTier;
  reasons: readonly string[];
  valueScore: number;
  signalHint?: string;
}

export interface ProactiveReplyInput {
  personaContext?: PersonaContext;
  scopeKey: ScopeKey;
  motive: ProactiveMotive;
  actionTier: Extract<ProactiveActionTier, 'short_text' | 'full_text'>;
  maxChars: number;
  antiAssistantTone?: boolean;
  signalHint?: string;
  directives: readonly FollowupDirectiveRecord[];
  signal?: AbortSignal;
}

export interface ProactiveSchedulerOptions {
  db: Database;
  signal?: AbortSignal;
  personas?: PersonaStore;
  actor: ActorScheduler;
  effects?: EffectDispatcher;
  feedback?: ProactiveFeedback;
  privacy?: PrivacyWall;
  getRecall?: () => Pick<RecallService, 'recall'> | undefined;
  /** 由长期事实生成的提醒与普通会话提醒分开处理。 */
  allowOpenLoops?: boolean;
  /** Live capability: only a writable memory provider and an enabled scheduler may deliver care. */
  allowCare?: boolean;
  media?: MediaVault;
  platform?: PlatformManager;
  llm?: Pick<LlmService, 'judge' | 'embed' | 'embedProfile'>;
  /** 全局默认配置（无 `proactive_config` 行时使用）。 */
  config?: ProactiveConfig;
  getTimezone?: () => string;
  /** 每轮读取的最新出站安全策略；pipeline 在 scheduler 之后装配，因此必须延迟读取。 */
  getOutboundSafety?: () => (OutboundSafetyPolicy & { alsoUseInResponse: boolean }) | undefined;
  now?: () => number;
  generateReply?: (input: ProactiveReplyInput) => Promise<OutboundMessage> | OutboundMessage;
  retryDelaysMs?: readonly number[];
  maxAttempts?: number;
  sendingTimeoutMs?: number;
  maxDirectivesPerTick?: number;
}

export interface ProactiveTickResult {
  due: number;
  scopes: number;
  enqueued: number;
  deferred: number;
  reclaimed: number;
  plans: readonly NativeProactivePlan[];
}

export interface ProactiveScheduler {
  inspectCare: CareInspector;
  tick(now?: number): Promise<ProactiveTickResult>;
  scheduleFollowup(input: {
    scopeKey: ScopeKey;
    visibility: Visibility;
    dueAt: number;
    reason: string;
    sourceAtomId?: string;
    personaContext?: PersonaContext;
  }): string;
}

export const DEFAULT_PROACTIVE_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
export const DEFAULT_MAX_PROACTIVE_ATTEMPTS = 5;
export const DEFAULT_SENDING_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_DEFER_MS = 5 * 60_000;
const DISABLED_DEFER_MS = 60 * 60_000;

export function nextProactiveRetryDelay(
  attempt: number,
  delays: readonly number[] = DEFAULT_PROACTIVE_RETRY_DELAYS_MS,
): number {
  if (delays.length === 0) return 30 * 60_000;
  const index = Math.min(delays.length - 1, Math.max(0, Math.floor(attempt)));
  return delays[index]!;
}

interface DirectiveRow {
  id: string;
  scope_key: ScopeKey;
  persona_id: string | null;
  visibility: Visibility;
  directive_json: string;
}

type DirectiveStatus = 'pending' | 'sending' | 'acked' | 'failed' | 'cancelled';

interface DirectiveState {
  kind?: string;
  dueAt?: number;
  reason?: string;
  status?: DirectiveStatus;
  attempts?: number;
  ackedAt?: number;
  failedAt?: number;
  sendingAt?: number;
  lastError?: string;
  lastDeferReason?: string;
  openLoopId?: string;
  deliveryKey?: string;
}

function parseDirective(raw: string): DirectiveState | undefined {
  try {
    return JSON.parse(raw) as DirectiveState;
  } catch {
    return undefined;
  }
}

export function createProactiveScheduler(options: ProactiveSchedulerOptions): ProactiveScheduler {
  const work = actorWork(options.actor);
  const now = options.now ?? (() => Date.now());
  const planningSignal = options.signal;
  const db = options.db;
  const privacy = options.privacy ?? createPrivacyWall(db);
  const personas = options.personas ?? createPersonaStore(db);
  const resolver = createPersonaResolver({ personas });
  function activePersona(scopeKey: ScopeKey): PersonaContext {
    const id = resolver.resolve({ scopeKey });
    const persona = personas.get(id);
    if (!persona) throw new Error('proactive persona unavailable');
    return personaContextOf(persona);
  }
  function samePersona(scopeKey: ScopeKey, context: PersonaContext): boolean {
    const current = activePersona(scopeKey);
    return current.personaId === context.personaId && current.memoryMode === context.memoryMode;
  }
  const retryDelays = options.retryDelaysMs ?? DEFAULT_PROACTIVE_RETRY_DELAYS_MS;
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MAX_PROACTIVE_ATTEMPTS));
  const sendingTimeoutMs = Math.max(1_000, Math.floor(options.sendingTimeoutMs ?? DEFAULT_SENDING_TIMEOUT_MS));
  const maxDirectives = Math.max(1, Math.floor(options.maxDirectivesPerTick ?? 200));
  const configStore = createProactiveConfigStore(db, options.config, options.getTimezone);
  const { defaultConfig } = configStore;
  const activeClaims = new Set<string>();
  const careInFlight = new Set<ScopeKey>();

  const directive = '(CASE WHEN json_valid(directive_json) THEN directive_json END)';
  const selectDue = db.prepare(
    `SELECT id, scope_key, persona_id, visibility, directive_json FROM atoms
     WHERE kind = 'directive'
       ${options.allowOpenLoops === false ? `AND json_extract(${directive}, '$.openLoopId') IS NULL` : ''}
       AND COALESCE(json_extract(${directive}, '$.status'), 'pending') = 'pending'
       AND CAST(json_extract(${directive}, '$.dueAt') AS INTEGER) <= ?
     ORDER BY CAST(json_extract(${directive}, '$.dueAt') AS INTEGER) ASC
     LIMIT ?`,
  );
  const claimStmt = db.prepare(
    `UPDATE atoms
     SET directive_json = json_set(directive_json, '$.status', 'sending', '$.sendingAt', ?)
     WHERE id = ?
       AND COALESCE(json_extract(${directive}, '$.status'), 'pending') = 'pending'
       AND CAST(json_extract(${directive}, '$.dueAt') AS INTEGER) <= ?`,
  );
  const reclaimStmt = db.prepare(
    `UPDATE atoms
     SET directive_json = json_set(directive_json, '$.status', 'pending')
     WHERE kind = 'directive'
       AND json_extract(${directive}, '$.status') = 'sending'
       AND id NOT IN (SELECT value FROM json_each(?))
       AND COALESCE(CAST(json_extract(${directive}, '$.sendingAt') AS INTEGER), 0) < ?`,
  );

  function readState(atomId: string): { row: DirectiveRow; state: DirectiveState } | undefined {
    const row = db
      .prepare('SELECT id, scope_key, persona_id, visibility, directive_json FROM atoms WHERE id = ?')
      .get(atomId) as DirectiveRow | undefined;
    if (!row) return undefined;
    const state = parseDirective(row.directive_json);
    return state ? { row, state } : undefined;
  }

  function writeState(atomId: string, mutate: (state: DirectiveState) => void): void {
    const found = readState(atomId);
    if (!found) return;
    mutate(found.state);
    db.prepare('UPDATE atoms SET directive_json = ? WHERE id = ?').run(
      JSON.stringify(found.state),
      atomId,
    );
  }

  function ack(ids: readonly string[], at: number): void {
    for (const id of ids) {
      writeState(id, (state) => {
        state.status = 'acked';
        state.ackedAt = at;
        delete state.sendingAt;
      });
    }
  }

  function reschedule(records: readonly FollowupDirectiveRecord[], at: number, error?: string): void {
    for (const record of records) {
      writeState(record.atomId, (state) => {
        if (state.status !== 'sending') return; // A late failure cannot revive a cancelled reminder.
        const attempts = Number(state.attempts ?? record.attempts) + 1;
        state.attempts = attempts;
        delete state.sendingAt;
        if (error) state.lastError = error.slice(0, 200);
        if (attempts >= maxAttempts) {
          state.status = 'failed';
          state.failedAt = at;
          state.lastError = state.lastError ?? 'max_attempts';
          return;
        }
        state.status = 'pending';
        state.dueAt = at + nextProactiveRetryDelay(record.attempts, retryDelays);
      });
    }
  }

  function defer(records: readonly FollowupDirectiveRecord[], at: number, reason: string, claimed = false): void {
    const delay = reason === 'disabled'
      || reason === 'whitelist_empty'
      || reason === 'scope_not_allowed'
      || reason === 'foundation_disabled'
      ? DISABLED_DEFER_MS
      : DEFAULT_DEFER_MS;
    for (const record of records) {
      writeState(record.atomId, (state) => {
        if ((state.status ?? 'pending') !== (claimed ? 'sending' : 'pending')) return;
        delete state.sendingAt;
        state.status = 'pending';
        state.dueAt = at + delay;
        state.lastDeferReason = reason;
      });
    }
  }

  function releaseClaims(records: readonly FollowupDirectiveRecord[], reason: string): void {
    try {
      defer(records, now(), reason, true);
    } finally {
      for (const record of records) activeClaims.delete(record.atomId);
    }
  }

  function scopeConfig(scopeKey: ScopeKey): ProactiveConfig | undefined {
    try {
      const { effective } = configStore.get(scopeKey);
      // The runtime system zone can come from a separate, hot-reloaded configuration.
      if (effective.timezone !== undefined && !validProactiveTimezone(effective.timezone)) return;
      return effective;
    } catch (error) {
      if (!(error instanceof ProactiveTimezoneError)) throw error;
      return undefined;
    }
  }

  const planner = createProactivePlanner(options, privacy, personas);
  const { careProbe, contextFor, feedbackStats, judgeGate, actionFor, signalsFor, permission, followupsPermitted } = planner;
  const executeAndTrace = createProactiveDelivery({ options, privacy, personas, planner, now, samePersona, scopeConfig });

  async function nativeScopes(): Promise<ScopeKey[]> {
    const scopes = new Set<ScopeKey>();
    if (defaultConfig.enabled) {
      for (const scope of defaultConfig.allowedScopes) scopes.add(scope);
    }
    const rows = db.prepare('SELECT scope_key FROM proactive_config').all() as Array<{ scope_key: string }>;
    for (const row of rows) {
      const scope = row.scope_key as ScopeKey;
      const config = scopeConfig(scope);
      if (config?.enabled && config.allowedScopes.includes(scope)) scopes.add(scope);
    }
    return [...scopes].slice(0, 50);
  }

  async function runNativeScope(
    scopeKey: ScopeKey,
    at: number,
    plans: NativeProactivePlan[],
  ): Promise<number> {
    planningSignal?.throwIfAborted();
    const config = scopeConfig(scopeKey);
    if (!config?.enabled || !config.allowedScopes.includes(scopeKey)) return 0;
    // A managed group participates on fresh inbound opportunities, never by
    // reinterpreting old traffic on a later tick. Explicit reminders are separate.
    if (config.participation && chatTypeOf(scopeKey) === 'group') return 0;
    const consentRevision = permission(scopeKey);
    if (consentRevision === undefined) return 0;
    let probe: ReturnType<typeof careProbe> | undefined;
    if (chatTypeOf(scopeKey) === 'private') {
      try {
        const settings = readCare(db, scopeKey);
        if (settings.managed) {
          if (!settings.policy.enabled || !options.allowCare) return 0;
          probe = careProbe(scopeKey, at, config);
          if (!probe.token) return 0;
        }
      } catch {
        // Never downgrade an unreadable private policy to unrestricted automatic chatter.
        return 0;
      }
    }
    const personaContext = activePersona(scopeKey);
    if (personas.get(personaContext.personaId)?.preferences?.proactive === 'off') return 0;
    const rhythm = evaluateProactiveRhythm({
      db,
      privacy,
      config,
      scopeKey,
      viewer: viewerOf(scopeKey, at),
      personaContext,
      now: at,
    });
    if (rhythm.rejectedBy) return 0;
    const care = probe?.token;
    const report = probe?.report ?? await signalsFor(scopeKey, config, at, personaContext);
    if (!report.hasSignal || !report.motive || permission(scopeKey) !== consentRevision) return 0;
    if (planner.temporary(scopeKey, at, config, personaContext, report.lastHumanAt)?.quiet) return 0;
    const stats = feedbackStats(scopeKey, at);
    const context = contextFor(scopeKey, at, report, stats, rhythm, personaContext);
    if (!evaluateProactiveHardGates(config, context).allow) return 0;
    const judge = await judgeGate(config, context, report);
    if (judge.skip || permission(scopeKey) !== consentRevision) return 0;
    const decision = evaluateProactivePolicy(config, {
      ...context,
      ...(judge.judge ? { judge: judge.judge } : {}),
    });
    if (!decision.allow) return 0;
    const action = await actionFor(scopeKey, config, at, report, decision, rhythm, personaContext);
    planningSignal?.throwIfAborted();
    if (work.draining() || action.tier === 'silent') return 0;
    const impulse: UnifiedImpulse = {
      id: care ? `care-attempt:${randomUUID()}` : `proactive-native-${scopeKey}-${at}`,
      kind: 'proactive',
      scopeKey,
      chatType: chatTypeOf(scopeKey),
      network: networkOf(scopeKey),
      text: '',
      receivedAt: at,
      proactiveKind: decision.motive,
    };
    const job: ActorJob = { id: impulse.id, scopeKey, actorUid: 'proactive', impulse, signal: planningSignal };
    let delivered = false;
    const lifetime = new AbortController();
    const result = await options.actor.submit(job, async ({ signal }) => {
      lifetime.signal.throwIfAborted();
      const outcome = await executeAndTrace({
        scopeKey,
        consentRevision,
        personaContext,
        at,
        motive: decision.motive,
        plan: action,
        impulse,
        directives: [],
        report,
        config,
        signal,
        lifetime: lifetime.signal,
        care,
        idempotencyKey: care ? careKey(care.event.id) : `proactive:${decision.motive}:${scopeKey}:${at}`,
      });
      delivered = outcome.ok;
    }).finally(() => lifetime.abort());
    if (result.status !== 'completed' || !delivered) return 0;
    plans.push({
      scopeKey,
      motive: decision.motive,
      tier: action.tier,
      reasons: [...decision.reasons, ...action.reasons],
      valueScore: decision.valueScore,
      ...(report.signalHint ? { signalHint: report.signalHint } : {}),
    });
    return 1;
  }

  const scheduler: ProactiveScheduler = {
    inspectCare(scopeKey, at, draft) {
      const config = scopeConfig(scopeKey);
      return config ? careProbe(scopeKey, at, config, draft).view : invalidCareTimezone(db, scopeKey, at, draft).view;
    },
    async tick(at = now()): Promise<ProactiveTickResult> {
      planningSignal?.throwIfAborted();
      const reclaimed = reclaimStmt.run(JSON.stringify([...activeClaims]), at - sendingTimeoutMs).changes;
      const rows = selectDue.all(at, maxDirectives) as DirectiveRow[];
      const grouped = new Map<string, Array<{ row: DirectiveRow; state: DirectiveState }>>();
      const loopBatches: Array<Array<{ row: DirectiveRow; state: DirectiveState }>> = [];
      for (const row of rows) {
        const state = parseDirective(row.directive_json);
        if (!state || state.kind !== 'followup') continue;
        const scopeKey = row.scope_key as ScopeKey;
        if (state.openLoopId) {
          if (!openLoopIsDue(db, state.openLoopId, at)) {
            ack([row.id], at);
            continue;
          }
          loopBatches.push([{ row, state }]);
          continue;
        }
        // Keep previously claimed directives separate from newly due reminders on retry.
        const group = JSON.stringify([scopeKey, state.deliveryKey]);
        const list = grouped.get(group) ?? [];
        list.push({ row, state });
        grouped.set(group, list);
      }

      let due = 0;
      let enqueued = 0;
      let deferred = 0;
      const plans: NativeProactivePlan[] = [];

      const batches = [...grouped.values(), ...loopBatches];
      for (const items of batches) {
        if (work.draining()) break;
        const scopeKey = items[0]!.row.scope_key;
        const openLoopId = items[0]?.state.openLoopId;
        due += items.length;
        if (companionPaused(db, scopeKey)) {
          try { cancelCompanionFollowups(db, scopeKey, at); }
          catch { /* An unreadable pause must block this chat, not other scopes. Resume must retry cancellation. */ }
          continue;
        }
        const personaContext = activePersona(scopeKey);
        const brainId = personaContext.memoryMode === 'persona' ? personaContext.personaId : null;
        const allRecords: FollowupDirectiveRecord[] = items.map(({ row, state }) => ({
          atomId: row.id,
          ...(row.persona_id === null ? {} : { personaId: row.persona_id }),
          scopeKey,
          visibility: row.visibility,
          dueAt: Number(state.dueAt ?? 0),
          reason: String(state.reason ?? '跟进'),
          attempts: Number(state.attempts ?? 0),
        }));
        const records = allRecords.filter((record) => (record.personaId ?? null) === brainId);
        const inactive = allRecords.filter((record) => (record.personaId ?? null) !== brainId);
        defer(inactive, at, 'persona_inactive');
        deferred += inactive.length;
        if (records.length === 0) continue;
        const consentRevision = permission(scopeKey, records.map(record => record.reason));
        const stillPending = () => followupsPermitted(scopeKey, Math.max(at, now()), personaContext, records, 'pending');
        if (consentRevision === undefined || !stillPending()) {
          defer(records, at, consentRevision === undefined ? 'topic_restricted' : 'source_unavailable');
          deferred += records.length;
          continue;
        }
        if (personas.get(personaContext.personaId)?.preferences?.proactive === 'off') {
          defer(records, at, 'persona_disabled');
          deferred += records.length;
          continue;
        }
        const config = scopeConfig(scopeKey);
        if (!config) {
          defer(records, at, 'invalid_timezone');
          deferred += records.length;
          continue;
        }
        const rhythm = evaluateProactiveRhythm({
          db,
          privacy,
          config,
          scopeKey,
          viewer: viewerOf(scopeKey, at),
          personaContext,
          now: at,
        });
        if (rhythm.rejectedBy || rhythm.maxActionTier === 'silent') {
          defer(records, at, rhythm.rejectedBy ?? 'rhythm_busy');
          deferred += records.length;
          continue;
        }
        const stats = feedbackStats(scopeKey, at);
        const report = withFollowupSignal(await signalsFor(scopeKey, config, at, personaContext), config, records);
        planningSignal?.throwIfAborted();
        if (permission(scopeKey) !== consentRevision || !stillPending()) {
          defer(records, at, 'consent_changed');
          deferred += records.length;
          continue;
        }
        const context: ProactivePolicyContext = {
          ...contextFor(scopeKey, at, report, stats, rhythm, personaContext),
          motive: 'follow_up',
        };
        const hard = evaluateProactiveHardGates(config, context);
        if (planner.temporary(scopeKey, at, config, personaContext, report.lastHumanAt)?.quiet) {
          defer(records, at, 'temporary_quiet');
          deferred += records.length;
          continue;
        }
        if (!hard.allow) {
          defer(records, at, hard.rejectedBy ?? 'policy_rejected');
          deferred += records.length;
          continue;
        }
        const judge = await judgeGate(config, context, report);
        planningSignal?.throwIfAborted();
        if (judge.skip || permission(scopeKey) !== consentRevision) {
          defer(records, at, judge.skip ? 'judge_unavailable' : 'consent_changed');
          deferred += records.length;
          continue;
        }
        const decision = evaluateProactivePolicy(config, {
          ...context,
          ...(judge.judge ? { judge: judge.judge } : {}),
        });
        if (!decision.allow) {
          defer(records, at, decision.rejectedBy ?? 'policy_rejected');
          deferred += records.length;
          continue;
        }
        const action = await actionFor(scopeKey, config, at, report, decision, rhythm, personaContext);
        planningSignal?.throwIfAborted();
        if (action.tier === 'silent' || (openLoopId && (action.tier === 'react' || action.tier === 'meme'))) {
          defer(records, at, action.reasons[action.reasons.length - 1] ?? 'action_silent');
          deferred += records.length;
          continue;
        }

        if (work.draining()) break;
        const claimAt = Math.max(at, now());
        const { claimed, deliveryKey } = db.transaction(() => {
          const claimed = records.filter((record) => claimStmt.run(claimAt, record.atomId, at).changes === 1);
          const ids = claimed.map((record) => record.atomId);
          const deliveryKey = openLoopId ? openLoopKey(openLoopId) : items[0]!.state.deliveryKey ?? `proactive:${randomUUID()}`;
          if (!openLoopId) {
            for (const id of ids) writeState(id, (state) => { state.deliveryKey = deliveryKey; });
          }
          return { claimed, deliveryKey };
        })();
        if (claimed.length === 0) continue;
        const ids = claimed.map((record) => record.atomId);
        for (const id of ids) activeClaims.add(id);
        const impulse: UnifiedImpulse = {
          id: `proactive-${scopeKey}-${randomUUID()}`,
          kind: 'proactive',
          scopeKey,
          chatType: chatTypeOf(scopeKey),
          network: networkOf(scopeKey),
          text: '',
          receivedAt: at,
          directiveAtomIds: ids,
          proactiveKind: 'follow_up',
        };
        const job: ActorJob = { id: impulse.id, scopeKey, actorUid: 'proactive', impulse, signal: planningSignal };
        enqueued += 1;
        const lifetime = new AbortController();
        let finished = false;
        try {
          await options.actor.submit(job, async ({ signal }) => {
            if (lifetime.signal.aborted) return;
            try {
              const outcome = await executeAndTrace({
                scopeKey,
                consentRevision,
                personaContext,
                at,
                motive: 'follow_up',
                plan: action,
                impulse,
                directives: claimed,
                report,
                config,
                signal,
                lifetime: lifetime.signal,
                openLoopId,
                idempotencyKey: deliveryKey,
              });
              if (lifetime.signal.aborted) return;
              if (outcome.ok || outcome.error === 'effect_delivery_unknown') ack(ids, now());
              else if (outcome.deferReason) {
                defer(claimed, now(), outcome.deferReason, true);
                deferred += claimed.length;
              } else reschedule(claimed, now(), outcome.error);
            } finally {
              if (!lifetime.signal.aborted) {
                finished = true;
                releaseClaims(claimed, signal.aborted ? 'actor_cancelled' : 'actor_failed');
              }
            }
          });
        } finally {
          lifetime.abort();
          if (!finished) {
            releaseClaims(claimed, 'actor_cancelled');
            deferred += claimed.length;
          }
        }
      }

      planningSignal?.throwIfAborted();
      for (const scopeKey of await nativeScopes()) {
        if (work.draining()) break;
        if (chatTypeOf(scopeKey) !== 'private') {
          enqueued += await runNativeScope(scopeKey, at, plans);
          continue;
        }
        if (careInFlight.has(scopeKey)) continue;
        careInFlight.add(scopeKey);
        try {
          enqueued += await runNativeScope(scopeKey, at, plans);
        } finally { careInFlight.delete(scopeKey); }
      }
      return {
        due,
        scopes: new Set([...batches.map((items) => items[0]!.row.scope_key), ...plans.map((plan) => plan.scopeKey)]).size,
        enqueued,
        deferred,
        reclaimed,
        plans,
      };
    },

    scheduleFollowup(input): string {
      planningSignal?.throwIfAborted();
      const personaContext = input.personaContext ?? activePersona(input.scopeKey);
      const personaId = personaContext.memoryMode === 'persona' ? personaContext.personaId : null;
      if (input.sourceAtomId && !db.prepare('SELECT 1 FROM atoms WHERE id = ? AND scope_key = ? AND visibility = ? AND persona_id IS ?')
        .get(input.sourceAtomId, input.scopeKey, input.visibility, personaId)) {
        throw new Error('followup source scope/visibility/persona mismatch');
      }
      const id = `followup-${randomUUID()}`;
      const directive = {
        kind: 'followup',
        dueAt: input.dueAt,
        reason: input.reason,
        status: 'pending',
        attempts: 0,
        ...(input.sourceAtomId ? { sourceAtomId: input.sourceAtomId } : {}),
      };
      db.prepare(
        `INSERT INTO atoms
           (id, kind, scope_key, visibility, content, directive_json, meta, created_at, persona_id)
         VALUES (?, 'directive', ?, ?, ?, ?, '{}', ?, ?)`,
      ).run(id, input.scopeKey, input.visibility, input.reason, JSON.stringify(directive), now(), personaId);
      return id;
    },
  };
  return {
    ...scheduler,
    async tick(at) {
      if (work.draining()) return { due: 0, scopes: 0, enqueued: 0, deferred: 0, reclaimed: 0, plans: [] };
      const finished = work.begin();
      try { return await scheduler.tick(at); } finally { finished(); }
    },
  };
}
