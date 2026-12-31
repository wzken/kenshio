import { isDeepStrictEqual } from 'node:util';
import {
  inferModelCatalogEntry,
  parseModelOverride,
  splitModelUid,
  type ModelCapabilities,
  type ModelOverrideEntry,
} from '../catalog.ts';
import { maskBaseUrlForView } from './secrets.ts';
import {
  CAPABILITY_KEYS,
  validateModelUid,
  callParams,
  capabilities,
  fail,
  has,
  parseCapabilities,
  parseParams,
  parseQuirks,
  plain,
  quirks,
  modelMetadataView,
  type ModelMetadataView,
  type Obj,
  type ProviderView,
} from './shared.ts';
import { loadStore, withStoreWrite, writeStoreFiles } from './store.ts';

export function buildRoleRefIndex(roles: Obj): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const [role, config] of Object.entries(roles)) {
    if (!plain(config)) continue;
    for (const field of ['primary', 'fallback'] as const) {
      if (typeof config[field] !== 'string' || !config[field].trim()) continue;
      const uid = config[field].trim();
      index.set(uid, [...(index.get(uid) ?? []), `${role}.${field}`]);
    }
  }
  return index;
}

export function buildProviderView(
  uid: string,
  entry: Obj,
  source: Obj | undefined,
  override: Obj | undefined,
  roleRefIndex: Map<string, string[]>,
): ProviderView {
  const modelCapabilities = capabilities(entry.capabilities);
  const overrideCapabilities = plain(override?.capabilities) ? override.capabilities : undefined;
  const effectiveCapabilities: ModelCapabilities = { ...modelCapabilities };
  if (overrideCapabilities) {
    for (const key of CAPABILITY_KEYS) {
      if (typeof overrideCapabilities[key] === 'boolean') {
        effectiveCapabilities[key] = overrideCapabilities[key] as boolean;
      }
    }
  }
  const enabled = override?.enabled !== false;
  const sourceEnabled = source ? source.enabled !== false : true;
  const view: ProviderView = {
    ...modelMetadataView(entry),
    uid,
    id: uid,
    sourceId: entry.endpointId as string,
    model: entry.modelId as string,
    protocol: typeof source?.protocol === 'string' ? source.protocol : '',
    baseUrl: maskBaseUrlForView(source?.baseUrl),
    enabled,
    sourceEnabled,
    effectiveEnabled: enabled && sourceEnabled,
    manual: entry.manual === true,
    capabilities: modelCapabilities,
    effectiveCapabilities,
    quirks: { ...quirks(entry.quirks), ...quirks(override?.quirks) },
    capabilitySource: overrideCapabilities ? 'override' : entry.manual === true ? 'manual' : 'auto',
    orphan: source === undefined,
    roleRefs: roleRefIndex.get(uid) ?? [],
  };
  const defaultParams = callParams(override?.defaultParams) ?? callParams(entry.defaultParams);
  if (defaultParams) view.defaultParams = defaultParams;
  if (typeof entry.discoveredAt === 'string' && entry.discoveredAt) {
    view.discoveredAt = entry.discoveredAt;
  }
  if (typeof source?.label === 'string' && source.label) view.sourceLabel = source.label;
  return view;
}

export interface ProviderFilter {
  source?: string;
  capability?: string;
  enabled?: boolean;
}

export interface ProviderListResult {
  providers: ProviderView[];
  modelMetadata: Record<string, ModelMetadataView & { capabilities: ModelCapabilities }>;
}

export function listProviders(
  dataDir: string,
  filter: ProviderFilter = {},
): ProviderListResult {
  if (
    filter.capability !== undefined &&
    !(CAPABILITY_KEYS as readonly string[]).includes(filter.capability)
  ) {
    fail(
      400,
      `Invalid capability filter "${filter.capability}"; expected one of ${CAPABILITY_KEYS.join(', ')}`,
    );
  }
  const store = loadStore(dataDir);
  const roleRefIndex = buildRoleRefIndex(store.roles);
  const modelMetadata: ProviderListResult['modelMetadata'] = {};
  const providers: ProviderView[] = [];
  for (const [uid, entry] of Object.entries(store.catalog)) {
    const sourceId = splitModelUid(uid)?.endpointId ?? '';
    const modelCapabilities = capabilities(entry.capabilities);
    modelMetadata[uid] = {
      ...modelMetadataView(entry),
      capabilities: modelCapabilities,
    };
    if (filter.source !== undefined && sourceId !== filter.source) continue;
    const view = buildProviderView(
      uid,
      entry,
      store.sourceById.get(sourceId),
      store.overrides[uid],
      roleRefIndex,
    );
    if (
      filter.capability !== undefined &&
      view.effectiveCapabilities[filter.capability as keyof ModelCapabilities] !== true
    ) {
      continue;
    }
    if (filter.enabled !== undefined && view.effectiveEnabled !== filter.enabled) continue;
    providers.push(view);
  }
  providers.sort((a, b) => a.uid.localeCompare(b.uid));
  return { providers, modelMetadata };
}

