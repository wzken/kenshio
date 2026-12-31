import { normalizeProactiveConfig, type ProactiveConfig } from '../contracts.ts';

export function sanitizeProactiveConfig(raw: unknown): { config: ProactiveConfig } | { error: string } {
  if (raw === undefined) return { error: 'config required' };
  try { return { config: normalizeProactiveConfig(raw) }; }
  catch (error) { return { error: error instanceof Error ? error.message : 'invalid proactive config' }; }
}
