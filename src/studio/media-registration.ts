import fs from 'node:fs';
import type { Context } from '../contracts.ts';
import type { ReservedApiRoute } from '../plugins/webui/http-utils.ts';
import { createMediaApi, MEDIA_ROUTES } from './media-api.ts';

export const name = 'media-studio';
export const inject = ['storage', 'media', 'webui'];
export const studioRoutes: readonly Omit<ReservedApiRoute, 'owner'>[] = MEDIA_ROUTES.map(({
  method, path, bodyLimit, streamUpload,
}) => ({
  method,
  path,
  maxBodyBytes: bodyLimit,
  uploadContentTypes: streamUpload ? ['application/zip', 'application/octet-stream'] : undefined,
}));

export function apply(ctx: Context): void {
  ctx.webui.registerPage({ pluginName: name, title: '媒体与表情包', group: 'cognitive', view: 'media' });
  for (const route of MEDIA_ROUTES) {
    ctx.webui.registerRoute(name, route.method, route.path, async (request, response) => {
      const pathname = route.path.replace(/:([A-Za-z][A-Za-z0-9]*)/g, (_, key: string) => encodeURIComponent(request.params?.[key] ?? ''));
      const rawBody = route.streamUpload && typeof request.body?.uploadPath === 'string'
        ? fs.readFileSync(request.body.uploadPath)
        : undefined;
      const result = await createMediaApi({ db: ctx.storage.db, media: ctx.media }).handle({
        method: route.method,
        path: pathname,
        query: request.query,
        body: request.body,
        rawBody,
        headers: request.headers,
      });
      if (result.body instanceof Uint8Array) {
        response.writeHead?.(result.status, result.headers);
        response.end?.(result.body);
      } else {
        response.writeHead?.(result.status, { 'Content-Type': 'application/json', ...result.headers });
        response.end?.(JSON.stringify(result.body));
      }
    });
  }
}