export function getProvider(dataDir: string, uid: string): ProviderView | undefined {
  const { uid: normalized } = validateModelUid(uid);
  const store = loadStore(dataDir);
  const entry = store.catalog[normalized];
  if (!entry) return undefined;
  const parts = splitModelUid(normalized);
  return buildProviderView(
    normalized,
    entry,
    parts ? store.sourceById.get(parts.endpointId) : undefined,
    store.overrides[normalized],
    buildRoleRefIndex(store.roles),
  );
}

async function writeOverrides(
  dataDir: string,
  uid: string,
  mutate: (current: ModelOverrideEntry) => ModelOverrideEntry | undefined,
): Promise<ProviderView> {
  const { uid: normalized } = validateModelUid(uid);
  return withStoreWrite(dataDir, () => {
    const store = loadStore(dataDir);
    const entry = store.catalog[normalized];
    if (!entry) fail(404, `Model "${normalized}" not found`);
    const next = mutate({ ...((store.overrides[normalized] ?? {}) as ModelOverrideEntry) });
    const nextOverrides: Obj = { ...store.overrides };
    if (!next || Object.keys(next).length === 0) delete nextOverrides[normalized];
    else nextOverrides[normalized] = next;
    if (!isDeepStrictEqual(nextOverrides, store.overrides)) {
      writeStoreFiles(dataDir, [
        { name: 'endpoints.json', value: { ...store.endpoints, overrides: nextOverrides } },
      ]);
    }
    const parts = splitModelUid(normalized);
    return buildProviderView(
      normalized,
      entry,
      parts ? store.sourceById.get(parts.endpointId) : undefined,
      next && Object.keys(next).length > 0 ? (next as Obj) : undefined,
      buildRoleRefIndex(store.roles),
    );
  });
}

export async function setProviderEnabled(
  dataDir: string,
  uid: string,
  enabled: boolean,
): Promise<ProviderView> {
  return writeOverrides(dataDir, uid, (current) => {
    if (enabled) delete current.enabled;
    else current.enabled = false;
    return current;
  });
}

export async function setProviderOverride(
  dataDir: string,
  uid: string,
  rawOverride: unknown,
): Promise<ProviderView> {
  const override = parseModelOverride(rawOverride);
  return writeOverrides(dataDir, uid, () => override);
}

const MANUAL_ENTRY_KEYS = new Set([
  'uid',
  'endpointId',
  'modelId',
  'capabilities',
  'quirks',
  'defaultParams',
  'contextWindow',
  'maxOutputTokens',
  'supportedParameters',
  'reasoningLevels',
  'modalities',
]);

const MAX_MODEL_METADATA_ITEMS = 64;

function parseMetadataList(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    fail(400, `Invalid model entry: "${field}" must be an array of strings`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      fail(400, `Invalid model entry: "${field}" must only contain strings`);
    }
    const value = item.trim();
    if (!value) {
      fail(400, `Invalid model entry: "${field}" must not contain empty strings`);
    }
    if (!out.includes(value)) out.push(value);
  }
  if (out.length > MAX_MODEL_METADATA_ITEMS) {
    fail(400, `Invalid model entry: "${field}" must contain at most ${MAX_MODEL_METADATA_ITEMS} items`);
  }
  return out;
}

function parseOptionalTokenLimit(raw: unknown, field: string): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
    fail(400, `Invalid model entry: "${field}" must be a positive integer`);
  }
  return raw;
}

