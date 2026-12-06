import { join } from 'node:path';
import type { Context, LocalSandboxService } from '../contracts.ts';
import { createLocalSandbox } from '../runtime/local-sandbox.ts';

export const name = 'local-sandbox';
export const provide = 'localSandbox';

export interface LocalSandboxConfig {
  dataDir: string;
}

export function apply(ctx: Context, config: LocalSandboxConfig): void {
  const sandbox = createLocalSandbox(join(config.dataDir, 'workspaces'));
  const controller = new AbortController();
  const unloaded = new Error('local sandbox unloaded');
  const active = new Set<Promise<unknown>>();

  function track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => active.delete(tracked));
    active.add(tracked);
    return tracked;
  }

  const service: LocalSandboxService = {
    async available() {
      if (controller.signal.aborted) return false;
      const available = await track(sandbox.available());
      return available && !controller.signal.aborted;
    },
    unavailableReason: () => controller.signal.aborted ? unloaded.message : sandbox.unavailableReason?.(),
    async execute(request) {
      controller.signal.throwIfAborted();
      const signal = AbortSignal.any([request.signal, controller.signal]);
      return track(sandbox.execute({ ...request, signal }));
    },
  };

  ctx.provide(provide, service);
  ctx.effect(() => async () => {
    controller.abort(unloaded);
    await Promise.allSettled(active);
  });
}
