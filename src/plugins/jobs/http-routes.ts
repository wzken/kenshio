import type { Context, JobService, JobStatus, WebuiRequest } from '../../contracts.ts';
import type { ReservedApiRoute } from '../webui/http-utils.ts';

const JOB_ROUTES = [
  {
    method: 'GET',
    path: '/api/jobs',
    handle(jobs: JobService, request: WebuiRequest) {
      const owner = request.query?.owner?.trim() || undefined;
      const status = request.query?.status?.trim() as JobStatus | undefined;
      return { jobs: jobs.list({ owner, status: status || undefined }) };
    },
  },
  {
    method: 'POST',
    path: '/api/jobs/:id/cancel',
    ignoreBody: true,
    handle: (jobs: JobService, request: WebuiRequest) => ({ ok: jobs.cancel(request.params!.id!, 'WebUI 取消') }),
  },
] as const;

export const studioRoutes: readonly Omit<ReservedApiRoute, 'owner'>[] = JOB_ROUTES.map(
  ({ handle: _handle, ...route }) => route,
);

export function registerJobRoutes(ctx: Context, jobs: JobService): void {
  for (const route of JOB_ROUTES) {
    ctx.webui.registerRoute('jobs', route.method, route.path, (request) => route.handle(jobs, request));
  }
}
