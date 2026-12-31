import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../../../contracts.ts';
import { findReservedKey, writeTextAtomic } from '../../../plugin-kit.ts';
import {
  MODEL_STORE_SCHEMA_VERSION,
  splitModelUid,
  parseModelOverride,
  parseModelCapabilities,
  parseModelQuirks,
  parseModelCallParams,
  type EndpointConfig,
  type EndpointsFileConfig,
  type ModelCatalogEntry,
} from '../catalog.ts';
import {
  PROTOCOLS,
  SOURCE_ID_PATTERN,
  MAX_SOURCE_ID_LENGTH,
  errorMessage,
  fail,
  plain,
  type FileWrite,
  type Obj,
  type StoreFile,
} from './shared.ts';
import { sanitizeRolesForWrite, sanitizeEmbedProfilesForWrite } from './role-schema.ts';
import { maskEndpointsPayloadForView, mergeEndpointSecretsForWrite } from './secrets.ts';

export const storePaths = (dataDir: string): Record<StoreFile, string> => ({
  'endpoints.json': path.join(dataDir, 'endpoints.json'),
  'model-catalog.json': path.join(dataDir, 'model-catalog.json'),
});

// undefined is a missing file; null is an existing or unreadable invalid file.
function readObject(filePath: string): Obj | undefined | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return plain(parsed) ? parsed : null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  }
}

type StoredEndpoints = Obj & Required<Omit<EndpointsFileConfig, 'endpoints'>> & {
  endpoints: (EndpointConfig & Obj)[];
  overrides: Record<string, Obj>;
};
type StoredCatalog = Record<string, ModelCatalogEntry & Obj>;

function defaultEndpoints(): StoredEndpoints {
  return {
    schemaVersion: MODEL_STORE_SCHEMA_VERSION,
    endpoints: [], roles: {}, embedProfiles: {}, overrides: {}, ignoredUids: [],
  };
}

function validUid(uid: unknown): uid is string {
  return typeof uid === 'string' && uid.trim() === uid && Boolean(splitModelUid(uid));
}

function validEndpoints(raw: unknown): raw is StoredEndpoints {
  return plain(raw) && raw.schemaVersion === MODEL_STORE_SCHEMA_VERSION
    && plain(raw.roles) && plain(raw.embedProfiles) && plain(raw.overrides) && Array.isArray(raw.ignoredUids)
    && validRouterConfig(raw);
}

// Programmatic callers may omit optional sections; a persisted snapshot must be complete.
function validRouterConfig(raw: unknown): boolean {
  if (!plain(raw) || findReservedKey(raw)) return false;
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== MODEL_STORE_SCHEMA_VERSION) return false;
  const { endpoints, roles, embedProfiles, overrides, ignoredUids } = raw;
  if (!Array.isArray(endpoints)) return false;
  if (ignoredUids !== undefined && (!Array.isArray(ignoredUids) || !ignoredUids.every(validUid)
      || new Set(ignoredUids).size !== ignoredUids.length)) return false;
  const ids = new Set<string>();
  for (const ep of endpoints) {
    if (!plain(ep) || typeof ep.id !== 'string' || !SOURCE_ID_PATTERN.test(ep.id)
        || ep.id.length > MAX_SOURCE_ID_LENGTH || ids.has(ep.id)
        || typeof ep.protocol !== 'string' || !(PROTOCOLS as readonly string[]).includes(ep.protocol)
        || typeof ep.baseUrl !== 'string' || (ep.protocol !== 'builtin' && !ep.baseUrl.trim())
        || 'enable' in ep || 'disabled' in ep || ('enabled' in ep && typeof ep.enabled !== 'boolean')
        || ('apiKey' in ep && typeof ep.apiKey !== 'string') || ('accessToken' in ep && typeof ep.accessToken !== 'string')
        || ('headers' in ep && (!plain(ep.headers) || !Object.values(ep.headers).every((v) => typeof v === 'string')))) return false;
    ids.add(ep.id);
  }
  if (overrides !== undefined) {
    if (!plain(overrides)) return false;
    for (const [uid, override] of Object.entries(overrides)) {
      if (!validUid(uid) || !plain(override)) return false;
      parseModelOverride(override);
    }
  }
  if (roles !== undefined) {
    if (!plain(roles) || !Object.values(roles).every(plain)) return false;
    sanitizeRolesForWrite(roles);
  }
  if (embedProfiles !== undefined) sanitizeEmbedProfilesForWrite(embedProfiles);
  return true;
}

export function checkRouterInputs(endpoints: unknown, catalog: unknown): void {
  if (endpoints !== undefined && !validRouterConfig(endpoints)) fail(400, 'Invalid endpointsConfig');
  if (catalog !== undefined && !validCatalog(catalog)) fail(400, 'Invalid model catalog');
}

export function validCatalog(raw: unknown): raw is StoredCatalog {
  if (!plain(raw) || findReservedKey(raw)) return false;
  for (const [uid, entry] of Object.entries(raw)) {
    const parts = splitModelUid(uid);
    if (!parts || !validUid(uid) || !plain(entry) || uid !== entry.uid
        || parts.endpointId !== entry.endpointId || parts.modelId !== entry.modelId
        || ('manual' in entry && typeof entry.manual !== 'boolean')
        || 'enable' in entry || 'enabled' in entry || 'disabled' in entry
        || !plain(entry.capabilities) || !plain(entry.quirks)) return false;
    const caps = entry.capabilities;
    if (!['vision', 'tools', 'jsonMode', 'reasoning', 'embedding'].every((key) => typeof caps[key] === 'boolean')) return false;
    parseModelCapabilities(caps);
    parseModelQuirks(entry.quirks);
    parseModelCallParams(entry.defaultParams);
  }
  return true;
}

