import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Context, Service, type ExtPage, type LoggerService, type PluginConfigSchema, type PluginManagerService, type WebuiRequest, type WebuiService } from '../../contracts.ts';
import {
  compileRoute, handleApiRequest, sendJson,
  type ApiContext, type LogEntry, type RegisteredAction, type RegisteredRoute,
} from './api-routes.ts';
import { WebuiAuthManager } from './auth-session.ts';
import { EXT_BRIDGE_SCRIPT, EXT_IFRAME_SECURITY_HEADERS, injectBridgeIntoHtml } from './ext-bridge.ts';
import { enforceExtPluginScopeHeader } from './ext-routes.ts';
import { failRequest, transportWarning } from './transport.ts';
import { readCurrentVersion } from './version.ts';
import { configureSystemProxy } from '../../runtime/proxy.ts';
import type { RecentLogEntry } from '../logging/index.ts';
import {
  canonicalizeApiPath,
  evaluateApiRequestTrust,
  findRegisteredRoute,
  isUploadContentType,
  requestMimeType,
  safeDecodeURIComponent,
  type ReservedApiRoute,
  type RouteHandler,
} from './http-utils.ts';

export const name = 'webui';
export const inject = ['pluginManager'];

export const schema: PluginConfigSchema = {
  title: 'WebUI 控制台与插件管理器',
  fields: {
    host: { type: 'string', label: '监听地址', default: '127.0.0.1', requiresRestart: true },
    port: { type: 'number', label: '监听端口', default: 5340, requiresRestart: true },
    trustedHosts: {
      type: 'string[]',
      label: '受信 Host（反代/自定义域名）',
      default: [],
      help: '仅填写 DNS 名称或 IP；也可用 KENSHIO_WEBUI_TRUSTED_HOSTS（逗号分隔）配置。',
    },
  },
};

export interface WebuiPluginConfig {
  rootDir?: string;
  dataDir?: string;
  host?: string;
  port?: number;
  listen?: boolean;
  password?: string;
  authDisabled?: boolean;
  trustedHosts?: string[];
  version?: string;
  onListening?: (port: number) => void;
  reservedApiRoutes?: readonly ReservedApiRoute[];
}

const MAX_LOG_ENTRIES = 300;
const STATIC_MIME: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.html': 'text/html; charset=utf-8',
};

const AUTH_DISABLED_SENSITIVE_READS: readonly RegExp[] = [
  /^\/api\/adapters\/telegram\/status$/,
  /^\/api\/approvals$/,
  /^\/api\/ext\/ext-maintenance\/backups\/[^/]+$/,
  /^\/api\/ext\/ext-maintenance\/diagnostics$/,
  /^\/api\/ext\/ext-knowledge-base\/(?:test-)?search$/,
  /^\/api\/ext\/ext-persona-evolve\/personas$/,
  /^\/api\/ext\/ext-subagent\/background$/,
  /^\/api\/ext\/ext-tts\/voices(?:\/[^/]+\/sample)?$/,
  /^\/api\/ext\/ext-webchat\/(?:file|sessions|stream\/[^/]+)$/,
  /^\/api\/media\/export$/,
  /^\/api\/logs\/export$/,
];

const AUTH_DISABLED_WRITE_ERROR = '当前处于无鉴权模式，已禁止写操作';
const AUTH_DISABLED_READ_ERROR = '当前处于无鉴权模式，已禁止访问高敏感接口';

interface RecentLogReader {
  readRecentLogs(limit: number): RecentLogEntry[];
}

function authDisabledRejection(method: string, pathname: string): string | undefined {
  // For the deny check only, also recognize sensitive paths with encoded separators.
  const policyPath = pathname.replace(/%2f|%5c/gi, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '');
  if (AUTH_DISABLED_SENSITIVE_READS.some((pattern) => pattern.test(pathname) || pattern.test(policyPath))) {
    return AUTH_DISABLED_READ_ERROR;
  }
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return undefined;
  return AUTH_DISABLED_WRITE_ERROR;
}

function isPublicApiRoute(method: string, pathname: string): boolean {
  return (
    (method === 'GET' && pathname === '/api/auth/status') ||
    (method === 'POST' && pathname === '/api/auth/login') ||
    (method === 'POST' && pathname === '/api/auth/logout')
  );
}

