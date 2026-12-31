# Phase 9: how reliable the tools are

Four suites in `core/tools/reliability` ask the same of every built-in tool, one more in the chat takes streamed calls apart, and the scenarios of the specification run from the message to the answer. All of it runs with `npx vitest run`, needs no network and takes 35 seconds in core.

## 1. The contract of a tool

`contract.vitest.ts`, for each of the 82 tools, taken from the registry:

| Checked           | How                                                                                                                                                                                                                                                                                                                  |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Known everywhere  | The names, the registry, the examples and the dispatchers are the same set. What is not in every request can be found with `find_capabilities`                                                                                                                                                                       |
| Schema            | Valid JSON, only types servers take, required names exist, lists say what is in them                                                                                                                                                                                                                                 |
| Works             | Every example runs through check and run, ends without an error, returns text in the form the chat shows, under 20,000 characters                                                                                                                                                                                    |
| Reads only        | The project is the same afterwards, byte for byte, for each tool that calls itself read-only                                                                                                                                                                                                                         |
| Missing arguments | Named, before anything runs, and nothing has changed                                                                                                                                                                                                                                                                 |
| Unknown arguments | Refused by what changes something, left out and named by what only reads                                                                                                                                                                                                                                             |
| Wrong values      | Each parameter with 3 to 9 of them (empty, zero byte, `../../../etc/passwd`, 200,000 characters, wrong type, nested, out of range): an answer within 6 s, in our words, under 2,200 characters, without a secret. Four tools that start what they are given (`run_*`) are left out here and have suites of their own |

**New tools are in it by being registered.** The first check fails until there is an example of a valid call in `world.ts`; nothing else has to be written.

At the start of the phase the wrong values gave 85 different faults (internal errors, endless messages, minutes without an answer). Now there are none.

## 2. Right answers

`truth.vitest.ts` compares answers about this repository with the same worked out another way.

| Question                                                     | Against                          |     Before |        Now |
| ------------------------------------------------------------ | -------------------------------- | ---------: | ---------: |
| Imports: found of those that exist (recall)                  | TypeScript compiler, 2,900 edges |       100% |       100% |
| Imports: right of those named (precision)                    | the same                         |      99.7% |      99.7% |
| `read_symbol`: the whole declaration, the right one          | the compiler, 60 symbols         | 60 of 60 ¹ | 60 of 60 ¹ |
| `file_outline`: all top-level names                          | the compiler, 60 files           |        all |        all |
| `find_tests`: a test that imports the file is named          | imports, 80 files                |     **15** |     **80** |
| `find_tests`: the test with the name of the file comes first | names, 80 files                  |     **51** |     **79** |
| `grep_search`: files, or it says that there are more         | reading every file               |      right |      right |
| Git: log, history of a file, blame                           | Git                              |      right |      right |
| Mean, median, deviation, correlation, groups, with gaps      | plain loops, 5,000 rows          |      right |      right |

¹ Of these, one is ambiguous (a function and a field of the same name): the tool says so and gives neither.

The ten "wrong" imports are imports inside of comments and types (`typeof import("…")`), which the graph counts on purpose or cannot tell apart. The tests of this repository are called `*.vitest.ts`, which the old rule did not know; with `*.spec.ts` it did better, but still missed `*.e2e-spec.ts` by name and did not sort.

Ten answers over the whole project, among them all that became faster, were compared line by line between the two versions. All differences come from finding 1: files that are tests are no longer listed as source. The same question now also gives the same order each time; before, it depended on which file was read first.

## 3. Things that go wrong

