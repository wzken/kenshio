import { redactLogText } from '../logging/index.ts';
import type { EndpointConfig } from './catalog.ts';

const MIN_SECRET_LENGTH = 8;
const SENSITIVE_HEADER_RE = /(?:authorization|api[-_]?key|token|secret|credential|cookie|session)/i;

function addSecret(target: Set<string>, raw: unknown): void {
  if (typeof raw !== 'string') return;
  const value = raw.trim();
  if (value.length < MIN_SECRET_LENGTH) return;
  target.add(value);
  const bearer = /^Bearer\s+(.+)$/i.exec(value);
  if (bearer?.[1] && bearer[1].length >= MIN_SECRET_LENGTH) target.add(bearer[1]);
}

/** Exact credential values for one endpoint, including sensitive custom headers and URL userinfo. */
export function endpointSecretValues(endpoint: EndpointConfig): string[] {
  const secrets = new Set<string>();
  addSecret(secrets, endpoint.apiKey);
  addSecret(secrets, endpoint.accessToken);
  for (const [name, value] of Object.entries(endpoint.headers ?? {})) {
    if (SENSITIVE_HEADER_RE.test(name)) addSecret(secrets, value);
  }
  try {
    const url = new URL(endpoint.baseUrl);
    addSecret(secrets, decodeURIComponent(url.username));
    addSecret(secrets, decodeURIComponent(url.password));
  } catch {
    // Invalid base URLs are reported elsewhere; they carry no parseable userinfo here.
  }
  return [...secrets].sort((left, right) => right.length - left.length);
}

/** Remove exact endpoint credentials before applying the generic log scrubber. */
export function redactUpstreamText(raw: unknown, secrets: readonly string[] = []): string {
  let text = String(raw ?? '');
  for (const secret of secrets) {
    if (secret.length < MIN_SECRET_LENGTH) continue;
    text = text.split(secret).join('[REDACTED]');
  }
  return redactLogText(text);
}
