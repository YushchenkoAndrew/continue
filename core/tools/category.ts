import { BuiltInToolNames } from "./builtIn";

/** What kind of work a tool does: for the list of all tools and for the report on how they do. */
const CATEGORY: [RegExp, string][] = [
  [/^git_|^view_diff$/, "git"],
  [
    /^(multi_edit|replace_lines|insert_lines|apply_patch|rename_symbol|create_new_file|edit_existing_file|single_find_and_replace)$/,
    "edit",
  ],
  [/^(run_|find_tests)/, "run"],
  [
    /^(web_search|search_web|fetch_url|fetch_url_content|research|api_request)$/,
    "network",
  ],
  [/^db_/, "database"],
  [/^test_inspect$/, "run"],
  [/^data_/, "data"],
  [
    /memory|task_state|update_plan|ask_user|capabilit|workflow|rule|read_skill|prepare_context/,
    "task",
  ],
  [/./, "read"],
];
const BUILT_IN = new Set<string>(Object.values(BuiltInToolNames));
/** Tools of the user and of MCP servers are one kind: what they do is not known here. */
export const categoryOfTool = (name: string) =>
  BUILT_IN.has(name) ? CATEGORY.find(([p]) => p.test(name))![1] : "your own";
