import * as React from 'react';
import { authHeaders } from './utils';

export interface ExtBridgeSseState {
  closeAllExtSse: () => void;
  openExtSse: (subId: string, url: string, extPlugin: string) => void;
  closeExtSse: (subId: string) => void;
}

export function useExtBridgeSse({
  postToFrame,
}: {
  postToFrame: (payload: Record<string, unknown>) => void;
}): ExtBridgeSseState {
  const sseAbortMapRef = React.useRef<Map<string, AbortController>>(new Map());

  const closeAllExtSse = React.useCallback(() => {
    for (const ac of sseAbortMapRef.current.values()) ac.abort();
    sseAbortMapRef.current.clear();
  }, []);

  const proxySse = React.useCallback(
    async (subId: string, url: string, ac: AbortController, extPlugin: string) => {
      const signal = ac.signal;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const res = await fetch(url, {
          headers: authHeaders(extPlugin ? { 'X-Kenshio-Ext-Plugin': extPlugin } : {}),
          signal,
        });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        postToFrame({ type: 'sse', subId, event: 'open' });
        reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let evName = 'message';
        let dataLines: string[] = [];
        const flush = () => {
          if (dataLines.length > 0) {
            const raw = dataLines.join('\n');
            let parsed: unknown = raw;
            try {
              parsed = JSON.parse(raw);
            } catch {}
            postToFrame({ type: 'sse', subId, event: evName, data: parsed });
          }
          evName = 'message';
          dataLines = [];
        };
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            if (!line) flush();
            else if (line.startsWith('event:')) evName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
          }
        }
        postToFrame({ type: 'sse', subId, event: 'close' });
      } catch (error: unknown) {
        if (!signal.aborted) {
          postToFrame({
            type: 'sse',
            subId,
            event: 'error',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        if (reader) {
          try {
            await reader.cancel();
          } catch {}
          try {
            reader.releaseLock();
          } catch {}
        }
        if (sseAbortMapRef.current.get(subId) === ac) sseAbortMapRef.current.delete(subId);
      }
    },
    [postToFrame],
  );

  const openExtSse = React.useCallback(
    (subId: string, url: string, extPlugin: string) => {
      sseAbortMapRef.current.get(subId)?.abort();
      const ac = new AbortController();
      sseAbortMapRef.current.set(subId, ac);
      void proxySse(subId, url, ac, extPlugin);
    },
    [proxySse],
  );

  const closeExtSse = React.useCallback((subId: string) => {
    const ac = sseAbortMapRef.current.get(subId);
    if (!ac) return;
    ac.abort();
    if (sseAbortMapRef.current.get(subId) === ac) sseAbortMapRef.current.delete(subId);
  }, []);

  React.useEffect(() => () => closeAllExtSse(), [closeAllExtSse]);

  return { closeAllExtSse, openExtSse, closeExtSse };
}
