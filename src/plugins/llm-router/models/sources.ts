import { splitModelUid, type EndpointProtocol } from '../catalog.ts';
import {
  MASKED_SECRET,
  maskBaseUrlForView,
  maskHeadersForView,
  mergeBaseUrlSentinel,
  mergeHeaderSentinels,
  stringRecord,
} from './secrets.ts';
import {
  MAX_MODEL_UID_LENGTH,
  MAX_SOURCE_ID_LENGTH,
  PROTOCOLS,
  RESERVED_KEYS,
  SOURCE_ID_PATTERN,
  USER_PROTOCOLS,
  endpointOfUid,
  fail,
  has,
  plain,
  type Obj,
  type ProviderSourceView,
} from './shared.ts';
import {
  loadStore,
  withSchema,
  withStoreWrite,
  writeStoreFiles,
  type LoadedStore,
} from './store.ts';

export function validateSourceId(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    fail(400, 'Invalid source: "id" must be a non-empty string');
  }
  const id = raw.trim();
  if (id.length > MAX_SOURCE_ID_LENGTH) {
    fail(400, `Invalid source: "id" must be at most ${MAX_SOURCE_ID_LENGTH} characters`);
  }
  if (!SOURCE_ID_PATTERN.test(id)) {
    fail(400, 'Invalid source: "id" may only contain letters, digits, ".", "_" and "-" (no "/")');
  }
  return id;
}

export function validateModelUid(
  raw: unknown,
  label = 'model uid',
): { uid: string; endpointId: string; modelId: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    fail(400, `Invalid ${label}: must be a non-empty string`);
  }
  const uid = raw.trim();
  if (uid.length > MAX_MODEL_UID_LENGTH) {
    fail(400, `Invalid ${label}: length must not exceed ${MAX_MODEL_UID_LENGTH}`);
  }
  if (/[\u0000-\u001f\u007f]/.test(uid)) {
    fail(400, `Invalid ${label}: must not contain control characters`);
  }
  const parts = splitModelUid(uid);
  if (!parts) fail(400, `Invalid ${label} "${uid}": expected "<endpointId>/<modelId>"`);
  return { uid, ...parts };
}

function validateProtocol(raw: unknown): EndpointProtocol {
  if (typeof raw !== 'string' || !(PROTOCOLS as readonly string[]).includes(raw)) {
    fail(400, `Invalid source: "protocol" must be one of ${PROTOCOLS.join(', ')}`);
  }
  return raw as EndpointProtocol;
}

function validateBaseUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    fail(400, 'Invalid source: "baseUrl" must be a non-empty string');
  }
  const baseUrl = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    fail(400, 'Invalid source: "baseUrl" is not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail(400, 'Invalid source: "baseUrl" must use http or https');
  }
  return baseUrl;
}

function validateHeaders(raw: unknown): Record<string, string> | null {
  if (raw === null || raw === '') return null;
  if (!plain(raw)) fail(400, 'Invalid source: "headers" must be an object of strings');
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    const key = name.trim();
    if (!key || RESERVED_KEYS.has(key)) fail(400, `Invalid source: invalid header name "${name}"`);
    if (typeof value !== 'string') fail(400, `Invalid source: header "${key}" must be a string`);
    if (
      /[\u0000-\u001f\u007f]/.test(key) ||
      value.length > 4096 ||
      /[\r\n\u0000]/.test(value)
    ) {
      fail(400, `Invalid source: header "${key}" contains control characters`);
    }
    out[key] = value;
    if (Object.keys(out).length > 50) fail(400, 'Invalid source: too many headers (max 50)');
  }
  return out;
}

function validateApiKey(raw: unknown): string | null {
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') fail(400, 'Invalid source: "apiKey" must be a string');
  if (raw === MASKED_SECRET) return null;
  if (raw.length > 8192 || /[\u0000-\u001f\u007f]/.test(raw)) {
    fail(400, 'Invalid source: "apiKey" contains invalid characters');
  }
  const key = raw.trim();
  return key ? key : null;
}

function validateOptionalText(
  raw: unknown,
  field: 'label' | 'icon',
  maxLength: number,
): string | null {
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') fail(400, `Invalid source: "${field}" must be a string`);
  const value = raw.trim();
  if (!value) return null;
  if (value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
    fail(400, `Invalid source: "${field}" is too long or contains control characters`);
  }
  return value;
}

