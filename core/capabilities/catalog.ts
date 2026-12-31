/**
 * What the built-in tools can do, operation by operation: the one list behind `find_capabilities` and
 * behind which tools a conversation gets. A tool with several operations has several entries, so a
 * search finds "compare two schemas" and not only "inspect a database".
 *
 * Pure data and ranking; the chat uses it too. That it fits the real tools is a test (catalog.vitest.ts).
 * What it says about permissions describes them. They are enforced where the tools run.
 */
import { BuiltInToolNames as T } from "../tools/builtIn";
import { wordsIn } from "../tools/projectIndex/facts";

export type Permission =
  | "Read-only"
  | "Network access"
  | "Workspace write"
  | "Database write"
  | "System modification"
  | "External side effects";

export interface Operation {
  /** What it is called in a search; the tool has another name. */
  name: string;
  tool: string;
  /** Arguments that choose it. */
  args?: Record<string, unknown>;
  category: Category;
  does: string;
  /** Other words for it. */
  words: string;
  /** When another one is better. */
  not?: string;
  /** What it gives back. */
  returns?: string;
}

export const CATEGORIES = {
  database:
    "Databases: connect, structure, models of the project, schematics for SQL, queries, changes",
  data: "Data files and results: inspect, query, analyze, chart, report, export",
  project:
    "Project: features, routes, configuration, environment variables, packages, untested code",
  api: "HTTP APIs: OpenAPI, contract against source, callers, requests",
  git: "Git: changes explained, regressions, history of a function, who introduced what",
  tests:
    "Tests and errors: run, explain a failure, compare runs, unreliable tests",
  system:
    "This computer: memory, processor, disk, GPU, processes, ports, versions, services",
  files:
    "Documents and files: structure, sections, tables, links, copies, large files",
  research:
    "Web: documentation, versions of packages, security advisories, issues, sources",
  code: "Code: search, symbols, references, dependencies, edits",
  workflow: "The task: plan, state, handoff, questions, workflows, skills",
} as const;
export type Category = keyof typeof CATEGORIES;

/** Of a tool as a whole. */
export interface About {
  permission: Permission;
  /** What it does besides answering. */
  effects: string;
  limits: string;
  /** What has to be there. */
  needs?: string;
}
const READS = "none";
const BUDGET = "the answer is cut to the context of the model and says so";
const r = (needs?: string, limits = BUDGET): About => ({
  permission: "Read-only",
  effects: READS,
  limits,
  ...(needs && { needs }),
});
const DB = "a connected database (db_connect or db_use_config)";
const GIT = "a Git repository";
const EDITS = "the change is shown as a diff; the user accepts or rejects it";

