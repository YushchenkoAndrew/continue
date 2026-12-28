/**
 * What the text of a file says about a name the symbol index does not have. The index can miss a
 * declaration (a construct no rule covers, a damaged parse, a provider that failed); the text
 * cannot: a name that is declared in a file is written in it.
 *
 * Language-neutral and deliberately modest: it tells a line that introduces the name from one that
 * only uses it, and where that block ends. It never claims a kind or a scope.
 */

export type HitKind =
  /** The line introduces the name (`function x`, `x = (…) =>`, `x(…) {`). */
  | "declaration"
  /** The line opens a block passed to a call of the name, or a call with this text. */
  | "block"
  /** The name is only used, assigned or mentioned. */
  | "use";

export interface SourceHit {
  /** 0-based */
  line: number;
  kind: HitKind;
}

export interface SourceSearch {
  hits: SourceHit[];
  /** The name was found only with different upper/lower case. */
  otherCase: boolean;
}

const MAX_HITS = 200;
const DECLARING =
  "function\\*?|class|interface|type|enum|const|let|var|val|def|fn|func|fun|struct|trait|impl|mod|module|namespace|record|object|union|protocol|sub|macro_rules!";
const MODIFIERS =
  "public|private|protected|internal|static|async|get|set|override|readonly|abstract|final|virtual|export|default|declare|pub";
const NOT_DECLARING =
  /^\s*(return|if|else|for|while|switch|catch|await|new|throw|yield|case|do|assert|expect)\b/;
const COMMENT = /^\s*(\/\/|\/?\*|#(?!\[)|--\s|<!--)/;
const OPENS_BLOCK =
  /(=>\s*[{(]?|\bfunction\b[^)]*\)\s*\{|\bfunc\s*\([^)]*\)[^{]*\{|\bdo(\s*\|[^|]*\|)?|\bfunction\s*\([^)]*\))\s*$/;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function classifier(name: string, flags: string) {
  const n = `(?<![\\w$])${escape(name)}(?![\\w$])`;
  const keyword = new RegExp(
    `(?<![\\w$.])(?:${DECLARING})\\s+(?:\\([^)]*\\)\\s*)?(?:[\\w$]+[.:])*${n}`,
    flags,
  );
  const functionValue = new RegExp(
    `${n}\\s*\\??\\s*(?::[^=]+)?[:=]\\s*(?:async\\s*)?(?:function\\b|func\\b|lambda\\b|class\\b|[\\w$]+\\s*=>|\\([^)]*\\)[^=]*=>|\\(\\s*$)`,
    flags,
  );
  const method = new RegExp(
    `^\\s*(?:(?:${MODIFIERS})\\s+)*(?:[\\w$<>\\[\\],.?*&]+\\s+)?${n}\\s*(?:<[^>]*>)?\\s*\\([^;]*\\{\\s*$`,
    flags,
  );
  const call = new RegExp(`${n}[\\w$.]*\\s*(?:\\(|["'\`]|do\\b)`, flags);
  return (line: string): HitKind => {
    if (COMMENT.test(line)) return "use";
    if (keyword.test(line)) return "declaration";
    if (call.test(line) && OPENS_BLOCK.test(line)) return "block";
    if (functionValue.test(line)) return "declaration";
    if (method.test(line) && !NOT_DECLARING.test(line)) return "declaration";
    return "use";
  };
}

/** The part of a query that must be written in the file: the last segment, or the quoted text. */
export function searchableName(query: string): string {
  const q = query.trim().replace(/\s+callback$/, "");
  const quoted = /(["'`])([\s\S]+)\1\s*\)?$/.exec(q);
  if (quoted) return quoted[2];
  if (/\s/.test(q)) return q;
  const parts = q
    .replace(/\(\)?$/, "")
    .split(/::|[.#]/)
    .filter(Boolean);
  return parts[parts.length - 1] ?? q;
}

export function searchSource(lines: string[], query: string): SourceSearch {
  const name = searchableName(query);
  if (!name) return { hits: [], otherCase: false };
  const isIdentifier = /^[\w$]+$/.test(name);
  for (const flags of ["", "i"]) {
    const present = new RegExp(
      isIdentifier ? `(?<![\\w$])${escape(name)}(?![\\w$])` : escape(name),
      flags,
    );
    const kindOf = isIdentifier
      ? classifier(name, flags)
      : (line: string): HitKind =>
          OPENS_BLOCK.test(line) && !COMMENT.test(line) ? "block" : "use";
    const hits: SourceHit[] = [];
    for (let i = 0; i < lines.length && hits.length < MAX_HITS; i++) {
      if (present.test(lines[i]))
        hits.push({ line: i, kind: kindOf(lines[i]) });
    }
    if (hits.length > 0) return { hits, otherCase: flags === "i" };
  }
  return { hits: [], otherCase: false };
}

const indentOf = (line: string) => /^\s*/.exec(line)![0].length;
const CLOSER = /^\s*(?:[)\]}]|end\b|fi\b|esac\b)/;

export const MAX_BLOCK_LINES = 160;

/** The lines (0-based, inclusive) of the block that starts at `line`, by indentation. */
export function blockAt(
  lines: string[],
  line: number,
): { start: number; end: number; cut: boolean } {
  const base = indentOf(lines[line] ?? "");
  const limit = Math.min(lines.length - 1, line + MAX_BLOCK_LINES - 1);
  let end = line;
  for (let i = line + 1; i <= limit; i++) {
    if (!lines[i].trim()) continue;
    const indent = indentOf(lines[i]);
    if (indent > base) {
      end = i;
      continue;
    }
    if (indent === base && CLOSER.test(lines[i])) {
      end = i;
      // `) {` and `} else {` close and open again: the block goes on
      if (/[{(:]\s*$/.test(lines[i])) continue;
    }
    return { start: line, end, cut: false };
  }
  return { start: line, end, cut: limit < lines.length - 1 };
}
