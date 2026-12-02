import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import type { Database } from 'better-sqlite3';
import type { CognitiveLedger, ExplicitStateGraph, MediaVault, RecallService, StorageService } from '../contracts.ts';
import {
  HttpStatusError,
  PayloadTooLargeError,
  readJsonBody,
  sendJson,
} from '../plugins/webui/http-utils.ts';
import { sendBodyError, streamRequestToFile } from '../plugins/webui/ext-routes.ts';
import type { ApiContext } from '../plugins/webui/api-routes.ts';
import { createCognitiveApi } from './cognitive-api.ts';
import type { CognitiveApiOptions } from './types.ts';
import { createMediaApi } from './media-api.ts';
import type { StudioApiResponse } from './types.ts';

const MAX_IMPORT_BYTES = 64 * 1024 * 1024;
/** 单张上传的传输上限：图 10MB / 音频 15MB，留一点 multipart 余量到 20MB。 */
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MEDIA_IMPORT_PATH = '/api/media/import';
const MEDIA_UPLOAD_PATH = '/api/media/upload';

function queryOf(url: URL): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries()) query[key] = value;
  return query;
}

function sendStudioResponse(res: http.ServerResponse, response: StudioApiResponse): void {
  if (response.body instanceof Uint8Array) {
    if (res.writableEnded) return;
    res.writeHead(response.status, response.headers ?? {});
    res.end(Buffer.from(response.body));
    return;
  }
  for (const [key, value] of Object.entries(response.headers ?? {})) res.setHeader(key, value);
  sendJson(res, response.status, response.body);
}

interface BinaryRoute {
  limit: number;
}

/**
 * 二进制上传入口：导入 ZIP 与单张直传共用一条落盘通道。
 * 两者都只接受 octet-stream / zip，避免表单解析器把 64MB 主体读成 JSON。
 */
function binaryRouteOf(req: http.IncomingMessage, pathname: string): BinaryRoute | undefined {
  if (pathname !== MEDIA_IMPORT_PATH && pathname !== MEDIA_UPLOAD_PATH) return undefined;
  const raw = req.headers['content-type'];
  const contentType = (Array.isArray(raw) ? raw[0] : raw ?? '').split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'application/zip' && contentType !== 'application/octet-stream') {
    throw new HttpStatusError(415, 'Content-Type must be application/zip or application/octet-stream');
  }
  return { limit: pathname === MEDIA_IMPORT_PATH ? MAX_IMPORT_BYTES : MAX_UPLOAD_BYTES };
}

/**
 * M5 Studio 核心 API 挂载点。
 * 调用方（WebUI 主分发器）已完成主会话鉴权与非 GET 的 Origin/Referer 同源校验。
 */
export async function handleStudioRequest(
  api: ApiContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  pathname: string,
): Promise<void> {
  const storage = api.ownerCtx.get('storage') as StorageService | undefined;
  if (!storage?.db) {
    sendJson(res, 503, { error: 'storage unavailable' });
    return;
  }
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  let body: Record<string, unknown> | undefined;
  let rawBody: Uint8Array | undefined;
  try {
    if (method !== 'GET') {
      const binary = binaryRouteOf(req, pathname);
      if (binary) {
        const uploadDir = path.join(api.dataDir, 'cache', 'webui-uploads');
        fs.mkdirSync(uploadDir, { recursive: true });
        const uploadPath = path.join(uploadDir, `studio-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
        try {
          const bytes = await streamRequestToFile(req, uploadPath, binary.limit);
          if (bytes === 0) throw new HttpStatusError(400, 'empty upload');
          // 只保留一份内存副本：读完立刻删临时文件，避免"磁盘 + 内存 + 解压"三份峰值同时存在；
          // 删除放在同层 finally，异常路径也不会泄漏。
          rawBody = fs.readFileSync(uploadPath);
        } finally {
          fs.rmSync(uploadPath, { force: true });
        }
      } else {
        body = await readJsonBody(req);
      }
    }
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: err.message });
      return;
    }
    if (err instanceof HttpStatusError || err instanceof Error && 'status' in err) {
      sendJson(res, (err as HttpStatusError).status ?? 415, { error: err.message });
      return;
    }
    sendBodyError(res, err);
    return;
  }

  const llmService = api.ownerCtx.get('llm') as
    | {
        embed?: (req: { texts: string[]; kind: 'query' | 'document' }) => Promise<{ vectors: Float32Array[] }>;
        embedProfile?: (modality?: 'text' | 'vision') => unknown;
      }
    | undefined;
  // 只有真正配好文本嵌入 profile 才把 embedQuery 交给沙盒，否则声称为"可用"会误导调参。
  const embedQuery =
    llmService?.embed && llmService.embedProfile?.('text')
      ? async (text: string): Promise<Float32Array | undefined> => {
          const result = await llmService.embed!({ texts: [text], kind: 'query' });
          return result.vectors?.[0];
        }
      : undefined;
  const common = {
    db: storage.db as Database,
    cognitive: api.ownerCtx.get('cognitive') as CognitiveLedger | undefined,
    graph: api.ownerCtx.get('graph') as ExplicitStateGraph | undefined,
    recall: api.ownerCtx.get('recall') as RecallService | undefined,
    distiller: api.ownerCtx.get('distiller') as CognitiveApiOptions['distiller'],
    backfill: api.ownerCtx.get('embeddingBackfill') as CognitiveApiOptions['backfill'],
    ...(embedQuery ? { embedQuery } : {}),
  };
  try {
    const response = pathname.startsWith('/api/media/')
      ? await createMediaApi({
          db: common.db,
          media: api.ownerCtx.get('media') as MediaVault | undefined,
        }).handle({
          method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
          path: pathname,
          query: queryOf(urlObj),
          ...(body ? { body } : {}),
          ...(rawBody ? { rawBody } : {}),
          headers: req.headers,
        })
      : await createCognitiveApi(common).handle({
          method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
          path: pathname,
          query: queryOf(urlObj),
          ...(body ? { body } : {}),
          headers: req.headers,
        });
    sendStudioResponse(res, response);
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}