export const ABOUT: Record<string, About> = {
  [T.DbConnect]: r(
    "a connection that the user has set up, or a SQLite file",
    "asked for once per connection",
  ),
  [T.DbFindConfig]: r(
    undefined,
    "files up to 256 KB; nothing is run; secrets are only reported as available",
  ),
  [T.DbUseConfig]: {
    permission: "External side effects",
    effects:
      "opens a connection with credentials of the project and keeps them encrypted",
    limits: "approved every time; read-only",
    needs: "a configuration that db_find_config shows as COMPLETE",
  },
  [T.DbInspect]: r(
    DB,
    "200 rows of the catalog per question, 1000 objects, the time limit of the settings",
  ),
  [T.DbProject]: r(DB, "4000 files of the source"),
  [T.DbSchematic]: r(
    DB,
    "7 tables that fit best and those between them; 16 columns of a wide table",
  ),
  [T.DbQuery]: r(
    DB,
    "one SELECT in a read-only transaction; rows and seconds from the settings",
  ),
  [T.DbWrite]: {
    permission: "Database write",
    effects: "changes the database in one transaction",
    limits: "approved every time; 10 statements; not more rows than were shown",
    needs: "a connection that the user has set to allow changes",
  },
  [T.DataInspect]: r(),
  [T.DataQuery]: r(),
  [T.DataAnalyze]: r(),
  [T.DataChart]: r(),
  [T.DataTable]: r(),
  [T.DataReport]: r(),
  [T.DataExport]: {
    permission: "Workspace write",
    effects: "writes a file",
    limits: "a file that is there is replaced only after approval",
  },
  [T.SystemInspect]: r(
    undefined,
    "fixed programs without a shell, 6 seconds each; processes by name only",
  ),
  [T.ProjectInspect]: r(),
  [T.ApiInspect]: r(),
  [T.TestInspect]: r(undefined, "the last 30 runs of this window"),
  [T.FileInspect]: r(undefined, "files up to 4 MB"),
  [T.ApiRequest]: {
    permission: "External side effects",
    effects: "sends a request, which can change something on the server",
    limits:
      "approved every time; 20 seconds; 2 MB; no redirects; no secrets are added",
  },
  [T.GitInspect]: r(GIT, "30 commits of a trace, 200 of a search"),
  ...Object.fromEntries(
    [
      T.GitStatus,
      T.GitLog,
      T.GitShow,
      T.GitDiff,
      T.GitFileHistory,
      T.GitBlame,
      T.GitChangedFiles,
      T.GitSearchCommits,
      T.GitBranches,
      T.ViewDiff,
    ].map((t) => [t, r(GIT)]),
  ),
  [T.RunTests]: {
    permission: "System modification",
    effects: "starts the test runner of the project",
    limits:
      "approved unless the user allows it; only a runner that the project has",
  },
  [T.RunChecks]: {
    permission: "System modification",
    effects: "starts the type checker, linter or build of the project",
    limits: "approved unless the user allows it",
  },
  [T.RunTerminalCommand]: {
    permission: "System modification",
    effects: "whatever the command does",
    limits: "approved unless the user allows it",
  },
  [T.Research]: {
    permission: "Network access",
    effects: "the search words leave the computer",
    limits: "4 searches, 5 pages, one minute",
  },
  [T.WebSearch]: {
    permission: "Network access",
    effects: "the search words leave the computer",
    limits: "one search",
  },
  [T.FetchUrl]: {
    permission: "Network access",
    effects: "the page sees a request",
    limits: "public pages, 2 MB",
  },
  [T.SearchWeb]: {
    permission: "Network access",
    effects: "the search words leave the computer",
    limits: "one search",
  },
  [T.FetchUrlContent]: {
    permission: "Network access",
    effects: "the page sees a request",
    limits: "public pages",
  },
  ...Object.fromEntries(
    [
      T.MultiEdit,
      T.SingleFindAndReplace,
      T.EditExistingFile,
      T.ReplaceLines,
      T.InsertLines,
      T.ApplyPatch,
      T.RenameSymbol,
      T.CreateNewFile,
    ].map((t) => [
      t,
      {
        permission: "Workspace write" as const,
        effects: "changes files of the workspace",
        limits: EDITS,
      },
    ]),
  ),
  [T.CreateRuleBlock]: {
    permission: "Workspace write",
    effects: "writes a rule file",
    limits: "approved unless the user allows it",
  },
  [T.DraftCapability]: {
    permission: "Workspace write",
    effects: "writes a draft that is not active",
    limits: "checked, and not installed",
  },
  [T.ChangeCapability]: {
    permission: "System modification",
    effects: "changes what the agent can do from now on",
    limits: "approved every time, whatever is set",
  },
  [T.RunWorkflow]: {
    permission: "Read-only",
    effects: "each step is a call of its own, with its own approval",
    limits: "approved at the start",
  },
};
export const permissionOf = (tool: string): Permission =>
  ABOUT[tool]?.permission ?? "Read-only";

const op =
  (category: Category) =>
  (
    name: string,
    tool: string,
    what: string | undefined,
    does: string,
    words: string,
    more: Partial<Operation> = {},
  ): Operation => ({
    name,
    tool,
    ...(what && { args: { what } }),
    category,
    does,
    words,
    ...more,
  });
const db = op("database");
const data = op("data");
const project = op("project");
const api = op("api");
const git = op("git");
const tests = op("tests");
const system = op("system");
const files = op("files");
const web = op("research");
const code = op("code");
const task = op("workflow");

