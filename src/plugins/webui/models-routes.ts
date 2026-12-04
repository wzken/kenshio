/**
 * AstrBot 形状的模型提供商 / 任务路由 API（P1–P3）。
 *
 * 在 `webui/index.ts` 的 `/api/*` 分发里先调用本模块（命中即返回 true），未命中再落到
 * `api-routes.ts` 的只读兼容视图（`GET /api/models`）。所有模型写入都走本模块的细粒度路由。
 *
 * 安全：WebUI `handleHttp` 已在进入本模块前完成 Host/Fetch Metadata/Origin、
 * 扩展页作用域、登录与 authDisabled 门禁；本模块只做模型业务分发和 body 校验。
 */
import type http from 'node:http';
import type {
  ChatRequest,
  ChatResult,
  EmbedProfile,
  EmbedRequest,
  EmbedResult,
  StorageService,
} from '../../contracts.ts';
import type { EmbeddingBackfill } from '../../ledger/embedding-backfill.ts';
import { ensureVectorIndex } from '../../ledger/indexes.ts';
import type { ApiContext } from './api-routes.ts';
import { sendBodyError } from './ext-routes.ts';
import {
  HttpStatusError,
  PayloadTooLargeError,
  readJsonBody,
  safeDecodeURIComponent,
  sendJson,
} from './http-utils.ts';
import {
  ModelsStoreError,
  addManualModel,
  assertModelStoreReadable,
  createSource,
  deleteModel,
  deleteSource,
  getProvider,
  getSource,
  listProviders,
  listSourceModels,
  listSources,
  normalizeModelsStore,
  previewSourceModels,
  readIgnoredModelUids,
  readRoles,
  restoreIgnoredModel,
  setProviderEnabled,
  setProviderOverride,
  updateSource,
  writeRoles,
  type ModelsStoreLogger,
} from './models-store.ts';

type PlainObject = Record<string, unknown>;

interface ModelsLlmService {
  chat?: (req: ChatRequest) => Promise<ChatResult>;
  embed?: (req: EmbedRequest) => Promise<EmbedResult>;
  embedProfile?: (modality?: 'text' | 'vision') => EmbedProfile | undefined;
  reloadConfig?: () => void;
}

interface RouteMatch {
  name: string;
  params: Record<string, string>;
}

const SOURCE_PATH = /^\/api\/models\/sources\/([^/]+)$/;
const SOURCE_MODELS_PATH = /^\/api\/models\/sources\/([^/]+)\/models$/;
const SOURCE_DISCOVER_PATH = /^\/api\/models\/sources\/([^/]+)\/discover$/;
const PROVIDER_ENABLED_PATH = /^\/api\/models\/providers\/(.+)\/enabled$/;
const PROVIDER_TEST_PATH = /^\/api\/models\/providers\/(.+)\/test$/;
const PROVIDER_OVERRIDE_PATH = /^\/api\/models\/providers\/(.+)\/override$/;
const PROVIDER_PATH = /^\/api\/models\/providers\/(.+)$/;
const IGNORED_UID_PATH = /^\/api\/models\/ignored\/(.+)$/;

