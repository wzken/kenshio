import type { Database } from 'better-sqlite3';
import type {
  GateTraceEntry,
  GraphNodeId,
  GraphRoute,
  PrivacyViewer,
  RecallService,
  ReplayDiffSummary,
  ReplayGateDiff,
  ReplayOptions,
  ReplayPredictedRoute,
  ReplayRecallHit,
  ReplayResult,
  ReplaySegment,
  ScopeKey,
  TraceSegmentToken,
  TurnTraceRecord,
  UnifiedImpulse,
  WorkingMemoryAssembler,
} from '../contracts.ts';
import { createRecallService } from '../ledger/recall.ts';
import { createWorkingMemoryAssembler } from '../ledger/working-memory.ts';
import { evaluateGovernanceGate, type GovernanceGateConfig } from './nodes/governance-gate.ts';
import { evaluateSafetyGate } from './nodes/safety-gate.ts';
import { evaluateWakeGate, type WakeGateConfig, type WakeGateState } from './nodes/wake-gate.ts';

export interface ReplayGateConfig {
  wake?: WakeGateConfig;
  governance?: GovernanceGateConfig;
  /** 预演上下文里可用的屏蔽词表；缺省为空表（不伪造运行时配置）。 */
  safety?: { blockedWords: readonly string[]; replyText?: string };
}

export interface ReplayServiceOptions {
  db: Database;
  recall?: RecallService;
  workingMemory?: WorkingMemoryAssembler;
  /** 门控配置注入点：缺省使用空配置，并在 `assumptions` 中如实标注。 */
  gate?: ReplayGateConfig;
  /** 源轨迹没有 personaId 时的兜底人格（必须真实存在于 personas 表）。 */
  personaId?: string;
  now?: () => number;
}

export interface ReplayService {
  replay(options: ReplayOptions): Promise<ReplayResult>;
  listTraces(scopeKey?: ScopeKey, limit?: number): readonly TurnTraceRecord[];
}

interface TraceRow {
  id: string;
  impulse_id: string;
  scope_key: string;
  route: string;
  node_path: string;
  segment_tokens: string;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  recall_debug: string | null;
  gate_decisions: string;
  effects: string;
  impulse_json: string;
  persona_id: string | null;
  parameters_json: string;
  outcome: string;
  error: string | null;
  started_at: number;
  finished_at: number;
}

