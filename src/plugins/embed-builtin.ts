import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { Context, type EmbedProfile, type PluginConfigSchema } from '../contracts.ts';
import type { LlmRouterService } from './llm-router.ts';

function l2Normalize(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (norm === 0) return vec;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

export function readSystemHfMirror(dataDir: string): string | undefined {
  try {
    const file = path.join(dataDir, 'system.json');
    if (!fs.existsSync(file)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { hfMirror?: unknown };
    if (typeof parsed.hfMirror === 'string' && parsed.hfMirror.trim()) {
      return parsed.hfMirror.trim();
    }
  } catch {
    // ignore unreadable or malformed system.json
  }
  return undefined;
}

export const name = 'embed-builtin';
export const inject: string[] = ['llm'];

export const schema: PluginConfigSchema = {
  title: '内置本地 Embedding（bge-m3）',
  fields: {
    modelId: {
      type: 'string',
      label: 'HuggingFace 模型 ID',
      default: 'Xenova/bge-m3',
      requiresRestart: true,
    },
    localModelDir: {
      type: 'string',
      label: '本地预置模型目录（留空按需下载至 data/models/）',
      default: '',
      requiresRestart: true,
    },
  },
};

export const BUILTIN_BGE_M3_PROFILE: EmbedProfile = {
  id: 'builtin-bge-m3',
  modality: 'text',
  dim: 1024,
  mrl: false,
  hotDim: 1024,
  coldDim: 1024,
  coldType: 'int8',
  queryPrefix: '',
  docPrefix: '',
  maxTokens: 8192,
};

export const ENDPOINT_EMBEDDINGGEMMA_PROFILE: EmbedProfile = {
  id: 'endpoint-embeddinggemma',
  modality: 'text',
  dim: 768,
  mrl: true,
  hotDim: 512,
  coldDim: 256,
  coldType: 'float',
  queryPrefix: 'task: search result | query: ',
  docPrefix: 'title: none | text: ',
  maxTokens: 2048,
};

export interface EmbedBuiltinConfig {
  dataDir?: string;
  modelId?: string;
  localModelDir?: string;
  hfMirror?: string;
  profile?: EmbedProfile;
  /** Optional deterministic/custom embedder hook for unit tests without downloading ONNX weights */
  customEmbedFn?: (texts: string[], signal?: AbortSignal) => Promise<Float32Array[]>;
  /** 单次 embedding 任务超时（毫秒，0 关闭）。超时会重启 worker，避免召回被永久卡死。 */
  embedJobTimeoutMs?: number;
  /** 模型加载/首次下载超时（毫秒，0 关闭）。该阶段不受单次推理超时约束。 */
  modelInitTimeoutMs?: number;
  /** 并发待处理任务上限，超过后直接快速失败以免内存无界增长。 */
  maxPendingJobs?: number;
  /** 覆盖 worker 脚本路径（测试注入 / 自定义构建），默认内置 embed-worker.ts。 */
  workerPath?: string;
}

interface PendingJob {
  resolve: (vecs: Float32Array[]) => void;
  reject: (err: Error) => void;
}

export function apply(ctx: Context, config: EmbedBuiltinConfig = {}): void {
  const llm = ctx.llm as LlmRouterService;
  if (typeof llm.registerBuiltinEmbedder !== 'function') return;

  const profile: EmbedProfile = config.profile ?? { ...BUILTIN_BGE_M3_PROFILE };
  const dataDir = config.dataDir ?? path.resolve('data');
  const modelId = config.modelId?.trim() || 'Xenova/bge-m3';
  const localModelDir =
    config.localModelDir?.trim() || process.env.KENSHIO_BGE_M3_DIR?.trim() || undefined;
  const workerPath = config.workerPath?.trim()
    ? path.resolve(config.workerPath)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../workers/embed-worker.ts');

  let worker: Worker | undefined;
  let seq = 1;
  const pending = new Map<number, PendingJob>();
  const maxPendingJobs = Math.max(1, Math.floor(config.maxPendingJobs ?? 256));
  const embedJobTimeoutMs = Math.max(0, Math.floor(config.embedJobTimeoutMs ?? 60_000));
  const modelInitTimeoutMs = Math.max(0, Math.floor(config.modelInitTimeoutMs ?? 600_000));
  let workerReady = false;
  let initTimer: ReturnType<typeof setTimeout> | undefined;
  let readyWaiters: Array<{
    resolve: (worker: Worker) => void;
    reject: (error: Error) => void;
  }> = [];

  const clearInitTimer = (): void => {
    if (initTimer) clearTimeout(initTimer);
    initTimer = undefined;
  };

  const rejectReadyWaiters = (error: Error): void => {
    const waiters = readyWaiters;
    readyWaiters = [];
    for (const waiter of waiters) waiter.reject(error);
  };

  /** 卡死/崩溃后丢弃当前 worker，让下一次调用重新创建（重新加载模型）。 */
  const resetWorker = (reason: string): void => {
    const current = worker;
    worker = undefined;
    workerReady = false;
    clearInitTimer();
    if (!current) return;
    console.warn(`[embed-builtin] 重启 embedding worker: ${reason}`);
    try {
      void current.terminate();
    } catch {
      // ignore
    }
    const err = new Error(`Embedding worker 已重启 (${reason})`);
    rejectReadyWaiters(err);
    if (pending.size > 0) {
      for (const [id, job] of pending.entries()) {
        pending.delete(id);
        job.reject(err);
      }
    }
  };

  const ensureWorker = (): Worker => {
    if (worker) return worker;
    workerReady = false;
    const hfMirror = config.hfMirror?.trim() || readSystemHfMirror(dataDir);
    const w = new Worker(workerPath, {
      workerData: {
        modelId,
        cacheDir: path.join(dataDir, 'models'),
        hfMirror,
        localModelDir,
      },
    });
    w.on('message', (msg: {
      type?: 'ready' | 'init-error';
      id?: number;
      ok?: boolean;
      vectors?: Float32Array[];
      error?: string;
    }) => {
      if (worker !== w) return;
      if (msg.type === 'ready') {
        workerReady = true;
        clearInitTimer();
        const waiters = readyWaiters;
        readyWaiters = [];
        for (const waiter of waiters) waiter.resolve(w);
        return;
      }
      if (msg.type === 'init-error') {
        resetWorker(`模型初始化失败: ${msg.error ?? 'unknown error'}`);
        return;
      }
      if (typeof msg.id !== 'number') return;
      const job = pending.get(msg.id);
      if (!job) return;
      pending.delete(msg.id);
      if (msg.ok && Array.isArray(msg.vectors)) {
        job.resolve(msg.vectors.map((v) => l2Normalize(new Float32Array(v))));
      } else {
        job.reject(new Error(msg.error || 'Builtin embed worker failed'));
      }
    });
    // 只处理"当前 active worker"的事件：超时重启后旧 worker 的延迟 exit/error
    // 不能波及新 worker 上已经排队的任务。
    w.on('error', (err: unknown) => {
      if (worker !== w) return;
      // @types/node ≥26 里 worker 'error' 事件的参数是 unknown，统一包成 Error
      const error = err instanceof Error ? err : new Error(String(err));
      worker = undefined;
      workerReady = false;
      clearInitTimer();
      rejectReadyWaiters(error);
      for (const [id, job] of pending.entries()) {
        pending.delete(id);
        job.reject(error);
      }
    });
    w.on('exit', (code) => {
      if (worker !== w) return;
      worker = undefined;
      workerReady = false;
      clearInitTimer();
      if (pending.size > 0) {
        const err = new Error(`Embed worker exited with code ${code}`);
        rejectReadyWaiters(err);
        for (const [id, job] of pending.entries()) {
          pending.delete(id);
          job.reject(err);
        }
      } else {
        rejectReadyWaiters(new Error(`Embed worker exited with code ${code}`));
      }
    });
    if (modelInitTimeoutMs > 0) {
      initTimer = setTimeout(() => {
        if (worker !== w) return;
        resetWorker(`模型初始化超时 (${modelInitTimeoutMs}ms)`);
      }, modelInitTimeoutMs);
    }
    worker = w;
    return w;
  };

  const whenWorkerReady = (): Promise<Worker> => {
    const w = ensureWorker();
    if (workerReady) return Promise.resolve(w);
    return new Promise<Worker>((resolve, reject) => {
      readyWaiters.push({ resolve, reject });
    });
  };

  const embedViaWorker = (texts: string[], signal?: AbortSignal): Promise<Float32Array[]> => {
    if (config.customEmbedFn) {
      return config.customEmbedFn(texts, signal).then((vecs) => vecs.map((v) => l2Normalize(v)));
    }
    return new Promise<Float32Array[]>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('Aborted'));
        return;
      }
      // 背压：worker 卡死时不能让 pending 无限增长，否则召回会持续堆积内存直到 OOM
      if (pending.size >= maxPendingJobs) {
        reject(new Error(`Embedding 队列已满 (${pending.size}/${maxPendingJobs})，请稍后重试`));
        return;
      }
      const id = seq++;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
        if (timer) clearTimeout(timer);
      };
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const onAbort = () => fail(signal?.reason ?? new Error('Aborted'));

      signal?.addEventListener('abort', onAbort, { once: true });

      pending.set(id, {
        resolve: (vecs) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(vecs);
        },
        reject: (err) => fail(err),
      });

      void whenWorkerReady().then((w) => {
        if (settled) return;
        if (embedJobTimeoutMs > 0) {
          timer = setTimeout(() => {
            // 单次推理超时：worker 可能永久卡住，直接重启它。
            fail(new Error(`Embedding 任务超时 (${embedJobTimeoutMs}ms)`));
            resetWorker('timeout');
          }, embedJobTimeoutMs);
        }
        w.postMessage({ id, texts });
      }).catch(fail);
    });
  };

  const disposeProvider = llm.registerBuiltinEmbedder({
    profile,
    embed: (texts, _kind, signal) => embedViaWorker(texts, signal),
  });

  ctx.effect(() => () => {
    disposeProvider();
    clearInitTimer();
    rejectReadyWaiters(new Error('embed-builtin disposed'));
    for (const [id, job] of pending.entries()) {
      job.reject(new Error('embed-builtin disposed'));
      pending.delete(id);
    }
    if (worker) {
      void worker.terminate();
      worker = undefined;
    }
  });
}
