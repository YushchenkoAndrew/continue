import { createHash } from "node:crypto";

import type { IDE } from "../..";
import { findInWorkspace } from "../../util/workspacePath";
import { wordsIn } from "../projectIndex/facts";
import type { Entry } from "./memoryStore";

/**
 * What makes a stored fact about the project more than a sentence: the files that show it, as they
 * were when it was written down. A fact is not taken for current because it says [verified], but
 * because those files are still the same.
 */

export const MAX_SOURCES = 4;
const HASH = 8;

const today = (now: number) => new Date(now).toISOString().slice(0, 10);

async function fingerprint(
  ide: IDE,
  file: string,
): Promise<string | undefined> {
  try {
    const { uri } = await findInWorkspace(file, ide);
    if (!uri || !(await ide.fileExists(uri))) return undefined;
    return createHash("sha256")
      .update(await ide.readFile(uri))
      .digest("hex")
      .slice(0, HASH);
  } catch {
    return undefined;
  }
}

const NAMED = /(?<![\w@.-])(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.[A-Za-z]\w{0,7}\b/g;

/** The files a fact rests on: those that are given, or else those its text names and that exist. */
export async function sourcesOf(
  ide: IDE,
  text: string,
  given: string[],
  now = Date.now(),
): Promise<{ from?: Entry["from"]; missing: string[] }> {
  const wanted = given.length > 0 ? given : (text.match(NAMED) ?? []);
  const files: { path: string; hash: string }[] = [];
  const missing: string[] = [];
  for (const raw of [...new Set(wanted)].slice(0, MAX_SOURCES * 2)) {
    const path = raw.replace(/^\.\//, "").trim();
    // it has to fit into the note at the end of the line
    if (!path || /[\s@]|--/.test(path)) continue;
    const hash = await fingerprint(ide, path);
    if (hash) files.push({ path, hash });
    else if (given.length > 0) missing.push(path);
  }
  return {
    missing,
    from:
      files.length > 0
        ? { on: today(now), files: files.slice(0, MAX_SOURCES) }
        : undefined,
  };
}

/** Why a fact has to be checked again; undefined while its files are as they were. */
export async function doubtAbout(
  ide: IDE,
  entry: Entry,
): Promise<string | undefined> {
  for (const f of entry.from?.files ?? []) {
    const hash = await fingerprint(ide, f.path);
    if (!hash) return `${f.path} is gone`;
    if (hash !== f.hash) return `${f.path} changed since ${entry.from!.on}`;
  }
  return undefined;
}

/** As it is shown to the model: with its doubt, without the fingerprints. */
export function showEntry(entry: Entry, doubt?: string): string {
  const mark = doubt
    ? `[check again: ${doubt}] `
    : entry.status
      ? `[${entry.status}] `
      : "";
  return `${mark}${entry.text}`;
}

const GENERAL = new Set(["conventions", "decisions"]);

/**
 * The facts a task may need: those that share words with it or are about its files, the best first.
 * Conventions hold for all work and fill up what is left.
 */
export function factsFor(
  doc: Record<string, Entry[]>,
  task: string,
  files: string[],
  most: number,
): { section: string; entry: Entry }[] {
  const words = wordsIn(task);
  const about = new Set(files);
  const all = Object.entries(doc).flatMap(([section, entries]) =>
    entries.map((entry) => {
      const own = new Set(wordsIn(entry.text));
      let score = 0;
      for (const w of new Set(words)) if (own.has(w)) score++;
      if (
        entry.from?.files.some((f) => about.has(f.path)) ||
        files.some((f) => entry.text.includes(f))
      )
        score += 3;
      // one common word says little
      return { section, entry, score: score >= 2 ? score : 0 };
    }),
  );
  const related = all
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  const general = all.filter((x) => x.score === 0 && GENERAL.has(x.section));
  return [...related, ...general].slice(0, most);
}
