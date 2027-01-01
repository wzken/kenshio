import type { Context, PrivacyViewer, ScopeKey } from '../contracts.ts';
import { parseScopeKey, SAFE_SCOPE_KEY_RE } from '../ledger/privacy.ts';
import type { StudioApi, StudioApiResponse, StudioRouteSpec } from './types.ts';

export const SCOPE_RE = SAFE_SCOPE_KEY_RE;
export const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export function viewerFor(scopeKey: ScopeKey): PrivacyViewer {
  const scope = parseScopeKey(scopeKey);
  if (!scope) throw new Error('Invalid Studio scopeKey');
  return { scopeKey, network: scope.network, chatType: scope.chatType };
}

export function registerStudioRoutes(ctx: Context, owner: string, routes: readonly StudioRouteSpec[], getApi: () => StudioApi): void {
  for (const route of routes) {
    ctx.webui.registerRoute(owner, route.method, route.path, async (request, response) => {
      if (response.destroyed || response.writableEnded) return;
      const pathname = route.path.replace(/:([A-Za-z][A-Za-z0-9]*)/g, (_, key: string) => encodeURIComponent(request.params?.[key] ?? ''));
      // IncomingMessage closes after a normal body read. Only a premature response close cancels work.
      const controller = new AbortController();
      const disconnected = () => { if (!response.writableEnded) controller.abort(); };
      response.once?.('close', disconnected);
      try {
        const result = await getApi().handle({
          method: route.method,
          path: pathname,
          query: request.query,
          body: request.body,
          headers: request.headers,
          signal: controller.signal,
        });
        if (controller.signal.aborted || response.destroyed || response.writableEnded) return;
        response.writeHead?.(result.status, { 'Content-Type': 'application/json', ...result.headers });
        response.end?.(JSON.stringify(result.body));
      } finally {
        response.off?.('close', disconnected);
      }
    });
  }
}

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
