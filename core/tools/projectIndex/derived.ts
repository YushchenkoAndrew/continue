import type { IDE } from "../..";
import { isSecurityConcern } from "../../indexing/ignore";
import { coreStats } from "../../util/coreStats";
import { throwIfStopped } from "../running";
import type { FileFacts } from "./facts";
import { type ProjectIndex, toFileUri } from "./projectIndex";

/**
 * What a question over many files takes out of each of them (its routes, the variables it reads), kept
 * for as long as the file is what it was. The facts of a file are a new object whenever the index has
 * read it again, so there is nothing to be made invalid here: what belongs to old facts goes with them.
 * A file that is open in the editor can hold text that is not saved; it is read each time.
 */
const kept = new WeakMap<FileFacts, Map<string, unknown>>();
const AT_ONCE = 50;

/** `make` for each of the files, in their order. `what` names it: one name, one function. */
export async function fromEachFile<R>(
  ide: IDE,
  index: ProjectIndex,
  files: string[],
  what: string,
  make: (text: string, file: string) => R,
): Promise<Map<string, R>> {
  const open = new Set(await ide.getOpenFiles().catch(() => []));
  const out = new Map<string, R>();
  const from = async (f: string): Promise<[string, R] | undefined> => {
    if (isSecurityConcern(f)) return undefined;
    const facts = index.facts.get(f);
    const known = facts && kept.get(facts);
    const uri = toFileUri(index, f);
    const saved = !open.has(uri);
    const again = saved && !!known?.has(what);
    coreStats.cache("routes and variables of a file", again);
    if (again) return [f, known!.get(what) as R];
    let text: string;
    try {
      text = await ide.readFile(uri);
    } catch {
      return undefined;
    }
    const r = make(text, f);
    if (saved && facts) (known ?? newFor(facts)).set(what, r);
    return [f, r];
  };
  for (let i = 0; i < files.length; i += AT_ONCE) {
    throwIfStopped();
    for (const r of await Promise.all(files.slice(i, i + AT_ONCE).map(from)))
      if (r) out.set(...r);
  }
  return out;
}

function newFor(facts: FileFacts): Map<string, unknown> {
  // another question may have come first while this one was reading
  let m = kept.get(facts);
  if (!m) kept.set(facts, (m = new Map()));
  return m;
}
