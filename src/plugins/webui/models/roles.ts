import type { EmbedProfile, ModelTaskRole } from '../../../contracts.ts';
import { splitModelUid, type RoleRouteConfig } from '../../llm-router/catalog.ts';
import { validateModelUid } from './sources.ts';
import {
  MODEL_TASK_ROLES,
  fail,
  parseParams,
  plain,
  type Obj,
  type RoleReferenceWarning,
  type RolesSnapshot,
} from './shared.ts';
import { loadStore, withSchema, withStoreWrite, writeStoreFiles } from './store.ts';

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

function sanitizeRoleUid(raw: unknown, ids: Set<string>, context: string): string {
  const { uid, endpointId } = validateModelUid(raw, context);
  if (!ids.has(endpointId)) fail(400, `Invalid ${context}: unknown endpoint "${endpointId}"`);
  return uid;
}

export function sanitizeRolesForWrite(
  raw: unknown,
  ids: Set<string>,
): Record<string, RoleRouteConfig> {
  if (!plain(raw)) fail(400, 'Invalid roles payload: "roles" must be an object');
  const out: Record<string, RoleRouteConfig> = {};
  for (const [role, config] of Object.entries(raw)) {
    if (!(MODEL_TASK_ROLES as readonly string[]).includes(role)) {
      fail(400, `Invalid roles payload: unknown role "${role}"`);
    }
    if (config === undefined || config === null) continue;
    if (!plain(config)) fail(400, `Invalid roles payload: role "${role}" must be an object`);
    for (const key of Object.keys(config)) {
      if (key !== 'primary' && key !== 'fallback' && key !== 'params') {
        fail(400, `Invalid roles payload: unknown field "${key}" in role "${role}"`);
      }
    }
    const entry: RoleRouteConfig = {};
    for (const field of ['primary', 'fallback'] as const) {
      const value = config[field];
      if (value === undefined || value === null || value === '') continue;
      if (typeof value !== 'string') {
        fail(400, `Invalid roles payload: "${role}.${field}" must be a string`);
      }
      entry[field] = sanitizeRoleUid(value, ids, `${role}.${field}`);
    }
    if (config.params !== undefined) entry.params = parseParams(config.params, 'roles payload');
    out[role] = entry;
  }
  return out;
}

function sanitizeEmbedProfile(
  raw: unknown,
  modality: 'text' | 'vision',
  ids: Set<string>,
): EmbedProfile {
  if (!plain(raw)) {
    fail(400, `Invalid embedProfiles payload: "${modality}" must be an object`);
  }
  const failProfile = (message: string): never =>
    fail(400, `Invalid embedProfiles.${modality}: ${message}`);
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) failProfile('"id" must be a non-empty string');
  if (raw.modality !== modality) failProfile(`"modality" must be "${modality}"`);
  const integer = (key: string, min: number, max: number): number => {
    const value = raw[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      failProfile(`"${key}" must be an integer within ${min}..${max}`);
    }
    return value as number;
  };
  const dim = integer('dim', 1, 65536);
  const hotDim = integer('hotDim', 1, dim);
  const coldDim = integer('coldDim', 1, dim);
  if (typeof raw.mrl !== 'boolean') failProfile('"mrl" must be a boolean');
  if (raw.coldType !== 'float' && raw.coldType !== 'int8') {
    failProfile('"coldType" must be "float" or "int8"');
  }
  const queryPrefix = typeof raw.queryPrefix === 'string' ? raw.queryPrefix : '';
  const docPrefix = typeof raw.docPrefix === 'string' ? raw.docPrefix : '';
  if (typeof raw.queryPrefix !== 'string' || queryPrefix.length > 4096) {
    failProfile('"queryPrefix" must be a string (max 4096)');
  }
  if (typeof raw.docPrefix !== 'string' || docPrefix.length > 4096) {
    failProfile('"docPrefix" must be a string (max 4096)');
  }
  const maxTokens = integer('maxTokens', 1, 1_000_000);
  const profile: Obj = {
    ...raw,
    id,
    modality,
    dim,
    mrl: raw.mrl,
    hotDim,
    coldDim,
    coldType: raw.coldType,
    queryPrefix,
    docPrefix,
    maxTokens,
  };
  const modelUid = raw.modelUid;
  if (modelUid !== undefined && modelUid !== null && modelUid !== '') {
    if (typeof modelUid !== 'string') failProfile('"modelUid" must be a string');
    profile.modelUid = sanitizeRoleUid(modelUid, ids, `embedProfiles.${modality}.modelUid`);
  } else {
    delete profile.modelUid;
  }
  return profile as unknown as EmbedProfile;
}

function sanitizeEmbedProfilesForWrite(
  raw: unknown,
  ids: Set<string>,
): Record<string, EmbedProfile> {
  if (!plain(raw)) fail(400, 'Invalid roles payload: "embedProfiles" must be an object');
  const out: Record<string, EmbedProfile> = {};
  for (const [modality, profile] of Object.entries(raw)) {
    if (modality !== 'text' && modality !== 'vision') {
      fail(400, `Invalid embedProfiles payload: unknown profile "${modality}"`);
    }
    out[modality] = sanitizeEmbedProfile(profile, modality, ids);
  }
  return out;
}

export interface WriteRolesResult extends RolesSnapshot {
  ok: true;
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
        value: withSchema({ ...store.endpoints, roles, embedProfiles }),
      },
    ]);
    return { ok: true, ...readRoles(dataDir) };
  });
}