function toRecord(row: TraceRow): TurnTraceRecord {
  return {
    id: row.id,
    impulseId: row.impulse_id,
    scopeKey: row.scope_key as ScopeKey,
    route: row.route as GraphRoute,
    nodePath: JSON.parse(row.node_path) as GraphNodeId[],
    segmentTokens: JSON.parse(row.segment_tokens) as TraceSegmentToken[],
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    cachedTokens: row.cached_tokens,
    ...(row.recall_debug
      ? { recallDebug: JSON.parse(row.recall_debug) as TurnTraceRecord['recallDebug'] }
      : {}),
    gateDecisions: JSON.parse(row.gate_decisions) as GateTraceEntry[],
    effects: JSON.parse(row.effects) as TurnTraceRecord['effects'],
    impulse: JSON.parse(row.impulse_json) as UnifiedImpulse,
    ...(row.persona_id ? { personaId: row.persona_id } : {}),
    parameters: JSON.parse(row.parameters_json) as Record<string, unknown>,
    outcome: row.outcome as TurnTraceRecord['outcome'],
    ...(row.error ? { error: row.error } : {}),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export function recordTurnTrace(db: Database, trace: TurnTraceRecord): void {
  db.prepare(
    `INSERT INTO turn_traces
       (id, impulse_id, scope_key, route, node_path, segment_tokens,
        prompt_tokens, completion_tokens, cached_tokens, recall_debug,
        gate_decisions, effects, impulse_json, persona_id, parameters_json,
        outcome, error, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    trace.id,
    trace.impulseId,
    trace.scopeKey,
    trace.route,
    JSON.stringify(trace.nodePath),
    JSON.stringify(trace.segmentTokens),
    trace.promptTokens,
    trace.completionTokens,
    trace.cachedTokens,
    trace.recallDebug ? JSON.stringify(trace.recallDebug) : null,
    JSON.stringify(trace.gateDecisions),
    JSON.stringify(trace.effects),
    JSON.stringify(trace.impulse),
    trace.personaId ?? null,
    JSON.stringify(trace.parameters ?? {}),
    trace.outcome,
    trace.error ?? null,
    trace.startedAt,
    trace.finishedAt,
  );
}

function viewerFor(scopeKey: ScopeKey, impulse: UnifiedImpulse): PrivacyViewer {
  const [network, chatType] = String(scopeKey).split(':');
  const isPrivate = chatType === 'private';
  return {
    scopeKey,
    network: network ?? 'unknown',
    chatType: isPrivate ? 'private' : 'group',
    ...(isPrivate && impulse.senderId ? { uid: impulse.senderId } : {}),
  };
}

function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

function originalGateOf(trace: TurnTraceRecord, node: GraphNodeId): GateTraceEntry | undefined {
  return trace.gateDecisions.find((entry) => entry.node === node);
}

function effectiveRoute(trace: TurnTraceRecord): ReplayPredictedRoute {
  const path = trace.nodePath as readonly string[];
  if (trace.outcome === 'blocked' || path.includes('halt')) return 'blocked';
  if (trace.route === 'observe' || path.includes('observe_branch')) return 'observe';
  return 'chat';
}

/**
 * 复刻源轨迹的门控状态（只复刻能被源轨迹证明的状态）：
 * 源轨迹因同人窗放行时，预演也按同人窗放行；其它情况使用冷状态。
 * 这样"只改文本"的预演不会被一个凭空捏造的冷却状态污染。
 */
function wakeStateFor(trace: TurnTraceRecord): WakeGateState {
  const gate = originalGateOf(trace, 'wake_or_pulse_gate');
  if (gate?.reason === 'same_sender_window' && trace.impulse.senderId) {
    return {
      lastSenderId: trace.impulse.senderId,
      lastSenderAt: trace.impulse.receivedAt,
      lastWakeAt: trace.impulse.receivedAt,
    };
  }
  return {};
}

function governanceConfigFor(trace: TurnTraceRecord, scopeKey: ScopeKey): GovernanceGateConfig {
  const gate = originalGateOf(trace, 'governance_gate');
  switch (gate?.reason) {
    case 'session_denied':
      return { deniedSessions: [scopeKey] };
    case 'wake_mode_command_only':
      return { wakeMode: 'command_only' };
    case 'wake_mode_at_only':
      return { wakeMode: 'at_only' };
    case 'rate_limit_exceeded':
      return { rateLimitPerMin: 1 };
    case 'stranger_private_daily_limit':
      return { strangerPrivateDailyLimit: 1 };
    default:
      return {};
  }
}

function governanceStateFor(trace: TurnTraceRecord): { privateMessagesToday?: number; sentThisMinute?: number } {
  const gate = originalGateOf(trace, 'governance_gate');
  if (gate?.reason === 'rate_limit_exceeded') return { sentThisMinute: 1 };
  if (gate?.reason === 'stranger_private_daily_limit') return { privateMessagesToday: 1 };
  return {};
}

function isKnownUser(db: Database, uid: string | undefined): boolean | undefined {
  if (!uid) return undefined;
  try {
    return Boolean(db.prepare('SELECT 1 AS hit FROM member_aliases WHERE uid = ? LIMIT 1').get(uid));
  } catch {
    return undefined;
  }
}

function resolvePersonaId(
  db: Database,
  override: string | undefined,
  original: string | undefined,
  configured: string | undefined,
): string | undefined {
  const candidates = [override, original, configured].filter((value): value is string => Boolean(value));
  for (const id of candidates) {
    if (db.prepare('SELECT 1 AS hit FROM personas WHERE id = ?').get(id)) return id;
  }
  const row = db.prepare('SELECT id FROM personas ORDER BY created_at ASC LIMIT 1').get() as
    | { id: string }
    | undefined;
  return row?.id;
}

function recallHitCount(trace: TurnTraceRecord): number {
  if (!trace.recallDebug) return 0;
  if (typeof trace.recallDebug.final === 'number') return trace.recallDebug.final;
  return trace.recallDebug.paths.reduce((sum, path) => sum + path.added, 0);
}

function segmentDiff(
  original: readonly TraceSegmentToken[],
  preview: readonly ReplaySegment[],
): ReplayDiffSummary['segments'] {
  const indexes: Array<1 | 2 | 3 | 4> = [1, 2, 3, 4];
  return indexes.map((index) => {
    const before = original.find((segment) => segment.index === index);
    const after = preview.find((segment) => segment.index === index);
    const originalChars = before?.chars ?? 0;
    const previewChars = after?.chars ?? 0;
    const originalTokens = before?.tokens ?? 0;
    const previewTokens = after?.tokens ?? 0;
    return {
      index,
      name: after?.name ?? before?.name ?? `segment_${index}`,
      originalChars,
      previewChars,
      originalTokens,
      previewTokens,
      deltaChars: previewChars - originalChars,
      deltaTokens: previewTokens - originalTokens,
    };
  });
}

function gateDiffs(
  trace: TurnTraceRecord,
  preview: readonly GateTraceEntry[],
): ReplayGateDiff[] {
  const nodes: GraphNodeId[] = ['wake_or_pulse_gate', 'governance_gate', 'safety_gate'];
  return nodes.map((node) => {
    const before = originalGateOf(trace, node);
    const after = preview.find((entry) => entry.node === node);
    return {
      node,
      ...(before ? { original: { allowed: before.allowed, ...(before.reason ? { reason: before.reason } : {}) } } : {}),
      ...(after ? { preview: { allowed: after.allowed, ...(after.reason ? { reason: after.reason } : {}) } } : {}),
    };
  });
}

export function createReplayService(options: ReplayServiceOptions): ReplayService {
  function traces(scopeKey?: ScopeKey, limit = 100): TurnTraceRecord[] {
    const rows = scopeKey
      ? (options.db
          .prepare('SELECT * FROM turn_traces WHERE scope_key = ? ORDER BY started_at DESC LIMIT ?')
          .all(scopeKey, limit) as TraceRow[])
      : (options.db
          .prepare('SELECT * FROM turn_traces ORDER BY started_at DESC LIMIT ?')
          .all(limit) as TraceRow[]);
    return rows.map(toRecord);
  }

  function sourceRow(replay: ReplayOptions): TraceRow {
    // 精确 traceId 优先：分叉链里同一 impulse 可能有多条轨迹，按时间取"最新"会自我漂移。
    if (replay.traceId) {
      const row = options.db.prepare('SELECT * FROM turn_traces WHERE id = ?').get(replay.traceId) as
        | TraceRow
        | undefined;
      if (!row) throw new Error(`trace not found: ${replay.traceId}`);
      return row;
    }
    if (replay.impulseId) {
      const row = options.db
        .prepare('SELECT * FROM turn_traces WHERE impulse_id = ? ORDER BY started_at DESC LIMIT 1')
        .get(replay.impulseId) as TraceRow | undefined;
      if (!row) throw new Error(`trace not found for impulse: ${replay.impulseId}`);
      return row;
    }
    throw new Error('traceId or impulseId is required');
  }

  return {
    async replay(replay: ReplayOptions): Promise<ReplayResult> {
      const original = toRecord(sourceRow(replay));
      const overrides = replay.overrides ?? {};
      const scopeKey = (overrides.scopeKey ?? original.scopeKey) as ScopeKey;
      const chatType = String(scopeKey).split(':')[1] === 'private' ? 'private' : 'group';
      const network = String(scopeKey).split(':')[0] ?? original.impulse.network;
      const text = overrides.text !== undefined ? overrides.text : original.impulse.text;
      const impulse: UnifiedImpulse = {
        ...original.impulse,
        scopeKey,
        chatType,
        network,
        text,
        ...(overrides.isAtBot !== undefined ? { isAtBot: overrides.isAtBot } : {}),
        ...(overrides.isReplyToBot !== undefined ? { isReplyToBot: overrides.isReplyToBot } : {}),
      };

      const assumptions: string[] = [
        '0-token 预演：不调用 LLM、不派发 effect、不写 turn_traces / atoms / links。',
        '门控为真实实现调用；未在 trace 中留痕的运行时配置（屏蔽词表、冷却起点）按空配置/冷状态处理。',
        'Working Memory 编译只注入人格、核心块、近期现场窗与真实 recall；常驻工具 Schema 未在 trace 中持久化，预演不注入。',
        'Token 为按 chars/4 估算，不是真实 LLM 用量。',
      ];

      const gates: GateTraceEntry[] = [];
      let predictedRoute: ReplayPredictedRoute = 'chat';

      const wake = evaluateWakeGate({
        impulse,
        config: options.gate?.wake ?? {},
        state: wakeStateFor(original),
      });
      gates.push({ node: 'wake_or_pulse_gate', allowed: wake.route === 'chat', reason: wake.reason });
      if (wake.route === 'ignore' || wake.route === 'wait') {
        predictedRoute = 'blocked';
      } else if (wake.route === 'observe') {
        predictedRoute = 'observe';
      } else {
        const knownUser = isKnownUser(options.db, impulse.senderId);
        const governance = evaluateGovernanceGate({
          impulse,
          config: { ...governanceConfigFor(original, scopeKey), ...(options.gate?.governance ?? {}) },
          state: governanceStateFor(original),
          ...(knownUser !== undefined ? { isKnownUser: knownUser } : {}),
        });
        gates.push({
          node: 'governance_gate',
          allowed: governance.route === 'allow',
          reason: governance.reason,
          ...(governance.detail ? { detail: governance.detail } : {}),
        });
        if (governance.route !== 'allow') {
          predictedRoute = 'blocked';
        } else {
          const safety = evaluateSafetyGate({
            impulse,
            config: {
              blockedWords: options.gate?.safety?.blockedWords ?? [],
              ...(options.gate?.safety?.replyText ? { replyText: options.gate.safety.replyText } : {}),
            },
          });
          gates.push({ node: 'safety_gate', allowed: safety.allowed, reason: safety.reason });
          if (!safety.allowed) predictedRoute = 'blocked';
        }
      }

      let recallHits: ReplayRecallHit[] = [];
      let segments: ReplaySegment[] = [];
      let compileError: string | undefined;
      if (predictedRoute === 'chat') {
        const viewer = viewerFor(scopeKey, impulse);
        const recalled = (options.recall ?? createRecallService(options.db)).recall({
          scopeKey,
          viewer,
          text,
          limit: 8,
        });
        recallHits = recalled.hits.map((hit) => ({
          atomId: hit.atomId,
          seq: hit.seq,
          scopeKey: hit.scopeKey,
          content: hit.content,
          score: hit.score,
          paths: hit.paths,
        }));
        const personaId = resolvePersonaId(
          options.db,
          overrides.personaId,
          original.personaId,
          options.personaId,
        );
        if (!personaId) {
          compileError = 'no persona available for working memory preview';
        } else {
          try {
            const frame = (options.workingMemory ?? createWorkingMemoryAssembler(options.db)).assemble({
              personaId,
              tools: [],
              scopeKey,
              viewer,
              current: {
                text,
                receivedAt: impulse.receivedAt,
                atomId: impulse.id,
                ...(impulse.messageId ? { messageId: impulse.messageId } : {}),
                ...(impulse.enrichedText ? { enrichedText: impulse.enrichedText } : {}),
                ...(impulse.quoted ? { quoted: impulse.quoted } : {}),
              },
              autoMemory: recalled.text,
            });
            segments = frame.segments.map((segment) => ({
              index: segment.index,
              name: segment.name,
              chars: segment.chars,
              tokens: estimateTokens(segment.chars),
            }));
          } catch (err) {
            compileError = err instanceof Error ? err.message : String(err);
          }
        }
      }

      const diffs = gateDiffs(original, gates);
      const gateDecisionsChanged = diffs.some(
        (diff) =>
          diff.original?.allowed !== diff.preview?.allowed ||
          (diff.original?.reason ?? '') !== (diff.preview?.reason ?? ''),
      );
      const originalRecallHits = recallHitCount(original);
      const diffSummary: ReplayDiffSummary = {
        originalRoute: original.route,
        predictedRoute,
        routeChanged: effectiveRoute(original) !== predictedRoute,
        originalRecallHits,
        previewRecallHits: recallHits.length,
        recallDelta: recallHits.length - originalRecallHits,
        segments: segmentDiff(original.segmentTokens, segments),
        gateDecisionsChanged,
        gateDiffs: diffs,
      };

      // `fork` 仅作为调用意图标记保留：诚实预演本身不写库，分叉与否都返回同一份只读结果。
      void replay.fork;
      return {
        dryRun: true,
        persisted: false,
        sourceTraceId: original.id,
        predictedRoute,
        gateDecisions: gates,
        segments,
        recallHits,
        diffSummary,
        assumptions,
        ...(compileError ? { compileError } : {}),
      };
    },

    listTraces(scopeKey?: ScopeKey, limit = 100): readonly TurnTraceRecord[] {
      return traces(scopeKey, limit);
    },
  };
}