function allowsNonJsonBody(
  req: http.IncomingMessage,
  method: string,
  pathname: string,
  routes: readonly RegisteredRoute[],
): boolean {
  const extMatch = pathname.match(/^\/api\/ext\/([^/]+)(\/.*)?$/);
  if (extMatch) {
    const match = findRegisteredRoute(routes, method, extMatch[2] ?? '/', safeDecodeURIComponent(extMatch[1]) ?? '');
    return match?.route.streamUpload === true && isUploadContentType(req);
  }
  const uploadTypes = findRegisteredRoute(routes, method, pathname)?.route.rootApi?.uploadContentTypes;
  const mime = requestMimeType(req);
  return mime !== undefined && uploadTypes?.includes(mime) === true;
}

function sendText(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}

class WebuiServiceImpl extends Service implements WebuiService {
  private readonly ownerCtx: Context;
  private readonly rootDir: string;
  private readonly dataDir: string;
  private readonly auth: WebuiAuthManager;
  private readonly pluginManager: PluginManagerService;
  private readonly trustedHosts: readonly string[];
  private readonly reservedApiRoutes: readonly ReservedApiRoute[];
  private readonly pages = new Map<string, ExtPage>();
  private readonly routes: RegisteredRoute[] = [];
  private readonly actions: RegisteredAction[] = [];
  private readonly logs: LogEntry[] = [];
  private readonly sseLogClients = new Set<http.ServerResponse>();
  private readonly version: string;
  private server?: http.Server;
  private nextId = 1;

  constructor(
    ctx: Context,
    opts: {
      rootDir: string;
      dataDir: string;
      auth: WebuiAuthManager;
      pluginManager: PluginManagerService;
      trustedHosts: readonly string[];
      reservedApiRoutes: readonly ReservedApiRoute[];
      version: string;
    },
  ) {
    super(ctx, 'webui');
    this.ownerCtx = ctx;
    this.rootDir = opts.rootDir;
    this.dataDir = opts.dataDir;
    this.auth = opts.auth;
    this.pluginManager = opts.pluginManager;
    this.trustedHosts = opts.trustedHosts;
    this.reservedApiRoutes = opts.reservedApiRoutes;
    this.version = opts.version;

    ctx.on('bot/trace', (trace) => {
      const summary = trace.stages.map((s) => `${s.name}:${s.ms}ms${s.note ? `(${s.note})` : ''}`).join(' -> ');
      this.pushLog('info', `[trace] ${trace.sessionId} | ${summary}`);
    });
    ctx.on('plugin/reloaded', (file) => this.pushLog('info', `[plugin] reloaded ${file}`));
    // 插件日志统一出口：带级别与插件前缀，可在 /api/logs 与网页日志流中按插件过滤
    ctx.on('log/entry', (entry) => this.pushLog(entry.level, entry.message, entry.plugin));
    // 重启后先恢复崩溃前落盘日志，再接收新事件；否则控制台每次都从空白开始，
    // 启动期崩溃（WebUI 尚未起来）没有任何可回看证据。
    try {
      const logs = this.ownerCtx.get('logs') as (RecentLogReader & LoggerService) | undefined;
      const recent = logs?.readRecentLogs(MAX_LOG_ENTRIES) ?? [];
      for (const entry of recent) {
        this.pushLog(entry.level, entry.message, entry.plugin, entry.ts);
      }
    } catch {
      // 历史日志损坏/不可读不能阻断 WebUI 启动
    }
  }

