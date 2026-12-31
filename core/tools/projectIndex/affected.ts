import type { IDE } from "../..";
import { indexOf, toFileUri } from "./projectIndex";

const MAX_IMPORTERS_READ = 12;
const MAX_AFFECTED = 8;

/**
 * Files that import `path` and mention at least one of `symbols` (word match). Uses the cached,
 * mtime-incremental import graph and reads at most a dozen importers; nothing else is indexed.
 * Empty when no symbol is given: an edit that changed nothing others can see affects nobody.
 */
export async function affectedImporters(
  ide: IDE,
  path: string,
  symbols: string[],
): Promise<{ affected: string[]; importers: number }> {
  const names = symbols.filter((s) => s.length >= 3);
  const { index, path: rel } = await indexOf(ide, path);
  const importers = [
    ...new Set(
      [
        ...(index.importedBy.get(rel) ?? []),
        ...(index.behindBy.get(rel) ?? []),
      ].map((e) => e.from),
    ),
  ];
  if (names.length === 0) return { affected: [], importers: importers.length };

  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`\\b(?:${escaped.join("|")})\\b`);
  const affected: string[] = [];
  for (const from of importers.slice(0, MAX_IMPORTERS_READ)) {
    if (affected.length >= MAX_AFFECTED) break;
    try {
      if (re.test(await ide.readFile(toFileUri(index, from))))
        affected.push(from);
    } catch {
      /* unreadable importer: skip */
    }
  }
  return { affected, importers: importers.length };
}
