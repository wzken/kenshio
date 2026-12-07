import { redactLogText } from '../logging/index.ts';
import type { EndpointConfig } from './catalog.ts';

const SENSITIVE_HEADER_RE = /(?:authorization|api[-_]?key|token|secret|credential|cookie|session)/i;
const MIN_SECRET_LENGTH = 8;

export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_RE.test(name);
}

/** Exact credential values for one endpoint, including sensitive custom headers and URL userinfo. */
export function endpointSecretValues(endpoint: EndpointConfig, minLength = MIN_SECRET_LENGTH): string[] {
  const secrets = new Set<string>();
  const addSecret = (raw: unknown): void => {
    if (typeof raw !== 'string') return;
    const value = raw.trim();
    if (value.length < minLength) return;
    secrets.add(value);
    const bearer = /^Bearer\s+(.+)$/i.exec(value);
    if (bearer?.[1] && bearer[1].length >= minLength) secrets.add(bearer[1]);
  };
  addSecret(endpoint.apiKey);
  addSecret(endpoint.accessToken);
  for (const [name, value] of Object.entries(endpoint.headers ?? {})) {
    if (isSensitiveHeaderName(name)) addSecret(value);
  }
  try {
    const url = new URL(endpoint.baseUrl);
    addSecret(url.username);
    addSecret(url.password);
    addSecret(decodeURIComponent(url.username));
    addSecret(decodeURIComponent(url.password));
  } catch {
    // Invalid base URLs are reported elsewhere; they carry no parseable userinfo here.
  }
  return [...secrets].sort((left, right) => right.length - left.length);
}

/** Remove exact endpoint credentials before applying the generic log scrubber. */
export function redactUpstreamText(raw: unknown, secrets: readonly string[] = []): string {
  let text = String(raw ?? '');
  for (const secret of secrets) {
    if (!secret) continue;
    text = text.split(secret).join('[REDACTED]');
  }
  return redactLogText(text);
}
