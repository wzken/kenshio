import type { Database } from 'better-sqlite3';
import type {
  CognitiveLedger,
  DistillResult,
  ExplicitStateGraph,
  MediaVault,
  RecallService,
  ScopeKey,
  WorkingMemoryAssembler,
} from '../contracts.ts';
import type { ReplayGateConfig } from '../engine/replay.ts';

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
  cognitive?: CognitiveLedger;
  graph?: ExplicitStateGraph;
  recall?: RecallService;
  distiller?: { distill(scopeKey: ScopeKey): Promise<DistillResult> };
  /** 运行时向量回填状态；健康接口展示 running，写入接口成功后 kick。 */
  backfill?: { kick(seq?: number): void; running: boolean };
  /**
   * 召回沙盒用：把查询文本转成查询向量。
   * 缺省（无嵌入模型/降级）时沙盒跳过 hot/cold 两路，并在响应里标注 `embeddingAvailable: false`。
   */
  embedQuery?: (text: string) => Promise<Float32Array | undefined>;
  /** Fork & Replay 预演的门控配置；缺省空配置（不伪造运行时屏蔽词/冷却）。 */
  replayGate?: ReplayGateConfig;
  /** Fork & Replay 预演的 WorkingMemory 编译器；缺省时报告编译服务不可用。 */
  workingMemory?: WorkingMemoryAssembler;
}

export interface MediaApiOptions {
  db: Database;
  media?: MediaVault;
  now?: () => number;
}
