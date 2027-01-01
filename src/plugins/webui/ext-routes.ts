import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import {
  HttpStatusError,
  findRegisteredRoute,
  normalizeRouteSegments,
  PayloadTooLargeError,
  readJsonBody,
  readRequestBody,
  readRequestBuffer,
  requestMimeType,
  safeDecodeURIComponent,
  sendJson,
  STREAM_UPLOAD_DEFAULT_MAX_BYTES,
  type RegisteredRoute,
} from './http-utils.ts';

const MB = 1024 * 1024;

/** 把字节上限格式化成用户可读的 MB/GB，用于 413 文案。 */
function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * MB) return `${Math.round(bytes / (1024 * MB))}GB`;
  return `${Math.max(1, Math.round(bytes / MB))}MB`;
}

/**
 * 把请求体流式写入 `filePath`，累计字节超过 `limit` 立即中止。
 *
 * 为什么不直接用 `pipeline(req, createWriteStream)`：超限时我们还要回 413，
 * `pipeline` 失败会 destroy 请求流（HTTP/1.1 下连带 socket），客户端只能看到
 * connection reset。这里改成手动计数：超限先 `req.pause()` 让出连接，由上层
 * 回 413 后再 destroy，保证"超限即 413 + 半截文件被删"。
 */
export function streamRequestToFile(
  req: http.IncomingMessage,
  filePath: string,
  limit: number,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const out = fs.createWriteStream(filePath, { flags: 'wx' });
    let bytes = 0;
    let settled = false;
    let writeFinished = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      out.off('error', onOutError);
      out.off('drain', onDrain);
      out.off('close', onClose);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(bytes);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Windows 上文件句柄要等 'close' 后才真正释放；此时才能安全 rm 半截文件，
      // 否则调用方同步 rmSync 会拿到 EBUSY，并把原始 413 错转成 500。
      req.pause();
      if (out.closed) {
        reject(err);
        return;
      }
      // A pending fs.write may complete with ERR_STREAM_DESTROYED after a
      // chunked overrun. Keep handling stream errors until the handle closes;
      // the original request error (e.g. 413) remains authoritative.
      out.on('error', onOutError);
      out.once('close', () => { out.off('error', onOutError); reject(err); });
      out.destroy();
    };
    const onData = (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > limit) {
        fail(new PayloadTooLargeError(`上传内容超过上限 ${formatByteLimit(limit)}`));
        return;
      }
      if (!out.write(chunk)) req.pause();
    };
    const onEnd = () => {
      if (settled) return;
      out.end(() => {
        writeFinished = true;
        if (out.closed) succeed();
      });
    };
    const onError = (err: Error) => fail(err);
    const onAborted = () => fail(new Error('Request aborted before upload completed'));
    const onOutError = (err: Error) => fail(err);
    const onClose = () => {
      if (writeFinished) succeed();
      else fail(new Error('Upload stream closed before completion'));
    };
    const onDrain = () => {
      if (!settled) req.resume();
    };
    out.on('error', onOutError);
    out.on('close', onClose);
    out.on('drain', onDrain);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

export function sendBodyError(res: http.ServerResponse, err: unknown, bodyError?: (error: unknown) => Record<string, unknown>): void {
  const status =
    err instanceof PayloadTooLargeError
      ? 413
      : err instanceof HttpStatusError
        ? err.status
        : 400;
  sendJson(res, status, bodyError?.(err) ?? { error: err instanceof Error ? err.message : String(err) });
}

