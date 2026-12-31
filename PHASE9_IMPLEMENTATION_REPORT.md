# Phase 9: reliability and speed of the tools

Built on `4a29571` in the existing checkout (branch `base78f`); nothing was reset, rebased or thrown away. No tool, no package and no setting was added. The audit is in [PHASE9_BASELINE_AUDIT.md](PHASE9_BASELINE_AUDIT.md), the first measurements in [PHASE9_PERFORMANCE_BASELINE.md](PHASE9_PERFORMANCE_BASELINE.md), the suites in [PHASE9_RELIABILITY_REPORT.md](PHASE9_RELIABILITY_REPORT.md).

**In short:** no fault that loses data was found. Eleven that give wrong results or leave Stop without effect were, and are fixed, each with a test that fails without the fix. What was slow was work done twice; that work is gone. **Qwen4: NOT RUN**, there is no way to your computer from here.

## 1. Numbers

|                                                                     |                |
| ------------------------------------------------------------------- | -------------: |
| Built-in tools                                                      |             82 |
| Looked at and called                                                |             82 |
| Verified by automatic checks                                        |             72 |
| Partly: need a language server or the web, tested against stand-ins |             10 |
| Not tested                                                          |              0 |
| Findings: P0 / P1 / P2 / P3                                         | 0 / 11 / 4 / 4 |
| Fixed / left on purpose                                             |         17 / 2 |

## 2. What was wrong, why, and what was done

|   # |     | Cause                                                                                        | Now                                                                                                                                                                          |
| --: | --- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|   1 | P1  | `find_tests` missed most tests. Nine places had their own pattern for "is a test"            | One rule for all of them (`core/util/testFile.ts`), sorted by how well a test fits, and it says how many more there are                                                      |
|   2 | P1  | `npx jest` without Jest in the project downloads it                                          | `npm_config_yes=false` for every run: npx may use what is there and install nothing. The model hears that it is not installed                                                |
|   3 | P1  | Stop only told the chat to ignore the result; most tools had no limit of time                | Each call has a signal that everything it starts can see (`core/tools/running.ts`), and the common limit of 2 minutes                                                        |
|   4 | P1  | Two calls for one page shared the stop signal of the first                                   | The load has its own; it ends when the last one leaves                                                                                                                       |
|   5 | P1  | Index and lists of folders were trusted for a time, not for a state                          | They follow the counter of changes that the evidence store uses. Time counts only as long as nothing is known to have changed                                                |
|   6 | P1  | One cache for "what is ignored in this folder", for walks that ignore different things       | One for each kind of walk                                                                                                                                                    |
|   7 | P1  | The message "nothing found" counted as a result                                              | The second way (words, names, imports) is used                                                                                                                               |
|   8 | P1  | A data file was remembered under its last name only                                          | Every name is known; another name copies the rows inside of the data store                                                                                                   |
|   9 | P1  | "Failing test" was not among the words that allow a run                                      | It is, also for builds and linters that fail                                                                                                                                 |
|  10 | P1  | Lists of files were cut at 20 in the function that checks paths                              | 60, and more are refused with a sentence                                                                                                                                     |
|  11 | P1  | Patterns like `\s*\n\s*` and `[\w-]*(…)` try every start                                     | Rewritten so that each character is looked at once, and names, paths and questions have a largest length. The slowest case of the probe went from 293 s to a refusal at once |
|  12 | P2  | Errors were passed on as they came                                                           | `core/tools/toolError.ts`: known system errors in words, our own mistakes named as such, no stacks, 2,000 characters                                                         |
|  13 | P2  | Routes and variables were taken from all files for each question                             | Kept with the facts of a file, gone when the file changes. Open files are read each time                                                                                     |
|  14 | P2  | A saved file threw away all lists of folders; ignore patterns were tried on every path again | A save leaves them alone unless the file is new or an ignore file; what a pattern said about a path is kept with the text of the patterns                                    |
|  15 | P2  | A profile stopped at 60 columns                                                              | It says how many are missing                                                                                                                                                 |
|  16 | P3  | "how … works" did not match                                                                  | It does                                                                                                                                                                      |
|  17 | P3  | Square of a row of backticks in the chat                                                     | Line by line                                                                                                                                                                 |
|  18 | P3  | Wait for diagnostics after an edit                                                           | Left: they tell the model about its mistake without a run                                                                                                                    |
|  19 | P3  | Overview of 200 tables                                                                       | Left: 0.25 s                                                                                                                                                                 |

While measuring, two more came up and were fixed: answers from the index had another order on each start, and the signal of finding 3 made code with very many small asynchronous steps slower in Node 22 (a CSV of 200,000 rows took 17% longer). Rows are now handed over in lists, and it is as fast as before.

## 3. Before and after

Six processes of each version, in turns. Median, with the range of the six in brackets; ms. "Correct" is the comparison of the answers (section 2 of the reliability report).

