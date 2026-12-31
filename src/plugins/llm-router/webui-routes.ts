/** Model configuration HTTP handlers registered by llm-router. */
import type { Context, EmbedResult, LlmService, WebuiRequest, WebuiResponse } from '../../contracts.ts';
import type { EmbeddingBackfill } from '../../ledger/embedding-backfill.ts';
import { sendJson } from '../webui/http-utils.ts';
import { ModelStoreError as ModelsStoreError } from './catalog.ts';
import { listSourceModels, previewSourceModels } from './models/discovery.ts';
import { createSource, deleteSource, getSource, listSources, updateSource } from './models/sources.ts';
import {
  addManualModel, deleteModel, getProvider, listProviders, restoreIgnoredModel, setProviderEnabled, setProviderOverride,
} from './models/providers.ts';
import { patchChatPrimary, patchRoles, readRoles, writeRoles } from './models/roles.ts';
import { readIgnoredModelUids, readEndpointsConfigForView, readModelsView, writeEndpointsConfig } from './models/store.ts';

type PlainObject = Record<string, unknown>;

type ModelsLlmService = Pick<LlmService, 'chat' | 'embed' | 'embedProfile'> & { reloadConfig(): void };

interface ModelsApi {
  ctx: Context;
  dataDir: string;
  llm: ModelsLlmService;
}

export const MODEL_API_ROUTES = [
  { method: 'GET', path: '/api/models', operation: 'view' },
  { method: 'GET', path: '/api/models/config', operation: 'config.get' },
  { method: 'PUT', path: '/api/models/config', operation: 'config.put' },
  { method: 'POST', path: '/api/models/embedding/rebuild', operation: 'embedding.rebuild', ignoreBody: true },
  { method: 'GET', path: '/api/models/sources', operation: 'sources.list' },
  { method: 'POST', path: '/api/models/sources', operation: 'sources.create' },
  { method: 'GET', path: '/api/models/sources/:id', operation: 'sources.get' },
  { method: 'PUT', path: '/api/models/sources/:id', operation: 'sources.update' },
  { method: 'DELETE', path: '/api/models/sources/:id', operation: 'sources.delete', ignoreBody: true },
  { method: 'GET', path: '/api/models/sources/:id/models', operation: 'sources.models' },
  { method: 'POST', path: '/api/models/sources/:id/discover', operation: 'sources.discover', ignoreBody: true },
  { method: 'GET', path: '/api/models/providers', operation: 'providers.list' },
  { method: 'POST', path: '/api/models/providers', operation: 'providers.create' },
  { method: 'GET', path: '/api/models/providers/:uid', operation: 'providers.get' },
  { method: 'DELETE', path: '/api/models/providers/:uid', operation: 'providers.delete', ignoreBody: true },
  { method: 'PATCH', path: '/api/models/providers/:uid/enabled', operation: 'providers.enabled' },
  { method: 'POST', path: '/api/models/providers/:uid/test', operation: 'providers.test' },
  { method: 'PUT', path: '/api/models/providers/:uid/override', operation: 'providers.override' },
  { method: 'GET', path: '/api/models/ignored', operation: 'ignored.list' },
  { method: 'DELETE', path: '/api/models/ignored/:uid', operation: 'ignored.restore', ignoreBody: true },
  { method: 'GET', path: '/api/models/roles', operation: 'roles.get' },
  { method: 'PUT', path: '/api/models/roles', operation: 'roles.put' },
  { method: 'PATCH', path: '/api/models/roles', operation: 'roles.patch' },
  { method: 'PATCH', path: '/api/models/roles/chat', operation: 'roles.chat' },
].map((route) => ({ ...route, bodyError: modelBodyError }));

function modelBodyError(err: unknown): Record<string, unknown> {
  const message = errorMessage(err);
  return { error: err instanceof SyntaxError ? `Invalid JSON body: ${message}` : message };
}

