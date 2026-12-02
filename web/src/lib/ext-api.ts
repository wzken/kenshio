import { api } from './utils';

/** 调用当前插件作用域内的 `/api/ext/<plugin>/<subPath>`；鉴权头由统一 api() 注入。 */
export function extApi<T>(
  pluginName: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  subPath: string,
  body?: unknown,
): Promise<T> {
  const path = String(subPath || '').replace(/^\/+/, '');
  return api<T>(method, `/api/ext/${encodeURIComponent(pluginName)}/${path}`, body);
}
