import { isDeepStrictEqual } from 'node:util';
import type { ApprovalDiffEntry } from '../../contracts.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function mergePatch(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const entries = Object.entries(patch).map(([key, value]) => {
    const previous = Object.hasOwn(base, key) ? base[key] : undefined;
    return [key, isRecord(value) && isRecord(previous) ? mergePatch(previous, value) : value];
  });
  return { ...base, ...Object.fromEntries(entries) };
}

export function configDiff(before: Record<string, unknown>, after: Record<string, unknown>, prefix = ''): ApprovalDiffEntry[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => {
    const previous = before[key];
    const next = after[key];
    if (isDeepStrictEqual(previous, next)) return [];
    const field = prefix + key;
    if (isRecord(previous) && isRecord(next)) return configDiff(previous, next, `${field}.`);
    return [{ field, before: previous ?? null, after: next ?? null }];
  });
}

export function previewValue(value: unknown): string {
  const json = JSON.stringify(value) ?? 'null';
  // Keep rendering single-line and prevent configured strings from injecting Markdown fences or directional controls.
  const safe = json.replace(/[`\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`);
  return safe.length <= 180 ? safe : `${safe.slice(0, 179)}…`;
}
