# Phase 8.5.1: what was there for connections, and what is built on it

Checked at `1d9a99e` before anything was changed.

| Part                         | Where                                                                    | State                                         | Decision                                                                                                           |
| ---------------------------- | ------------------------------------------------------------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Connection manager           | `core/database/manager.ts`                                               | One for all: settings, tools, history, cancel | Reused. A discovered configuration becomes an ordinary profile                                                     |
| Profiles                     | `~/.continue/databases.json` (0600), no passwords in it                  | Unknown fields are not stored                 | One new field, `source`: file and name of the configuration, nothing secret                                        |
| Passwords                    | `ide.writeSecrets`: AES-256-GCM file, its key in VS Code's SecretStorage | Works, survives restarts                      | Reused, no second store. What the configuration was when the user approved it is kept there too, to notice changes |
| Permissions                  | `db_connect` asks for each new connection                                | The user allows a name, there is no preview   | A plan with a card for discovered ones (`core/tools/approval`)                                                     |
| `.env` files                 | `core/indexing/ignore.ts` keeps them from the model and the index        | No tool reads them                            | Stays so. Only an internal service reads them, and it returns nothing but which fields there are                   |
| Workspace environment        | `ide` has no access to it                                                | —                                             | Variables of the editor's own process, only by the names a configuration asks for                                  |
| ORM and configuration search | Phase 8.5 (`core/database/project`)                                      | New in 8.5                                    | The same static readers of object literals are used for configurations                                             |
| Paths                        | `leadsOutOfWorkspace` follows symlinks                                   | Works                                         | Every configuration file and every SQLite path goes through it                                                     |

## Rules

1. **Nothing is run:** no shell startup file, no `.env` by a shell, no configuration code. A value that only code can work out makes the configuration `UNSUPPORTED`.
2. **Secrets have one way:** file → internal object in memory → the editor's secret storage and the driver. The part that is shown is another object that never had them; it is built from a list of allowed fields, not by removing things.
3. **Two steps:** `db_find_config` looks and connects to nothing. `db_use_config` shows a card and always waits for the user, whatever is set.
4. **Always read-only.** Allowing changes stays a decision in the settings.
5. **A changed configuration ends the connection.** The user approves the new one; there is no quiet switch to other credentials or another database.
