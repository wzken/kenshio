import type { ChatRequest } from '../../contracts.ts';

const BACKGROUND_WAIT_MS = 10_000;

interface BackgroundWaiter {
  ready: boolean;
  start(): void;
}

export function createChatPriorityGate() {
  let interactive = 0;
  let backgroundActive = false;
  const queued = new Set<BackgroundWaiter>();

  function admit(): void {
    if (backgroundActive) return;
    const next = [...queued].find((waiter) => interactive === 0 || waiter.ready);
    if (next) next.start();
  }

  return async function run<T>(request: Pick<ChatRequest, 'priority' | 'signal'>, task: () => Promise<T>): Promise<T> {
    const { priority, signal } = request;
    signal?.throwIfAborted();
    if (priority !== 'background') {
      interactive += 1;
      try {
        return await task();
      } finally {
        interactive -= 1;
        admit();
      }
    }

    return new Promise<T>((resolve, reject) => {
      function cleanup(): void {
        clearTimeout(timer);
        queued.delete(waiter);
        signal?.removeEventListener('abort', abort);
      }
      function abort(): void {
        cleanup();
        reject(signal?.reason);
        admit();
      }
      const waiter: BackgroundWaiter = {
        ready: false,
        start() {
          cleanup();
          backgroundActive = true;
          void execute();
        },
      };
      async function execute(): Promise<void> {
        try {
          signal?.throwIfAborted();
          resolve(await task());
        } catch (error) {
          reject(error);
        } finally {
          backgroundActive = false;
          admit();
        }
      }
      const timer = setTimeout(() => {
        waiter.ready = true;
        admit();
      }, BACKGROUND_WAIT_MS);
      timer.unref();
      signal?.addEventListener('abort', abort, { once: true });
      queued.add(waiter);
      admit();
    });

  };
}
