import type http from 'node:http';
import path from 'node:path';
import type { Context, ExtPage, PluginManagerService } from '../../contracts.ts';
import { disabledTelegramStatus, testTelegramConnection } from '../adapter-telegram/index.ts';
import { getPublicSystemSettings, writeJsonAtomic, type WebuiAuthManager } from './auth-session.ts';
import { handleConsoleRoutes } from './console-routes.ts';
import { handleExtRoute, sendBodyError } from './ext-routes.ts';
import {
  readJsonBody, readJsonFile, safeDecodeURIComponent, sendJson, matchRoute, normalizeRouteSegments,
  type LogEntry, type RegisteredAction, type RegisteredRoute,
} from './http-utils.ts';
import { readModelsView } from './models-store.ts';
import { assertSafePluginFile } from './plugin-targets.ts';
import { SnapshotNotFoundError } from './plugin-utils.ts';
import { handleApprovalRoutes } from './approval-routes.ts';
import { handleJobRoutes } from './job-routes.ts';
import { COGNITIVE_ROUTES } from '../../studio/cognitive-api.ts';
import { memoryStudioRouteOwner } from '../../studio/memory-registration.ts';
import { hasInvalidPathEncoding, matchPath } from '../../studio/routes.ts';

export { compileRoute, sendJson, type LogEntry, type RegisteredAction, type RegisteredRoute } from './http-utils.ts';

/** 管理员白名单上限：防止一次请求把 admins.json 撑成巨型文件。 */
const MAX_ADMINS = 1000;

export interface ApiContext {
  ownerCtx: Context;
  rootDir?: string;
  dataDir: string;
  auth: WebuiAuthManager;
  pluginManager: PluginManagerService;
  pages: Map<string, ExtPage>;
  routes: RegisteredRoute[];
  actions: RegisteredAction[];
  logs: LogEntry[];
  sseLogClients: Set<http.ServerResponse>;
  version: string;
}

