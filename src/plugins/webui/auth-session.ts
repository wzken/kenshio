import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { TotpStateStore } from './totp-state.ts';
import {
  applySystemSettingsPatch,
  DEFAULT_SYSTEM_SETTINGS,
  getPublicSystemSettings,
  hashPassword,
  loadSystemSettings,
  readSystemSettings,
  saveSystemSettings,
  verifyPasswordHash,
  writeJsonAtomic,
  type AuthRateLimitConfig,
  type SystemSettings,
} from '../../runtime/system-settings.ts';

export {
  DEFAULT_SYSTEM_SETTINGS,
  getPublicSystemSettings,
  hashPassword,
  readSystemSettings,
  saveSystemSettings,
  verifyPasswordHash,
  writeJsonAtomic,
  type AuthRateLimitConfig,
  type SystemSettings,
};

/**
 * 持久化会话记录。内存与磁盘都只保留 token 的 SHA-256 哈希，绝不落明文 token：
 * 会话文件泄露只能看到不可逆摘要，无法据此伪造 Cookie / `X-Kenshio-Token`。
 */
interface SessionRecord {
  tokenHash: string;
  expiresAt: number;
}

interface ExtPathTokenRecord {
  token: string;
  pluginName: string;
  /** 签发路径令牌时绑定的主会话哈希（不再保存明文会话 token）。 */
  sessionTokenHash: string;
  expiresAt: number;
  /**
   * 一次性 bridge nonce（F6）：随路径令牌一起签发，注入 iframe HTML 的
   * `data-bridge-nonce`，宿主只接受携带它的 postMessage。
   * iframe 自导航到外部页后，外部页拿不到该 nonce，因而无法复用 bridge。
   */
  bridgeNonce: string;
}

interface FailureBucket {
  count: number;
  resetAt: number;
}

export const MAX_SESSIONS = 1000;
const MAX_EXT_TOKENS = 2000;
const MAX_FAILURE_KEYS = 10_000;
const MAX_TOKEN_CHARS = 256;
const MAX_FORWARDED_HEADER_CHARS = 4096;

/** 会话持久化文件（相对 dataDir）；只存 token 哈希与过期时间。 */
const SESSION_STORE_FILE = 'webui-sessions.json';
const SESSION_STORE_VERSION = 1;
const SESSION_HASH_RE = /^[a-f0-9]{64}$/;

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 解析单段 X-Forwarded-For：仅接受合法 IP（可带 [IPv6]:port / IPv4:port 形式）。
 * 解析失败返回 undefined，由调用方回落到 socket 地址。
 */
