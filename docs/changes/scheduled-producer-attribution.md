# Scheduled producer attribution change review

## Change summary

- **Change:** Scheduled producers may provide explicit `callerId` metadata for model-usage attribution.
- **Trigger:** A trusted synthetic event marked `skipMemory`, with owner role and without `humanInput`, enters the scheduled-pulse path.
- **Subsystems:** [Runtime turns](../subsystems/runtime-turns.md), [Token usage](../subsystems/observability-usage.md), [LLM router](../subsystems/llm-router.md).

## Observable behavior

| Case | Before | After |
| :--- | :--- | :--- |
| Scheduled cron agent call | Turn runner attributed owner scheduled impulses to `ext-cron`. | Cron supplies `callerId: ext-cron`, and the runner forwards that attribution to model usage and the turn trace. |
| Other scheduled producer | Owner scheduled impulses were attributed to `ext-cron`. | Producer may supply its own attribution. Without it, attribution is `chat`. |
| Session named `cron` | Router inferred `ext-cron` from the session name. | Router uses explicit `callerId`, or normal task-based defaults. |

Authorization remains based on the existing scheduled-event predicate and cron permission rechecks. `callerId` is observability metadata only.

## Interfaces and state

- **Interface:** Added optional `UnifiedMessageEvent.callerId` for producer attribution.
- **Persistence:** No persistent-state change.
- **Compatibility:** No session-name-based cron inference remains.
- **Failure, cancellation, retry:** Unchanged.

## Implementation basis

- Cron builds synthetic scheduled events in `plugins/ext-cron/index.ts` and provides its producer id.
- Turn Runner uses explicit attribution only after recognizing the scheduled path, then passes it to `LlmService.chat` and the trace.
- LLM router no longer infers cron from `sessionId`.

## Verification evidence

- **Regression tests:** `npx vitest run tests/plugins/ext-cron.test.ts tests/engine/gates-wiring.test.ts tests/llm-router.test.ts` passed, 70 tests.
- **Lint:** Focused ESLint completed with zero errors and two existing unused-import warnings in `src/contracts.ts` and `src/engine/turn-runner.ts`.
- **Type/build/check:** `npx tsc --noEmit` passes. The final `npm run check` passes all 2152 tests, the 80-scenario eval baseline, 169/169 structural coverage, lint budget, plugin contract, API wiring, dead-wiring checks and UI build.
- **Runtime qualification:** Adapter lifecycle ownership and default-profile startup/shutdown are covered by hot-reload, cold-start and Profile integration tests.

## Review conclusion

- **Call path verified:** Cron event construction → ingress → Turn Runner scheduled classification → chat request caller attribution → LLM usage reporting.
- **Declaration matches implementation:** Yes.
- **Remaining issues:** Production model, platform and online latency behavior still require deployment verification.
