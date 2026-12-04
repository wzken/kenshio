import { discoverAnthropicModels } from '../../llm-router/anthropic-driver.ts';
import {
  ModelStoreError,
  discoverOpenAiModels,
  splitModelUid,
  type EndpointConfig,
  type ModelCatalogEntry,
} from '../../llm-router/catalog.ts';
import { discoverGeminiModels } from '../../llm-router/gemini-driver.ts';
import { discoverOllamaModels } from '../../llm-router/ollama-driver.ts';
import { redactLogText } from '../../logging/index.ts';
import { countSourceModels, sourceView } from './sources.ts';
import {
  RESERVED_KEYS,
  capabilities,
  endpointOfUid,
  fail,
  has,
  modelMetadataView,
  objectMap,
  plain,
  quirks,
  type Obj,
  type ProviderModelView,
  type ProviderSourceView,
} from './shared.ts';
import { loadStore, withSchema, withStoreWrite, writeStoreFiles, type LoadedStore } from './store.ts';

export interface DiscoveryOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function discoverySignal(options: DiscoveryOptions): AbortSignal {
  if (options.signal) return options.signal;
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 20_000, 1_000), 120_000);
  return AbortSignal.timeout(timeoutMs);
}

async function discoverFromSource(
  source: Obj,
  options: DiscoveryOptions,
): Promise<ModelCatalogEntry[]> {
  const endpoint = source as unknown as EndpointConfig;
  const protocol = typeof source.protocol === 'string' ? source.protocol : '';
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const signal = discoverySignal(options);
  try {
    if (protocol === 'openai') return await discoverOpenAiModels(endpoint, fetchImpl, signal);
    if (protocol === 'gemini') return await discoverGeminiModels(endpoint, fetchImpl, signal);
    if (protocol === 'anthropic') return await discoverAnthropicModels(endpoint, fetchImpl, signal);
    if (protocol === 'ollama') return await discoverOllamaModels(endpoint, fetchImpl, signal);
    fail(400, `Protocol "${protocol}" does not support model discovery`);
  } catch (err) {
    if (err instanceof ModelStoreError) throw err;
    const detail = redactLogText(err instanceof Error ? err.message : String(err));
    fail(
      502,
      `Model discovery failed for source "${String(source.id ?? '')}": ${detail}`,
    );
  }
}

function compactCatalogEntry(entry: ModelCatalogEntry): Obj {
  const out: Obj = {
    uid: entry.uid,
    endpointId: entry.endpointId,
    modelId: entry.modelId,
    capabilities: entry.capabilities,
    quirks: entry.quirks,
  };
  if (entry.contextWindow !== undefined) out.contextWindow = entry.contextWindow;
  if (entry.maxOutputTokens !== undefined) out.maxOutputTokens = entry.maxOutputTokens;
  if (entry.supportedParameters !== undefined) out.supportedParameters = entry.supportedParameters;
  if (entry.reasoningLevels !== undefined) out.reasoningLevels = entry.reasoningLevels;
  if (entry.modalities !== undefined) out.modalities = entry.modalities;
  if (entry.defaultParams !== undefined) out.defaultParams = entry.defaultParams;
  if (entry.discoveredAt !== undefined) out.discoveredAt = entry.discoveredAt;
  return out;
}

function discoveredModelView(
  entry: Obj,
  configured: boolean,
  sourceId: string,
): ProviderModelView {
  const uid = typeof entry.uid === 'string' ? entry.uid : '';
  const parts = splitModelUid(uid);
  const view: ProviderModelView = {
    ...modelMetadataView(entry),
    uid,
    id: uid,
    sourceId,
    model: typeof entry.modelId === 'string' ? entry.modelId : (parts?.modelId ?? ''),
    manual: entry.manual === true,
    configured,
    capabilities: capabilities(entry.capabilities),
    quirks: quirks(entry.quirks),
  };
  if (typeof entry.discoveredAt === 'string') view.discoveredAt = entry.discoveredAt;
  return view;
}

export function mergeDiscoveredCatalog(
  current: Record<string, unknown>,
  discovered: ModelCatalogEntry[],
  options: { sourceId: string; prune?: boolean; ignored?: readonly string[] },
): { next: Obj; added: number; updated: number; removed: string[]; protectedUids: string[] } {
  const ignored = new Set(options.ignored ?? []);
  const next: Obj = {};
  for (const [uid, entry] of Object.entries(current)) {
    if (RESERVED_KEYS.has(uid)) continue;
    if (ignored.has(uid) && !(plain(entry) && entry.manual === true)) continue;
    if (
      options.prune &&
      endpointOfUid(uid) === options.sourceId &&
      plain(entry) &&
      entry.manual !== true
    ) {
      continue;
    }
    next[uid] = entry;
  }
  const discoveredUids = new Set<string>();
  const protectedUids: string[] = [];
  let added = 0;
  let updated = 0;
  for (const discoveredEntry of discovered) {
    const uid = discoveredEntry.uid;
    if (
      !uid ||
      discoveredUids.has(uid) ||
      ignored.has(uid) ||
      endpointOfUid(uid) !== options.sourceId
    ) {
      continue;
    }
    discoveredUids.add(uid);
    const compact = compactCatalogEntry(discoveredEntry);
    const existing = next[uid];
    if (plain(existing) && existing.manual === true) {
      const contextWindow = existing.contextWindow ?? compact.contextWindow;
      const maxOutputTokens = existing.maxOutputTokens ?? compact.maxOutputTokens;
      const supportedParameters = existing.supportedParameters ?? compact.supportedParameters;
      const reasoningLevels = existing.reasoningLevels ?? compact.reasoningLevels;
      const modalities = existing.modalities ?? compact.modalities;
      next[uid] = {
        ...existing,
        uid,
        endpointId: discoveredEntry.endpointId,
        modelId: discoveredEntry.modelId,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(supportedParameters !== undefined ? { supportedParameters } : {}),
        ...(reasoningLevels !== undefined ? { reasoningLevels } : {}),
        ...(modalities !== undefined ? { modalities } : {}),
        ...(discoveredEntry.discoveredAt !== undefined
          ? { discoveredAt: discoveredEntry.discoveredAt }
          : {}),
      };
      protectedUids.push(uid);
      updated += 1;
      continue;
    }
    if (plain(existing)) {
      const defaultParams = existing.defaultParams ?? compact.defaultParams;
      next[uid] = {
        ...compact,
        quirks: { ...quirks(compact.quirks), ...quirks(existing.quirks) },
        ...(defaultParams !== undefined ? { defaultParams } : {}),
      };
      updated += 1;
      continue;
    }
    next[uid] = compact;
    added += 1;
  }
  const removed: string[] = [];
  if (options.prune) {
    for (const uid of Object.keys(current)) {
      if (RESERVED_KEYS.has(uid) || endpointOfUid(uid) !== options.sourceId) continue;
      const entry = current[uid];
      if (plain(entry) && entry.manual === true) continue;
      if (!discoveredUids.has(uid)) removed.push(uid);
    }
  }
  return { next, added, updated, removed, protectedUids };
}

