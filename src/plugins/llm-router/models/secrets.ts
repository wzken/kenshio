import { SECRET_PLACEHOLDER } from '../../../plugin-kit.ts';
import { isSensitiveHeaderName } from '../redaction.ts';
import { fail, has, plain, type Obj } from './shared.ts';

export const MASKED_API_KEY = SECRET_PLACEHOLDER;
export const MASKED_SECRET = SECRET_PLACEHOLDER;
export { isSensitiveHeaderName };

const URL_USERINFO_SENTINEL = encodeURIComponent(MASKED_SECRET);

export function maskBaseUrlForView(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  if (URL.canParse(raw)) {
    const url = new URL(raw);
    if (!url.username && !url.password) return raw;
    url.username = URL_USERINFO_SENTINEL;
    url.password = '';
    return url.href;
  }
  return '';
}

export function mergeBaseUrlSentinel(incoming: string, previous: unknown): string {
  if (!URL.canParse(incoming)) return incoming;
  const url = new URL(incoming);
  if (url.username !== URL_USERINFO_SENTINEL && url.password !== URL_USERINFO_SENTINEL) return incoming;
  // A round trip may preserve userinfo only on the exact saved URL.
  if (typeof previous !== 'string' || !URL.canParse(previous)) {
    fail(400, 'Invalid source: masked baseUrl credentials require the matching saved URL');
  }
  const savedUrl = new URL(previous);
  if (
    savedUrl.username === URL_USERINFO_SENTINEL ||
    savedUrl.password === URL_USERINFO_SENTINEL ||
    url.href !== maskBaseUrlForView(previous)
  ) {
    fail(400, 'Invalid source: masked baseUrl credentials require the matching saved URL');
  }
  return previous;
}

export function maskHeadersForView(headers: Record<string, string>): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    masked[name] = isSensitiveHeaderName(name) && value ? MASKED_SECRET : value;
  }
  return masked;
}

export function stringRecord(raw: unknown): Record<string, string> | undefined {
  if (!plain(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) if (typeof value === 'string') out[key] = value;
  return Object.keys(out).length > 0 ? out : undefined;
}

function lookupHeader(
  headers: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (has(headers, name) && typeof headers[name] === 'string') return headers[name] as string;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === 'string') return value;
  }
  return undefined;
}

export function mergeHeaderSentinels(
  incoming: Record<string, string>,
  previous: Record<string, string> | undefined,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value !== MASKED_SECRET) {
      merged[name] = value;
      continue;
    }
    const previousValue = lookupHeader(previous, name);
    if (typeof previousValue !== 'string') {
      fail(
        400,
        `Invalid source: header "${name}" is the keep-sentinel value but no saved header exists to keep`,
      );
    }
    merged[name] = previousValue;
  }
  return merged;
}

export function maskEndpointsPayloadForView(payload: unknown): unknown {
  if (!plain(payload) || !Array.isArray(payload.endpoints)) return payload;
  return {
    ...payload,
    endpoints: payload.endpoints.map((endpoint) => {
      if (!plain(endpoint)) return endpoint;
      const next: Obj = { ...endpoint };
      for (const field of ['apiKey', 'accessToken'] as const) {
        if (typeof next[field] === 'string' && next[field]) next[field] = MASKED_SECRET;
      }
      if (has(next, 'baseUrl')) next.baseUrl = maskBaseUrlForView(next.baseUrl);
      if (plain(next.headers)) {
        const headers: Obj = {};
        for (const [name, value] of Object.entries(next.headers)) {
          headers[name] =
            typeof value === 'string' && value && isSensitiveHeaderName(name)
              ? MASKED_SECRET
              : value;
        }
        next.headers = headers;
      }
      return next;
    }),
  };
}

export function mergeEndpointSecretsForWrite(
  incoming: Obj[],
  previousEndpoints: Obj[],
): Obj[] {
  const previousById = new Map<string, Obj>();
  for (const endpoint of previousEndpoints) {
    if (typeof endpoint.id === 'string') previousById.set(endpoint.id, endpoint);
  }
  return incoming.map((raw) => {
    const previous = typeof raw.id === 'string' ? previousById.get(raw.id) : undefined;
    const next: Obj = { ...raw };
    for (const field of ['apiKey', 'accessToken'] as const) {
      if (next[field] !== MASKED_SECRET) continue;
      const saved = previous?.[field];
      if (typeof saved === 'string' && saved && saved !== MASKED_SECRET) next[field] = saved;
      else delete next[field];
    }
    if (typeof next.baseUrl === 'string') next.baseUrl = mergeBaseUrlSentinel(next.baseUrl, previous?.baseUrl);
    if (plain(next.headers)) {
      const previousHeaders = previous && plain(previous.headers) ? previous.headers : undefined;
      const headers: Obj = {};
      for (const [name, value] of Object.entries(next.headers)) {
        if (value !== MASKED_SECRET) {
          headers[name] = value;
          continue;
        }
        const previousValue = lookupHeader(previousHeaders, name);
        if (previousValue !== undefined) headers[name] = previousValue;
      }
      next.headers = headers;
    }
    return next;
  });
}
