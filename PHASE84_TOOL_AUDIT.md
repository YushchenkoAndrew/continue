# Phase 8.4: what was there, and what is built on it

Checked in the source at `ac7b214` (branch `base78f`, clean tree) before anything was changed. The complete list of tools, made from the registry itself, is `core/tools/inventory.json`; a test compares the two.

## The tool architecture

| Part                            | Where                                                                   | What it means for new tools                                                                                                        |
| ------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Names                           | `core/tools/builtIn.ts`                                                 | One enum; also the groups that a mode allows                                                                                       |
| Definitions and schemas         | `core/tools/definitions/*`, listed in `core/tools/index.ts`             | Everything the model reads about a tool                                                                                            |
| Dispatch                        | `callBuiltInTool` in `core/tools/callTool.ts`                           | One `case` for each tool; arguments are checked against the schema first (`toolArgs.ts`)                                           |
| Modes                           | `gui/src/redux/selectors/selectActiveTools.ts`                          | Chat: Git only. Plan: `readonly` tools. Agent: all that are switched on                                                            |
| Size of the list                | `core/util/toolBudget.ts`, `offeredTools` in the chat                   | Decided once for a conversation, only gets longer, so the server's prompt cache stays valid                                        |
| Policy                          | `defaultToolPolicy`, `evaluateToolCallPolicy`, the settings of the user | Decides whether the user is asked                                                                                                  |
| Approval                        | `core/tools/approval/*`                                                 | For what changes something: core makes a frozen plan, the card shows it, the approval names it by id and fingerprint, it runs once |
| Stop                            | `tools/cancel` in `core/core.ts`                                        | Each long-running tool registers its own cancel                                                                                    |
| Results                         | `ContextItem.content` for the model; `testResult` for the chat only     | The same split serves tables and charts                                                                                            |
| Custom tools, `run_read_script` | `core/tools/custom/*`, `core/tools/script/*`                            | QuickJS in a worker. They reach only built-in tools that are `readonly` and need no approval                                       |

48 tools are offered by default (about 8,400 tokens); 11 more are off or only for older configs.

## What was asked for, and what existed

| Capability                      | Before                                                                                   | Decision                                                                           |
| ------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Web search                      | `web_search`: DuckDuckGo's HTML page, domains, installed version of a library            | Extended: recency, purpose, source ids, time of the search                         |
| Reading a page                  | `fetch_url`: public addresses only, no scripts run, paged by character                   | Extended: outline, section, find, code, links, a cache                             |
| Multi-step research             | Missing                                                                                  | `research`: a fixed number of searches and pages, no loop                          |
| PostgreSQL                      | `@postgres` context provider (password in the config, no tools, no limits)               | Not reused: it builds SQL from strings and dumps rows. The `pg` package it uses is |
| SQLite                          | `sqlite3` for the extension's own index and statistics                                   | The package is reused, nothing else                                                |
| Secret storage                  | `ide.readSecrets` / `writeSecrets`: AES-256-GCM file, its key in VS Code's SecretStorage | Used for passwords                                                                 |
| Data files                      | Missing (`read_file` returned lines of a CSV)                                            | New                                                                                |
| Charts                          | Mermaid only (no scatter, no histogram, own syntax to get wrong)                         | A small SVG component for results                                                  |
| CSV library, statistics library | None                                                                                     | Not added, see below                                                               |

## Architecture

```
model ── db_connect, db_inspect, db_query ──┐            ┌─ postgres.ts (pg)
      ── db_write (plan, approval) ─────────┼─ manager ──┤
settings: Databases ── db/* messages ───────┘   limits,  └─ sqlite.ts (sqlite3)
                                                history, cancel
                                                  │ save_as
model ── data_inspect, data_query, data_analyze,  ▼
         data_chart, data_export, data_report ── datasets (a private, temporary SQLite database)
                                                  ▲ csv, tsv, json, jsonl

model ── web_search, fetch_url, research ── pages (cache) + sources (ids)
```

1. **Few tools with a parameter, not one for each question.** Eleven `db_*` names were suggested; four tools do all of it (`db_inspect what="tables"`, `"table"`, `"relationships"` …). Every schema costs tokens in each request, and a small model picks better from a short list.
2. **SQL is the language of transformations.** Filtering, joining, grouping, deriving and removing duplicates are one tool (`data_query`) over a scratch SQLite database instead of a dozen operations with their own syntax. The model knows SQL, the text of the query is the reproducible recipe, and rows never pass through the conversation. This is also why no separate script runtime is added: `run_read_script` can already call these tools.
3. **What SQLite cannot do** (median, percentiles, deviation, correlation, outliers) is `data_analyze`, with the definition of each statistic in its result.
4. **No new packages.** `pg` and `sqlite3` ship with the extension already. CSV is parsed by about 100 lines with their own tests.
5. **Reading and writing are different code.** Reading goes through a read-only transaction or a file handle that was opened read-only, so the database refuses a write whatever the SQL says. Writing exists only in `db_write`, only for a connection the user has allowed it for, and only as an approved plan.
6. **Tools are offered by subject.** Database and data tools join the list when the conversation is about them, and then stay.

## What cannot be checked here

No Qwen4 model, no VSCodium and no access to public websites from the machine this is built on. PostgreSQL 16 and SQLite are real in the tests.
