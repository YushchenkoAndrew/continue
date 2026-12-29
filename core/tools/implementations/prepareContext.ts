import { ToolImpl } from ".";
import { RangeInFile, ToolExtras } from "../..";
import { retrieveContextItemsFromEmbeddings } from "../../context/retrieval/retrieval";
import { resolveSymbol } from "../symbols/resolve";
import { symbolIndex } from "../symbols/SymbolIndexService";
import { memoryPaths } from "../memory/memoryStore";
import {
  getProjectIndex,
  ProjectIndex,
  toFileUri,
  toRelative,
} from "../projectIndex/projectIndex";
import { readBudgetChars } from "./readBudget";
import {
  CHANGE_ROLES,
  ContextGroup,
  inferRole,
  renderContextFileLine,
  renderContextGroups,
} from "../../util/contextMap";

interface Cand {
  score: number;
  why: string[];
  group: ContextGroup;
  range?: string;
  snip?: string;
}
const GROUP_RANK: Record<ContextGroup, number> = {
  change: 0,
  related: 1,
  similar: 2,
};

const DOC_FILES =
  /^(README|CONTRIBUTING|ARCHITECTURE|CLAUDE|AGENTS|CONVENTIONS)(\.[a-z]+)?$|^docs\/[^/]+\.md$/i;
const STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "into",
  "add",
  "fix",
  "make",
  "use",
  "new",
  "when",
  "should",
  "need",
  "please",
  "update",
  "change",
  "implement",
  "function",
  "class",
  "file",
  "code",
]);

