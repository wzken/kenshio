/**
 * 模型存储门面：只维护 endpoints.json 与 model-catalog.json 两份 JSON。
 *
 * 实现按关注点拆到 `models/`：
 * - `store.ts`：路径、原子写、损坏保护、迁移与双文件装配
 * - `secrets.ts`：密钥/请求头哨兵
 * - `sources.ts`：provider source CRUD 与重命名引用迁移
 * - `providers.ts`：provider 视图、覆写、手动模型与忽略清单
 * - `discovery.ts`：上游探测、预览与目录合并
 * - `roles.ts`：任务路由与 embedProfiles 校验
 *
 * 旧 model-overrides.json / model-catalog-ignore.json 由 llm-router 的目录层一次性合入
 * endpoints.json 并改名 `.migrated.bak`；本模块不保留旧文件的兼容读写层。
 */
export {
  MAX_REASONING_EFFORT_LENGTH,
  MODEL_STORE_SCHEMA_VERSION,
  ModelStoreError as ModelsStoreError,
  sanitizeReasoningEffort,
} from '../llm-router/catalog.ts';

export {
  MODEL_TASK_ROLES,
  type ModelsStoreLogger,
  type NormalizeModelsResult,
  type ProviderModelView,
  type ProviderSourceView,
  type ProviderView,
  type RoleReferenceWarning,
  type RolesSnapshot,
  type StoreFile,
} from './models/shared.ts';

export {
  MASKED_API_KEY,
  MASKED_SECRET,
  isSensitiveHeaderName,
  maskEndpointsPayloadForView,
  maskHeadersForView,
  mergeEndpointSecretsForWrite,
} from './models/secrets.ts';

export {
  assertModelStoreReadable,
  findCorruptModelStoreFiles,
  normalizeModelsStore,
  readIgnoredModelUids,
  readModelsView,
} from './models/store.ts';

export {
  createSource,
  deleteSource,
  getSource,
  listSources,
  updateSource,
  type DeleteSourceResult,
} from './models/sources.ts';

export {
  addManualModel,
  deleteModel,
  getProvider,
  listProviders,
  restoreIgnoredModel,
  setProviderEnabled,
  setProviderOverride,
  type DeleteModelResult,
  type ProviderFilter,
  type ProviderListResult,
} from './models/providers.ts';

export {
  discoverSourceModels,
  listSourceModels,
  mergeDiscoveredCatalog,
  previewSourceModels,
  type DiscoverSourceResult,
  type DiscoveryOptions,
  type SourceModelsResult,
} from './models/discovery.ts';

export {
  readRoles,
  sanitizeRolesForWrite,
  writeRoles,
  type WriteRolesResult,
} from './models/roles.ts';