interface ParsedSourceInput {
  id?: string;
  protocol?: EndpointProtocol;
  baseUrl?: string;
  enabled?: boolean;
  apiKey?: string | null;
  headers?: Record<string, string> | null;
  label?: string | null;
  icon?: string | null;
}

function parseSourceInput(raw: unknown): ParsedSourceInput {
  if (!plain(raw)) fail(400, 'Invalid source payload: expected a JSON object');
  const input: ParsedSourceInput = {};
  if (has(raw, 'id')) input.id = validateSourceId(raw.id);
  if (has(raw, 'protocol')) input.protocol = validateProtocol(raw.protocol);
  if (has(raw, 'baseUrl')) input.baseUrl = validateBaseUrl(raw.baseUrl);
  if (has(raw, 'enabled')) {
    if (typeof raw.enabled !== 'boolean') fail(400, 'Invalid source: "enabled" must be a boolean');
    input.enabled = raw.enabled;
  }
  if (has(raw, 'apiKey')) {
    const parsed = validateApiKey(raw.apiKey);
    input.apiKey = raw.apiKey === MASKED_SECRET ? undefined : parsed;
  }
  if (has(raw, 'headers')) input.headers = validateHeaders(raw.headers);
  if (has(raw, 'label')) input.label = validateOptionalText(raw.label, 'label', 120);
  if (has(raw, 'icon')) input.icon = validateOptionalText(raw.icon, 'icon', 40);
  return input;
}

export function sourceView(raw: Obj, modelCount: number): ProviderSourceView {
  const view: ProviderSourceView = {
    id: typeof raw.id === 'string' ? raw.id : '',
    protocol: typeof raw.protocol === 'string' ? raw.protocol : '',
    baseUrl: maskBaseUrlForView(raw.baseUrl),
    apiKey: typeof raw.apiKey === 'string' && raw.apiKey ? MASKED_SECRET : '',
    enabled: raw.enabled !== false,
    modelCount,
  };
  const headers = stringRecord(raw.headers);
  if (headers) view.headers = maskHeadersForView(headers);
  if (typeof raw.label === 'string' && raw.label) view.label = raw.label;
  if (typeof raw.icon === 'string' && raw.icon) view.icon = raw.icon;
  return view;
}

export const countSourceModels = (catalog: Record<string, Obj>, sourceId: string): number =>
  Object.keys(catalog).filter((uid) => endpointOfUid(uid) === sourceId).length;

export function listSources(dataDir: string): ProviderSourceView[] {
  const store = loadStore(dataDir);
  return store.endpointsList
    .filter((source) => typeof source.id === 'string' && source.id.trim())
    .map((source) => sourceView(source, countSourceModels(store.catalog, String(source.id))));
}

export function getSource(dataDir: string, id: string): ProviderSourceView | undefined {
  const store = loadStore(dataDir);
  const source = store.sourceById.get(id);
  return source ? sourceView(source, countSourceModels(store.catalog, id)) : undefined;
}

export async function createSource(
  dataDir: string,
  rawInput: unknown,
): Promise<ProviderSourceView> {
  const input = parseSourceInput(rawInput);
  if (!input.id) fail(400, 'Invalid source: "id" is required');
  if (!input.protocol) fail(400, 'Invalid source: "protocol" is required');
  if (!(USER_PROTOCOLS as readonly string[]).includes(input.protocol)) {
    fail(400, `Invalid source: protocol "${input.protocol}" cannot be created by users`);
  }
  if (!input.baseUrl) fail(400, 'Invalid source: "baseUrl" is required');
  const baseUrl = mergeBaseUrlSentinel(input.baseUrl, undefined);
  if (input.headers && Object.values(input.headers).includes(MASKED_SECRET)) {
    fail(
      400,
      'Invalid source: headers cannot use the keep-sentinel value when creating a source (there is no saved value to keep)',
    );
  }
  return withStoreWrite(dataDir, () => {
    const store = loadStore(dataDir);
    if (store.sourceById.has(input.id!)) fail(409, `Source "${input.id}" already exists`);
    const endpoint: Obj = {
      id: input.id!,
      protocol: input.protocol!,
      baseUrl,
      enabled: input.enabled ?? true,
    };
    if (input.apiKey) endpoint.apiKey = input.apiKey;
    if (input.headers) endpoint.headers = input.headers;
    if (input.label) endpoint.label = input.label;
    if (input.icon) endpoint.icon = input.icon;
    writeStoreFiles(dataDir, [
      {
        name: 'endpoints.json',
        value: withSchema({ ...store.endpoints, endpoints: [...store.endpointsList, endpoint] }),
      },
    ]);
    return sourceView(endpoint, 0);
  });
}

