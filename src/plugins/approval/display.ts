import type { ApprovalDiffEntry } from '../../contracts.ts';
import { redactLogText } from '../logging/index.ts';

const REDACTED = '[REDACTED]';
const CREDENTIAL_FIELD = /(?:password|passwd|passphrase|pwd|secret|token|apikey|accesskey|privatekey|authorization|credential|2fa|twofactor|totp|otpseed|otpcode|recoverycode|cookie)/i;

function sensitiveField(key: string): boolean {
  return CREDENTIAL_FIELD.test(key.replace(/[^a-z0-9]/gi, ''));
}

export function approvalText(value: unknown, limit = 500): string {
  if (typeof value !== 'string') return '';
  return redactLogText(value)
    .replace(/("[^"]+"|[\w.-]+)(\s*[:=]\s*)("(?:[^"\\]|\\.)*(?:"|$)|'[^']*(?:'|$)|[^\s,;&}]+)/g,
      (entry, field: string, separator: string) =>
        sensitiveField(field) ? `${field}${separator}${REDACTED}` : entry)
    .replace(/(-----BEGIN [^-\r\n]*PRIVATE KEY-----)[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, REDACTED)
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{25,}\b/g, REDACTED)
    .replace(/\b(https?:\/\/)[^\s/]+:[^\s/@]+@/gi, `$1${REDACTED}@`)
    .slice(0, limit);
}

/** Copy the JSON-shaped display data without retaining mutable input or secret fields. */
export function approvalValue(value: unknown, depth = 0): unknown {
  if (value == null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return approvalText(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object' || depth >= 6) return REDACTED;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => approvalValue(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 50).flatMap(([key, item]) => {
    if (sensitiveField(key)) return [];
    return [[approvalText(key, 120), approvalValue(item, depth + 1)]];
  }));
}

export function approvalDiff(diff: readonly ApprovalDiffEntry[]): ApprovalDiffEntry[] {
  return diff.flatMap(({ field, before, after }) => sensitiveField(field) ? [] : [{
    field: approvalText(field, 120),
    before: approvalValue(before),
    after: approvalValue(after),
  }]);
}
