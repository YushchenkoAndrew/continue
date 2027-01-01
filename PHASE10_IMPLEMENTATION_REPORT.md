# Phase 10: a list of tasks, one after the other

Built on `49e0afa` in the existing checkout; nothing was reset or thrown away. No tool, package or setting was added, and nothing of NixOS, llama.cpp or the model was touched. Before: [audit](PHASE10_BASELINE_AUDIT.md). How it works: [design](PHASE10_TASK_EXECUTION_DESIGN.md). What was checked: [validation](PHASE10_VALIDATION_REPORT.md).

**In short:** a review with six findings was one task for the extension, although it had all it needed to do better. Now the findings are taken out of the message, with your ids and every word, and become the plan. The model gets one of them at a time. One that is blocked steps aside, and the others go on. **Qwen4: NOT RUN**; the test for it is ready.

## 1. What was wrong and what was done

|     | Cause                                                                                         | Now                                                                             |
| --: | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
|   1 | The message was never split                                                                   | The extension does it, without a request to the model                           |
|   2 | Only 1,200 characters of the message were kept: R4 to R6 were gone after a restart            | All of it, and each finding with its words                                      |
|   3 | The goal was a sentence picked out of the message                                             | The list is the goal; `NOW` has the finding under way                           |
|   4 | Your own example (R1 and R6) did not count as work, because no "fix" or "add" is in it        | A list with ids does                                                            |
|   5 | One edit made the whole task complete                                                         | Each finding needs its own change and a run that passed after it                |
|   6 | A step could be marked done with the work of another                                          | Files, runs and results belong to a finding                                     |
|   7 | One blocked step ended everything                                                             | It is blocked, with reason and what it needs; the next begins                   |
|   8 | A part of a task that could not be finished held up the rest for ever                         | Blocked, failed, put off, left out; dependencies; circles are found             |
|   9 | The extension itself opened the files of the first findings, before the model had said a word | Only those of the finding under way, with their tests, around the line you name |
|  10 | The instructions asked for all files at once                                                  | For the task the model is on                                                    |
|  11 | Limits counted for all findings together, and going in circles ended the turn                 | For each one; it ends that one                                                  |
|  12 | The conversation of a finished finding stayed                                                 | It is replaced by what was done and why                                         |

Found on the way, and corrected for all tasks, with a list or without:

- An edit that Stop or a closed window cut off stayed "waits for the user". It is looked up in the file now.
- The note about partly applied edits listed all edits since your message, each time. It has only the new ones.
- "The export has no head" made the extension read the last commit, because of `HEAD`.

## 2. What you will notice

- Send a review, a list of bugs or features as you do now. The plan is there at once and work begins; there is nothing to confirm.
- Above the input is the list with a word on each: _Verified_, _Correcting: its tests fail_, _Blocked: …_, _Waits for R4_. Each opens to its words, changes and runs.
- **You will be asked for test runs you did not name**: the tests of the finding under way, after its change. That is new and follows from "verify each task". They wait for your yes as before; "do not run tests" in the message switches it off, and a no is kept.
- Questions come at the end, together, when nothing else can be done.
- In between you can write `R7: …`, `skip R3`, `R2 is still wrong: …`, or just answer.

## 3. What it costs

With six findings at 98,304 tokens the largest request is 20,000 tokens instead of 38,000, and it stays there with ten. In return it takes 14 requests instead of 6 with a model that makes no mistakes, 10% more prompt tokens in all, and a test run for each finding. The numbers and what they do not say are in the validation report.

## 4. Known limits

- Whether Qwen4 closes its tasks by itself, blocks for good reasons and does not leave its finding is not known. If it forgets to close one that is done and tested, the extension does it; if it stops in between, it is told twice, then the turn ends and "continue" goes on.
- A list is found by its form. "Fix A, and B is also broken" in one sentence stays one task, unless the model names parts.
- Dependencies are those you write. Two findings that need each other without saying so are done one after the other; the run at the end shows it if tests cover it.
- What a finding asks for beyond its tests is judged by the model. The extension can check that something was changed, saved and tested, not that it is all you meant.
- Files changed by a terminal command are not attributed to a finding by name.
- More than 40 entries stay one task.

## 5. Commits

`test: a review with six findings…` · `feat: the tasks in a message become the plan…` · `test: a review worked through one finding at a time…` · `feat: the list in the panel, edits that were cut off…` · `perf: lines around the named place…` · `chore: shorter instructions…` · `feat: one panel for a list of tasks…` · `docs: a list of tasks…`