function isPlainObject(value: unknown): value is PlainObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(value: PlainObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/** 只匹配本模块负责的模型路由；其余路径立即返回 false。 */
function matchModelsRoute(method: string, pathname: string): RouteMatch | undefined {
  if (pathname === '/api/models/embedding/rebuild') {
    return method === 'POST' ? { name: 'embedding.rebuild', params: {} } : undefined;
  }
  if (pathname === '/api/models/sources') {
    if (method === 'GET') return { name: 'sources.list', params: {} };
    if (method === 'POST') return { name: 'sources.create', params: {} };
    return undefined;
  }
  let match = pathname.match(SOURCE_MODELS_PATH);
  if (match && method === 'GET') return { name: 'sources.models', params: { id: match[1] } };
  match = pathname.match(SOURCE_DISCOVER_PATH);
  if (match && method === 'POST') return { name: 'sources.discover', params: { id: match[1] } };
  match = pathname.match(SOURCE_PATH);
  if (match) {
    if (method === 'GET') return { name: 'sources.get', params: { id: match[1] } };
    if (method === 'PUT') return { name: 'sources.update', params: { id: match[1] } };
    if (method === 'DELETE') return { name: 'sources.delete', params: { id: match[1] } };
    return undefined;
  }
  if (pathname === '/api/models/providers') {
    if (method === 'GET') return { name: 'providers.list', params: {} };
    if (method === 'POST') return { name: 'providers.create', params: {} };
    return undefined;
  }
  // 忽略清单：GET 列表 + DELETE /:uid 恢复（删除 auto 模型时由 providers.delete 写入）。
  if (pathname === '/api/models/ignored') {
    if (method === 'GET') return { name: 'ignored.list', params: {} };
    return undefined;
  }
  match = pathname.match(IGNORED_UID_PATH);
  if (match && method === 'DELETE') return { name: 'ignored.restore', params: { uid: match[1] } };
  match = pathname.match(PROVIDER_ENABLED_PATH);
  if (match && method === 'PATCH') return { name: 'providers.enabled', params: { uid: match[1] } };
  match = pathname.match(PROVIDER_TEST_PATH);
  if (match && method === 'POST') return { name: 'providers.test', params: { uid: match[1] } };
  match = pathname.match(PROVIDER_OVERRIDE_PATH);
  if (match && method === 'PUT') return { name: 'providers.override', params: { uid: match[1] } };
  match = pathname.match(PROVIDER_PATH);
  if (match) {
    if (method === 'GET') return { name: 'providers.get', params: { uid: match[1] } };
    if (method === 'DELETE') return { name: 'providers.delete', params: { uid: match[1] } };
    return undefined;
  }
  if (pathname === '/api/models/roles') {
    if (method === 'GET') return { name: 'roles.get', params: {} };
    if (method === 'PUT') return { name: 'roles.put', params: {} };
  }
  return undefined;
}

async function handleEmbeddingRebuild(
  api: ApiContext,
  res: http.ServerResponse,
): Promise<void> {
  const llm = getLlm(api);
  if (!llm || typeof llm.embed !== 'function') {
    throw new ModelsStoreError(503, 'Embedding service unavailable');
  }
  const storage = api.ownerCtx.get('storage') as StorageService | undefined;
  if (!storage?.db) {
    throw new ModelsStoreError(503, 'Ledger storage unavailable');
  }
  const startedAt = Date.now();
  let result: EmbedResult;
  try {
    result = await llm.embed({
      texts: ['kenshio embedding dimension probe'],
      kind: 'document',
    });
  } catch (err) {
    throw new ModelsStoreError(502, `Embedding probe failed: ${errorMessage(err)}`);
  }
  const vector = result.vectors?.[0];
  if (!(vector instanceof Float32Array) || vector.length === 0) {
    throw new ModelsStoreError(502, 'Embedding probe returned no vector');
  }
  const dimension = vector.length;
  const profile = result.profile ?? llm.embedProfile?.('text');
  const modelId = profile?.modelUid ?? '';
  const index = ensureVectorIndex({ db: storage.db, dimension, modelId });
  const backfill = api.ownerCtx.get('embeddingBackfill') as EmbeddingBackfill | undefined;
  backfill?.resetBackoff();
  backfill?.kick();
  sendJson(res, 200, {
    ok: index.available,
    dimension,
    modelId,
    profile,
    index,
    backfill: { running: backfill?.running ?? false },
    latencyMs: Date.now() - startedAt,
  });
}

function decodeParam(raw: string, label: string): string {
  const decoded = safeDecodeURIComponent(raw);
  if (decoded === undefined) {
    throw new ModelsStoreError(400, `Malformed URL encoding in ${label}`);
  }
  return decoded;
}

async function readBodyObject(req: http.IncomingMessage): Promise<PlainObject> {
  const body = await readJsonBody(req);
  if (!isPlainObject(body)) {
    throw new ModelsStoreError(400, 'Invalid request body: expected a JSON object');
  }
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

function getLlm(api: ApiContext): ModelsLlmService | undefined {
  return api.ownerCtx.get('llm') as unknown as ModelsLlmService | undefined;
}

function reloadLlm(api: ApiContext): void {
  const llm = getLlm(api);
  if (llm && typeof llm.reloadConfig === 'function') llm.reloadConfig();
}

function storeLogger(api: ApiContext): ModelsStoreLogger | undefined {
  const logs = api.ownerCtx.get('logs') as unknown as
    | { forPlugin?: (name: string) => ModelsStoreLogger }
    | undefined;
  if (!logs || typeof logs.forPlugin !== 'function') return undefined;
  return logs.forPlugin('webui');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sendModelsError(res: http.ServerResponse, err: unknown): void {
  if (err instanceof ModelsStoreError) {
    sendJson(res, err.status, {
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  // 畸形 JSON body（readJsonBody 的 JSON.parse）：请求方错误，必须是 400 而不是 500。
  if (err instanceof SyntaxError) {
    sendJson(res, 400, { error: `Invalid JSON body: ${err.message}` });
    return;
  }
  if (err instanceof HttpStatusError || err instanceof PayloadTooLargeError) {
    sendBodyError(res, err);
    return;
  }
  sendJson(res, 500, { error: `Models API failed: ${errorMessage(err)}` });
}

// ===== 可用性测试 =====

const DEFAULT_TEST_TIMEOUT_MS = 10_000;
const MAX_TEST_TIMEOUT_MS = 30_000;
const MIN_TEST_TIMEOUT_MS = 1_000;

async function handleProviderTest(
  api: ApiContext,
  res: http.ServerResponse,
  rawUid: string,
  body: PlainObject,
): Promise<void> {
  const uid = decodeParam(rawUid, 'model uid');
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

  const llm = getLlm(api);
  if (!llm || typeof llm.chat !== 'function') {
    throw new ModelsStoreError(503, 'LLM router service unavailable');
  }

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
  api: ApiContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  match: RouteMatch,
): Promise<void> {
  switch (match.name) {
    case 'sources.list': {
      sendJson(res, 200, { ok: true, sources: listSources(api.dataDir) });
      return;
    }
    case 'sources.create': {
      const body = await readBodyObject(req);
      const source = await createSource(api.dataDir, sourcePayload(body));
      reloadLlm(api);
      sendJson(res, 200, { ok: true, source });
      return;
    }
    case 'sources.get': {
      const id = decodeParam(match.params.id, 'source id');
      const source = getSource(api.dataDir, id);
      if (!source) throw new ModelsStoreError(404, `Source "${id}" not found`);
      sendJson(res, 200, { ok: true, source });
      return;
    }
    case 'sources.update': {
      const id = decodeParam(match.params.id, 'source id');
      const body = await readBodyObject(req);
      const result = await updateSource(api.dataDir, id, sourcePayload(body));
      reloadLlm(api);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    case 'sources.delete': {
      const id = decodeParam(match.params.id, 'source id');
      const result = await deleteSource(api.dataDir, id, { cascade: queryFlag(urlObj, 'cascade') });
      reloadLlm(api);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    case 'sources.models': {
      const id = decodeParam(match.params.id, 'source id');
      if (queryFlag(urlObj, 'refresh')) {
        const result = await previewSourceModels(api.dataDir, id);
        sendJson(res, 200, { ok: true, ...result });
      } else {
        sendJson(res, 200, { ok: true, ...listSourceModels(api.dataDir, id) });
      }
      return;
    }
    case 'sources.discover': {
      const id = decodeParam(match.params.id, 'source id');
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
      const body = await readBodyObject(req);
      const provider = await addManualModel(api.dataDir, body);
      reloadLlm(api);
      sendJson(res, 200, { ok: true, provider });
      return;
    }
    case 'providers.get': {
      const uid = decodeParam(match.params.uid, 'model uid');
      const provider = getProvider(api.dataDir, uid);
      if (!provider) throw new ModelsStoreError(404, `Model "${uid}" not found`);
      sendJson(res, 200, { ok: true, provider });
      return;
    }
    case 'providers.delete': {
      const uid = decodeParam(match.params.uid, 'model uid');
      const result = await deleteModel(api.dataDir, uid);
      reloadLlm(api);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    case 'ignored.list': {
      assertModelStoreReadable(api.dataDir);
      sendJson(res, 200, { ok: true, uids: readIgnoredModelUids(api.dataDir) });
      return;
    }
    case 'ignored.restore': {
      const uid = decodeParam(match.params.uid, 'model uid');
      const result = await restoreIgnoredModel(api.dataDir, uid);
      // 没有 catalog 变化，但让运行中的 llm-router 有机会刷新目录视图（幂等）。
      reloadLlm(api);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    case 'providers.enabled': {
      const uid = decodeParam(match.params.uid, 'model uid');
      const body = await readBodyObject(req);
      if (typeof body.enabled !== 'boolean') {
        throw new ModelsStoreError(400, 'Invalid enabled payload: "enabled" must be a boolean');
      }
      const provider = await setProviderEnabled(api.dataDir, uid, body.enabled);
      reloadLlm(api);
      sendJson(res, 200, { ok: true, uid: provider.uid, enable: provider.enable, provider });
      return;
    }
    case 'providers.test': {
      const body = await readBodyObject(req);
      await handleProviderTest(api, res, match.params.uid, body);
      return;
    }
    case 'providers.override': {
      const uid = decodeParam(match.params.uid, 'model uid');
      const body = await readBodyObject(req);
      if (!hasOwn(body, 'override')) {
        throw new ModelsStoreError(400, 'Invalid override payload: "override" is required (object or null)');
      }
      const provider = await setProviderOverride(api.dataDir, uid, body.override);
      reloadLlm(api);
      sendJson(res, 200, { ok: true, provider });
      return;
    }
    case 'roles.get': {
      const snapshot = readRoles(api.dataDir);
      sendJson(res, 200, { ok: true, ...snapshot });
      return;
    }
    case 'roles.put': {
      const body = await readBodyObject(req);
      const result = await writeRoles(api.dataDir, body);
      reloadLlm(api);
      sendJson(res, 200, result);
      return;
    }
    case 'embedding.rebuild': {
      await handleEmbeddingRebuild(api, res);
      return;
    }
    default:
      throw new ModelsStoreError(500, `Unhandled models route "${match.name}"`);
  }
}

/**
 * 新模型 API 入口：未命中返回 false（调用方继续走旧实现）。
 * 命中后自己完成鉴权 / 同源 / JSON 校验，与 `handleApiRequest` 的既有顺序一致。
 */
export async function handleModelsRoutes(
  api: ApiContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  pathname: string,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const match = matchModelsRoute(method, pathname);
  if (!match) return false;

  try {
    const normalized = normalizeModelsStore(api.dataDir, { logger: storeLogger(api) });
    const logger = storeLogger(api);
    if (logger) normalized.warnings.forEach((message) => logger.warn(message));
    if (normalized.changed) reloadLlm(api);
    await dispatchModelsRoute(api, req, res, urlObj, match);
  } catch (err) {
    sendModelsError(res, err);
  }
  return true;
}
