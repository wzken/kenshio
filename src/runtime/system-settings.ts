import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SECRET_PLACEHOLDER, writeJsonAtomic } from '../plugin-kit.ts';

export { writeJsonAtomic };

export interface AuthRateLimitConfig {
  maxAttempts: number;
  windowMs: number;
}

export interface SystemSettings {
  timezone: string;
  hfMirror: string;
  httpProxy: string;
  noProxy: string[];
  cacheMaxMb: number;
  authRateLimit: AuthRateLimitConfig;
  trustProxyHeaders: boolean;
  webuiPasswordHash?: string;
}

export const DEFAULT_SYSTEM_SETTINGS: SystemSettings = {
  timezone: 'Asia/Shanghai',
  hfMirror: '',
  httpProxy: '',
  noProxy: ['localhost', '127.0.0.1', '::1', '10.*', '192.168.*'],
  cacheMaxMb: 512,
  authRateLimit: { maxAttempts: 5, windowMs: 15 * 60_000 },
  trustProxyHeaders: false,
};

function isHttpProxyUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * scrypt 成本参数。生产默认 N=16384（单次约 60–90ms，故意慢）；测试环境降到 N=1024
 * （约 5ms），否则 webui 套件里 20+ 次建服/登录会各付一次 80ms。
 *
 * 只接受显式标记成本的 `scrypt:N:salt:hash`。
 */
function scryptCost(): number {
  // VITEST 由 vitest 注入；只影响测试进程，生产进程永远拿默认值
  return process.env.VITEST ? 1024 : 16_384;
}

function derive(password: string, salt: string, cost: number): Buffer {
  return crypto.scryptSync(password, salt, 32, { N: cost, maxmem: 64 * 1024 * 1024 });
}

export function hashPassword(password: string, salt?: string, cost?: number): string {
  const realSalt = salt ?? crypto.randomBytes(16).toString('hex');
  const realCost = cost ?? scryptCost();
  const derived = derive(password, realSalt, realCost).toString('hex');
  return `scrypt:${realCost}:${realSalt}:${derived}`;
}

function parsePasswordHash(stored: string): { cost: number; salt: string; expectedHex: string } | undefined {
  const parts = stored.split(':');
  if (parts.length !== 4 || parts[0] !== 'scrypt' || !/^[1-9]\d*$/.test(parts[1])) return undefined;
  const [, costText, salt, expectedHex] = parts;
  const cost = Number(costText);
  if (!Number.isInteger(cost) || cost < 1024 || cost > 262_144 || (cost & (cost - 1)) ||
    !salt || !/^[a-f\d]{64}$/i.test(expectedHex)) return undefined;
  return { cost, salt, expectedHex };
}

export function verifyPasswordHash(password: string, stored: string): boolean {
  const hash = parsePasswordHash(stored);
  if (!hash) return false;
  try {
    return crypto.timingSafeEqual(derive(password, hash.salt, hash.cost), Buffer.from(hash.expectedHex, 'hex'));
  } catch {
    return false;
  }
}

function defaultSettings(): SystemSettings {
  return {
    ...DEFAULT_SYSTEM_SETTINGS,
    authRateLimit: { ...DEFAULT_SYSTEM_SETTINGS.authRateLimit },
    noProxy: [...DEFAULT_SYSTEM_SETTINGS.noProxy],
  };
}

export function readSystemSettings(dataDir: string): SystemSettings {
  const result = loadSystemSettings(dataDir);
  if (result.kind === 'unavailable') throw new Error('Cannot read invalid or unavailable system.json', { cause: result.error });
  return result.kind === 'loaded' ? result.settings : defaultSettings();
}

export function loadSystemSettings(dataDir: string):
  | { kind: 'loaded'; settings: SystemSettings }
  | { kind: 'missing' }
  | { kind: 'unavailable'; error: unknown } {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dataDir, 'system.json'), 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'unavailable', error };
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('invalid system settings object');
    }
    const settings = parseSystemSettings(value as Record<string, unknown>);
    return { kind: 'loaded', settings };
  } catch (error) {
    return { kind: 'unavailable', error };
  }
}

function parseSystemSettings(value: Record<string, unknown>): SystemSettings {
  const { webuiPasswordHash, ...fields } = value;
  if (Object.keys(fields).some(key => !Object.hasOwn(DEFAULT_SYSTEM_SETTINGS, key))) {
    throw new Error('Unsupported system.json field');
  }
  if (webuiPasswordHash !== undefined && (typeof webuiPasswordHash !== 'string' || !parsePasswordHash(webuiPasswordHash))) {
    throw new Error('Invalid WebUI password verifier');
  }
  const { next } = applySystemSettingsPatch(defaultSettings(), fields);
  if (webuiPasswordHash !== undefined) next.webuiPasswordHash = webuiPasswordHash;
  return next;
}

export function saveSystemSettings(dataDir: string, next: SystemSettings): void {
  const current = loadSystemSettings(dataDir);
  if (current.kind === 'unavailable') throw new Error('Cannot replace unreadable or invalid system.json', { cause: current.error });
  writeJsonAtomic(path.join(dataDir, 'system.json'), parseSystemSettings({ ...next }));
}