export function enforceExtPluginScopeHeader(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
): boolean {
  const rawExtHeader = req.headers['x-kenshio-ext-plugin'];
  if (rawExtHeader === undefined) return true;
  if (Array.isArray(rawExtHeader)) {
    sendJson(res, 403, { error: 'Forbidden: duplicate X-Kenshio-Ext-Plugin header' });
    return false;
  }
  const headerPlugin = rawExtHeader.trim();
  if (
    !headerPlugin ||
    headerPlugin.includes('/') ||
    headerPlugin.includes('\\') ||
    headerPlugin.includes('..')
  ) {
    sendJson(res, 403, { error: 'Forbidden: invalid X-Kenshio-Ext-Plugin header' });
    return false;
  }

  const pluginMatch = pathname.match(/^\/api\/ext\/([^/]+)\//);
  if (!pluginMatch || pluginMatch[1] !== headerPlugin) {
    sendJson(res, 403, { error: 'Forbidden: extension request outside plugin scope' });
    return false;
  }
  return true;
}

export async function handleExtRoute(
  routes: RegisteredRoute[],
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  method: string,
  pluginName: string,
  subPathRaw: string,
  dataDir?: string,
): Promise<void> {
  const actualSegs = normalizeRouteSegments(subPathRaw);
  for (const seg of actualSegs) {
    if (safeDecodeURIComponent(seg) === undefined) {
      sendJson(res, 400, { error: 'Malformed URL encoding in extension path' });
      return;
    }
  }

  const match = findRegisteredRoute(routes, method, subPathRaw, pluginName);
  if (match) {
    await handleRegisteredRoute(routes, req, res, urlObj, match.route, match.params, dataDir);
    return;
  }

  // 走到这里说明没有扩展路由匹配；但如果前面已有处理器写过响应（例如直接 end 的下载路由），
  // 再发一次会触发 ERR_HTTP_HEADERS_SENT，必须跳过。
  if (!res.writableEnded && !res.headersSent) {
    sendJson(res, 404, { error: `No route matched ${method} ${urlObj.pathname}` });
  }
}

export async function handleRegisteredRoute(
  routes: readonly RegisteredRoute[],
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  route: RegisteredRoute,
  params: Record<string, string>,
  dataDir?: string,
): Promise<void> {
  const { method } = route;
  const query: Record<string, string> = {};
  for (const [k, v] of urlObj.searchParams.entries()) query[k] = v;

  let body: unknown = undefined;
  let uploadPath: string | undefined;
  if (method !== 'GET' && method !== 'HEAD' && !route.rootApi?.ignoreBody) {
    try {
      if (route.streamUpload && dataDir) {
        const uploadTypes = route.rootApi?.uploadContentTypes;
        if (uploadTypes) {
          const mime = requestMimeType(req);
          if (!mime || !uploadTypes.includes(mime)) {
            throw new HttpStatusError(415, `Content-Type must be ${uploadTypes.join(' or ')}`);
          }
        }
        const limit = route.maxBodyBytes ?? STREAM_UPLOAD_DEFAULT_MAX_BYTES;
        // 先看声明的 Content-Length：明显超限就不必收流、建文件
        const declaredHeader = req.headers['content-length'];
        const declared = typeof declaredHeader === 'string' ? Number(declaredHeader) : Number.NaN;
        if (Number.isFinite(declared) && declared > limit) {
          req.pause();
          throw new PayloadTooLargeError(`上传内容超过上限 ${formatByteLimit(limit)}`);
        }
        const dir = path.join(dataDir, 'cache', 'webui-uploads');
        fs.mkdirSync(dir, { recursive: true });
        uploadPath = path.join(dir, `upload-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
        const bytes = await streamRequestToFile(req, uploadPath, limit);
        if (bytes === 0) throw new HttpStatusError(400, '上传内容为空');
        body = { uploadPath, uploadBytes: bytes };
      } else if (route.rootApi) {
        body = await readJsonBody(req, route.maxBodyBytes);
      } else {
        const ct = String(req.headers['content-type'] ?? '').toLowerCase();
        const isBinary =
          ct.includes('application/octet-stream') ||
          ct.includes('multipart/form-data') ||
          ct.startsWith('image/') ||
          ct.startsWith('audio/') ||
          ct.startsWith('video/');
        if (isBinary) {
          body = await readRequestBuffer(req, route.maxBodyBytes);
        } else {
          const raw = await readRequestBody(req, route.maxBodyBytes);
          if (raw.trim()) {
            if (ct.includes('application/json')) {
              body = JSON.parse(raw);
            } else if (!ct && (raw.trim().startsWith('{') || raw.trim().startsWith('['))) {
              try { body = JSON.parse(raw); } catch { body = raw; }
            } else {
              body = raw;
            }
          }
        }
      }
    } catch (err) {
      if (uploadPath) { try { fs.rmSync(uploadPath, { force: true }); } catch {} }
      sendBodyError(res, err, route.rootApi?.bodyError);
      if (err instanceof PayloadTooLargeError) {
        // 413 响应已带上 Connection: close；等响应写完后主动断掉仍在发送的请求连接，
        // 避免客户端继续灌数据把连接/磁盘额度耗光。
        res.once('finish', () => { try { req.destroy(); } catch { /* 连接可能已断开 */ } });
      }
      return;
    }
  }

  const extReq = Object.assign(req, { params, query, body: (body && typeof body === 'object' ? body : {}) as Record<string, unknown> });
  try {
    if (!routes.includes(route)) {
      sendJson(res, 404, { error: 'Route is no longer registered' });
      return;
    }
    const result = await route.handler(extReq, res);
    if (!res.destroyed && !res.writableEnded) {
      sendJson(res, 200, result !== undefined ? result : { ok: true });
    }
  } catch (err) {
    if (!res.destroyed && !res.writableEnded) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  } finally {
    if (uploadPath) { try { fs.rmSync(uploadPath, { force: true }); } catch {} }
  }
}
