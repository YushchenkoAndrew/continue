// Deterministic synthetic responses for the rendering benchmark. Not real model output: they
// only need realistic structure (prose, Markdown features, code blocks, tables, lists), and to be
// identical for every implementation under test.

export type CorpusType =
  | "prose"
  | "markdownHeavy"
  | "bigCode"
  | "multiCode"
  | "tablesLists"
  | "mixed"
  | "thinking";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = (
  "service handler request response config module function value parser stream buffer token " +
  "context window index cache queue worker thread timeout retry session client server router " +
  "schema entity column migration query result error status header payload endpoint repository " +
  "transaction connection pool metric trace span log level format render component state store " +
  "reducer action dispatch selector memo effect hook prop event listener observer callback promise " +
  "async await iterator generator array object string number boolean null undefined interface type " +
  "generic constraint inference compile build bundle deploy release version branch commit diff patch"
).split(" ");

const LANGS = ["ts", "python", "json", "bash", "sql", "go", "rust", "yaml"];

function pick<T>(r: () => number, xs: T[]): T {
  return xs[Math.floor(r() * xs.length)];
}

function sentence(r: () => number): string {
  const n = 8 + Math.floor(r() * 14);
  const w = Array.from({ length: n }, () => pick(r, WORDS));
  w[0] = w[0][0].toUpperCase() + w[0].slice(1);
  return w.join(" ") + ".";
}

function paragraph(r: () => number, plain = true): string {
  const n = 2 + Math.floor(r() * 4);
  let p = Array.from({ length: n }, () => sentence(r)).join(" ");
  if (!plain) {
    p = p
      .replace(/\b(\w+) (\w+)\b/, "**$1 $2**")
      .replace(/\b(config|handler|parser)\b/, "`$1()`")
      .replace(/\b(stream)\b/, "_$1_");
    if (r() < 0.5)
      p += " See [the docs](https://example.com/docs/" + pick(r, WORDS) + ").";
  }
  return p;
}

function codeBlock(r: () => number, lines: number, lang?: string): string {
  const l = lang ?? pick(r, LANGS);
  const body: string[] = [];
  for (let i = 0; i < lines; i++) {
    const a = pick(r, WORDS);
    const b = pick(r, WORDS);
    switch (l) {
      case "ts":
        body.push(
          i % 7 === 0
            ? `export async function ${a}${i}(${b}: string): Promise<${pick(r, ["number", "string", "void"])}> {`
            : i % 7 === 6
              ? "}"
              : `  const ${a}${i} = await this.${b}.find({ where: { id: ${i} } }); // ${pick(r, WORDS)}`,
        );
        break;
      case "python":
        body.push(
          i % 5 === 0
            ? `def ${a}_${i}(${b}):`
            : `    ${a} = ${b}(${i}, "${pick(r, WORDS)}")`,
        );
        break;
      case "json":
        body.push(
          i === 0 ? "{" : i === lines - 1 ? "}" : `  "${a}${i}": "${b}",`,
        );
        break;
      case "bash":
        body.push(
          `${pick(r, ["npm run", "git log --oneline", "grep -rn", "curl -s"])} ${a} ${b} | head -${i + 1}`,
        );
        break;
      case "sql":
        body.push(
          `SELECT ${a}.${b}, count(*) FROM ${a} WHERE ${b} > ${i} GROUP BY ${a}.${b};`,
        );
        break;
      case "go":
        body.push(
          i % 6 === 0
            ? `func ${a}${i}(${b} string) error {`
            : `\tif err := ${a}(${b}); err != nil { return err }`,
        );
        break;
      case "rust":
        body.push(
          `    let ${a}_${i}: Vec<u32> = ${b}.iter().map(|x| x + ${i}).collect();`,
        );
        break;
      default:
        body.push(`${a}${i}: ${b}`);
    }
  }
  return "```" + l + "\n" + body.join("\n") + "\n```";
}

function table(r: () => number, rows: number): string {
  const head =
    "| name | type | default | description |\n| --- | --- | --- | --- |";
  const body = Array.from(
    { length: rows },
    () =>
      `| \`${pick(r, WORDS)}\` | ${pick(r, ["string", "number", "boolean"])} | ${pick(r, ["null", "0", "true"])} | ${sentence(r)} |`,
  );
  return [head, ...body].join("\n");
}

function nestedList(r: () => number): string {
  const out: string[] = [];
  const n = 3 + Math.floor(r() * 3);
  for (let i = 0; i < n; i++) {
    out.push(`- ${sentence(r)}`);
    const m = Math.floor(r() * 3);
    for (let j = 0; j < m; j++) {
      out.push(`  1. ${sentence(r)}`);
      if (r() < 0.4) out.push(`     - ${sentence(r)}`);
    }
  }
  return out.join("\n");
}

function heading(r: () => number): string {
  return (
    "#".repeat(2 + Math.floor(r() * 2)) +
    " " +
    pick(r, WORDS) +
    " " +
    pick(r, WORDS)
  );
}

function blocksFor(type: CorpusType, r: () => number): () => string {
  let i = 0;
  switch (type) {
    case "prose":
      return () => paragraph(r);
    case "markdownHeavy":
      return () => {
        const k = i++ % 5;
        return k === 0
          ? heading(r)
          : k === 4
            ? "> " + paragraph(r)
            : paragraph(r, false);
      };
    case "bigCode":
      return () => (i++ === 0 ? paragraph(r) : codeBlock(r, 4000, "ts"));
    case "multiCode":
      return () =>
        i++ % 2 === 0
          ? paragraph(r, false)
          : codeBlock(r, 12 + Math.floor(r() * 30));
    case "tablesLists":
      return () => {
        const k = i++ % 3;
        return k === 0
          ? table(r, 6 + Math.floor(r() * 10))
          : k === 1
            ? nestedList(r)
            : paragraph(r, false);
      };
    default: {
      const gens = [
        () => heading(r),
        () => paragraph(r, false),
        () => codeBlock(r, 10 + Math.floor(r() * 30)),
        () => nestedList(r),
        () => table(r, 5 + Math.floor(r() * 6)),
        () => "> " + paragraph(r),
        () => paragraph(r, false),
      ];
      return () => gens[i++ % gens.length]();
    }
  }
}

/** Builds Markdown of about `bytes` characters. It ends after a complete block. */
export function makeMarkdown(
  type: CorpusType,
  bytes: number,
  seed = 1,
): string {
  const r = rng(seed * 7919 + bytes);
  const next = blocksFor(type, r);
  const parts: string[] = [];
  let len = 0;
  while (len < bytes) {
    let b = next();
    // one huge code block would overshoot; cut its line count to fit
    if (type === "bigCode" && b.startsWith("```")) {
      const room = Math.max(5, Math.floor((bytes - len) / 70));
      b = codeBlock(r, room, "ts");
    }
    parts.push(b);
    len += b.length + 2;
  }
  return parts.join("\n\n");
}

/** The pieces a model stream would deliver (roughly words with their trailing space). */
export function tokenize(text: string): string[] {
  return text.match(/\S+\s*|\s+/g) ?? [];
}
