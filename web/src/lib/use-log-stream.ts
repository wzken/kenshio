import * as React from 'react';
import type { LogEntry } from '../types';
import { authHeaders } from './utils';

export interface LogStreamState {
  logs: LogEntry[];
  setLogs: React.Dispatch<React.SetStateAction<LogEntry[]>>;
  connectLogStream: () => void;
  disconnectLogStream: () => void;
}

export function useLogStream(): LogStreamState {
  const [logs, setLogs] = React.useState<LogEntry[]>([]);
  const logAbortRef = React.useRef<AbortController | null>(null);
  const logRetryTimerRef = React.useRef<number | null>(null);

  const disconnectLogStream = React.useCallback(() => {
    if (logAbortRef.current) {
      logAbortRef.current.abort();
      logAbortRef.current = null;
    }
    if (logRetryTimerRef.current !== null) {
      window.clearTimeout(logRetryTimerRef.current);
      logRetryTimerRef.current = null;
    }
  }, []);

  const connectLogStream = React.useCallback(() => {
    if (logAbortRef.current) logAbortRef.current.abort();
    if (logRetryTimerRef.current !== null) {
      window.clearTimeout(logRetryTimerRef.current);
      logRetryTimerRef.current = null;
    }
    const ac = new AbortController();
    logAbortRef.current = ac;
    let retryMs = 1000;

    const run = async () => {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let retry = true;
      try {
        const res = await fetch('/api/logs/stream', { headers: authHeaders(), signal: ac.signal });
        if (res.status === 401) {
          window.dispatchEvent(new CustomEvent('kenshio:unauthorized'));
          retry = false;
          return;
        }
        if (res.status === 403) {
          retry = false;
          return;
        }
        if (!res.ok || !res.body) return;
        retryMs = 1000;
        reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let dataLines: string[] = [];

        const flush = () => {
          if (dataLines.length > 0) {
            const raw = dataLines.join('\n');
            try {
              const entry = JSON.parse(raw) as LogEntry;
              if (entry && typeof entry.message === 'string') {
                setLogs((prev) => {
                  const tail = prev.slice(-200);
                  if (tail.some((x) => x.ts === entry.ts && x.level === entry.level && x.message === entry.message)) {
                    return prev;
                  }
                  const next = prev.length >= 600 ? prev.slice(prev.length - 599) : prev;
                  return [...next, entry];
                });
              }
            } catch {
              /* 忽略畸形 SSE 数据 */
            }
          }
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
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
          }
        }
      } catch {
        retry = !ac.signal.aborted;
      } finally {
        if (reader) {
          try {
            await reader.cancel();
          } catch {}
          try {
            reader.releaseLock();
          } catch {}
        }
      }
      if (retry && !ac.signal.aborted) scheduleRetry();
    };

    const scheduleRetry = () => {
      const delay = retryMs;
      retryMs = Math.min(retryMs * 2, 30_000);
      logRetryTimerRef.current = window.setTimeout(() => {
        logRetryTimerRef.current = null;
        if (!ac.signal.aborted && logAbortRef.current === ac) void run();
      }, delay);
    };

    void run();
  }, []);

  React.useEffect(() => () => disconnectLogStream(), [disconnectLogStream]);

  return { logs, setLogs, connectLogStream, disconnectLogStream };
}
