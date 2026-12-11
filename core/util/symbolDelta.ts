import { buildOutline } from "../tools/implementations/outlineCore";

/**
 * What an edit changed, at symbol level, from the file's text before and after. Deterministic and
 * dependency-free (it reuses the regex outline, no tree-sitter, no model). It names symbols and
 * counts lines; it does not describe intent.
 */

export interface SymbolDelta {
  created: boolean;
  added: string[];
  removed: string[];
  /** Same symbol, different body. A container whose members changed is reported by its name. */
  changed: string[];
  linesAdded: number;
  linesRemoved: number;
  importsChanged: boolean;
  /**
   * Something other files may depend on changed: a symbol appeared or vanished, a signature
   * changed, or the members of a class/interface/type changed. Body-only edits are not.
   */
  interfaceChanged: boolean;
}

const CONTAINERS = new Set([
  "class",
  "interface",
  "type",
  "enum",
  "struct",
  "trait",
  "impl",
]);
const IMPORT_LINE =
  /^\s*(import\s|export\s.+\sfrom\s|from\s+\S+\s+import\s|(const|let|var)\s.+=\s*require\(|use\s+\S+;|#include\s)/;

function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

interface Sym {
  name: string;
  container: boolean;
  body: string;
  signature: string;
}

function symbolsOf(content: string, path: string): Map<string, Sym> {
  const lines = content.split(/\r?\n/);
  const entries = buildOutline(content, path);
  const out = new Map<string, Sym>();
  const parents: string[] = [];
  for (const e of entries) {
    parents.length = e.depth;
    const qualified =
      parents.length > 0 ? `${parents[parents.length - 1]}.${e.name}` : e.name;
    parents[e.depth] = qualified;
    let key = qualified;
    for (let n = 2; out.has(key); n++) key = `${qualified}#${n}`; // overloads

    // The symbol's own lines: members that have their own entry are compared on their own, so a
    // method body edit does not make the whole class look changed.
    const covered = new Set<number>();
    for (const c of entries) {
      if (
        c !== e &&
        c.depth > e.depth &&
        c.startLine >= e.startLine &&
        c.endLine <= e.endLine
      ) {
        for (let l = c.startLine; l <= c.endLine; l++) covered.add(l);
      }
    }
    const own: string[] = [];
    for (let l = e.startLine; l <= e.endLine; l++) {
      if (!covered.has(l)) own.push((lines[l - 1] ?? "").trim());
    }
    out.set(key, {
      name: qualified,
      container: CONTAINERS.has(e.kind),
      body: fnv(own.join("\n")),
      signature: fnv(e.signature),
    });
  }
  return out;
}

function lineCounts(
  before: string,
  after: string,
): { added: number; removed: number } {
  const seen = new Map<string, number>();
  for (const raw of before.split(/\r?\n/)) {
    const l = raw.trim();
    if (l) seen.set(l, (seen.get(l) ?? 0) + 1);
  }
  let added = 0;
  for (const raw of after.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l) continue;
    const n = seen.get(l) ?? 0;
    if (n > 0) seen.set(l, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of seen.values()) removed += n;
  return { added, removed };
}

function importSet(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((l) => IMPORT_LINE.test(l))
    .map((l) => l.trim())
    .sort()
    .join("\n");
}

export function symbolDelta(
  before: string | undefined,
  after: string,
  path: string,
): SymbolDelta {
  if (before === undefined) {
    const syms = [...symbolsOf(after, path).values()].filter(
      (s) => !s.name.includes("."),
    );
    return {
      created: true,
      added: syms.map((s) => s.name),
      removed: [],
      changed: [],
      linesAdded: after.split(/\r?\n/).filter((l) => l.trim()).length,
      linesRemoved: 0,
      importsChanged: true,
      interfaceChanged: true,
    };
  }
  const a = symbolsOf(before, path);
  const b = symbolsOf(after, path);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  let interfaceChanged = false;
  for (const [k, s] of b) {
    const old = a.get(k);
    if (!old) {
      added.push(s.name);
      interfaceChanged = true;
    } else if (old.body !== s.body) {
      changed.push(s.name);
      if (old.signature !== s.signature || s.container) interfaceChanged = true;
    }
  }
  for (const [k, s] of a) {
    if (!b.has(k)) {
      removed.push(s.name);
      interfaceChanged = true;
    }
  }
  const { added: linesAdded, removed: linesRemoved } = lineCounts(
    before,
    after,
  );
  return {
    created: false,
    added,
    removed,
    changed,
    linesAdded,
    linesRemoved,
    importsChanged: importSet(before) !== importSet(after),
    interfaceChanged,
  };
}

/** Names worth looking for in other files: what other code could be using. */
export function affectedNames(d: SymbolDelta): string[] {
  const names = new Set<string>();
  for (const n of [...d.changed, ...d.removed, ...d.added]) {
    const last = n.split(".").pop() ?? n;
    if (last.length >= 3) names.add(last);
  }
  return [...names].slice(0, 12);
}