export function getPublicSystemSettings(
  settings: SystemSettings,
): Omit<SystemSettings, 'webuiPasswordHash'> & { hasPassword: boolean } {
  const { webuiPasswordHash, ...rest } = settings;
  return {
    ...rest,
    httpProxy: publicHttpProxy(rest.httpProxy),
    noProxy: [...rest.noProxy],
    hasPassword: Boolean(webuiPasswordHash),
  };
}

function publicHttpProxy(value: string): string {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (!url.username && !url.password && !url.search && !url.hash &&
      (url.protocol === 'http:' || url.protocol === 'https:')) return value;
  } catch {
    // Preserve invalid configured values without returning raw text to the browser.
  }
  return SECRET_PLACEHOLDER;
}

export function applySystemSettingsPatch(
  current: SystemSettings,
  patch: Record<string, unknown>,
): { next: SystemSettings; passwordChanged: boolean } {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Invalid settings payload');
  }
  if (
    Object.prototype.hasOwnProperty.call(patch, 'webuiPasswordHash') &&
    patch.webuiPasswordHash !== undefined
  ) {
    throw new Error('Field "webuiPasswordHash" cannot be overwritten directly');
  }

  if ('githubProxy' in patch || 'allowedCliProfiles' in patch) throw new Error('Unsupported system settings field');
  const next: SystemSettings = {
    ...current,
    authRateLimit: { ...current.authRateLimit },
    noProxy: [...current.noProxy],
  };

  const stringKeys = ['timezone', 'hfMirror', 'httpProxy'] as const;
  for (const key of stringKeys) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== 'string') throw new Error(`Field "${key}" must be a string`);
      if (key === 'httpProxy') {
        const proxy = patch[key].trim();
        if (proxy === SECRET_PLACEHOLDER) continue;
        if (proxy && !isHttpProxyUrl(proxy)) {
          throw new Error('Field "httpProxy" must be an http:// or https:// URL');
        }
        next.httpProxy = proxy;
      } else {
        next[key] = patch[key];
      }
    }
  }

  if (patch.noProxy !== undefined) {
    if (!Array.isArray(patch.noProxy) || patch.noProxy.some((item) => typeof item !== 'string')) {
      throw new Error('Field "noProxy" must be an array of strings');
    }
    const items = patch.noProxy.filter((item): item is string => typeof item === 'string');
    next.noProxy = [
      ...new Set(
        items
          .map((item) => item.trim())
          .filter((item) => item && !item.includes('\0')),
      ),
    ];
  }

  if (patch.cacheMaxMb !== undefined) {
    if (typeof patch.cacheMaxMb !== 'number' || !Number.isFinite(patch.cacheMaxMb) || patch.cacheMaxMb < 16) {
      throw new Error('Field "cacheMaxMb" must be a number >= 16');
    }
    next.cacheMaxMb = patch.cacheMaxMb;
  }

  if (patch.trustProxyHeaders !== undefined) {
    if (typeof patch.trustProxyHeaders !== 'boolean') {
      throw new Error('Field "trustProxyHeaders" must be a boolean');
    }
    next.trustProxyHeaders = patch.trustProxyHeaders;
  }

  if (patch.authRateLimit !== undefined) {
    if (!patch.authRateLimit || typeof patch.authRateLimit !== 'object' || Array.isArray(patch.authRateLimit)) {
      throw new Error('Field "authRateLimit" must be an object');
    }
    const rl = patch.authRateLimit as Record<string, unknown>;
    if (Object.keys(rl).some(key => !Object.hasOwn(DEFAULT_SYSTEM_SETTINGS.authRateLimit, key))) {
      throw new Error('Unsupported authRateLimit field');
    }
    if (rl.maxAttempts !== undefined) {
      if (typeof rl.maxAttempts !== 'number' || !Number.isFinite(rl.maxAttempts) || rl.maxAttempts < 1) {
        throw new Error('Field "authRateLimit.maxAttempts" must be a number >= 1');
      }
      next.authRateLimit.maxAttempts = Math.floor(rl.maxAttempts);
    }
    if (rl.windowMs !== undefined) {
      if (typeof rl.windowMs !== 'number' || !Number.isFinite(rl.windowMs) || rl.windowMs < 1000) {
        throw new Error('Field "authRateLimit.windowMs" must be a number >= 1000');
      }
      next.authRateLimit.windowMs = Math.floor(rl.windowMs);
    }
  }

  let passwordChanged = false;
  if (patch.newPassword !== undefined && patch.newPassword !== '') {
    if (typeof patch.newPassword !== 'string') {
      throw new Error('Field "newPassword" must be a string');
    }
    const trimmed = patch.newPassword.trim();
    if (trimmed.length > 0 && trimmed.length < 4) {
      throw new Error('Field "newPassword" must be at least 4 characters');
    }
    if (trimmed.length >= 4) {
      next.webuiPasswordHash = hashPassword(trimmed);
      passwordChanged = true;
    }
  }

  return { next, passwordChanged };
}
