import fs from 'node:fs';
import path from 'node:path';
import type { AuthService, Context, UnifiedMessageEvent } from '../contracts.ts';

export interface AdminEntry {
  platform: string;
  uid: string;
}

export interface AuthPluginConfig {
  adminsPath?: string;
}

export const name = 'auth';
export const provide = 'auth';
export const inject: string[] = [];

function parseAdmins(raw: unknown): AdminEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: AdminEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.platform === 'string' &&
      record.platform.length > 0 &&
      typeof record.uid === 'string' &&
      record.uid.length > 0
    ) {
      entries.push({ platform: record.platform, uid: record.uid });
    }
  }
  return entries;
}

export function apply(ctx: Context, config: AuthPluginConfig = {}) {
  const rootDir = process.env.KENSHIO_ROOT_DIR ?? process.cwd();
  const adminsPath = config.adminsPath ?? path.join(rootDir, 'data', 'admins.json');

  let cachedStatKey = '';
  let cachedAdmins: AdminEntry[] = [];

  function loadAdmins(): AdminEntry[] {
    try {
      const stat = fs.statSync(adminsPath);
      const statKey = `${stat.mtimeMs}:${stat.ino}:${stat.size}`;
      if (statKey === cachedStatKey) {
        return cachedAdmins;
      }
      const raw = JSON.parse(fs.readFileSync(adminsPath, 'utf8'));
      cachedAdmins = parseAdmins(raw);
      cachedStatKey = statKey;
      return cachedAdmins;
    } catch {
      // Fail-closed when admins.json is absent or malformed.
      cachedAdmins = [];
      cachedStatKey = '';
      return cachedAdmins;
    }
  }

  const service: AuthService = {
    isAdmin(event: UnifiedMessageEvent): boolean {
      // Strictly check Bot admin whitelist (`data/admins.json`).
      // Group roles (`event.senderRole`: 'owner' | 'admin') NEVER grant Bot admin privilege.
      if (!event || typeof event.platform !== 'string' || typeof event.senderId !== 'string') {
        return false;
      }
      const admins = loadAdmins();
      return admins.some((a) => a.platform === event.platform && a.uid === event.senderId);
    },
  };

  ctx.provide('auth', service);
}
