# Phase 10: what was checked, and how

**Qwen4: NOT RUN.** There is no way to your computer or its llama.cpp from here. All runs below use written models. They show what the extension does; whether Qwen4 follows it well is open. The test for that is ready, see section 6.

## 1. All suites

| Suite                                                                  | Command                                                              | Result                                                                   |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Core                                                                   | `npx vitest run` in `core`                                           | 3,801 passed, 40 skipped, 1 todo                                         |
| Core, Jest                                                             | `NODE_OPTIONS=--experimental-vm-modules npx jest` in `core`          | 838 passed, 19 failed: `llm.test.ts` calls OpenAI and Mistral, as before |
| Chat                                                                   | `npx vitest run` in `gui`                                            | 843 passed, 69 skipped (34 need the local model)                         |
| Extension                                                              | `npx vitest run` in `extensions/vscode`                              | 121 passed                                                               |
| Types and builds                                                       | `tsc --noEmit` in all three, `vite build`, `esbuild`, `vsce package` | clean                                                                    |
| Real editor (code-server, packaged extension, written model over HTTP) | 20 earlier scenarios and the new one                                 | 187 and 16 checks passed                                                 |

One run of core before the end failed a test about stopping a data query (`datasets.vitest.ts`). It has nothing to do with this phase and passed in the four runs after that; it depends on the moment of the stop.

## 2. The specification, point by point

| Asked for                                                            | Test                                                                                                      |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Findings become separate tasks, ids and words are kept, criteria too | `taskItems`, `taskPlan`: the texts put together again are the message                                     |
| Dependencies are found, none is made up; severity and order          | `taskItems`: eight ways to say it, mentions, shared files. `taskPlan`: order                              |
| One active task; the next only after it has ended                    | `taskPlan`, `findings`: course of a whole run                                                             |
| Later tasks are not looked into early                                | `findings`: no file of a later finding before the one before it is closed; never two texts in one request |
| Calls for different tasks do not run together                        | `findings`: no answer changes two; a call behind a closing one waits                                      |
| Blocked: others go on, dependents wait, come back, no repeated tries | `taskPlan`: the graph of the specification. `findings`: the same with real files and tests                |
| Circles; failed ones do not hold anything up                         | `taskPlan`                                                                                                |
| Compaction, restart, interrupted edits                               | `findings`: new conversation after a restart, Stop while edits are applied (2), Stop during a test run    |
| What is done is not repeated; a change makes earlier evidence old    | `findings`, `taskPlan`                                                                                    |
| Approvals; destructive actions                                       | `findings`: a run waits for the user, a refusal is kept. The guards were not touched, their suites pass   |
| Not done without its criteria                                        | `taskPlan`: no change, edit not decided, no run, failed run                                               |
| New findings in between                                              | both                                                                                                      |

**Tried against the written tests:** several of these tests failed at first and showed real faults. The worst: edits that a Stop had cut off stayed "waits for the user" for ever, and that task could never be closed.

## 3. Six findings, from the message to the end

The message is the one of the specification: R1 and R6 word for word, R2 to R5 written to fit, R3 needing R1 and a date nobody has given, R5 needing R4. Files, edits, test runs and storage are real. What the chat shows:

```text
Plan: 6 tasks, one at a time
- R1 [Blocking] The shared savings getter changes widget totals and zeros the request Gantt
- R2 [Blocking] Currency conversion rounds the rate before it multiplies
- R3 [Blocking] The category dashboard adds up amounts of different currencies, after R1
- R4 [Blocking] The approval level compares amounts as text
- R5 [Blocking] The approver of the highest level is not notified, after R4
- R6 [Non-blocking] Finance fixtures ignore base-amount overrides when mirroring project amounts
Order: R1 → R2 → R3 → R4 → R5 → R6
```

What the record says happened (minutes and seconds of that run):

```text
11:32  R1 begins      reads the getter at line 599 and its test; then list, widget, Gantt
11:35  R1 done        2 passed · project.entity.ts, project-list.response.ts, project.entity.test.ts
11:35  R2 begins
11:36  R2 done        2 passed · rate.service.ts, rate.service.test.ts
11:36  R3 begins
11:36  R3 blocked     the reporting date is not written down. Needs: rateDate in config/finance.json
11:36  R4 begins
11:38  R4 done        2 passed · approval.service.ts, approval.service.test.ts
11:38  R5 begins      is told what R4 changed
11:40  R5 done        2 passed · approval-notice.ts, approval-notice.test.ts
11:40  R6 begins
11:42  R6 done        2 passed · finance.factory.ts, finance.factory.test.ts
       all tests once more together: passed
       report         R1, R2, R4, R5, R6 done; R3 blocked. The task is not complete
       ── the user writes the date into the config and says so ──
11:44  R3 begins      with the words of the user and the reason it was given up for
11:46  R3 done        2 passed · category-dashboard.ts, category-dashboard.test.ts
```

Afterwards tests that no model had seen found all six fixed. This is the end of the request for R5, which is all the model gets to know about the list:

```text
Plan of the request (3 of 6 done). One at a time: work only on the task under NOW.
- done: R1, R2, R4
- R3 blocked: the reporting date is not written down. Needs: rateDate in config/finance.json, from finance
- later: R6 [Non-blocking] Finance fixtures ignore base-amount overrides when mirroring project amounts
NOW R5 [Blocking] The approver of the highest level is not notified
In the words of the user:
R5. [Blocking] The approver of the highest level is not notified — src/v1/approval/approval-notice.ts:154
…
R4 (verified) changed src/v1/approval/approval.service.ts, …: … Keep that.
Next: Check in the code whether it is as the finding says, with the callers it is about. Then the smallest change for R5 and nothing else.
```

