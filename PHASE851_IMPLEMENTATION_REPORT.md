# Phase 8.5.1: the database that a project configures

Built together with Phase 8.5 on `1d9a99e`. What was there is in `PHASE851_AUDIT.md`, how to use it in the README (The database your project configures).

**In short:** the agent finds which databases a project is configured for, shows you one on a card without its secrets, and connects read-only after your click. It is an ordinary connection then. Tested with PostgreSQL 16 and SQLite, made for the tests. **Qwen4: NOT RUN.**

## 1. What was built

| Part      | Where                                                       |
| --------- | ----------------------------------------------------------- |
| Discovery | `core/database/config/discover.ts`, `readers.ts`            |
| Values    | `values.ts` (dotenv, expressions in code), `url.ts`         |
| Use       | `use.ts`: choice, approval, connection, check for changes   |
| Tools     | `db_find_config`, `db_use_config`                           |
| Interface | Card in the chat, “In this project” in Settings → Databases |

Reused: connection manager, profiles, encrypted storage, plans and cards. A profile got one new field, `source`, with file and name of the configuration.

## 2. What is found

`.env` files and their variants in each folder with a manifest; Prisma, TypeORM, Drizzle, Knex, Sequelize, Django, SQLAlchemy, Alembic, Rails, Laravel, Spring, .NET, JSON and YAML below `config/`, Compose. Of variables of the editor's own process only those that a configuration asks for by name.

**Nothing is run.** Values in code are read if they are a text, a variable or a variable with a default. Everything else is `UNSUPPORTED` with the reason. `.envrc` is named and not opened.

Each one has a status (`COMPLETE`, `INCOMPLETE`, `TEMPLATE`, `UNSUPPORTED`, `INVALID`, `BLOCKED`), an environment with its evidence, always called inferred, the files and lines it is from, and the names of missing variables. Files that name the same database become one. Something that says production wins over something that sounds harmless.

## 3. The way of a secret

```
.env ── read as text ──► Resolved (in memory, core only) ──► driver
                              │                          └──► encrypted storage of the editor
                              └─ allowed fields only ──► FoundConfig ──► card, settings, model
```

- What is shown is a second object made from a list of allowed fields, not the first one with things removed. The model does not get the user name either.
- The plan that waits for your click has no values in it, only a mark (HMAC with a key of the running process) that shows whether they are still the same.
- Errors of drivers are replaced by the reason, without the address.
- Links that lead out of the workspace are not followed. A SQLite file outside of it is said on the card. A file that is missing is not made.

## 4. Approval and changes

`db_use_config` waits for you with every policy. If several fit, it chooses none and tells the agent to ask you. After a refusal the agent is told not to try another one.

When a file changes, the next use of the connection reads the configuration again. With other values the connection is closed, the agent hears that you have to look at the new ones, and the old password is not used any more. A database that does not answer is reported; nothing else is tried.

Connections that you set up yourself are not changed. If a configuration is the same database, it says so and yours is used.

## 5. Acceptance criteria

| Criterion                                          | State | Shown by                                                                                                     |
| -------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------ |
| 1. Finds supported configurations                  | done  | `discover.vitest.ts`                                                                                         |
| 2. Resolves references without running code        | done  | the same; computed values become `UNSUPPORTED`                                                               |
| 3. Credentials never in model content or logs      | done  | marked passwords are searched in requests, chat, task state, logs and files, in tests and in the real editor |
| 4. Explicit approval                               | done  | `databaseConfig.vitest.ts`, editor scenario                                                                  |
| 5. PostgreSQL and SQLite over the existing manager | done  | the same                                                                                                     |
| 6. Ambiguity handled safely                        | done  | none is chosen                                                                                               |
| 7. Production and unknown with caution             | done  | a warning on the card, always read-only                                                                      |
| 8. Works with 8.5                                  | done  | mapping, schematic and drift after connecting                                                                |
| 9. Existing connections intact                     | done  | tests and editor scenarios of 8.4 pass                                                                       |

“Never” in 3 is what the tests looked for with known, marked passwords. It is not a proof for every form in which a secret can stand in a file.

## 6. Tests

21 tests of discovery, 9 of the way from the file to the connection (7 with a PostgreSQL server of their own), 3 scripted scenarios A to D, and the editor scenario with 20 checks: found, card, reject, connect, use, change of the file, connect again, settings, and a search for the passwords in all files of the profile. The numbers of the whole suites are in `PHASE85_IMPLEMENTATION_REPORT.md`.

## 7. Real Qwen4 results

**NOT RUN.** Scenarios A to D are ready and check for the passwords as well:

```bash
cd gui && LIVE=1 npx vitest run src/redux/thunks/projectTasks.live.test.ts -t "8.5.1"
```

A needs the PostgreSQL server programs on the machine and is skipped without them.

## 8. Limitations

- Other databases are named (MySQL, MongoDB …), not connected to.
- No SSH tunnels, client certificates, `.pgpass`, or secrets from a vault or a cloud. Encryption settings are read; a server with certificates was not tested.
- The environment is a conclusion from names and hosts. That is why it says “inferred”, and why each connection is read-only.
- What a query returns still goes to the model. An account that can only read, without the private columns, remains the real limit.
- The name of a Compose service does not work from your computer; it says so.
- Not tested: VSCodium, NixOS, Windows, macOS.
