/**
 * Reads a patch the way models really write it.
 *
 *   *** Begin Patch
 *   *** Update File: src/a.ts
 *   @@ optional place, e.g. the enclosing function
 *    unchanged line
 *   -removed line
 *   +added line
 *   *** Add File: src/new.ts
 *   +first line
 *   *** End Patch
 *
 * That is the format the model is told. What it stands for can also be written with the first or
 * last line missing, inside a code fence, as a unified diff, with SEARCH/REPLACE blocks, or with
 * the leading space of unchanged lines lost. All of these say the same thing, so they are read,
 * not refused. What does not say where or what to change is an error that names what is missing.
 */

export interface PatchLine {
  t: " " | "-" | "+";
  s: string;
  /** written without its marker: probably an unchanged line, or a blank one between hunks */
  bare?: true;
}

export interface Hunk {
  /** text after "@@": where to look, from the outside in */
  anchors: string[];
  /** line number of a unified diff header: a hint, models get them wrong */
  line?: number;
  /** "*** End of File" followed: the hunk belongs at the end */
  atEnd?: true;
  lines: PatchLine[];
}

export type FilePatch =
  | { kind: "update"; path: string; hunks: Hunk[] }
  | { kind: "add"; path: string; lines: string[] };

export class PatchError extends Error {}

export const PATCH_EXAMPLE = [
  "*** Begin Patch",
  "*** Update File: src/a.ts",
  "@@ function foo",
  "   const x = 1;",
  "-  return x;",
  "+  return x + 1;",
  "*** End Patch",
].join("\n");

const BEGIN = /^\*{3,}\s*Begin\s*Patch\b/i;
const END = /^\*{3,}\s*End\s*(?:of\s*)?Patch\b/i;
const END_OF_FILE = /^\*{3,}\s*End\s*of\s*File\b/i;
const FILE =
  /^\*{3,}\s*(Update|Modify|Edit|Change|Add|Create|New|Delete|Remove)\s+File\b\s*:?\s*(.*?)\s*(?:\*{3,})?\s*$/i;
/** the same without the stars, only when a path follows */
const BARE_FILE = /^(Update|Add|Delete) File:\s*([^\s]*[./][^\s]*)\s*$/;
const MOVE =
  /^(?:\*{3,}\s*(?:Move|Rename)\s+(?:File\s+)?to\b|rename (?:from|to) )/i;
const GIT_META =
  /^(?:diff --git |index [0-9a-f]{6,}\.\.|(?:new|deleted) file mode \d|(?:old|new) mode \d|(?:dis)?similarity index \d)/;
const NO_NEWLINE = /^\\ No newline at end of file/i;

const SEARCH = /^<{5,9}\s*(?:SEARCH|ORIGINAL|OLD|HEAD)?\s*$/i;
const DIVIDER = /^={5,9}\s*$/;
const REPLACE = /^>{5,9}\s*(?:REPLACE|UPDATED|NEW)?\s*$/i;

function isUnifiedHeader(lines: string[], i: number): boolean {
  return /^--- \S/.test(lines[i]) && /^\+\+\+ \S/.test(lines[i + 1] ?? "");
}

function startsPatch(lines: string[], i: number): boolean {
  const l = lines[i].trimStart();
  return (
    BEGIN.test(l) ||
    FILE.test(l) ||
    BARE_FILE.test(l) ||
    l.startsWith("diff --git ") ||
    /^@@/.test(l) ||
    SEARCH.test(l) ||
    (/^--- \S/.test(l) && /^\+\+\+ \S/.test((lines[i + 1] ?? "").trimStart()))
  );
}