export const OPERATIONS: readonly Operation[] = [
  // ---------------------------------------------------------------- databases
  db(
    "db_list_connections",
    T.DbConnect,
    undefined,
    "Connections that are set up, and what is connected",
    "active disconnect sqlite file open",
  ),
  db(
    "db_discover_project_config",
    T.DbFindConfig,
    undefined,
    "Which databases the project is configured for, without connecting",
    "configuration config env dotenv credentials database_url settings prisma typeorm datasource development production which connection find",
    {
      returns:
        "status, kind, host, database, environment with evidence; user and password only as available",
    },
  ),
  db(
    "db_prepare_project_connection",
    T.DbUseConfig,
    undefined,
    "Connect with a configuration of the project after the user has approved it",
    "credentials login env use connect project",
  ),
  db(
    "db_get_overview",
    T.DbInspect,
    "overview",
    "Tables, sizes, foreign keys and central tables of a database",
    "structure explore unknown erd",
  ),
  db(
    "db_list_tables",
    T.DbInspect,
    "tables",
    "Tables and views with rows and sizes",
    "find table size",
  ),
  db(
    "db_describe_table",
    T.DbInspect,
    "table",
    "Columns, types, keys, indexes and checks of one table",
    "column primary key foreign index unique describe definition",
  ),
  db(
    "db_get_foreign_keys",
    T.DbInspect,
    "relationships",
    "Foreign keys of a table or schema",
    "relation reference constraint",
  ),
  db(
    "db_get_constraints",
    T.DbInspect,
    "constraints",
    "Constraints as the database defines them",
    "check unique primary rule",
  ),
  db(
    "db_list_views",
    T.DbInspect,
    "views",
    "Views and materialized views; with name the definition",
    "view definition materialized",
  ),
  db(
    "db_list_triggers",
    T.DbInspect,
    "triggers",
    "Triggers and what they run",
    "trigger event",
  ),
  db(
    "db_list_functions",
    T.DbInspect,
    "functions",
    "Functions and procedures; with name the source",
    "stored procedure plpgsql routine",
  ),
  db(
    "db_list_sequences",
    T.DbInspect,
    "sequences",
    "Sequences and their last value",
    "serial autoincrement identity counter",
  ),
  db(
    "db_list_types",
    T.DbInspect,
    "types",
    "Enums and domains",
    "enum type domain values",
  ),
  db(
    "db_get_table_dependencies",
    T.DbInspect,
    "dependencies",
    "Views, triggers, functions and tables that hang on a table",
    "drop impact depend uses",
  ),
  db(
    "db_get_table_statistics",
    T.DbInspect,
    "stats",
    "Number of rows, missing and different values",
    "count rows cardinality null distinct",
  ),
  db(
    "db_check_data_quality",
    T.DbInspect,
    "quality",
    "Missing, duplicate, orphaned and odd values of a table",
    "duplicates orphan clean invalid",
  ),
  db(
    "db_find_slow_queries",
    T.DbInspect,
    "slow",
    "Missing indexes, full scans and slow statements",
    "performance index optimize",
  ),
  db(
    "db_compare_tables",
    T.DbInspect,
    "compare",
    "Whether two tables hold the same rows",
    "difference rows same",
  ),
  db(
    "db_compare_schemas",
    T.DbInspect,
    "compare_schemas",
    "Differences in structure between two schemas or two databases",
    "compare diff postgresql staging production structure",
    {
      returns: "tables, columns, types, defaults, keys and indexes that differ",
    },
  ),
  db(
    "db_query_history",
    T.DbInspect,
    "history",
    "Queries that ran in this window",
    "last previous",
  ),
  db(
    "db_project_schema_map",
    T.DbProject,
    "map",
    "Which model of the project stands for which table, and how sure that is",
    "orm entity mapping typeorm prisma sqlalchemy django sequelize drizzle customer",
  ),
  db(
    "db_explain_table",
    T.DbProject,
    "table",
    "One table with its model, columns, relations, users and tests",
    "purpose meaning entity explain who uses repository service",
  ),
  db(
    "db_explain_schema",
    T.DbProject,
    "schema",
    "The whole database on a page, with the names of the project",
    "explain business concept understand",
  ),
  db(
    "db_find_missing_relationships",
    T.DbProject,
    "relations",
    "Foreign keys against relations of the application",
    "relationship orm missing physical application join",
  ),
  db(
    "db_find_schema_drift",
    T.DbProject,
    "drift",
    "Where models, migrations and the database differ",
    "consistency migration mismatch match outdated pending check definitions nonexistent column renamed",
  ),
  db(
    "db_find_unmapped_tables",
    T.DbProject,
    "unmapped",
    "Tables, columns and models without the other side",
    "unmapped column orphan model",
  ),
  db(
    "db_find_unused_tables",
    T.DbProject,
    "unused",
    "Tables that the source does not name; only a hypothesis",
    "unused obsolete dead legacy",
  ),
  db(
    "db_prepare_sql_context",
    T.DbSchematic,
    undefined,
    "The tables, columns and joins that one question needs, with the dialect",
    "schematic write sql generate query context relevant sales report question task",
    {
      returns:
        "a compact schematic: tables, columns, keys, project names, join paths",
      not: "a table that you know already: db_inspect what=table",
    },
  ),
  db(
    "db_find_join_path",
    T.DbSchematic,
    undefined,
    "The ways to join two tables, with alternatives (from, to)",
    "join path connect tables ambiguous",
  ),
  db(
    "db_query",
    T.DbQuery,
    undefined,
    "Run one SELECT",
    "sql select read rows aggregate total sum count",
  ),
  db(
    "db_explain_query",
    T.DbQuery,
    undefined,
    'The plan of a query (explain="plan" or "analyze")',
    "explain analyze plan slow cost",
  ),
  db(
    "db_query_metadata",
    T.DbQuery,
    undefined,
    "Any other question to the catalog: a SELECT on information_schema, pg_catalog or sqlite_schema",
    "metadata catalog information_schema custom extension role",
  ),
  db(
    "db_write",
    T.DbWrite,
    undefined,
    "Insert, update, delete or change the structure, approved by the user",
    "insert update delete alter create migrate fix",
  ),
  // ---------------------------------------------------------------- data
  data(
    "data_inspect",
    T.DataInspect,
    undefined,
    "Columns, types and problems of a CSV, JSON or dataset",
    "csv tsv jsonl file spreadsheet explore",
  ),
  data(
    "data_query",
    T.DataQuery,
    undefined,
    "SQL over data files and datasets, joins between them too",
    "csv join filter group sql",
  ),
  data(
    "data_analyze",
    T.DataAnalyze,
    undefined,
    "Statistics, correlation, outliers, trends, groups",
    "mean median percentile regression distribution statistic trend",
  ),
  data(
    "data_chart",
    T.DataChart,
    undefined,
    "Draw a chart in the chat: bar, line, area, scatter, histogram, pie",
    "render plot graph bar line histogram distribution visualize visualization show trend",
  ),
  data(
    "data_table",
    T.DataTable,
    undefined,
    "Show a table in the chat that can be sorted, paged, copied and saved",
    "render table sortable rows show results compare comparison benchmark side by side grid columns",
  ),
  data(
    "data_summary",
    T.DataTable,
    undefined,
    "Show key figures of each column of a dataset in the chat (summary=true)",
    "render summary overview key figures profile min max mean missing",
  ),
  data(
    "data_report",
    T.DataReport,
    undefined,
    "A report with text, tables and charts",
    "summary findings generate report",
  ),
  data(
    "data_export",
    T.DataExport,
    undefined,
    "Write a dataset or a report to a file",
    "csv save download markdown",
  ),
  // ---------------------------------------------------------------- the project
  project(
    "project_get_overview",
    T.ProjectMap,
    undefined,
    "What the project consists of, and where it begins",
    "architecture structure entry point languages overview summary folders",
  ),
  project(
    "project_trace_feature",
    T.ProjectInspect,
    "feature",
    "A feature through routes, services, models and tests",
    "trace authentication login flow how does work endpoint end to end understand architecture implement",
  ),
  project(
    "project_list_routes",
    T.ProjectInspect,
    "routes",
    "Addresses that the source answers, with their handlers",
    "endpoint url controller http",
  ),
  project(
    "project_find_configuration",
    T.ProjectInspect,
    "configuration",
    "Configuration files by kind",
    "config settings docker eslint tsconfig ci",
  ),
  project(
    "project_find_environment_usage",
    T.ProjectInspect,
    "environment",
    "Environment variables that the source reads; names only",
    "env variable process.env dotenv missing",
  ),
  project(
    "project_explain_dependency",
    T.ProjectInspect,
    "dependency",
    "How a package is used, and its version",
    "library package import usage dependency npm installed",
  ),
  project(
    "project_find_test_coverage_gaps",
    T.ProjectInspect,
    "untested",
    "Source files that no test imports",
    "coverage untested missing tests gap",
  ),
  project(
    "project_find_tests_for_symbol",
    T.FindTests,
    undefined,
    "Tests that belong to a file or symbol",
    "related test spec",
  ),
  project(
    "project_find_callers",
    T.GetCallHierarchy,
    undefined,
    "Who calls a function, and what it calls",
    "caller callee call hierarchy",
  ),
  project(
    "project_find_implementations",
    T.GetImplementations,
    undefined,
    "Implementations of an interface or abstract method",
    "implement interface abstract subclass",
  ),
  project(
    "project_get_dependencies",
    T.DependencyGraph,
    undefined,
    "What a file imports and who imports it",
    "import graph depends impact",
  ),
  project(
    "project_compare_implementations",
    T.FileInspect,
    "compare",
    "Which declarations two source files share and which not",
    "similar compare duplicate implementation",
  ),
  // ---------------------------------------------------------------- HTTP
  api(
    "api_inspect_openapi",
    T.ApiInspect,
    "overview",
    "What an OpenAPI or Swagger description contains",
    "openapi swagger spec schema api contract",
  ),
  api(
    "api_list_endpoints",
    T.ApiInspect,
    "endpoints",
    "Endpoints of the description",
    "openapi path operation",
  ),
  api(
    "api_describe_endpoint",
    T.ApiInspect,
    "endpoint",
    "Parameters, body and answers of one endpoint",
    "request response schema parameter openapi",
  ),
  api(
    "api_compare_contracts",
    T.ApiInspect,
    "compare",
    "The API description against the implementation",
    "openapi implementation match differ missing undocumented contract schema source code",
  ),
  api(
    "api_compare_versions",
    T.ApiInspect,
    "compare_versions",
    "Two versions of a description, and what breaks a client",
    "breaking change version openapi",
  ),
  api(
    "api_find_callers",
    T.ApiInspect,
    "callers",
    "Code that asks for an endpoint",
    "client fetch frontend uses endpoint caller",
  ),
  api(
    "api_test_request",
    T.ApiRequest,
    undefined,
    "Send one HTTP request, approved by the user",
    "curl post get http test server localhost call",
    { not: "reading a web page: fetch_url" },
  ),
  // ---------------------------------------------------------------- Git
  git(
    "git_explain_changes",
    T.GitInspect,
    "changes",
    "What the uncommitted changes do, or those between two revisions",
    "summarize working tree diff review modified",
  ),
  git(
    "git_find_regressions",
    T.GitInspect,
    "changes",
    "Signs of a regression in the changes",
    "regression break review risk removed signature",
  ),
  git(
    "git_review_task_changes",
    T.GitInspect,
    "changes",
    "The changes that belong to this task (task=true)",
    "review task own",
  ),
  git(
    "git_compare_versions",
    T.GitInspect,
    "changes",
    "What changed between two branches, tags or commits (from, to)",
    "compare branch revision release",
  ),
  git(
    "git_trace_change",
    T.GitInspect,
    "trace",
    "Every commit that changed a function or lines",
    "history function line evolution who changed blame",
  ),
  git(
    "git_find_introducing_commit",
    T.GitInspect,
    "introduced",
    "The commit that brought a text into the code",
    "introduce first when bug origin bisect",
  ),
  git(
    "git_summarize_history",
    T.GitLog,
    undefined,
    "Recent commits, filtered by author, date, path",
    "log history commit recent",
  ),
  git(
    "git_file_history",
    T.GitFileHistory,
    undefined,
    "Commits that changed a file",
    "history file",
  ),
  git(
    "git_status",
    T.GitStatus,
    undefined,
    "Branch and changed files",
    "status staged untracked branch",
  ),
  git(
    "git_diff",
    T.GitDiff,
    undefined,
    "The changed lines",
    "diff patch lines",
  ),
  git(
    "git_show",
    T.GitShow,
    undefined,
    "One commit with its changes",
    "commit show",
  ),
  git(
    "git_blame",
    T.GitBlame,
    undefined,
    "Who last changed each line",
    "blame author line",
  ),
  git(
    "git_search_commits",
    T.GitSearchCommits,
    undefined,
    "Commits by message or by code",
    "search commit message",
  ),
  git(
    "git_changed_files",
    T.GitChangedFiles,
    undefined,
    "Files that changed between two revisions",
    "files changed list",
  ),
  git(
    "git_branches",
    T.GitBranches,
    undefined,
    "Branches and tags",
    "branch tag",
  ),
  // ---------------------------------------------------------------- tests and errors
  tests(
    "test_run",
    T.RunTests,
    undefined,
    "Run tests of the project",
    "jest vitest pytest go cargo run execute",
  ),
  tests(
    "test_find_related_tests",
    T.FindTests,
    undefined,
    "Tests that belong to files",
    "related spec find",
  ),
  tests(
    "test_explain_failure",
    T.TestInspect,
    "failure",
    "The last failed run, followed to the source",
    "fail failing assertion why expected actual stack",
  ),
  tests(
    "debug_compare_expected_actual",
    T.TestInspect,
    "failure",
    "What was expected and what came, with the place",
    "expected received actual mismatch",
  ),
  tests(
    "test_compare_runs",
    T.TestInspect,
    "compare",
    "What fails now and did not before",
    "compare run newly failing fixed",
  ),
  tests(
    "test_find_flaky_tests",
    T.TestInspect,
    "flaky",
    "Tests with another outcome although nothing changed",
    "flaky unreliable intermittent random sometimes",
  ),
  tests(
    "debug_trace_error",
    T.TestInspect,
    "error",
    "An error or stack followed to the source",
    "stacktrace exception crash log debug error trace",
  ),
  tests(
    "debug_find_likely_root_cause",
    T.TestInspect,
    "error",
    "Where an error comes from, and which files on the way changed",
    "root cause why bug debug",
  ),
  tests(
    "debug_find_related_errors",
    T.TestInspect,
    "error",
    "Where else the source writes the same message",
    "similar error message thrown",
  ),
  tests(
    "run_checks",
    T.RunChecks,
    undefined,
    "Type check, linter or build of the project",
    "typecheck lint build compile tsc eslint",
  ),
  // ---------------------------------------------------------------- this computer
  system(
    "system_get_environment_info",
    T.SystemInspect,
    "overview",
    "Memory, processor, disks, GPU and the largest processes at once",
    "slow running environment machine performance resource pressure computer",
  ),
  system(
    "system_check_memory",
    T.SystemInspect,
    "memory",
    "Memory and swap in use",
    "ram swap memory pressure",
  ),
  system(
    "system_check_cpu",
    T.SystemInspect,
    "cpu",
    "How busy the processor is",
    "cpu processor load busy",
  ),
  system(
    "system_check_disk_space",
    T.SystemInspect,
    "disk",
    "Free space where the project is",
    "disk space full storage",
  ),
  system(
    "system_check_gpu",
    T.SystemInspect,
    "gpu",
    "Use and memory of the graphics card",
    "gpu vram cuda nvidia amd rocm utilization graphics",
  ),
  system(
    "system_inspect_process",
    T.SystemInspect,
    "processes",
    "Processes with processor and memory, by name",
    "process running pid program node",
  ),
  system(
    "system_check_ports",
    T.SystemInspect,
    "ports",
    "Which ports are taken, and by whom",
    "port listen eaddrinuse address in use localhost server",
  ),
  system(
    "system_get_runtime_versions",
    T.SystemInspect,
    "runtimes",
    "Versions of programs, and whether they fit the project",
    "node python go version runtime installed available",
  ),
  system(
    "system_check_dependencies",
    T.SystemInspect,
    "dependencies",
    "Packages that are missing or in a wrong version",
    "node_modules npm install missing outdated package",
  ),
  system(
    "system_check_service_status",
    T.SystemInspect,
    "service",
    "State of a service",
    "systemd systemctl service daemon running status",
  ),
  system(
    "system_list_containers",
    T.SystemInspect,
    "containers",
    "Docker containers and their state",
    "docker container compose podman",
  ),
  // ---------------------------------------------------------------- documents and files
  files(
    "document_extract_structure",
    T.FileInspect,
    "structure",
    "Headings of a document, or keys of JSON and YAML",
    "outline toc heading markdown html document structure",
  ),
  files(
    "document_read_section",
    T.FileInspect,
    "section",
    "The text below one heading",
    "section chapter summarize part",
  ),
  files(
    "document_extract_tables",
    T.FileInspect,
    "tables",
    "Tables of a Markdown or HTML file",
    "table extract markdown html",
  ),
  files(
    "document_find_references",
    T.FileInspect,
    "references",
    "Broken links, and files that name this one",
    "broken link reference mention",
  ),
  files(
    "document_compare_versions",
    T.FileInspect,
    "compare",
    "Sections or keys that differ between two files",
    "compare difference document json yaml translation",
  ),
  files(
    "file_find_related_files",
    T.FileInspect,
    "related",
    "What is imported, tested or changed together with a file",
    "related belongs together",
  ),
  files(
    "file_find_large_files",
    T.FileInspect,
    "large",
    "The largest files",
    "large big size space",
  ),
  files(
    "file_find_duplicates",
    T.FileInspect,
    "duplicates",
    "Files with the same content",
    "duplicate copy identical same",
  ),
  // ---------------------------------------------------------------- the web
  web(
    "research_find_official_docs",
    T.Research,
    undefined,
    "Answer a question from several pages, those of the makers first",
    "documentation docs official api latest library source guide best practice how",
  ),
  web(
    "research_verify_api_usage",
    T.Research,
    undefined,
    "Look for statements in the documentation (claims)",
    "verify api usage correct documentation claim library follow",
  ),
  web(
    "research_compare_solutions",
    T.Research,
    undefined,
    "Compare libraries or ways to do something",
    "compare alternative choose versus solution",
  ),
  web(
    "research_compare_versions",
    T.Research,
    undefined,
    'Versions of a package, and how far behind the installed one is (kind="versions")',
    "version latest upgrade release outdated newest update migrate changelog",
  ),
  web(
    "research_find_security_advisories",
    T.Research,
    undefined,
    'Known security problems of a package (kind="advisories")',
    "security vulnerability cve advisory audit",
  ),
  web(
    "research_find_known_issues",
    T.Research,
    undefined,
    'Issues of the repository of a package (kind="issues")',
    "github issue bug known problem library",
  ),
  web(
    "web_search",
    T.WebSearch,
    undefined,
    "One search on the web",
    "search internet online",
  ),
  web(
    "fetch_url",
    T.FetchUrl,
    undefined,
    "Read a page, a section of it, or its links",
    "page url website read open",
  ),
  // ---------------------------------------------------------------- code
  code(
    "code_search_text",
    T.GrepSearch,
    undefined,
    "Search the text of the source",
    "grep find text regex string",
  ),
  code(
    "code_search_meaning",
    T.CodebaseTool,
    undefined,
    "Search the source by meaning",
    "semantic codebase concept",
  ),
  code(
    "code_find_files",
    T.FileGlobSearch,
    undefined,
    "Files by pattern",
    "glob filename path",
  ),
  code(
    "code_outline",
    T.FileOutline,
    undefined,
    "Symbols of a file with their lines",
    "outline functions classes",
  ),
  code(
    "code_read_symbol",
    T.ReadSymbol,
    undefined,
    "The source of one symbol",
    "read function class body",
  ),
  code(
    "code_find_definition",
    T.FindDefinition,
    undefined,
    "Where a symbol is defined",
    "definition declared where",
  ),
  code(
    "code_find_references",
    T.FindReferences,
    undefined,
    "Where a symbol is used",
    "usage reference used",
  ),
  code(
    "code_rename_symbol",
    T.RenameSymbol,
    undefined,
    "Rename a symbol everywhere",
    "rename refactor",
  ),
  code(
    "code_edit",
    T.MultiEdit,
    undefined,
    "Change a file; the user reviews the diff",
    "edit change replace modify",
  ),
  code(
    "code_apply_patch",
    T.ApplyPatch,
    undefined,
    "Change several files with one patch",
    "patch files edit",
  ),
  code(
    "code_run_script",
    T.RunReadScript,
    undefined,
    "A short read-only script that calls several search tools",
    "script batch loop many",
  ),
  code(
    "terminal_run",
    T.RunTerminalCommand,
    undefined,
    "Run a command",
    "shell bash command terminal",
    {
      not: "anything that a tool here does: they are bounded, and most need no approval",
    },
  ),
  // ---------------------------------------------------------------- the task
  task(
    "workflow_create_checklist",
    T.UpdatePlan,
    undefined,
    "The steps of the task, and which are done",
    "plan checklist steps todo",
  ),
  task(
    "workflow_validate_plan",
    T.UpdatePlan,
    undefined,
    "Change the plan when something else turned out",
    "validate plan adjust",
  ),
  task(
    "workflow_summarize_task",
    T.GetTaskState,
    undefined,
    "What is known of this task: findings, changes, checks",
    "summary state progress evidence blockers",
  ),
  task(
    "workflow_find_blockers",
    T.GetTaskState,
    undefined,
    "What the task waits for",
    "blocker open stuck",
  ),
  task(
    "workflow_prepare_handoff",
    T.SaveTaskState,
    undefined,
    "Keep what was found out for later or for another session",
    "handoff save remember continue",
  ),
  task(
    "workflow_compare_artifacts",
    T.FileInspect,
    "compare",
    "Two documents, configurations or source files side by side",
    "compare artifact",
  ),
  task(
    "workflow_generate_report",
    T.DataReport,
    undefined,
    "A report with tables and charts",
    "report generate",
  ),
  task(
    "workflow_run",
    T.RunWorkflow,
    undefined,
    "Run an installed workflow step by step",
    "workflow procedure steps",
  ),
  task(
    "ask_user",
    T.AskUser,
    undefined,
    "Ask the user a question with choices",
    "question clarify choose decide",
  ),
  task(
    "project_memory",
    T.GetProjectMemory,
    undefined,
    "What was written down about this project",
    "memory convention remember knowledge",
  ),
  task(
    "skill_read",
    T.ReadSkill,
    undefined,
    "Read an installed skill",
    "skill instructions guide",
  ),
  task(
    "capability_create",
    T.DraftCapability,
    undefined,
    "Draft a new tool, skill or workflow; the user installs it",
    "create custom tool reusable extend capability new missing",
  ),
];