function parseManualModelInput(raw: unknown): {
  uid: string;
  endpointId: string;
  modelId: string;
  createOnly: boolean;
  entry?: Obj;
} {
  if (!plain(raw)) fail(400, 'Invalid model payload: expected a JSON object');
  const sourceId = typeof raw.sourceId === 'string' ? raw.sourceId.trim() : '';
  const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
  if (!sourceId || sourceId.includes('/') || !modelId ||
      Object.keys(raw).some((key) => !['sourceId', 'modelId', 'entry', 'createOnly'].includes(key))) {
    fail(400, 'Invalid model payload: expected sourceId, modelId and optional entry, createOnly');
  }
  if (has(raw, 'createOnly') && typeof raw.createOnly !== 'boolean') {
    fail(400, 'Invalid model payload: "createOnly" must be a boolean');
  }
  const parsed = validateModelUid(`${sourceId}/${modelId}`);
  let entry: Obj | undefined;
  if (has(raw, 'entry')) {
    if (!plain(raw.entry)) fail(400, 'Invalid model payload: "entry" must be a JSON object');
    for (const key of Object.keys(raw.entry)) {
      if (!MANUAL_ENTRY_KEYS.has(key)) {
        fail(400, `Invalid model payload: unknown entry field "${key}"`);
      }
    }
    if (raw.entry.uid !== undefined && raw.entry.uid !== parsed.uid) {
      fail(400, 'Invalid model payload: entry "uid" does not match');
    }
    if (raw.entry.endpointId !== undefined && raw.entry.endpointId !== parsed.endpointId) {
      fail(400, `Invalid model payload: entry "endpointId" must equal "${parsed.endpointId}"`);
    }
    if (raw.entry.modelId !== undefined && raw.entry.modelId !== parsed.modelId) {
      fail(400, `Invalid model payload: entry "modelId" must equal "${parsed.modelId}"`);
    }
    entry = raw.entry;
  }
  return { ...parsed, createOnly: raw.createOnly === true, ...(entry ? { entry } : {}) };
}

export async function addManualModel(dataDir: string, rawInput: unknown): Promise<ProviderView> {
  const parsed = parseManualModelInput(rawInput);
  return withStoreWrite(dataDir, () => {
    const store = loadStore(dataDir);
    const existing = store.catalog[parsed.uid];
    if (existing && parsed.createOnly) fail(409, `Model "${parsed.uid}" already exists`);
    if (!store.endpointIds.has(parsed.endpointId)) {
      fail(400, `Unknown source "${parsed.endpointId}": create the provider source first`);
    }
    if (existing && existing.manual !== true) {
      fail(
        409,
        `Model "${parsed.uid}" is auto-discovered; edit its capabilities through overrides instead`,
      );
    }
    const input = parsed.entry ?? {};
    let contextWindow: number | undefined;
    if (input.contextWindow !== undefined) {
      if (
        typeof input.contextWindow !== 'number' ||
        !Number.isInteger(input.contextWindow) ||
        input.contextWindow <= 0
      ) {
        fail(400, 'Invalid model entry: "contextWindow" must be a positive integer');
      }
      contextWindow = input.contextWindow;
    }
    const maxOutputTokens = parseOptionalTokenLimit(input.maxOutputTokens, 'maxOutputTokens');
    const supportedParameters = parseMetadataList(input.supportedParameters, 'supportedParameters');
    const reasoningLevels = parseMetadataList(input.reasoningLevels, 'reasoningLevels');
    const modalities = parseMetadataList(input.modalities, 'modalities');
    const inferred = inferModelCatalogEntry(parsed.endpointId, parsed.modelId);
    const base: Obj = existing
      ? { ...existing }
      : {
          uid: parsed.uid,
          endpointId: parsed.endpointId,
          modelId: parsed.modelId,
          capabilities: inferred.capabilities,
          quirks: inferred.quirks,
          ...(inferred.contextWindow !== undefined
            ? { contextWindow: inferred.contextWindow }
            : {}),
          discoveredAt: inferred.discoveredAt,
        };
    const modelCapabilities =
      input.capabilities !== undefined
        ? parseCapabilities(input.capabilities)
        : capabilities(base.capabilities);
    const modelQuirks =
      input.quirks !== undefined ? parseQuirks(input.quirks) : quirks(base.quirks);
    const defaultParams =
      input.defaultParams !== undefined
        ? parseParams(input.defaultParams)
        : callParams(base.defaultParams);
    const nextEntry: Obj = {
      ...base,
      uid: parsed.uid,
      endpointId: parsed.endpointId,
      modelId: parsed.modelId,
      capabilities: modelCapabilities,
      quirks: modelQuirks ?? {},
      manual: true,
    };
    if (defaultParams) nextEntry.defaultParams = defaultParams;
    else delete nextEntry.defaultParams;
    const nextContextWindow =
      contextWindow ??
      (typeof base.contextWindow === 'number' ? base.contextWindow : undefined);
    if (nextContextWindow !== undefined) nextEntry.contextWindow = nextContextWindow;
    else delete nextEntry.contextWindow;
    const baseMetadata = modelMetadataView(base);
    const nextMetadata = {
      maxOutputTokens: maxOutputTokens ?? baseMetadata.maxOutputTokens,
      supportedParameters: supportedParameters ?? baseMetadata.supportedParameters,
      reasoningLevels: reasoningLevels ?? baseMetadata.reasoningLevels,
      modalities: modalities ?? baseMetadata.modalities,
    };
    for (const [key, value] of Object.entries(nextMetadata)) {
      if (value !== undefined) nextEntry[key] = value;
      else delete nextEntry[key];
    }
    const writes: Array<{ name: 'endpoints.json' | 'model-catalog.json'; value: unknown }> = [
      { name: 'model-catalog.json', value: { ...store.catalog, [parsed.uid]: nextEntry } },
    ];
    if (store.ignoredUids.includes(parsed.uid)) {
      writes.unshift({
        name: 'endpoints.json',
        value: {
          ...store.endpoints,
          ignoredUids: store.ignoredUids.filter((uid) => uid !== parsed.uid),
        },
      });
    }
    writeStoreFiles(dataDir, writes);
    return buildProviderView(
      parsed.uid,
      nextEntry,
      store.sourceById.get(parsed.endpointId),
      store.overrides[parsed.uid],
      buildRoleRefIndex(store.roles),
    );
  });
}

