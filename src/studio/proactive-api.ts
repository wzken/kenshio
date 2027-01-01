import type { Database } from 'better-sqlite3';
import { error, hasInvalidPathEncoding, matchPath, registerStudioRoutes, SCOPE_RE, text, viewerFor } from './routes.ts';
import type { StudioApi, StudioRouteSpec } from './types.ts';
import { normalizeProactiveConfig, type CognitiveLedger, type Context, type ScopeKey } from '../contracts.ts';
import { changesParticipation, proactiveVersion, sanitizeProactiveConfig } from '../engine/proactive/config.ts';
import { socialEnabled } from '../engine/social-control.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import { newGroupDefaults } from '../shared/group-defaults.ts';
import type { createProactiveConfigStore } from '../ledger/proactive-config.ts';

type ProactiveConfigStore = ReturnType<typeof createProactiveConfigStore>;

export const PROACTIVE_ROUTES: readonly StudioRouteSpec[] = Object.freeze([
  { method: 'GET', path: '/api/cognitive/proactive', auth: 'session', csrf: 'none' },
  { method: 'PUT', path: '/api/cognitive/proactive', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/followups', auth: 'session', csrf: 'none' },
] satisfies StudioRouteSpec[]);

export function createProactiveApi(db: Database, privacy: CognitiveLedger['privacy'], proactive: ProactiveConfigStore): StudioApi {
  const routes = PROACTIVE_ROUTES;
  return {
    routes,
    async handle(request) {
      if (hasInvalidPathEncoding(request.path)) return error(400, 'invalid path encoding');
      const route = routes.find((item) => item.method === request.method && matchPath(item.path, request.path));
      if (!route) return error(404, 'route not found');
      switch (`${route.method} ${route.path}`) {
        case 'GET /api/cognitive/proactive': {
          const scopeKey = text(request.query?.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const viewer = viewerFor(scopeKey as ScopeKey);
          const clause = privacy.clause(viewer, 'a');
          const { stored: config, effective, version } = proactive.get(scopeKey as ScopeKey);
          const feedbackRows = db.prepare(
            "SELECT status, COUNT(*) AS count FROM proactive_feedback WHERE scope_key = ? GROUP BY status",
          ).all(scopeKey) as Array<{ status: string; count: number }>;
          const latest = db.prepare(
            `SELECT value_multiplier FROM proactive_feedback
             WHERE scope_key = ? AND action_tier != 'react'
             ORDER BY delivered_at DESC, id DESC LIMIT 1`,
          ).get(scopeKey) as { value_multiplier: number } | undefined;
          const lastAction = db.prepare(
            `SELECT action_tier FROM proactive_feedback
             WHERE scope_key = ? ORDER BY delivered_at DESC, id DESC LIMIT 1`,
          ).get(scopeKey) as { action_tier: string } | undefined;
          const now = Date.now();
          const lastHuman = db.prepare(
            `SELECT a.created_at FROM atoms a
             WHERE a.scope_key = ? AND a.kind = 'utterance' AND a.author_id IS NOT NULL AND ${clause.sql}
             ORDER BY a.seq DESC LIMIT 1`,
          ).get(scopeKey, ...clause.params) as { created_at: number } | undefined;
          const lastBot = db.prepare(
            `SELECT a.created_at FROM atoms a
             WHERE a.scope_key = ? AND a.kind = 'utterance' AND json_valid(a.meta)
               AND json_extract(a.meta, '$.source') = 'reply.send' AND ${clause.sql}
             ORDER BY a.seq DESC LIMIT 1`,
          ).get(scopeKey, ...clause.params) as { created_at: number } | undefined;
          const quota = db.prepare(
            `SELECT
               SUM(CASE WHEN action_tier != 'react' AND delivered_at >= ? THEN 1 ELSE 0 END) AS lastHour,
               SUM(CASE WHEN action_tier != 'react' AND delivered_at >= ? THEN 1 ELSE 0 END) AS lastDay,
               SUM(CASE WHEN action_tier != 'react' AND status = 'sent' AND delivered_at >= ? THEN 1 ELSE 0 END) AS unanswered,
                SUM(CASE WHEN action_tier = 'react' AND delivered_at >= ? THEN 1 ELSE 0 END) AS reactDay,
                MAX(CASE WHEN action_tier != 'react' THEN delivered_at END) AS lastProactive,
                SUM(CASE WHEN status = 'hushed' AND delivered_at >= ? THEN 1 ELSE 0 END) AS hushedDay
             FROM proactive_feedback WHERE scope_key = ?`,
          ).get(
            now - 3_600_000,
            now - 86_400_000,
            now - 86_400_000,
            now - 86_400_000,
            now - 86_400_000,
            scopeKey,
          ) as {
            lastHour: number | null;
            lastDay: number | null;
            unanswered: number | null;
            reactDay: number | null;
            lastProactive: number | null;
            hushedDay: number | null;
          } | undefined;
          const cooldown = Math.max(0, effective.cooldownMinutes ?? 30);
          const minSilence = Math.max(0, effective.followUp?.minSilenceMinutes ?? 20);
          const live = viewer.chatType === 'group' && (effective.participation === 'natural' || effective.participation === 'lively');
          const nextAllowedAt = live
            ? Math.max(now, (quota?.lastProactive ?? 0) + cooldown * 60_000, effective.suppressedUntil ?? 0)
            : Math.max(now, (lastBot?.created_at ?? 0) + cooldown * 60_000, (lastHuman?.created_at ?? 0) + minSilence * 60_000);
          const directiveRows = db.prepare(
            `SELECT a.id, a.directive_json FROM atoms a
             WHERE a.scope_key = ? AND a.kind = 'directive' AND a.is_active = 1 AND ${clause.sql}
             ORDER BY a.seq DESC LIMIT 10`,
          ).all(scopeKey, ...clause.params) as Array<{ id: string; directive_json: string | null }>;
          const pendingDirectives = directiveRows.map((row) => {
            let directive: Record<string, unknown> = {};
            try { directive = row.directive_json ? JSON.parse(row.directive_json) as Record<string, unknown> : {}; } catch { directive = {}; }
            return {
              atomId: row.id,
              dueAt: Number(directive.dueAt ?? 0),
              reason: String(directive.reason ?? '跟进'),
              status: String(directive.status ?? 'pending'),
            };
          }).filter((item) => item.status === 'pending' || item.status === 'sending');
          return {
            status: 200,
            body: {
              config,
              version: proactiveVersion(scopeKey as ScopeKey, version),
              runtimeEnabled: socialEnabled(db),
              feedback: {
                sent: feedbackRows.find((row) => row.status === 'sent')?.count ?? 0,
                replied: feedbackRows.find((row) => row.status === 'replied')?.count ?? 0,
                ignored: feedbackRows.find((row) => row.status === 'ignored')?.count ?? 0,
                hushed: feedbackRows.find((row) => row.status === 'hushed')?.count ?? 0,
                valueMultiplier: latest?.value_multiplier ?? 1,
              },
              telemetry: {
                valueMultiplier: latest?.value_multiplier ?? 1,
                lastHumanAt: lastHuman?.created_at ?? null,
                lastBotAt: lastBot?.created_at ?? null,
                unansweredCount: Number(quota?.unanswered ?? 0),
                sentLastHour: Number(quota?.lastHour ?? 0),
                sentLast24h: Number(quota?.lastDay ?? 0),
                hourlyQuota: Math.max(0, effective.hourlyQuota ?? 3),
                dailyQuota: Math.max(0, effective.dailyQuota ?? 12),
                nextAllowedAt,
                pendingDirectives,
                hushedCount24h: Number(quota?.hushedDay ?? 0),
                reactSentLast24h: Number(quota?.reactDay ?? 0),
                reactDailyQuota: Math.max(0, effective.actions?.reactDailyQuota ?? 15),
                suppressedUntil: config?.suppressedUntil ?? null,
                lastActionTier: lastAction?.action_tier ?? null,
              },
            },
          };
        }
        case 'PUT /api/cognitive/proactive': {
          const body = request.body ?? {};
          const scopeKey = text(body.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          let config = body.config;
          if (config !== null && typeof config === 'object' && !Array.isArray(config)) {
            // Studio has always discarded these retired top-level controls on save.
            const { mode: _mode, motivations: _motivations, minSilenceMinutes: _minSilenceMinutes, ...current } = config as Record<string, unknown>;
            config = current;
          }
          const sanitized = sanitizeProactiveConfig(config);
          if ('error' in sanitized) return error(400, sanitized.error);
          const key = scopeKey as ScopeKey;
          const mode = sanitized.config.participation;
          const scope = parseScopeKey(key);
          if (mode !== undefined && (scope?.chatType !== 'group' || scope.network === 'persona' || key.length > 512)) {
            return error(400, '相处方式只适用于群聊');
          }
          if (body.resetTimezone !== undefined && (body.resetTimezone !== true || sanitized.config.timezone !== undefined)) {
            return error(400, '请仅选择一个时区或跟随系统设置');
          }
          return db.transaction(() => {
            const { version, stored, effective } = proactive.get(key);
            // A write with no version is create-only and cannot opt into social participation.
            if ((version || mode !== undefined || body.version !== undefined)
              && body.version !== proactiveVersion(key, version)) return error(409, '主动策略已变化，请刷新后重试');
            // The mode is replaceable, but a sparse mode change cannot erase a
            // stricter quota, an active hush, or a previous explicit opt-out.
            const base = stored && (mode || stored.participation)
              ? { ...stored, participation: undefined, timezone: body.resetTimezone ? undefined : stored.timezone }
              : !stored ? newGroupDefaults(mode) : undefined;
            const next = base ? normalizeProactiveConfig(config, base) : sanitized.config;
            if (changesParticipation(key, effective, next) && body.confirmParticipation !== true) {
              return error(400, '请确认本群相处方式及启用范围');
            }
            if (!proactive.replace(key, next, version)) return error(409, '主动策略已变化，请刷新后重试');
            return { status: 200, body: { config: next, version: proactiveVersion(key, proactive.get(key).version) } };
          }).immediate();
        }
        case 'GET /api/cognitive/followups': {
          const scopeKey = text(request.query?.scopeKey);
          if (!SCOPE_RE.test(scopeKey)) return error(400, 'scopeKey is required');
          const viewer = viewerFor(scopeKey as ScopeKey);
          const clause = privacy.clause(viewer, 'a');
          const rows = db.prepare(
            `SELECT * FROM atoms a
             WHERE a.kind = 'directive' AND a.scope_key = ? AND ${clause.sql}
             ORDER BY a.created_at DESC`,
          ).all(scopeKey, ...clause.params) as Array<Record<string, unknown>>;
          const items = rows.flatMap((row) => {
            try {
              const directive = JSON.parse(String(row.directive_json)) as Record<string, unknown>;
              if (directive.kind !== 'followup') return [];
              return [{
                atomId: String(row.id),
                dueAt: Number(directive.dueAt ?? 0),
                reason: String(directive.reason ?? ''),
                status: String(directive.status ?? 'pending'),
                visibility: row.visibility,
                createdAt: Number(row.created_at),
              }];
            } catch { return []; }
          });
          return { status: 200, body: { items } };
        }
        default:
          return error(404, 'route not found');
      }
    },
  };
}

export function registerProactiveStudio(ctx: Context, store: ProactiveConfigStore): void {
  registerStudioRoutes(ctx, 'proactive-runtime', PROACTIVE_ROUTES, () => createProactiveApi(ctx.storage.db, ctx.cognitive.privacy, store));
}
