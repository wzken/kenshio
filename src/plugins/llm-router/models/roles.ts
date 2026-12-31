import { isDeepStrictEqual } from 'node:util';
import type { EmbedProfile, ModelTaskRole } from '../../../contracts.ts';
import { splitModelUid, type RoleRouteConfig } from '../catalog.ts';
import { buildProviderView, buildRoleRefIndex } from './providers.ts';
import { parseRoleChanges, sanitizeRolesForWrite, sanitizeEmbedProfilesForWrite } from './role-schema.ts';
import {
  MODEL_TASK_ROLES,
  fail,
  plain,
  validateModelUid,
  type Obj,
  type RoleReferenceWarning,
  type RolesSnapshot,
} from './shared.ts';
import { loadStore, withStoreWrite, writeStoreFiles } from './store.ts';

function collectRoleWarnings(
  roles: Obj,
  embedProfiles: Obj,
  ids: Set<string>,
): RoleReferenceWarning[] {
  const warnings: RoleReferenceWarning[] = [];
  const checkUid = (uid: string): { ok: boolean; reason: string } => {
    const parts = splitModelUid(uid);
    if (!parts) return { ok: false, reason: 'invalid-uid' };
    if (!ids.has(parts.endpointId)) return { ok: false, reason: 'unknown-endpoint' };
    return { ok: true, reason: '' };
  };
  for (const [role, config] of Object.entries(roles)) {
    if (!plain(config)) continue;
    for (const field of ['primary', 'fallback'] as const) {
      if (typeof config[field] !== 'string' || !config[field].trim()) continue;
      const uid = config[field].trim();
      const check = checkUid(uid);
      if (!check.ok) {
        warnings.push({
          scope: 'role',
          role: role as ModelTaskRole,
          field,
          uid,
          reason: check.reason,
        });
      }
    }
  }
  for (const [profile, value] of Object.entries(embedProfiles)) {
    if (!plain(value) || typeof value.modelUid !== 'string' || !value.modelUid.trim()) continue;
    const uid = value.modelUid.trim();
    const check = checkUid(uid);
    if (!check.ok) {
      warnings.push({
        scope: 'embedProfile',
        profile: profile === 'vision' ? 'vision' : 'text',
        field: 'modelUid',
        uid,
        reason: check.reason,
      });
    }
  }
  return warnings;
}

export function readRoles(dataDir: string): RolesSnapshot {
  const store = loadStore(dataDir);
  const roles: Record<string, RoleRouteConfig> = {};
  for (const role of MODEL_TASK_ROLES) {
    const config = store.roles[role];
    if (plain(config)) roles[role] = config as RoleRouteConfig;
  }
  const embedProfiles: Record<string, EmbedProfile> = {};
  for (const modality of ['text', 'vision'] as const) {
    const profile = store.embedProfiles[modality];
    if (plain(profile)) embedProfiles[modality] = profile as unknown as EmbedProfile;
  }
  return {
    roles,
    embedProfiles,
    warnings: collectRoleWarnings(store.roles, store.embedProfiles, store.endpointIds),
  };
}

export interface WriteRolesResult extends RolesSnapshot {
  ok: true;
}