export const operationNamed = (name: string) =>
  OPERATIONS.find((o) => o.name === name.trim().toLowerCase());
export const operationsOf = (tool: string) =>
  OPERATIONS.filter((o) => o.tool === tool);

// ------------------------------------------------------------------ search

interface Indexed {
  op: Operation;
  name: Set<string>;
  words: Set<string>;
  does: Set<string>;
}
/** Names that a capital letter in the middle would divide. */
const ONE =
  /postgresql|mysql|sqlite|openapi|graphql|typeorm|javascript|typescript|github/gi;
const stems = (s: string) =>
  new Set(wordsIn(s.replace(ONE, (w) => w.toLowerCase()).replace(/_/g, " ")));
let index: Indexed[] | undefined;
let rare: Map<string, number>;
function indexed(): Indexed[] {
  if (index) return index;
  index = OPERATIONS.map((o) => ({
    op: o,
    name: stems(o.name),
    words: stems(o.words),
    does: stems(o.does),
  }));
  rare = new Map();
  for (const i of index)
    for (const w of new Set([...i.name, ...i.words, ...i.does]))
      rare.set(w, (rare.get(w) ?? 0) + 1);
  return index;
}
/** Of a wish, not of what it is about. */
const EMPTY = stems(
  "need want inspect find show get look check tell help please should would like use using tool capability way something thing how what which project my our this that it all any new some two compare list make give see know",
);

