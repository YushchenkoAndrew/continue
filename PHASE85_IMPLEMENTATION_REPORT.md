# Phase 8.5: agent capability expansion and project-aware databases

Built on `1d9a99e` in the existing checkout (branch `base78f`). What was there before is in `PHASE85_ARCHITECTURE_AUDIT.md`; connecting with the configuration of a project is Phase 8.5.1 with its own report; how to use it is in the README and in `core/capabilities/README.md`.

**In short:** the agent knows what the project calls each table and how sure that is, gets a small schematic before it writes SQL, sees where source, migrations and database differ, and finds about 130 operations through one catalog. Eleven new tools, 70 in all, of which an ordinary task gets 48 as before. Tested with real PostgreSQL 16 and SQLite and in a real VS Code (code-server). **Qwen4: NOT RUN**, there was no way to your computer from here. **Registries, advisories and issues on the real web: NOT TESTED**, this machine does not reach them.

## 1. Existing functionality reused

Drivers, connection manager, limits and read-only transactions of 8.4; the approval by frozen plans with its cards; the project index (files, words, imports, declarations); `offeredTools` and the tool budget; the hardened Git; the structured results of `run_tests`; the web access with its address checks; skills, custom tools and workflows. Where a wanted operation existed under another name (callers, implementations, entry points, related tests, plans, handoff, history of a file), the catalog leads to it and nothing was written twice.

## 2. New capabilities

| Tool                                                                                                             | What it adds                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `db_project`                                                                                                     | Mapping, one table with everything about it, the whole schema on a page, relations, drift, what has no other side |
| `db_schematic`                                                                                                   | The tables that a question needs, or the ways to join two of them                                                 |
| `db_inspect`                                                                                                     | Extended: views, triggers, functions, sequences, constraints, types, dependencies, two schemas compared           |
| `db_find_config`, `db_use_config`                                                                                | Phase 8.5.1                                                                                                       |
| `project_inspect`, `api_inspect`, `api_request`, `git_inspect`, `test_inspect`, `file_inspect`, `system_inspect` | See 7                                                                                                             |
| `research`                                                                                                       | Extended with `kind`: versions, advisories, issues                                                                |
| `find_capabilities`                                                                                              | Rebuilt on the catalog                                                                                            |

## 3. Mapping between database and project

`core/database/project/`. The source is read, never run.

1. **Parsers** for TypeORM, sequelize-typescript, JPA (`decorated.ts`), Prisma, Drizzle, Sequelize, SQLAlchemy, Django, Entity Framework, Laravel, Rails (`models.ts`), migrations and SQL files (`changes.ts`), and plain types and SQL in the code for projects without an ORM (`scan.ts`). Results are cached by the time of the file.
2. **Matching** (`map.ts`): the word for the confidence follows from the evidence, by fixed rules.

   | Word       | When                                                                                       |
   | ---------- | ------------------------------------------------------------------------------------------ |
   | `VERIFIED` | The source names the table                                                                 |
   | `STRONG`   | The naming rule of the framework fits, and columns, keys of relations or a migration agree |
   | `INFERRED` | Little more than the name, or columns without a name                                       |
   | `CONFLICT` | The name fits, more than half of the columns do not                                        |
   | `UNKNOWN`  | Nothing fits. It stays open                                                                |

3. **Relations** of the application and foreign keys of the database are kept apart: enforced by the database, only in the application, only in the database.
4. **Drift** puts source, migrations (with the table of those that were run) and database side by side: confirmed difference, difference of the mapping, possibly outdated migration, unknown. `unused` says each time that a search in code proves nothing.

## 4. Introspection of PostgreSQL and SQLite

Fixed queries, no SQL by the model. PostgreSQL: `pg_catalog` in a read-only transaction. SQLite: `sqlite_schema` and the PRAGMA functions on a file opened read-only. Both give the same structure to what is above; the dialect is named in every answer. The structure is kept for 20 seconds, and dropped after a write.

## 5. Schematic

An unchanged answer of `db_schematic` for “monthly sales grouped by product category”, about 430 tokens, shortened here by one table and the last part:

```
DATABASE: shop development
DIALECT: SQLite 3.44.2 (months: strftime('%Y-%m', x); no date_trunc, ILIKE, RIGHT types or ::casts; …)

TABLE ord_item (5 rows)
  id         INTEGER PK
  order_id   INTEGER NOT NULL FK -> ord_hdr.id = order
  prod_id    INTEGER NOT NULL = product
  quantity   INTEGER NOT NULL
  unit_price NUMERIC(12,2) NOT NULL = unitPrice
  PROJECT: OrderItem [VERIFIED]
  SOURCE: src/entities/order-item.entity.ts:7

JOIN PATHS
  ord_item.prod_id = prod_ref.id   [STRONG: OrderItem.product in the application, no foreign key]
  ord_item.order_id = ord_hdr.id   [VERIFIED: foreign key, OrderItem.order]
  ord_item has many rows for one of prod_ref; …: a sum over the one side counts its rows several times after the join.
```

After `=` stands the name in the project. Tables are chosen by the names in database and project, by the columns, and by code that has the words of the question; each choice is explained, and it says how many tables were left out. If nothing fits, it says so.

## 6. Join paths

`core/database/joins.ts`: a graph of foreign keys and of relations of the application, searched for the short ways. If there is more than one, all are shown with what makes them different (`created_by` or `assigned_to`), and none is chosen. Tables between two others are recognised as such. A way that only the application knows is marked.

## 7. Additional tools

