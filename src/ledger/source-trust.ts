import type { MemorySourceTrust } from '../contracts.ts';

const RANKS: Record<MemorySourceTrust, number> = {
  admin_explicit: 4,
  inbound_private: 4,
  inbound_group: 3,
  model_or_third_party: 2,
  external_tool: 1,
};

export function isMemorySourceTrust(value: unknown): value is MemorySourceTrust {
  return typeof value === 'string' && Object.hasOwn(RANKS, value);
}

export function sourceTrustRank(value: unknown): number {
  return isMemorySourceTrust(value) ? RANKS[value] : RANKS.model_or_third_party;
}

export function persistedClaimTrustRank(meta: Record<string, unknown>): number {
  if (meta.sourceTrust === undefined && meta.manual === true && meta.source === 'studio') return RANKS.admin_explicit;
  return sourceTrustRank(meta.sourceTrust);
}

export function memoryMeta(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