// Only absent files have defaults. No read path creates, repairs or backs up files.
function readChecked<T>(file: string, valid: (raw: unknown) => raw is T, empty: T): T | null {
  const raw = readObject(file);
  if (raw === undefined) return empty;
  try {
    return valid(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function readModelFiles(dataDir: string) {
  const paths = storePaths(dataDir);
  const endpoints = readChecked(paths['endpoints.json'], validEndpoints, defaultEndpoints());
  const catalog = readChecked<StoredCatalog>(paths['model-catalog.json'], validCatalog, {});
  if (!endpoints || !catalog) {
    const corruptFiles: StoreFile[] = [];
    if (!endpoints) corruptFiles.push('endpoints.json');
    if (!catalog) corruptFiles.push('model-catalog.json');
    fail(500, `Models store is corrupted or unsupported: ${corruptFiles.join(', ')}. ` +
      `Expected endpoint schemaVersion ${MODEL_STORE_SCHEMA_VERSION} and current catalog entries. Files left untouched.`,
      { corruptFiles });
  }
  return { endpoints, catalog };
}

export function readEndpointsConfigForView(dataDir: string): unknown {
  return maskEndpointsPayloadForView(readModelFiles(dataDir).endpoints);
}

export async function writeEndpointsConfig(dataDir: string, payload: unknown): Promise<unknown> {
  return withStoreWrite(dataDir, () => {
    const previous = readModelFiles(dataDir).endpoints;
    const badKey = findReservedKey(payload);
    if (badKey) fail(400, `Invalid endpoints.json: forbidden key "${badKey}"`);
    if (!validEndpoints(payload)) {
      fail(400, `Invalid endpoints.json: expected schemaVersion ${MODEL_STORE_SCHEMA_VERSION}, endpoints, roles, embedProfiles, overrides and ignoredUids`);
    }
    const merged = {
      ...payload,
      endpoints: mergeEndpointSecretsForWrite(payload.endpoints, previous.endpoints),
    };
    writeJsonAtomic(storePaths(dataDir)['endpoints.json'], merged);
    return maskEndpointsPayloadForView(merged);
  });
}

const writeQueues = new Map<string, Promise<void>>();

export async function withStoreWrite<T>(dataDir: string, task: () => T | Promise<T>): Promise<T> {
  const previous = writeQueues.get(dataDir) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate);
  writeQueues.set(dataDir, chained);
  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (writeQueues.get(dataDir) === chained) writeQueues.delete(dataDir);
  }
}

export function writeStoreFiles(dataDir: string, writes: FileWrite[]): void {
  if (writes.length === 0) return;
  const paths = storePaths(dataDir);
  const previous = new Map<StoreFile, string | undefined>();
  for (const write of writes) {
    const filePath = paths[write.name];
    previous.set(write.name, fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined);
  }
  for (const write of writes) {
    const previousText = previous.get(write.name);
    if (previousText === undefined) continue;
    try {
      writeTextAtomic(`${paths[write.name]}.bak`, previousText);
    } catch (err) {
      fail(500, `Failed to back up ${write.name} before writing: ${errorMessage(err)}`);
    }
  }
  const written: StoreFile[] = [];
  try {
    for (const write of writes) {
      writeJsonAtomic(paths[write.name], write.value);
      written.push(write.name);
    }
  } catch (err) {
    const failedRestores: StoreFile[] = [];
    for (const name of written.reverse()) {
      const previousText = previous.get(name);
      try {
        if (previousText === undefined) fs.rmSync(paths[name], { force: true });
        else writeTextAtomic(paths[name], previousText);
      } catch {
        failedRestores.push(name);
      }
    }
    const rollbackError = failedRestores.length ? `; rollback failed for ${failedRestores.join(', ')}` : '';
    fail(500, `Failed to write models store: ${errorMessage(err)}${rollbackError}`);
  }
}

export interface LoadedStore {
  endpoints: Obj;
  endpointsList: Obj[];
  sourceById: Map<string, Obj>;
  catalog: Record<string, Obj>;
  overrides: Record<string, Obj>;
  endpointIds: Set<string>;
  roles: Obj;
  embedProfiles: Obj;
  ignoredUids: string[];
}

export function loadStore(dataDir: string): LoadedStore {
  const { endpoints, catalog } = readModelFiles(dataDir);
  const sourceById = new Map<string, Obj>();
  for (const source of endpoints.endpoints) sourceById.set(source.id, source);
  return {
    endpoints,
    endpointsList: endpoints.endpoints,
    sourceById,
    catalog,
    overrides: endpoints.overrides,
    endpointIds: new Set(sourceById.keys()),
    roles: endpoints.roles,
    embedProfiles: endpoints.embedProfiles,
    ignoredUids: endpoints.ignoredUids,
  };
}

export function readModelsView(dataDir: string): {
  endpoints: unknown;
  catalog: Record<string, unknown>;
  overrides: Record<string, unknown>;
} {
  const store = loadStore(dataDir);
  return {
    endpoints: maskEndpointsPayloadForView(store.endpoints),
    catalog: store.catalog,
    overrides: store.overrides,
  };
}

export function readIgnoredModelUids(dataDir: string): string[] {
  return loadStore(dataDir).ignoredUids;
}
