import type { StudioApiResponse } from './types.ts';

export function error(status: number, message: string): StudioApiResponse {
  return { status, body: { error: message } };
}

export function matchPath(pattern: string, actual: string): Record<string, string> | undefined {
  const a = pattern.split('/').filter(Boolean);
  const b = actual.split('/').filter(Boolean);
  if (a.length !== b.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < a.length; i += 1) {
    const seg = a[i]!;
    if (seg.startsWith(':')) {
      const decoded = decodePathSegment(b[i]!);
      if (decoded === undefined) return undefined;
      params[seg.slice(1)] = decoded;
    }
    else if (seg !== b[i]) return undefined;
  }
  return params;
}

function decodePathSegment(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return undefined;
    }
    return decoded;
  } catch {
    return undefined;
  }
}

export function hasInvalidPathEncoding(pathname: string): boolean {
  return pathname.split('/').filter(Boolean).some((segment) => decodePathSegment(segment) === undefined);
}
