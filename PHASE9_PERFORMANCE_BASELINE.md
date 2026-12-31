# Phase 9: performance baseline

Measured at `4a29571`, before anything was optimized. Cold and warm are apart everywhere: a cold number is the first call in a new process, a warm one a later call in the same process.

**The machine:** a virtual server, 2 cores of an Intel Xeon at 2.1 GHz, 8 GB, Node 22.24, no GPU. Yours is faster. The numbers serve to compare two versions and to see what is slow next to what else; they are not what you will see. The extension runs outside of VS Code here, over files on disk and a real ripgrep and Git.

**How to repeat it:** [BENCHMARK.md](BENCHMARK.md), "The tools without a model" and "Whole tasks".

## 1. Tools on a large project

A clone of this repository: 3,656 files, 143 commits, one change that is not committed. Six processes, each with one cold and eight warm calls for each case (the three at the end: four calls). "Blocks" is the longest time in the cold call in which nothing else could run in the process.

| Case                                     | cold: median (range), ms | blocks, ms | warm: median | P90 |   P95 |
| ---------------------------------------- | -----------------------: | ---------: | -----------: | --: | ----: |
| read a file                              |             104 (85–137) |         56 |          1.6 | 8.8 |    17 |
| outline                                  |            2.2 (2.1–2.3) |        0.2 |          1.0 | 1.5 |   1.6 |
| read a symbol                            |               16 (14–18) |         11 |          1.1 | 1.5 |   1.5 |
| grep, few hits                           |            358 (311–437) |        6.4 |           66 |  77 |    81 |
| grep, many hits                          |               83 (75–94) |         11 |           75 |  93 |    96 |
| glob                                     |               23 (20–25) |        2.5 |           21 |  23 |    23 |
| list a folder                            |               16 (16–19) |        0.7 |          3.8 | 5.9 |   6.2 |
| project map                              |      2,067 (2,009–2,222) |         71 |          7.6 |  12 |    16 |
| dependency graph                         |            1.1 (1.0–1.4) |        0.2 |          0.1 | 0.4 |   0.4 |
| prepare context                          |            195 (187–215) |         65 |           56 |  87 |    90 |
| codebase search                          |               21 (19–29) |         16 |           22 |  39 |    42 |
| find tests                               |             9.3 (4.8–22) |        0.4 |          4.2 |  10 |    11 |
| trace a feature                          |            859 (799–937) |         94 |          682 | 802 |   811 |
| environment variables                    |            440 (440–568) |        3.3 |          463 | 555 |   572 |
| untested files                           |             7.3 (6.7–11) |        2.4 |          3.3 | 4.9 |   5.3 |
| duplicate files                          |            206 (198–259) |        7.5 |          196 | 227 |   243 |
| git status                               |               60 (45–64) |        7.0 |           34 |  40 |    41 |
| git log                                  |               39 (29–44) |        6.4 |           28 |  34 |    35 |
| git log of a file                        |             114 (80–133) |        5.4 |           34 |  38 |    40 |
| git show                                 |               42 (40–45) |         12 |           31 |  37 |    38 |
| git blame                                |               50 (44–56) |        4.3 |           34 |  38 |    40 |
| git search                               |               25 (23–30) |        4.7 |           20 |  25 |    25 |
| explain changes                          |              70 (62–171) |        6.9 |           55 |  63 |   134 |
| trace a function                         |               69 (66–83) |        5.8 |           36 |  40 |    41 |
| find a capability                        |             8.0 (7.5–11) |        3.1 |          1.4 | 2.7 |   2.9 |
| dependency graph, 6 s later              |              92 (81–118) |          – |          101 | 756 | 809 ¹ |
| dependency graph, after a file was saved |            738 (698–971) |          – |          726 | 936 | 972 ¹ |
| 8 files in one answer                    |              11 (8.7–15) |          – |          2.2 | 3.1 | 5.7 ¹ |

Memory at the end: 159 MB heap after a garbage collection, 482 MB resident.