function migrateSourceReferences(
  store: LoadedStore,
  fromId: string,
  toId: string,
): {
  nextCatalog: Obj;
  nextOverrides: Obj;
  nextRoles: Obj;
  nextEmbedProfiles: Obj;
  nextIgnoredUids: string[];
  migrated: Record<string, number>;
} {
  const migrated = { catalog: 0, overrides: 0, roles: 0, embedProfiles: 0, ignored: 0 };
  const nextCatalog: Obj = { ...store.catalogRaw };
  const nextOverrides: Obj = { ...store.overrides };
  const catalogConflicts: string[] = [];
  const overrideConflicts: string[] = [];
  const moveUid = (uid: string): string | undefined => {
    const parts = splitModelUid(uid);
    return parts && parts.endpointId === fromId ? `${toId}/${parts.modelId}` : undefined;
  };
  for (const [uid, entry] of Object.entries(store.catalog)) {
    const nextUid = moveUid(uid);
    if (!nextUid) continue;
    if (nextUid !== uid && has(nextCatalog, nextUid)) {
      catalogConflicts.push(nextUid);
      continue;
    }
    delete nextCatalog[uid];
    nextCatalog[nextUid] = {
      ...entry,
      uid: nextUid,
      endpointId: toId,
      modelId: splitModelUid(nextUid)!.modelId,
    };
    migrated.catalog += 1;
  }
  for (const [uid, override] of Object.entries(store.overrides)) {
    const nextUid = moveUid(uid);
    if (!nextUid) continue;
    if (nextUid !== uid && has(nextOverrides, nextUid)) {
      overrideConflicts.push(nextUid);
      continue;
    }
    delete nextOverrides[uid];
    nextOverrides[nextUid] = override;
    migrated.overrides += 1;
  }
  if (catalogConflicts.length > 0 || overrideConflicts.length > 0) {
    fail(409, `Cannot rename source "${fromId}" to "${toId}": target model uids already exist`, {
      catalogConflicts,
      overrideConflicts,
    });
  }
  const nextRoles: Obj = {};
  for (const [role, config] of Object.entries(store.roles)) {
    if (!plain(config)) {
      nextRoles[role] = config;
      continue;
    }
    const nextConfig: Obj = { ...config };
    for (const field of ['primary', 'fallback'] as const) {
      if (typeof nextConfig[field] !== 'string') continue;
      const nextUid = moveUid(nextConfig[field].trim());
      if (nextUid) {
        nextConfig[field] = nextUid;
        migrated.roles += 1;
      }
    }
    nextRoles[role] = nextConfig;
  }
  const nextEmbedProfiles: Obj = {};
  for (const [modality, profile] of Object.entries(store.embedProfiles)) {
    if (!plain(profile)) {
      nextEmbedProfiles[modality] = profile;
      continue;
    }
    const nextProfile: Obj = { ...profile };
    if (typeof nextProfile.modelUid === 'string') {
      const nextUid = moveUid(nextProfile.modelUid.trim());
      if (nextUid) {
        nextProfile.modelUid = nextUid;
        migrated.embedProfiles += 1;
      }
    }
    nextEmbedProfiles[modality] = nextProfile;
  }
  const nextIgnoredUids = store.ignoredUids.map((uid) => {
    const nextUid = moveUid(uid);
    if (!nextUid) return uid;
    migrated.ignored += 1;
    return nextUid;
  });
  return { nextCatalog, nextOverrides, nextRoles, nextEmbedProfiles, nextIgnoredUids, migrated };
}

