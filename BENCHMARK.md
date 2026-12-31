# Local benchmark procedure

This is how to measure whether a build of the extension is faster, on your machine, with your model. It contains no results: nothing here was measured on your hardware, and a number from another machine would say nothing about yours. Fill in the template at the end.

The goal is to separate three things that otherwise blur together:

| Part                                             | Where it shows                                                                                              | Changes with                                                 |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Model (prompt processing, generation)            | `modelMs`, `ttftMs`, `generateMs`, and the llama.cpp server log                                             | model, quantization, server flags, prompt size, prompt cache |
| Tools (file reads, search, edits, terminal, Git) | `toolWallMs` (clock time, parallel tools count once), `toolCumulativeMs` (all calls added up)               | repository, tool implementations                             |
| Extension and GUI                                | `extensionMs` (the rest of the wall-clock total), `betweenStepsMs`, `ipcWallMs`, `persistMs`, `uiBlockedMs` | the extension build                                          |

Only the last row is what a change to the extension can improve. The model row must come out the same in both builds, otherwise the runs are not comparable.

## 1. Fix everything that is not under test

Write these down once, in the results file, and do not change them between runs:

- The model file, quantization, `--ctx-size`, `--parallel`, `--flash-attn`, `--jinja`, `--cache-reuse` and every other server flag.
- The repository and its exact commit (`git rev-parse HEAD`), with a clean working tree. Prefer a copy of the repository used only for benchmarks, because the edit scenarios modify files; reset it before every run (`git restore . && git clean -fd` in that copy, by yourself, outside Continue).
- The Continue `config.yaml` (do not change the model entry between builds).
- The prompts below, filled in once and saved to a file; paste exactly the same text every time.
- Nothing else heavy on the machine (browser tabs, other models, indexing). Keep the power profile fixed.
- One window, no other chats open in it.

Build under test: record `git rev-parse HEAD` of the extension repository and the VSIX file name. Install one build at a time (`codium --install-extension build/continue-*.vsix`, then restart the editor). Compare the reference build (before) against the build under test (after) on the same day.

## 2. Cold and warm

- **Cold**: restart the llama.cpp server (empty prompt cache, model reloaded if your setup unloads it), then reload the editor window (`Developer: Reload Window`) so the extension starts fresh, then send the prompt.
- **Warm**: send the same prompt again in a new chat, without restarting anything. The server can now reuse the cached system prompt and tool definitions, which is where a stable tool list helps.

Do at least 5 cold and 5 warm runs per scenario and build; the spread between runs of a local model is large and single runs prove nothing.

## 3. Scenarios

Replace the `<...>` once with something real from the benchmark repository.

| #   | Scenario                 | Prompt (agent mode)                                                                                                     | Expected to use             | Correct when                                                                          |
| --- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------- |
| 1   | Simple question          | `Explain what <function> in @<file> does, in 5 sentences or fewer.`                                                     | no tools                    | the explanation matches the code                                                      |
| 2   | Single-file edit         | `In <file>, <small precise change, e.g. add a parameter and update the one caller in the same file>.`                   | read, edit                  | the edit applies, the file compiles, nothing else changed                             |
| 3   | Multi-file modification  | `<change that touches 3 to 5 files, e.g. add a field through entity, DTO, service and test>.`                           | read, search, several edits | all files changed consistently, the project compiles and its tests for that area pass |
| 4   | Repository investigation | `Where is <thing> validated, and which code paths reach it? Do not change anything.`                                    | search, read, outline       | the listed paths exist and are complete (check by hand once)                          |
| 5   | Multi-step tools         | `Run the tests of <module>, fix what fails and run them again.`                                                         | terminal, read, edit        | the tests pass at the end                                                             |
| 6   | History investigation    | `What changed in <directory> in the last two weeks, and who changed <file> most?` (deliberately without the word "git") | Git tools                   | the answer agrees with `git log` run by hand                                          |
| 7   | Report                   | `/report since <date two weeks ago>`                                                                                    | Git tools, no other tools   | the report lists the real commits, nothing invented                                   |