export async function handleApiRequest(
  api: ApiContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  pathname: string,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();

  // --- Public Auth Endpoints ---
  if (pathname === '/api/auth/status' && method === 'GET') {
    const authed = await api.auth.isAuthenticated(req);
    sendJson(res, 200, { authenticated: authed, authDisabled: api.auth.isAuthDisabled });
    return;
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      Object.assign(req, { body });
      const password = typeof body.password === 'string' ? body.password : '';
      const result = await api.auth.login(req, password);
      if (!result.ok) {
        sendJson(res, result.status, { error: result.error });
        return;
      }
      res.setHeader('Set-Cookie', api.auth.buildSessionCookie(req, result.token));
      sendJson(res, 200, { token: result.token, expiresAt: result.expiresAt });
    } catch (err) {
      sendBodyError(res, err);
    }
    return;
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    const token = api.auth.extractSessionToken(req);
    if (token) api.auth.revokeSession(token);
    res.setHeader('Set-Cookie', api.auth.buildLogoutCookie(req));
    sendJson(res, 200, { ok: true });
    return;
  }

  // --- Studio Cognitive / Media APIs (already authenticated + same-origin checked above) ---
  if (pathname.startsWith('/api/cognitive/') || pathname.startsWith('/api/media/')) {
    if (hasInvalidPathEncoding(pathname)) {
      sendJson(res, 400, { error: 'invalid path encoding' });
      return;
    }
    const segments = normalizeRouteSegments(pathname);
    const route = api.routes.find((item) => (item.subPath.startsWith('/api/cognitive/') || item.subPath.startsWith('/api/media/')) && item.method === method && matchRoute(item.segments, segments));
    if (!route) {
      const known = COGNITIVE_ROUTES.find((item) => item.method === method && matchPath(item.path, pathname));
      if (known && memoryStudioRouteOwner(known.path) === 'memory-ledger' && !api.ownerCtx.get('cognitive')) {
        sendJson(res, 503, { error: 'cognitive service unavailable' });
      } else {
        sendJson(res, 404, { error: 'route not found' });
      }
      return;
    }
    await handleExtRoute(api.routes, req, res, urlObj, method, route.plugin, pathname, api.dataDir);
    return;
  }

  if (pathname === '/api/adapters/telegram/status' && method === 'GET') {
    sendJson(res, 200, api.ownerCtx.get('telegramAdapter')?.status() ?? disabledTelegramStatus);
    return;
  }
  if (pathname === '/api/adapters/telegram/test' && method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      const { status } = error as { status?: number };
      sendJson(res, status === 413 || status === 415 ? status : 400, { ok: false, error: '无效的 JSON 请求体' });
      return;
    }
    const saved = readJsonFile<Record<string, { config?: Record<string, unknown> }> | null>(path.join(api.dataDir, 'plugin-configs.json'), null);
    sendJson(res, 200, await testTelegramConnection(saved?.['adapter-telegram']?.config ?? {}, body));
    return;
  }

  // --- System Status ---
  if (pathname === '/api/status' && method === 'GET') {
    const lifecycle = api.ownerCtx.get('lifecycle');
    const pages = [...api.pages.values()].map((p) => ({
      pluginName: p.pluginName,
      title: p.title,
      group: p.group ?? 'extension',
      icon: p.icon ?? '🧩',
      tooltip: p.tooltip ?? '',
      ...(p.view ? { view: p.view } : {}),
    }));
    sendJson(res, 200, {
      version: api.version,
      safeMode: lifecycle?.safeMode ?? false,
      nodeVersion: process.version,
      uptimeSec: Math.floor(process.uptime()),
      pages,
      routeOwners: [...new Set(api.routes.map((route) => route.plugin))],
    });
    return;
  }

  // --- Plugins Management ---
  if (pathname === '/api/plugins' && method === 'GET') {
    const detailed = api.pluginManager.listDetailed().map((item) => {
      const page = api.pages.get(item.name) ?? api.pages.get(item.id);
      const actions = api.actions
        .filter((a) => a.plugin === item.name || a.plugin === item.id)
        .map((a) => ({ id: a.actionId, label: a.label }));
      return { ...item, hasPage: Boolean(page), pageTitle: page?.title, actions };
    });
    sendJson(res, 200, { plugins: detailed });
    return;
  }

  const snapListMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/snapshots$/);
  if (snapListMatch && method === 'GET') {
    const target = safeDecodeURIComponent(snapListMatch[1]);
    if (target === undefined) {
      sendJson(res, 400, { error: 'Malformed URL encoding in plugin identifier' });
      return;
    }
    try {
      const file = assertSafePluginFile(target);
      sendJson(res, 200, { file, snapshots: api.pluginManager.listSnapshots(file) });
    } catch (err) {
      sendBodyError(res, err);
    }
    return;
  }

  const pluginMatch = pathname.match(
    /^\/api\/plugins\/([^/]+)\/(toggle|reload|config|ext-token|snapshot|rollback)$/,
  );
  if (pluginMatch && method === 'POST') {
    const target = safeDecodeURIComponent(pluginMatch[1]);
    if (target === undefined) {
      sendJson(res, 400, { error: 'Malformed URL encoding in plugin identifier' });
      return;
    }
    const op = pluginMatch[2];
    try {
      if (op === 'toggle') {
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'Invalid toggle payload: "enabled" must be a boolean' });
          return;
        }
        const on = body.enabled;
        await api.pluginManager.setEnabled(target, on);
        sendJson(res, 200, { ok: true, enabled: on });
      } else if (op === 'reload') {
        await api.pluginManager.reload(target);
        sendJson(res, 200, { ok: true });
      } else if (op === 'config') {
        const body = await readJsonBody(req);
        const cfg =
          body.config && typeof body.config === 'object' && !Array.isArray(body.config)
            ? (body.config as Record<string, unknown>)
            : body;
        const result = await api.pluginManager.savePluginConfig(target, cfg);
        sendJson(res, result.error ? 409 : 200, { ok: !result.error, saved: true, ...result });
      } else if (op === 'snapshot') {
        const ts = await api.pluginManager.snapshot(target);
        sendJson(res, 200, { ok: true, ts, snapshots: api.pluginManager.listSnapshots(target) });
      } else if (op === 'rollback') {
        // 回滚失败必须回传 500（磁盘/权限错误），不能静默；只有"快照不存在"这类
        // 客户端错误保持 400。回滚前的 body 解析错误也按 400 处理。
        let ts: string | undefined;
        try {
          const body = await readJsonBody(req);
          if (body.ts !== undefined && typeof body.ts !== 'string') {
            sendJson(res, 400, { error: 'Invalid rollback payload: "ts" must be a string' });
            return;
          }
          ts = typeof body.ts === 'string' && body.ts.trim() ? body.ts.trim() : undefined;
        } catch (err) {
          sendBodyError(res, err);
          return;
        }
        try {
          await api.pluginManager.rollback(target, ts);
        } catch (err) {
          if (err instanceof SnapshotNotFoundError) {
            sendJson(res, 400, { error: err.message });
          } else {
            sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }
        sendJson(res, 200, { ok: true });
      } else {
        if (!api.pages.has(target)) {
          sendJson(res, 404, { error: `No extension page registered for "${target}"` });
          return;
        }
        const issued = api.auth.issueExtPathToken(req, target);
        sendJson(res, 200, {
          pathToken: issued.token,
          // 一次性 bridge nonce：与服务端注入 iframe HTML 的 `data-bridge-nonce` 一致，
          // 宿主只接受携带该 nonce 的 postMessage（防 iframe 自导航到外部页后复用 bridge）。
          bridgeNonce: issued.bridgeNonce,
          url: `/ext/${encodeURIComponent(target)}/_t/${issued.token}/`,
        });
      }
    } catch (err) {
      sendBodyError(res, err);
    }
    return;
  }

  const actionMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/actions\/([^/]+)$/);
  if (actionMatch && method === 'POST') {
    const plugin = safeDecodeURIComponent(actionMatch[1]);
    const actionId = safeDecodeURIComponent(actionMatch[2]);
    if (plugin === undefined || actionId === undefined) {
      sendJson(res, 400, { error: 'Malformed URL encoding in action route' });
      return;
    }
    const found = api.actions.find((a) => a.plugin === plugin && a.actionId === actionId);
    if (!found) {
      sendJson(res, 404, { error: `Action "${actionId}" not found for "${plugin}"` });
      return;
    }
    try {
      const message = await found.run();
      sendJson(res, 200, { ok: true, message });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  // --- Models & Endpoints ---
  if (pathname === '/api/models' && method === 'GET') {
    try {
      sendJson(res, 200, readModelsView(api.dataDir));
    } catch (err) {
      const failure = err as { status?: unknown; details?: unknown };
      sendJson(res, typeof failure.status === 'number' ? failure.status : 500, {
        error: err instanceof Error ? err.message : String(err),
        ...(failure.details && typeof failure.details === 'object'
          ? { details: failure.details }
          : {}),
      });
    }
    return;
  }

  // --- Admins Whitelist ---
  if (pathname === '/api/admins' && method === 'GET') {
    sendJson(res, 200, {
      admins: readJsonFile<Array<{ platform: string; uid: string }>>(
        path.join(api.dataDir, 'admins.json'),
        [],
      ),
    });
    return;
  }

  if (pathname === '/api/admins' && method === 'PUT') {
    try {
      const body = await readJsonBody(req);
      // 管理员白名单是 adminOnly 的唯一信源：缺失/非数组/元素非法都必须 400，
      // 绝不能再把 `data/admins.json` 静默覆写成 `[]`（一次误调用即全员降权）。
      const rawList = (body as { admins?: unknown }).admins;
      if (!Array.isArray(rawList)) {
        sendJson(res, 400, {
          error: 'Invalid admins payload: "admins" must be an array of { platform, uid }',
        });
        return;
      }
      if (rawList.length > MAX_ADMINS) {
        sendJson(res, 400, { error: `Invalid admins payload: at most ${MAX_ADMINS} entries` });
        return;
      }
      const sanitized: Array<{ platform: string; uid: string }> = [];
      const seen = new Set<string>();
      for (const [index, item] of rawList.entries()) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          sendJson(res, 400, { error: `Invalid admins payload: entry[${index}] must be an object` });
          return;
        }
        const platform = (item as { platform?: unknown }).platform;
        const uid = (item as { uid?: unknown }).uid;
        if (typeof platform !== 'string' || typeof uid !== 'string') {
          sendJson(res, 400, {
            error: `Invalid admins payload: entry[${index}] requires string "platform" and "uid"`,
          });
          return;
        }
        const platformText = platform.trim();
        const uidText = uid.trim();
        if (!platformText || !uidText) {
          sendJson(res, 400, {
            error: `Invalid admins payload: entry[${index}] has empty "platform"/"uid"`,
          });
          return;
        }
        const key = `${platformText}\u0000${uidText}`;
        if (seen.has(key)) continue;
        seen.add(key);
        sanitized.push({ platform: platformText, uid: uidText });
      }
      writeJsonAtomic(path.join(api.dataDir, 'admins.json'), sanitized);
      sendJson(res, 200, { ok: true, admins: sanitized });
    } catch (err) {
      sendBodyError(res, err);
    }
    return;
  }

  // --- System Settings & Restart ---
  if (pathname === '/api/system' && method === 'GET') {
    sendJson(res, 200, { settings: getPublicSystemSettings(api.auth.getSettings()) });
    return;
  }

  if (pathname === '/api/system' && method === 'PUT') {
    try {
      const updated = api.auth.updateSettings(await readJsonBody(req));
      sendJson(res, 200, { ok: true, settings: getPublicSystemSettings(updated) });
    } catch (err) {
      sendBodyError(res, err);
    }
    return;
  }

  if (pathname === '/api/system/restart' && method === 'POST') {
    const lifecycle = api.ownerCtx.get('lifecycle');
    if (!lifecycle) {
      sendJson(res, 503, { error: 'Lifecycle service unavailable' });
      return;
    }
    sendJson(res, 200, { ok: true, message: 'Restart scheduled' });
    setTimeout(() => {
      void lifecycle.restartBot({ exitCode: 42, reason: 'webui:restart' });
    }, 100);
    return;
  }

  if (await handleJobRoutes(api, req, res, pathname, method, urlObj)) return;
  if (await handleApprovalRoutes(api, req, res, pathname, method)) return;

  // --- Console System Routes (Model Overrides, Configs, Logs) ---
  if (await handleConsoleRoutes(api, req, res, pathname, method)) {
    return;
  }

  // --- Realtime Logs SSE ---
  if (pathname === '/api/logs/stream' && method === 'GET') {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.once('close', () => api.sseLogClients.delete(res));
    try {
      res.flushHeaders();
      for (const entry of api.logs) {
        res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
      }
      api.sseLogClients.add(res);
    } catch {
      api.sseLogClients.delete(res);
    }
    return;
  }

  // --- Extension Plugin Routes: /api/ext/:pluginName/* ---
  const extMatch = pathname.match(/^\/api\/ext\/([^/]+)(\/.*)?$/);
  if (extMatch) {
    const extPlugin = safeDecodeURIComponent(extMatch[1]);
    if (extPlugin === undefined) {
      sendJson(res, 400, { error: 'Malformed URL encoding in extension plugin name' });
      return;
    }
    await handleExtRoute(api.routes, req, res, urlObj, method, extPlugin, extMatch[2] || '/', api.dataDir);
    return;
  }

  sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
}
