import { describe, expect, it, vi } from 'vitest';
import type { Context } from '../../src/contracts.ts';
import { CoreConfigActivationError } from '../../src/plugins/webui/plugin-utils.ts';
import { createOneBotLifecycle } from '../../src/plugins/adapter-lifecycle.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('adapter lifecycle disposal', () => {
  it('waits for in-progress startup and hot reload before stopping', async () => {
    const started = deferred<void>();
    const finishStart = deferred<void>();
    let disposed = 0;
    const fiber = {
      ctx: { fiber: { parent: { fiber: {} }, ctx: { root: { logger: { exporter: () => async () => {} } } } } },
      dispose: vi.fn(async () => { disposed += 1; }),
    } as unknown as Context['fiber'];
    const ctx = {
      plugin: vi.fn(() => {
        started.resolve();
        return finishStart.promise.then(() => fiber);
      }),
      onebotAdapter: { updateConfig: vi.fn() },
      fiber: { name: 'adapter-lifecycle' },
      root: { logger: { exporter: () => async () => {} } },
    } as unknown as Context;
    const lifecycle = createOneBotLifecycle(ctx);
    const start = lifecycle.start({ mode: 'reverse', reversePort: 1 });
    await started.promise;
    const stopping = lifecycle.stop();
    finishStart.resolve();
    await Promise.all([start, stopping]);
    expect(disposed).toBe(1);
    await expect(lifecycle.hotReload({ mode: 'reverse', reversePort: 2 })).rejects.toThrow(/stopped/);
  });

  it('waits for hot reload startup before disposing the resulting fiber', async () => {
    const started = deferred<void>();
    const finishMount = deferred<void>();
    let disposed = 0;
    const fibers = [0, 1].map(() => ({
      ctx: { fiber: { parent: { fiber: {} }, ctx: { root: { logger: { exporter: () => async () => {} } } } } },
      dispose: vi.fn(async () => { disposed += 1; }),
    } as unknown as Context['fiber']));
    let index = 0;
    const ctx = {
      plugin: vi.fn(() => {
        const current = fibers[index++];
        if (index === 2) {
          started.resolve();
          return finishMount.promise.then(() => current!);
        }
        return Promise.resolve(current!);
      }),
      onebotAdapter: { updateConfig: vi.fn() },
      fiber: { name: 'adapter-lifecycle' },
      root: { logger: { exporter: () => async () => {} } },
    } as unknown as Context;
    const lifecycle = createOneBotLifecycle(ctx);
    await lifecycle.start({ mode: 'reverse', reversePort: 1 });
    const reload = lifecycle.hotReload({ mode: 'reverse', reversePort: 2 });
    await started.promise;
    const stopping = lifecycle.stop();
    finishMount.resolve();
    await Promise.all([reload, stopping]);
    expect(disposed).toBe(2);
  });
});