export async function updateSource(
  dataDir: string,
  sourceId: string,
  rawInput: unknown,
): Promise<{
  source: ProviderSourceView;
  renamed?: { from: string; to: string; migrated: Record<string, number> };
}> {
  const input = parseSourceInput(rawInput);
  return withStoreWrite(dataDir, () => {
    const store = loadStore(dataDir);
    const existing = store.sourceById.get(sourceId);
    if (!existing) fail(404, `Source "${sourceId}" not found`);
    const existingProtocol = typeof existing.protocol === 'string' ? existing.protocol : '';
    if (input.protocol === 'builtin' && existingProtocol !== 'builtin') {
      fail(400, 'Invalid source: builtin protocol cannot be assigned to a user source');
    }
    const protocol = input.protocol ?? validateProtocol(existingProtocol);
    const nextId = input.id ?? sourceId;
    const nextSource: Obj = { ...existing, id: nextId, protocol };
    if (input.baseUrl) nextSource.baseUrl = mergeBaseUrlSentinel(input.baseUrl, existing.baseUrl);
    if (!input.baseUrl && typeof existing.baseUrl !== 'string') {
      fail(400, 'Invalid source: "baseUrl" is required');
    }
    if (input.enabled !== undefined) nextSource.enabled = input.enabled;
    if (input.apiKey === null) delete nextSource.apiKey;
    else if (input.apiKey !== undefined) nextSource.apiKey = input.apiKey;
    if (input.headers === null) delete nextSource.headers;
    else if (input.headers !== undefined) {
      nextSource.headers = mergeHeaderSentinels(input.headers, stringRecord(existing.headers));
    }
    if (input.label === null) delete nextSource.label;
    else if (input.label !== undefined) nextSource.label = input.label;
    if (input.icon === null) delete nextSource.icon;
    else if (input.icon !== undefined) nextSource.icon = input.icon;

    const writes = [] as Array<{ name: 'endpoints.json' | 'model-catalog.json'; value: unknown }>;
    let renamed: { from: string; to: string; migrated: Record<string, number> } | undefined;
    let nextEndpoints: Obj;
    if (nextId !== sourceId) {
      if (store.sourceById.has(nextId)) {
        fail(409, `Cannot rename source "${sourceId}" to "${nextId}": target id already exists`);
      }
      const migration = migrateSourceReferences(store, sourceId, nextId);
      nextEndpoints = withSchema({
        ...store.endpoints,
        endpoints: store.endpointsList.map((source) =>
          source.id === sourceId ? nextSource : source,
        ),
        roles: migration.nextRoles,
        embedProfiles: migration.nextEmbedProfiles,
        overrides: migration.nextOverrides,
        ignoredUids: migration.nextIgnoredUids,
      });
      if (migration.migrated.catalog > 0) {
        writes.push({ name: 'model-catalog.json', value: migration.nextCatalog });
      }
      renamed = { from: sourceId, to: nextId, migrated: migration.migrated };
    } else {
      nextEndpoints = withSchema({
        ...store.endpoints,
        endpoints: store.endpointsList.map((source) =>
          source.id === sourceId ? nextSource : source,
        ),
      });
    }
    writes.unshift({ name: 'endpoints.json', value: nextEndpoints });
    writeStoreFiles(dataDir, writes);
    return {
      source: sourceView(nextSource, countSourceModels(store.catalog, nextId)),
      ...(renamed ? { renamed } : {}),
    };
  });
}

export interface DeleteSourceResult {
  deleted: true;
  removed: { models: number; overrides: number; roleRefs: number; embedProfileRefs: number };
}

function collectEndpointRoleRefs(
  roles: Obj,
  endpointId: string,
): Array<{ role: string; field: 'primary' | 'fallback'; uid: string }> {
  const out: Array<{ role: string; field: 'primary' | 'fallback'; uid: string }> = [];
  for (const [role, config] of Object.entries(roles)) {
    if (!plain(config)) continue;
    for (const field of ['primary', 'fallback'] as const) {
      if (typeof config[field] !== 'string' || !config[field].trim()) continue;
      const uid = config[field].trim();
      if (splitModelUid(uid)?.endpointId === endpointId) out.push({ role, field, uid });
    }
  }
  return out;
}