- `project_inspect`: a feature from route to test, routes, environment variables by name, use of a package, configuration, source that no test imports. Routes of NestJS, Express, Fastify, Next.js, FastAPI, Flask, Django, Spring, Laravel and Rails are read from the source.
- `api_inspect`: OpenAPI and Swagger, compared with the routes, bodies and query parameters of the source, and two versions with what would break a client. `api_request`: one request, approved each time.
- `git_inspect`: which functions changed, signs of a regression, the history of a function, the commit that brought a text.
- `test_inspect`: a failure followed into the source, two runs compared, tests that change their outcome.
- `file_inspect`: structure, sections, tables, links, differences, copies.
- `system_inspect`: fixed commands for Linux, macOS and Windows, started without a shell; nothing is changed.

## 8. Discovery

`core/capabilities/catalog.ts`. An entry is an operation under the name of the specification, with description, category, words, when to use it and when not, needs, effects, limits, version, and tool with arguments. Skills, custom tools and workflows are added when it is asked.

- What `find_capabilities` answers and which tools the next request has come from the same function. Guesses are marked as such and add nothing.
- The list of tools only grows during a chat and keeps its order.
- A test compares every entry with the real schemas, and what it says about permission with what the tool does.

## 9. Security and permissions

- Decided when a call runs, by the policy of the tool and the approved plan, not by a description. `api_request`, `db_use_config` and `db_write` wait for the user with every policy set to automatic (tested), and scripts, custom tools and workflows cannot reach them.
- `api_request`: only the address that was shown, no redirects, no variables put in, no login in the address, no address of cloud metadata. Secrets in headers and body are covered on the card, and tokens of the answer are hidden from the model.
- `system_inspect` leaves out arguments of processes and names of users; `project_inspect` says of an environment variable only whether it is set.
- **No boundary:** masking of secrets in an answer goes by the names of fields and by known forms. A `GET` is allowed by your click, but what a server does with it is up to the server.

## 10. Context and performance

Own estimate of the tokens, the same method for both states:

| Request                 | Before (`1d9a99e`) | Now              |                                        |
| ----------------------- | ------------------ | ---------------- | -------------------------------------- |
| A task on code          | 48 tools, 10,154   | 48 tools, 10,223 | +69, the text of `find_capabilities`   |
| A task about a database | 58 tools, 12,617   | 62 tools, 13,689 | +1,072 for four tools and `db_inspect` |
| Research                | 49 tools, 10,413   | 49 tools, 10,535 | +122                                   |
| All of them             | 59 tools, 12,875   | 70 tools, 15,686 | no request has all of them by itself   |
| Guidance for data       | 253                | 341              | only with these tools                  |

In the editor test with PostgreSQL: mapping 70 ms, schematic 20 ms, drift 8 ms. These are small databases; large ones were not measured.

## 11. Tests

| Suite                           | Before                             | Now                                                  |
| ------------------------------- | ---------------------------------- | ---------------------------------------------------- |
| core, vitest                    | 2,970 passed                       | 3,120 passed, 40 skipped                             |
| core, jest                      | 838 passed, 19 failed (cloud APIs) | the same, all 19 in `llm.test.ts`                    |
| chat                            | 760 passed                         | 772 passed, 48 skipped (17 of these need your model) |
| extension                       | 120 passed                         | 120 passed                                           |
| Real VS Code, earlier scenarios | all passed                         | all passed (144 checks)                              |
| Real VS Code, 8.5 and 8.5.1     | –                                  | 20 of 20 checks                                      |

**Scripted, not proof of what Qwen4 does:** scenarios A to G run with the steps of the model written down and everything else real.

Found by the full check, and fixed:

- A tool that was not in the list yet was reported as “turned off by the user”. Now the agent is told that it is in the list from then on.
- Rows kept with `save_as` did not bring the data tools if the agent had come to the database through `find_capabilities`.
- A password in the body of a request stood readable on the card.
- Two places did not pass the type check of the extension.
- Database tests shared one file of connections and could disturb each other.

## 12. Real Qwen4 results

**NOT RUN**, and no other model was used instead. The eleven scenarios of both phases are ready; project, databases and secrets are made for the test:

```bash
cd gui && LIVE=1 npx vitest run src/redux/thunks/projectTasks.live.test.ts
cd gui && LIVE=1 WEB=1 npx vitest run src/redux/thunks/projectTasks.live.test.ts -t "E:"
```

It ends with a table: correct, right capability, calls, different calls, failed ones, how often it asked you, use of the terminal, whether a secret got into a request, seconds, prompt tokens and those from the cache. The test itself was tried against a small stand-in server, to see that approval and table work; that says nothing about the model.

## 13. Limitations and next steps

- Models that only running the code would show are not found: table names that are computed, columns added by plugins. Embedded TypeORM classes are marked as partial, their columns are not all named.
- Go, Rust and PHP without Laravel only by types and SQL, not by their ORMs.
- API: no GraphQL, no Postman collections. Comparison of two implementations only by their declarations.
- Tests: compares runs of this window, and only as far as the runner names its tests.
- `dependencies` is for npm; `versions` for npm, PyPI and crates.io. Registries were tested with recorded forms of their answers.
- Documents: Markdown, HTML, reStructuredText and text. No PDF, no Word.
- `system_inspect` was run on Linux. For macOS, Windows, NVIDIA and AMD cards the reading of the output was tested with samples; services, containers and VSCodium on NixOS were not tried.
- Which tools a first message brings is decided by English words. In another language the agent has to look with `find_capabilities`.

Next: the table of the live run. Tool descriptions and guidance were written without having seen Qwen4 use them, and that is where I expect changes. After that, if they are missed: GraphQL, Excel, ORMs of Go.
