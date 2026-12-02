import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeJsonAtomic } from '../../../contracts.ts';
import {
  MODEL_STORE_SCHEMA_VERSION,
  migrateLegacyModelStoreFiles,
  splitModelUid,
} from '../../llm-router/catalog.ts';
import {
  RESERVED_KEYS,
  endpointOfUid,
  errorMessage,
  fail,
  objectMap,
  plain,
  uidList,
  type FileWrite,
  type ModelsStoreLogger,
  type NormalizeModelsResult,
  type Obj,
  type StoreFile,
} from './shared.ts';
import { maskEndpointsPayloadForView } from './secrets.ts';

export const storePaths = (dataDir: string): Record<StoreFile, string> => ({
  'endpoints.json': path.join(dataDir, 'endpoints.json'),
  'model-catalog.json': path.join(dataDir, 'model-catalog.json'),
});

interface JsonState {
  exists: boolean;
  ok: boolean;
  value: unknown;
}

export function readState(filePath: string): JsonState {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { exists: false, ok: true, value: undefined };
  }
  if (!raw.trim()) return { exists: true, ok: false, value: undefined };
  try {
    return { exists: true, ok: true, value: JSON.parse(raw) };
  } catch {
    return { exists: true, ok: false, value: undefined };
  }
}

export function corruptFiles(dataDir: string): StoreFile[] {
  const paths = storePaths(dataDir);
  return (Object.keys(paths) as StoreFile[]).filter((name) => {
    const state = readState(paths[name]);
    return state.exists && (!state.ok || !plain(state.value));
  });
}

export function findCorruptModelStoreFiles(dataDir: string): StoreFile[] {
  return corruptFiles(dataDir);
}

export function defaultEndpoints(): Obj {
  return {
    schemaVersion: MODEL_STORE_SCHEMA_VERSION,
    endpoints: [],
    roles: {},
    embedProfiles: {},
    overrides: {},
    ignoredUids: [],
  };
}

export const withSchema = (endpoints: Obj): Obj => ({
  ...endpoints,
  schemaVersion: MODEL_STORE_SCHEMA_VERSION,
});

export const endpointList = (endpoints: Obj): Obj[] =>
  Array.isArray(endpoints.endpoints) ? endpoints.endpoints.filter(plain) : [];

export function endpointIds(endpoints: Obj): Set<string> {
  const ids = new Set<string>();
  for (const endpoint of endpointList(endpoints)) {
    if (typeof endpoint.id === 'string' && endpoint.id.trim()) ids.add(endpoint.id.trim());
  }
  return ids;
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
      fs.writeFileSync(`${paths[write.name]}.bak`, previousText, 'utf8');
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
    for (const name of written) {
      const previousText = previous.get(name);
      if (previousText !== undefined) {
        try {
          fs.writeFileSync(paths[name], previousText, 'utf8');
        } catch {
          // 回滚也失败时保留现场，向上抛原始错误。
        }
      }
    }
    fail(500, `Failed to write models store: ${errorMessage(err)}`);
  }
}

