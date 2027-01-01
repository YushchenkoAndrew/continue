# Tests of the tools

Every built-in tool gets the same checks, by being in the registry: `core/tools/reliability`.

| File                 | What it checks                                                                                                                                                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contract.vitest.ts` | Schema, discovery, permission; an example of each tool runs, in a form the chat can show; one that only reads changes no file; a missing, wrong or unknown argument is said before anything runs; no secret, no internal error, no endless result for any wrong value |
| `calls.vitest.ts`    | Stop, limits of time, what goes wrong meanwhile (files, branches, network, no folder), many calls at once                                                                                                                                                             |
| `truth.vitest.ts`    | Answers about this repository against the TypeScript compiler, Git and plain loops. `TRUTH=1` prints precision and recall                                                                                                                                             |
| `fuzz.vitest.ts`     | Random patches, arguments, names, SQL and CSV with known right answers. `FUZZ=20` makes twenty times as many                                                                                                                                                          |

**A new tool:** add its name, definition, dispatch and implementation as before. Then the contract test fails until `EXAMPLES` in `world.ts` has a valid call of it; with that it gets all checks. `UPDATE_INVENTORY=1 npx vitest run tools/inventory` adds it to the list.

# Tests of a list of tasks

| File                                          | What it checks                                                                                                                                                    |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/util/taskItems.vitest.ts`               | Which messages are lists of tasks and which are not; ids, words, places, dependencies                                                                             |
| `core/util/taskPlan.vitest.ts`                | Order, one active task, blocking, circles, evidence, what the user says in between, storage                                                                       |
| `gui/src/redux/thunks/findings.test.ts`       | A review with six findings from the message to the report. Files, edits, test runs, restart and Stop are real, the model is written                               |
| `gui/src/redux/thunks/findings.bench.test.ts` | What it costs: `BENCH=out.jsonl SETS=3,6,10 CONTEXTS=32768,98304 npx vitest run src/redux/thunks/findings.bench.test.ts`                                          |
| `gui/src/redux/thunks/findings.live.test.ts`  | The same with the local model: `LIVE=1 npx vitest run src/redux/thunks/findings.live.test.ts`; 3, 6 and 10 findings, and a window that is closed after the second |

# PR #2 Testing Checklist — Strip Hub/Mission Control Code

## Critical

- [x] **Extension cold start** — Launch VS Code with the extension. No errors in Output panel ("Continue" channel) or Dev Tools console. _(Found and fixed `message.includes` crash in `webviewProtocol.ts` + removed dead proxy-server error handling block.)_
- [x] **Fresh install onboarding** — Delete/rename `~/.continue/config.yaml`, restart. Onboarding card shows "Configure your models" (no Hub sign-in). _(Removed "Credits" tab, fixed Ollama link padding, title font sizes, and "Google Gemini API API key" duplicate.)_
- [x] **Existing config loads** — With existing `config.yaml`, models/context providers/MCP servers all load.
- [x] **API key resolution from `.env`** — Models using secrets from `~/.continue/.env` or workspace `.env` authenticate and respond.
- [x] **Config reload** — Edit `config.yaml` while running, changes picked up without restart.

## High Priority

- [x] **Profile/assistant switching** — Assistant dropdown shows only local profiles. Switching works. _(Fixed missing profiles list in GUI by adding `profiles` to configUpdate message. Also fixed initial Redux state label and adjusted dropdown styling.)_
- [x] **Compilation** — `tsc --noEmit` passes for core, GUI, and VS Code extension.
- [x] **Test suite** — Vitest tests pass: `LocalPlatformClient` (8), `LocalProfileLoader` (2), `doLoadConfig` (2) — all 12 pass.
- [x] **No telemetry network calls** — Dev Tools Network tab shows no requests to `posthog.com` or `sentry.io`.
- [x] **Agent mode tools** — Start an agent conversation, all tools load correctly.

## Medium Priority

- [x] **MCP servers connect** — Configured MCP servers connect and tools appear.
- [x] **Local blocks in YAML** — Local model block files in `.continue/models/` auto-merge into config correctly.
- [x] **Background mode view** — N/A, component removed from UI routing. No way to navigate to it.
- [x] **Keyboard shortcut `Cmd+Shift+'`** — Toggles between configs without errors.
- [x] **Config settings page** — Settings page renders cleanly, no Account dropdown or Organizations tab. _(Removed GitHub issue/community links.)_

## Low Priority

- [x] **"Main Config" naming** — Fresh installs show "Main Config" as default profile name.
- [x] **IntelliJ startup** — Profiles load correctly after rebuilding core binary. _(Core binary must be rebuilt for IntelliJ to pick up changes.)_
