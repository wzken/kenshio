import * as React from 'react';
import type { UpdateAction, UpdateStatus } from '../../../src/shared/update';
import { requestUpdateStatus, updateOptions } from './updates';
import type { ApiError } from './utils';

/** One reader for the entire authenticated console. Poll local state, never replay an action. */
export function useUpdates() {
  const [status, setStatus] = React.useState<UpdateStatus>();
  const [pending, setPending] = React.useState<UpdateAction['action']>();
  const [error, setError] = React.useState('');
  const [denied, setDenied] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  const request = React.useRef<{ controller: AbortController; writing: boolean } | undefined>(undefined);

  const run = React.useCallback(async (action?: UpdateAction) => {
    // A button can supersede an older read, but a poll cannot interrupt a write.
    if (request.current && (!action || request.current.writing)) return;
    request.current?.controller.abort();
    const controller = new AbortController();
    request.current = { controller, writing: Boolean(action) };
    const timeout = window.setTimeout(() => controller.abort(), action ? 90_000 : 15_000);
    if (action) setPending(action.action);
    try {
      const next = await requestUpdateStatus(action, controller.signal);
      if (request.current?.controller !== controller) return;
      setStatus(next);
      setError('');
    } catch (err) {
      if (request.current?.controller !== controller) return;
      const { status: code, data } = err as ApiError;
      if (code === 401 || code === 403) {
        setDenied(true);
        setStatus(undefined);
        setOpen(false);
        return;
      }
      const reason = data?.error;
      if (code === 429) {
        setError('检查过于频繁，请稍后再试。');
      } else if ((code === 400 || code === 409 || code === 503) && typeof reason === 'string' && /[\u4e00-\u9fff]/.test(reason) && reason.length < 180) {
        setError(`${reason} 请刷新状态后再试。`);
      } else {
        setError(action ? '暂时无法确认操作结果。请先刷新状态，不要重复提交。' : '暂时无法读取更新状态。正在尝试重新连接，也可以手动刷新。');
      }
    } finally {
      window.clearTimeout(timeout);
      if (request.current?.controller === controller) {
        request.current = undefined;
        setPending(undefined);
      }
    }
  }, []);

  React.useEffect(() => {
    void run();
    return () => {
      request.current?.controller.abort();
      request.current = undefined;
    };
  }, [run]);

  const options = status && updateOptions(status);
  const interval = options?.active ? 3000 : error || open ? 10_000 : 60_000;
  React.useEffect(() => {
    if (denied) return;
    const refresh = () => { if (!document.hidden) void run(); };
    document.addEventListener('visibilitychange', refresh);
    const timer = window.setInterval(refresh, interval);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [run, interval, denied]);

  return {
    status, pending, error, denied, open, run,
    remind: Boolean(!error && options?.remind),
    show: () => { setOpen(true); void run(); },
    close: () => setOpen(false),
  };
}