## 4. Before and after

The same two written models on `49e0afa` and on this version, three runs each in turn on an otherwise idle machine; medians. Token numbers are estimates of the text, the same for both. _Reader_ works on everything the request shows it; _Stepper_ makes a plan with six steps and follows it. In the sets with R3 all but that one can be fixed.

**At 98,304 tokens (your setting)**

|                    | requests | largest request | prompt tokens, all | not the same as before ¹ | opened before the first edit | most edits in one answer | test runs |          fixed |
| ------------------ | -------: | --------------: | -----------------: | -----------------------: | ---------------------------- | -----------------------: | --------: | -------------: |
| Reader, 3 findings |    6 → 9 | 27,295 → 19,819 |  148,300 → 144,112 |          27,851 → 34,368 | 3 findings → 1               |                    7 → 3 |     1 → 4 |     3 → 3 of 3 |
| Reader, 6          |   6 → 14 | 37,631 → 19,952 |  198,696 → 218,923 |          38,194 → 44,442 | 6 → 1                        |                   11 → 3 |     1 → 6 |     5 → 5 of 5 |
| Reader, 10         |   6 → 22 | 48,268 → 20,098 |  247,439 → 344,017 |          48,840 → 69,802 | 10 → 1                       |                   19 → 3 |    1 → 10 |     9 → 9 of 9 |
| Stepper, 6         |   8 → 15 | 28,941 → 19,944 |  208,474 → 237,442 |          31,191 → 45,802 | 3 → 1                        |                    3 → 3 |     2 → 6 | **2 → 5 of 5** |

**At 32,768 tokens**

|                    | requests | largest request | prompt tokens, all | not the same as before ¹ |          fixed |
| ------------------ | -------: | --------------: | -----------------: | -----------------------: | -------------: |
| Reader, 3 findings |    7 → 9 | 20,469 → 17,428 |  117,368 → 109,955 |          28,759 → 29,722 |     3 → 3 of 3 |
| Reader, 6          |   7 → 14 | 18,992 → 18,214 |  116,143 → 172,410 |          33,952 → 40,287 |     5 → 5 of 5 |
| Reader, 10         |   7 → 22 | 22,354 → 20,106 |  136,921 → 305,784 |          38,607 → 59,362 |     9 → 9 of 9 |
| Stepper, 6         |  10 → 15 | 22,513 → 18,219 |  196,452 → 188,728 |          25,315 → 41,625 | **2 → 5 of 5** |

¹ Text of a request that was not at the beginning of the one before: the least the server has to process.

What this says, also where it is not in favour of the change:

- **The largest request no longer grows with the list**: about 20,000 tokens for three findings and for ten. Of these about 14,000 are the instructions and the tools. Before, it grew to 48,000.
- **It takes more requests, and more prompt tokens in all from six findings on.** That is the price of small steps. Most of the additional tokens are the unchanged beginning, which the server keeps. New text is 16 to 47% more at 98,304.
- **More test runs**, because each finding is verified on its own and all of them once more at the end.
- **The Reader makes no mistakes.** That is the best case for doing everything at once: eleven edits, all right, one run. With one wrong edit among them the run over all of them fails, and which one it was has to be found out. This was not measured, because a written model would have to be given its mistakes by us.
- **The Stepper shows what was broken**: one blocked finding ended the work, with three untouched that did not need it.
- **Planning** takes no request to the model.
- Files read: 11 → 16 at six findings. The five more are the tests of the files, which the extension reads with them. No call was made twice in either version.
- **Time**: the extension and the tools take 12.2 s instead of 5.5 s for six findings, nearly all of it the five more test runs (0.8 to 1.3 s each). The time of a model cannot be told from this.

Command, in `gui`: `BENCH=out.jsonl SETS=3,6,10 CONTEXTS=32768,98304 VERSION=… npx vitest run src/redux/thunks/findings.bench.test.ts`

## 5. In the editor

`p10` in the test editor, with a packaged extension: the plan before the first answer, only R1 in the request, "done" without a run refused, a run that waits for the user, R2 blocked with its reason, R4 waiting for it, R3 done but not verified, "not all done", a task opened to its words, changes and runs. Then the window is closed; a new conversation goes on with R2 and the answer, and nothing is done twice. Looked at in screenshots: this is how it was seen that the older panel "Agent task — Completed" stood above "Not all done". It is not shown next to a list any more.

VSCodium itself, NixOS, Windows and macOS were not available.

## 6. For you: Qwen4

```bash
cd ~/HardDisk/Program/continue/gui
LIVE=1 npx vitest run src/redux/thunks/findings.live.test.ts                    # all
LIVE=1 npx vitest run src/redux/thunks/findings.live.test.ts -t "6 findings"    # only that
LIVE=1 OUT=/tmp/qwen4.jsonl TRIALS=3 npx vitest run src/redux/thunks/findings.live.test.ts
```

Three, six and ten findings, the date for R3 given afterwards, and a window closed after the second finding. It uses the Qwen4 entry of your config as it is, changes nothing there or on the server, works in a temporary project and refuses any other model. The table at the end has, for each run, what is fixed (by tests the model does not see), the state of each finding, which ones were opened before the first edit, whether one answer changed two of them, requests, tokens, cache and minutes. The test itself was tried here with a stand-in server that speaks the same protocol; its numbers say nothing about Qwen4.