For scenarios 2, 3 and 5 accept every diff yourself, the same way every time, and note the time it took you separately: your decision time is not part of the numbers (the trace starts a new segment after you answer), but it must not change the number of steps the model takes.

## 4. Collecting the numbers

One run is one chat with one prompt. After the run finished:

1. Open the webview devtools (`Developer: Open Webview Developer Tools`, choose the Continue panel).
2. `copy(__continuePerf("csv"))` and paste the result into a file named `<build>-<scenario>-<cold|warm>.csv`. Paste the runs of one condition into the same file one after the other (repeated header lines are fine). The trace buffer holds the last 20 requests; copy after each run so none is lost.
3. Save the llama.cpp server log of that run. Its per-request lines (names vary by build, something like `prompt eval time = ... ms / N tokens` and `eval time = ... ms / N tokens`, plus the lines about reused cache or `n_past`) give the real prompt token counts and prompt-cache reuse, which the extension cannot see. `promptChars` in the CSV is only a character count of the final prompt.
4. Note whether the answer was correct (column "Correct when" above), and anything unusual (the model looped, a retry happened, you cancelled).

The columns map to what you want to record:

| You want               | CSV column                                                                                                                                                |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Latency (wall clock)   | `totalMs` (sum over the turn's rows; the time you spent deciding is `waitedForUserMs` and not included)                                                   |
| Model requests         | `llmRequests`                                                                                                                                             |
| Time to first token    | `ttftMs` (summed over the requests of the row; divide by `llmRequests` for the mean)                                                                      |
| Tool time              | `toolWallMs` (clock), `toolCumulativeMs` (sum of parallel work, not a share of the total)                                                                 |
| Context size           | `promptChars` here, tokens from the server log                                                                                                            |
| Extension overhead     | `extensionMs` (everything that is neither model nor tools), of which `betweenStepsMs` is the gap between a step finishing and the next request being sent |
| IPC                    | `ipcCalls`, `ipcWallMs`                                                                                                                                   |
| Edit application       | `applyMs`                                                                                                                                                 |
| Saving                 | `persistMs`                                                                                                                                               |
| Cancellations, retries | `cancellations`, `retries`                                                                                                                                |

## 5. Comparing builds

```bash
node scripts/perf-compare.mjs before-s3-cold.csv after-s3-cold.csv
```

prints the median over the turns of each file and the change relative to the first file. Compare cold with cold and warm with warm. Read it like this:

- `modelMs`, `ttftMs`, `generateMs`, `llmRequests` and `promptChars` should be about equal. If `llmRequests` or `promptChars` differ, the agent behaved differently (a different path was taken); compare only runs that took the same path, or say so.
- A change in `extensionMs`, `betweenStepsMs`, `ipcCalls` / `ipcWallMs`, `persistMs` is the effect of the extension build.
- A difference smaller than the spread between your own repeated runs is not a difference.
- `totalMs` is dominated by the model. A build can be clearly better in `extensionMs` and still show no difference in `totalMs`; that is the honest result, report both.

What the CSV cannot show: browser rendering (Markdown parsing, layout, paint). `uiBlockedMs` counts main-thread tasks longer than 50 ms and is the only proxy. For a closer look record a Performance profile in the webview devtools while a long answer streams, in both builds.

## 6. Results template

```
Machine / OS / GPU / RAM:
Model, quantization, ctx-size, server flags:
Repository, commit:
Build before (commit, VSIX):        Build after (commit, VSIX):

Scenario  Condition  Build   runs  totalMs   modelMs  ttftMs  toolWallMs  extensionMs  betweenSteps  ipcCalls  ipcWallMs  llmReq  promptTokens(server)  correct
1         cold       before  5     ...
1         cold       after   5     ...
...
```

Median of the runs, the min to max range next to it, and a one-line note for any run that took a different path. Do not average runs that behaved differently.

## 7. Rendering benchmark (real browser)

Measures the chat rendering path (reducer, React, Markdown pipeline, layout) while a recorded answer streams in, without a model. It runs the real `StepContainer`, the real Redux store and reducer and the real 50 ms `ChunkBatcher` in Chromium via Playwright. It does **not** run VS Code or Electron.

```bash
cd gui
npm install -D playwright-core          # once; or use any Playwright you already have
npx vite build -c vite.bench.config.ts  # writes gui/dist-bench (react-dom profiling build)
node bench/run.mjs --dist dist-bench --label mybuild --out bench-results/mybuild.json \
  --window 5 --chrome /usr/bin/google-chrome        # default matrix: 4 sizes x 7 types x 4 rates
node bench/run.mjs ... --replay 1 --rates 40         # whole stream once per (type, size) + HTML dumps
```

- `--dist` must be an absolute path or relative to `gui/`. `--sizes 2,10,40,100`, `--types ...`, `--rates 10,20,40,80`, `--paint 1` (also traces layout and paint; adds tracing overhead) and `--interval` (batch interval) narrow or change the matrix.
- The matrix streams the last `window x rate` tokens of a preloaded response of the given size, so it measures the steady-state cost of one update at that response size. The replay mode streams the whole response in seeded random chunks and also dumps the DOM before and after the message is marked finished.
- Per condition: Redux updates, React commits and component render time (Profiler), Markdown parses and cumulative parse time, long tasks (>50 ms), script/layout/style time (DevTools metrics), time to render the final message, DOM node count and scroll distance from the bottom.
- To compare two builds, build each one with this directory, run both with the same options on the same machine without anything else running, and compare the JSON files. Compare medians of several runs for anything you intend to quote.

# Autocomplete pipeline benchmark (Phase 4)

`core/autocomplete/bench/acBench.vitest.ts` drives the real `CompletionProvider` with a **fake model** (time to first token 120 ms, 15 ms per chunk) and an in-memory IDE, 150 ms debounce. It measures what the extension adds around the model, never how fast your model is. It is skipped unless `AC_BENCH=1`:

```bash
cd core
AC_BENCH=1 AC_BENCH_REPS=10 AC_BENCH_OUT=/tmp/ac.json npx vitest run autocomplete/bench/acBench.vitest.ts
# optional: AC_BENCH_TTFT, AC_BENCH_CHUNK, AC_BENCH_DEBOUNCE (ms)
```

To compare two builds, copy the bench file into a worktree of the other build and run it there with the same settings; alternate the runs, because a few percent of drift between runs is normal on a shared machine.

Scenarios: empty file, inside a function, 200 KB TypeScript file, imported types, nested functions, backspacing and moving between visited positions, rapid typing (12 keystrokes, 40 ms apart), a stale (cancelled) request, a slow model (TTFT 1.5 s), multiline, two concurrent requests, repeat/forced requests, and rich vs fast context profile. Requests that must reach the model carry unique text right after the cursor, inside the prompt window, so the cache cannot answer them (an earlier version put it at the end of the file, where the window cut it off, and measured cache hits on the large files).

## Measured: Phase 3 tree (`e24b370`) vs Phase 4 tree, 5 alternating runs each, 10 repetitions per run, medians

Synthetic model, so absolute numbers say nothing about llama.cpp. IDE calls per request were identical (5.3 / 7.3).

| Scenario                                                        | Phase 3                                     | Phase 4                                  | Note                                                                                                                                                                                                  |
| --------------------------------------------------------------- | ------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repeat of a cached request (debounce 150 ms)                    | 158 ms                                      | 1.2 ms                                   | cache is checked before debounce and context                                                                                                                                                          |
| Backspacing / moving between 8 visited positions, mean per step | 153 ms                                      | 0.9 ms                                   | 1 model request for 9 steps in both                                                                                                                                                                   |
| Manual trigger on a cached request                              | 4.5 ms, never reached the model             | 153 ms, reached the model                | intended: manual trigger asks the model again                                                                                                                                                         |
| Cancelled request: model request aborted                        | 0 of 3 (5 runs)                             | 3 of 3 (5 runs), 550 ms after the cancel | grace of `debounceDelay + 400` ms so typing-through can still reuse it                                                                                                                                |
| Cancel → provider returns                                       | 3.5 ms                                      | 6.6 ms                                   | small cost of the extra bookkeeping                                                                                                                                                                   |
| Empty file / inside function / nested functions, total p50      | 138.5 / 139.3 / 139.0 ms                    | 138.4 / 139.4 / 138.9 ms                 | unchanged (dominated by the fake model)                                                                                                                                                               |
| 200 KB file, total p50                                          | 218 ms                                      | 215 ms                                   | unchanged                                                                                                                                                                                             |
| 200 KB file, rich vs fast profile, total p50                    | rich 208 ms (fast ignored: 213 ms)          | rich 226 ms, **fast 148 ms**             | fast skips the parse: about 60 ms less here. Rich ran about 8 % slower than Phase 3 in this scenario but not in the one above; this is inside the run-to-run spread, a small cost cannot be ruled out |
| Rapid typing, 12 keystrokes                                     | 1 model request, 1 completion               | same                                     |                                                                                                                                                                                                       |
| Slow model (TTFT 1.5 s)                                         | 1625 ms                                     | 1626 ms                                  |                                                                                                                                                                                                       |
| Multiline                                                       | 258 ms                                      | 258 ms                                   |                                                                                                                                                                                                       |
| Two concurrent requests                                         | the second answers, the first is superseded | same                                     | by design: one generation slot                                                                                                                                                                        |

`contextTime` is not comparable between the two trees for large files: the syntax tree is now parsed inside the context step (and skipped by the fast profile), it used to be parsed before it.

Not measured here: real llama.cpp latency, VS Code's rendering of the suggestion, acceptance rate (needs real use; the inspector counts accepted and not-accepted-within-10-s completions), memory of the cache beyond its entry limit, and the real extension host.

## Measuring on your machine

Turn the inspector on (`Continue: Autocomplete Inspector`), work normally for a while, and open it again: counters and per-request reasons, with the stage timings (debounce, context, prompt, queue, time to first token, generation, post-processing) of the last requests. Compare with `contextProfile: fast` and with different `fimFormat` values using the same files.

# The tools without a model (Phase 9)

`core/bench/tools` calls the tools the way the chat does (check, then run), on a project you name and on a made-up database and CSV, and measures nothing else. One process is one cold run; what follows in it is warm. The two are never mixed.

```bash
cd core
node bench/tools/bench.mjs --large /path/to/a/clone --runs 5          # prints both tables
node bench/tools/bench.mjs --large /path/to/a/clone --runs 1 --keep before.jsonl
node bench/tools/compare.mjs before.jsonl after.jsonl                  # two versions
```

- The project has to be a clone of this repository (the cases name its files). `core/util/errors.ts` in it is changed and put back.
- For two versions, put `bench/tools` and `tools/reliability/world.ts` into a worktree of the other one, and run one process of each in turns, at least five times. `compare.mjs` marks a row only when the two ranges do not touch.
- "blocks for" is the longest time that nothing else could run in the process. In the editor all extensions share it.

# Whole tasks (Phase 9, scenarios A to G)

Explaining, a feature in several files, a database, numbers, research, a failing test, and a long task that is closed in between. Project, requests and what counts as right are the same in both files and are in `gui/src/util/test/agentScenarios.ts`; right is judged by the files, a hidden test, the calls and the answer.

```bash
cd gui
npx vitest run src/redux/thunks/agentTasks.test.ts                                   # written steps: that the extension does its part
BENCH=out.jsonl TRIALS=5 npx vitest run src/redux/thunks/agentTasks.test.ts          # with numbers, the first run of each cold
LIVE=1 TRIALS=3 OUT=live.jsonl npx vitest run src/redux/thunks/agentTasks.live.test.ts   # your model
```

The first two say nothing about a model.
