/** Who works with a model or a table in the source, and what the source says about it. */
import { isTestPath } from "../../util/testFile";
import type { IDE } from "../..";
import { countOf, hashWord, wordsIn } from "../../tools/projectIndex/facts";
import {
  getProjectIndexes,
  ProjectIndex,
  toFileUri,
} from "../../tools/projectIndex/projectIndex";
import { isSecurityConcern } from "../../indexing/ignore";
import type { ProjectModel, TableUse } from "./types";

export interface Users {
  files: { file: string; how: string }[];
  tests: string[];
  more: number;
}
const LAYER = [
  /repositor|dao|store/i,
  /service|usecase/i,
  /controller|resolver|route|handler|view/i,
];
const layer = (f: string) => {
  const n = LAYER.findIndex((l) => l.test(f));
  return n < 0 ? LAYER.length : n;
};
const READ = 80;

export async function usersOf(
  ide: IDE,
  models: ProjectModel[],
  uses: TableUse[],
  most = 12,
): Promise<Users> {
  const how = new Map<string, Set<string>>();
  const say = (f: string, what: string) =>
    how.set(f, (how.get(f) ?? new Set()).add(what));
  for (const u of uses) say(u.file, `${u.verb} in line ${u.line}`);
  const own = new Set(models.map((m) => m.file));
  for (const index of await getProjectIndexes(ide))
    for (const m of models) {
      if (!index.files.includes(m.file)) continue;
      const word = new RegExp(`\\b${m.name}\\b`);
      // whoever imports the file and names the model
      const from = [
        ...(index.importedBy.get(m.file) ?? []),
        ...(index.behindBy.get(m.file) ?? []),
      ].map((e) => e.from);
      const near = from.length > 0 ? [...new Set(from)] : candidates(index, m);
      const call =
        m.technology === "Prisma"
          ? new RegExp(
              `\\.\\s*${m.name[0].toLowerCase()}${m.name.slice(1)}\\s*\\.\\s*(find|create|update|delete|upsert|count|aggregate|groupBy)`,
            )
          : word;
      const text = await Promise.all(
        near
          .slice(0, READ)
          .map((f) =>
            isSecurityConcern(f)
              ? ""
              : ide.readFile(toFileUri(index, f)).catch(() => ""),
          ),
      );
      near.slice(0, READ).forEach((f, i) => {
        if (!own.has(f) && call.test(text[i])) say(f, `uses ${m.name}`);
      });
    }
  const all = [...how].filter(
    ([f]) => !own.has(f) || uses.some((u) => u.file === f),
  );
  const files = all
    .filter(([f]) => !isTestPath(f))
    .sort((a, b) => layer(a[0]) - layer(b[0]) || a[0].localeCompare(b[0]));
  return {
    files: files
      .slice(0, most)
      .map(([file, h]) => ({ file, how: [...h].slice(0, 3).join(", ") })),
    tests: all
      .map(([f]) => f)
      .filter((f) => isTestPath(f))
      .slice(0, 6),
    more: Math.max(0, files.length - most),
  };
}

/** Files in which all words of the name are: where imports say nothing. */
function candidates(index: ProjectIndex, m: ProjectModel): string[] {
  const words = wordsIn(m.name).map(hashWord);
  if (m.technology === "Prisma") words.push(hashWord(wordsIn("prisma")[0]));
  if (words.length === 0) return [];
  return [...index.facts]
    .filter(([, f]) => words.every((w) => countOf(f.words, w) > 0))
    .map(([f]) => f)
    .sort((a, b) => layer(a) - layer(b));
}

/** The comment or docstring of a declaration, in one line. */
export async function aboutOf(
  ide: IDE,
  m: { file: string; line: number },
): Promise<string | undefined> {
  for (const index of await getProjectIndexes(ide)) {
    if (!index.files.includes(m.file)) continue;
    const lines = (
      await ide.readFile(toFileUri(index, m.file)).catch(() => "")
    ).split("\n");
    let at = m.line - 2;
    if (m.file.endsWith(".py")) {
      const s = /^\s*(?:"""|''')\s*([^"'\n]+)/.exec(lines[m.line] ?? "");
      return s ? s[1].trim().slice(0, 200) : undefined;
    }
    // over the decorators, which can go over several lines
    for (
      let n = 0;
      n < 12 &&
      at >= 0 &&
      /^\s*(@|\[|#\[|\}\)|\)|\w+:|export\s+$)/.test(lines[at]);
      n++
    )
      at--;
    const out: string[] = [];
    if (/\*\/\s*$/.test(lines[at] ?? ""))
      for (; at >= 0; at--) {
        out.unshift(lines[at].replace(/^\s*\/?\*+\/?|\*\/\s*$/g, "").trim());
        if (/\/\*/.test(lines[at])) break;
      }
    else
      for (; at >= 0 && /^\s*(\/\/|#)/.test(lines[at]); at--)
        out.unshift(lines[at].replace(/^\s*(\/+|#+)\s*/, ""));
    const text = out
      .filter((l) => l && !/^@|^eslint|^TODO/i.test(l))
      .join(" ")
      .trim();
    return text ? text.slice(0, 200) : undefined;
  }
  return undefined;
}
