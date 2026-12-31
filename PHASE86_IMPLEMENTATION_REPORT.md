# Phase 8.6: charts and tables in the chat

Built on `32826d3` in the existing checkout (branch `base78f`). What was there before is in `PHASE86_VISUALIZATION_AUDIT.md`; how to use it is in the README (Charts and tables in the chat).

**In short:** the agent shows real results as a chart (bar, line, area, scatter, histogram, pie) or as a table that can be sorted, paged, copied and saved. The panels stay in the conversation, also after a restart. Tested with PostgreSQL 16, SQLite and files, and in a real VS Code (code-server). **Qwen4: NOT RUN**, there was no way to your computer from here.

## 1. Reused, and new

Charts, the place of a panel in the conversation, saving with the chat, the data store and the colors for both themes were there since 8.4. No library was added.

| Proposed              | Here                                                                                         |
| --------------------- | -------------------------------------------------------------------------------------------- |
| `render_chart`        | `data_chart`, extended: area, stacking, note, names, unit, formats, rows given with the call |
| `render_table`        | `data_table`, new                                                                            |
| `render_data_summary` | `data_table` with `summary=true`; reports as before with `data_report`                       |

`find_capabilities` finds them under the proposed words too. The form of your example (`xKey`, `series` with `dataKey` and `label`, `data`) is accepted.

## 2. The specification

Data only: a type from a list, names of columns, texts, a format from a list. It is checked against the schema and then against the data: unknown columns, two names that are the same, a format that does not exist, values below zero in a stack or a pie, nothing to draw. Each refusal says what is possible. The view that goes to the chat is checked again before it is drawn, as it may come out of an old or damaged chat; then a line stands in its place and the rest of the conversation is not affected.

## 3. Where values come from

- **A dataset, a file, a table of a connection, SQL** over them, as before.
- **A result by its name.** Each result of `db_query`, `data_query` and `data_analyze` is called `result_N`. The same rows are drawn that the agent has read, and the database is not asked again. If it was only a part of the rows, the chart and the table say so.
- **Rows in the call** (`data` with `from`), for what the user typed or a page says. The chat looks for every number among the user's messages, attachments and results of tools: as it is, rounded, or as percent. If one is missing, nothing is drawn and the agent hears which.

What this check does not do: it looks at numbers, not at words, and it does not know whether a number belongs to the name it stands next to.

## 4. Tables

One component for all results. Sorting (three states, missing values last), 10 to 100 rows on a page, columns put away, formats for numbers and dates, links, copying as TSV, CSV and Markdown (10,000 rows at most, and it says how many), saving as CSV through the dialog of the editor (20 MB at most; larger ones with `data_export`), opening in a tab (2,000 rows).

## 5. In the history

The chat keeps up to 200 rows and 60,000 characters of a table; the others are fetched from the data of the window, which is also what sorting uses. In the editor test a chat with a table of 5,000 rows and three charts took 175 KB. After a restart the saved rows are left, and the table says how many there were. A chart is saved with the points it draws; its table is worked out from them.

## 6. Security and performance

- No HTML, SVG or script of the model is used; values with markup are shown as text (tested).
- Columns with passwords, keys and tokens stay hidden in results, pages, copies and saved files. Queries shown below a table have their secrets covered.
- Limits: 40 bars, 1,500 places along a line (3,000 points for several), 2,000 points, 8 series, 8 parts of a pie, 500 rows in a call. Lines keep the lowest and highest of each stretch. Everything left out is said.
- The lines of a chart are drawn once; the pointer moves only the mark.
- Stop ends the query behind a chart, and what was stopped is not shown.

## 7. Context

Own estimate, the same method for both states:

| Request                 | Before           | Now              |
| ----------------------- | ---------------- | ---------------- |
| A task on code          | 48 tools, 10,223 | 48 tools, 10,223 |
| A task about a database | 62 tools, 13,689 | 63 tools, 14,352 |
| Guidance for data       | 341              | 421              |

`data_chart` takes 523 tokens and `data_table` 372.

## 8. Tests

| Suite                           | Before (8.5.1)                     | Now                                                  |
| ------------------------------- | ---------------------------------- | ---------------------------------------------------- |
| core, vitest                    | 3,120 passed                       | 3,151 passed, 40 skipped                             |
| core, jest                      | 838 passed, 19 failed (cloud APIs) | the same                                             |
| chat                            | 772 passed                         | 809 passed, 53 skipped (22 of these need your model) |
| extension                       | 120 passed                         | 120 passed                                           |
| Real VS Code, earlier scenarios | all passed                         | all passed (164 checks)                              |
| Real VS Code, this phase        | –                                  | 13 of 13 checks                                      |

The editor checks: three charts and a table in one answer, reading a value, a narrower panel, sorting over all rows, a page that is not in the chat, saving, opening, the next answer, a restart, the light theme.

**Scripted, not proof of what Qwen4 does:** the five requests of the specification run with the steps of the model written down and everything else real.

Found by the tests, and fixed:

- Several calls of one answer run at the same time. A chart that named a file which the call before it was still reading failed with “no dataset”. It waits now.
- Numbers in a column that also has words were drawn as missing.
- A chart of the first 50 rows of a query did not say that these were not all.
- The last label of an axis was cut off at the edge.

## 9. Real Qwen4 results

**Pending.** No other model was used instead. The five scenarios are ready; database and file are made for the test:

```bash
cd gui && LIVE=1 npx vitest run src/redux/thunks/visualTasks.live.test.ts
```

It prints model, context and a table: correct, what was shown, calls, refused ones, drawn with markup instead, panels that cannot be rendered, tools, seconds, prompt tokens and those from the cache. The test itself was tried against a small stand-in server for two of the scenarios; that says nothing about the model.

## 10. Limitations

- After a restart a table has only its saved rows. Asking again brings all of them.
- No picture of a chart to copy; its numbers can be copied as a table.
- Two scales in one chart are not offered, on purpose: two charts are read more easily.
- An outlier can flatten a chart. It is drawn as it is; the agent can filter with SQL and say so.
- Saving as CSV is for VS Code and VSCodium; in JetBrains the button is not there. VSCodium and NixOS were not tested.
- A report has its own copy of the charts in it.
- Which tools a first message brings is decided by English words; in another language the agent has to look with `find_capabilities`.
