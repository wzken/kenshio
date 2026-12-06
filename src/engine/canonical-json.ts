function normalizeForCanonicalJson(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    const out = value.map((item) => normalizeForCanonicalJson(item, seen));
    seen.delete(value);
    return out;
  }

  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = normalizeForCanonicalJson((value as Record<string, unknown>)[key], seen);
  }
  seen.delete(value);
  return out;
}

/** 深键排序的稳定 JSON：对象键顺序不影响同参判断。 */
export function canonicalJson(value: unknown): string {
  const normalized = normalizeForCanonicalJson(value, new Set());
  return JSON.stringify(normalized) ?? 'null';
}