/** Identifier-like and path-like tokens mentioned in the task text. */
export function extractTaskTerms(task: string): {
  paths: string[];
  identifiers: string[];
} {
  const paths = [...task.matchAll(/[\w@./-]+\.[a-z]{1,5}\b/gi)]
    .map((m) => m[0])
    .filter(
      (p) =>
        p.includes("/") ||
        /\.(ts|tsx|js|jsx|py|go|rs|java|kt|rb|php|cs|json|md|ya?ml)$/i.test(p),
    );
  const ids = new Set<string>();
  for (const m of task.matchAll(/`([^`\s]{2,60})`/g)) ids.add(m[1]);
  for (const m of task.matchAll(
    /\b([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+|[a-z]+(?:[A-Z][a-z0-9]*)+|[a-z0-9]+(?:_[a-z0-9]+)+)\b/g,
  ))
    ids.add(m[1]);
  return {
    paths: [...new Set(paths)],
    identifiers: [...ids]
      .filter((i) => !STOP.has(i.toLowerCase()))
      .slice(0, 12),
  };
}

/** A long, generic task (a pasted QA case) embeds poorly: search with its head and key terms. */
export function semanticQuery(
  task: string,
  terms: { paths: string[]; identifiers: string[] },
): string {
  if (task.length <= 400) return task;
  const head = task.slice(0, 200).replace(/\s+/g, " ");
  return `${head} ${[...terms.paths, ...terms.identifiers].join(" ")}`.trim();
}

function snippet(text: string, lines = 3): string {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) =>
        l && !l.startsWith("//") && !l.startsWith("*") && !l.startsWith("#"),
    )
    .slice(0, lines)
    .map((l) => (l.length > 100 ? l.slice(0, 100) + "…" : l))
    .join(" ⏎ ");
}

async function semantic(
  task: string,
  extras: ToolExtras,
  index: ProjectIndex,
): Promise<{ path: string; range: string; why: string; snip: string }[]> {
  try {
    const items = await retrieveContextItemsFromEmbeddings(
      {
        config: extras.config,
        fullInput: task,
        embeddingsProvider: extras.config.selectedModelByRole.embed,
        reranker: extras.config.selectedModelByRole.rerank,
        llm: extras.llm,
        ide: extras.ide,
        selectedCode: [] as RangeInFile[],
        fetch: extras.fetch,
        isInAgentMode: true,
      },
      undefined,
      undefined,
    );
    // retrieval prepends a generic "Instructions" item (a prompt, not code): drop it
    return items
      .filter((it) => it.name !== "Instructions")
      .slice(0, 6)
      .map((it) => ({
        // the hit's `description` is only the last two path parts; models cite what they see
        path:
          it.uri?.type === "file"
            ? toRelative(index, it.uri.value)
            : it.description,
        range: it.name.match(/\(([\d-]+)\)/)?.[1] ?? "",
        why: "semantic match for the task",
        snip: snippet(it.content),
      }));
  } catch {
    return [];
  }
}

async function conventions(
  index: ProjectIndex,
  extras: ToolExtras,
): Promise<string[]> {
  const rows: string[] = [];
  try {
    const mem = memoryPaths(index.rootUri).project;
    if (await extras.ide.fileExists(mem)) {
      const text = await extras.ide.readFile(mem);
      const lines = text
        .split("\n")
        .filter((l) => /^\s*-\s+\[verified\]/.test(l))
        .slice(0, 8);
      if (lines.length)
        rows.push(
          `Project memory (verified, ${lines.length} shown; full: get_project_memory):`,
          ...lines.map((l) => `  ${l.trim()}`),
        );
    }
  } catch {
    /* ignore */
  }
  const docs = index.files.filter((f) => DOC_FILES.test(f)).slice(0, 6);
  if (docs.length) rows.push(`Docs to consult if needed: ${docs.join(", ")}`);
  const rules = index.files
    .filter((f) => f.startsWith(".continue/rules/"))
    .slice(0, 5);
  if (rules.length)
    rows.push(`Rules: ${rules.join(", ")} (already applied by the system)`);
  return rows;
}

export const prepareContextImpl: ToolImpl = async (args, extras) => {
  const task = String(args?.task ?? "").trim();
  if (!task) throw new Error("`task` is required.");
  const index = await getProjectIndex(extras.ide);
  const out: string[] = [];

  const given = (
    Array.isArray(args?.files) ? args.files : args?.files ? [args.files] : []
  ).map((f: unknown) => toRelative(index, String(f)));
  const terms = extractTaskTerms(task);
  const explicitSymbols: string[] = (
    Array.isArray(args?.symbols)
      ? args.symbols
      : args?.symbols
        ? [args.symbols]
        : []
  ).map(String);
  const identifiers = [...new Set([...explicitSymbols, ...terms.identifiers])];

  // 1. Discovery: files named in the task, semantic hits, same-name siblings, import neighbours
  //    and name matches, scored and grouped. Deterministic apart from the embedding query.
  const fileSet = new Set(index.files);
  const mentioned = terms.paths
    .map((p) => toRelative(index, p))
    .map((p) => index.files.find((f) => f === p || f.endsWith("/" + p)))
    .filter((f): f is string => !!f);
  const explicit = [...new Set([...given, ...mentioned])].filter((f) =>
    fileSet.has(f),
  );
  const hits = await semantic(semanticQuery(task, terms), extras, index);

  const cands = new Map<string, Cand>();
  const add = (
    path: string,
    score: number,
    why: string,
    group: ContextGroup,
    extra?: { range?: string; snip?: string },
  ) => {
    // tests have their own section below, unless the task named one
    if (!fileSet.has(path) || (inferRole(path) === "test" && score < 100))
      return;
    const c = cands.get(path);
    if (!c) {
      cands.set(path, { score, why: [why], group, ...extra });
      return;
    }
    c.score = Math.max(c.score, score);
    if (GROUP_RANK[group] < GROUP_RANK[c.group]) c.group = group;
    if (!c.why.includes(why)) c.why.push(why);
    if (!c.range && extra?.range) Object.assign(c, extra);
  };
  const base = (p: string) => p.split("/").pop() ?? p;
  const stemOf = (p: string) => base(p).split(".")[0];

  for (const f of explicit)
    add(f, 100, given.includes(f) ? "given" : "named in task", "change");
  hits.forEach((h, i) =>
    add(h.path, 60 - i * 4, h.why, "change", { range: h.range, snip: h.snip }),
  );

  // files that get their outline and imports read: the named ones, then the best semantic hits
  const focus = [...explicit];
  for (const h of hits) {
    if (focus.length >= 4) break;
    if (
      fileSet.has(h.path) &&
      !focus.includes(h.path) &&
      inferRole(h.path) !== "test"
    )
      focus.push(h.path);
  }
  focus.splice(4);

  // same file-name stem (supplier-events.controller.ts <-> supplier-events.service.ts, ...dto.ts)
  for (const f of focus) {
    const stem = stemOf(f);
    if (stem.length < 3) continue;
    const dir = f.slice(0, f.lastIndexOf("/") + 1);
    index.sourceFiles
      .filter((p) => p !== f && stemOf(p) === stem && inferRole(p) !== "test")
      .slice(0, 6)
      .forEach((p) =>
        add(
          p,
          p.startsWith(dir) ? 50 : 45,
          `same name as ${base(f)}`,
          CHANGE_ROLES.has(inferRole(p)) ? "change" : "related",
        ),
      );
  }
  // import neighbours of the focus files (verified from import statements)
  for (const f of focus) {
    (index.importsOf.get(f) ?? [])
      .slice(0, 6)
      .forEach((e) => add(e.to, 35, `imported by ${base(f)}`, "related"));
    (index.importedBy.get(f) ?? [])
      .slice(0, 5)
      .forEach((e) => add(e.from, 30, `imports ${base(f)}`, "related"));
  }
  // existing code for similar functionality: file names containing a distinctive task word
  const words = [
    ...new Set(task.toLowerCase().match(/[a-z][a-z0-9]{4,}/g) ?? []),
  ]
    .filter((w) => !STOP.has(w))
    .slice(0, 8);
  for (const w of words) {
    const named = index.sourceFiles.filter(
      (p) => base(p).toLowerCase().includes(w) && inferRole(p) !== "test",
    );
    if (named.length === 0 || named.length > 12) continue; // a word that names everything names nothing
    named
      .slice(0, 4)
      .forEach((p) =>
        add(
          p,
          40,
          `name matches "${w}"`,
          focus.length === 0 ? "change" : "similar",
        ),
      );
  }

  const groups: Record<ContextGroup, string[]> = {
    change: [],
    related: [],
    similar: [],
  };
  const caps: Record<ContextGroup, number> = {
    change: 8,
    related: 6,
    similar: 5,
  };
  [...cands.entries()]
    .sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
    .forEach(([path, c]) => {
      if (groups[c.group].length >= caps[c.group]) return;
      groups[c.group].push(
        renderContextFileLine(
          {
            path,
            role: inferRole(path),
            group: c.group,
            why: c.why.join("; "),
          },
          { range: c.range, snip: c.snip },
        ),
      );
    });
  const sections = renderContextGroups(groups);
  if (sections.length === 0)
    out.push(
      "Relevant files:",
      "  (none found; try codebase or grep_search with specific terms)",
    );
  else out.push(...sections);

  // 2. per-file outline + dependencies
  const deps: string[] = [];
  const symbolRows: string[] = [];
  for (const f of focus) {
    let content = "";
    try {
      content = await extras.ide.readFile(toFileUri(index, f));
    } catch {
      continue;
    }
    const file = await symbolIndex.load(
      extras.ide,
      toFileUri(index, f),
      content,
    );
    const top = file.index.roots
      .slice(0, 12)
      .map(
        (n) =>
          `${n.kind} ${n.name} ${n.range.startLine + 1}-${n.range.endLine + 1}`,
      );
    if (file.index.status === "unsupported" || file.index.status === "error")
      symbolRows.push(
        `  ${f}: (symbols unavailable for this file type; use read_file)`,
      );
    else if (top.length)
      symbolRows.push(
        `  ${f}: ${top.join("; ")}${file.index.status === "partial" ? " (outline incomplete)" : ""}`,
      );
    const imps = (index.importsOf.get(f) ?? [])
      .slice(0, 6)
      .map((e) => `${e.to}:${e.line}`);
    const by = index.importedBy.get(f) ?? [];
    deps.push(
      `  ${f}: imports ${imps.join(", ") || "none in project"}; imported by ${by.length}${
        by.length
          ? ` (${by
              .slice(0, 5)
              .map((e) => e.from)
              .join(", ")}${by.length > 5 ? ", …" : ""})`
          : ""
      }`,
    );

    // 3. named symbols located in this file (verified by the symbol index; references via provider)
    for (const id of identifiers) {
      const res = resolveSymbol(file.index, id);
      const found =
        res.status === "found"
          ? [res.match]
          : res.status === "ambiguous"
            ? res.matches.slice(0, 3)
            : [];
      for (const m of found) {
        let refs = "";
        if (extras.ide.languageQuery) {
          try {
            const at = m.node.selectionRange ?? m.node.range;
            const r = await extras.ide.languageQuery({
              kind: "references",
              filepath: toFileUri(index, f),
              line: at.startLine,
              character: at.startColumn,
            });
            if (r.supported && r.locations) {
              const files = new Set(
                r.locations.map((l) => toRelative(index, l.filepath)),
              );
              refs = `; ${r.locations.length} references in ${files.size} files (verified)`;
            }
          } catch {
            /* provider optional */
          }
        }
        symbolRows.push(
          `  ${m.node.kind} ${m.node.qualifiedName} at ${f}:${m.node.range.startLine + 1}-${m.node.range.endLine + 1}${refs}`,
        );
      }
    }
  }
  if (symbolRows.length) out.push("Symbols:", ...symbolRows.slice(0, 20));
  if (deps.length) out.push("Dependencies (verified from imports):", ...deps);

  // 4. tests that likely cover the focus files (name based; run only if the user asks)
  const tests = focus.flatMap((f) => {
    const base = (f.split("/").pop() ?? f).replace(/\.[^.]+$/, "");
    return index.files
      .filter(
        (t) =>
          /(\.|_)(test|spec)\.|(^|\/)(tests?|__tests__)\//i.test(t) &&
          (t.split("/").pop() ?? "").includes(base),
      )
      .slice(0, 2);
  });
  if (tests.length)
    out.push(
      `Related tests (name match, not run): ${[...new Set(tests)].join(", ")}`,
    );

  const conv = await conventions(index, extras);
  if (conv.length)
    out.push(
      "Conventions:",
      ...conv.map((c) => (c.startsWith("  ") ? c : `  ${c}`)),
    );

  out.push("Next: read_symbol/read_file only for the parts you will change.");

  let text = out.join("\n");
  const max = Math.floor(
    readBudgetChars(extras.config.selectedModelByRole.chat?.contextLength) *
      0.8,
  );
  if (text.length > max) text = text.slice(0, max) + "\n…[truncated]";
  return [
    { name: "Prepared context", description: "Task context", content: text },
  ];
};
