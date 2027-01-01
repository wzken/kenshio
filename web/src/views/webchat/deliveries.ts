import { authHeaders } from '../../lib/utils';

import type { DeliveryRef } from './receipts';
export type { DeliveryRef, DeliveryVersion } from './receipts';

export async function loadDelivery(sessionId: string, ref: DeliveryRef, signal?: AbortSignal) {
  const query = new URLSearchParams({ sessionId, path: ref.path, delivery: String(ref.cursor), sha256: ref.sha256 });
  const response = await fetch(`/api/ext/ext-webchat/file?${query}`, { headers: authHeaders(), signal, redirect: 'error' });
  if (!response.ok || !response.headers.get('content-disposition')?.startsWith('attachment;')) throw new Error('无法核实交付版本');
  return response.blob();
}

export async function downloadDelivery(sessionId: string, ref: DeliveryRef, name: string, signal?: AbortSignal) {
  const blob = await loadDelivery(sessionId, ref, signal);
  if (signal?.aborted) return;
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(blob);
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 2000);
}
