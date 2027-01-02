import type http from 'node:http';
import path from 'node:path';
import type { Context, ExtPage, PluginManagerService } from '../../contracts.ts';
import { getPublicSystemSettings, writeJsonAtomic, type WebuiAuthManager } from './auth-session.ts';
import { handleConsoleRoutes } from './console-routes.ts';
import { handleExtRoute, handleRegisteredRoute, sendBodyError } from './ext-routes.ts';
import {
  findRegisteredRoute, readJsonBody, readJsonFile, safeDecodeURIComponent, sendJson,
  type LogEntry, type RegisteredAction, type RegisteredRoute,
} from './http-utils.ts';
import { assertSafePluginFile } from '../../runtime/plugin-targets.ts';
import { SnapshotNotFoundError } from './plugin-utils.ts';
import { readConversations } from '../../studio/conversations.ts';
import { workspaceChatType } from '../../shared/workspace-access.ts';
import { UpdateError } from '../../runtime/update-service.ts';
import type { UpdateAction } from '../../shared/update.ts';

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
  activity?: { replied: boolean };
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

  // Private Studio route: the WebUI carrier has already checked trust and authentication.
  if (pathname === '/api/conversations') {
    res.setHeader('Cache-Control', 'private, no-store');
    if (method !== 'GET') {
      sendJson(res, 405, { error: '仅支持读取对话' });
      return;
    }
    try {
      const storage = api.ownerCtx.get('storage');
      const cognitive = api.ownerCtx.get('cognitive');
      if (!storage || !cognitive) throw new Error('Ledger unavailable');
      const result = readConversations(storage.db, cognitive.privacy, urlObj.searchParams);
      sendJson(res, result.status, result.body);
    } catch {
      sendJson(res, 503, { error: '暂时无法读取对话，请稍后重试' });
    }
    return;
  }

  // Private, same-origin WebUI only. The Bot can request a pinned action,
  // never invoke the host updater or supply it a path or URL.
  if (pathname === '/api/updates') {
    res.setHeader('Cache-Control', 'private, no-store');
    if (api.auth.isAuthDisabled) return sendJson(res, 403, { error: '请先启用管理认证。' });
    const updates = api.ownerCtx.get('updates');
    if (!updates) return sendJson(res, 503, { error: '维护服务未启用，请检查运行配置。' });
    if (method === 'GET') return sendJson(res, 200, updates.status());
    if (method !== 'POST') return sendJson(res, 405, { error: '不支持此操作。' });
    let body: Record<string, unknown>;
    try { body = await readJsonBody(req, 2048); }
    catch (err) { sendBodyError(res, err); return; }
    try { sendJson(res, 200, await updates.act(body as unknown as UpdateAction)); }
    catch (err) {
      if (err instanceof UpdateError) sendJson(res, err.statusCode, { error: err.message });
      else sendJson(res, 503, { error: '更新状态不可用，请检查维护服务。' });
    }
    return;
  }

  // --- System Status ---
  if (pathname === '/api/status' && method === 'GET') {
    res.setHeader('Cache-Control', 'private, no-store');
    const lifecycle = api.ownerCtx.get('lifecycle');
    const pages = api.auth.isAuthDisabled ? [] : [...api.pages.values()].map((p) => ({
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
      ...(!api.auth.isAuthDisabled ? {
        build: api.ownerCtx.get('updates')?.status().current,
        memoryMode: api.ownerCtx.get('longTermMemory')?.mode ?? 'off',
        connections: api.ownerCtx.get('adapterLifecycle')?.connections?.() ?? [],
        replied: api.activity?.replied === true,
      } : {}),
      pages,
      routeOwners: api.auth.isAuthDisabled ? [] : [...new Set(api.routes.map((route) => route.plugin))],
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

  if (method === 'POST' && (pathname === '/api/plugins/inspect' || pathname === '/api/plugins/install')) {
    try {
      const inspect = pathname === '/api/plugins/inspect';
      const body = await readJsonBody(req, inspect ? 12 * 1024 * 1024 : 16 * 1024);
      const result = inspect
        ? await api.pluginManager.inspectPackage(body)
        : await api.pluginManager.installPackage(body);
      sendJson(res, 200, result);
    } catch (error) {
      sendBodyError(res, error);
    }
    return;
  }

  // Host management operations only. The server resolves exact, stable IDs;
  // no client-supplied filename, plugin alias or storage location is accepted.
  const removal = pathname.match(/^\/api\/plugins\/([\w.-]+)\/(removal-preview|uninstall)$/);
  if (removal && method === 'POST') {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const body = await readJsonBody(req, 4096);
      if (removal[2] === 'removal-preview') {
        if (Array.isArray(body) || Object.keys(body).length) throw new Error('预览不接受额外参数');
        sendJson(res, 200, await api.pluginManager.previewRemoval(removal[1]));
      } else {
        sendJson(res, 200, await api.pluginManager.removePlugin(removal[1], body));
      }
    } catch (error) { sendBodyError(res, error); }
    return;
  }

  // A Studio-only action, not an extension route: reloading the configuration
  // may dispose the workspace and its whole distribution package.
  const workspaceMatch = pathname.match(/^\/api\/plugins\/([\w.-]+)\/workspace-access$/);
  if (workspaceMatch && method === 'PATCH') {
    res.setHeader('Cache-Control', 'no-store');
    const id = workspaceMatch[1];
    let body: Record<string, unknown>;
    try { body = await readJsonBody(req, 4096); }
    catch (error) { sendBodyError(res, error); return; }
    const { action, scope } = body;
    const type = workspaceChatType(scope);
    if (Object.keys(body).length !== 2 || typeof scope !== 'string' || !type || (action !== 'grant' && action !== 'revoke')) {
      sendJson(res, 400, { error: '请指定一个完整会话键和授权操作' });
      return;
    }
    if (api.pages.get(id)?.view !== 'workspace') {
      sendJson(res, 404, { error: '工作区插件未运行' });
      return;
    }
    try {
      const field = type === 'group' ? 'allowAdminGroup' : 'allowAdminPrivate';
      const config = api.pluginManager.getConfigFields(id, ['studioScopes', 'enabled', field]);
      const { studioScopes: saved } = config;
      if (action === 'grant' && [config.enabled, config[field]].some(v => v !== undefined && v !== true)) {
        sendJson(res, 403, { error: '请先在插件配置中启用工作区和对应类型的管理员访问' });
        return;
      }
      const scopes = saved === undefined ? [] : saved;
      if (!Array.isArray(scopes) || !scopes.every(v => typeof v === 'string') || scopes.includes(scope) === (action === 'grant')) {
        sendJson(res, 409, { error: '授权配置不一致，请刷新后重试' });
        return;
      }
      const next = action === 'grant' ? [...scopes, scope] : scopes.filter(v => v !== scope);
      const result = await api.pluginManager.patchConfigFields(id, { studioScopes: next }, saved === undefined ? {} : { studioScopes: saved });
      if (!result.reloaded || result.requiresRestart) {
        sendJson(res, 409, { error: '配置已保存但未生效，请检查插件状态' });
        return;
      }
      sendJson(res, 200, { ok: true });
    } catch {
      sendJson(res, 409, { error: '配置已变化或重载失败，请刷新并核对插件配置' });
    }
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
        sendJson(res, result.error ? 409 : 200, { ok: !result.error, saved: !result.activationFailed, ...result });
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

  const matched = findRegisteredRoute(api.routes, method, pathname);
  if (matched) {
    await handleRegisteredRoute(api.routes, req, res, urlObj, matched.route, matched.params, api.dataDir);
    return;
  }
  sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
}
