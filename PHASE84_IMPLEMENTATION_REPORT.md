# Phase 8.4: research, databases and data analysis

Built on `ac7b214` in the existing checkout (branch `base78f`). What was there before is in `PHASE84_TOOL_AUDIT.md`; how to use it is in the README (Databases · Data, charts and reports · Research on the web · Security of the database and data tools).

**In short:** eleven new tools and two extended ones, a settings page for databases, tables, charts, reports and sources in the chat, and approval cards for every change of a database. Tested against real PostgreSQL 16 and SQLite and in a real VS Code (code-server). **Qwen4: NOT RUN**, there was no way to your computer from here. **Real web searches: NOT TESTED**, the machine this was built on has no access to public websites; those tests use pages written for them.

## 1. What existed

`web_search`, `fetch_url`, encrypted secrets (`ide.readSecrets`), the approval by frozen plans, `pg` and `sqlite3` as packages. No database tools, nothing for data files, no charts of results.

## 2. What was built

| Area            | Tools                                                                                      | Where                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Databases       | `db_connect`, `db_inspect`, `db_query`, `db_write`                                         | `core/database/`, `core/tools/implementations/database.ts`                                           |
| Data            | `data_inspect`, `data_query`, `data_analyze`, `data_chart`, `data_report`, `data_export`   | `core/datasets/`, `core/tools/implementations/data.ts`                                               |
| Research        | `research`; `web_search` and `fetch_url` extended                                          | `core/tools/web/`, `core/tools/implementations/webResearch.ts`                                       |
| Interface       | Settings → Databases; panels for tables, charts, reports, sources; cards for write, export | `gui/src/pages/config/sections/DatabasesSection.tsx`, `gui/src/components/data/`, `ApprovalCard.tsx` |
| Offering        | Tools by subject, guidance in the system message                                           | `core/util/toolBudget.ts`, `core/llm/defaultSystemMessages.ts`                                       |
| Checked answers | An address in an answer that no tool returned is sent back once                            | `gui/src/util/citations.ts`                                                                          |

Two things of the existing agent were changed because of it:

- **Stop** was only passed on for tests, commands, scripts and servers. It now reaches every call that runs. The editor test found that a query went on in PostgreSQL after Stop.
- A request about rows and numbers (“in the database …”, “data/visits.csv”) is no longer judged by whether project files changed.

## 3. Architecture and registration

Names in `core/tools/builtIn.ts`, schemas in `core/tools/definitions/{database,data,webResearch}.ts`, one `case` each in `callTool.ts`, `inventory.json` regenerated and compared by a test. Reading tools are `readonly` and work in Plan mode as well. `db_write` and `data_export` are plans (`core/tools/approval`), like commands and new files.

## 4. Drivers and parsers

- **PostgreSQL:** `pg`, which was a dependency already. Pool per connection, server-side cursor for reads, extended protocol so that the server itself refuses a second statement, cancel through `pg_cancel_backend`.
- **SQLite:** `sqlite3`, also there already. A handle of its own for each query, opened read-only, ended with `interrupt`.
- **CSV, TSV, JSON, JSONL:** own parser (streaming, quotes over the borders of pieces, encodings, separators). No new package was added.
- **Statistics:** SQL with window functions in a private temporary SQLite database.

## 5. Security and permissions

- Reads cannot write: `READ ONLY` transaction, or a file opened read-only. The look at the SQL text only gives the clearer message.
- Writes: only on connections the user has allowed them for; each with a card with server, exact SQL, values and rows; never automatic, whatever is set; approved plan runs once; server, address and number of rows are compared again; more rows than counted are taken back; one transaction for all statements.
- Custom tools, scripts and workflows cannot reach `db_write`, a new connection or an export (tested with all policies set to automatic).
- Passwords: only in the editor's encrypted storage. The editor test searched all files of the profile for the password: not found.
- **Not a boundary:** functions that reach out of a read-only transaction are refused by a list of names, which is not complete; hidden columns can be renamed by a query; the terminal remains another way. A database account that only reads is the real limit, and the README has the SQL for it.

## 6. What it can do

As the spec lists it, with these decisions: four `db_*` tools with a parameter instead of eleven; transformations are SQL (`data_query`) instead of a dozen operations; no Python and no unrestricted script tool. `run_read_script` (off by default) can call the reading tools.

## 7. Tests

| Suite                                                                                          | Before (8.3)                       | Now                                                   |
| ---------------------------------------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------- |
| core, vitest                                                                                   | 2,762 passed                       | 2,970 passed, 40 skipped                              |
| core, jest                                                                                     | 838 passed, 19 failed (cloud APIs) | the same, the same 19                                 |
| chat                                                                                           | 735 passed                         | 760 passed, 37 skipped (31 before, 6 need your model) |
| extension                                                                                      | 120 passed                         | 120 passed                                            |
| Real VS Code, earlier scenarios (cards, edits, Stop …)                                         | all passed                         | all passed                                            |
| Real VS Code, databases: add, test, query, chart, write, reject, report, export, Stop, restart | –                                  | 24 of 24 checks                                       |

- PostgreSQL tests start a server of their own in a temporary folder and are skipped where none is installed. No existing database is ever used.
- Scenarios A to F run as scripted replays: the model's steps are written, everything else is real. They show that the way works, not that a model finds it.
- One full core run failed in 59 autocomplete tests because several test files share `/tmp/testWorkspaceDir` and one removed it; these files were not changed, passed alone and in the next full run.
- Bugs these tests found, all fixed: SQL without parameters left the read-only transaction in PostgreSQL; a count for the card was wrong with `?` parameters; columns named like numbers changed their order; a stop between two statements was lost.

## 8. Qwen4

**NOT RUN.** No other model was used instead. The six scenarios are ready for your model; the database is made for the test in a temporary folder:

```bash
cd gui && LIVE=1 npx vitest run src/redux/thunks/dataTasks.live.test.ts
cd gui && LIVE=1 WEB=1 npx vitest run src/redux/thunks/dataTasks.live.test.ts -t "A:"
```

At the end it prints a table: correct or not, calls, different calls, failed ones, tools used, seconds, prompt tokens and how many came from the cache. For `db_write` it checks that nothing changed before the approval and only one row after it. Checked here only: llama.cpp accepts a request with the new schemas (with a model of random weights).

## 9. Performance and context

- Tool definitions: 48 tools as before for a task on code. Databases and data add 10 tools and 1,890 tokens, `research` 190, the guidance 250 (own estimate). They join with the first message about it, or through `find_capabilities`, and stay; at that moment the server reads the prompt once from the beginning.
- A CSV with 500,000 rows (21.5 MB): read in 4.1 s, summary 1.2 s, group by 0.2 s, time series 0.5 s, on this machine.
- The rows of a result are cut to the result budget, with the `offset` to go on.

## 10. Limitations

- PostgreSQL and SQLite only; no SSH tunnel, client certificate or login through the operating system. SSL options were not tested against a server with certificates.
- No Excel, no Parquet. Datasets are gone with the window.
- `research` picks passages by words, not by meaning. That words stand together is no proof; the tool says so.
- DuckDuckGo may refuse or change its page. Pages that need scripts or a login, and PDFs, are not read.
- Not tested: VSCodium, NixOS, Windows, macOS, JetBrains.
- Numbers in the `findings` of a report are the model's. Sources, queries, row counts and charts are not.

## 11. What is left

1. Run the six scenarios with your Qwen4 and look at tool choice and SQL. Descriptions and guidance were written without having seen it use them.
2. Try `research` on the real web.
3. If they are missed: Excel files, MySQL, SSH tunnels, saved queries.