/** Operations for what somebody wants to do, best first; nothing when no word fits. */
export function rank(
  query: string,
  limit = 6,
): { op: Operation; score: number; hit: number }[] {
  const all = indexed();
  const q = [...stems(query)];
  const strong = q.filter((w) => !EMPTY.has(w));
  const weight = (w: string) =>
    (Math.log(all.length / (rare.get(w) ?? all.length)) + 0.5) *
    (EMPTY.has(w) ? 0.35 : 1);
  const scored = all.map((i) => {
    let score = 0;
    let hit = 0;
    for (const w of q) {
      const s = i.name.has(w)
        ? 3
        : i.words.has(w)
          ? 2
          : i.does.has(w)
            ? 1.2
            : 0;
      if (s > 0 && !EMPTY.has(w)) hit++;
      score += s * weight(w);
    }
    // more of the wish in one of them counts more than one word many times
    return {
      op: i.op,
      hit,
      score:
        strong.length > 0 && hit === 0
          ? 0
          : score * (1 + 0.25 * Math.max(0, hit - 1)),
    };
  });
  const list = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  const best = list[0]?.score ?? 0;
  // one word of several is a guess, and guesses are few
  const guess = strong.length > 1 && !list.some((s) => s.hit > 1);
  return list
    .filter((s) => s.score >= Math.max(2.5, best * 0.45))
    .slice(0, guess ? 3 : limit);
}