¹ Of 18 values: close to the largest one.

The case "codebase search" answered “No results were found” in every run (finding 7 of the audit), so its time is that of failing.

## 2. Databases and data

SQLite with 203 tables and 200,000 rows in one of them, a CSV of 200,000 rows and 4 columns (5.3 MB). "group by" uses the same file as the case before it, under another name.

| Case                       | cold: median (range), ms | blocks, ms | warm: median | P90 | P95 |
| -------------------------- | -----------------------: | ---------: | -----------: | --: | --: |
| database overview          |            257 (248–297) |        2.3 |          271 | 312 | 314 |
| one table                  |              10 (8.8–13) |        0.5 |          7.8 |  11 |  13 |
| schematic                  |            653 (584–745) |         16 |          4.8 | 8.1 | 8.4 |
| map models                 |            3.7 (3.2–4.8) |        0.3 |          2.0 | 6.3 | 6.8 |
| query, 200 rows            |             6.7 (6.5–12) |        0.3 |          3.5 | 5.7 | 6.6 |
| query, grouped             |               55 (55–57) |        0.3 |           55 |  60 |  61 |
| read a CSV of 200,000 rows |      1,352 (1,280–1,528) |         17 |          0.6 | 2.4 | 2.9 |
| summary                    |            443 (416–469) |        0.5 |          441 | 467 | 479 |
| group by                   |      1,354 (1,261–1,597) |         12 |           66 |  71 |  72 |
| chart                      |            190 (184–224) |        0.9 |          190 | 205 | 210 |

Memory at the end: 124 MB heap after a garbage collection, 373 MB resident.

## 3. Requests to the model

No model is needed for this: the requests of recorded tasks, as they leave the extension, counted with the same estimate for every version. "Same beginning" is the text at the start of a request that is the same as in the one before it, the most a prompt cache can use. It is no measurement of a server.

| Task     | Context | Requests | Tool calls | Input, all requests | Same beginning | Changed before the end | Results of tools |
| -------- | ------: | -------: | ---------: | ------------------: | -------------: | ---------------------: | ---------------: |
| requests |  32,768 |       29 |         21 |             504,430 |            84% |                      4 |          108,451 |
| orders   |  32,768 |       24 |         21 |             380,775 |            90% |                      1 |           90,570 |
| hotfix   |  32,768 |       28 |         24 |             529,021 |            76% |                      9 |           60,336 |
| wide     |  32,768 |       49 |         38 |             924,486 |            78% |                     12 |          166,993 |
| requests |  98,304 |       28 |         20 |             693,178 |            94% |                      0 |          303,755 |
| orders   |  98,304 |       20 |         17 |             466,967 |            91% |                      0 |          220,558 |
| hotfix   |  98,304 |       23 |         21 |             646,372 |            93% |                      0 |          300,332 |
| wide     |  98,304 |       43 |         37 |           1,588,857 |            95% |                      0 |          862,674 |

With the 98,304 tokens of your configuration the beginning never changes within a task: order and texts of the tools, the system message and the older messages stay as they are, and what is new comes at the end. With 32,768 it changes only when old results are shortened, in batches. So there is nothing in the way of the prompt cache here.

The task "wide" does not get to the end with 32,768: the stand-in goes back for results that had to go, and is stopped after three calls in a row that bring nothing new. With 98,304 it finishes. This is so in both versions.

**Definitions of the tools** (own estimate, tokens): 10,223 for a task on code (48 tools), 14,352 for one on a database (63), 16,350 for all 71. They stand at the beginning of each request, so a server with a prompt cache reads them once. The longest are `data_chart` and `update_plan` (about 500 and 400). Two sentences occur in four tools each, about 60 tokens in all. Nothing was cut: whether a shorter text still makes Qwen4 choose right cannot be measured here.

## 4. Whole tasks, steps written down

Scenarios A to G of the specification with a stand-in for the model that answers at once. So this is what the extension itself costs. One cold run, four warm ones.