export interface SourceModelsResult {
  source: ProviderSourceView;
  models: ProviderModelView[];
  discoveredAt?: string;
}

function previewViews(
  discovered: ModelCatalogEntry[],
  catalog: Record<string, Obj>,
  sourceId: string,
  ignored?: ReadonlySet<string>,
): ProviderModelView[] {
  const merged = mergeDiscoveredCatalog(catalog, discovered, {
    sourceId,
    ignored: ignored ? [...ignored] : undefined,
  }).next;
  const configured = new Set(Object.keys(catalog));
  return [...new Set(discovered.map((entry) => entry.uid))]
    .filter((uid) => endpointOfUid(uid) === sourceId && !ignored?.has(uid))
    .sort()
    .flatMap((uid) =>
      plain(merged[uid])
        ? [discoveredModelView(merged[uid] as Obj, configured.has(uid), sourceId)]
        : [],
    );
}

function sourceForDiscovery(
  dataDir: string,
  sourceId: string,
): { store: LoadedStore; source: Obj } {
  const store = loadStore(dataDir);
  const source = store.sourceById.get(sourceId);
  if (!source) fail(404, `Source "${sourceId}" not found`);
  return { store, source };
}

export async function previewSourceModels(
  dataDir: string,
  sourceId: string,
  options: DiscoveryOptions = {},
): Promise<SourceModelsResult> {
  const { store, source } = sourceForDiscovery(dataDir, sourceId);
  const discovered = await discoverFromSource(source, options);
  return {
    source: sourceView(source, countSourceModels(store.catalog, sourceId)),
    models: previewViews(discovered, store.catalog, sourceId, new Set(store.ignoredUids)),
    discoveredAt: new Date().toISOString(),
  };
}

export function listSourceModels(dataDir: string, sourceId: string): SourceModelsResult {
  const { store, source } = sourceForDiscovery(dataDir, sourceId);
  const models: ProviderModelView[] = [];
  for (const [uid, entry] of Object.entries(store.catalog)) {
    if (endpointOfUid(uid) === sourceId) models.push(discoveredModelView(entry, true, sourceId));
  }
  models.sort((a, b) => a.uid.localeCompare(b.uid));
  return { source: sourceView(source, models.length), models };
}

export interface DiscoverSourceResult extends SourceModelsResult {
  added: number;
  updated: number;
  removed: string[];
  protectedUids: string[];
}

export async function discoverSourceModels(
  dataDir: string,
  sourceId: string,
  options: DiscoveryOptions & { prune?: boolean } = {},
): Promise<DiscoverSourceResult> {
  const { source } = sourceForDiscovery(dataDir, sourceId);
  const discovered = await discoverFromSource(source, options);
  return withStoreWrite(dataDir, () => {
    const latest = loadStore(dataDir);
    if (!latest.sourceById.has(sourceId)) fail(404, `Source "${sourceId}" not found`);
    const merged = mergeDiscoveredCatalog(latest.catalogRaw, discovered, {
      sourceId,
      prune: options.prune === true,
      ignored: latest.ignoredUids,
    });
    const writes: Array<{ name: 'endpoints.json' | 'model-catalog.json'; value: unknown }> = [
      { name: 'model-catalog.json', value: merged.next },
    ];
    if (merged.removed.length > 0) {
      const nextOverrides: Obj = { ...latest.overrides };
      let overridesChanged = false;
      for (const uid of merged.removed) {
        if (has(nextOverrides, uid)) {
          delete nextOverrides[uid];
          overridesChanged = true;
        }
      }
      if (overridesChanged) {
        writes.unshift({
          name: 'endpoints.json',
          value: withSchema({ ...latest.endpoints, overrides: nextOverrides }),
        });
      }
    }
    writeStoreFiles(dataDir, writes);
    return {
      source: sourceView(
        latest.sourceById.get(sourceId)!,
        countSourceModels(objectMap(merged.next), sourceId),
      ),
      models: previewViews(discovered, latest.catalog, sourceId, new Set(latest.ignoredUids)),
      discoveredAt: new Date().toISOString(),
      added: merged.added,
      updated: merged.updated,
      removed: merged.removed,
      protectedUids: merged.protectedUids,
    };
  });
}
