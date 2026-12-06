# Chat configuration Profile change review

## Change summary

- **Change:** The `chat-config` Cordis plugin is mounted from the default Runtime Profile.
- **Trigger:** Kernel startup mounts its configured Runtime Profile.
- **Subsystems:** [Profile assembly](../subsystems/profiles.md), [turn orchestration](../subsystems/runtime-turns.md).

## Observable behavior

| Case | Before | After |
| :--- | :--- | :--- |
| Default startup | Kernel directly mounted `chat-config` after user extensions. | Default Runtime Profile mounts it after WebUI and the other runtime providers, before user extensions. |
| Profile omits plugin | Not configurable through Runtime Profile. | Config tools are absent, the plugin fiber is absent, and Studio lists the core plugin as disabled. |

Existing tool names, arguments, approval flow, and defaults are unchanged.

## Interfaces and state

- **Interface:** `RuntimeProfileOptions.chatConfig` carries the existing plugin options.
- **Persistence:** No persistent-state change.
- **Compatibility:** Existing default behavior is retained. Runtime profiles that omit this optional entry now intentionally omit both chat config tools.
- **Failure, cancellation, retry:** Plugin registration uses its owning Cordis fiber and is removed on disposal.

## Implementation basis

- Kernel builds plugin metadata from the selected profile and mounts the profile after WebUI.
- Runtime Profile declarations own `chat-config` and its existing defaults.
- Removing the Profile entry marks the retained core plugin metadata disabled.

## Verification evidence

- **Regression tests:** `npx vitest run tests/runtime-profile.test.ts tests/chat-config-approval.test.ts tests/architecture-v2.test.ts` passed, 22 tests.
- **Type/build/check:** `npm run check` passed, 2154 tests. The 80-scenario eval baseline, 169/169 structural coverage, plugin contract, API wiring, dead-wiring, lint budget and UI build passed. `npm run typecheck`, focused ESLint and `git diff --check` passed.
- **Unrun checks:** Production service and online latency verification remain deployment checks.

## Review conclusion

- **Call path verified:** Kernel → WebUI → Runtime Profile → chat-config fiber → Pipeline tool registry.
- **Declaration matches implementation:** Yes.
- **Follow-up:** Foundation Profile assembly is covered in the [Profile subsystem card](../subsystems/profiles.md).
