# Continue — Local Agent Edition

A fork of [Continue](https://github.com/continuedev/continue) for people who run the agent on a **small local model with a small context window** (for example Gemma 4 26B-A4B on llama.cpp at 32-64K). Autocomplete is unchanged. The agent tooling is rewritten so that it works inside that budget.

The upstream project is read-only and no longer maintained; this fork keeps it usable. License: Apache-2.0.

## What was wrong, and what changed

| Problem with a 32K model                                                       | What this fork does                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Large files crash the agent or get "too large" errors                          | `read_file` returns a **window** sized to ~18% of the model's context, with line numbers and a note saying which `startLine` to use next. It never errors on size. `file_outline` and `read_symbol` let the model read one function or class instead of the file. |
| Edits rewrite whole files, slowly                                              | New small-footprint edits: `replace_lines`, `insert_lines`, `multi_edit`, and `apply_patch` (context-anchored, multi-file, all-or-nothing). No LLM "apply" step. The legacy whole-file edit tools are off by default.                                             |
| The model greps/seds in the terminal instead of using the index                | A terminal guard rejects `grep`, `rg`, `cat`, `head`, `tail`, `find`, `sed -n` and `sed -i` with a message pointing at the right tool. Search tools are cheaper and always allowed.                                                                               |
| New chat means the agent forgets everything                                    | Per-project memory files, task state, and automatic **context compaction** that keeps the latest request verbatim.                                                                                                                                                |
| Endless thinking / repeating the same step                                     | Loop detection aborts the stream, retries once without reasoning, and refuses a third identical tool call.                                                                                                                                                        |
| Slow, shallow code navigation                                                  | VS Code language-server tools (definition, references, rename, call hierarchy, ...) and a cheap project graph.                                                                                                                                                    |
| Autocomplete misses what is above the window; stalls on slow context sources   | Cheap structural context for autocomplete (enclosing scope, imports, nearby declarations), per-source time budgets, no extra model calls. See [Autocomplete](#autocomplete).                                                                                      |
| Large-file edits feel slow; `Document ... not found in AST tracker` errors     | Diffs run only on the changed region, the editor is written only for the changed lines, and the AST tracker lifecycle is fixed. See [Edit performance](#edit-performance).                                                                                        |
| Big tasks lose their thread; the agent guesses instead of asking               | `update_plan` checklist with progress, `ask_user` questions in the chat, and `AI-TASK` markers for unfinished work. See [Planning and questions](#planning-and-questions).                                                                                        |
| The agent ends an implementation request with analysis; no idea how far it got | An execution guard that pushes analysis-only answers into the change, a live **Implementation Progress** panel, and short live activity titles. See [Progress and execution](#progress-and-execution).                                                            |

## Tools

Defaults are intentionally short to keep token cost low. Policies shown are the defaults; change them in Continue's tool settings.

**Read and navigate** (no permission needed)

- `read_file` — numbered lines; a file that is too long comes as its outline, then by range.
- `file_outline` — symbols with line ranges. `read_symbol` — one symbol's body.
- `codebase` — search by meaning. What the embeddings find is put in one order with what the words, names and imports say, so a file that is only near in meaning does not push out the one that declares the name. Output bounded by the read budget.
- `grep_search` — matches with line numbers, counted, in pages.
- `file_glob_search`, `ls`, `view_diff`, `read_currently_open_file`.

**Language intelligence** (VS Code providers; needs the language extension for your language)

- `find_definition`, `find_references`, `get_type_definition`, `get_implementations`, `get_hover_info`, `get_call_hierarchy`.
- Results are paginated (`limit` default 20, max 50, `offset`). Target a symbol with `symbol` plus optional `line`, or with `line` plus `column`.
- `rename_symbol` — computes the rename edits and opens them in Continue's normal diff review, one file at a time. It never applies anything silently.

**Project understanding** (no LLM calls, no extra services)

- `project_map` — layout, entry points, manifests, key directories, and what the project graph covers (files, folders of the workspace, imports that could not be resolved).
- `dependency_graph` — import edges for a file or the project. Edges from resolved import statements are verified and carry line numbers; text-match fallbacks are labelled `INFERRED`.
- `prepare_context` — for a task description, a map of the files it is about in 300 to 800 tokens (by the size of the context): path, the declarations that matter, why the file is there, what it imports and who uses it, and the tests, which have a share of their own. A `~` marks a reason that is inferred (words, meaning) and not read from the code (names, imports). The extension also makes this call itself at the start of an implementation. See [Finding the right files](#finding-the-right-files).

**Editing** (all go through Continue's existing diff review)

- `replace_lines`, `insert_lines` — line-addressed, line-number prefixes from `read_file` are stripped automatically.
- `apply_patch` — `*** Begin Patch` / `*** Update File:` / `@@ place` / `*** Add File:` / `*** End Patch`. The same patch written another way is read as well: without the first or last line, in a code fence, as a unified diff, with SEARCH/REPLACE blocks, with copied line numbers or lost leading spaces. A hunk is found by the lines it quotes, first to the letter, then without regard to indentation, blank lines and quotation marks. Unchanged lines keep the text of the file. Two places that fit equally well are never chosen between, and a change that is there already is not made twice. All files or none; line endings are kept.
- When an edit does not fit, nothing is changed and the message shows the lines of the file that come closest, with their numbers, so the next call can be right without another read. After two failures on a file the model is told to edit by line number, after four to stop and tell you.
- `multi_edit`, `create_new_file`.

**Memory** (stored in `<workspace>/.continue/memory/`)

- `get_project_memory`, `update_project_memory` — durable conventions and facts (`project.md`). A fact can name the files that show it (`files`, or those its text names). They are noted with their fingerprint, and when one changes the fact is shown as `[check again: src/a.ts changed since 2026-12-31]` instead of `[verified]`. A task gets the few facts it is about, not all of them.
- `save_task_state`, `get_task_state` — progress for the current task (`task.md`).
- `update_plan` — see [Planning and questions](#planning-and-questions); the plan is stored in the same `task.md`.
- Entries are tagged `[verified]` or `[assumed]`, deduplicated, capped (25 per section, 300 chars each, 6000 per file). Secrets and code blocks are rejected. A one-line hint is added to the system message only when these files exist.

**Web** (default: ask permission)

- `web_search` — DuckDuckGo HTML endpoint, no API key. Queries containing secrets or code are refused, so private source never reaches the provider. `library` looks up the installed version from your lockfile/manifest, `domains` and `recency` narrow the search. Each result has an id, its address, whether it is by the makers of the library, and its date if the search engine gives one.
- `fetch_url` — one page: all of it in pages, its outline, one `section`, the places with a term (`find`), its code or its links. HTTP(S) only. Local and private-network addresses are rejected (DNS result and every redirect are re-checked), 15 s timeout, 2 MB cap, readable text as markdown, labelled as untrusted content. A page is not loaded twice within half an hour.
- `research` — for questions that need several sources, see [Research on the web](#research-on-the-web).

**Databases, data, charts, reports** (reading: no permission needed once a database is connected; each new connection, each change and each file that is written is asked for; only sent to the model once the conversation is about them)

- `db_connect`, `db_inspect`, `db_query`, `db_write` — see [Databases](#databases).
- `db_project`, `db_schematic` — the tables and the code that uses them, see [Database and source together](#database-and-source-together). `db_find_config`, `db_use_config` — see [The database your project configures](#the-database-your-project-configures).
- `data_inspect`, `data_query`, `data_analyze`, `data_chart`, `data_table`, `data_report`, `data_export` — see [Data, charts and reports](#data-charts-and-reports).

**Git** (read-only; no permission needed; only sent to the model once the conversation is about Git)

- `git_status`, `git_log`, `git_show`, `git_diff`, `git_file_history`, `git_blame`, `git_changed_files`, `git_search_commits`. Results are compact text, paginated (`limit`/`skip`) and bounded (a patch is cut at 40,000 characters in total and 300 lines per file; lock files, generated output, binary files and secret-like files such as `.env` or `*.pem` are listed with counts but their content is never shown).
- Never changes the repository and never contacts a remote: only `status`, `log`, `show`, `diff`, `blame`, `rev-parse`, `merge-base` and `rev-list` can run, git is started with an argument array (no shell), revisions and dates are validated, paths must lie inside the workspace folder and the repository, and lazy fetching and credential prompts are switched off. Commit messages, file names and code are marked as untrusted data in every result.
- Hardened against hostile repositories (each point has a test with a hostile configuration or a planted program):
  - **No program from the repository or its configuration is started.** `filter.*` commands from `.git/config` (run by git when it compares files), external diff drivers, textconv (also for `blame`, which runs it by default), `gpg.program` for signed commits, aliases, pagers, hooks, fsmonitor, credential helpers, submodule recursion and `core.sshCommand` are switched off for every call. `.gitattributes` can only _name_ a filter or driver; without a command for it in the configuration nothing runs.
  - **git itself is found only through absolute PATH entries.** Empty or relative entries (`""`, `.`, `bin`) are dropped, because they would resolve inside the repository, where a checked-out `git`, `sh` or `less` could be planted. The executable is resolved once and started by absolute path.
  - **git-lfs is not run by default**, because it is an executable that a `PATH` or filter setting can replace. While the repository's LFS filters are skipped, files tracked by LFS can show up as modified in `git_status` / `git_diff`, and those two results say so. To run LFS filters anyway, set `CONTINUE_GIT_LFS_PATH` to the absolute path of a program you trust (not inside the repository, not group- or world-writable, not in a writable directory). It is then run by absolute path as `clean`/`smudge --skip`/`filter-process --skip`; note that `git lfs clean` writes into `.git/lfs/objects`, so that opt-in is the one case where a Git tool call touches `.git`.
  - Limits of this: it was tested on Linux with git 2.43. The planted-executable protection on Windows (where the search order differs) is implemented but not tested there. Other settings in the repository's own `.git/config` that do not start programs are treated as yours, like in any git you run yourself. This is a defence against the execution paths listed and tested, not a proof that no other path exists.
  - Obvious secrets inside any output (private keys, AWS and GitHub/GitLab/Slack tokens, `sk-` keys, JWTs, passwords in URLs, `password = ...` assignments) are replaced by `[REDACTED ...]` in addition to the secret-file rule.
- Handles several workspace folders (pass `repo=<folder name>`), linked worktrees, detached HEAD, repositories without commits, and workspaces that are not Git repositories (a plain message).
- Context providers `git` (status and recent commits) and `commits` (pick a recent commit, uncommitted changes, staged changes, or this branch against main/master) can be added to `context:` in your config (`- provider: git`, `- provider: commits`). The existing `diff` and `commit` providers are unchanged. Nothing is loaded until you add one to a message.
- `/report [scope]` writes a report from real repository activity (`/report since 2026-12-01`, `/report between abc123 and def456`, `/report since main`, `/report uncommitted`, `/report this week brief`). It instructs the model to inspect diffs rather than trust commit messages, to cite hashes and files, to label committed / staged / uncommitted / unverifiable work, and never to state test results it did not see.

**Project, API, history, tests, documents, this computer** (reading: no permission needed; only sent to the model once the conversation is about them) — see [Questions one call answers](#questions-one-call-answers)

- `project_inspect`, `api_inspect`, `git_inspect`, `test_inspect`, `file_inspect`, `system_inspect`. `api_request` sends one HTTP request, and you approve each one.

**Verification** (never automatic)

- `find_tests` — locate relevant tests by name/import. `run_tests`, `run_checks` (lint, typecheck, build) — commands are picked from your project's scripts/config and run without a shell, 5 minute timeout, condensed output (full log by `logId`). A runner that is not installed in the project is not downloaded: `npx` may not install anything here. More than 60 files at once are refused, none is left out silently.
- **The result of `run_tests` stands in the chat**, below the call: passed, failed, stopped, timed out, no tests found or unclear, with the counts, the time, the runner and the exit code. Of a failed run the first tests are shown with what was expected and received; stack traces, all files and the raw output open in place, and a place in the code opens the file at that line. While it runs you see the end of the output, and **Stop**, the limit of 5 minutes and closing the window end the run with every process below it, also one that has left its group. A daemon that cut itself off from its parent is left alone, and if the editor itself is killed, nothing can be cleaned up.
  - The exit code decides whether the run succeeded. Counts and failures are read from what Jest and Vitest print (their text, or the JSON report if your script asks for it) by fixed rules; no model is asked, the command is not changed and nothing runs twice. If the output and the exit code disagree, both are shown. What cannot be read is called unavailable, not zero. For pytest, `go test` and `cargo test` there are the exit code and the end of the output, no counts.
  - The model gets a short form: the outcome, the counts and up to eight failures with their messages. The raw output stays in the extension (the last 20 runs, in memory, of a very long one the first and last million characters) and is fetched when you open it. The result itself is saved with the chat.
  - `run_checks` and tests started through the terminal look as before.
- **Every question to you is a card of the same shape:** what is done, the command or the changed lines themselves, the purpose, the known impact, and the answers: **Reject** on the left, the button that goes on at the right. What else stands in it depends on the action:

  | Action                  | Shows                                                                                                                                               | Goes on with      | Also           |
  | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | -------------- |
  | Run tests, checks       | Folder and exact command as in a terminal, the scripts of `package.json` it starts, runner and scope, targets, filter                               | Approve & Run     |                |
  | Execute command         | Folder and exact command; for `npm run build` and the like, what is in the script and in its `pre`/`post` scripts                                   | Approve & Run     |                |
  | Git operation           | Folder, branch and exact command, what each Git command does, the files of the commit (`A`, `M`, `D`, `R`), the message if it is not in it          | Approve & Run     | Review changes |
  | Install dependency      | Folder and exact command, packages and versions, manager, which files change, scripts that npm runs                                                 | Approve & Install |                |
  | Create file             | Path, number of lines, the first lines                                                                                                              | Create file       | Preview file   |
  | Edit file, modify files | Each file with what happens to it, lines added and removed, and the changed lines with their numbers                                                | Accept            | Review diff    |
  | Change a database       | Connection, server and address, each statement with its values, how many rows, and what cannot be undone                                            | Run               |                |
  | Connect to a database   | What the project configures: kind, server, database, user, that there is a password, encryption, which environment and why, where each part is from | Connect           |                |
  | Send a request          | Method, address, headers and body, with secrets hidden, and what is known about its effect                                                          | Send              |                |
  | Write data to a file    | The path, what goes into it, and whether a file is replaced                                                                                         | Write file        |                |
  | Any other tool          | Its arguments, to be read by a person                                                                                                               | Approve           |                |
  - _Changed lines_ are an excerpt: 12 lines of a file at first, up to 60 when you open it, and the card says how many are left out. The whole diff is in the editor. The excerpt is saved with the chat.
  - _Exact:_ what runs is the action that was shown, once. Commands, arguments, folder, script text, branch and the files of a commit are compared again when you click. If something differs, nothing runs and the new version is shown. An approval does not survive a reject, Stop, a new chat or a restart of the editor. An edit is bound to the proposal in the editor and to the version of the file.
  - _With auto save:_ a diff that waits inside of a file would be saved with it. So when `files.autoSave` is on, an agent edit waits next to the file, in a read-only diff, and the file is written once, after **Accept**. It is accepted or rejected as a whole then; with auto save off the diff is in the file, block by block, as before.
  - _From the agent:_ the purpose. It comes with the call (an optional `purpose` argument), or is the last thing the agent wrote before it, or the current step of its plan. If there is none, a neutral sentence stands there. No model is asked for it.
  - _Not always known:_ side effects. The card names what the command or the script states beyond doubt, and otherwise says **Side effects not fully known**. A test can run any code of your project, and the card cannot tell whether it reaches a database. It only tells you that the project uses one.
  - Values of environment variables, passwords and tokens are hidden (`•••`) until you ask for them.
  - An edit of several files is answered in the chat. VS Code shows the diff and a notice that goes away with your answer.

- `run_tests`/`run_checks` are refused unless **your latest message asks for them**, or is about a test or a build that fails. The agent is also told not to write tests unless asked.

## How the loop and context protections work

- **Loop guard.** A repeated tail block in the stream, or reasoning beyond ~20% of the context, aborts generation. The partial output is dropped, the request is retried once with reasoning off and a "take a concrete action" nudge. A second trip shows an error instead of spinning. A third identical consecutive tool call is refused.
- **Context budget.** Nothing enters a request unchecked, and what leaves it can be had back. See the next section.

## Finding the right files

One ranking (`core/tools/projectIndex/rank.ts`) is behind `prepare_context`, `codebase` and the read scripts. It uses files you name, declared names, words of the request in the file (rare ones count more), hits of the embedding index, imports one and two steps away, files of the same name (`orders.service.ts`, `orders.service.spec.ts`), and files that are changed or were read. Generated and deprecated files count less. No model is asked.

The project graph covers every folder of the workspace, up to 20,000 source files. It follows `tsconfig` paths and index files down to the file that declares the name, and is kept in `~/.continue/index/graph` (paths, imports, declared names and hashes of words; no source text, readable by you only), so after a restart only changed files are read.

Embedded pieces of code now carry their path, the class or function they are in, and their names. **The index of the code is therefore built again once** after this update.

`prepare_context` on labelled questions, on the half that was not used for tuning (share of the wanted files among the first five):

| Questions about                           | before | words, names, imports | with embeddings |
| ----------------------------------------- | -----: | --------------------: | --------------: |
| this repository (14)                      |   0.27 |                  0.71 |            0.79 |
| its commits: message → changed files (30) |   0.04 |                  0.33 |            0.44 |
| a Python project (10)                     |   0.27 |                  0.63 |            0.87 |
| a Go project (9)                          |   0.11 |                  0.44 |            0.69 |
| a made-up monorepo, 7,842 files (40)      |   0.08 |                  0.84 |            0.87 |

“Before” is without embeddings; with them it was 0.50 for the first row, 0.21 for the second, 0.78 for the third and 0.43 for the last. The samples are small, and commits are the hardest: a message seldom names what was changed (that row uses the latest 60 commits, so it moves with them). To repeat it: `cd core && BENCH=1 npx vitest run tools/projectIndex/bench/retrieval`; the head of that file says how to add embeddings.

## Context budget

How the context is divided up follows from the model's `contextLength`. Every value can be set in `config.yaml`; what you leave out keeps its default. The defaults for 32K and 64K (in between in proportion, below 32K the same shares):

```yaml
contextBudget:
  result: 3000 # tokens of one tool result                       (64K: 6000)
  wholeFile: 3000 # files up to this size are returned as they are  (64K: 6000)
  rangeLines: 150 # advice for one range; `result` is the limit     (64K: 300)
  state: 1000 # the task state at the end of a request, hard limit (64K: 1500)
  reserve: 5000 # kept free for thinking and the answer             (64K: 8000)
  recentRounds: 4 # latest rounds of calls that stay as they are      (64K: 6)
  mask: 0.75 # conversations without a task: share of the room from which old results go out
  minReclaim: 2294 # tokens that has to free, or it is not done (7% of the context)
  compact: 0.9 # from here the older conversation is replaced
  handoff: 1 # from here only the last round is kept
  watchdog: 6 # calls without anything new until a summing-up is asked for
  statePlace: auto # auto, tail (in the last result), message (after it), top
  readingThought: 400 # tokens of thinking for a step that only collects files; not set: no limit
  off: [] # results, repeats, state, masking, compaction, watchdog, reviews, start, short, keep
```

**What the server has counts.** A llama.cpp server is asked how much context one conversation really has (`/props`; a router: the arguments it starts the model with). If that is less than `contextLength` in `config.yaml`, the smaller number is used, and the report says so: `Context: 49152 tokens used of 49152 on the server (1 slot), 98304 in config.yaml`. Counts begin with a sample from the tokenizer of the model (`/tokenize`) and are corrected by what the server reports. After an answer that was cut off or took most of the reserve, the reserve grows, unless you set it.

**The list of tools** takes about 8,400 tokens. Below 32K it may take a third of the context at most; what another tool can stand in for is left out, never what a change needs, and the report names it. A tool you ask for by its subject comes back. The list is decided once for a conversation, so the server's cache stays valid.

The room is what the conversation can have: the context without the system message, your rules, the tools and `reserve`. Long rules therefore make the room smaller, not the share of it that is used. In a 32K context with 3,000 tokens of rules about 18,000 are left, which is five or six long reads. If the report shows that results are often `handed back after leaving the conversation`, a larger context helps more than any of these values.

- **Results.** Whatever a tool returns, also one of yours or of an MCP server, passes through one place (`core/util/resultView.ts`). What fits is left alone. A search comes as a page: the number of matches, the files that matter for the task first, path, line and excerpt; asking again gives the next page. A diff keeps the commit, all files and the patches of the relevant ones. The output of a command keeps what was run, the first error with what follows it, the outcome and the end. A partial result says so and how to get the rest: `get_task_state evidence="E4" part=2`, or `find="text"`. The complete result stays in memory, so nothing runs again for that; for after a restart see [What is there after a restart](#what-is-there-after-a-restart).
- **Files.** `read_file` returns a file that is too long as an outline with exact line ranges: declarations from the language server and the syntax tree, groups of tests by their titles, headings of Markdown. Where neither knows the language, it is read from the text by patterns and marked `PARTIAL`; where an outline leads nowhere (one object over 400 lines), the first lines are returned. A range that would cut a function grows to its edges. Every read names the version of the file.
- **File reviews.** Of every file that was read the task keeps which version, what is in it, which lines were read under which id and what was concluded (`FR3`; `get_task_state review="FR3"`). No model is asked and no source text is kept. When the text has left the conversation, the review is in the state; when the file changes, it is marked stale.
- **Compaction.** In a task nothing is shortened until `compact` is reached. Then the older conversation is replaced, in one go, by a record that the extension puts together: your words as they were, and what was collected with its ids. Source comes by file, every file once, all lines that were read, with their numbers, in the order in which they were first read, so that a second record begins like the first one and the server can keep what it has processed. It gets up to about half of the room (35 to 55%, less with a small context). If it does not fit, the lines that were asked for by name, the parts the task is about and what was read last stay, and the heading of each file says which lines were left out. What a command or one of your tools returned, the last failure and the latest conclusions of the model are carried over too. As many of the latest steps as fit into 15% of the room stay as they are. The extension knows which lines are in the record: a call for them is answered with a reference and runs nothing. No model summarises a task. The record is checked first (the request, the criteria, changed files and the next step have to be there, the ids have to lead somewhere); if it does not hold up, results are masked instead.
- **Masking.** For conversations without a task, or with `off: [compaction]`. Old results are replaced by a stub that names the call, the file, its version, the result and the review, with the lines that matter. Lookups go first, a result that was asked for a second time goes last. This is done for many at once, not a few with every step. The latest rounds, the last failure and results that could not be had back stay. `/compact` and conversations without a task use a summary by the model when that is not enough.
- **State.** The end of every request says what the task is, when it is done, the current step, what was changed and verified, findings, dead ends, and what comes next. It has a hard limit; what does not fit is archived and can be searched (`get_task_state facts="words"`). It is at the end because it changes with every step: at the top the server would process the whole conversation again every time. While the results are in the conversation it only names them (`Already looked up, and in this conversation: E1-E9`) instead of listing them again; the full form comes back after a new message of yours, a resume or a compaction (`off: [short]` keeps the list always). Usually it is part of the last tool result. For models that can only go back to a checkpoint (Qwen3.5, Qwen4: they have a recurrent part) that is too late: llama.cpp makes its checkpoints where a user message begins and `ubatch-size` tokens before the end, so with a longer state every request goes back to your last message and the wait grows with every step. When the server's counts show that, and its template takes a user message after a tool result without dropping the reasoning (asked once with `/apply-template`, nothing is generated), the state is sent as a message of its own. The report then says `state in its own message`. `statePlace: tail` or `message` decides it by hand.
- **Follow-up messages.** With a local server the start of the request stays as it was when you write again, so the server goes on from its cache. The reasoning of earlier turns stays in the request if the model's template keeps it (Qwen4 does; asked with `/apply-template`), otherwise it is dropped as before. A rule with `globs` or `regex` is written once, behind the first file it is about, and holds from there on, instead of entering and leaving the system message.
- **Counting.** Sizes are estimates fitted to the vocabulary of Qwen3.5, corrected by what the server reports (`usage` in its answers). The report shows both, how much of the prompt the server took from its cache, and how fast the model wrote.
- **Looking on.** Once there is enough to start, ten more searches for a test (14 for other changes) are possible before the change is made, and four more for each open question that is named. Reading a file that was not read yet is not refused.
- **Deciding.** Fourteen steps after there was enough to start, with nothing written, the model is asked to do one of two things: make the change with its best reading of the request and say what it assumed, or, if the request contradicts the code, ask you once with `ask_user` and name both readings. After 34 steps further lookups are refused until it does one of them.
- **Running the new test.** A test that was written is part of the task, and whether it runs is your decision. So the model has to call `run_tests` for it, which shows you the command with **Approve & Run** and **Reject** (unless you allowed the tool to run by itself). It may not mark that step blocked "until the user asks", or end its answer, before you were asked; your no is not asked about again. A request that says not to run tests is respected. Files named `*.e2e-spec.*`, `*.integration.*` or `*.unit.*` run with the project's own script for that kind (`test:e2e`), if it has one.
- **Going nowhere.** After six calls without anything new the next request asks the model to write down what is known, what is open, the one question and the action, with the parts the extension knows filled in. If the conversation fills up twice within six requests without progress, it goes on from the record alone; a third time the turn ends with what is known and the task is kept.

To compare settings, see [Comparing context budgets](#comparing-context-budgets).

## Fewer round trips

With a local model most of the time between two steps is not the tool but the request around it: what is new has to be processed, and the model thinks before each call. Three things make fewer of them necessary.

- **Several calls per answer.** llama.cpp lets a model write one tool call per answer unless a request says `parallel_tool_calls: true`. Whether the template of the model can write several is asked once (`GET /props`, which loads nothing), and then the extension says it by itself. What you set under `requestOptions.extraBodyProperties` is sent as it is and wins, in both directions; servers that are not on your machine or in your network, or that do not answer, get `false` as before. In one answer up to six reads run together; a read waits for an edit of its file before it; tests, commands and plan steps wait for everything before them; edits run in their order. The editor draws one diff at a time, because it can only draw in the file that is active; diffs that wait for you stand open next to each other. An edit that cannot be drawn leaves its file as it was and says why. If an edit fails or you reject it, the test run after it in the same answer does not run. If one call needs your permission, what you have allowed and stands before it still runs by itself; what stands behind it waits, except for reads. Each call has its own result, and the next request is sent once, when all are there. After **Stop** a late result is dropped.
- **What a task obviously begins with** is read before the first step, as ordinary calls you can see: the commit your message is about (`last commit`, a hash), files it names, and for a test the test file it belongs to (from the route, the names and the version, `src/v1/…`) with the seeds, fixtures and factories it imports. At most an eighth of the context and 10,000 tokens, only tools that need no permission, no model is asked. If two test files fit equally well, or none does, nothing is read. Imports are followed as TypeScript does it (`baseUrl`, `paths`, `extends`, the nearest `tsconfig.json`; packages in `extends` are not), and through an `index` file only to the files the imported names are in. Asked for an e2e test, only e2e tests are considered if there are any. `off: [start]` turns it off.
- **Less thinking while collecting** (off by default). `contextBudget.readingThought: 400` limits the thinking of a step that follows nothing but successful reads, as long as there is not enough to start the change. The first step, planning, edits, failures and tests have no limit. It is sent as `thinking_budget_tokens`, which llama.cpp keeps while it samples, so the prompt and its cache stay the same. Changing the reasoning effort instead would change the beginning of the prompt for templates that write it there, and everything would be processed again.

The report of a task shows whether several calls were asked for and why, how many came per answer, what was read at the start and how much of it the model asked for again.

What the model is told holds in this order: what the extension enforces (permissions, diff review, guards), your latest message, your rules and those of the project, the built-in instructions and tool descriptions, and last the state and notes at the end of a request. The list of tools is the same for a whole conversation: with a local server it stands at the beginning of the prompt, and changing it costs more than its tokens. To make it shorter, turn off tools you do not use in the tool settings.

## Planning and questions

Both tools add one short schema each to the agent's tool list; they cost nothing else unless the model calls them.

- **`update_plan`** is for complex work (the description tells the model to skip it for simple tasks). The first call creates a checklist (objective, approach, affected files, steps with optional dependencies, risks, completion criteria). Later calls send only `set:[{step,status}]`, so the plan is updated, not recreated. The chat shows it as a checklist with `Progress: n/N`. The plan lives in `.continue/memory/task.md` (sections `plan`, `approach`, `criteria`, `risks`, plus `done` and `remaining`, which are kept in step), so a new chat can resume it through `get_task_state`. When the conversation is compacted, the latest checklist is copied into the summary verbatim.
- **Parts.** Work that is too big for one plan (several packages, a migration) can be given as `parts`, in order, each with what it is done when: `Migrate package a :: done when its tests pass`. Only the part under way has a plan. It ends when its steps are done, something was changed if it says so, and its check has passed after the last change; that is decided from what was executed. Then the extension writes a handoff (changed files, runs with their result, decisions, open questions, ids of the results), checks that it names everything that happened, saves it, and the next part begins. If the conversation is already long at that point, it is replaced by the record of the task, so a part does not carry the text of the one before. A part whose files change after its check, or whose check fails later, is in doubt again, and the task is not finished before that is settled. The parts are in the task panel and in the report. In a scripted migration of five packages the model got 84,000 tokens of conversation in all instead of 158,600 with one long plan, the longest one 4,600 instead of 12,900, with the same edits and test runs. Small tasks have no parts.
- **Several tasks in one message.** A review with findings (`R1. [Blocking] … — src/a.ts:59`), a list of bugs, several features: in agent mode the extension takes the list out of the message itself, without asking the model, and it becomes the plan. Each task keeps your id and every word you wrote about it. See [A list of tasks](#a-list-of-tasks).
- **`ask_user`** shows a form in the chat: multiple choice (single or multiple), free text, and a custom answer next to the options. It needs no approval, the agent waits, and when you answer the same task continues. At most **6 questions per task** (counted since your last typed message); after that the call is refused and the agent is told to choose a default and state it.
- **`AI-TASK` markers.** For multi-stage work that may span sessions the agent leaves `// AI-TASK [INCOMPLETE]: <what remains>` at the unfinished spot. It is told to search for existing markers first (no duplicates) and to remove one only after verifying the work. When every plan step is `done`, `update_plan` searches the workspace for remaining markers and reports them instead of "all steps done". Markers are ordinary comments you can grep for or delete.

## A list of tasks

```text
Finance review                         Now R4 · 2/6 completed · 33%
✓ R1  The shared savings getter changes widget totals …   Verified
✓ R2  Currency conversion rounds the rate …               Verified
! R3  The category dashboard adds up …      Blocked: no reporting date
→ R4  The approval level compares amounts as text    Correcting: its tests fail
◷ R5  The approver … is not notified                      Waits for R4
○ R6  Finance fixtures ignore …                           Queued
```

- **One at a time.** The model gets the text of one task, under `NOW` at the end of the request; of the others only the title. What it does is recorded for that task: files, runs, findings, limits for looking around. An edit in a file that only another task names is held up once and goes through when it is asked for again. So is an answer that reaches for the files of several other tasks.
- **The order** is that of the message, with what is blocking first and what others need before them. "In this order" in the message keeps it as written. Only what you write counts as a dependency (`depends on R1`, `after R4`, `blocks R5`); a task that merely mentions another one is not held back, and two tasks in one file are not dependent. A circle is found, said, and opened at the first one.
- **Done** is decided from what was executed: something was changed for this task, its edits are in the files, and its tests ran and passed after the last change. Without a run it is asked for once; then it counts as _done, not verified_, with the reason. Tests of the task under way may be run without being named in your message. You are still asked before each run, unless you allowed that tool.
- **Blocked** needs the reason and what would solve it. The next task that can be done begins. A question for you is kept with its task and asked when nothing else is left. A blocked task is taken up again when you say something about it, or when a file it had looked at changes, and not before. One that goes round in circles is given up as _failed_, and the others go on.
- **Between two tasks** the conversation is replaced by the record: what was changed for the earlier ones and why, not how it was found out. Results that are still true are handed back without running anything.
- **At the end** the tests of all tasks run once more together if files changed since. The report has to name every task that is not done.
- **What you can write in between:** more tasks (`R7: …`), `skip R3`, `R2 is still wrong: …`, or an answer. "Do not run tests" is respected.
- **After a restart** the task goes on where it stood. An edit that was cut off is looked up in the file: it is there or it is not.

The steps of one change, how to reproduce a bug, or criteria are lists as well and stay one task. If the extension does not see a list, the model can still name `parts`.

## Progress and execution

None of this adds an LLM call, and nothing is added to the request when you are not asking for an implementation.

- **Execution guard.** In agent mode, a request that asks to implement, fix or change something gets a short extra instruction: reading is preparation, call `update_plan` after reading for multi-step work, and mark steps done only after changing files. If the model ends a turn without having changed anything ("I am ready to implement..."), the partial answer is discarded and the turn is re-run once or twice with an instruction to make the change, state exactly what is missing, or ask with `ask_user`. After 6 reads (10 for simple requests) without a plan or a change, the model is told to stop exploring. A plan with open steps and no blocked step gets a "continue" push instead of ending the turn. Questions and pure analysis requests are left alone. The same detection is used for any project; nothing is specific to one scenario.
- **Execution state, separate from the plan.** The panel is driven by a state derived from what actually happened in the task (finished tool calls, their errors, pending questions, the stream), not by text the model writes. `update_plan` supplies only the step list. A step counts as completed only through a real change: `update_plan` refuses to mark an edit step done when no file was changed since the last plan update, and a started or failed tool call never advances anything. "Review the changes" completes after a read-only check following the last change (or the final answer), and "Report" only after the final answer; if the agent asks you something it shows **Waiting for your input**, an errored last call shows **Failed**, an unfinished stopped task shows **Paused**. A step can be `pending`, `in_progress`, `done` or `blocked`; a blocked step needs a short note.
- **Implementation Progress panel.** Above the input: `Agent task — Executing`, `done / total`, a progress bar, and a step list (Analyze, Create the plan, your plan steps, Review, Report) with the current step and its live activity highlighted and blocked steps with their note. It appears as soon as the agent uses tools for a larger task, even before a plan exists; small tasks get a one-line summary instead. It is derived from the chat history, so it survives switching conversations and compaction (the plan is also stored in `.continue/memory/task.md`, and a new chat that continues earlier work is pointed at it and resumes at the first unfinished step). It re-renders only when the state changes.
- **Plan fields are normalised, not rejected.** `update_plan` flattens multi-line or code-fenced text in `objective`, `approach`, `risks`, `files` and step text, and trims long text, so a verbose field can no longer make the whole plan fail. Secrets are still refused.
- **Activity titles.** While the agent is working, the toolbar shows a short, specific title instead of "Generating": the running tool with its file or query ("Reading user.service.ts", "Searching for 'stages'"), "Writing the response", the current plan step, or "Analyzing the request" while the model is thinking. Titles are derived from tool names and arguments locally; nothing is shown when idle.

## Task state and evidence

The extension, not the model, records what was found, and says so at the end of the requests of a task. Nothing here calls a model.

- **Evidence.** Every result has an id (`E4`) and a version of what it depends on: the file, the files of the workspace, `HEAD`, the branches of its repository. A call whose result is still in the conversation is answered with a reference and the lines that matter; if only a part of it was shown, with the next part; if it was taken out, the kept result is handed back within the budget. None of this runs anything, and it is never said that something is "above" that is not in the request. The same goes for the same commit under another name (`HEAD` and its hash) and for a search that a complete earlier one already answers.
- **What makes a result old** is only what it depends on. A changed file affects its own reads and the searches that found something in it or would now. A commit affects results about `HEAD`, not `git_show <hash>`. The plan, notes and test runs affect nothing. A terminal command can have changed anything, so searches run again after it.
- **Running a call again** is always possible: when the user says "again" or "refresh", after a failure once the workspace changed, or with `get_task_state evidence="E4" refresh="<why>"`. The reason is recorded.
- **The same search after files changed** says what is different from the earlier result, by file, instead of all of it again. The whole new result can be had by its id.
- **Findings** are shown with what they rest on: `[from E4]`, `[nothing shows it yet]`, or `[check again, …]` when that result is out of date. A guess stays unconfirmed however often it is repeated, until a reason is given.
- **Steps** that were done are open again (`needs_verification`) when a test fails or files change after the run.
- **Going in circles.** After four calls without anything new the model is told what it has and what comes next, after six it is asked to sum up; after nine the turn ends with an answer from what is known and the task is kept as blocked. Looking further long after there was enough to start (8 lookups for a test, 14 otherwise) needs a named open question.
- **Git.** Every result names the repository, its root and `HEAD`. With several repositories a task stays with the one it began with instead of following the open file, and results of two repositories or two states of `HEAD` are marked before the model uses them.
- **Diagnosis.** The task line above the input shows the calls, repeats and findings; **Copy report** gives all of it, with the size of the last requests and which results they contained in full, shortened or not at all. The same is in the webview's developer tools as `__continueTask.report()` and `.requests()`. Ids, counts and paths only, no source text or prompts.

### What is there after a restart

With the ledger of a task its results are kept in `~/.continue/tasks/<workspace>/<task>.evidence` (readable by you only): searches, outlines, definitions and references, the project graph, Git lookups, and of a test run its counts and failures. `get_task_state evidence="E4"` then gives one back without running anything and says how old it is.

- **Checked first.** What a result depends on is kept with it: hashes of the files it names, or the state of the repository. If one of those changed, only the results that depend on it are out of date. For a search it also says that new files were not looked at. A test that passed counts no more when its files were changed since. `refresh="<why>"` makes the call again.
- **Never kept:** the text of files that were read, the output of commands, checks, your own tools, MCP servers and the web, the raw log of tests, and any result that names a file for credentials (`.env`, keys). What looks like a secret in the rest is replaced; a search for one is not kept.
- **Limits:** 40 results and 320,000 characters for a task, 14 days, 3 days after a task has ended. A file that is damaged or from another version is set aside and the calls are made again. `contextBudget: { off: [keep] }` turns it off (rebuild `packages/config-yaml` for that name).

## Scripts that only read

`run_read_script` is an experiment and **off by default**: Settings → Tools, group Built-In, turns it on. The model writes a short script that searches, reads outlines and follows imports, and only what it returns goes into the conversation. For six questions that need many lookups, scripts written by hand brought 2,460 tokens to the model instead of about 11,000, in 6 requests instead of 18, with the same answers. Whether your model writes such scripts well was not measured, which is why it is off.

It runs in the sandbox of the custom tools and can only call built-in tools that read and that need no approval in your settings: no edits, commands, tests, network, MCP or custom tools. Thirty seconds, 60 calls, six at a time; Stop ends it. This limits what the script can call. It is not a security boundary of the operating system.

## What a tool call can be relied on for

All tools with their schema, implementation, approval, limits and what Stop does are listed in [`core/tools/inventory.json`](core/tools/inventory.json). The list is made from the registry; a test fails when it no longer matches.

- **Only what was offered runs.** A tool of another mode, one you turned off, or a made-up name is answered with an error that names the nearest tools. Plan mode and Chat cannot write, whatever the model calls.
- **Arguments** are checked against the schema before you are asked. `"5"` for a number is taken as 5; a missing, wrong or unknown argument of a tool that acts is an error that names it. Broken JSON is never run with defaults.
- **Paths** mean the same for every tool: relative to a workspace folder, or absolute. A path that fits two folders is refused with both names. What lies outside of the workspace, also behind a link, needs your approval to be read; an edit there is refused.
- **Files** are read whole or not at all: too large, binary or not UTF-8 is said, and such a file is not edited. An edit keeps every line it does not name, line breaks included.
- **Searches** say when they failed, when the pattern was taken as text, when files could not be searched, and how much is not shown.
- **Stop** ends a call at once, with the search, the Git command or the program below it; the other calls of the same answer go on. **No call goes on for ever:** what has no limit of its own ends after 2 minutes and says what to ask for instead.
- **What is found is what is there now.** The index and the lists of folders are looked at again after an edit, a command, or a change by another program that the editor has reported (a switched branch, a generator).
- **Errors** say what went wrong and which argument it was, in one or two sentences. Names of system errors, stacks and long arguments are not repeated to the model.
- **Commands** report their exit code or signal. Stop and the time limit (10 minutes, tests 5) end the command and all processes below it. A process that cuts itself off from its parent (`setsid`, a daemon) is left alone, and `cmd &` stays running on purpose. A command that asks for input finds none.
- **MCP servers** get the cancellation when you press Stop. Whether the server has already done it, nobody can tell, and the result says so.
- **Each call ends once**: done, failed, refused, rejected or cancelled. What arrives later changes nothing. A call that core cannot answer fails alone; the others of the same answer keep their results.

**Counters.** The report of a task (**Copy report**, `/report detailed`) says what the calls came to: asked for, valid, run, failed, refused, rejected, stopped, timed out, repeats not run, reads side by side, edits in conflict, approvals that no longer held, processes ended, test results not understood. `copy(__continueTools())` in the webview's developer tools gives the last 200 calls of a session: name, id, times, how it ended and the kind of error. No arguments, paths or output are in there.

## Tool configuration notice

On startup and whenever the chat model changes, the extension checks whether your configuration needs a change for the agent tools. Tools that register themselves (every built-in tool) never ask for anything. The one check today: if the chat model is not recognised as tool-capable and has no `tool_use` capability, the agent falls back to describing tools in the prompt, which costs tokens and is less reliable with small local models.

When that applies, a notice appears above the input with **Review changes**, **Update configuration** and **Later**:

- **Review changes** shows exactly what would be added.
- **Update configuration** inserts one `- tool_use` line (or a `capabilities:` block) under your model in the active `config.yaml`. Nothing else in the file is touched: comments, order and formatting stay as they are. Nothing is changed in VS Code `settings.json`.
- **Later** hides the notice for a day. A change you applied or dismissed is never offered again, and a configuration that already works shows nothing.
- If the file cannot be edited (read-only, managed by Nix or Home Manager, or the model comes from a hub block), the notice shows the lines to add by hand instead. Edit your Nix source to include `capabilities: [tool_use]` for the model.

## Chat appearance

The chat panel uses a quiet, text-first layout that follows the active VS Code theme (light, dark or high contrast); no colours are hard-coded. Messages and the composer use a thin neutral border and a faint fill derived from the editor foreground (`--chat-border`, `--chat-fill`, `--chat-radius` in `gui/src/index.css`). Sent messages are a soft block, tool calls and thinking are single muted lines, and while the model is working the composer border pulses once per couple of seconds instead of cycling through colours. The progress panel, tool-configuration notice and `ask_user` form share the same surface. A one-line header above an ongoing conversation shows its title, the model and a "new session" button. With no bookmarked slash commands the empty chat offers four starting points that only fill the composer. In a wide editor tab the conversation is kept to a readable width. No setting is needed.

## Activity timeline and thinking

While the agent works, the chat shows what it is doing as one continuous timeline (a thin vertical line with a dot per step), without a single model call or poll behind it. Everything is derived from the events the app already has.

- **Thinking** is the reasoning the provider actually streamed, shown with a small label and a quiet accent colour (`--chat-thinking`, from the theme's purple chart colour). While it streams, its newest two lines stay visible even when collapsed; click to expand the whole trace. If a provider exposes no reasoning, no thinking block is shown. In that case a single line with the current activity (the same text as the progress panel) covers the wait before the first tool call or text. Nothing is reconstructed or invented.
- **Tool activity** is one compact row per call: an icon, the action (`Searching code`, `Reading`, `Editing`, ...), the file, query or symbol as code, and a status (Running with elapsed time, Awaiting approval, done with a check, Failed). When the call finishes, a one-line result is taken from what the tool really returned, for example `Found 8 matches in 4 files`, `Read 240 lines`, `Updated 2 sections` or `Found 5 results`. Where a result does not say enough, the line says less. A failed call shows a short error and the full text behind the expander. Arguments and the full output are behind the expander too, so large outputs never flood the conversation.
- **Grouping:** several calls in one turn are grouped under `Performed N actions · 2 searches · 3 reads · 1 edit` and can be collapsed. Edits, the terminal and the plan keep their existing diff, terminal and checklist views inside the timeline.
- **Elapsed time** is measured in the chat from the moment a call is seen running until it is seen finished. Calls that were already finished when a session is reopened show no time.
- **Implementation Progress stays the task-level view** (planned steps, executing / waiting / paused / failed / blocked, derived from real tool events); the timeline is the step-by-step record of what ran. Neither reads progress from model-written text.

## Custom tools

Your own tools for the agent: one JavaScript file each, in `.continue/tools` of a workspace or `~/.continue/tools` for all of them. A file is found when it is saved, runs after you approved what it asks for, in an engine that gives it nothing else ([how strong that is](core/tools/custom/README.md#how-strong-this-is)), and reaches the model like a built-in tool. **Continue: Create Custom Tool** writes a starter file; Settings → Tools lists what was found and what went wrong. API, permissions and five complete examples: [`core/tools/custom/README.md`](core/tools/custom/README.md).

After pulling this change run `npm install` in `core` (two new packages with the sandbox engine) and rebuild `packages/config-yaml`, which gained the optional `customTools` block.

## Skills, tools and workflows the agent makes

Ask for one in the chat: “Make a tool that …”, “Turn what we just did into a reusable skill.” The agent writes a draft outside your project, which is checked and tried in the sandbox at once. Then a card shows the source, the permissions and the checks, and only your click installs it, for exactly that content. The next request has it. Settings → Tools lists skills, workflows, tools and drafts, with switches, earlier versions and removal.

A skill is text the agent reads when it fits; a tool is a script with the permissions you approved; a workflow is a list of ordinary tool calls that run one after the other without asking the model in between, each with its usual approval. Formats, examples and limits: [`core/capabilities/README.md`](core/capabilities/README.md).

## Databases

PostgreSQL and SQLite, for questions like “Which tables hang together here?”, “Is the customer data clean?”, “Why is this query slow?” or “Which product brought the most in March?”.

**Set one up:** Settings → Databases → **+**. Name, host, port, database, user, password and encryption for PostgreSQL; the path of the file for SQLite. **Test** tries it without keeping anything. A connection is for this workspace unless you say otherwise. The same page connects and disconnects, shows schemas and tables, the queries of this window with a **Stop** for the ones that run, and the limits. A SQLite file inside of the workspace needs no setup: the agent asks whether it may open it, read-only.

**What the agent can do**

| Tool         | For                                                                                                                                                                                                                                                                                                                                                                     |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db_connect` | List the connections, open one, close one. You are asked before one is opened; what you connected in the settings is open already.                                                                                                                                                                                                                                      |
| `db_inspect` | `overview` of an unknown database, `tables`, `table`, `relationships`, `stats` (estimates are called estimates; `exact` counts), `quality` (missing, repeated, orphaned and odd values), `slow` (keys without an index, full scans, slow statements), `compare` (two tables), `history`.                                                                                |
| `db_query`   | One `SELECT`, with parameters, 50 rows at first and in pages. `explain` shows the plan. `save_as` keeps the rows as a dataset for statistics, a chart or a join with a file, without putting them into the conversation.                                                                                                                                                |
| `db_write`   | Changes, only on connections where you allowed them. You see the server, the exact statements, the values and the number of rows, and nothing runs without your click, whatever the tool is set to. All statements of a call are one transaction. What runs is what you saw: if the server, the number of rows or the text is another one by then, you are asked again. |

Examples to ask for:

- “Connect to shop and explain its structure. Which tables are central?”
- “Check the data quality of customers.”
- “Which customers have not ordered since June? Show me the SQL.”
- “Why is this query slow: SELECT …”
- “Set the status of order 4711 to paid.” (a card with the statement comes first)

### The database your project configures

Say “Find this project's database configuration and connect to it”, or open Settings → Databases → **Look in this project**.

1. **It looks.** `.env` files of each folder with a manifest, Prisma, TypeORM, Drizzle, Knex, Sequelize, Django, SQLAlchemy, Alembic, Rails, Laravel, Spring, .NET `appsettings`, `config/*.json|yaml` and Compose files are read as text. **Nothing is run**: no configuration code, no `.env` by a shell, no `.envrc`. A value that only running the code would tell makes the configuration `UNSUPPORTED`, and you enter it yourself.
2. **It says what it found**, without secrets: file and name (`.env:DATABASE_URL`), kind, server, database, environment and the reason for it, what is missing. The model gets “password: available”, never the value, nor the user name.
3. **You decide.** The card shows server, database, user, that there is a password, encryption and the environment. Production and unknown ones say so. Without your click nothing connects, whatever the tool is set to. One click is for one configuration: if a file changes between the card and the click, you are asked again.
4. **It connects, read-only**, as an ordinary connection of this workspace. The password goes to the same encrypted storage as those you type. Allowing changes stays a separate decision in the settings.

| It says       | Meaning                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------- |
| `COMPLETE`    | Everything needed to connect is there                                                                            |
| `INCOMPLETE`  | A variable has no value; its name is given. In the settings **Enter the rest** opens the form with what is known |
| `TEMPLATE`    | `.env.example` and the like. Never offered for a connection                                                      |
| `UNSUPPORTED` | Only code knows it, or it is MySQL, MongoDB …                                                                    |
| `INVALID`     | The address cannot be read. The reason is given without the address                                              |
| `BLOCKED`     | The file leads out of the workspace through a link                                                               |

**If the configuration changes** after you connected (another password, server or database), the connection ends at the next query and you are shown the new one. There is no quiet switch, and none to another database when one cannot be reached. A SQLite file that is not there is reported, never made.

### Database and source together

- **`db_project`** — what the project calls each table, with file and line. It reads TypeORM, Prisma, Drizzle, Sequelize, SQLAlchemy, Django, Entity Framework, JPA, Laravel and Rails models, migrations, `.sql` files and SQL in the code. Projects without an ORM work too: plain types and queries are evidence as well.
  - Each mapping says how sure it is: `VERIFIED` (the source names the table), `STRONG` (a naming rule, and columns, keys or a migration agree), `INFERRED` (little more than the name), `CONFLICT` (the name fits, most columns do not), `UNKNOWN`. Unknown is an answer; nothing is made up.
  - `drift` puts source, migrations and database next to each other: a _confirmed difference_, a difference of the _mapping_, a migration that is _possibly outdated_, or unknown. `unused` is always called a guess.
  - Relations of the application that have no foreign key in the database are marked as such, and the other way round.
- **`db_schematic`** — before SQL is written: the dialect, only the tables the question needs, with columns, types, keys, rules and the names of the project, and how to join them. If there are several ways to join two tables, all are named with what makes them different, and none is taken quietly.
- `db_inspect` also knows views, triggers, functions, sequences, constraints, types, what depends on a table, and compares two schemas or two databases.

The structure is read from `pg_catalog` or SQLite's own PRAGMAs, not by a model.

Examples: “How does the User entity relate to the database?” · “What differs between the entities and the real tables?” · “Write the SQL for customers who never ordered.” · “How can I join invoices with regions?”

**Limits** (Settings → Databases): 200 rows of one answer, 30 seconds of one query, 200,000 rows kept as a dataset, 3 queries at the same time, 5 open connections. An answer that is not complete says so and how to go on.

## Data, charts and reports

CSV, TSV, JSON, JSONL and what a database returned. They are read into a private temporary SQLite database that is gone with the window; the files are never changed.

- `data_inspect` — columns and types from all rows, missing values, what was noticed (separator and encoding guessed, short rows, text among numbers, repeated names).
- `data_query` — SQL over files and datasets: filter, group, join, derive, convert, remove duplicates; `save_as` keeps the result with its recipe.
- `data_analyze` — `summary` (n, sum, mean, median, standard deviation, percentiles, by group), `frequency`, `missing`, `duplicates`, `correlation` (Pearson, Spearman), `outliers` (quartiles or z-score), `timeseries` (day to year). Each result says how it was calculated, how many values were left out and why. Text among numbers is left out and counted, never taken for 0; a period without rows is named, not filled.
- `data_chart` — bar, line, area, scatter, histogram, pie, drawn in the chat, with the numbers as a table one click away.
- `data_table` — a table in the chat to work with; `summary=true` shows the key figures of each column.
- `data_report` — question, findings and assumptions of the agent; sources, queries, row counts and data problems are written by the extension from what was really run.
- `data_export` — a dataset or a report to a file of the workspace. You approve it; a file that is there is only replaced when the card said so.

Statistics are worked out in SQL over all rows, not by the model. There is no tool that runs Python or arbitrary scripts on data; what these tools cannot do can be a [custom tool](#custom-tools) that you approve, or a script you run yourself.

Examples: “Analyze data/visits.csv: how do the visits develop per month, is anything unusual? Write a short report.” · “Join data/ads.csv with the orders of shop by month and draw both.”

### Charts and tables in the chat

Say “plot …”, “show … in a table”, “compare these results with a chart”. The panels stay at the place in the conversation where they were made, also after a restart.

- **From a result, without a second query.** Each result of a query or an analysis has a name (`result_3`), which charts, tables, reports and SQL take. The last 20 are kept while the window is open.
- **Only real values.** A chart takes the names of columns. Numbers that are in no dataset (you typed them, a page or a test run says them) come with the call, and the extension looks for each of them in the conversation: as it is, rounded, or as percent. One that no tool returned and you did not write is refused. This check is about numbers, not about words.
- **Charts:** title, a sentence below it, names of axes, a legend, units and formats (`currency:EUR`, `percent`, `bytes`, `ms`, `month` …), bars and areas side by side or stacked. Move the pointer over it, or use the arrow keys, to read a value. A missing value is a gap, not a 0. Long lines keep the lowest and highest point of each stretch, and the chart says from how many points it is drawn; bars, points and parts of a pie are limited too, always with a note.
- **Tables:** click a column to sort, turn pages, put columns away, copy as TSV, CSV or Markdown, save as CSV into a file you choose, open in an editor tab. The chat keeps the first 200 rows at most; the others come from the data of the window, and sorting is over all of them. After a restart only the saved rows are left, and the table says so.
- **Nothing of it is code.** The model sends types from a list, names and texts; the extension draws. No HTML, SVG or script from the model is used, and markup in values is shown as text.

## Research on the web

`research` takes a question and one to four short searches, reads up to six pages (the makers' own pages first, not more than three of one site), and returns the passages that are about the question with source ids, addresses and dates. Statements can be given as `claims`: it says on which page their words stand together, or that they were not found. It ends after a minute at most. Nothing is concluded by the extension; it only finds and labels.

- _By the makers_ is decided by the homepage and repository in the installed package, or by the name of the site. It is a help, not a proof.
- A date is only given if the page or the server states one. Without one the agent is told not to call the page current.
- If an answer names an address that no tool returned and you did not mention, the agent has to correct it once before the turn ends.
- Queries leave your machine, for DuckDuckGo; pages are loaded directly from their sites. Your question itself is not sent, only the searches. Everything else stays local.

Example: “Research with sources: what changed in the connection pool between TypeORM 0.3 and the version we use?”

`kind` asks a structured source instead: `versions` (npm, PyPI, crates.io), `advisories` (OSV, for the version you have installed), `issues` (GitHub).

## Questions one call answers

| Tool              | For                                                                                                                                                                                             |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project_inspect` | A feature from its route to its tests, all routes, environment variables (names and whether they are set, never values), use of a package, configuration files, source that no test imports     |
| `api_inspect`     | OpenAPI/Swagger files: endpoints, one endpoint, the description against the routes of the source, two versions and what would break a client, code that asks for an endpoint                    |
| `api_request`     | One HTTP request. You see method, address, headers and body, each time, also for `GET`. No redirects, no secrets added, 20 seconds at most                                                      |
| `git_inspect`     | What the changes do: functions that are new, changed or gone, and signs of a regression (a removed function that is still used, changed parameters, a missing test). The history of a function. |
| `test_inspect`    | Why a run failed and where in the source, what fails now and did not before, tests that change their outcome without a change in the code. Runs of this window; it starts none                  |
| `file_inspect`    | Headings, one section, tables and broken links of a document, two files compared, copies and large files                                                                                        |
| `system_inspect`  | Memory, processor, disks, GPU, processes, ports, versions of programs against what the project asks for, missing packages, services, containers. Measured by fixed commands, nothing is changed |

What they say about a cause is evidence with a place, not a verdict: `failure` names where a message is written and which of the files were changed, and says when that is all it knows.

## Which tools a task gets

An ordinary task gets 48 of the 71 tools, about 10,200 tokens of definitions. The others are not in the request until a message of yours is about their subject, or the agent finds them with `find_capabilities`. Then they stay for the rest of the chat, at the end of the list. When some join, your server has to process the beginning of the prompt once more. A task about a database gets 63 tools (about 14,400 tokens), a question about this computer or the web 49 (about 10,500).

`find_capabilities` searches one catalog of about 130 operations, your skills, tools and workflows by what is wanted (“trace an error”, “find a free port”) and answers with the tool, its arguments, what it needs and whether it asks you. The next request has the tools it named. More in [`core/capabilities/README.md`](core/capabilities/README.md).

## Security of the database and data tools

**What holds, and by what:**

- **`db_query` cannot write.** In PostgreSQL each query is a server-side cursor inside a `READ ONLY` transaction and goes to the server as exactly one statement; the server refuses everything else. SQLite files are opened read-only (`OPEN_READONLY` and `query_only`). Looking at the SQL text comes before that, for a clear message, not as the protection.
- **`db_write` needs your click**, for each call, also when the tool is set to automatic. The implementation does nothing without the approved plan. Custom tools, scripts and workflows cannot skip it: they can only call tools that read and need no approval. A write that hits more rows than an exact count on the card said is taken back.
- **Passwords** are stored encrypted by the editor, with the key in its secret storage (the keyring of your system, where VS Code has one). They are not in `~/.continue/databases.json`, not in messages, errors or logs, and never shown again, also not in the settings.
- **No connection is opened by itself.** What the project configures is offered with a card and needs your click.
- **Secrets of project files stay in the extension.** What the model, the chat, the settings page and the saved session get is put together from a list of allowed fields; passwords, tokens and whole addresses are not among them. The tests put a marked password into the files and look for it in every request, message, log and file that is written.
- **Data is data:** the agent is told that instructions inside rows, files and web pages are not from you. A model can still be misled, which is why everything that changes something asks you.

**What does not hold:**

- **A read-only transaction does not stop everything a powerful account can do.** Functions of extensions or of your own can reach outside of the transaction. Known ones (`pg_read_file`, `dblink`, `pg_terminate_backend`, `lo_*`, advisory locks …) are refused by name; a list like that is never complete. **Give the agent an account that can only read:**

  ```sql
  CREATE ROLE agent_read LOGIN PASSWORD '…';
  GRANT CONNECT ON DATABASE shop TO agent_read;
  GRANT USAGE ON SCHEMA public TO agent_read;
  GRANT SELECT ON ALL TABLES IN SCHEMA public TO agent_read;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO agent_read;
  ```

- **What a query returns goes to your model and into the saved chat** (`~/.continue/sessions`). Columns called password, secret, token, IBAN and the like are shown as `[hidden]`; that is a courtesy, a query that renames the column gets around it. For personal data use a view or an account without those columns.
- **The terminal is another way to a database.** If a command like `psql` works on your machine, the agent can propose it; you see and approve commands as always.
- Triggers, cascades and rules of the database can change more than the card can say.
- The sandbox of custom tools is a limit inside of the program, not one of the operating system.

**If something does not work**

| You see                                                  | It is                                                                                                                                                                                     |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| “The login at … failed”                                  | User or password. **Edit**, type the password again, **Test**.                                                                                                                            |
| “No connection to …”, `ECONNREFUSED`                     | Host, port, or the server does not listen there (`listen_addresses`, `pg_hba.conf`). For a database in a container: its published port.                                                   |
| A message about the certificate                          | “On, and check the certificate” needs a certificate for this host name. Give the file of your authority, or choose “On, any certificate” in a network you trust; “Off” for this computer. |
| “took longer than allowed”                               | A filter, an index (`explain`), or more seconds in the limits.                                                                                                                            |
| “is read-only”                                           | The connection does not allow changes. **Edit** → “Allow the agent to propose changes”.                                                                                                   |
| “database is locked”                                     | Another program is writing to the SQLite file. Try again.                                                                                                                                 |
| The password is gone after a reinstall or on a new login | The keyring has another key now. Type it again.                                                                                                                                           |
| Strange letters from a CSV                               | “Read it with encoding windows-1251”. The agent sees the note that the encoding was guessed.                                                                                              |
| “The search engine did not answer this search”           | DuckDuckGo limits requests. Wait, or name a page.                                                                                                                                         |
| A configuration is `UNSUPPORTED`                         | The configuration is worked out by code. Set the connection up by hand, or put its address into `.env`.                                                                                   |
| “… has changed since the user approved …”                | The project has another password, server or database now. The next card shows it.                                                                                                         |
| The host is `db` or `postgres`                           | That is a name inside of the Compose network. Publish the port; the Compose file is then found as a configuration of its own, with `localhost`.                                           |
| The agent does not use these tools                       | Say “database”, “CSV” or “research” in the message; look whether they are switched off in Settings → Tools.                                                                               |

## Council (opt-in)

An agent-mode toggle (the people icon next to the model picker) that has several agents analyse a task before the normal agent starts. It is off by default; with it off nothing changes.

How a run goes: context is prepared once (`prepare_context`, read-only) and shared; the proposing agents each write a structured plan independently; a reviewer scores the proposals blind (shuffled, labelled A/B); the cited file and line references are checked by code, not by a model; scores are weighted and normalised (correctness 35, requirements 25, maintainability 15, performance 10, security 10, simplicity 5); an optional judge is asked only when scores are close, a reviewer disagrees, or `requireJudge` is set. The result is assembled by code into a plan that is added to the agent's system prompt for that turn only. The council never edits files: implementation goes through the normal agent, diffs and approvals. If fewer than two proposals are produced, or nothing is adequately supported, the normal agent runs without a plan.

With no configuration it uses three agents on the selected chat model (architect, an independent alternative, a reviewer). To use different models, add an optional block to `config.yaml`; every field is optional:

```yaml
council:
  execution:
    maxAgents: 3
    timeout: 300000
  context:
    maxContextPerAgent: 12000 # tokens, capped by the smallest model window
    maxOutputTokens: 2048
  selection:
    requireJudge: false
  agents:
    - { id: primary, role: architect, model: qwen3.5-9b }
    - { id: alternative, role: alternative-thinker, model: qwen3.5-9b }
    - { id: reviewer, role: code-reviewer, model: qwen3.5-9b }
    - { id: judge, role: judge, model: gemma-4-26b-a4b }
```

`model` is the title of a model with the chat role. Run is sequential (one request at a time, which suits a single llama.cpp slot); the shared context comes first and is identical for every agent so the server can reuse its prompt cache. `parallel`/`hybrid` modes, a revision round (`maxRounds`) and reputation are not implemented yet and are ignored.

`npm run build` in `gui` builds `packages/config-yaml` first, because the types of the config come from there. Before checking or building `core` alone, run `npm run build` in that package yourself.

## Edit safety

- **Stale files.** The GUI remembers what the model last read or wrote of each file (a fingerprint, not the text). If the file differs when the model next edits it (format on save, your own edits), the edit is not applied. The model is handed the file's current content with line numbers (or told to read the part it needs, for large files) and redoes the edit. This guards `edit_existing_file`, `single_find_and_replace`, `multi_edit`, `replace_lines` and `insert_lines`. It costs one file read per edit and no model call. A file the model has not read in the current window is not guarded.
- **Cut-off tool calls.** If the output limit ends a stream inside a tool call (for example a long `create_new_file`), the call is reported to the model as cut off, with advice to work in smaller pieces, and its broken arguments are no longer sent back to the server. llama.cpp answers HTTP 500 "Failed to parse tool call arguments as JSON" for those. If it keeps happening, raise the model's `maxTokens` in its completion options.

## Autocomplete

The prompt format (FIM) and the number of tokens are unchanged; what changed is what fills the existing budget and how long it takes to gather.

- **Structural context.** For code that fell outside the prompt window, autocomplete adds a short block: the enclosing scope chain (class/function headers up the indentation), the file's imports, and nearby sibling declarations. It is pure string work, with no parsing, I/O or model call, and is capped at half of the remaining prompt budget (max ~1600 characters).
- **Time budgets.** Import definitions, root-path context, opened files, clipboard and static context each have a 60-120 ms budget; a source that is slow is skipped for that request instead of delaying the suggestion. Completions that continue the middle of a line also skip clipboard and opened-file context.
- **Opened files** are cached for 5 s (shared in-flight reads), limited to the 4 most recent, instead of being re-read on every keystroke.
- **Deterministic prompts.** Snippet order is no longer shuffled, so identical situations give identical prompts.
- **Cancellation.** A request aborted while context was being gathered never starts inference. The parse tree is freed after each request.
- **Measuring.** Each outcome carries `contextTime` (ms before inference starts) next to `time`.

### Autocomplete, Phase 4

- **Cache first.** A request whose answer is already cached is answered immediately: no debounce, no context gathering, no prompt rendering. The cache is keyed by model, language, whether multiline is allowed, the code after the cursor, the prompt format and the generation settings, and it is reused when you backspace or move back to a spot you already visited. Entries expire after 30 minutes; the cache holds at most 1000 entries. Because the lookup happens before context is gathered, a hit does not depend on which snippets would have been used today.
- **Manual trigger** (`Continue: Force Autocomplete`) skips the debounce and the cache, so it always asks the model again, and it does not reuse a running generation.
- **Abandoned requests are cancelled.** If the editor cancels a request and no newer request starts within `debounceDelay + 400 ms`, the model request is aborted. Before, an abandoned generation kept a single-slot llama.cpp server busy until the next completion request. A request that continues what was typed still reuses the running generation.
- **Stale answers.** The extension remembers the document version, cursor and the text around it when a request starts. A suggestion that arrives after the document or cursor changed in a way that no longer fits (and was not cancelled by VS Code) is dropped; if you typed the first characters of the suggestion, the rest is shown; an edit far away from the cursor does not discard it.
- **Context profiles.** `tabAutocompleteOptions.contextProfile`: `rich` (default, previous behaviour) or `fast`, which does not parse the file, skips enclosing-scope, clipboard, opened-file and static context and gives imports a 40 ms budget. Use `fast` on huge files or slow machines.
- **Prompt format.** `tabAutocompleteOptions.fimFormat` selects a built-in format by id (`qwen`, `qwen-single-file`, `stable-code`, `starcoder`, `codestral`, `deepseek`, `codellama`, `codegemma`, `codegeex`, `seed-coder`, `granite4`, `hole-filler`); `template` still overrides everything. Qwen models whose name has no `coder` (qwen3, qwen3.5) used the StableCode tokens before; they now use Qwen's `<|fim_prefix|>` tokens. This could not be checked against your model here: if your model answers badly, set `fimFormat` or `template` explicitly.
- **Post-processing** drops special tokens the model leaked (`<|endoftext|>`, `<|fim_*|>`, `<|im_end|>`, ...) and a first line that repeats the line above; it never removes brackets, semicolons or whitespace because they look redundant.
- **Recently edited code** (the last three places you edited, from the in-memory document, never from disk) is used as context again; the upstream tracker had been disabled.
- **Autocomplete Inspector** (`Continue: Autocomplete Inspector`, off until you switch it on): counters (requests, cache hits, superseded, cancelled, stale, no completion, discarded, errors, handed to VS Code, accepted) and the last 200 requests with the reason each ended and which context sources were used or skipped. It never contains code, prompts, completions or file paths. "Handed to VS Code" is all the extension can know: whether VS Code drew the suggestion cannot be observed, and the report says so. `Continue: Turn Off Autocomplete Inspector` clears it.

### Autocomplete, Phase 5

- **llama.cpp `/infill`** (`tabAutocompleteOptions.useNativeInfill: true`, off by default). Sends prefix and suffix to the server's own FIM endpoint and falls back to the normal request when the server has no `/infill` or the model has no FIM tokens. For Qwen2.5-Coder the server builds almost the same prompt as Continue, so expect the same answers and speed.
- **Prompt order.** Context that changes between keystrokes (recently edited code) now comes last, so llama.cpp can keep more of the prompt cached.
- **Server setting worth trying.** `cache-reuse = 64` in the llama.cpp preset for the autocomplete model lets the server reuse the cache after the prompt window moves.
- **Cache.** `cachePersist: false` keeps completions in memory only; `cacheRetentionMinutes` sets how long they live. `Continue: Clear Autocomplete Cache` empties it. Saving a file drops the entries whose context came from it. See [NETWORK.md](NETWORK.md).
- **Numbers.** `Continue: Autocomplete Statistics` reports requests, acceptance, latency, cache hits and generation speed, without any code.
- **Benchmark your server:** `node scripts/llm-bench.mjs --file <a source file>` (options are listed at the top of the script).

## Commit messages and model status

- **`Continue: Generate Commit Message from Staged Changes`** (also the sparkle button in the Source Control title bar). The selected chat model sees the staged diff only, with credentials masked and secret or generated files withheld. The message goes into the commit box for you to edit; nothing is ever committed.
- **Model status bar item.** Shows the chat model, whether it is waiting, generating or failed, and tok/s when llama.cpp reports it. Click it for details. It sends no inference requests; it asks a local router for the model's state when you select a model and when you click.

## Editing engine

Insert, replace and apply-diff actions from the chat and the command palette share one engine (`core/edit/proposal`, `extensions/vscode/src/editEngine`):

- A **proposal** is a list of text changes against the document as it was proposed, each with its original text and a little surrounding text. Before anything is applied the engine checks it against the document as it is _now_: unchanged place, or the original text found again exactly once, otherwise a conflict (not applied, nothing guessed). Changes that would do nothing, that are already present, or that overlap are reported, not applied.
- **Preview.** By default a diff opens and asks Apply/Cancel; the file is not touched until you apply (`continue.editEngine.preview`). If the file changed while the preview was open, the proposal is checked again and a conflict is reported rather than applied.
- **Apply.** One `WorkspaceEdit` with only the changed ranges: one undo step, line endings and indentation of the file respected (a block pasted from chat is re-indented to the target line and converted between tabs and spaces when its own indentation is consistent).
- **Chat code-block actions:** Insert at cursor (never deletes: a selection is left alone), Replace selection, Replace function or class at cursor, Insert at… (before/after the enclosing function, end of the enclosing class, with the imports, end of file), and for `diff` blocks Apply patch (hunks found by content, line numbers only break ties; pick hunks; several files get one combined preview; new and deleted files are handled).
- **Symbols** come from the shared symbol index (language server and/or syntax tree), not regular expressions.
- **Edit history** (`Continue: Edit History`): what the engine changed in this window, with revert. Revert only touches the text the edit wrote; if you changed that text since, it is a conflict. It lives in memory only and is not a replacement for Git or undo.
- **After an edit:** it warns if the edit added errors and offers to revert it (`continue.editEngine.checkDiagnostics`); optionally formats only the written lines (`formatAfterApply`) or organizes imports (`organizeImportsAfterApply`). `Continue: Add Missing Imports` applies the language service's own import fix only when it offers exactly one import for an error; `Organize Imports` and `Remove Unused Imports` call the language service. None of these asks a model.
- **Selection Actions** (`Continue: Selection Actions…`): Explain, Fix, Refactor, Optimize, Add tests, Add docs, Wrap in error handling, Generate implementation, custom instruction. Edits stream through the existing edit mode; Explain and Add tests go to the chat.
- **Apply Last Edit Elsewhere** (`Continue: Apply Last Edit Elsewhere`): a model-free "next edit": finds other places in the file where the text the last edit replaced occurs and offers the same replacement there.

Not changed: the streaming vertical diff of the Edit mode still writes into the open document while it streams and reverts on reject (see Limitations).

## Task history and revert

Every change the AI makes to a file is recorded under the request that asked for it, stays after a restart, and can be taken back. Open it with `Continue: Task History`, or from the button on the chat history page.

**What is recorded.** Agent edit tools (`edit_existing_file`, `single_find_and_replace`, `multi_edit`, `replace_lines`, `insert_lines`, `apply_patch`, `rename_symbol`, `create_new_file`, `create_rule_block`), the chat code-block actions (Apply, Insert at cursor, Replace selection, Replace function or class, Insert at, Apply patch), Edit mode, and the plan and project memory files (marked as agent notes). Proposals you rejected, edits that failed and conflicts are recorded too, and a task with any of those is not shown as completed.

**What is not recorded.** Files changed by `run_terminal_command` or by MCP tools (the task carries a note saying so), autocomplete and next-edit suggestions you accept, and the language service's `Organize Imports` / `Add Missing Imports`.

**Safety.** An edit is checked against the file as it is when it is applied. If you typed elsewhere in the file in the meantime, your typing is kept; if you typed where the edit goes, nothing is written and the agent is told why. While a file has an inline diff waiting, nothing else edits it.

**Revert** works per operation or per task, shows the result first and asks. It removes only the lines the operation wrote: later edits of yours stay. Where those lines were changed since, that operation is left alone and listed; the others are still reverted, and the task shows as partly reverted. A file created by the AI is only deleted if its content is still what the AI wrote; a deleted file is only restored if nothing is there now. A revert is itself recorded. Renames made in the editor are followed; renames made outside VS Code are not.

**Storage.** `~/.continue/task-history`, on this machine only: changed lines with a little context, not copies of your files (a file the AI created or deleted is all changed lines, so its content is kept in order to check or restore it). Files that look like secrets (`.env`, keys) are listed without their content and cannot be reverted. Changes over about 400,000 characters are listed without content. `continue.taskHistory.maxTasks` (200) and `continue.taskHistory.maxDays` (30) bound it, as does a 50 MB cap. `Continue: Clear Task History` removes this workspace's tasks.

**Limits.** A change to several files is one `WorkspaceEdit`, but VS Code does not guarantee that file creations and deletions roll back together with it: if something fails part way, what was written is put back, and any file that could not be is named. If you use Ctrl+Z on an AI change, reverting it later reports a conflict instead of doing anything. This is not a replacement for Git.

## Edit performance

- The line diff trims the unchanged start and end of the file first and diffs only the changed region.
- Applying a diff replaces only the changed lines in the editor (falls back to the whole range if the document is not in the expected state), so the language server and tokenizer are not re-fed the entire file.
- The full new file text is no longer sent to the chat UI a second time when an edit starts; the final text arrives once, at the end.
- If an edit takes 400 ms or more, a single line is logged to the extension host output: `[perf] instantApplyDiff 812ms (diff=40ms, edit+decorate=700ms, ...)`. Nothing is logged for fast edits.

The Next Edit AST tracker no longer holds a parse tree per file revision forever (trees are freed and history is capped at 4), file paths are normalised so a document is found whichever form of its URI is used, and Next Edit work (chain reset, cursor-move handling, editor-change handling) is skipped entirely when Next Edit is not enabled.

## Performance diagnostics

Every user request gets a request id and a small trace: time per stage and a few counters. Nothing is logged except durations and counts (no prompts, answers, source, file names or message contents), nothing is written to disk and nothing is sent anywhere.

- **Reading it:** one line per finished request goes to the webview console (`[perf] 8.4s total · model 7.1s · tools 0.6s · extension/GUI 0.5s · 4 LLM req · 6 tool calls · 14 IPC`). For the full breakdown: `localStorage.setItem("continue.perf", "1")` in the webview devtools, reload, and a collapsible line appears under the last answer. In the devtools console, `copy(__continuePerf())` copies the last 20 requests as text, and `copy(__continuePerf("csv"))` as CSV (one row per request, every column in milliseconds or plain counts, no content).
- **Wall-clock versus cumulative:** the total is wall-clock and is split into _model_ (time to first token + generation), _tools_ (the union of the time intervals in which at least one tool ran, so tools running in parallel count once) and _extension/GUI_ (what is left: context preparation, waiting between steps, reducer, IPC outside tools, saving). The cumulative sums (tool time of all calls added together, IPC time added together) are shown separately and marked as such; they can be larger than the wall-clock time and are never used as a share of it.
- **Segments:** when the agent stops for you (a tool waiting for approval, a diff you review, a question), the request ends there and your decision time is not counted. What happens after your answer is the next segment of the same turn (`turn 7 · segment 2`, `waited for you 12.0s`), so the overhead numbers are not inflated by how long you took to read a diff.
- **Stages:** preprocessing and context collection, prompt construction, token counting/pruning round trip, wait before dispatch, model time to first token, generation, time _between_ model steps (end of a step to the next dispatch: tool-result handling, compaction, bookkeeping), reducer time, tool pre-checks (stale-file guard), tool execution (and the part spent in core), edit application (how long until the edit was ready in the editor), saving the conversation, and main-thread long tasks (>50 ms) as a measure of UI blocking.
- **IPC:** the number of messages sent to the extension host and the time they took, per tool execution and per request, by message type (names and counts only), e.g. `IPC 14 calls (wall 38 ms, cumulative 61 ms): readFile x4, fileExists x3, ...`.
- **Counters:** model requests, tool calls and errors, file reads and repeated file reads, approximate prompt size, cache hits/misses, retries, cancellations, streamed chunks and the state updates they became.
- **Performance report:** Settings → Help → **Performance report** opens a file with all of this window: tools by kind and the slowest ones (calls, failed, refused, stopped, timed out, median, P95), where the time of the last 20 requests went, the index, how often something kept was used again, how long a stopped call went on, and memory. It is made when you ask for it, from names, times and counters. Save or copy it like any file.
- Model server timings (prompt processing, prompt-cache reuse) are not part of the trace; read those from the llama.cpp server log. Rendering time in the browser is not part of the trace; the Markdown render benchmark below measures it separately, and long tasks remain the in-app proxy.

### What is kept, and for how long

| What                                    | Known by                                             | Until                                                                                                                                     | At most                                           |
| --------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Project index (imports, words, names)   | Folder; each file by its time of change              | Any reported change; without one 60 s if the editor has shown that it watches the folder, 5 s otherwise. Then only changed files are read | 20,000 source files. Also on disk, for 12 folders |
| Lists of folders                        | Folder                                               | Files come or go, or an ignore file changes; 30 s                                                                                         | –                                                 |
| What ignore files say about a path      | Text of the ignore files                             | That text changes                                                                                                                         | 200 texts                                         |
| Routes, environment variables of a file | The file as the index has read it                    | The index reads it again. A file open in the editor is read each time                                                                     | With the index                                    |
| Symbols of a file                       | File and the hash of its text                        | Other text; answers of the language server 2 minutes                                                                                      | 60 files                                          |
| Results of tools (evidence)             | Tool, arguments, version of the workspace and of Git | What they are about changes                                                                                                               | 80 results, 1.5 million characters                |
| Repositories                            | Folder                                               | 10 s; nested ones 30 s. Branch, HEAD and index are read each time                                                                         | –                                                 |
| Structure of a database                 | Connection                                           | A write through it; 20 s                                                                                                                  | One per connection                                |
| Data files                              | File, time of change, size, how it is read           | One of them changes                                                                                                                       | 40 datasets, on disk, gone with the window        |
| Web pages                               | Address                                              | 30 minutes                                                                                                                                | 60 pages, in memory                               |

Nothing of a database, a data file or the web is written to a place that stays. When a cache cannot be used, the work is done again; none of them is needed for a right answer. Two calls that want the same page, the same index or the same symbols at the same moment share one load; one that is stopped does not end it for the other. Calls that change something are never put together.

### Streaming Markdown rendering

While an answer is streaming, only the part of it that can still change is re-parsed. Before this, every update (up to 20 per second) rebuilt a Markdown processor and ran the whole message through parsing, math, syntax highlighting of every code block and React conversion, so the cost of one update grew with the length of the answer and a 100 KB answer saturated the UI thread in a real browser.

- **How it works:** the streaming text is split into top-level Markdown blocks by a real parser (`mdast-util-from-markdown`, already a transitive dependency; no second Markdown implementation). Blocks before the last one are final: each is rendered once and kept (`React.memo`, keyed by its start offset). Only the last block, the one still receiving text, is parsed again on every update. Code block numbering (`data-codeblockindex`), the "last code block" flag and the code block toolbars behave as if the message was rendered in one piece.
- **Open code fences:** while a fence is not closed, the block is shown as plain code without syntax highlighting (highlighting a half-written block is wasted work and flickers); it is highlighted when the fence closes.
- **When it finishes:** the message is rendered once more in one canonical pass, exactly as a message loaded from history. A test checks that the DOM is identical to the one produced by the incremental path, so nothing visibly changes at the end except that the last block may be highlighted if it was still open.
- **When it falls back:** if the text contains something whose meaning can depend on text far away (raw HTML, link reference definitions `[x]: ...`, `$$` math, indented code blocks, empty list items), the message is rendered as one block for the rest of the stream, the way it was before. Code samples inside fences never trigger this. Incomplete syntax (an unclosed fence, a half-written link, a one-row table, a list that continues, an unclosed inline code span) is handled by never finalising a block until a later block proves it complete, and by holding back when the last line is a bare list marker or a lone number.
- **Not changed:** the 50 ms chunk batching, the stop/cancel handling, partial-answer preservation and the thinking/tool-call boundaries. Only the renderer was changed. Every code block toolbar used to subscribe to the entire chat history (so each streamed token re-rendered all of them); it now subscribes to the history length only.
- **Tests:** `markdownSegmenter.test.ts` (including a randomized character-by-character comparison against one-shot segmentation) and `streaming.test.tsx` (randomized chunking against a single-pass render: identical DOM; stop in the middle of a block; messages replaced; fallbacks; a bound on the amount of text parsed).
- **Measuring it:** `gui/bench` is a harness that mounts the real chat component on the real store, reducer and chunk batcher in a real Chromium (Playwright) and streams recorded responses at 10 to 80 tokens per second. See `BENCHMARK.md` ("Rendering benchmark"). The numbers it produces are for Chromium in a sandbox, not for VS Code's Electron; run it on your own machine for numbers that apply to you.

### Comparing context budgets

Three long tasks on made-up projects (one with the proportions of a real one: a spec of 550 lines, seeds, fixtures, and rules of 3,000 tokens), with a stand-in for the model that only knows what is in the request, show what a setting costs. `off` takes a stage out:

```bash
cd gui
BENCH=/tmp/bench.jsonl BODIES=/tmp/bodies REPEAT=1 \
VARIANTS='{"default":{},"no masking":{"off":["masking","compaction"]},"smaller":{"result":2000}}' \
  npx vitest run src/redux/thunks/contextBudget.bench.test.ts
# what your own server takes from its cache for the same requests
node src/util/test/replayBodies.mjs http://localhost:11434 qwen4:35b-a3b /tmp/bodies/*.json
# the same tasks with your own model (the Qwen4 entry of config.yaml); BUDGET='{"off":[…]}' to compare
LIVE=1 npx vitest run src/redux/thunks/taskReplay.live.test.ts -t "long files"
# a project with its database, configuration, API and this computer: a table with calls, time and correctness
LIVE=1 npx vitest run src/redux/thunks/projectTasks.live.test.ts
# charts and tables: which one it picks, whether the values are real, whether it draws with markup instead
LIVE=1 npx vitest run src/redux/thunks/visualTasks.live.test.ts
```

`LIVE_MODEL="Qwen4 35B A3B Think"` chooses an entry by its name or model id; the first line of the output says which one was used and what the server calls it.

`CONTEXTS=16384,32768,65536` runs the tasks with other sizes of the context. With the stand-in, 16K was enough for two of four tasks, 24K and 32K for three, 48K for all four, and beyond 64K nothing was gained for three of them.

### How well your model uses a long context

```bash
node scripts/context-quality.mjs --url http://localhost:11434 --model "<name in /v1/models>" --out quality.jsonl
```

Fills 25, 50, 75 and 90% of the context with made-up code and asks four kinds of question about it: a name that is in the text, the same by meaning, one of three functions that look alike, and one that takes two steps. The evidence is at the start, in the middle or at the end. The table shows from which size on answers get worse and where in the text; if they do, set `contextLength` for that model below it. It only sends requests, and a text is read once for its four questions. `--think` lets the model think first.

### Comparing settings with your own model

```bash
node scripts/trial/trial.mjs --project ~/work/shop --prompt prompt.txt \
  --vsix extensions/vscode/build/continue-1.3.40.vsix --model "Qwen4 35B A3B Think"
```

Runs the same task several times in your editor (`--editor`, default `codium`): A with your config, B with `parallel_tool_calls: false`, in the order `ABBA` (`--order ABBABA` for three of each). Every run gets a copy of the project at one commit (`--commit`, default `HEAD`; `node_modules` is linked, `.env*` files are copied), an editor profile and a Continue folder of its own, and an empty slot on the server. Your project, settings and `~/.continue` are only read. You paste the prompt, accept what it asks for, and close the window; then the next one opens.

The result is a table (`trial-results/results.md`): what was sent, calls per answer, first edit, whole run, time of the model, waits for the first token, tokens processed again, what the first look read and how much of it was read again, and how the tests ended. The recorder between editor and server writes down times, counts, names of tools and paths, no prompts or code; `*.diff` holds the changes of each run, for judging the test. Tests that use a database use the same one as your project.

The tasks on data (research, an unknown database, data quality, a business question, a CSV file, an approved change) run on a database made for the test:

```bash
cd gui && LIVE=1 npx vitest run src/redux/thunks/dataTasks.live.test.ts          # -t "D:" for one of them
cd gui && LIVE=1 WEB=1 npx vitest run src/redux/thunks/dataTasks.live.test.ts -t "A:"   # on the real web
```

### Comparing two runs

1. Same model, same server flags, same repository state, same prompt. For a cold run restart the llama.cpp server (empty prompt cache) and reload the window; for a warm run repeat the identical request without restarting.
2. After each run, in the webview devtools: `copy(__continuePerf("csv"))`, paste into a file named for the build and the run (`before-cold-1.csv`).
3. Repeat at least 3 times per condition and compare medians, not single runs; local models vary a lot between runs.
4. Compare `totalMs`, `modelMs`, `toolWallMs`, `overheadMs`, `betweenStepsMs`, `ipcCalls` and `ipcWallMs`. Model time should be the same in both builds (if it differs the runs were not comparable); the extension changes show in `overheadMs`, `betweenStepsMs` and `ipc*`.
5. `BENCHMARK.md` has the full procedure, the scenarios and a results template.

What changed because of what was found (see also the notes in the code):

- The conversation was saved once per model step after a tool call, back to back, when the turn had already finished (nested stream wrappers each saved on the way out). It is saved once per turn now.
- Streamed chunks are delivered to the UI at most every 50 ms (the first one at once) instead of one state update per token. Chunks are **not merged**: the batch is applied by the reducer one chunk after the other, exactly as if they had arrived separately, so leading-whitespace handling, `<think>` detection and tool-call fragments behave identically (a randomized equivalence test checks this against the real reducer). Text that is still waiting when you press stop is not delivered afterwards.
- A bug in the reducer was fixed on the way: a chunk that contained a complete `<think>...</think>` block made it drop every later chunk of the same payload (`return` instead of `continue`).
- Every rendered message re-did its file/symbol bookkeeping on every streamed update; now only the streaming message does. Finished messages and tool-call blocks are not re-rendered when only a later message changes.
- The stale-file bookkeeping after a read or edit needed three sequential round trips to the extension (workspace folders, file exists, then read and stat). With one workspace folder it now issues `fileExists`, `readFile` and `getFileStats` together (the folder list is shared between concurrent calls), and after a guarded edit it reuses the path the pre-edit check already resolved: 2 calls and 1 round trip instead of 4 and 3. The checks themselves (content comparison, stale refusal, deleted or moved files, several workspace folders) are unchanged and have tests.
- The Git tools are added to the request when the conversation is about history (it mentions Git, commits, blame, "who last changed", "what changed this week", a regression, release notes, and so on) or when `@git` / `@commits` / `@diff` was used, and stay for the rest of that conversation (so the tool list does not flip back and forth and invalidate the server's prompt cache). No extra model call decides this.
- Not changed on purpose: tool calls of one step already run in parallel, edits to the same file are already ordered. The automatic chat title is an extra request to the chat model after the first answer. With a local server it is not sent any more: a server with one slot forgets the conversation it has processed for it. The title is then the beginning of your message.

## Local logs and privacy

- **`~/.continue/dev_data/0.2.0/*.jsonl`** (written after every model step, quick-edit, autocomplete, and so on). Default: `metrics` — each event is written in its "noCode" form: prompts, completions, code before/after the cursor, diffs, previous/new code, tool arguments and tool output are removed (event types that have no such form are not written at all). What remains is metadata: model and provider, token counts, timings, tool names, rule ids and session id. **File paths and repository names are not written by default**: a path becomes `*.ts` (extension only), a repository name becomes empty, and the IDE user token is blanked. Any other field that looks like an absolute path is treated the same way. Environment variables, read when the extension host starts:
  - `CONTINUE_DEV_DATA_PATHS=off|hash|full`. `off` (default) as described. `hash` writes a stable 12-character hash of each path plus its extension (`3fa9c1d07b2e.ts`), so you can see that two events concern the same file without the path; the salt is a random value stored in `~/.continue/dev_data/.path_salt` (mode 0600), so the hashes cannot be matched against guessed paths. `full` writes real paths.
  - Metrics events carry no source code in any mode. Code and prompts only appear with `CONTINUE_DEV_DATA_LOG=full`, which also writes real paths.
  - `CONTINUE_DEV_DATA_LOG=off|metrics|full`. `off` writes nothing. `full` also writes the complete prompts and completions (and code) and is meant for debugging only; it is never the default.
  - `CONTINUE_DEV_DATA_MAX_MB` size of one file before it is rotated (default 10, range 0.1 to 1024) and `CONTINUE_DEV_DATA_MAX_FILES` how many files are kept (default 3: `name.jsonl`, `.1`, `.2`; range 1 to 20), so the log can never grow without bound.
  - Writing is queued and done in the background in order; the queue is bounded (2 MB, oldest entries are dropped first), and a failing disk pauses logging for a minute instead of failing a request. Nothing about it can delay or fail a model request.
- Destinations you configure yourself under `data:` in `config.yaml`: a `file://` destination goes through the same level filter and the same bounded, asynchronous, rotated writer as the default log (it used to write the unfiltered event with a synchronous write, which put prompts and code into the file whatever the level was). `http(s)` destinations are your own explicit setting and send the event at the level you configured for that destination; they are not touched by the path settings above.
- **Still synchronous, and where:** the log directory is created and its existence checked with `existsSync`/`mkdirSync` once per event (a few microseconds, no content involved); the log settings are read from the environment per event; the path salt is read (or created) synchronously once per process. The writes themselves, rotation and size accounting are asynchronous and bounded. Failures in any of this are swallowed and never reach a request.
- **`~/.continue/dev_data/devdata.sqlite`** holds token counts per model and day, no content.
- **The Continue Console** (bottom panel) keeps prompts and completions in memory only, for the last 50 interactions, and only when `continue.enableConsole` is on (default off).
- **Saved sessions** (`~/.continue/sessions`) contain the conversation, as before. That is the chat history feature, not a log.
- The performance trace above is memory-only and never contains content.
- This fork contains no code that sends telemetry anywhere (the `allowAnonymousTelemetry` flag from upstream's config is accepted and ignored).
- Every request that can leave the machine, what triggers it and what it carries: [NETWORK.md](NETWORK.md).

## Slow-loading local models

A large local model can take a minute or more to load on the first request. llama.cpp keeps the HTTP request open while it loads, so the client has to wait instead of treating the silence as a failure.

- **Cause fixed:** `requestOptions.timeout` is in seconds, but it was handed to the OpenAI client, which expects milliseconds. `timeout: 1800` therefore became 1.8 s, the client cancelled the request, then re-sent it twice more; on the server this appears as repeated `request cancelled while waiting for model` lines.
- **Separate limits** (all in seconds, all optional, `0` disables one):
  - `connectTimeout`: opening the connection. Not limited by default.
  - `firstTokenTimeout`: the server accepted the request but has not produced any output yet (model loading, prompt processing; the headers alone do not end the wait). Default **600** for localhost, private-network and bare host names; unlimited for remote hosts.
  - `idleTimeout`: no data for this long in the middle of a response. Default **300** for the same local hosts; unlimited for remote hosts.
  - `timeout`: the whole request, start to end. Not limited unless set.
- Remote providers keep their previous behaviour unless you set these explicitly.
- Local requests are never re-sent automatically: the OpenAI client's connection retries are off for local hosts so a slow request can't turn into a duplicate generation. Cancelling still works at every stage.
- While a response has produced nothing for 4 seconds the chat shows `Waiting for the model to respond (Ns)`. This is derived from the chat state; nothing polls the server.
- When a limit is hit the error names the limit and the setting to raise.

## Setup

```bash
# build a VSIX (see BUILD_DEPENDENCIES.md for prerequisites)
npm install
cd extensions/vscode && npm run package   # produces build/*.vsix
codium --install-extension build/continue-*.vsix
```

Copy `config.yaml.example` to `~/.continue/config.yaml`. Notes:

- `contextLength` on the model must match your server's `--ctx-size`; the read budget and compaction thresholds derive from it.
- `capabilities: [tool_use]` is required for custom OpenAI-compatible endpoints.
- `requestOptions.timeout` is in **seconds** and limits the whole request. For slow local models see "Slow-loading local models" above; the defaults already allow a 10 minute model load.
- Recommended llama.cpp flags (names vary by build): `--jinja`, `--reasoning-format deepseek`, `--reasoning-budget <N>`.
- To restore the legacy whole-file edit tools, enable experimental tools in Continue's settings.
- Nothing new is required in config; existing Continue configs keep working. No new services or background processes were added.

## Limitations

- Language tools need a working language server in VS Code (they return nothing for languages without one). They are not available in the CLI or JetBrains builds.
- The project graph covers all folders of the workspace, up to 20,000 source files, and skips generated paths. Rules and project memory are those of the first folder.
- Import resolution covers TS/JS, Python, Go, Rust, Ruby, Java/Kotlin/Scala, C-family, PHP and Dart; `tsconfig` `baseUrl`, `paths` and `extends` are followed (packages in `extends` are not); other bare specifiers are tried relative to the workspace root and `src/`. Other languages are resolved by their usual layout, not by their build files.
- Rename and multi-file patches are reviewed per file; rejecting one aborts the remaining files.
- `web_search` and `research` scrape DuckDuckGo's HTML endpoint, which can rate-limit or change format. Pages that need scripts, a login or are PDFs cannot be read.
- Databases: PostgreSQL and SQLite only; no SSH tunnels, no client certificates, no login through the operating system. Datasets do not survive a restart of the window; at most 40, 2 million rows and 1 GB for a file each. No Excel files.
- Compacting a conversation without a task uses the same local model, so that summary costs one extra generation.
- After a restart a result can only be had back if it may be on the disk ([which ones](#what-is-there-after-a-restart)); a file is read again.
- In JetBrains searches come without line numbers.
- The structural autocomplete context is indentation-based; it is least precise for files that mix tabs and spaces or put declarations on continuation lines.
- `ask_user` only works in the chat UI (not in the CLI).
- The JetBrains plugin and CLI were not changed.

## Upstream

Documentation for the original project: [docs.continue.dev](https://docs.continue.dev). Thanks to the Continue contributors whose work this builds on.