function isPlainObject(value: unknown): value is PlainObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(value: PlainObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

async function handleEmbeddingRebuild(
  api: ModelsApi,
  res: WebuiResponse,
): Promise<void> {
  const { llm } = api;
  const backfill = api.ctx.get('embeddingBackfill') as EmbeddingBackfill | undefined;
  if (!backfill) {
    throw new ModelsStoreError(503, 'Embedding backfill unavailable');
  }
  const startedAt = Date.now();
  const { target, index } = await backfill.rebuild(async (signal) => {
    const configured = llm.embedProfile('text');
    if (!configured) throw new ModelsStoreError(409, 'No text embedding profile configured');
    const { hotDim: dimension } = configured;
    const modelId = configured.modelUid ?? '';
    let result: EmbedResult;
    try {
      result = await llm.embed({ texts: ['kenshio embedding dimension probe'], kind: 'document', signal });
    } catch (err) {
      throw new ModelsStoreError(502, `Embedding probe failed: ${errorMessage(err)}`);
    }
    const current = llm.embedProfile('text');
    if (!current || current.hotDim !== dimension || (current.modelUid ?? '') !== modelId) {
      throw new ModelsStoreError(409, 'Text embedding profile changed during the probe');
    }
    if (result.profile.hotDim !== dimension || (result.profile.modelUid ?? '') !== modelId) {
      throw new ModelsStoreError(502, 'Embedding probe did not use the configured model and index dimension');
    }
    const vector = result.vectors[0];
    if (result.vectors.length !== 1 || !(vector instanceof Float32Array)
        || dimension <= 0 || vector.length !== dimension || !vector.every(Number.isFinite)) {
      throw new ModelsStoreError(502, 'Embedding probe returned a vector incompatible with the configured index dimension');
    }
    return { dimension, modelId, profile: result.profile };
  });
  sendJson(res, 200, {
    ok: index.available,
    ...target,
    index,
    backfill: { running: backfill.running },
    latencyMs: Date.now() - startedAt,
  });
}

function readBodyObject(req: WebuiRequest): PlainObject {
  const body = req.body;
  if (!isPlainObject(body)) throw new ModelsStoreError(400, 'Invalid request body: expected a JSON object');
  return body;
}

function sourcePayload(body: PlainObject): PlainObject {
  if (Object.keys(body).length !== 1 || !isPlainObject(body.source)) {
    throw new ModelsStoreError(400, 'Invalid request body: expected { source: {...} }');
  }
  return body.source;
}

function queryFlag(urlObj: URL, key: string): boolean {
  const raw = urlObj.searchParams.get(key);
  return raw === 'true' || raw === '1';
}

function queryOptionalBoolean(urlObj: URL, key: string): boolean | undefined {
  const raw = urlObj.searchParams.get(key);
  if (raw === null || raw === '') return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new ModelsStoreError(400, `Invalid query "${key}": expected true or false`);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sendModelsError(res: WebuiResponse, err: unknown): void {
  if (err instanceof ModelsStoreError) {
    sendJson(res, err.status, {
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  sendJson(res, 500, { error: `Models API failed: ${errorMessage(err)}` });
}

// ===== 可用性测试 =====

const DEFAULT_TEST_TIMEOUT_MS = 10_000;
const MAX_TEST_TIMEOUT_MS = 30_000;
const MIN_TEST_TIMEOUT_MS = 1_000;

async function handleProviderTest(
  api: ModelsApi,
  res: WebuiResponse,
  uid: string,
  body: PlainObject,
): Promise<void> {
  const provider = getProvider(api.dataDir, uid);
  if (!provider) throw new ModelsStoreError(404, `Model "${uid}" not found`);

  let kind: 'chat' | 'embed';
  if (body.kind === undefined || body.kind === null || body.kind === '') {
    kind = provider.effectiveCapabilities.embedding ? 'embed' : 'chat';
  } else if (body.kind === 'chat' || body.kind === 'embed') {
    kind = body.kind;
  } else {
    throw new ModelsStoreError(400, 'Invalid provider test payload: "kind" must be "chat" or "embed"');
  }
  // llm.embed() 只接受「当前激活的 embedding profile」，签名里没有 model uid；
  // 拿它去测某个具体 embedding 模型会测到别的模型然后假报 available（审计 P1）。
  // 在实现按 uid 直连（真实命中该 endpoint/model）之前，明确返回 400「不支持」。
  if (kind === 'embed') {
    throw new ModelsStoreError(
      400,
      'Embedding availability test is not supported: llm.embed() does not accept a model uid; ' +
        'test the active embedding profile instead',
      { code: 'ERR_EMBED_TEST_UNSUPPORTED' },
    );
  }

  const { llm } = api;

  let timeoutMs = DEFAULT_TEST_TIMEOUT_MS;
  if (body.timeoutMs !== undefined) {
    if (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs)) {
      throw new ModelsStoreError(400, 'Invalid provider test payload: "timeoutMs" must be a number');
    }
    timeoutMs = Math.min(Math.max(Math.floor(body.timeoutMs), MIN_TEST_TIMEOUT_MS), MAX_TEST_TIMEOUT_MS);
  }
  if (body.modality !== undefined) {
    if (body.modality !== 'text' && body.modality !== 'vision') {
      throw new ModelsStoreError(400, 'Invalid provider test payload: "modality" must be "text" or "vision"');
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  const resultBase = {
    ok: false,
    uid: provider.uid,
    id: provider.uid,
    model: provider.model,
    type: provider.protocol,
    kind,
  };
  try {
    await llm.chat({
      model: { uid: provider.uid, params: { maxTokens: 1, temperature: 0 } },
      task: 'chat',
      sessionId: 'sys:model-test',
      messages: [{ role: 'user', content: 'ping' }],
      signal: controller.signal,
    });
    sendJson(res, 200, {
      ...resultBase,
      ok: true,
      status: 'available',
      latencyMs: Date.now() - startedAt,
    });
  } catch (err) {
    if (err instanceof ModelsStoreError) throw err;
    const message = controller.signal.aborted ? `timeout after ${timeoutMs}ms` : errorMessage(err);
    sendJson(res, 200, {
      ...resultBase,
      status: 'unavailable',
      error: message.slice(0, 500),
      latencyMs: Date.now() - startedAt,
    });
  } finally {
    clearTimeout(timer);
  }
}

// ===== 分发 =====

async function dispatchModelsRoute(
  api: ModelsApi,
  req: WebuiRequest,
  res: WebuiResponse,
  urlObj: URL,
  operation: string,
): Promise<void> {
  const params = req.params ?? {};
  switch (operation) {
    case 'sources.list': {
      sendJson(res, 200, { ok: true, sources: listSources(api.dataDir) });
      return;
    }
    case 'sources.create': {
      const body = readBodyObject(req);
      const source = await createSource(api.dataDir, sourcePayload(body));
      api.llm.reloadConfig();
      sendJson(res, 200, { ok: true, source });
      return;
    }
    case 'sources.get': {
      const id = params.id ?? '';
      const source = getSource(api.dataDir, id);
      if (!source) throw new ModelsStoreError(404, `Source "${id}" not found`);
      sendJson(res, 200, { ok: true, source });
      return;
    }
    case 'sources.update': {
      const id = params.id ?? '';
      const body = readBodyObject(req);
      const result = await updateSource(api.dataDir, id, sourcePayload(body));
      api.llm.reloadConfig();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    case 'sources.delete': {
      const id = params.id ?? '';
      const result = await deleteSource(api.dataDir, id, { cascade: queryFlag(urlObj, 'cascade') });
      api.llm.reloadConfig();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    case 'sources.models': {
      const id = params.id ?? '';
      if (queryFlag(urlObj, 'refresh')) {
        const result = await previewSourceModels(api.dataDir, id);
        sendJson(res, 200, { ok: true, ...result });
      } else {
        sendJson(res, 200, { ok: true, ...listSourceModels(api.dataDir, id) });
      }
      return;
    }
    case 'sources.discover': {
      const id = params.id ?? '';
      const result = await previewSourceModels(api.dataDir, id);
      sendJson(res, 200, {
        ok: true,
        ...result,
        count: result.models.length,
      });
      return;
    }
    case 'providers.list': {
      const enabled = queryOptionalBoolean(urlObj, 'enabled');
      const source = urlObj.searchParams.get('source') ?? undefined;
      const capability = urlObj.searchParams.get('capability') ?? undefined;
      const result = listProviders(api.dataDir, {
        ...(source ? { source } : {}),
        ...(capability ? { capability } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
      });
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    case 'providers.create': {
      const body = readBodyObject(req);
      const provider = await addManualModel(api.dataDir, body);
      api.llm.reloadConfig();
      sendJson(res, 200, { ok: true, provider });
      return;
    }
    case 'providers.get': {
      const uid = params.uid ?? '';
      const provider = getProvider(api.dataDir, uid);
      if (!provider) throw new ModelsStoreError(404, `Model "${uid}" not found`);
      sendJson(res, 200, { ok: true, provider });
      return;
    }
    case 'providers.delete': {
      const uid = params.uid ?? '';
      const result = await deleteModel(api.dataDir, uid);
      api.llm.reloadConfig();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    case 'ignored.list': {
      sendJson(res, 200, { ok: true, uids: readIgnoredModelUids(api.dataDir) });
      return;
    }
    case 'ignored.restore': {
      const uid = params.uid ?? '';
      const result = await restoreIgnoredModel(api.dataDir, uid);
      // 没有 catalog 变化，但让运行中的 llm-router 有机会刷新目录视图（幂等）。
      api.llm.reloadConfig();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    case 'providers.enabled': {
      const uid = params.uid ?? '';
      const body = readBodyObject(req);
      if (Object.keys(body).length !== 1 || typeof body.enabled !== 'boolean') {
        throw new ModelsStoreError(400, 'Invalid enabled payload: "enabled" must be a boolean');
      }
      const provider = await setProviderEnabled(api.dataDir, uid, body.enabled);
      api.llm.reloadConfig();
      sendJson(res, 200, { ok: true, uid: provider.uid, enabled: provider.enabled, provider });
      return;
    }
    case 'providers.test': {
      const body = readBodyObject(req);
      await handleProviderTest(api, res, params.uid ?? '', body);
      return;
    }
    case 'providers.override': {
      const uid = params.uid ?? '';
      const body = readBodyObject(req);
      if (!hasOwn(body, 'override')) {
        throw new ModelsStoreError(400, 'Invalid override payload: "override" is required (object or null)');
      }
      const provider = await setProviderOverride(api.dataDir, uid, body.override);
      api.llm.reloadConfig();
      sendJson(res, 200, { ok: true, provider });
      return;
    }
    case 'roles.get': {
      const snapshot = readRoles(api.dataDir);
      sendJson(res, 200, { ok: true, ...snapshot });
      return;
    }
    case 'roles.chat':
    case 'roles.patch':
    case 'roles.put': {
      const body = readBodyObject(req);
      const save = { 'roles.chat': patchChatPrimary, 'roles.patch': patchRoles, 'roles.put': writeRoles }[operation];
      const result = await save(api.dataDir, body);
      api.llm.reloadConfig();
      sendJson(res, 200, result);
      return;
    }
    case 'embedding.rebuild': {
      await handleEmbeddingRebuild(api, res);
      return;
    }
    default:
      throw new ModelsStoreError(500, `Unhandled models route "${operation}"`);
  }
}

export function registerModelApi(ctx: Context, dataDir: string, llm: ModelsLlmService): void {
  const api = { ctx, dataDir, llm };
  for (const route of MODEL_API_ROUTES) {
    ctx.webui.registerRoute('llm-router', route.method, route.path, async (req, res) => {
      try {
        if (route.operation === 'view') {
          sendJson(res, 200, readModelsView(dataDir));
          return;
        }
        if (route.operation === 'config.get') {
          sendJson(res, 200, { data: readEndpointsConfigForView(dataDir) });
          return;
        }
        if (route.operation === 'config.put') {
          const body = readBodyObject(req);
          const data = await writeEndpointsConfig(dataDir, body.data);
          llm.reloadConfig();
          sendJson(res, 200, { ok: true, data });
          return;
        }
        const url = new URL(req.url ?? route.path, 'http://localhost');
        await dispatchModelsRoute(api, req, res, url, route.operation);
      } catch (err) {
        sendModelsError(res, err);
      }
    });
  }
}
