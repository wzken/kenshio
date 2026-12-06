import type { ApprovalService, Context, WebuiRequest, WebuiResponse } from '../../contracts.ts';
import { sendJson } from '../webui/http-utils.ts';

export const APPROVAL_ROUTES = [
  {
    method: 'GET',
    path: '/api/approvals',
    handle: (approval: ApprovalService) => ({ approvals: approval.listPending() }),
  },
  {
    method: 'POST',
    path: '/api/approvals/:id/decide',
    bodyError: () => ({ ok: false, error: 'Invalid approval request body' }),
    async handle(approval: ApprovalService, request: WebuiRequest, response: WebuiResponse) {
      const body = request.body ?? {};
      if (typeof body.allow !== 'boolean') {
        sendJson(response, 400, { ok: false, error: 'allow must be a boolean' });
        return;
      }
      const reason = typeof body.reason === 'string' ? body.reason : undefined;
      return approval.decideWithResult(request.params!.id!, body.allow, reason);
    },
  },
] as const;

export function registerApprovalRoutes(ctx: Context, approval: ApprovalService): void {
  for (const route of APPROVAL_ROUTES) {
    ctx.webui.registerRoute('approval', route.method, route.path, (request, response) => route.handle(approval, request, response));
  }
}
