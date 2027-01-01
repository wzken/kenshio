import type { ChatRequest } from '../../contracts.ts';

const BACKGROUND_WAIT_MS = 10_000;
const MAX_BACKGROUND_QUEUE = 64;
const QUEUE_TTL_MS = 60_000;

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

    // Producers keep their own cursor. Never silently drop a queued write or
    // let a stalled provider retain an unbounded number of prompts.
    if (queued.size >= MAX_BACKGROUND_QUEUE) throw new Error('后台模型等待队列已满，本次未发出请求');
    return new Promise<T>((resolve, reject) => {
      function cleanup(): void {
        clearTimeout(timer);
        clearTimeout(expiry);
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
      const expiry = setTimeout(() => {
        cleanup();
        reject(new Error('后台模型排队超时，本次未发出请求'));
        admit();
      }, QUEUE_TTL_MS);
      expiry.unref();
      signal?.addEventListener('abort', abort, { once: true });
      queued.add(waiter);
      admit();
    });

  };
}
