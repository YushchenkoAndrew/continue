import { ContextItem, ToolCallState } from "core";
import { BuiltInToolNames as T } from "core/tools/builtIn";
import {
  base,
  FILE_KEYS,
  pick,
  QUERY_KEYS,
  short,
  SYMBOL_KEYS,
} from "./activityTitle";

/**
 * Presentation data for one tool call, derived only from its name, its arguments, its status
 * and what the tool actually returned. Nothing here comes from model-written text, and a
 * result summary is only produced from the result: when the result does not say enough, the
 * summary says less.
 */

export type ActivityKind =
  | "search"
  | "read"
  | "edit"
  | "create"
  | "web"
  | "plan"
  | "run"
  | "explore"
  | "review"
  | "ask"
  | "other";

export type ActivityStatus =
  "running" | "pending" | "done" | "failed" | "canceled";

export interface ToolActivity {
  kind: ActivityKind;
  /** Short action name: "Reading", "Searching codebase", ... */
  label: string;
  /** The thing acted on (file, query, symbol): shown as code. */
  target?: string;
  status: ActivityStatus;
  /** One line about what happened. Only set once the call finished. */
  summary?: string;
  /** Up to three files or sources the result refers to. */
  sources: string[];
  /** Short error text for failed calls. */
  error?: string;
}

const STATUS: Record<ToolCallState["status"], ActivityStatus> = {
  generating: "running",
  calling: "running",
  generated: "pending",
  done: "done",
  errored: "failed",
  canceled: "canceled",
};

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

const lineCount = (text: string): number =>
  text.split("\n").filter((l) => l.trim() !== "").length;

const outputText = (items: ContextItem[] | undefined): string =>
  (items ?? []).map((i) => i.content ?? "").join("\n");

const NO_RESULTS =
  /returned no results|no results|no files\/folders found|no matches/i;

function uriName(item: ContextItem): string | undefined {
  const v = item.uri?.value;
  if (v && item.uri?.type === "file") return base(v);
  if (v && item.uri?.type === "url") {
    try {
      return new URL(v).hostname;
    } catch {
      return short(v, 30);
    }
  }
  return undefined;
}

function sourcesOf(items: ContextItem[] | undefined, max = 3): string[] {
  const seen = new Set<string>();
  for (const item of items ?? []) {
    const n = uriName(item);
    if (n) seen.add(n);
    if (seen.size >= max) break;
  }
  return [...seen];
}

/** The error text of a failed call, without the instructions appended to it for the model. */
export function errorOf(st: ToolCallState): string | undefined {
  if (st.status !== "errored") return undefined;
  const raw = st.output?.[0]?.content ?? "";
  const m = raw.match(
    /failed with the message:\s*([\s\S]*?)(?:\n\s*\n(?:Please try something else|Correct the arguments and)|$)/,
  );
  const text = (m ? m[1] : raw).trim();
  return text || "The tool reported an error.";
}

