import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, Service } from '../src/contracts.ts';
import * as embedBuiltinPlugin from '../src/plugins/embed-builtin.ts';

/**
 * 卡死的 embedding worker 会让召回永久降级（单任务无超时）或内存无界增长（队列无上限）。
 * 这里用一个「永不回包」的临时 worker 复现两种失控场景。
 */
const HANG_WORKER = `
import { parentPort } from 'node:worker_threads';
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', () => { /* 故意不回复，模拟模型加载/推理卡死 */ });
`;

const NO_READY_WORKER = `
import { parentPort } from 'node:worker_threads';
parentPort.on('message', () => { /* 故意不发送 ready，模拟冷启动卡死 */ });
`;

const SLOW_READY_WORKER = `
import { parentPort } from 'node:worker_threads';
await new Promise((resolve) => setTimeout(resolve, 120));
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (msg) => {
  parentPort.postMessage({ id: msg.id, ok: true, vectors: [new Float32Array([1, 0])] });
});
`;

describe('embed-builtin worker resilience (timeout + queue cap)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setupWithWorker(workerSource: string, opts?: {
    embedJobTimeoutMs?: number;
    modelInitTimeoutMs?: number;
    maxPendingJobs?: number;
  }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-embed-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const workerPath = path.join(dir, 'hang-worker.mjs');
    fs.writeFileSync(workerPath, workerSource, 'utf8');

    const ctx = new Context();
    let registered: { embed: (t: string[], k: 'query' | 'document', s?: AbortSignal) => Promise<Float32Array[]> } | undefined;
    class MockLlm extends Service {
      constructor(inner: Context) {
        super(inner, 'llm');
      }
      registerBuiltinEmbedder(provider: any) {
        registered = provider;
        return () => {
          registered = undefined;
        };
      }
    }
    await ctx.plugin(MockLlm);
    await ctx.plugin(embedBuiltinPlugin, {
      dataDir: dir,
      workerPath,
      embedJobTimeoutMs: opts?.embedJobTimeoutMs,
      modelInitTimeoutMs: opts?.modelInitTimeoutMs,
      maxPendingJobs: opts?.maxPendingJobs,
    });
    const dispose = () => ctx.root.fiber.dispose();
    cleanups.push(() => ctx.root.fiber.dispose());
    // apply 可能在 injection 解析后才执行，用延迟取值避免拿到 undefined
    const embed = (texts: string[], kind: 'query' | 'document', signal?: AbortSignal) => {
      if (!registered) throw new Error('builtin embedder not registered yet');
      return registered.embed(texts, kind, signal);
    };
    return { embed, dispose };
  }

  it('rejects a stalled embedding job on timeout and recovers for later calls', async () => {
    const { embed } = await setupWithWorker(HANG_WORKER, { embedJobTimeoutMs: 120 });

    const startedAt = Date.now();
    await expect(embed(['hello'], 'query')).rejects.toThrow(/超时/);
    expect(Date.now() - startedAt).toBeLessThan(3000);

    // worker 已被重置：旧 worker 的延迟 exit 不能污染新任务，新调用应各自超时而非串扰
    await expect(embed(['again'], 'query')).rejects.toThrow(/超时/);
  }, 15_000);

  it('caps the pending queue so a stalled worker cannot grow memory without bound', async () => {
    const { embed, dispose } = await setupWithWorker(HANG_WORKER, { embedJobTimeoutMs: 0, maxPendingJobs: 2 });

    const first = embed(['a'], 'query').catch((err: Error) => err.message);
    const second = embed(['b'], 'query').catch((err: Error) => err.message);
    // 第三个必须被队列上限立即拒绝，而不是无限堆积
    await expect(embed(['c'], 'query')).rejects.toThrow(/队列已满/);

    // 卸载插件会让仍在排队的任务被拒绝，验证前两个确实是被挂住而非失败
    await dispose();
    const settled = await Promise.all([first, second]);
    expect(settled.every((msg) => typeof msg === 'string')).toBe(true);
  }, 15_000);

  it('uses a separate model-init timeout instead of killing a cold download at the job timeout', async () => {
    const { embed } = await setupWithWorker(NO_READY_WORKER, {
      modelInitTimeoutMs: 80,
      embedJobTimeoutMs: 20,
    });

    await expect(embed(['cold-start'], 'query')).rejects.toThrow(/模型初始化超时/);
  }, 15_000);

  it('starts the per-job timeout only after the worker reports ready', async () => {
    const { embed } = await setupWithWorker(SLOW_READY_WORKER, {
      modelInitTimeoutMs: 1_000,
      embedJobTimeoutMs: 40,
    });

    const vectors = await embed(['slow-model-init'], 'query');
    expect(vectors).toHaveLength(1);
  }, 15_000);
});
