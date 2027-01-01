import { parentPort } from 'node:worker_threads';
import { runLongMemoryEval } from '../eval/long-memory.ts';

// No query, runtime configuration, chat sample or database handle crosses the worker boundary.
if (!parentPort) throw new Error('An evaluation worker requires a parent');
parentPort.postMessage(await runLongMemoryEval());
