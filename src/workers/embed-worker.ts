import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

interface WorkerInitData {
  modelId: string;
  cacheDir?: string;
  hfMirror?: string;
  localModelDir?: string;
}

interface WorkerRequest {
  id: number;
  texts: string[];
}

interface WorkerReadyMessage {
  type: 'ready';
}

interface WorkerInitErrorMessage {
  type: 'init-error';
  error: string;
}

type FeatureExtractor = (
  inputs: string[],
  options: { pooling: string; normalize: boolean },
) => Promise<{ data: Float32Array; dims: number[] }>;

const init = (workerData ?? {}) as WorkerInitData;
let extractorPromise: Promise<FeatureExtractor> | undefined;

function l2NormalizeSlice(src: Float32Array, offset: number, dim: number): Float32Array {
  let normSq = 0;
  for (let i = 0; i < dim; i++) {
    const v = src[offset + i];
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  const out = new Float32Array(dim);
  if (norm === 0) return out;
  for (let i = 0; i < dim; i++) {
    out[i] = src[offset + i] / norm;
  }
  return out;
}

async function getExtractor(): Promise<FeatureExtractor> {
  if (!extractorPromise) {
    extractorPromise = (async () => {
      // Dynamic import so @huggingface/transformers remains optional until builtin bge-m3 is invoked
      const modName = '@huggingface/transformers';
      const transformers = (await import(modName)) as {
        env?: Record<string, unknown>;
        pipeline: (
          task: string,
          model: string,
          opts?: Record<string, unknown>,
        ) => Promise<FeatureExtractor>;
      };

      if (transformers.env) {
        if (init.cacheDir) transformers.env.cacheDir = init.cacheDir;
        if (init.hfMirror) transformers.env.remoteHost = init.hfMirror;
      }

      const useLocal = Boolean(init.localModelDir && fs.existsSync(init.localModelDir));
      const modelRef = useLocal ? init.localModelDir! : init.modelId;
      return transformers.pipeline('feature-extraction', modelRef, {
        dtype: 'q8',
        local_files_only: useLocal,
      });
    })().catch((err) => {
      extractorPromise = undefined;
      throw err;
    });
  }
  return extractorPromise;
}

if (parentPort) {
  const port = parentPort;
  let inferenceQueue = Promise.resolve();

  void getExtractor()
    .then(() => port.postMessage({ type: 'ready' } satisfies WorkerReadyMessage))
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      port.postMessage({ type: 'init-error', error: message } satisfies WorkerInitErrorMessage);
    });

  port.on('message', (msg: WorkerRequest) => {
    inferenceQueue = inferenceQueue.then(async () => {
      try {
        const extractor = await getExtractor();
        const output = await extractor(msg.texts, { pooling: 'cls', normalize: true });
        const dim = output.dims[output.dims.length - 1] ?? 1024;
        const vectors: Float32Array[] = [];
        for (let i = 0; i < msg.texts.length; i++) {
          vectors.push(l2NormalizeSlice(output.data, i * dim, dim));
        }
        port.postMessage({ id: msg.id, ok: true, vectors });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        port.postMessage({ id: msg.id, ok: false, error: message });
      }
    });
  });
}
