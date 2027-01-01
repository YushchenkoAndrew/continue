# Phase 10: how a list of tasks is worked through

What the audit asks for ([PHASE10_BASELINE_AUDIT.md](PHASE10_BASELINE_AUDIT.md)) is built into the task record that was there. There is one record per message, as before; its _parts_ now also hold the separate tasks of a message.

## 1. The parts of it

| File                                                    | What it does                                                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `core/util/taskItems.ts` (new)                          | Takes the tasks out of a message: ids, words, severity, places, dependencies. No model, no state |
| `core/util/taskParts.ts`                                | A part: its state, what belongs to it, which one comes next, its handoff                         |
| `core/util/taskPlan.ts` (new)                           | What can happen to the list, and how it is told to the model and the user                        |
| `core/util/taskLedger.ts`                               | The record. Criteria, stage, limits and next step are asked for the part under way               |
| `gui/src/util/taskExecution.ts`                         | Calls, questions, going in circles, conversation, resume                                         |
| `gui/src/redux/thunks/{streamNormalInput,firstLook}.ts` | The loop: first look for each task, calls the extension makes itself                             |
| `gui/src/components/TaskList.tsx` (new)                 | The list in the task panel                                                                       |

No new store, no new tool, no new setting, no package. `update_plan` got one argument, `item`.

## 2. From the message to the plan

`itemsIn(message)` knows ids (`R1.`, `**BUG-12**:`, `### Finding 3 —`), numbers, dots and check boxes. Ids are always a list. Numbers and dots only if the line before them does not say otherwise and at least four of five entries ask for a change, describe a fault or name a file: the steps of one change, how to reproduce a bug, criteria and fields stay one task.

| Kept for each task                            | From                                                                                                                             |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Id                                            | The user's. `#2` for the second of a list without ids; a second `R1` becomes `R1/2`                                              |
| Words                                         | All of them (6,000 characters each, the message up to 24,000)                                                                    |
| Severity, kind, files with lines              | The words                                                                                                                        |
| Expected result, criteria                     | The words stay the measure. What the extension can check: something was changed for it, on the disk, and a run passed after that |
| Dependencies                                  | `sure` when the user says so ("depends on", "after", "blocks" …), else only _mentioned_                                          |
| Stage, runs, changes, evidence, note, blocker | What was executed                                                                                                                |

This is the light first pass: it takes no request and opens no file. The plan is in the chat and in the panel before the model is asked for the first time, and work begins at once.

## 3. States

| In the specification | Here                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| QUEUED               | `open`, shown as _queued_ or _waits for R1_                                                                                     |
| ACTIVE, VERIFYING    | `active`, with the stage told from what was executed: investigating, implementing, changed and not tested, correcting, verified |
| BLOCKED              | `blocked` with why, what it needs, since when                                                                                   |
| DEFERRED             | `deferred`, once, after everything else                                                                                         |
| COMPLETED            | `done` with _verified_, _not verified: reason_, _nothing to change_ or _settled with R1_                                        |
| FAILED               | `failed` with why and what has to change before another try                                                                     |
| SKIPPED, CANCELLED   | `skipped`: only the user can leave a task out. Stop does not cancel; the task is still the one under way                        |

```text
            begin                 done, checked
   open ───────────────> active ───────────────> done
    ^  ^                  │  │                     │ "R1 is still wrong"
    │  │  later, once     │  │  blocked / failed   │
    │  └──── deferred <───┘  └────> blocked, failed│
    └──────────────────────────────────┴───────────┘
        an answer, a changed file, something new
```

## 4. Which one is next

`nextPart` takes, of those that are open and whose needs are done: blocking before the rest, then one that at least two others wait for, then the order of the message. "In this order" switches the first two off. If the order is not that of the message, the plan says why.

- A need that is blocked, failed or left out keeps its dependents waiting, by name. Nothing waits for them, so there is no deadlock.
- `circleIn` looks for circles whenever a dependency is added. One in the message is opened at its first task and said to the user; one the model would make is refused.
- After every end the queue is looked at again, so a dependent begins as soon as its turn comes.

## 5. One at a time

Four things hold the model to the task under way. The first does most of it.

1. **What it gets to see.** The message goes to the model without the text of its tasks. The end of each request has one of them under `NOW`, in full, and a line for each of the others. What is replaced is decided once per message, so the beginning of the requests stays the same for the cache of the server.
2. **What the extension reads.** At the start of each task, the places it names and their tests; of a long file the lines around the place. No request to the model is needed for that.
3. **What is let through.** An edit in a file that only another open task names is held up once, a read when one answer reaches for the files of several others. The same call again goes through: a fix may need it.
4. **What counts.** Files, runs, results and findings carry the id of their task. Limits, stage and "done" look only at those (`partView`).

`update_plan item={"id":"R2","status":"done","note":"…"}` closes a task. It is compared with what was executed; if something is missing the answer says what. A call after it in the same answer waits for it, so it belongs to the next task. If the model ends its answer with the work done and tested but without this call, the extension writes it.

## 6. When it does not go on

|                           | What happens                                                                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Blocked                   | Needs a reason, what would solve it, and a look at the code first. If another task is what it needs, it waits for that one       |
| A question                | Kept with its task while others can be done. When none is left the extension asks, in one form. The answer is kept with the task |
| Tests fail                | The task stays open. A change does not make a failed run good                                                                    |
| The user refuses a run    | Not asked again for that task; it can be done, not verified                                                                      |
| Nothing new in nine calls | This task has failed, the next begins. Before, the turn ended                                                                    |
| Two causes, one cause     | `parts: ["R2a …", "R2b …"]` takes R2 apart and keeps it; `covered` ends R4 together with R1. Neither leaves the list             |

A blocked task is not tried again by itself. It opens when the user says something about it, or when a file it had read is changed by somebody else.

## 7. Two tasks and one file

Edits of the second begin when the first is closed. What the first changed there is named under `NOW` ("Keep that"), results from before the change are out of date and are read again, and edits are anchored to the text as it is. If a later change touches a file of a finished task, that task is _in doubt_ until a run that covers its tests has passed. When all tasks have ended, the tests of all of them run once together if something changed since they ran.

## 8. Conversation and storage

When a task ends and the conversation is longer than 6,000 tokens, it is replaced by the record: the message, what the finished tasks changed and why, project-wide decisions and conventions. Source that was read for a finished task is not carried along; asking for it brings it back without running anything if it is still true.

All of the list is in the record on the disk, written as before (atomically, older states never win). A state without one of the user's tasks is refused as damaged. When the work is taken up again:

- the task under way says where it stood and which files to look at;
- edits that nobody decided any more are looked up: if the file is not what it was when it was read, the edit counts as applied, otherwise as not made;
- what is done is not begun again.

## 9. For the user

The panel has the title, how many are done, the list with a word on each, the reason next to a blocked one, and the step or the failing test now. A task opens to its words, answers, changes and runs. More than eight fold around the one under way. The panel "Agent task" is not shown next to it. In the chat there is the plan once, and then a line when a task ends and the next begins.

## 10. Left out on purpose

- **Templates per kind of task.** The kind (finding, bug, feature, refactoring, test, docs, question) sets the first step that is suggested and whether tests are asked for. More would be a fixed workflow.
- **The model as planner.** It could find lists the extension does not see. It can name `parts` for that; a request to it before every message would cost time in each.
- **Closing a task without the model.** A passing test does not say that everything asked for is there.