| Scenario                                            |                        cold, ms | warm: median (range), ms | of it tools | preparing requests | Requests | Calls |
| --------------------------------------------------- | ------------------------------: | -----------------------: | ----------: | -----------------: | -------: | ----: |
| A: how authentication works                         | did not get through: finding 16 |                        – |           – |                  – |        – |     – |
| B: a feature in several files                       |                           3,703 |      3,484 (3,448–3,572) |         973 |                170 |        8 |     9 |
| C: database and models                              |                             594 |            492 (477–501) |          39 |                 49 |        3 |     4 |
| D: monthly sales                                    |                             634 |            593 (582–612) |          34 |                 68 |        5 |     5 |
| E: research                                         |                             617 |            422 (412–432) |           5 |                 42 |        3 |     2 |
| F: a failing test                                   |  did not get through: finding 9 |                        – |           – |                  – |        – |     – |
| G: a long task, closed and resumed (context 16,384) |                           8,186 |      7,622 (7,519–8,054) |       1,964 |                662 |       26 |    27 |

Next to a model that writes for 10 to 60 seconds in each step this is little: 20 to 30 ms for putting a request together and counting it, 100 to 200 ms for one step with everything, and in B and G about half a second after each accepted edit, in which the chat waits for the diagnostics of the editor.

## 5. The chat while an answer arrives

`gui/bench` in Chromium, measured during the phase on a version whose drawing differs from the baseline in one guard (finding 17): an answer of the given size that goes on growing for 4 seconds at 40 and 80 tokens per second.

| Answer                         | Script time in 4 s | of it React | Tasks over 50 ms | The finished message, once |
| ------------------------------ | -----------------: | ----------: | ---------------: | -------------------------: |
| Text, 2 KB                     |         257–294 ms |    50–58 ms |                0 |                     3–7 ms |
| Text, 40 KB                    |         306–349 ms |    77–90 ms |                0 |                   14–15 ms |
| Text, 100 KB                   |         355–392 ms |  118–122 ms |                0 |                   34–37 ms |
| Headings, lists, links, 2 KB   |         230–275 ms |    51–60 ms |                0 |                     5–6 ms |
| Headings, lists, links, 40 KB  |         348–399 ms |   96–111 ms |                0 |                   24–26 ms |
| Headings, lists, links, 100 KB |         460–470 ms |  159–166 ms |                0 |                   69–86 ms |
| One long block of code, 2 KB   |         285–308 ms |    53–53 ms |                0 |                   11–14 ms |
| One long block of code, 40 KB  |         348–367 ms |    67–72 ms |                0 |                  94–112 ms |
| One long block of code, 100 KB |         381–416 ms |    83–85 ms |                0 |                 245–280 ms |
| Everything, 2 KB               |         302–334 ms |    73–80 ms |                0 |                    9–10 ms |
| Everything, 40 KB              |         426–439 ms |  103–104 ms |                0 |                   61–64 ms |
| Everything, 100 KB             |         471–507 ms |  140–141 ms |                0 |                 130–177 ms |

At most 13% of the time is used, and nothing blocks for longer than 50 ms while it arrives, also at 100 KB. The one long moment is highlighting a block of code of 100 KB when it is finished. There is no bottleneck here, so nothing was changed.

## 6. What this says

In the order of what somebody notices:

1. **Questions over the whole project** (a feature, environment variables) take half a second to a second each time, although nothing has changed.
2. **The first question about the project after an edit** takes 0.7 to 0.9 s in a project of this size, because all folders are read again.
3. **The same data file under another name** is read again: 1.3 to 1.5 s for 200,000 rows.
4. Everything else is below 0.3 s warm. Git and ripgrep are mostly the start of a process (20 to 70 ms).
5. The first map of a project takes 2 s, once; after a restart of the editor the kept index is used.

Not measured: time to the first token, reuse of the prompt cache and tokens per second of your server (no model here), and the speed of Electron. Settings → Help → Performance report shows the first two on your computer.