export interface DeleteModelResult {
  removed: { catalog: number; overrides: number };
  ignored: boolean;
  provider: ProviderView;
}

export async function deleteModel(dataDir: string, uid: string): Promise<DeleteModelResult> {
  const { uid: normalized } = validateModelUid(uid);
  return withStoreWrite(dataDir, () => {
    const store = loadStore(dataDir);
    const entry = store.catalog[normalized];
    if (!entry) fail(404, `Model "${normalized}" not found`);
    const ignored = entry.manual !== true;
    const nextCatalog: Obj = { ...store.catalog };
    delete nextCatalog[normalized];
    const nextOverrides: Obj = { ...store.overrides };
    const hadOverride = has(nextOverrides, normalized);
    if (hadOverride) delete nextOverrides[normalized];
    const nextIgnored = ignored
      ? [...new Set([...store.ignoredUids, normalized])]
      : store.ignoredUids;
    const writes: Array<{ name: 'endpoints.json' | 'model-catalog.json'; value: unknown }> = [
      { name: 'model-catalog.json', value: nextCatalog },
    ];
    if (hadOverride || !isDeepStrictEqual(nextIgnored, store.ignoredUids)) {
      writes.unshift({
        name: 'endpoints.json',
        value: {
          ...store.endpoints,
          overrides: nextOverrides,
          ignoredUids: nextIgnored,
        },
      });
    }
    writeStoreFiles(dataDir, writes);
    const parts = splitModelUid(normalized);
    return {
      removed: { catalog: 1, overrides: hadOverride ? 1 : 0 },
      ignored,
      provider: buildProviderView(
        normalized,
        entry,
        parts ? store.sourceById.get(parts.endpointId) : undefined,
        store.overrides[normalized],
        buildRoleRefIndex(store.roles),
      ),
    };
  });
}

export async function restoreIgnoredModel(
  dataDir: string,
  uid: string,
): Promise<{ uid: string; restored: true }> {
  const { uid: normalized } = validateModelUid(uid);
  return withStoreWrite(dataDir, () => {
    const store = loadStore(dataDir);
    if (!store.ignoredUids.includes(normalized)) {
      fail(404, `Model "${normalized}" is not in the ignore list`);
    }
    writeStoreFiles(dataDir, [
      {
        name: 'endpoints.json',
        value: {
          ...store.endpoints,
          ignoredUids: store.ignoredUids.filter((item) => item !== normalized),
        },
      },
    ]);
    return { uid: normalized, restored: true } as const;
  });
}