  pushLog(level: LogEntry['level'], message: string, plugin?: string, ts?: string): void {
    const entry: LogEntry = { ts: ts ?? new Date().toISOString(), level, message, ...(plugin ? { plugin } : {}) };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES);
    }
    const frame = `event: log\ndata: ${JSON.stringify(entry)}\n\n`;
    for (const client of [...this.sseLogClients]) {
      if (client.writableEnded || client.destroyed) {
        this.sseLogClients.delete(client);
        continue;
      }
      try {
        client.write(frame);
      } catch {
        this.sseLogClients.delete(client);
      }
    }
  }

  private bindCallerEffect(dispose: () => void): () => void {
    let cleaned = false;
    const safeDispose = () => {
      if (cleaned) return;
      cleaned = true;
      dispose();
    };
    const removeEffect = this.ctx.effect(() => safeDispose);
    return () => {
      safeDispose();
      removeEffect();
    };
  }

  /**
   * 调用方插件名（F5）：cordis 服务方法调用时 `this.ctx` 是调用方 context
   * （与 `bindCallerEffect` 依赖的语义一致），`ctx.fiber.name` 会继承最近的命名祖先，
   * 对 `ctx.inject([...], subCtx)` / `ctx.get('webui')` 同样解析到插件名。
   *
   * 返回 undefined 表示"无法归属"（根上下文/匿名插件/内核装配、测试直连）：
   * 这类调用方本身没有命名插件身份，按保守放行处理，只在注释中标注。
   */
  private callerPluginName(): string | undefined {
    try {
      const name = this.ctx.fiber.name;
      return typeof name === 'string' && name && name !== 'root' ? name : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 扩展页/路由/动作命名空间归属校验：调用方插件只能登记自己名字的空间，
   * 防止插件 B 注册 `pluginName: 'ext-a'` 冒领 A 的页面/路由/配置。
   */
  private assertCallerOwnsPluginName(kind: '页面' | '路由' | '动作', pluginName: unknown): asserts pluginName is string {
    if (typeof pluginName !== 'string' || !pluginName) {
      throw new Error(`WebUI ${kind}注册被拒绝：pluginName 必须是非空字符串`);
    }
    const caller = this.callerPluginName();
    if (!caller) return; // shortcut: 根/匿名上下文无法归属，保守放行；只在真实插件 fiber 上强制
    if (caller !== pluginName) {
      throw new Error(
        `WebUI ${kind}注册被拒绝：插件 "${caller}" 不能登记 "${pluginName}" 命名空间`,
      );
    }
  }

  registerPage(page: ExtPage): () => void {
    this.ctx.fiber.assertActive();
    this.assertCallerOwnsPluginName('页面', page?.pluginName);
    this.pages.set(page.pluginName, page);
    return this.bindCallerEffect(() => {
      if (this.pages.get(page.pluginName) === page) this.pages.delete(page.pluginName);
    });
  }

  /**
   * 暴露鉴权开关供插件展示运行状态；写/敏感读的 fail-closed 由 `handleHttp`
   * 单一 Carrier 执行，插件路由不再自行重复判断。
   */
  isAuthDisabled(): boolean {
    return this.auth.isAuthDisabled;
  }

  registerRoute(plugin: string, method: string, subPath: string, handler: RouteHandler, options?: { maxBodyBytes?: number; streamUpload?: boolean }): () => void {
    this.ctx.fiber.assertActive();
    this.assertCallerOwnsPluginName('路由', plugin);
    const verb = method.toUpperCase();
    let rootApi: ReservedApiRoute | undefined;
    if (subPath.startsWith('/api/')) {
      rootApi = this.reservedApiRoutes.find((route) => route.path === subPath && route.method === verb && route.owner.name === plugin);
      // Optional service injection adds an unnamed child fiber. Authorization binds
      // to the composed owner's callback at the root, including when it is mounted later.
      let fiber = this.ctx.fiber;
      while (!fiber.runtime?.name && fiber !== fiber.parent.fiber) fiber = fiber.parent.fiber;
      if (!rootApi || fiber === fiber.parent.fiber || fiber.parent.fiber !== this.ownerCtx.root.fiber || fiber.runtime?.callback !== rootApi.owner.apply) {
        throw new Error('Only the reserved owner may register this root API route');
      }
      if (this.routes.some((route) => route.rootApi && route.method === verb && route.subPath === subPath)) {
        throw new Error(`Root API route already registered: ${verb} ${subPath}`);
      }
      options = { maxBodyBytes: rootApi.maxBodyBytes, streamUpload: Boolean(rootApi.uploadContentTypes) };
    }
    const route = { ...compileRoute(this.nextId++, plugin, verb, subPath, handler, options), rootApi };
    this.routes.push(route);
    return this.bindCallerEffect(() => {
      const idx = this.routes.findIndex((r) => r.id === route.id);
      if (idx >= 0) this.routes.splice(idx, 1);
    });
  }

  registerAction(plugin: string, action: { id: string; label: string; run(): Promise<string> }): () => void {
    this.ctx.fiber.assertActive();
    this.assertCallerOwnsPluginName('动作', plugin);
    const item: RegisteredAction = { id: this.nextId++, plugin, actionId: action.id, label: action.label, run: action.run };
    this.actions.push(item);
    return this.bindCallerEffect(() => {
      const idx = this.actions.findIndex((a) => a.id === item.id);
      if (idx >= 0) this.actions.splice(idx, 1);
    });
  }

  registerAuthHook(fn: (req: WebuiRequest) => Promise<boolean>): () => void {
    this.ctx.fiber.assertActive();
    return this.bindCallerEffect(this.auth.registerAuthHook(fn));
  }

  get totpState() {
    return this.auth.totpState;
  }

  invalidateSessions(): void {
    this.auth.clearAll({ persist: true });
  }

  async startServer(host: string, port: number, onListening?: (boundPort: number) => void): Promise<void> {
    const apiCtx: ApiContext = {
      ownerCtx: this.ownerCtx,
      rootDir: this.rootDir,
      dataDir: this.dataDir,
      auth: this.auth,
      pluginManager: this.pluginManager,
      pages: this.pages,
      routes: this.routes,
      actions: this.actions,
      logs: this.logs,
      sseLogClients: this.sseLogClients,
      version: this.version,
    };

    const server = http.createServer((req, res) => {
      void this.handleHttp(apiCtx, host, req, res).catch((err) => failRequest(res, err));
    });

    server.on('error', (err) => {
      console.error(`[webui] HTTP server error on ${host}:${port}:`, err);
      this.pushLog('error', `[webui] server error: ${err.message}`);
    });

    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    this.pushLog('info', `[webui] listening on http://${host}:${boundPort}`);
    const transportWarn = transportWarning(host);
    if (transportWarn) this.pushLog('warn', transportWarn);
    onListening?.(boundPort);
  }

  async stopServer(): Promise<void> {
    for (const client of this.sseLogClients) {
      try { client.end(); } catch { /* ignore */ }
    }
    this.sseLogClients.clear();
    this.auth.clearAll();
    const server = this.server;
    this.server = undefined;
    if (!server?.listening) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }

  private resolveExtHtml(page: ExtPage): string | undefined {
    if (typeof page.html === 'string') return page.html;
    if (!page.htmlFile) return undefined;
    const allowedPluginsDir = path.resolve(this.rootDir, 'plugins');
    if (!fs.existsSync(allowedPluginsDir)) return undefined;
    try {
      const realAllowedDir = fs.realpathSync(allowedPluginsDir);
      const candidate = path.resolve(this.rootDir, page.htmlFile);
      if (!fs.existsSync(candidate)) return undefined;
      const realCandidate = fs.realpathSync(candidate);
      if (!realCandidate.startsWith(realAllowedDir + path.sep)) return undefined;
      if (!fs.statSync(realCandidate).isFile()) return undefined;
      return fs.readFileSync(realCandidate, 'utf8');
    } catch {
      return undefined;
    }
  }

  /**
   * 扩展页同目录静态资源：`<page>.assets/`。
   *
   * 参考插件的前端是构建型 SPA（入口 + chunks + css），无法塞进单个 HTML；
   * 这里按扩展页路径令牌授权后从 `plugins/ui/<page>.assets/` 读取，避免为资源
   * 再开一套免鉴权静态目录。路径令牌已在调用方校验，且只允许该 assets 根目录内的文件。
   */
  private serveExtAsset(page: ExtPage, rest: string, res: http.ServerResponse): void {
    if (typeof page.htmlFile !== 'string' || !page.htmlFile) {
      sendText(res, 404, 'Extension asset not found');
      return;
    }
    try {
      const htmlPath = path.resolve(this.rootDir, page.htmlFile);
      const assetRoot = path.join(path.dirname(htmlPath), `${path.basename(htmlPath, '.html')}.assets`);
      if (!fs.existsSync(assetRoot)) {
        sendText(res, 404, 'Extension asset directory missing');
        return;
      }
      const realRoot = fs.realpathSync(assetRoot);
      const relative = rest.replace(/^\/+/, '');
      const candidate = path.resolve(realRoot, relative);
      if (!candidate.startsWith(realRoot + path.sep)) {
        sendText(res, 403, 'Forbidden');
        return;
      }
      if (!fs.existsSync(candidate)) {
        sendText(res, 404, 'Extension asset not found');
        return;
      }
      const realFile = fs.realpathSync(candidate);
      if (!realFile.startsWith(realRoot + path.sep) || !fs.statSync(realFile).isFile()) {
        sendText(res, 403, 'Forbidden');
        return;
      }
      const data = fs.readFileSync(realFile);
      res.writeHead(200, {
        'Content-Type': STATIC_MIME[path.extname(realFile).toLowerCase()] ?? 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'public, max-age=3600',
        // 扩展页 iframe 带 sandbox 且不放 allow-same-origin，文档源是 opaque（Origin: null）；
        // 构建型前端用 `type=module` 加载，模块脚本按 CORS 抓取，缺这个头会直接被拦截。
        'Access-Control-Allow-Origin': '*',
      });
      res.end(data);
    } catch {
      sendText(res, 404, 'Extension asset not found');
    }
  }

  private servePublicStatic(pathname: string, method: string, res: http.ServerResponse): boolean {
    if (method !== 'GET' && method !== 'HEAD') return false;
    const decoded = safeDecodeURIComponent(pathname);
    if (decoded === undefined || !decoded.startsWith('/') || decoded.includes('\0') || decoded.includes('\\')) {
      sendText(res, 400, 'Bad Request: invalid static path');
      return true;
    }
    if (decoded.split('/').includes('..')) {
      sendText(res, 403, 'Forbidden');
      return true;
    }
    const publicDir = path.resolve(this.rootDir, 'public');
    if (!fs.existsSync(publicDir)) return false;
    try {
      const realPublicDir = fs.realpathSync(publicDir);
      const candidate = path.resolve(realPublicDir, `.${decoded}`);
      if (!candidate.startsWith(realPublicDir + path.sep)) {
        sendText(res, 403, 'Forbidden');
        return true;
      }
      if (!fs.existsSync(candidate)) return false;
      const realCandidate = fs.realpathSync(candidate);
      if (!realCandidate.startsWith(realPublicDir + path.sep)) {
        sendText(res, 403, 'Forbidden');
        return true;
      }
      if (!fs.statSync(realCandidate).isFile()) return false;
      const ext = path.extname(realCandidate).toLowerCase();
      res.writeHead(200, {
        'Content-Type': STATIC_MIME[ext] ?? 'application/octet-stream',
        'Cache-Control': decoded.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : fs.readFileSync(realCandidate));
      return true;
    } catch {
      return false;
    }
  }

  private async handleHttp(
    apiCtx: ApiContext,
    bindHost: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let urlObj: URL;
    try {
      urlObj = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendText(res, 400, 'Bad Request: invalid URL');
      return;
    }
    const rawPathname = urlObj.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    if (rawPathname.startsWith('/api/')) {
      const pathname = canonicalizeApiPath(rawPathname);
      if (!pathname) {
        sendJson(res, 400, { error: 'Bad Request: malformed API path encoding' });
        return;
      }
      const trust = evaluateApiRequestTrust(req, {
        bindHost,
        trustedHosts: this.trustedHosts,
        allowNonJsonBody: allowsNonJsonBody(req, method, pathname, apiCtx.routes),
      });
      if (!trust.ok) {
        sendJson(res, trust.status, { error: trust.error });
        return;
      }
      if (!enforceExtPluginScopeHeader(req, res, pathname)) return;

      if (!isPublicApiRoute(method, pathname)) {
        const authenticated = await apiCtx.auth.isAuthenticated(req);
        if (!authenticated) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        if (apiCtx.auth.isAuthDisabled) {
          const rejection = authDisabledRejection(method, pathname);
          if (rejection) {
            sendJson(res, 403, { error: rejection });
            return;
          }
        }
      }

      // 所有 `/api/*` 已通过同一 Carrier 门禁；子模块只负责自己的路由分发。
      urlObj.pathname = pathname;
      await handleApiRequest(apiCtx, req, res, urlObj, pathname);
      return;
    }
    if (req.headers['x-kenshio-ext-plugin'] !== undefined) {
      sendJson(res, 403, { error: 'Forbidden: extension request outside plugin scope' });
      return;
    }

    if (rawPathname === '/ext-bridge.js' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(EXT_BRIDGE_SCRIPT);
      return;
    }

    // Sandboxed extension page: /ext/:pluginName/_t/:pathToken/
    const extPageMatch = rawPathname.match(/^\/ext\/([^/]+)\/_t\/([^/]+)(\/.*)?$/);
    if (extPageMatch && method === 'GET') {
      const pluginName = safeDecodeURIComponent(extPageMatch[1]);
      const pathToken = safeDecodeURIComponent(extPageMatch[2]);
      if (pluginName === undefined || pathToken === undefined) {
        sendText(res, 400, 'Bad Request: malformed URL encoding');
        return;
      }
      if (!this.auth.verifyExtPathToken(pluginName, pathToken)) {
        sendText(res, 403, 'Forbidden: invalid or expired extension page token');
        return;
      }
      const page = this.pages.get(pluginName);
      if (!page) {
        sendText(res, 404, 'Extension page not found');
        return;
      }
      const rawHtml = this.resolveExtHtml(page);
      if (!rawHtml) {
        sendText(res, 404, 'Extension HTML asset missing');
        return;
      }
      if (extPageMatch[3] && extPageMatch[3] !== '/') {
        this.serveExtAsset(page, extPageMatch[3], res);
        return;
      }
      const theme = urlObj.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
      // 一次性 bridge nonce（F6）：随路径令牌签发，注入 HTML 后宿主只接受带同一 nonce 的
      // postMessage；拿不到 nonce（令牌状态异常）就 fail-closed 不渲染页面。
      const bridgeNonce = this.auth.getExtBridgeNonce(pluginName, pathToken);
      if (!bridgeNonce) {
        sendText(res, 403, 'Forbidden: invalid extension bridge session');
        return;
      }
      res.writeHead(200, EXT_IFRAME_SECURITY_HEADERS);
      res.end(injectBridgeIntoHtml(rawHtml, pluginName, theme, bridgeNonce));
      return;
    }

    // Main SPA: public/index.html
    if ((rawPathname === '/' || rawPathname === '/index.html') && method === 'GET') {
      const publicDir = path.resolve(this.rootDir, 'public');
      const indexPath = path.join(publicDir, 'index.html');
      if (!fs.existsSync(indexPath)) {
        sendText(res, 404, 'public/index.html not found');
        return;
      }
      const realPublic = fs.realpathSync(publicDir);
      const realIndex = fs.realpathSync(indexPath);
      if (!realIndex.startsWith(realPublic + path.sep) || !fs.statSync(realIndex).isFile()) {
        sendText(res, 403, 'Forbidden');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        // 控制台只允许同源嵌入，且禁止内联事件处理器之外的资源外链。
        // 注：index.html 自带两段内联启动脚本（主题恢复 + 扩展页桥接契约），
        // 因此 script-src 暂保留 'unsafe-inline'；后续可改为 nonce/hash。
        'X-Frame-Options': 'SAMEORIGIN',
        'Content-Security-Policy': [
          "frame-ancestors 'self'",
          "default-src 'self'",
          "script-src 'self' 'unsafe-inline'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob: https: http:",
          "font-src 'self' data:",
          "connect-src 'self'",
          "object-src 'none'",
          "base-uri 'self'",
          "form-action 'self'",
        ].join('; '),
      });
      res.end(fs.readFileSync(realIndex, 'utf8'));
      return;
    }

    // Static build assets & shared theme under public/
    if (this.servePublicStatic(rawPathname, method, res)) return;

    sendText(res, 404, 'Not Found');
  }
}

export async function apply(ctx: Context, config: WebuiPluginConfig = {}): Promise<void> {
  const rootDir = config.rootDir ?? process.cwd();
  const dataDir = config.dataDir ?? path.join(rootDir, 'data');
  let inContainer = false;
  try {
    inContainer = fs.existsSync('/.dockerenv');
  } catch {
    // Node --permission 沙箱可能拒绝根目录探测；此时保持回环监听。
  }
  const defaultHost = inContainer ? '0.0.0.0' : '127.0.0.1';
  // 环境变量优先：容器/编排里 `KENSHIO_WEBUI_HOST` 是唯一能"只监听内网"的开关，
  // 默认只监听回环；Docker 容器保留 0.0.0.0 供端口映射使用。
  const host = process.env.KENSHIO_WEBUI_HOST?.trim() || config.host || defaultHost;
  const envPort = process.env.KENSHIO_WEBUI_PORT;
  const parsedEnvPort = envPort !== undefined && envPort !== '' ? Number(envPort) : Number.NaN;
  const port = config.port ?? (Number.isFinite(parsedEnvPort) ? parsedEnvPort : 5340);
  const shouldListen = config.listen ?? true;
  const version = config.version ?? readCurrentVersion(rootDir);
  const trustedHosts = [
    ...(config.trustedHosts ?? []),
    ...(process.env.KENSHIO_WEBUI_TRUSTED_HOSTS ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  ];

  const auth = new WebuiAuthManager({
    dataDir,
    password: config.password,
    authDisabled: config.authDisabled,
    onSettingsChanged: (settings) => {
      configureSystemProxy(settings);
    },
  });
  const webui = new WebuiServiceImpl(ctx, {
    rootDir,
    dataDir,
    auth,
    pluginManager: ctx.pluginManager,
    trustedHosts,
    reservedApiRoutes: config.reservedApiRoutes ?? [],
    version,
  });

  ctx.effect(() => () => webui.stopServer());
  if (shouldListen) await webui.startServer(host, port, config.onListening);
}
