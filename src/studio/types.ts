import type { Database } from 'better-sqlite3';
import type {
  CognitiveLedger,
  DistillResult,
  MediaVault,
  RecallService,
  ScopeKey,
} from '../contracts.ts';

export type StudioMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface StudioRouteSpec {
  method: StudioMethod;
  path: `/api/${'cognitive' | 'media'}/${string}`;
  /** 必须挂到 WebUI 主会话鉴权之后。 */
  auth: 'session';
  /** 非 GET 必须走同源 CSRF 校验；GET 无副作用。 */
  csrf: 'same-origin' | 'none';
  bodyLimit?: number;
  /** 二进制流式上传（非 JSON）；media/import 与 media/upload 使用。 */
  streamUpload?: true;
}

export interface StudioApiRequest {
  method: StudioMethod;
  path: string;
  query?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
  /** 二进制上传体（与 headers['content-type'] 配合）。 */
  rawBody?: Uint8Array;
  headers?: Record<string, string | string[] | undefined>;
  signal?: AbortSignal;
}

export interface StudioApiResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export interface StudioApi {
  readonly routes: readonly StudioRouteSpec[];
  handle(request: StudioApiRequest): Promise<StudioApiResponse>;
}

export interface CognitiveApiOptions {
  db: Database;
  guide?: {
    manager?: Pick<import('../contracts.ts').PluginManagerService, 'getConfigFields' | 'patchConfigFields'>;
    llm?: Pick<import('../contracts.ts').LlmService, 'resolveModelInfo' | 'embedProfile'>;
  };
  timezone?: string | (() => string | undefined);
  personaTools?: () => ReturnType<typeof import('./persona-api.ts').personaToolSources>;
  cognitive?: CognitiveLedger;
  recall?: RecallService;
  distiller?: { distill(scopeKey: ScopeKey): Promise<DistillResult> };
  /** 运行时向量回填状态；健康接口展示 running，写入接口成功后 kick。 */
  backfill?: { kick(seq?: number): void; running: boolean };
  /** 召回实验室显式授权后编码查询；断连时取消，未配置时跳过向量通道。 */
  embedQuery?: (text: string, signal: AbortSignal) => Promise<Float32Array | undefined>;
}

export interface MediaApiOptions {
  db: Database;
  media?: MediaVault;
  now?: () => number;
}