export function parseForwardedIp(value: string): string | undefined {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 64) return undefined;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) return undefined;
    const inner = raw.slice(1, end);
    return net.isIP(inner) ? inner : undefined;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(raw)) {
    const ip = raw.slice(0, raw.lastIndexOf(':'));
    return net.isIP(ip) ? ip : undefined;
  }
  return net.isIP(raw) ? raw : undefined;
}

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export class WebuiAuthManager {
  private readonly dataDir: string;
  private readonly authDisabled: boolean;
  private readonly sessionTtlMs: number;
  private readonly sessionsPath: string;
  private readonly totp: TotpStateStore;
  private readonly onSettingsChanged?: (settings: SystemSettings) => void;
  /** key = token 的 SHA-256 哈希；明文 token 只出现在请求/响应里，不长期驻留内存。 */
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly extTokens = new Map<string, ExtPathTokenRecord>();
  private readonly failures = new Map<string, FailureBucket>();
  private readonly authHooks: Array<(req: http.IncomingMessage) => Promise<boolean>> = [];
  /** 会话文件损坏时置位：视为空会话并拒绝覆盖，避免把可恢复的坏文件清成空清单。 */
  private persistenceBlocked = false;
  private settings: SystemSettings;
  private settingsBlocked = false;
  private generatedPassword?: string;

  constructor(opts: {
    dataDir: string;
    password?: string;
    authDisabled?: boolean;
    sessionTtlMs?: number;
    onSettingsChanged?: (settings: SystemSettings) => void;
  }) {
    this.dataDir = opts.dataDir;
    this.authDisabled = opts.authDisabled ?? false;
    this.sessionTtlMs = opts.sessionTtlMs ?? 24 * 60 * 60_000;
    this.onSettingsChanged = opts.onSettingsChanged;
    this.sessionsPath = path.join(opts.dataDir, SESSION_STORE_FILE);
    this.totp = new TotpStateStore(path.join(opts.dataDir, 'plugin-data', 'ext-maintenance', 'security-totp.json'));
    const loaded = loadSystemSettings(this.dataDir);
    this.settings = loaded.kind === 'loaded' ? loaded.settings : structuredClone(DEFAULT_SYSTEM_SETTINGS);
    if (loaded.kind === 'unavailable') {
      this.blockSettings();
      return;
    }
    this.loadSessions();

    const envPassword = opts.password ?? process.env.KENSHIO_WEBUI_PASSWORD;
    if (envPassword && envPassword.trim()) {
      this.settings.webuiPasswordHash = hashPassword(envPassword.trim());
    } else if (!this.authDisabled && !this.settings.webuiPasswordHash) {
      const generated = crypto.randomBytes(9).toString('base64url');
      const settings = { ...this.settings, webuiPasswordHash: hashPassword(generated) };
      try {
        saveSystemSettings(this.dataDir, settings);
      } catch {
        this.blockSettings();
        return;
      }
      this.settings = settings;
      this.generatedPassword = generated;
      console.log(
        `[webui] Initial admin password generated (stored hashed in data/system.json): ${generated}`,
      );
    }
  }

  private blockSettings(): void {
    this.settingsBlocked = true;
    console.error('[webui] Unable to initialize authentication from data/system.json. Repair the settings file or its permissions and restart.');
  }

  /**
   * 启动时加载 `data/webui-sessions.json`：剔除过期/非法/重复记录，最多保留 MAX_SESSIONS 条
   * （保留最晚过期的，避免旧记录挤掉新会话）；有裁剪时同步回写。
   *
   * 文件缺失 = 从未持久化过，视为空；文件损坏/版本不识别 = 视为空会话并**保持原文件不动**、
   * 关闭本进程的持久化（fail-safe：本进程内登录仍可用，但不能覆盖用户可能想恢复的坏文件）。
   */
  private loadSessions(now = Date.now()): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.sessionsPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
      this.persistenceBlocked = true;
      console.error(
        `[webui] Failed to read session store ${this.sessionsPath}; session persistence disabled: ${errorMessage(err)}`,
      );
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (err) {
      this.blockCorruptStore(`invalid JSON (${errorMessage(err)})`);
      return;
    }
    if (
      !isPlainRecord(parsed) ||
      parsed.version !== SESSION_STORE_VERSION ||
      !Array.isArray(parsed.sessions)
    ) {
      this.blockCorruptStore('unexpected shape, expected { version: 1, sessions: [...] }');
      return;
    }

    const loaded: SessionRecord[] = [];
    const seen = new Set<string>();
    for (const entry of parsed.sessions) {
      if (!isPlainRecord(entry)) continue;
      const tokenHash = typeof entry.tokenHash === 'string' ? entry.tokenHash.trim().toLowerCase() : '';
      const expiresAt = entry.expiresAt;
      if (!SESSION_HASH_RE.test(tokenHash) || seen.has(tokenHash)) continue;
      if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= now) continue;
      seen.add(tokenHash);
      loaded.push({ tokenHash, expiresAt });
    }
    loaded.sort((a, b) => b.expiresAt - a.expiresAt);
    const kept = loaded.slice(0, MAX_SESSIONS);
    for (const rec of kept) this.sessions.set(rec.tokenHash, rec);
    if (kept.length !== parsed.sessions.length) this.persistSessions();
  }

  private blockCorruptStore(reason: string): void {
    this.persistenceBlocked = true;
    console.error(
      `[webui] Session store ${this.sessionsPath} is corrupted (${reason}); left untouched and session persistence is disabled. ` +
        'Fix or delete the file and restart to re-enable persistent login.',
    );
  }

  /**
   * 原子落盘（tmp 0600 + rename），失败只记日志：可用性优先，绝不让写盘故障阻断登录。
   * 不落明文 token；`sessions` 顺序即 Map 插入序（新会话在后，裁剪时淘汰最旧）。
   */
  private persistSessions(): void {
    if (this.persistenceBlocked) return;
    try {
      this.writeSessionStore(this.sessions.values());
    } catch (err) {
      console.error(`[webui] Failed to persist WebUI sessions to ${this.sessionsPath}: ${errorMessage(err)}`);
    }
  }

  private writeSessionStore(records: Iterable<SessionRecord>): void {
    const tmpPath = `${this.sessionsPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.mkdirSync(path.dirname(this.sessionsPath), { recursive: true, mode: 0o700 });
      const sessions = Array.from(records, ({ tokenHash, expiresAt }) => ({
        tokenHash,
        expiresAt,
      }));
      const payload = `${JSON.stringify({ version: SESSION_STORE_VERSION, sessions }, null, 2)}\n`;
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(tmpPath, 0o600);
      fs.renameSync(tmpPath, this.sessionsPath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore: 清理失败不影响登录
      }
      throw err;
    }
  }

  get isAuthDisabled(): boolean {
    return this.authDisabled;
  }

  get initialGeneratedPassword(): string | undefined {
    return this.generatedPassword;
  }

  getSettings(): SystemSettings {
    return {
      ...this.settings,
      authRateLimit: { ...this.settings.authRateLimit },
    };
  }

  updateSettings(patch: Record<string, unknown>): SystemSettings {
    if (this.settingsBlocked) throw new Error('WebUI authentication settings unavailable');
    const { next, passwordChanged } = applySystemSettingsPatch(this.settings, patch);
    if (passwordChanged) this.clearAll({ persist: true });
    saveSystemSettings(this.dataDir, next);
    this.settings = next;
    if (passwordChanged) this.generatedPassword = undefined;
    this.onSettingsChanged?.(this.getSettings());
    return this.getSettings();
  }

  registerAuthHook(fn: (req: http.IncomingMessage) => Promise<boolean>): () => void {
    this.authHooks.push(fn);
    return () => {
      const idx = this.authHooks.indexOf(fn);
      if (idx >= 0) this.authHooks.splice(idx, 1);
    };
  }

  get totpState(): TotpStateStore {
    return this.totp;
  }

  /**
   * 请求是否经由 HTTPS（决定 Session Cookie 是否加 `Secure`）。
   * 反向代理后以 `x-forwarded-proto` 为准（需开启 trustProxyHeaders）；直连看 socket 加密。
   */
  isHttpsRequest(req: http.IncomingMessage): boolean {
    if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted) return true;
    if (this.settings.trustProxyHeaders) {
      const proto = req.headers['x-forwarded-proto'];
      const raw = Array.isArray(proto) ? proto.at(-1) : proto;
      if (typeof raw === 'string' && raw.length <= MAX_FORWARDED_HEADER_CHARS) {
        return raw.slice(raw.lastIndexOf(',') + 1).trim().toLowerCase() === 'https';
      }
    }
    return false;
  }

  buildSessionCookie(req: http.IncomingMessage, token: string): string {
    const secure = this.isHttpsRequest(req) ? '; Secure' : '';
    // 持久 Cookie：Max-Age 与会话 TTL 对齐，浏览器重启后 Cookie 仍在（服务端另有持久化会话兜底）。
    const maxAgeSec = Math.max(0, Math.floor(this.sessionTtlMs / 1000));
    return `kenshio_session=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Lax${secure}`;
  }

  buildLogoutCookie(req: http.IncomingMessage): string {
    const secure = this.isHttpsRequest(req) ? '; Secure' : '';
    return `kenshio_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`;
  }

  getClientIp(req: http.IncomingMessage): string {
    if (this.settings.trustProxyHeaders) {
      const xff = req.headers['x-forwarded-for'];
      const raw = Array.isArray(xff) ? xff.join(',') : typeof xff === 'string' ? xff : '';
      if (raw && raw.length <= MAX_FORWARDED_HEADER_CHARS) {
        // 只信任最右一跳（由最近的反向代理追加）：XFF 最左段由客户端随意填写，
        // 若以其作为限流键，攻击者每次换一个伪造值即可无限重试密码。
        const hops = raw.split(',').map((part) => part.trim()).filter(Boolean);
        const ip = parseForwardedIp(hops[hops.length - 1] ?? '');
        if (ip) return ip;
      }
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  extractSessionToken(req: http.IncomingMessage): string | undefined {
    const customHeader = req.headers['x-kenshio-token'];
    if (typeof customHeader === 'string') {
      const trimmed = customHeader.trim();
      if (trimmed && trimmed.length <= MAX_TOKEN_CHARS && !trimmed.includes(',')) return trimmed;
    }
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string') {
      const m = authHeader.match(/^Bearer\s+(\S+)$/i);
      if (m && m[1].length <= MAX_TOKEN_CHARS) return m[1];
    }
    const cookie = req.headers.cookie;
    if (typeof cookie === 'string') {
      for (const part of cookie.split(';')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx <= 0) continue;
        const k = part.slice(0, eqIdx).trim();
        if (k !== 'kenshio_session') continue;
        const rawVal = part.slice(eqIdx + 1).trim();
        if (!rawVal) continue;
        try {
          const decoded = decodeURIComponent(rawVal).trim();
          if (decoded && decoded.length <= MAX_TOKEN_CHARS) return decoded;
        } catch {
          continue;
        }
      }
    }
    return undefined;
  }

  /**
   * 剔除过期会话/路径令牌/限流桶。会话有变化时同步落盘（`persist=false` 由调用方自己收口，
   * 避免一次登录里 prune + createSession 各写一遍）。
   */
  private pruneExpired(now = Date.now(), persist = true): void {
    const expiredHashes: string[] = [];
    for (const [tokenHash, rec] of this.sessions.entries()) {
      if (rec.expiresAt <= now) {
        this.sessions.delete(tokenHash);
        expiredHashes.push(tokenHash);
      }
    }
    for (const tokenHash of expiredHashes) this.removeExtTokensForSession(tokenHash);
    for (const [extTok, rec] of this.extTokens.entries()) {
      if (rec.expiresAt <= now || (!this.authDisabled && !this.sessions.has(rec.sessionTokenHash))) {
        this.extTokens.delete(extTok);
      }
    }
    for (const [ip, bucket] of this.failures.entries()) {
      if (bucket.resetAt <= now) this.failures.delete(ip);
    }
    if (expiredHashes.length > 0 && persist) this.persistSessions();
  }

  private removeExtTokensForSession(tokenHash: string): void {
    for (const [extTok, rec] of this.extTokens.entries()) {
      if (rec.sessionTokenHash === tokenHash) this.extTokens.delete(extTok);
    }
  }

  /** 按哈希删除会话并联动清理绑定它的路径令牌；返回是否真的删掉了会话。 */
  private deleteSessionByHash(tokenHash: string): boolean {
    const deleted = this.sessions.delete(tokenHash);
    if (deleted) this.removeExtTokensForSession(tokenHash);
    return deleted;
  }

  private recordFailure(ip: string, now = Date.now()): void {
    this.pruneExpired(now);
    const limit = this.settings.authRateLimit;
    const bucket = this.failures.get(ip);
    if (!bucket || bucket.resetAt <= now) {
      if (!bucket && this.failures.size >= MAX_FAILURE_KEYS) {
        const oldestIp = this.failures.keys().next().value;
        if (oldestIp !== undefined) this.failures.delete(oldestIp);
      }
      this.failures.set(ip, { count: 1, resetAt: now + limit.windowMs });
    } else {
      bucket.count++;
    }
  }

  async isAuthenticated(req: http.IncomingMessage): Promise<boolean> {
    if (this.authDisabled) return true;
    if (this.settingsBlocked) return false;
    const token = this.extractSessionToken(req);
    if (!token) return false;
    const tokenHash = hashToken(token);
    const rec = this.sessions.get(tokenHash);
    if (!rec) return false;
    if (rec.expiresAt <= Date.now()) {
      this.deleteSessionByHash(tokenHash);
      this.persistSessions();
      return false;
    }
    return true;
  }

  async login(
    req: http.IncomingMessage,
    password: string,
  ): Promise<{ ok: true; token: string; expiresAt: number } | { ok: false; status: number; error: string }> {
    if (this.authDisabled) return { ok: false, status: 403, error: '当前处于无鉴权模式，仅允许查询状态' };
    if (this.settingsBlocked) return { ok: false, status: 503, error: '登录设置不可用，请修复系统配置并重启' };

    const ip = this.getClientIp(req);
    const now = Date.now();
    this.pruneExpired(now);
    const limit = this.settings.authRateLimit;
    const bucket = this.failures.get(ip);
    if (bucket && bucket.resetAt > now && bucket.count >= limit.maxAttempts) {
      return { ok: false, status: 429, error: '登录失败次数过多，请稍后再试' };
    }

    const hash = this.settings.webuiPasswordHash;
    const matched = Boolean(hash && verifyPasswordHash(password, hash));
    if (!matched) {
      this.recordFailure(ip, now);
      return { ok: false, status: 401, error: '密码错误' };
    }

    if (this.totp.enabled) {
      const raw = (req as http.IncomingMessage & { body?: Record<string, unknown> }).body;
      const code = raw?.totpCode ?? raw?.code ?? req.headers['x-totp'];
      const recovery = raw?.recoveryCode ?? raw?.recovery_code ?? raw?.backupCode ??
        (typeof code === 'string' && !/^\d{6}$/.test(code.trim()) ? code : undefined);
      if (!this.totp.verifyCodeOrConsumeRecovery(code, recovery)) {
        this.recordFailure(ip, Date.now());
        return { ok: false, status: 401, error: '附加安全校验未通过（如 2FA）' };
      }
    }

    // Run extra auth hooks (e.g. TOTP 2FA from ext-maintenance)
    for (const hook of [...this.authHooks]) {
      try {
        const ok = await hook(req);
        if (!ok) {
          this.recordFailure(ip, Date.now());
          return { ok: false, status: 401, error: '附加安全校验未通过（如 2FA）' };
        }
      } catch {
        this.recordFailure(ip, Date.now());
        return { ok: false, status: 401, error: '附加安全校验失败' };
      }
    }

    if (hash !== this.settings.webuiPasswordHash) {
      return { ok: false, status: 401, error: '登录期间密码已更改，请重新登录' };
    }
    this.failures.delete(ip);
    const session = this.createSession();
    return { ok: true, token: session.token, expiresAt: session.expiresAt };
  }

  private createSession(): { token: string; expiresAt: number } {
    const now = Date.now();
    this.pruneExpired(now, false);
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.deleteSessionByHash(oldest);
    }
    const token = crypto.randomBytes(24).toString('hex');
    const record: SessionRecord = { tokenHash: hashToken(token), expiresAt: now + this.sessionTtlMs };
    this.sessions.set(record.tokenHash, record);
    this.persistSessions();
    return { token, expiresAt: record.expiresAt };
  }

  /** 吊销单个主会话并清理其绑定的路径令牌；成功删除时同步落盘。 */
  revokeSession(token: string): void {
    if (!token) return;
    const tokenHash = hashToken(token);
    const deleted = this.sessions.delete(tokenHash);
    this.removeExtTokensForSession(tokenHash);
    if (deleted) this.persistSessions();
  }

  issueExtPathToken(
    req: http.IncomingMessage,
    pluginName: string,
  ): { token: string; bridgeNonce: string } {
    const now = Date.now();
    this.pruneExpired(now);
    while (this.extTokens.size >= MAX_EXT_TOKENS) {
      const oldest = this.extTokens.keys().next().value;
      if (oldest === undefined) break;
      this.extTokens.delete(oldest);
    }
    const sessionToken = this.authDisabled ? '' : (this.extractSessionToken(req) ?? '');
    const sessionTokenHash = sessionToken ? hashToken(sessionToken) : '';
    const sessionRec = sessionTokenHash ? this.sessions.get(sessionTokenHash) : undefined;
    const expiresAt = sessionRec?.expiresAt ?? now + this.sessionTtlMs;
    const token = crypto.randomBytes(18).toString('hex');
    const bridgeNonce = crypto.randomBytes(16).toString('hex');
    this.extTokens.set(token, { token, pluginName, sessionTokenHash, expiresAt, bridgeNonce });
    return { token, bridgeNonce };
  }

  /** 取路径令牌对应的 bridge nonce；令牌无效/过期/插件不匹配时返回 undefined（fail-closed）。 */
  getExtBridgeNonce(pluginName: string, pathToken: string): string | undefined {
    if (!this.verifyExtPathToken(pluginName, pathToken)) return undefined;
    return this.extTokens.get(pathToken)?.bridgeNonce;
  }

  verifyExtPathToken(pluginName: string, pathToken: string): boolean {
    if (!pathToken || pathToken.length > MAX_TOKEN_CHARS) return false;
    const rec = this.extTokens.get(pathToken);
    if (!rec || !safeTokenEqual(rec.token, pathToken)) return false;
    if (rec.expiresAt <= Date.now()) {
      this.extTokens.delete(pathToken);
      return false;
    }
    if (!this.authDisabled && !this.sessions.has(rec.sessionTokenHash)) {
      this.extTokens.delete(pathToken);
      return false;
    }
    return rec.pluginName === pluginName;
  }

  /**
   * 清空内存中的会话/路径令牌/限流桶。
   *
   * 默认**不落盘**：`WebuiServiceImpl.stopServer()` 在优雅退出/重启时也会调用它，
   * 若这里清空持久化文件，"服务重启后仍保持登录"就会失效。需要"吊销全部会话并落盘"的
   * 安全语义（如改密，见 `updateSettings`）请传 `{ persist: true }`。
   */
  clearAll(options: { persist?: boolean } = {}): void {
    // 持久化吊销先于内存清理和新密码写入，失败时调用方不能报告操作成功。
    if (options.persist && fs.lstatSync(this.sessionsPath, { throwIfNoEntry: false })) {
      if (this.persistenceBlocked) throw new Error('WebUI session store is unavailable');
      this.writeSessionStore([]);
    }
    this.sessions.clear();
    this.extTokens.clear();
    this.failures.clear();
  }
}
