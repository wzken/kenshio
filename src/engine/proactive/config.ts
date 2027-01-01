import { createHash } from 'node:crypto';
import { normalizeProactiveConfig, type ProactiveConfig } from '../contracts.ts';
import type { ScopeKey } from '../../ledger/contracts.ts';

/** Opaque, scope-bound snapshot; the store's atomic replace remains authoritative. */
export function proactiveVersion(scopeKey: ScopeKey, version?: { config_json: string; updated_at: number }): string {
  return createHash('sha256').update(JSON.stringify([scopeKey, version?.updated_at, version?.config_json])).digest('hex');
}

export function changesParticipation(scope: ScopeKey, before: ProactiveConfig, after: ProactiveConfig): boolean {
  return before.participation !== after.participation || (after.participation !== undefined && (
    (!before.enabled && after.enabled) || (!before.allowedScopes.includes(scope) && after.allowedScopes.includes(scope))));
}

export function sanitizeProactiveConfig(raw: unknown): { config: ProactiveConfig } | { error: string } {
  if (raw === undefined) return { error: 'config required' };
  try { return { config: normalizeProactiveConfig(raw) }; }
  catch (error) { return { error: error instanceof Error ? error.message : 'invalid proactive config' }; }
}