| What                                                             | Where it is tested                                                                                | What happens                                                                                             |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Network down, HTTP 503, not text, empty page, endless redirect   | `calls.vitest.ts`                                                                                 | An error that says which. A failed search is never told as an empty one                                  |
| File deleted between finding and reading                         | `calls.vitest.ts`                                                                                 | "There is no file …", no system message                                                                  |
| File changed                                                     | `calls.vitest.ts`                                                                                 | The next read, outline and symbol are the new ones                                                       |
| Edited by the user between preview and run                       | `proposal/*.vitest.ts`, `approval.vitest.ts`, `editTools.test.ts`                                 | Refused; nothing is written                                                                              |
| Branch switched by another program                               | `calls.vitest.ts`, real editor                                                                    | Log, state and graph are those of the branch                                                             |
| No folder open                                                   | `calls.vitest.ts`                                                                                 | Said, by all that need one                                                                               |
| Runner not installed                                             | `verification.vitest.ts`                                                                          | Said; nothing is downloaded                                                                              |
| Wrong arguments                                                  | `contract.vitest.ts`                                                                              | See above                                                                                                |
| Database: lost connection, query too long, stopped at any moment | `postgres.vitest.ts` (PostgreSQL 16), `sqlite.vitest.ts`                                          | Ended on the server too, the next query has a good connection. A write is rolled back and never repeated |
| The stream of the model breaks off                               | `streamResponse_errorHandling.test.ts`                                                            | What has arrived stays, no half call is run                                                              |
| Stop                                                             | `calls.vitest.ts`, `multiCall.test.ts`, `customTools.vitest.ts`, `ripgrep.vitest.ts`, real editor | Below                                                                                                    |
| Editor restarted in a task                                       | `evidenceReplay.test.ts`, scenario G                                                              | Goes on at the first step that is open; old results are marked                                           |

## 4. Stop, and time

Stop ends the call at once, and what it started below itself: ripgrep, Git, system programs (new), commands, tests, queries, requests, scripts (as before). It does not touch the other calls of the same answer. Work that several calls wait for, the index and a page that is loading, goes on for the others and ends when the last one is stopped.

No tool can hang for ever: 26 have limits that fit them (a query 30 s, tests 5 min), 48 end after 2 minutes and say what to ask for instead. The other eight are editing tools, which end with their diff.

Nothing is repeated after an uncertain end: a write to a database, an edit, a command, an HTTP request and an MCP call that were stopped or timed out are reported as such, with the advice to look first. The rules for repeating are those of 8.2 (`taskExecution.ts`): twice at most, only for what reads.

## 5. Many at once

60 reads that finish in a random order: each result is that of its call. Eight times the same question at once: the project is read once. One of three fails: the other two are complete. Reads run six at a time, edits one after the other (`multiCall.test.ts`).

## 6. Random cases

With known right answers and the same on every run:

- 400 patches made from known changes give exactly the file that was meant, with its line ends (more than 500 hunks). 400 damaged ones are refused in words or change no line they do not name.
- 500 sets of arguments with quotes, brackets, line breaks and emoji come out as they went in; when they are cut off there is an error or a part, never a name that was not there.
- 400 answers with up to four calls, cut anywhere and mixed with each other, with ids, without, or all with the same one (chat, `toolCallPieces.test.ts`).
- 40 names such as `a"; --` as table and column; 500 statements with `;` in texts and comments stay one statement, and a second one is always refused.
- 25 CSV files with quotes, separators and line breaks in the cells.
- 30,000 characters of the same, 14 kinds, in the parsers that see what a model writes: under 1.5 s each.

`FUZZ=20` was run once as well: 8,000 right and 8,000 damaged patches among others, no failure.

## 7. The scenarios

|                                          | Written steps, before      | Written steps, now | Qwen4   |
| ---------------------------------------- | -------------------------- | ------------------ | ------- |
| A Explain authentication, find the tests | the first call was refused | right              | pending |
| B A feature in several files, with tests | right                      | right              | pending |
| C The database and its models            | right                      | right              | pending |
| D Monthly sales by category              | right                      | right              | pending |
| E The official way, against the code     | right                      | right              | pending |
| F A failing test                         | the run was refused        | right              | pending |
| G A long task, closed and resumed        | right                      | right              | pending |

"Right" is judged by the files, a test the model does not see, the calls and the answer. In G the old results are shortened eight times and the window is closed in the middle; nothing is looked up twice.

## 8. In a real editor

VS Code as code-server 4, with the packaged extension and a scripted model behind a real HTTP server: the 177 checks of the earlier phases and 10 new ones pass. New: `ls` does not bring ignored folders into the project, tests are found, a file of another branch appears and is gone again, a wrong path and 30,000 characters are answered in a sentence, the performance report opens and has nothing of the work in it.

## 9. What is not covered

- What Qwen4 makes of any of this.
- Real language servers behind the six language tools, the real web, VSCodium on NixOS, Windows, macOS, remote folders.
- A folder on a network drive that stops answering: the call ends after 2 minutes, but Node cannot take back the read itself.
- An edit that is not saved yet: the index knows files as they are on the disk. The tools that read a file see the open text.
- A tool of an MCP server or of your own gets no contract test; their arguments are checked by the server or by their own schema.
