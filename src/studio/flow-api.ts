import type { Database } from 'better-sqlite3';
import { error, hasInvalidPathEncoding, matchPath, registerStudioRoutes, SCOPE_RE, text } from './routes.ts';
import type { StudioApi, StudioRouteSpec } from './types.ts';
import type { Context, ExplicitStateGraph, RecallService, ReplayOptions, ScopeKey, TurnTraceRecord, WorkingMemoryAssembler } from '../contracts.ts';
import { createReplayService } from '../engine/replay.ts';

export const FLOW_ROUTES: readonly StudioRouteSpec[] = Object.freeze([
  { method: 'GET', path: '/api/cognitive/topology', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/traces', auth: 'session', csrf: 'none' },
  { method: 'GET', path: '/api/cognitive/traces/:id', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/traces/:id/fork', auth: 'session', csrf: 'same-origin' },
] satisfies StudioRouteSpec[]);

const CLAMP = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
};

function likePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

const TRACE_OUTCOME_ALIASES: Record<string, readonly string[]> = {
  ok: ['committed'],
  error: ['failed'],
  observe: ['observed'],
  blocked: ['blocked'],
  committed: ['committed'],
  observed: ['observed'],
  failed: ['failed'],
  replayed: ['replayed'],
};
const TRACE_ROUTES = new Set(['chat', 'observe', 'pulse', 'slash', 'replay']);

/** 预演覆写只接受可解释的模拟条件；非法字段直接 400，不静默忽略。 */
function sanitizeReplayOverrides(raw: unknown): { overrides: NonNullable<ReplayOptions['overrides']> } | { error: string } {
  if (raw === undefined || raw === null) return { overrides: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'overrides must be an object' };
  const input = raw as Record<string, unknown>;
  const overrides: NonNullable<ReplayOptions['overrides']> = {};
  if (input.text !== undefined) {
    if (typeof input.text !== 'string') return { error: 'overrides.text must be a string' };
    if (input.text.length > 4000) return { error: 'overrides.text is too long (max 4000)' };
    overrides.text = input.text;
  }
  for (const key of ['isAtBot', 'isReplyToBot'] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') return { error: `overrides.${key} must be boolean` };
    overrides[key] = input[key] as boolean;
  }
  if (input.scopeKey !== undefined) {
    if (typeof input.scopeKey !== 'string' || !SCOPE_RE.test(input.scopeKey)) {
      return { error: 'overrides.scopeKey is invalid' };
    }
    overrides.scopeKey = input.scopeKey as ScopeKey;
  }
  if (input.personaId !== undefined) {
    if (typeof input.personaId !== 'string' || !input.personaId.trim() || input.personaId.length > 128) {
      return { error: 'overrides.personaId is invalid' };
    }
    overrides.personaId = input.personaId.trim();
  }
  if (input.parameters !== undefined) {
    if (!input.parameters || typeof input.parameters !== 'object' || Array.isArray(input.parameters)) {
      return { error: 'overrides.parameters must be an object' };
    }
    overrides.parameters = input.parameters as Record<string, unknown>;
  }
  return { overrides };
}

function traceFromRow(row: Record<string, unknown>): TurnTraceRecord {
  return {
    id: String(row.id),
    impulseId: String(row.impulse_id),
    scopeKey: String(row.scope_key) as ScopeKey,
    route: String(row.route) as TurnTraceRecord['route'],
    nodePath: JSON.parse(String(row.node_path)) as TurnTraceRecord['nodePath'],
    segmentTokens: JSON.parse(String(row.segment_tokens)) as TurnTraceRecord['segmentTokens'],
    promptTokens: Number(row.prompt_tokens),
    completionTokens: Number(row.completion_tokens),
    cachedTokens: Number(row.cached_tokens),
    ...(row.recall_debug ? { recallDebug: JSON.parse(String(row.recall_debug)) as TurnTraceRecord['recallDebug'] } : {}),
    gateDecisions: JSON.parse(String(row.gate_decisions)) as TurnTraceRecord['gateDecisions'],
    effects: JSON.parse(String(row.effects)) as TurnTraceRecord['effects'],
    impulse: JSON.parse(String(row.impulse_json)) as TurnTraceRecord['impulse'],
    ...(row.persona_id ? { personaId: String(row.persona_id) } : {}),
    parameters: JSON.parse(String(row.parameters_json)) as Record<string, unknown>,
    outcome: String(row.outcome) as TurnTraceRecord['outcome'],
    ...(row.error ? { error: String(row.error) } : {}),
    startedAt: Number(row.started_at),
    finishedAt: Number(row.finished_at),
  };
}


export function createFlowApi(options: {
  db: Database;
  graph: ExplicitStateGraph;
  recall?: RecallService;
  workingMemory?: WorkingMemoryAssembler;
}): StudioApi {
  const { db, graph } = options;
  const routes = FLOW_ROUTES;
  return {
    routes,
    async handle(request) {
      if (hasInvalidPathEncoding(request.path)) return error(400, 'invalid path encoding');
      const route = routes.find((item) => item.method === request.method && matchPath(item.path, request.path));
      if (!route) return error(404, 'route not found');
      const params = matchPath(route.path, request.path) ?? {};
      switch (`${route.method} ${route.path}`) {
        case 'GET /api/cognitive/topology':
          return { status: 200, body: { topology: graph.topology } };
        case 'GET /api/cognitive/traces': {
          const scopeKey = text(request.query?.scopeKey);
          if (scopeKey && !SCOPE_RE.test(scopeKey)) return error(400, 'invalid scopeKey');
          const route = text(request.query?.route).trim();
          if (route && !TRACE_ROUTES.has(route)) return error(400, 'invalid route');
          const outcomeFilter = text(request.query?.outcome).trim();
          const outcomes = outcomeFilter ? TRACE_OUTCOME_ALIASES[outcomeFilter] : undefined;
          if (outcomeFilter && !outcomes) return error(400, 'invalid outcome');
          const q = text(request.query?.q).trim().slice(0, 200);
          const limit = CLAMP(request.query?.limit, 1, 200, 50);
          const offset = CLAMP(request.query?.offset, 0, 100_000, 0);
          const conditions: string[] = [];
          const values: unknown[] = [];
          if (scopeKey) {
            conditions.push('scope_key = ?');
            values.push(scopeKey);
          }
          if (route) {
            conditions.push('route = ?');
            values.push(route);
          }
          if (outcomes && outcomes.length > 0) {
            conditions.push(`outcome IN (${outcomes.map(() => '?').join(',')})`);
            values.push(...outcomes);
          }
          if (q) {
            const pattern = likePattern(q);
            conditions.push(`(impulse_json LIKE ? ESCAPE '\\' OR COALESCE(error, '') LIKE ? ESCAPE '\\' OR route LIKE ? ESCAPE '\\')`);
            values.push(pattern, pattern, pattern);
          }
          const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
          const rows = db
            .prepare(`SELECT * FROM turn_traces ${where} ORDER BY started_at DESC LIMIT ? OFFSET ?`)
            .all(...values, limit, offset) as Array<Record<string, unknown>>;
          const total = Number(
            (db.prepare(`SELECT COUNT(*) AS c FROM turn_traces ${where}`).get(...values) as { c: number }).c,
          );
          const items = rows.map(traceFromRow);
          return { status: 200, body: { items, total, limit, offset } };
        }
        case 'GET /api/cognitive/traces/:id': {
          const row = db.prepare('SELECT * FROM turn_traces WHERE id = ?').get(params.id) as Record<string, unknown> | undefined;
          return row ? { status: 200, body: { trace: traceFromRow(row) } } : error(404, 'trace not found');
        }
        case 'POST /api/cognitive/traces/:id/fork': {
          const row = db.prepare('SELECT * FROM turn_traces WHERE id = ?').get(params.id) as Record<string, unknown> | undefined;
          if (!row) return error(404, 'trace not found');
          const body = request.body ?? {};
          const sanitized = sanitizeReplayOverrides(body.overrides);
          if ('error' in sanitized) return error(400, sanitized.error);
          // 精确 traceId 定位源轨迹：同一 impulse 的分叉链不会因为"最新一条"而自我漂移。
          const result = await createReplayService({
            db,
            ...(options.recall ? { recall: options.recall } : {}),
            ...(options.workingMemory ? { workingMemory: options.workingMemory } : {}),
          }).replay({
            traceId: String(row.id),
            fork: true,
            overrides: sanitized.overrides,
          });
          return { status: 200, body: result };
        }
        default:
          return error(404, 'route not found');
      }
    },
  };
}

export function registerFlowStudio(ctx: Context, graph: ExplicitStateGraph): void {
  registerStudioRoutes(ctx, 'turn-runtime', FLOW_ROUTES, () => createFlowApi({
    db: ctx.storage.db,
    graph,
    recall: ctx.get('recall'),
    workingMemory: ctx.get('workingMemory'),
  }));
}
