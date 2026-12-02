export class TimeoutReason extends Error {
  readonly code: string;
  readonly timeoutMs: number;

  constructor(code: string, timeoutMs: number) {
    super(`${code} timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutReason';
    this.code = code;
    this.timeoutMs = timeoutMs;
  }
}

export function timeoutOf(signal: AbortSignal | undefined, code: string): TimeoutReason | undefined {
  return signal?.aborted && signal.reason instanceof TimeoutReason && signal.reason.code === code
    ? signal.reason : undefined;
}

/** Interrupt even non-cooperative promises, without retaining abort listeners. */
export function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): boolean => {
      if (settled) return false;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      return true;
    };
    const onAbort = (): void => { if (cleanup()) reject(signal.reason); };
    promise.then(
      (value) => { if (cleanup()) resolve(value); },
      (error: unknown) => { if (cleanup()) reject(error); },
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createDeadline(upstream: AbortSignal | undefined, timeoutMs: number, code: string) {
  const controller = new AbortController();
  const signal = upstream ? AbortSignal.any([upstream, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    signal.removeEventListener('abort', dispose);
  };
  if (!signal.aborted && timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(new TimeoutReason(code, timeoutMs)), timeoutMs);
    timer.unref();
    signal.addEventListener('abort', dispose, { once: true });
  }
  return { signal, dispose };
}

/** Only time outstanding reads; downstream frame processing has no idle deadline. */
export function createIdleWatchdog(upstream: AbortSignal | undefined, idleMs: number, code: string) {
  const controller = new AbortController();
  const signal = upstream ? AbortSignal.any([upstream, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting = 0;
  let disposed = false;
  const clear = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const pulse = (): void => {
    clear();
    if (disposed || signal.aborted || waiting === 0 || idleMs <= 0) return;
    timer = setTimeout(() => controller.abort(new TimeoutReason(code, idleMs)), idleMs);
    timer.unref();
  };
  const dispose = (): void => {
    disposed = true;
    clear();
    signal.removeEventListener('abort', dispose);
  };
  if (!signal.aborted) signal.addEventListener('abort', dispose, { once: true });
  else dispose();
  return {
    signal, pulse, dispose,
    async raceNext<T>(promise: Promise<T>): Promise<T> {
      waiting += 1;
      pulse();
      try { return await raceWithSignal(promise, signal); }
      finally {
        waiting -= 1;
        if (waiting === 0) clear();
      }
    },
  };
}
