import { pathToFileURL } from "node:url";
import { ToolImpl } from ".";
import { RangeInFile, ToolExtras } from "../..";
import { retrieveContextItemsFromEmbeddings } from "../../context/retrieval/retrieval";
import { listRepos, parseStatusV2, runGit } from "../../git/gitCore";
import { extractTaskTerms } from "../../util/taskTerms";
import { doubtAbout, factsFor, showEntry } from "../memory/knowledge";
import { memoryPaths, parseDoc, PROJECT_SECTIONS } from "../memory/memoryStore";
import {
  getProjectIndexes,
  ProjectIndex,
  toFileUri,
  toRelative,
} from "../projectIndex/projectIndex";
import { rankFiles, Ranking } from "../projectIndex/rank";
import { mapTokens, taskMap } from "../projectIndex/taskMap";
import { resolveSymbol } from "../symbols/resolve";
import { symbolIndex } from "../symbols/SymbolIndexService";
import { readBudgetChars } from "./readBudget";

const DOC_FILES =
  /^(README|CONTRIBUTING|ARCHITECTURE|CLAUDE|AGENTS|CONVENTIONS)(\.[a-z]+)?$|^docs\/[^/]+\.md$/i;
const MOST_FACTS = 6;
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

const relativeIn = (indexes: ProjectIndex[], uri: string) => {
  for (const i of indexes) {
    const rel = toRelative(i, uri);
    if (rel !== uri) return rel;
  }
  return uri;
};

async function semantic(
  task: string,
  extras: ToolExtras,
  indexes: ProjectIndex[],
): Promise<{ path: string; range: string; snip: string }[]> {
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
      .slice(0, 15)
      .map((it) => ({
        // the hit's `description` is only the last two path parts; models cite what they see
        path:
          it.uri?.type === "file"
            ? relativeIn(indexes, it.uri.value)
            : it.description,
        range: it.name.match(/\(([\d-]+)\)/)?.[1] ?? "",
        snip: snippet(it.content),
      }));
  } catch {
    return [];
  }
}

async function conventions(
  index: ProjectIndex,
  extras: ToolExtras,
  task: string,
  files: string[],
): Promise<string[]> {
  const rows: string[] = [];
  try {
    const mem = memoryPaths(index.rootUri).project;
    if (await extras.ide.fileExists(mem)) {
      const doc = parseDoc(await extras.ide.readFile(mem), PROJECT_SECTIONS);
      const facts = factsFor(doc, task, files, MOST_FACTS);
      const lines: string[] = [];
      for (const { entry } of facts)
        lines.push(
          `  - ${showEntry(entry, await doubtAbout(extras.ide, entry))}`,
        );
      const all = Object.values(doc).flat().length;
      if (lines.length)
        rows.push(
          `Project memory (${lines.length} of ${all} facts; all: get_project_memory):`,
          ...lines,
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

/** Not committed yet; a repository is not always there, and not worth waiting for. */
async function changedFiles(extras: ToolExtras): Promise<string[]> {
  try {
    const { repos } = await listRepos(extras.ide);
    const out: string[] = [];
    for (const repo of repos.slice(0, 3)) {
      const { stdout } = await runGit(
        ["status", "--porcelain=v2", "-z", "--untracked-files=normal"],
        { cwd: repo.root, maxBytes: 200_000, timeoutMs: 1500 },
      );
      const st = parseStatusV2(stdout);
      for (const f of [
        ...st.staged.map((x) => x.path),
        ...st.unstaged.map((x) => x.path),
        ...st.untracked,
      ])
        out.push(pathToFileURL(`${repo.root}/${f}`).toString());
    }
    return out.slice(0, 60);
  } catch {
    return [];
  }
}

/** Names of the request that are declared somewhere, with how often they are used. */
async function namedSymbols(
  names: string[],
  ranking: Ranking,
  extras: ToolExtras,
): Promise<string[]> {
  const rows: string[] = [];
  for (const id of names.slice(0, 6)) {
    const last = id.split(".").pop()!;
    const where = ranking.files
      .concat(ranking.tests)
      .filter((f) =>
        f.index.facts.get(f.path)?.declared.some((d) => d.name === last),
      )
      .slice(0, 2);
    for (const f of where) {
      const uri = toFileUri(f.index, f.path);
      const file = await symbolIndex
        .load(extras.ide, uri, await extras.ide.readFile(uri))
        .catch(() => undefined);
      if (!file) continue;
      const res = resolveSymbol(file.index, id);
      const found =
        res.status === "found"
          ? [res.match]
          : res.status === "ambiguous"
            ? res.matches.slice(0, 3)
            : [];
      for (const m of found) {
        let refs = "";
        try {
          const at = m.node.selectionRange ?? m.node.range;
          const r = await extras.ide.languageQuery?.({
            kind: "references",
            filepath: uri,
            line: at.startLine,
            character: at.startColumn,
          });
          if (r?.supported && r.locations) {
            const files = new Set(r.locations.map((l) => l.filepath));
            refs = `; ${r.locations.length} references in ${files.size} files (verified)`;
          }
        } catch {
          /* provider optional */
        }
        rows.push(
          `  ${m.node.kind} ${m.node.qualifiedName} at ${f.path}:${m.node.range.startLine + 1}-${m.node.range.endLine + 1}${refs}`,
        );
      }
    }
  }
  return rows;
}

const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v ? [v] : []).map(String);

export const prepareContextImpl: ToolImpl = async (args, extras) => {
  const task = String(args?.task ?? "").trim();
  if (!task) throw new Error("`task` is required.");
  const indexes = await getProjectIndexes(extras.ide);
  const terms = extractTaskTerms(task);
  const names = [...new Set([...list(args?.symbols), ...terms.identifiers])];

  const [hits, changed, current] = await Promise.all([
    semantic(semanticQuery(task, terms), extras, indexes),
    changedFiles(extras),
    extras.ide.getCurrentFile().catch(() => undefined),
  ]);
  const ranking = rankFiles(
    indexes,
    [task, ...list(args?.symbols)].join("\n"),
    {
      semantic: hits,
      given: list(args?.files),
      current: current?.path,
      changed,
    },
  );
  const map = await taskMap(extras.ide, ranking, task, {
    tokens: mapTokens(extras.config.selectedModelByRole.chat?.contextLength),
    snippets: new Map(hits.map((h) => [h.path, h])),
  });
  const out =
    map.shown.length > 0
      ? [map.text]
      : [
          "Relevant files:",
          "  (none found; try codebase or grep_search with specific terms)",
        ];
  const symbols = await namedSymbols(names, ranking, extras);
  if (symbols.length) out.push("Symbols:", ...symbols.slice(0, 12));
  const conv = await conventions(
    indexes[0],
    extras,
    task,
    ranking.files.slice(0, 8).map((f) => f.path),
  );
  if (conv.length)
    out.push(
      "Conventions:",
      ...conv.map((c) => (c.startsWith("  ") ? c : `  ${c}`)),
    );
  out.push(
    "This is where to look, not what is there: read_symbol/read_file the parts you will change.",
  );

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
