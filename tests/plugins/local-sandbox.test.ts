import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { Context } from '../../src/contracts.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalSandboxRequest, SandboxResponse } from '../../src/contracts.ts';
import * as localSandbox from '../../src/plugins/local-sandbox.ts';
import { createLocalSandbox } from '../../src/runtime/local-sandbox.ts';

vi.mock('../../src/runtime/local-sandbox.ts', () => ({ createLocalSandbox: vi.fn() }));

const dataDir = join(process.cwd(), 'test-data');
const response: SandboxResponse = {
  ok: true, exitCode: 0, timedOut: false, stdout: '', stderr: '', changedFiles: [],
};
const request = {
  scopeHash: 'a'.repeat(16), language: 'python', code: 'print("hello")', timeoutSec: 2,
} as const;

afterEach(() => vi.resetAllMocks());

describe('local sandbox plugin', () => {
  it('owns the service provision and forwards calls to the configured workspace', async () => {
    const execute = vi.fn(async (call: LocalSandboxRequest) => {
      call.signal.throwIfAborted();
      return response;
    });
    const available = vi.fn(async () => true);
    vi.mocked(createLocalSandbox).mockReturnValue({ execute, available });

    const ctx = new Context();
    const fiber = await ctx.plugin(localSandbox, { dataDir });
    const sandbox = ctx.get('localSandbox')!;
    try {
      expect(createLocalSandbox).toHaveBeenCalledWith(join(dataDir, 'workspaces'));
      expect([...fiber.provisions].map(({ name }) => name)).toContain('localSandbox');
      await expect(sandbox.available()).resolves.toBe(true);
      await expect(sandbox.execute({ ...request, signal: new AbortController().signal })).resolves.toBe(response);
      const cancelled = new Error('caller cancelled');
      await expect(sandbox.execute({ ...request, signal: AbortSignal.abort(cancelled) })).rejects.toBe(cancelled);
    } finally {
      await fiber.dispose();
    }

    expect(ctx.get('localSandbox')).toBeUndefined();
    await expect(sandbox.available()).resolves.toBe(false);
    await expect(sandbox.execute({ ...request, signal: new AbortController().signal })).rejects.toThrow('local sandbox unloaded');
    expect(available).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(2);
    await ctx.fiber.dispose();
  });

  it('aborts active execution and waits for both execution and the readiness probe to settle', async () => {
    const probe = Promise.withResolvers<boolean>();
    const runClosed = Promise.withResolvers<void>();
    const runAborted = Promise.withResolvers<void>();
    const available = vi.fn(() => probe.promise);
    const execute = vi.fn(async ({ signal }: LocalSandboxRequest) => {
      signal.addEventListener('abort', () => runAborted.resolve(), { once: true });
      await runClosed.promise;
      signal.throwIfAborted();
      return response;
    });
    vi.mocked(createLocalSandbox).mockReturnValue({ execute, available });

    const ctx = new Context();
    const fiber = await ctx.plugin(localSandbox, { dataDir });
    const sandbox = ctx.get('localSandbox')!;
    try {
      const checking = sandbox.available();
      const execution = expect(sandbox.execute({ ...request, signal: new AbortController().signal }))
        .rejects.toThrow('local sandbox unloaded');
      const disposed = vi.fn();
      const stopping = fiber.dispose().then(disposed);
      await runAborted.promise;
      await setImmediate();
      expect(disposed).not.toHaveBeenCalled();
      await expect(sandbox.available()).resolves.toBe(false);
      expect(available).toHaveBeenCalledTimes(1);

      runClosed.resolve();
      await execution;
      await setImmediate();
      expect(disposed).not.toHaveBeenCalled();
      probe.resolve(true);
      await expect(checking).resolves.toBe(false);
      await stopping;
      expect(ctx.get('localSandbox')).toBeUndefined();
    } finally {
      runClosed.resolve();
      probe.resolve(false);
      await ctx.fiber.dispose();
    }
  });
});