| Case                                  |      Median, before |         after | P95, before | after | Correctness                           |
| ------------------------------------- | ------------------: | ------------: | ----------: | ----: | ------------------------------------- |
| A feature from route to tests         |       665 (653–762) |    54 (52–61) |         811 |    81 | right, see there                      |
| Environment variables                 |       462 (446–499) | 6.9 (6.1–8.4) |         572 |    12 | right, see there                      |
| Environment variables, first time     |       440 (440–568) | 286 (259–333) |           – |     – | the same                              |
| First question after 6 seconds        |         94 (77–172) | 0.5 (0.4–0.6) |         809 |   0.7 | the same                              |
| First question after a file was saved |       737 (688–936) | 178 (172–261) |         972 |   360 | the same                              |
| A data file under a second name       | 1,354 (1,261–1,597) | 112 (110–161) |           – |     – | the same rows                         |
| Find tests                            |       3.5 (2.3–7.0) | 5.7 (4.7–9.7) |          11 |    14 | 15 of 80 → 80 of 80                   |
| Source no test reaches                |       3.2 (3.1–3.4) | 5.7 (5.5–7.8) |         5.3 |   8.5 | test files no longer listed as source |
| 8 files in one answer                 |       2.1 (1.9–2.4) | 2.8 (2.5–2.8) |         5.7 |   6.1 | the same                              |

Of 38 cases, five are faster (one of them cold and warm) and two are slower beyond the spread: source no test reaches by 2.5 ms, 8 files at once by 0.7 ms. The likely reason is the signal for Stop, which costs a little with every asynchronous step in Node 22. The other 31 are the same within the spread. All of them can be compared with `core/bench/tools/compare.mjs`.

Memory after all cases: heap 159 MB before and 160 MB after, resident 482 and 526 MB (it varies by 100 MB from run to run).

| Whole tasks                      | Before                    | After               |
| -------------------------------- | ------------------------- | ------------------- |
| A, authentication, warm, ms      | a needed call was refused | 465 (447–480)       |
| B, a feature, warm, ms           | 3,662 (3,532–4,006)       | 3,646 (3,540–3,725) |
| C, database and models, warm, ms | 492 (477–501)             | 513 (498–603)       |
| D, monthly sales, warm, ms       | 593 (582–612)             | 611 (595–623)       |
| E, research, warm, ms            | 422 (412–432)             | 434 (422–437)       |
| F, a failing test, warm, ms      | a needed call was refused | 1,358 (1,308–1,422) |
| G, a long task, warm, ms         | 8,546 (8,197–9,042)       | 8,474 (8,174–9,162) |

Requests, tool calls and tokens are the same in both versions, except where a call was refused before (A and F). The beginning of the prompt that a server can reuse is the same: 91 to 95% at 98,304 tokens of context, with no change before the end.

## 4. The question about "10 lookups were made"

You asked whether that message holds the model back. It was looked at again and is as it was. It stops a search only after ten lookups that came when there was enough to begin, and reading files stays possible. In the replays that write a test it did not keep a task from its end. A neighbour of it does, though: with 32,768 tokens the widest of the four recorded tasks is ended after three calls in a row that bring nothing new, because old results had to go and the stand-in looks for them again; with your 98,304 it finishes. Neither rule was loosened without a run of your model that shows it in the way; the performance report shows such refusals in the column "refused" and under "not-allowed".

## 5. Diagnostics

Settings → Help → **Performance report** opens a file: calls by kind and by tool with failures, refusals, stops, time-outs, median and P95; where the time of the last 20 requests went, from preparing the context to showing the answer; the index; how often something kept was used again; how long a stopped call went on; memory. It is made from counters that are there anyway, when you ask for it. It cannot contain prompts, answers, code, paths, queries or values, because none of them reaches it; two tests look for them.

## 6. Tests

| Suite        | Before (8.6)                                   | Now                                                  |
| ------------ | ---------------------------------------------- | ---------------------------------------------------- |
| core, vitest | 3,151 passed, 40 skipped                       | 3,742 passed, 40 skipped                             |
| core, jest   | 838 passed, 19 failed (cloud APIs, no network) | the same                                             |
| chat         | 809 passed, 53 skipped                         | 818 passed, 61 skipped (30 of these need your model) |
| extension    | 120 passed                                     | 121 passed                                           |
| Real VS Code | 177 checks                                     | the same 177, and 10 new                             |

Types of core, chat and extension are clean, and the package builds.

## 7. Real Qwen4 results

**Pending.** Nothing was run with another model in its place. The seven scenarios and Stop are ready, with your config as it is:

```bash
cd gui
LIVE=1 TRIALS=3 OUT=live.jsonl npx vitest run src/redux/thunks/agentTasks.live.test.ts
```

It prints the model, the context and one line for each run: correct or what was wrong, requests, calls, the same call again, failed or refused, seconds, of these model and tools, time to the first token, prompt tokens and those from the cache. The first run of each scenario is cold, the others warm. It was tried against a small server that plays the written steps, which shows that the test works and nothing about the model.

## 8. Limitations

- Without a report of the editor's watcher the index is trusted for 5 seconds, with one for 60 as long as nothing is reported. A folder that is left out in `files.watcherExclude` is seen after a minute at most.
- The index knows files as they were saved.
- A search in a folder that does not answer ends after a minute, everything else after two.
- Which words bring a tool or allow a test run is decided by English patterns.
- Six language tools and four web tools could only be tested against stand-ins.
- The speeds are from a small server without VS Code around them.

## 9. What would come next

1. Your live runs. If something is wrong there, it matters more than anything else on this list.
2. Remove the five experimental tools that do the same as others, once nobody has them in a config.
3. End the wait for diagnostics when the editor says that it has looked at the file again, instead of after a fixed time.
