# Phase 8.6: what was there for charts and tables, and what is built on it

Checked in the source at `32826d3` (branch `base78f`, clean tree, phases up to 8.5.1 in it) before anything was changed.

## Existing

| Area                 | Where                                                         | State                                                                                                                               |
| -------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Chat messages        | `gui/src/pages/gui/Chat.tsx`, `ToolCallDiv/index.tsx`         | Each tool call has its place in the message that made it. A result can bring a panel of its own (`ContextItem.view`)                |
| Markdown, code       | `StyledMarkdownPreview`                                       | Tables of Markdown are drawn, without sorting or copying. Mermaid as well. Not touched                                              |
| Charts               | `gui/src/components/data/Chart.tsx`, `core/datasets/chart.ts` | Bar, line, scatter, histogram, pie. Own SVG in React, no library. Colors checked for both themes, resizes, values under the pointer |
| Tables               | `gui/src/components/data/DataPanel.tsx`                       | First 8 rows, then all, scrolls sideways. No sorting, pages, columns, copying                                                       |
| Results of databases | `db_query` → `answer()` → `TableView`                         | Up to 200 rows of a result in the chat, below the opened call                                                                       |
| Data analysis        | `data_query`, `data_analyze`                                  | The same `TableView`                                                                                                                |
| Reports              | `data_report`, `data_export`                                  | Text with charts; CSV, TSV, JSON, Markdown to a file after approval                                                                 |
| Serialisation        | `core/datasets/types.ts` (`DataView`)                         | Plain JSON with values, no markup                                                                                                   |
| History              | session file, with the output of each call                    | The panels are saved with the chat and drawn again after a restart                                                                  |
| Libraries            | `gui/package.json`                                            | No chart library. `table` is for text                                                                                               |

So two of the three proposed operations exist: `render_chart` is `data_chart`, and most of `render_data_summary` is `data_analyze` and `data_report`. They get no second tool.

## Missing

| Wanted                                                           | Before                      | Decision                                                                                               |
| ---------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------ |
| Area charts, stacking                                            | –                           | `data_chart` gets `area` and `stacked`                                                                 |
| Explanation, axis labels, number formats                         | Names of columns only       | `note`, `labels`, `unit`, `format`                                                                     |
| Lines with very many points                                      | Refused                     | Lowest and highest of each stretch, and the chart says so                                              |
| Chart or table of a query that was just run                      | Run it again with `save_as` | Each result gets a name (`result_3`) that charts, tables and SQL take. The database is not asked twice |
| Values that are in no dataset: benchmarks in a message, research | –                           | `data` with `from`. Each number has to be in the conversation, checked by the extension                |
| A table as an answer                                             | Only below an opened call   | **New**: `data_table`                                                                                  |
| Sorting, pages, choice of columns, copying, saving, larger view  | –                           | One table component for all results                                                                    |
| Rows beyond the 200 in the chat                                  | Ask the agent               | Fetched from the dataset of the window; only a preview is saved with the chat                          |
| A saved panel that is broken                                     | Would take the chat down    | Checked before it is drawn, and a boundary around it                                                   |
| A chart from an incomplete result                                | Not said on the chart       | Said                                                                                                   |

## Rules

1. The specification is data: names of columns, a type from a list, texts. Nothing of it is run or put into the page as markup.
2. Values come from a dataset, a result, a file, or are in the conversation already. There is no way to draw a number that is nowhere.
3. Whatever is left out is said where it is seen.
4. No library is added. What is missing are options of charts that exist, not a drawing engine.
