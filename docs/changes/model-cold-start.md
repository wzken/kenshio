# Real-model startup smoke test

The smoke test starts a fresh Kenshio container with an empty ledger and uses the configured OpenAI-compatible providers. The 2026-12-07 run used `kenshio/bot:p5-d8629e74e3e1`, `custom/embeddinggemma-2` for recall, and `custom/opencode-go/deepseek-v4.1-flash` for chat. The providers stayed online throughout the test. Their model residency and cache state were unknown, so the first-request timings describe a fresh Kenshio process calling live providers.

## Observed timings

| Measurement | Time | Observation |
| --- | ---: | --- |
| First embedding HTTP request | 189 ms | Client fetch through response JSON parsing |
| First recall request | 213 ms | Embedding available with an empty ledger |
| Warm recall request | 144 ms | Seeded claim found through FTS and the hot vector index. Local lookup took 4.69 ms. |
| Recall with injected embedding delay | 1,212 ms | The 1,200 ms deadline aborted embedding. FTS still returned the seeded claim. |
| Next recall request | 161 ms | The same claim came back through FTS and the hot vector index. |
| First chat | 2,375 ms to first text | Router recorded 1,828 ms TTFT. |
| Warm chat | 2,304 ms to first text | Router recorded 1,801 ms TTFT. |

Live embedding HTTP samples ranged from 132 to 253 ms. WebChat first-text timing runs from the start of the send request to the first nonempty text delta over an already-open SSE stream. Router TTFT runs from the start of the upstream attempt to its first delta. These measurements come from one smoke run.

The final rebuilt image passed with the same providers. First embedding HTTP took 202 ms. First and warm recall took 227 ms and 143 ms. The injected deadline returned an FTS result in 1,211 ms. Vector recall recovered on the next request in 172 ms. WebChat emitted its first text at 2,530 ms on the first turn and 2,402 ms on the warm turn. The recall and chat timings come from separate probes. The deterministic Docker smoke covers the combined WebChat memory flow.

## Reproduce

Run on a Linux Docker host with Python 3.9 or later and permission to create containers and set file ownership to UID 1000. Use a local Kenshio image and the directory that contains the real `endpoints.json` and, when present, `model-catalog.json`.

```sh
python3 scripts/smoke/model-cold-start.py \
  kenshio/bot:p5-d8629e74e3e1 /path/to/kenshio/data --port 15346
```

The runner makes private copies of the model configuration in a temporary directory and binds the fresh instance to the host loopback address. It measures the first recall before seeding a synthetic claim, waits for that claim to enter the hot index, and checks warm recall, timeout fallback, recovery, and two WebChat turns. A Node preload in the test container times embedding HTTP calls and pauses the request carrying the synthetic delay marker until Kenshio's deadline aborts it. The runner prints JSON timing records and removes its container and temporary directory on exit.
