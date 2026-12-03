import type http from 'node:http';
import type { ApiContext } from './api-routes.ts';
import { HttpStatusError, PayloadTooLargeError, readJsonBody, safeDecodeURIComponent, sendJson } from './http-utils.ts';

/**
 * 审批的 HTTP 面：`GET /api/approvals`（待决策列表）与
 * `POST /api/approvals/:id/decide`（人工裁决）。
 *
 * 用途：高危工具在拦截链里返回 `ask` 时，`ctx.approval` 会把请求挂到待决策队列；
 * 管理员在 WebUI 上点通过/拒绝即可放行或拦截。未注册审批服务时返回 503。
 */
export async function handleApprovalRoutes(
  api: ApiContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  method: string,
): Promise<boolean> {
  if (pathname !== '/api/approvals' && !pathname.startsWith('/api/approvals/')) return false;

  const approval = api.ownerCtx.get('approval');
  if (!approval) {
    sendJson(res, 503, { error: 'Approval service unavailable' });
    return true;
  }

  if (pathname === '/api/approvals' && method === 'GET') {
    sendJson(res, 200, { approvals: approval.listPending() });
    return true;
  }

  const decideMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/decide$/);
  if (decideMatch && method === 'POST') {
    const id = safeDecodeURIComponent(decideMatch[1]);
    if (id === undefined) {
      sendJson(res, 400, { error: 'Malformed URL encoding in approval id' });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      const status = error instanceof PayloadTooLargeError || error instanceof HttpStatusError ? error.status : 400;
      sendJson(res, status, { ok: false, error: 'Invalid approval request body' });
      return true;
    }
    if (typeof body.allow !== 'boolean') {
      sendJson(res, 400, { ok: false, error: 'allow must be a boolean' });
      return true;
    }
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    sendJson(res, 200, await approval.decideWithResult(id, body.allow, reason));
    return true;
  }

  sendJson(res, 404, { error: `Unknown approval route: ${method} ${pathname}` });
  return true;
}
