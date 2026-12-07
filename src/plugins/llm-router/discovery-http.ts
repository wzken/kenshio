import { readResponseBytesBounded } from '../../runtime/net-guard.ts';

const MAX_DISCOVERY_RESPONSE_BYTES = 4 * 1024 * 1024;

export async function fetchDiscoveryResponse(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const response = await fetchImpl(url, { ...init, redirect: 'error' });
  if (!response.ok) void response.body?.cancel().catch(() => {});
  return response;
}

export async function readDiscoveryJson<T>(response: Response, signal?: AbortSignal): Promise<T> {
  const bytes = await readResponseBytesBounded(response, MAX_DISCOVERY_RESPONSE_BYTES, signal).catch((error: unknown) => {
    void response.body?.cancel().catch(() => {});
    throw error;
  });
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new Error('Model discovery returned invalid JSON');
  }
}
