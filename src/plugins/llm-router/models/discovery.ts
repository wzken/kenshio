import { discoverAnthropicModels } from '../anthropic-driver.ts';
import {
  discoverOpenAiModels,
  splitModelUid,
  type EndpointConfig,
  type ModelCatalogEntry,
} from '../catalog.ts';
import { discoverGeminiModels } from '../gemini-driver.ts';
import { discoverOllamaModels } from '../ollama-driver.ts';
import { endpointSecretValues, redactUpstreamText } from '../redaction.ts';
import { countSourceModels, sourceView } from './sources.ts';
import {
  capabilities,
  endpointOfUid,
  fail,
  modelMetadataView,
  quirks,
  type Obj,
  type ProviderModelView,
  type ProviderSourceView,
} from './shared.ts';
import { loadStore, type LoadedStore } from './store.ts';

export interface DiscoveryOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function discoverySignal(options: DiscoveryOptions): AbortSignal {
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 20_000, 1_000), 120_000);
  const timeout = AbortSignal.timeout(timeoutMs);
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}

export async function discoverFromSource(
  endpoint: EndpointConfig,
  options: DiscoveryOptions,
): Promise<ModelCatalogEntry[]> {
  const { id, protocol } = endpoint;
  if (protocol !== 'openai' && protocol !== 'gemini' && protocol !== 'anthropic' && protocol !== 'ollama') {
    fail(400, `Protocol "${String(protocol ?? '')}" does not support model discovery`);
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const signal = discoverySignal(options);
  try {
    if (protocol === 'openai') return await discoverOpenAiModels(endpoint, fetchImpl, signal);
    if (protocol === 'gemini') return await discoverGeminiModels(endpoint, fetchImpl, signal);
    if (protocol === 'anthropic') return await discoverAnthropicModels(endpoint, fetchImpl, signal);
    return await discoverOllamaModels(endpoint, fetchImpl, signal);
  } catch (err) {
    const detail = redactUpstreamText(err instanceof Error ? err.message : err, endpointSecretValues(endpoint, 1));
    fail(
      502,
      `Model discovery failed for source "${String(id ?? '')}": ${detail}`,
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

function previewCatalogEntry(
  discoveredEntry: ModelCatalogEntry,
  existing: Obj | undefined,
): Obj {
  const compact = compactCatalogEntry(discoveredEntry);
  if (!existing) return compact;
  if (existing.manual === true) {
    const contextWindow = existing.contextWindow ?? compact.contextWindow;
    const maxOutputTokens = existing.maxOutputTokens ?? compact.maxOutputTokens;
    const supportedParameters = existing.supportedParameters ?? compact.supportedParameters;
    const reasoningLevels = existing.reasoningLevels ?? compact.reasoningLevels;
    const modalities = existing.modalities ?? compact.modalities;
    return {
      ...existing,
      uid: discoveredEntry.uid,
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
  }
  const defaultParams = existing.defaultParams ?? compact.defaultParams;
  return {
    ...compact,
    quirks: { ...quirks(compact.quirks), ...quirks(existing.quirks) },
    ...(defaultParams !== undefined ? { defaultParams } : {}),
  };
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
  const configured = new Set(Object.keys(catalog));
  const discoveredByUid = new Map(discovered.map((entry) => [entry.uid, entry]));
  return [...discoveredByUid.keys()]
    .filter((uid) => endpointOfUid(uid) === sourceId && !ignored?.has(uid))
    .sort()
    .map((uid) =>
      discoveredModelView(
        previewCatalogEntry(discoveredByUid.get(uid)!, catalog[uid]),
        configured.has(uid),
        sourceId,
      ),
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
  const discovered = await discoverFromSource(source as unknown as EndpointConfig, options);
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