function grepSummary(items: ContextItem[] | undefined): {
  text: string;
  sources: string[];
} {
  const text = outputText(items);
  if (NO_RESULTS.test(text) && lineCount(text) <= 2)
    return { text: "No matches", sources: [] };
  // the result says how many there are; what follows can be one page of them
  const total = /((?:more than )?\d+ match(?:es)? in \d+ files?)\b/.exec(
    text.split("\n").find((l) => / match(es)? in \d+ file/.test(l)) ?? "",
  )?.[1];
  if (total) {
    const files = text
      .split("\n")
      .filter((l) => /^\.\/\S/.test(l))
      .map((l) => base(l.slice(2).replace(/ \(\d+ matches\)$/, "")));
    return { text: `Found ${total}`, sources: [...new Set(files)].slice(0, 3) };
  }
  // Results are "path" lines followed by indented match lines (or one item per file).
  const split = (items ?? []).filter((i) =>
    i.name?.startsWith("Search results in "),
  );
  let files: string[];
  let matches = 0;
  if (split.length) {
    files = split.map((i) =>
      base(i.uri?.value ?? i.name.replace("Search results in ", "")),
    );
    matches = split.reduce((n, i) => n + lineCount(i.content ?? ""), 0);
  } else {
    files = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      if (/^\S/.test(line)) files.push(base(line.replace(/^\.\//, "")));
      else matches++;
    }
  }
  const unique = [...new Set(files)];
  if (!unique.length && !matches) return { text: "Found results", sources: [] };
  return {
    text:
      matches > 0
        ? `Found ${plural(matches, "match", "matches")} in ${plural(unique.length, "file")}`
        : `Found matches in ${plural(unique.length, "file")}`,
    sources: unique.slice(0, 3),
  };
}

function readSummary(items: ContextItem[] | undefined): string | undefined {
  const first = items?.[0];
  if (!first) return undefined;
  const m = first.description?.match(/lines (\d+)-(\d+)/);
  if (m) {
    const n = Number(m[2]) - Number(m[1]) + 1;
    if (n > 0) return `Read ${plural(n, "line")}`;
  }
  const long = /: (\d+) lines, about \d+ tokens .*Too long/.exec(
    first.content ?? "",
  );
  if (long) return `Read the outline (${long[1]} lines)`;
  const n = lineCount(first.content ?? "");
  return n ? `Read ${plural(n, "line")}` : undefined;
}

function summarize(st: ToolCallState): { summary?: string; sources: string[] } {
  const name = st.toolCall.function?.name;
  const items = st.output;
  const args = (st.parsedArgs ?? {}) as Record<string, any>;
  const sources = sourcesOf(items);
  const text = outputText(items);

  switch (name) {
    case T.ReadFile:
    case T.ReadFileRange:
    case T.ReadCurrentlyOpenFile:
      return { summary: readSummary(items), sources: [] };
    case T.FileOutline:
    case T.ReadSymbol:
      return {
        summary: items?.length
          ? `Read ${plural(lineCount(text), "line")}`
          : undefined,
        sources: [],
      };
    case T.GrepSearch: {
      const g = grepSummary(items);
      return { summary: g.text, sources: g.sources };
    }
    case T.FileGlobSearch: {
      if (NO_RESULTS.test(text) && lineCount(text) <= 2)
        return { summary: "No files matched", sources: [] };
      const first = items?.find((i) => i.name === "File results");
      const files = (first?.content ?? "").split("\n").filter(Boolean);
      return {
        summary: files.length
          ? `Found ${plural(files.length, "file")}`
          : undefined,
        sources: files.slice(0, 3).map(base),
      };
    }
    case T.LSTool:
    case T.ViewSubdirectory:
    case T.ViewRepoMap:
    case T.ProjectMap: {
      if (NO_RESULTS.test(text) && lineCount(text) <= 2)
        return { summary: "Nothing found", sources: [] };
      const n = lineCount(items?.[0]?.content ?? "");
      return {
        summary: n ? `Listed ${plural(n, "entry", "entries")}` : undefined,
        sources: [],
      };
    }
    case T.SearchWeb:
    case T.WebSearch: {
      const results = (items ?? []).filter(
        (i) => i.name !== "Truncation warning",
      );
      return {
        summary: results.length
          ? `Found ${plural(results.length, "result")}`
          : "No results",
        sources: sourcesOf(results),
      };
    }
    case T.FetchUrl:
    case T.FetchUrlContent:
      return {
        summary: items?.length
          ? `Fetched ${plural(items.length, "page")}`
          : undefined,
        sources,
      };
    case T.CodebaseTool:
    case T.FindDefinition:
    case T.FindReferences:
    case T.GetImplementations:
    case T.GetTypeDefinition:
    case T.GetCallHierarchy:
    case T.FindTests: {
      if (NO_RESULTS.test(text) && lineCount(text) <= 2)
        return { summary: "No results", sources: [] };
      return {
        summary: items?.length
          ? `Found ${plural(items.length, "result")}`
          : undefined,
        sources,
      };
    }
    case T.CreateNewFile:
      return { summary: "Created the file", sources: [] };
    case T.EditExistingFile:
    case T.ReplaceLines:
    case T.InsertLines:
      return { summary: "Updated the file", sources: [] };
    case T.SingleFindAndReplace:
      return { summary: "Replaced 1 section", sources: [] };
    case T.MultiEdit: {
      const n = Array.isArray(args.edits) ? args.edits.length : 0;
      return {
        summary: n ? `Updated ${plural(n, "section")}` : "Updated the file",
        sources: [],
      };
    }
    case T.ApplyPatch:
      return {
        summary:
          typeof st.processedArgs?.summary === "string"
            ? short(st.processedArgs.summary, 90)
            : "Applied the patch",
        sources: [],
      };
    case T.UpdatePlan: {
      const n = Array.isArray(args.steps) ? args.steps.length : 0;
      return {
        summary: n ? `Plan has ${plural(n, "step")}` : "Updated the plan",
        sources: [],
      };
    }
    case T.AskUser:
      return { summary: "Answered", sources: [] };
    case T.RunTerminalCommand:
    case T.RunTests:
    case T.RunChecks: {
      // the panel below the call says it all
      if (items?.some((i) => i.testResult))
        return { summary: undefined, sources: [] };
      const n = lineCount(text);
      return {
        summary: n ? `Output: ${plural(n, "line")}` : "Finished",
        sources: [],
      };
    }
    default: {
      // Unknown tool: say only what the result itself offers. Notes to the model are no results.
      const own = items?.filter((i) => !i.hidden && i.name !== "Task state");
      const first = own?.[0];
      if (!first) return { summary: undefined, sources: [] };
      const d = (
        first.description ||
        first.content.trim().split("\n")[0] ||
        first.name
      ).trim();
      return {
        summary:
          own!.length > 1
            ? `${plural(own!.length, "result")}`
            : d
              ? short(d, 90)
              : undefined,
        sources,
      };
    }
  }
}

export function describeActivity(st: ToolCallState): ToolActivity {
  const name = st.toolCall.function?.name;
  const args = (st.parsedArgs ?? {}) as Record<string, unknown>;
  const file = base(pick(args, FILE_KEYS));
  const query = short(pick(args, QUERY_KEYS), 60);
  const symbol = short(pick(args, SYMBOL_KEYS) || file, 40);
  const status = STATUS[st.status] ?? "running";

  const make = (
    kind: ActivityKind,
    label: string,
    target?: string,
  ): ToolActivity => {
    const done = status === "done";
    const failed = status === "failed";
    const res = done
      ? summarize(st)
      : { summary: undefined, sources: [] as string[] };
    return {
      kind,
      label,
      target: target || undefined,
      status,
      summary: res.summary,
      sources: res.sources,
      error: failed ? errorOf(st) : undefined,
    };
  };

  switch (name) {
    case T.ReadFile:
    case T.ReadFileRange:
    case T.ReadCurrentlyOpenFile:
      return make("read", "Reading", file);
    case T.FileOutline:
      return make("read", "Outlining", file);
    case T.ReadSymbol:
      return make("read", "Reading symbol", symbol);
    case T.LSTool:
    case T.ViewSubdirectory:
    case T.ViewRepoMap:
    case T.ProjectMap:
      return make(
        "explore",
        "Exploring",
        base(pick(args, ["dirPath", "path"])) || "project",
      );
    case T.GrepSearch:
      return make("search", "Searching code", query);
    case T.FileGlobSearch:
      return make(
        "search",
        "Finding files",
        short(pick(args, ["pattern"]), 60),
      );
    case T.CodebaseTool:
      return make("search", "Searching codebase", query);
    case T.FindDefinition:
    case T.GetTypeDefinition:
    case T.GetHoverInfo:
      return make("search", "Finding definition", symbol);
    case T.FindReferences:
      return make("search", "Finding usages", symbol);
    case T.GetImplementations:
    case T.GetCallHierarchy:
    case T.DependencyGraph:
      return make("search", "Tracing dependencies", symbol);
    case T.FindTests:
      return make("search", "Finding tests", symbol);
    case T.PrepareContext:
      return make("explore", "Gathering context");
    case T.EditExistingFile:
    case T.SingleFindAndReplace:
    case T.MultiEdit:
    case T.ReplaceLines:
    case T.InsertLines:
      return make("edit", "Editing", file);
    case T.CreateNewFile:
      return make("create", "Creating", file);
    case T.ApplyPatch:
      return make("edit", "Applying patch");
    case T.RenameSymbol:
      return make("edit", "Renaming", symbol);
    case T.ViewDiff:
      return make("review", "Reviewing changes");
    case T.GitStatus:
    case T.GitBranches:
    case T.GitLog:
    case T.GitShow:
    case T.GitDiff:
    case T.GitFileHistory:
    case T.GitBlame:
    case T.GitChangedFiles:
    case T.GitSearchCommits:
      return make("review", "Reading Git history", file);
    case T.RunTerminalCommand:
      return make("run", "Running", short(pick(args, ["command"]), 60));
    case T.RunTests:
      return make("run", "Running tests");
    case T.RunChecks:
      return make("run", "Running checks");
    case T.SearchWeb:
    case T.WebSearch:
      return make("web", "Searching the web", query);
    case T.FetchUrl:
    case T.FetchUrlContent:
      return make("web", "Reading page", short(pick(args, ["url"]), 60));
    case T.UpdatePlan:
      return make("plan", "Planning");
    case T.RunReadScript:
      return make("search", "Looking things up with a script");
    case T.FindCapabilities:
      return make(
        "search",
        "Looking for skills and tools",
        pick(args, ["query", "name", "guide"]),
      );
    case T.ReadSkill:
      return make("read", "Reading skill", pick(args, ["skillName"]));
    case T.DraftCapability:
      return make("create", "Drafting", pick(args, ["name"]));
    case T.ChangeCapability: {
      const title = {
        install: "Installing",
        enable: "Switching on",
        disable: "Switching off",
        revert: "Going back to an earlier",
        remove: "Removing",
      }[String(args.action)];
      return make("edit", title ?? "Changing", pick(args, ["name"]));
    }
    case T.RunWorkflow:
      return args.step
        ? make("plan", "Workflow step done:", pick(args, ["step"]))
        : make(
            "run",
            args.resume ? "Resuming the workflow" : "Workflow",
            pick(args, ["name"]),
          );
    case T.SaveTaskState:
    case T.UpdateProjectMemory:
      return make("plan", "Saving task state");
    case T.GetTaskState:
    case T.GetProjectMemory:
      return make("plan", "Loading task state");
    case T.AskUser:
      return make("ask", "Asking you");
    default:
      return make("other", st.tool?.displayTitle ?? name ?? "Tool");
  }
}

/** Counts per kind for the group header: "2 searches · 3 reads · 1 edit". */
const KIND_NOUN: Record<ActivityKind, [string, string]> = {
  search: ["search", "searches"],
  read: ["read", "reads"],
  edit: ["edit", "edits"],
  create: ["new file", "new files"],
  web: ["web lookup", "web lookups"],
  plan: ["plan update", "plan updates"],
  run: ["command", "commands"],
  explore: ["exploration", "explorations"],
  review: ["review", "reviews"],
  ask: ["question", "questions"],
  other: ["other call", "other calls"],
};

export function describeGroup(states: ToolCallState[]): string {
  const counts = new Map<ActivityKind, number>();
  let failed = 0;
  for (const st of states) {
    const a = describeActivity(st);
    counts.set(a.kind, (counts.get(a.kind) ?? 0) + 1);
    if (a.status === "failed") failed++;
  }
  const parts = [...counts.entries()].map(
    ([k, n]) => `${n} ${KIND_NOUN[k][n === 1 ? 0 : 1]}`,
  );
  if (failed) parts.push(`${failed} failed`);
  return parts.join(" · ");
}
