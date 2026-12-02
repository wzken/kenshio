import type http from 'node:http';
import type { ApiContext } from './api-routes.ts';
import { safeDecodeURIComponent, sendJson } from './http-utils.ts';

/**
 * 后台任务（`ctx.jobs`）的 HTTP 面：`GET /api/jobs`、`POST /api/jobs/:id/cancel`。
 *
 * 任务列表可能含会话 id 与进度文本，因此与其他 `/api/*` 一样走统一鉴权；
 * 未注册 jobs 服务时返回 503 而不是 404，便于前端区分"能力缺失"与"路由缺失"。
 */
export async function handleJobRoutes(
  api: ApiContext,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  method: string,
  urlObj: URL,
): Promise<boolean> {
  if (pathname !== '/api/jobs' && !pathname.startsWith('/api/jobs/')) return false;

  const jobs = api.ownerCtx.get('jobs');
  if (!jobs) {
    sendJson(res, 503, { error: 'Job service unavailable' });
    return true;
  }

  if (pathname === '/api/jobs' && method === 'GET') {
    const owner = urlObj.searchParams.get('owner')?.trim() || undefined;
    const statusRaw = urlObj.searchParams.get('status')?.trim();
    const status = statusRaw ? (statusRaw as never) : undefined;
    sendJson(res, 200, { jobs: jobs.list({ owner, status }) });
    return true;
  }

  const cancelMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
  if (cancelMatch && method === 'POST') {
    const id = safeDecodeURIComponent(cancelMatch[1]);
    if (id === undefined) {
      sendJson(res, 400, { error: 'Malformed URL encoding in job id' });
      return true;
    }
    sendJson(res, 200, { ok: jobs.cancel(id, 'WebUI 取消') });
    return true;
  }

  sendJson(res, 404, { error: `Unknown job route: ${method} ${pathname}` });
  return true;
}
