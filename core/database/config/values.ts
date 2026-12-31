/** Values of a configuration, read as text: what stands there, and from which variable it comes. Nothing is run. */

export interface EnvValue {
  value: string;
  line: number;
  /** In single quotes nothing is put in. */
  literal: boolean;
}
export type EnvFile = Map<string, EnvValue>;

/**
 * As dotenv reads it: `export`, comments, quotes, and texts over several lines. `cuts`: a # without
 * quotes ends the value wherever it stands, as in the library for Node; others want a space before it.
 */
export function parseEnv(text: string, cuts = true): EnvFile {
  const out: EnvFile = new Map();
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const re =
    /^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*[=:][ \t]*(?:'((?:\\'|[^'])*)'|"((?:\\"|[^"])*)"|`((?:\\`|[^`])*)`|([^\n]*))/gm;
  let line = 1;
  let from = 0;
  for (let m = re.exec(clean); m; m = re.exec(clean)) {
    for (; from < m.index; from++) if (clean[from] === "\n") line++;
    const quoted = m[2] ?? m[3] ?? m[4];
    const value =
      quoted !== undefined
        ? m[3] !== undefined
          ? quoted
              .replace(/\\n/g, "\n")
              .replace(/\\r/g, "\r")
              .replace(/\\(["$\\])/g, (_, c: string) => (c === "$" ? "\\$" : c))
          : quoted
        : m[5].replace(cuts ? /#.*$/ : /(^|\s)#.*$/, "").trim();
    // the last one counts, as for a shell
    out.set(m[1], { value, line, literal: m[2] !== undefined });
  }
  return out;
}

export interface Lookup {
  /** The text of a variable, with where it is from. */
  (name: string): { value: string; literal: boolean; from: string } | undefined;
}
export interface Got {
  value?: string;
  /** Variables that are part of it. */
  used: string[];
  missing: string[];
  from: string[];
}

/** The value of a variable with `${OTHER}`, `$OTHER` and `${OTHER:-default}` put in. */
export function resolveVariable(
  name: string,
  look: Lookup,
  seen: string[] = [],
): Got {
  if (seen.includes(name)) return { used: [name], missing: [name], from: [] };
  const v = look(name);
  if (!v) return { used: [name], missing: [name], from: [] };
  if (v.literal)
    return { value: v.value, used: [name], missing: [], from: [v.from] };
  const r = resolveText(v.value, look, [...seen, name]);
  return {
    ...r,
    used: [name, ...r.used],
    from: [...new Set([v.from, ...r.from])],
  };
}

export function resolveText(
  text: string,
  look: Lookup,
  seen: string[] = [],
): Got {
  const used: string[] = [];
  const missing: string[] = [];
  const from: string[] = [];
  const value = text.replace(
    /\\\$|\$\{([\w.]+)(?:(:?[-:])([^}]*))?\}|\$([A-Za-z_]\w*)/g,
    (
      all,
      a: string | undefined,
      _op: string | undefined,
      other: string | undefined,
      b: string | undefined,
    ) => {
      if (all === "\\$") return "$";
      const name = a ?? b!;
      // a password can have a $ in it that is no variable
      if (b && !look(b)) return all;
      const r = resolveVariable(name, look, seen);
      used.push(...r.used);
      from.push(...r.from);
      if (r.value !== undefined && (r.value !== "" || other === undefined))
        return r.value;
      if (other !== undefined)
        return resolveText(other, look, seen).value ?? "";
      missing.push(...r.missing);
      return "";
    },
  );
  return {
    ...(missing.length === 0 && { value }),
    used: [...new Set(used)],
    missing: [...new Set(missing)],
    from: [...new Set(from)],
  };
}

/** A value in a configuration that is code: a text, a variable with a default, or something that only running it would tell. */
export type Expr =
  | { is: "text"; value: string }
  | { is: "variable"; name: string; or?: string }
  /** `${A}` inside of a text */
  | { is: "template"; value: string }
  | { is: "code" };

const Q = String.raw`(["'\x60])((?:\\.|(?!\1)[^\\])*)\1`;
const text = (s: string | undefined) => {
  const m = new RegExp(`^${Q}$`, "s").exec(s?.trim() ?? "");
  return m ? m[2].replace(/\\(.)/g, "$1") : undefined;
};

export function expression(given: string): Expr {
  let s = given
    .trim()
    .replace(/[;,]$/, "")
    .trim()
    .replace(/!$/, "")
    .replace(/\s+as\s+\w+$/, "");
  const plain = /^f?(["'`])/.test(s) ? text(s.replace(/^f/, "")) : undefined;
  if (plain !== undefined) {
    if (/^`/.test(s) && plain.includes("${")) {
      // `postgres://${process.env.USER}:…`: the same as in an env file, if there are only variables in it
      const t = plain.replace(
        /\$\{\s*process\.env\.(\w+)\s*(?:(?:\?\?|\|\|)\s*["']([^"']*)["']\s*)?\}/g,
        (_, n: string, d?: string) =>
          `\${${n}${d !== undefined ? `:-${d}` : ""}}`,
      );
      return /\$\{(?![\w]+(?::-[^}]*)?\})/.test(t)
        ? { is: "code" }
        : { is: "template", value: t };
    }
    if (s.startsWith("f") && plain.includes("{")) return { is: "code" };
    return { is: "text", value: plain };
  }
  if (/^-?\d+(\.\d+)?$/.test(s) || /^(true|false)$/i.test(s))
    return { is: "text", value: s.toLowerCase() };
  // Number(…), parseInt(…, 10), +…, String(…), int(…), (…)
  const wrapped =
    /^(?:Number|parseInt|String|Boolean|int|str|Number\.parseInt)?\(\s*([\s\S]*?)\s*(?:,\s*10\s*)?\)$/.exec(
      s,
    );
  if (wrapped && balanced(wrapped[1])) return expression(wrapped[1]);
  if (s.startsWith("+")) s = s.slice(1).trim();
  const or = /^([\s\S]+?)\s*(?:\?\?|\|\||\bor\b)\s*([\s\S]+)$/.exec(s);
  if (or && balanced(or[1])) {
    const [a, b] = [expression(or[1]), expression(or[2])];
    if (a.is === "variable") return b.is === "text" ? { ...a, or: b.value } : a;
    return a.is === "text" ? a : { is: "code" };
  }
  const env =
    /^(?:process\.env|import\.meta\.env|Deno\.env|env)\.(\w+)$/.exec(s) ??
    /^(?:process\.env|import\.meta\.env|os\.environ|ENV|env)\[\s*["'`](\w+)["'`]\s*\]$/.exec(
      s,
    );
  if (env) return { is: "variable", name: env[1] };
  const call =
    /^(?:[\w.]*(?:get|getOrThrow|getenv|fetch|env|config|environ|str|int|url|db_url)|\w*[Ee]nv\w*)\s*(?:<[^>]*>)?\s*\(\s*(["'`])([\w.-]+)\1\s*(?:,\s*([\s\S]+?))?\s*\)(?:\s*\{\s*([^}]*)\s*\})?$/.exec(
      s,
    );
  if (call) {
    // configService.get("database.host") leads to other code
    if (!/^[A-Z][A-Z0-9_]*$/.test(call[2])) return { is: "code" };
    const d = (call[4] ?? call[3] ?? "").replace(/^default\s*=\s*/, "");
    const other = d ? expression(d) : undefined;
    return {
      is: "variable",
      name: call[2],
      ...(other?.is === "text" && { or: other.value }),
    };
  }
  return { is: "code" };
}
function balanced(s: string): boolean {
  let n = 0;
  for (const c of s) {
    if (c === "(") n++;
    if (c === ")" && --n < 0) return false;
  }
  return n === 0;
}

export function valueOf(
  e: Expr | undefined,
  look: Lookup,
): Got & { code?: true } {
  const none = { used: [], missing: [], from: [] };
  if (!e) return none;
  if (e.is === "code") return { ...none, code: true };
  if (e.is === "text") return { ...none, value: e.value };
  if (e.is === "template") return resolveText(e.value, look);
  const r = resolveVariable(e.name, look);
  if (r.value !== undefined && r.value !== "") return r;
  return e.or !== undefined
    ? { ...none, value: e.or, used: [e.name] }
    : {
        ...r,
        value: undefined,
        missing: r.missing.length > 0 ? r.missing : [e.name],
      };
}