/** The word alone stands for all of it. */
const WHOLE: [Category, RegExp][] = [
  ["database", /^(databases?|db|sql|postgres(ql)?|sqlite)$/i],
  ["data", /^(data|csv|dataset|chart|statistics?)$/i],
];
/** These work together: what one finds the next one needs. */
const TOGETHER: ReadonlySet<Category> = new Set(["database", "data"]);

/** Tools that a search is for: they get into the list of the conversation. */
export function toolsFor(query: string): string[] {
  const ranked = rank(query);
  const sure = ranked.filter((r) => r.hit > 1);
  const found = (sure.length > 0 ? sure : ranked).map((r) => r.op);
  const whole = WHOLE.filter(([, re]) => re.test(query.trim())).map(([c]) => c);
  // only what the best ones belong to: the last of six is often a guess
  const groups = new Set([
    ...whole,
    ...found
      .slice(0, 2)
      .map((o) => o.category)
      .filter((c) => TOGETHER.has(c)),
  ]);
  return [
    ...new Set([
      ...OPERATIONS.filter((o) => groups.has(o.category)).map((o) => o.tool),
      ...found.map((o) => o.tool),
    ]),
  ];
}

/** Of a call of `find_capabilities`: what was searched, one operation by its name, or a category. */
export function toolsAsked(args: any): string[] {
  if (typeof args?.name === "string" && args.name.trim()) {
    const o = operationNamed(args.name);
    if (o) return TOGETHER.has(o.category) ? toolsFor(o.category) : [o.tool];
    return ABOUT[args.name.trim()] ? [args.name.trim()] : [];
  }
  if (typeof args?.category === "string" && args.category in CATEGORIES)
    return [
      ...new Set(
        OPERATIONS.filter((o) => o.category === args.category).map(
          (o) => o.tool,
        ),
      ),
    ];
  return typeof args?.query === "string" ? toolsFor(args.query) : [];
}

export const callText = (o: Operation) =>
  `${o.tool}${
    o.args
      ? ` ${Object.entries(o.args)
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .join(" ")}`
      : ""
  }`;
export const CATALOG_VERSION = "8.5";