export function normalizeModelsStore(
  dataDir: string,
  _options: { logger?: ModelsStoreLogger } = {},
): NormalizeModelsResult {
  const result: NormalizeModelsResult = {
    changed: false,
    changedFiles: [],
    orphanUids: [],
    warnings: [],
  };
  const markChanged = (name: StoreFile): void => {
    result.changed = true;
    if (!result.changedFiles.includes(name)) result.changedFiles.push(name);
  };
  try {
    const migrated = migrateLegacyModelStoreFiles(dataDir);
    result.warnings.push(...migrated.warnings);
    if (migrated.changed) markChanged('endpoints.json');
  } catch (err) {
    fail(500, errorMessage(err));
  }

  const writes: FileWrite[] = [];
  const paths = storePaths(dataDir);
  const endpointsState = readState(paths['endpoints.json']);
  let endpoints = defaultEndpoints();
  if (endpointsState.exists && (!endpointsState.ok || !plain(endpointsState.value))) {
    result.warnings.push('endpoints.json 不是合法 JSON 对象，已跳过迁移（原文件未改动）');
  } else if (endpointsState.exists && plain(endpointsState.value)) {
    const next: Obj = { ...endpointsState.value };
    let changed = false;
    if (!Array.isArray(next.endpoints)) {
      next.endpoints = [];
      changed = true;
    }
    for (const key of ['roles', 'embedProfiles', 'overrides'] as const) {
      if (!plain(next[key])) {
        next[key] = {};
        changed = true;
      } else {
        const map = objectMap(next[key]);
        if (!isDeepStrictEqual(map, next[key])) {
          next[key] = map;
          changed = true;
        }
      }
    }
    const ignored = uidList(next.ignoredUids);
    if (!Array.isArray(next.ignoredUids) || !isDeepStrictEqual(ignored, next.ignoredUids)) {
      next.ignoredUids = ignored;
      changed = true;
    }
    if (next.schemaVersion !== MODEL_STORE_SCHEMA_VERSION) {
      next.schemaVersion = MODEL_STORE_SCHEMA_VERSION;
      changed = true;
    }
    endpoints = next;
    if (changed) {
      writes.push({ name: 'endpoints.json', value: next });
      markChanged('endpoints.json');
    }
  }

  const catalogState = readState(paths['model-catalog.json']);
  let catalog: Obj = {};
  if (catalogState.exists && (!catalogState.ok || !plain(catalogState.value))) {
    result.warnings.push('model-catalog.json 不是合法 JSON 对象，已跳过迁移（原文件未改动）');
  } else if (catalogState.exists && plain(catalogState.value)) {
    const next: Obj = {};
    let changed = false;
    for (const [uid, raw] of Object.entries(catalogState.value)) {
      if (RESERVED_KEYS.has(uid)) {
        changed = true;
        result.warnings.push(`model-catalog.json 含保留键 "${uid}"，已忽略`);
        continue;
      }
      if (!plain(raw)) {
        next[uid] = raw;
        result.warnings.push(`model-catalog.json 条目 "${uid}" 不是对象，已跳过迁移`);
        continue;
      }
      const entry: Obj = { ...raw };
      let entryChanged = false;
      const parts = splitModelUid(uid);
      if (!parts) {
        result.warnings.push(`model-catalog.json 键 "${uid}" 不是 "<endpointId>/<modelId>" 形状，已跳过迁移`);
      } else {
        for (const [key, value] of [
          ['uid', uid],
          ['endpointId', parts.endpointId],
          ['modelId', parts.modelId],
        ] as const) {
          if (entry[key] !== value) {
            entry[key] = value;
            entryChanged = true;
          }
        }
      }
      if (entry.manual === 'true') {
        entry.manual = true;
        entryChanged = true;
      } else if (entry.manual !== undefined && entry.manual !== true) {
        delete entry.manual;
        entryChanged = true;
      }
      if (entryChanged) changed = true;
      next[uid] = entry;
    }
    catalog = next;
    if (changed) {
      writes.push({ name: 'model-catalog.json', value: next });
      markChanged('model-catalog.json');
    }
  }

  if (writes.length > 0) writeStoreFiles(dataDir, writes);
  const ids = endpointIds(endpoints);
  for (const [uid, entry] of Object.entries(catalog)) {
    if (!plain(entry)) continue;
    const endpointId = typeof entry.endpointId === 'string' ? entry.endpointId : endpointOfUid(uid);
    if (!endpointId || !ids.has(endpointId)) result.orphanUids.push(uid);
  }
  return result;
}

export function assertModelStoreReadable(dataDir: string): void {
  normalizeModelsStore(dataDir);
  const corrupt = corruptFiles(dataDir);
  if (corrupt.length === 0) return;
  fail(
    500,
    `Models store is corrupted and was left untouched: ${corrupt.join(', ')}. ` +
      'Restore the .bak copy or fix the file on disk before retrying.',
    { corruptFiles: corrupt },
  );
}

export interface LoadedStore {
  endpoints: Obj;
  endpointsList: Obj[];
  sourceById: Map<string, Obj>;
  catalogRaw: Obj;
  catalog: Record<string, Obj>;
  overrides: Record<string, Obj>;
  endpointIds: Set<string>;
  roles: Obj;
  embedProfiles: Obj;
  ignoredUids: string[];
}

export function loadStore(dataDir: string): LoadedStore {
  assertModelStoreReadable(dataDir);
  const paths = storePaths(dataDir);
  const readObject = (name: StoreFile): Obj | undefined => {
    const state = readState(paths[name]);
    return state.exists && plain(state.value) ? state.value : undefined;
  };
  const endpoints = readObject('endpoints.json') ?? defaultEndpoints();
  const catalogRaw = readObject('model-catalog.json') ?? {};
  const endpointsList = endpointList(endpoints);
  const sourceById = new Map<string, Obj>();
  for (const source of endpointsList) {
    if (typeof source.id === 'string' && source.id.trim() && !sourceById.has(source.id)) {
      sourceById.set(source.id, source);
    }
  }
  return {
    endpoints,
    endpointsList,
    sourceById,
    catalogRaw,
    catalog: objectMap(catalogRaw),
    overrides: objectMap(endpoints.overrides),
    endpointIds: endpointIds(endpoints),
    roles: plain(endpoints.roles) ? endpoints.roles : {},
    embedProfiles: plain(endpoints.embedProfiles) ? endpoints.embedProfiles : {},
    ignoredUids: uidList(endpoints.ignoredUids),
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
    catalog: store.catalogRaw,
    overrides: store.overrides,
  };
}

export function readIgnoredModelUids(dataDir: string): string[] {
  return loadStore(dataDir).ignoredUids;
}
