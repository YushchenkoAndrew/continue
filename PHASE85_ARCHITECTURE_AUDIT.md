# Phase 8.5: what was there, and what is built on it

Checked in the source at `1d9a99e` (branch `base78f`, clean tree, all of Phase 8.4 in it) before anything was changed. The complete list of tools is `core/tools/inventory.json`, made from the registry and compared with it by a test.

## Existing

| Area                    | Where                                                                                 | State                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Database drivers        | `core/database/postgres.ts`, `sqlite.ts` behind `driver.ts`                           | Read-only transactions or files, cursor, cancel, limits                                                              |
| Connections             | `core/database/manager.ts`, `store.ts`, passwords through `ide.writeSecrets`          | Set up by hand in Settings → Databases; SQLite files of the workspace by path                                        |
| Introspection           | `Driver.schemas/tables/table/foreignKeys`, `inspect.ts`, tool `db_inspect`            | Tables, columns, keys, foreign keys, indexes, checks, sizes, estimated and exact counts, from `pg_catalog` or PRAGMA |
| Queries, writes         | `db_query`, `db_write`                                                                | Parameters, pages, plan; writes as frozen, approved plans                                                            |
| Data analysis           | `core/datasets/*`, six `data_*` tools                                                 | Complete                                                                                                             |
| Research                | `web_search`, `fetch_url`, `research`                                                 | Complete but for structured sources (security advisories, registries)                                                |
| Custom JavaScript tools | `core/tools/custom/*` (QuickJS in a worker)                                           | Permissions declared in the file and approved                                                                        |
| Skills, workflows       | `core/capabilities/*`, `read_skill`, `run_workflow`                                   | Draft → checks → preview → approval → install, with versions                                                         |
| Tool registration       | `builtIn.ts`, `definitions/*`, `index.ts`, `callTool.ts`                              | One name, one schema, one `case`; arguments checked against the schema                                               |
| Which tools are offered | `core/util/toolBudget.ts`, `offeredTools` in the chat                                 | By subject, by patterns on the user's words, or after `find_capabilities`                                            |
| Discovery               | `find_capabilities`                                                                   | Searches skills, custom tools and workflows; knows three subjects of built-in tools by a pattern                     |
| Permission and approval | policies per tool, `core/tools/approval/*`                                            | Enforced in core when a call runs, not by the description                                                            |
| Context budget          | `readBudget.ts`, `toolBudget.ts`, `contextBudget.ts`                                  | Results are cut to a share of the context                                                                            |
| Evidence and task state | `taskLedger.ts`, `evidence.ts`, `taskStore.ts`                                        | Plan, handoff, milestones, reuse of results with invalidation                                                        |
| Project intelligence    | `project_map`, `dependency_graph`, `prepare_context`, language server tools           | Overview, entry points, imports, callers, implementations, definitions, references                                   |
| Git                     | nine read-only `git_*` tools                                                          | Status, log, show, diff, history of a file, blame, search in messages and code                                       |
| Tests                   | `find_tests`, `run_tests`, `run_checks`                                               | Structured results of five runners; nothing compares two runs                                                        |
| Interface               | Settings: Databases, Tools (capabilities, custom tools); panels and cards in the chat | Reused                                                                                                               |

## Incomplete or missing

| Wanted                                                                                                 | Before                                        | Decision                                                                      |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------- | ----------------------------------------------------------------------------- |
| What the project calls a table, and which code uses it                                                 | Missing                                       | **New**: `core/database/project/`, tool `db_project`                          |
| Drift between code, migrations and database                                                            | Missing                                       | **New**: `db_project what="drift"`                                            |
| Schematic for a task, join paths                                                                       | `db_inspect what="overview"` gives everything | **New**: `db_schematic`                                                       |
| Views, triggers, functions, sequences, unique constraints, dependencies                                | Missing                                       | `db_inspect` gets them: same tool, same connection, deterministic SQL         |
| Two schemas compared                                                                                   | Only rows of two tables                       | `db_inspect what="compare_schemas"`                                           |
| Connection from the project's configuration                                                            | Missing                                       | Phase 8.5.1, see `PHASE851_AUDIT.md`                                          |
| Callers, implementations, entry points, related tests, checklist, handoff, history of a file           | There under other names                       | **Not duplicated.** The catalog leads to them                                 |
| Feature traced from route to test, routes, environment variables, use of a package, code without tests | Missing                                       | **New**: `project_inspect`                                                    |
| Changes explained, line of code traced to its commit                                                   | Pieces (`git_diff`, `git_search_commits`)     | **New**: `git_inspect`, over the same hardened Git                            |
| Two test runs compared, flaky tests, an error traced to the code                                       | Missing                                       | **New**: `test_inspect`; the results of `run_tests` are kept for the window   |
| Memory, CPU, disk, GPU, processes, ports, runtimes, services                                           | Only through the terminal                     | **New**: `system_inspect`, fixed commands for each system, nothing is changed |
| OpenAPI, comparison with the routes, a request                                                         | Missing                                       | **New**: `api_inspect`, `api_request` (approved each time)                    |
| Documents by structure, duplicates, large files                                                        | Missing                                       | **New**: `file_inspect` (Markdown, HTML, reStructuredText, plain text)        |
| Security advisories, versions of a package                                                             | Missing                                       | `research` gets `kind`                                                        |

## Architecture

1. **Few tools, many operations.** The spec names about 90 operations and says not to interpret this as hundreds of tools. Each operation is one value of `what` in ten tools, and each is an entry of its own in the catalog, under the name the spec gives it. Every schema that is offered costs tokens in each request; an entry in the catalog costs nothing until it is found.
2. **One catalog** (`core/capabilities/catalog.ts`): name, description, category, words, when to use and when not, what it needs, what it does to the world, limits, version, and the tool with its arguments. Built-in operations stand in the file; skills, custom tools and workflows are added when it is asked. A test compares the entries with the real schemas, so an entry cannot lead to something that is not there.
3. **Discovery is the same function in core and in the chat.** What `find_capabilities` answers and which schemas the next request has come from one ranking, so the model never reads of a tool that it does not get.
4. **The project is read, not run.** Definitions are found by static parsers for each technology. No configuration file, no migration and no application code is executed.
5. **Confidence is a rule, not a feeling:** which evidence gives which word is in one place (`map.ts`) and each answer names file and line.

## What cannot be checked here

No Qwen4, no VSCodium, no NixOS, no Windows or macOS, no GPU and no public websites. PostgreSQL 16 and SQLite are real in the tests.
