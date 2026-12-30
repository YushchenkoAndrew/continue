# When it fails before the first check

| What it says                          | What it is                                         |
| ------------------------------------- | -------------------------------------------------- |
| `ECONNREFUSED`, `connect` with a port | A service is not running. Tell the user which      |
| `Nest can't resolve dependencies`     | The testing module lacks a provider                |
| `relation "…" does not exist`         | Migrations were not run on the test database       |
| `Exceeded timeout` in a hook          | The application did not start; read what is before |
| `Jest did not exit`                   | Something was not closed in `afterAll`             |

Do not change the application to make the set-up work. Say what is missing.
