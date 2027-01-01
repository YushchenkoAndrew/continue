# Phase 10: baseline audit

How a request with several findings runs in the state after Phase 9 (commit `49e0afa`), and why it becomes
one large operation. Everything in this document was read in, or measured on, the unchanged source. The
scenario and the measurement are `gui/src/util/test/findings.ts`, `findingsModel.ts` and
`gui/src/redux/thunks/findings.bench.test.ts`.

## The short answer

The task system has nearly everything that is needed: a durable record per task, parts of a task with one
active part, criteria, evidence, handoffs, a plan tool, compaction between parts. **For a review with six
findings none of it is used.** The findings are never taken out of the message, so the record holds one task,
and every mechanism that decides what comes next works on that one task. Several places then push the model
to open everything at once.

## The path of a request

| Step                       | Where                                 | What happens with six findings                                                                  |
| -------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------- |
| The message becomes a task | `taskRequestStarted` → `createLedger` | **One** task. The request is cut after 1,200 characters                                         |
| First look                 | `firstLook` → `startingPoints`        | Files named **anywhere** in the message are opened before the model has said a word             |
| Request to the model       | `streamNormalInput.prepare`           | The whole message, and the state of the one task at the end                                     |
| Push to plan               | `executionNotes`                      | "Read what you need, then call update_plan before editing": reading comes first, for everything |
| Plan                       | `update_plan`                         | Up to 20 flat steps. `parts` exists, "only for work too big for one plan"                       |
| Calls of one answer        | `runCallsOfAnswer` → `runTogether`    | Run together; nothing relates a call to a finding                                               |
| Edits, runs                | `recordChange`, `recordVerification`  | Recorded for the task as a whole                                                                |
| A step is marked done      | `stepProblem`                         | Allowed as soon as **any** edit was made in the task                                            |
| A step is blocked          | `syncPlan` → `t.blocker`              | The **whole task** is blocked                                                                   |
| The answer ends            | `completion`, `endOfTurnProblem`      | Complete when one file was changed and no step is open                                          |
| Restart                    | `taskStore`, `resumeContext`          | The task comes back, with the message as far as it was kept                                     |

## Findings

**1. The message is never split into its findings.** `createLedger` makes one record. The model could name
parts itself, but the tool tells it to do that only for migrations and the like, and a review does not look
like one.

**2. The findings are lost.** `MAX.request` is 1,200 characters. Of the review used here (2,177 characters)
R1 to R3 are kept, R4 to R6 are not. In the same conversation this does not show. After a restart, or when
the task is continued in another conversation, half of the work is gone.

**3. The goal is one sentence picked out of the message.** For this review the state says with every request
`Goal: Convert(1000, 1.2345) returns 1230 instead of 1234.5: the third digit of the rate is lost.` That is a
sentence from R2.

**4. A review may not count as a request to change something.** The example of the specification (R1 and R6,
word for word) has none of the verbs `isImplementationRequest` looks for ("implement", "fix", "add", …). The
task has no criteria then, and everything that keeps the agent working is off.

**5. One edit completes everything.** With `implementation` the only criterion is "The requested change is in
the files". After the first edit for R1, without a plan, `completion` is `{ done: true }` and the state tells
the model: `Next: Report what changed`.

**6. A step can be marked done with the work of another.** After the edit for R1, `stepProblem` lets "Fix R4"
be marked done.

**7. One blocked step stops all of them.** `syncPlan` puts the reason of a blocked step into `t.blocker`.
`stageOf` is then `blocked`, `nextStep` says `Blocked: … Tell the user what is needed`, `executionNudge` no
longer asks for open steps, and the turn ends as `blocked`. The note "(after 4)" of a step is text; nothing
reads it.

**8. Parts have no way out either.** A part is `open`, `active` or `done`. One that cannot be finished stays
active for ever, and the next one never begins. There are no dependencies.

**9. The extension itself opens the files of several findings.** Before the first answer of the model it had
read files of R1, R2 and R3, because the first look takes the paths of the whole message.

**10. The instructions ask for it.** "Ask for everything you already know you need in one answer: all files
to read" is right for one piece of work. With six findings in view it means the files of all six.

**11. Budgets count for the task, not for the finding.** The limits for looking around end with the first
edit of the task: for R2 to R6 there are none. And when calls bring nothing new, the turn ends, although only
one finding is stuck.

**12. The conversation of a finished finding stays.** The older conversation is replaced between two parts,
but only from about half of the room on, and only if there are parts.

What works, and is kept: one record per task on the disk with checks against loss; results known by version,
handed back without running and marked out of date by later edits; edits of one file one after the other;
what an edit left in the file is read back; handoffs written from what was executed; approvals.

## Measured

Two written models, each deciding only from the request it gets. They stand for ways of working, not for Qwen4.
_Reader_ does what the request puts in front of it. _Stepper_ makes a plan with a step per finding, works
through it, and does what `Next:` says. R3 needs an answer that is not there; all other findings can be fixed.

|         | context | requests | prompt tokens, all | largest | files read | opened before the first edit | most edits in one answer | test runs | fixed          |
| ------- | ------: | -------: | -----------------: | ------: | ---------: | ---------------------------- | -----------------------: | --------: | -------------- |
| Reader  |  32,768 |        7 |            116,217 |  18,992 |         10 | R1 to R6                     |                       11 |         1 | R1 R2 R4 R5 R6 |
| Reader  |  98,304 |        6 |            188,499 |  35,945 |         11 | R1 to R6                     |                       11 |         1 | R1 R2 R4 R5 R6 |
| Stepper |  32,768 |       10 |            196,163 |  22,490 |          7 | R1 to R3                     |                        3 |         2 | **R1 R2**      |
| Stepper |  98,304 |        8 |            194,811 |  27,242 |          8 | R1 to R3                     |                        3 |         2 | **R1 R2**      |

_Reader_ is the behaviour that was reported: everything is read, then eleven edits in one answer, then one
test run for all. The written model never makes a mistake, so it gets away with that; one wrong edit among
eleven would have to be found in a run over all of them. _Stepper_ does it one at a time, and the extension
stops it at R3 with R4, R5 and R6 untouched, although none of them needs R3.

Command: `BENCH=out.jsonl npx vitest run src/redux/thunks/findings.bench.test.ts` in `gui`.

## What follows for the design

1. The extension takes the findings out of the message itself. That needs no request to the model, and nothing
   gets lost.
2. They become the parts that are there already, with the user's ids, the full text, dependencies and the
   states that are missing. No second task system.
3. What decides about the next step (criteria, stage, limits, blocker, evidence) is asked for the active part.
4. The model sees the text of the active finding, and of the others only the title. This is the strongest
   lever: what is not in the request cannot be worked on ahead of time.
5. Blocked, failed and waiting parts step aside. The next one that can be done begins by itself.