function collectEndpointEmbedRefs(
  embedProfiles: Obj,
  endpointId: string,
): Array<{ profile: string; field: 'modelUid'; uid: string }> {
  const out: Array<{ profile: string; field: 'modelUid'; uid: string }> = [];
  for (const [profile, value] of Object.entries(embedProfiles)) {
    if (!plain(value) || typeof value.modelUid !== 'string') continue;
    const uid = value.modelUid.trim();
    if (splitModelUid(uid)?.endpointId === endpointId) {
      out.push({ profile, field: 'modelUid', uid });
    }
  }
  return out;
}

export async function deleteSource(
  dataDir: string,
  sourceId: string,
  options: { cascade?: boolean } = {},
): Promise<DeleteSourceResult> {
  return withStoreWrite(dataDir, () => {
    const store = loadStore(dataDir);
    if (!store.sourceById.has(sourceId)) fail(404, `Source "${sourceId}" not found`);
    const modelUids = Object.keys(store.catalog).filter(
      (uid) => endpointOfUid(uid) === sourceId,
    );
    const roleRefs = collectEndpointRoleRefs(store.roles, sourceId);
    const embedProfileRefs = collectEndpointEmbedRefs(store.embedProfiles, sourceId);
    if (
      !options.cascade &&
      (modelUids.length > 0 || roleRefs.length > 0 || embedProfileRefs.length > 0)
    ) {
      fail(
        409,
        `Source "${sourceId}" is still in use; pass cascade=true to delete it and clear references`,
        {
          modelCount: modelUids.length,
          models: modelUids.slice(0, 50),
          roleRefs,
          embedProfileRefs,
        },
      );
    }
    const nextCatalog: Obj = { ...store.catalogRaw };
    for (const uid of modelUids) delete nextCatalog[uid];
    const removedOverrides = new Set([
      ...modelUids,
      ...Object.keys(store.overrides).filter((uid) => endpointOfUid(uid) === sourceId),
    ]);
    const nextOverrides: Obj = { ...store.overrides };
    for (const uid of removedOverrides) delete nextOverrides[uid];

    const nextRoles: Obj = {};
    let roleRefsRemoved = 0;
    for (const [role, config] of Object.entries(store.roles)) {
      if (!plain(config)) {
        nextRoles[role] = config;
        continue;
      }
      const nextConfig: Obj = { ...config };
      for (const field of ['primary', 'fallback'] as const) {
        if (typeof nextConfig[field] !== 'string') continue;
        if (splitModelUid(nextConfig[field].trim())?.endpointId === sourceId) {
          delete nextConfig[field];
          roleRefsRemoved += 1;
        }
      }
      nextRoles[role] = nextConfig;
    }
    const nextEmbedProfiles: Obj = {};
    let embedRefsRemoved = 0;
    for (const [modality, profile] of Object.entries(store.embedProfiles)) {
      if (!plain(profile)) {
        nextEmbedProfiles[modality] = profile;
        continue;
      }
      const nextProfile: Obj = { ...profile };
      if (
        typeof nextProfile.modelUid === 'string' &&
        splitModelUid(nextProfile.modelUid.trim())?.endpointId === sourceId
      ) {
        delete nextProfile.modelUid;
        embedRefsRemoved += 1;
      }
      nextEmbedProfiles[modality] = nextProfile;
    }
    const nextEndpoints = withSchema({
      ...store.endpoints,
      endpoints: store.endpointsList.filter((source) => source.id !== sourceId),
      roles: nextRoles,
      embedProfiles: nextEmbedProfiles,
      overrides: nextOverrides,
      ignoredUids: store.ignoredUids.filter(
        (uid) => splitModelUid(uid)?.endpointId !== sourceId,
      ),
    });
    const writes: Array<{ name: 'endpoints.json' | 'model-catalog.json'; value: unknown }> = [
      { name: 'endpoints.json', value: nextEndpoints },
    ];
    if (modelUids.length > 0) writes.push({ name: 'model-catalog.json', value: nextCatalog });
    writeStoreFiles(dataDir, writes);
    return {
      deleted: true,
      removed: {
        models: modelUids.length,
        overrides: removedOverrides.size,
        roleRefs: roleRefsRemoved,
        embedProfileRefs: embedRefsRemoved,
      },
    };
  });
}
