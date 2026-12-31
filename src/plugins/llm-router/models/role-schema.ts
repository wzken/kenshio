import type { EmbedProfile } from '../../../contracts.ts';
import type { RoleRouteConfig } from '../catalog.ts';
import { MODEL_TASK_ROLES, fail, parseParams, plain, validateModelUid, type Obj } from './shared.ts';

// Disk snapshots can contain dangling references; editing a route requires an existing endpoint.
function sanitizeRoleUid(raw: unknown, ids: Set<string> | undefined, context: string): string {
  const { uid, endpointId } = validateModelUid(raw, context);
  if (ids && !ids.has(endpointId)) fail(400, `Invalid ${context}: unknown endpoint "${endpointId}"`);
  return uid;
}

export function sanitizeRolesForWrite(
  raw: unknown,
  ids?: Set<string>,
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

const PATCHABLE_ROLES = new Set(['chat', 'vision', 'asr', 'distill', 'judge', 'coding']);

export function parseRoleChanges(payload: unknown) {
  if (!plain(payload) || Object.keys(payload).length !== 1 || !plain(payload.changes)
      || !Object.keys(payload.changes).length) {
    fail(400, 'Invalid roles patch: expected a non-empty changes object');
  }
  return Object.entries(payload.changes).map(([role, change]) => {
    if (!PATCHABLE_ROLES.has(role)) fail(400, `Invalid task role "${role}"`);
    if (!plain(change) || Object.keys(change).length !== 2
        || !(change.expected === null || plain(change.expected))
        || !(change.next === null || plain(change.next))) {
      fail(400, `Invalid ${role} patch: expected both expected and next routes or null`);
    }
    // Compare the exact snapshot returned by GET, including empty params and dangling references.
    const { expected } = change;
    if (expected !== null) sanitizeRolesForWrite({ [role]: expected });
    const next = change.next === null ? null : sanitizeRolesForWrite({ [role]: change.next })[role]!;
    if (next?.primary && next.primary === next.fallback) {
      fail(400, `Invalid ${role}: primary and fallback must be different`);
    }
    return { role, expected, next };
  });
}

function sanitizeEmbedProfile(
  raw: unknown,
  modality: 'text' | 'vision',
  ids?: Set<string>,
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

export function sanitizeEmbedProfilesForWrite(
  raw: unknown,
  ids?: Set<string>,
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