export async function patchChatPrimary(dataDir: string, payload: unknown): Promise<WriteRolesResult> {
  if (!plain(payload) || Object.keys(payload).some((key) => key !== 'primary' && key !== 'expectedPrimary')) {
    fail(400, 'Invalid chat route payload: expected primary and expectedPrimary');
  }
  const { uid: primary, endpointId } = validateModelUid(payload.primary, 'primary');
  const expected = payload.expectedPrimary === null
    ? null : validateModelUid(payload.expectedPrimary, 'expectedPrimary').uid;
  return withStoreWrite(dataDir, () => {
    const store = loadStore(dataDir);
    const current = plain(store.roles.chat) ? store.roles.chat : {};
    const previous = typeof current.primary === 'string' ? current.primary.trim() || null : null;
    if (previous !== expected) fail(409, 'Chat primary changed; refresh before switching models');

    const entry = store.catalog[primary];
    if (!entry) fail(404, 'Chat model not found');
    const provider = buildProviderView(
      primary, entry, store.sourceById.get(endpointId), store.overrides[primary], buildRoleRefIndex(store.roles),
    );
    const { embedding, decision } = provider.effectiveCapabilities;
    if (provider.orphan || !provider.effectiveEnabled || provider.protocol === 'builtin' || embedding || decision) {
      fail(400, 'Expected an enabled chat model with an active source');
    }

    const chat: Obj = { ...current, primary };
    if (typeof chat.fallback === 'string' && chat.fallback.trim() === primary) delete chat.fallback;
    const roles = { ...store.roles, chat };
    writeStoreFiles(dataDir, [{ name: 'endpoints.json', value: { ...store.endpoints, roles } }]);
    return { ok: true, ...readRoles(dataDir) };
  });
}

export async function patchRoles(dataDir: string, payload: unknown): Promise<WriteRolesResult> {
  const changes = parseRoleChanges(payload);
  return withStoreWrite(dataDir, () => {
    const store = loadStore(dataDir);
    for (const { role, expected } of changes) {
      if (!isDeepStrictEqual(store.roles[role] ?? null, expected)) {
        fail(409, `Route "${role}" changed; refresh before saving`, { role });
      }
    }
    const roles = { ...store.roles };
    const refs = buildRoleRefIndex(roles);
    for (const { role, next } of changes) {
      if (next === null) {
        delete roles[role];
        continue;
      }
      for (const field of ['primary', 'fallback'] as const) {
        const uid = next[field];
        if (!uid) continue;
        const entry = store.catalog[uid];
        if (!entry) fail(404, `Model not found for ${role}.${field}`);
        const provider = buildProviderView(
          uid, entry, store.sourceById.get(entry.endpointId as string), store.overrides[uid], refs,
        );
        const { protocol, effectiveCapabilities: caps } = provider;
        if (provider.orphan || !provider.effectiveEnabled || protocol === 'builtin' || caps.embedding
            || (caps.decision && (role !== 'judge' || (protocol !== 'openai' && protocol !== 'gemini')))
            || (role === 'vision' && !caps.vision) || (role === 'asr' && protocol !== 'openai')) {
          fail(400, `Expected an enabled, compatible model with an active source for ${role}.${field}`);
        }
      }
      roles[role] = next;
    }
    writeStoreFiles(dataDir, [{ name: 'endpoints.json', value: { ...store.endpoints, roles } }]);
    return { ok: true, ...readRoles(dataDir) };
  });
}

export async function writeRoles(
  dataDir: string,
  rawPayload: unknown,
): Promise<WriteRolesResult> {
  if (!plain(rawPayload)) fail(400, 'Invalid roles payload: expected a JSON object');
  for (const key of Object.keys(rawPayload)) {
    if (key !== 'roles' && key !== 'embedProfiles') {
      fail(400, `Invalid roles payload: unknown field "${key}"`);
    }
  }
  if (!Object.prototype.hasOwnProperty.call(rawPayload, 'roles')) {
    fail(400, 'Invalid roles payload: "roles" is required');
  }
  return withStoreWrite(dataDir, () => {
    const store = loadStore(dataDir);
    const roles = sanitizeRolesForWrite(rawPayload.roles, store.endpointIds);
    const embedProfiles =
      rawPayload.embedProfiles === undefined
        ? store.embedProfiles
        : sanitizeEmbedProfilesForWrite(rawPayload.embedProfiles, store.endpointIds);
    writeStoreFiles(dataDir, [
      {
        name: 'endpoints.json',
        value: { ...store.endpoints, roles, embedProfiles },
      },
    ]);
    return { ok: true, ...readRoles(dataDir) };
  });
}