/** "a/src/x.ts", quotes, backticks, "./" and a trailing "(new file)" are not part of a path. */
export function cleanPath(raw: string, git = false): string {
  let p = raw.split("\t")[0].trim();
  p = p.replace(/\s+\((?:new|new file|updated|modified)\)$/i, "").trim();
  p = p.replace(/^(["'`])(.*)\1$/, "$2").trim();
  if (git) p = p.replace(/^[ab]\//, "");
  return p.replace(/^(?:\.[\\/])+/, "");
}

/** The lines of the patch: without a fence, text around it, or an indentation of the whole. */
function patchLines(input: string): string[] {
  let text = input.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  // escaped once too often: the whole patch in one line with "\n" in it
  if (!text.trim().includes("\n") && /\\n/.test(text)) {
    text = text.replace(/\\(n|t|r|"|\\)/g, (_, c: string) =>
      c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "" : c,
    );
  }
  const all = text.split("\n");
  const start = all.findIndex((_, i) => startsPatch(all, i));
  if (start === -1) {
    throw new PatchError(
      `This is not a patch: it names no file and no change. Send it like this:\n${PATCH_EXAMPLE}`,
    );
  }
  let lines = all.slice(start);

  const pad = lines[0].match(/^\s*/)![0];
  if (pad && lines.every((l) => !l.trim() || l.startsWith(pad))) {
    lines = lines.map((l) => l.slice(pad.length));
  }

  // the end of the fence or here-document that was opened before the patch
  const before = all.slice(0, start);
  const opened = [...before].reverse().find((l) => l.trim());
  const heredoc = opened?.match(/<<-?\s*(["']?)(\w+)\1/)?.[2];
  const fence = opened?.match(/^\s*(`{3,}|~{3,})/)?.[1];
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;
  const last = lines[end - 1]?.trim();
  if ((fence && last === fence) || (heredoc && last === heredoc)) {
    lines = lines.slice(0, end - 1);
  }
  return lines;
}

function hunkHeader(line: string): { anchor?: string; line?: number } {
  const body = line.slice(2);
  // "@@ -12,5 +12,7 @@ heading", and what models make of it: "@@ -12 @@", "@@ lines 12-15 @@"
  const n = body.match(
    /^\s*(?:lines?\s*)?-?(\d+)(?:\s*[-,]\s*\d+)?(?:\s+\+\d+(?:,\d+)?)?\s*(?:@@(.*)|)$/i,
  );
  const heading = (n ? (n[2] ?? "") : body.replace(/\s*@@\s*$/, ""))
    .trim()
    .replace(/^\d+\|\s?/, "")
    .replace(/^`(.*)`$/, "$1")
    .replace(/\s*(?:\.\.\.|…)$/, "")
    .trim();
  return {
    anchor: /[\p{L}\p{N}_]/u.test(heading) ? heading : undefined,
    line: n ? Number(n[1]) : undefined,
  };
}

function addedLines(lines: PatchLine[]): string[] {
  const out = [...lines];
  while (out.length && out[out.length - 1].bare && !out[out.length - 1].s) {
    out.pop();
  }
  const marked = out.some((l) => l.t === "+");
  return out.map((l) =>
    // no line has a "+": it is the text itself, with the space it began with
    l.t === " " && !l.bare && !marked ? ` ${l.s}` : l.s,
  );
}

interface OpenFile {
  kind: "update" | "add";
  path: string;
  hunks: Hunk[];
}

/** @param fallbackPath the file, for a patch that has only hunks */
export function parsePatch(input: string, fallbackPath?: string): FilePatch[] {
  const lines = patchLines(input);
  const files: OpenFile[] = [];
  let file: OpenFile | undefined;
  let hunk: Hunk | undefined;
  let block: "search" | "replace" | undefined;

  const open = (kind: OpenFile["kind"], path: string, at: number) => {
    if (!path) {
      throw new PatchError(
        `Line ${at + 1} names no file. Write the path behind it: "*** Update File: src/a.ts".`,
      );
    }
    file = { kind, path, hunks: [] };
    files.push(file);
    hunk = undefined;
    block = undefined;
  };
  const inFile = (): OpenFile => {
    if (!file) {
      if (!fallbackPath) {
        throw new PatchError(
          'The patch does not say which file it changes. Put "*** Update File: <path>" before the first change.',
        );
      }
      open("update", cleanPath(fallbackPath), 0);
    }
    return file!;
  };
  const newHunk = (): Hunk => {
    const h: Hunk = { anchors: [], lines: [] };
    inFile().hunks.push(h);
    return (hunk = h);
  };
  const push = (t: PatchLine["t"], s: string, bare?: true) =>
    (hunk ?? newHunk()).lines.push(bare ? { t, s, bare } : { t, s });

  for (let i = 0; i < lines.length; i++) {
    const l = file ? lines[i] : lines[i].trimStart();

    if (block) {
      if (block === "search" && DIVIDER.test(l)) block = "replace";
      else if (block === "replace" && REPLACE.test(l)) {
        block = undefined;
        hunk = undefined;
      } else push(block === "search" ? "-" : "+", l);
      continue;
    }

    if (BEGIN.test(l)) continue;
    if (END_OF_FILE.test(l)) {
      if (hunk) hunk.atEnd = true;
      hunk = undefined;
      continue;
    }
    if (END.test(l)) {
      // whatever stands between this and another patch is talk
      const next = lines.findIndex((_, k) => k > i && startsPatch(lines, k));
      if (next === -1) break;
      file = undefined;
      hunk = undefined;
      i = next - 1;
      continue;
    }
    const f = l.match(FILE) ?? l.match(BARE_FILE);
    if (f) {
      const verb = f[1].toLowerCase();
      if (verb === "delete" || verb === "remove") {
        throw new PatchError(
          `${cleanPath(f[2])}: apply_patch cannot delete a file. Leave that part out; to delete the file, use the terminal or ask the user.`,
        );
      }
      open(
        verb === "add" || verb === "create" || verb === "new"
          ? "add"
          : "update",
        cleanPath(f[2]),
        i,
      );
      continue;
    }
    if (MOVE.test(l)) {
      throw new PatchError(
        "apply_patch cannot move or rename a file. Leave that part out; to move the file, use the terminal or ask the user.",
      );
    }
    // in a hunk the same two lines can be a removed "-- x" and an added "++ y"
    const inHunk = !!hunk;
    if (
      isUnifiedHeader(lines, i) &&
      (!inHunk || /^@@/.test(lines[i + 2] ?? ""))
    ) {
      const from = lines[i].slice(4);
      const to = lines[i + 1].slice(4);
      const git = /^["']?a\//.test(from) || /^["']?b\//.test(to);
      i++;
      if (to.trim() === "/dev/null") {
        throw new PatchError(
          `${cleanPath(from, git)}: apply_patch cannot delete a file. Leave that part out; to delete the file, use the terminal or ask the user.`,
        );
      }
      // already named by "*** Update File" right above
      if (file && file.hunks.length === 0) continue;
      open(
        from.trim() === "/dev/null" ? "add" : "update",
        cleanPath(to, git),
        i,
      );
      continue;
    }
    if (GIT_META.test(l) || NO_NEWLINE.test(l)) {
      if (l.startsWith("diff --git ")) {
        file = undefined;
        hunk = undefined;
      }
      continue;
    }
    if (l.startsWith("@@")) {
      const at = hunkHeader(l);
      const last: Hunk | undefined = hunk;
      // "@@ class A" and "@@ method b" on two lines are one place
      const h = last && last.lines.length === 0 ? last : newHunk();
      if (at.anchor) h.anchors.push(at.anchor);
      if (at.line !== undefined) h.line = at.line;
      continue;
    }
    if (SEARCH.test(l)) {
      const last: Hunk | undefined = hunk;
      if (!last || last.lines.length > 0) newHunk();
      block = "search";
      continue;
    }
    if (!file && !l.trim()) continue;

    if (l === "") push(" ", "", true);
    else if (l[0] === "+" || l[0] === "-" || l[0] === " ") {
      push(l[0] as PatchLine["t"], l.slice(1));
    } else push(" ", l, true);
  }

  const out: FilePatch[] = [];
  for (const f of files) {
    const hunks = f.hunks.filter((h) => h.lines.some((l) => l.s || !l.bare));
    if (f.kind === "add") {
      out.push({
        kind: "add",
        path: f.path,
        lines: addedLines(hunks.flatMap((h) => h.lines)),
      });
      continue;
    }
    const changes = hunks.filter((h) => h.lines.some((l) => l.t !== " "));
    if (changes.length === 0) {
      throw new PatchError(
        `${f.path}: nothing to change. Lines to remove start with "-", lines to add with "+".`,
      );
    }
    const same = out.find((o) => o.kind === "update" && o.path === f.path);
    if (same?.kind === "update") same.hunks.push(...changes);
    else out.push({ kind: "update", path: f.path, hunks: changes });
  }
  if (out.length === 0) {
    throw new PatchError(
      `The patch changes nothing. Send it like this:\n${PATCH_EXAMPLE}`,
    );
  }
  return out;
}

/** The patch in the documented format; reading it again gives the same. */
export function formatPatch(files: FilePatch[]): string {
  const out = ["*** Begin Patch"];
  for (const f of files) {
    if (f.kind === "add") {
      out.push(`*** Add File: ${f.path}`, ...f.lines.map((l) => `+${l}`));
      continue;
    }
    out.push(`*** Update File: ${f.path}`);
    for (const h of f.hunks) {
      out.push(h.line !== undefined ? `@@ -${h.line} @@` : "@@");
      for (const a of h.anchors) out.push(`@@ ${a}`);
      for (const l of h.lines) out.push(l.bare ? l.s : l.t + l.s);
      if (h.atEnd) out.push("*** End of File");
    }
  }
  out.push("*** End Patch");
  return out.join("\n");
}

/** Files a patch names, also while it is still being written. */
export function patchPaths(text: unknown): string[] {
  if (typeof text !== "string") return [];
  const paths: string[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((l, i) => {
    const m = l.trimStart().match(FILE) ?? l.match(BARE_FILE);
    const p = m
      ? cleanPath(m[2])
      : isUnifiedHeader(lines, i)
        ? cleanPath(lines[i + 1].slice(4), true)
        : "";
    if (p && !paths.includes(p)) paths.push(p);
  });
  return paths;
}
