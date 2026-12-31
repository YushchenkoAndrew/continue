import { createHash } from "node:crypto";
import * as path from "node:path";

import { NodeHtmlMarkdown } from "node-html-markdown";
import { parse as parseYaml } from "yaml";

import type { ToolImpl } from ".";
import type { IDE } from "../..";
import { size } from "../../datasets/show";
import { changedWith } from "../../git/gitInsight";
import { isSecurityConcern } from "../../indexing/ignore";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import {
  getProjectIndex,
  indexOf,
  ProjectIndex,
  toFileUri,
} from "../projectIndex/projectIndex";
import { isForTests } from "../project/routes";
import { cut } from "./database";

const wrong = (m: string) =>
  new ContinueError(ContinueErrorReason.InvalidArguments, m);
const DOC = /\.(md|mdx|markdown|html?|rst|adoc|txt)$/i;
const DATA = /\.(json|ya?ml)$/i;
const MAX = 4_000_000;

export interface Section {
  level: number;
  title: string;
  /** 1-based, of the text as it is read here. */
  line: number;
  end: number;
}

/** A page as text; other documents as they are. */
export const asText = (text: string, file: string) =>
  /\.html?$/i.test(file)
    ? NodeHtmlMarkdown.translate(
        text.replace(/<(script|style|nav|footer)\b[\s\S]*?<\/\1>/gi, ""),
      )
    : text;

export function sections(text: string, file: string): Section[] {
  const lines = text.split(/\r?\n/);
  const out: { level: number; title: string; line: number }[] = [];
  const rst = /\.rst$/i.test(file);
  const marks: string[] = [];
  let fence: string | undefined;
  let front = lines[0]?.trim() === "---";
  lines.forEach((l, i) => {
    if (front) {
      if (i > 0 && l.trim() === "---") front = false;
      return;
    }
    const f = /^\s*(```+|~~~+)/.exec(l)?.[1];
    if (f) {
      if (!fence) fence = f;
      else if (f.startsWith(fence[0]) && f.length >= fence.length)
        fence = undefined;
      return;
    }
    if (fence) return;
    const atx = /^(#{1,6}|={1,6})\s+(.+?)\s*#*$/.exec(l);
    if (atx && !rst && !(l.startsWith("=") && !/\.adoc$/i.test(file)))
      return void out.push({
        level: atx[1].length,
        title: atx[2],
        line: i + 1,
      });
    const under = lines[i + 1];
    if (
      l.trim() &&
      under &&
      /^([=\-~^"'`#*+])\1{2,}\s*$/.test(under) &&
      under.trim().length >= Math.min(l.trim().length, 3) &&
      !/^[\s|>*+-]/.test(l) &&
      (rst || /^(=+|-+)\s*$/.test(under)) &&
      !lines[i - 1]?.includes("|")
    ) {
      if (!marks.includes(under[0])) marks.push(under[0]);
      out.push({
        level: rst ? marks.indexOf(under[0]) + 1 : under[0] === "=" ? 1 : 2,
        title: l.trim(),
        line: i + 1,
      });
    } else if (
      /\.txt$/i.test(file) &&
      /^(\d+(\.\d+)*)\.?\s+[A-Z][^.]{2,70}$/.test(l) &&
      !lines[i - 1]?.trim()
    )
      out.push({
        level: l.split(/\s/)[0].replace(/\.$/, "").split(".").length,
        title: l.trim(),
        line: i + 1,
      });
  });
  return out.map((h, i) => ({
    ...h,
    end:
      (out.slice(i + 1).find((x) => x.level <= h.level)?.line ??
        lines.length + 1) - 1,
  }));
}

export interface Table {
  line: number;
  header: string[];
  rows: string[][];
}
export function tables(text: string): Table[] {
  const lines = text.split(/\r?\n/);
  const cells = (l: string) =>
    l
      .trim()
      .replace(/^\||\|$/g, "")
      .split(/(?<!\\)\|/)
      .map((c) => c.trim());
  const out: Table[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (
      !/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i]) ||
      !lines[i - 1].includes("|")
    )
      continue;
    const t: Table = { line: i, header: cells(lines[i - 1]), rows: [] };
    let j = i + 1;
    for (; j < lines.length && lines[j].includes("|"); j++)
      t.rows.push(cells(lines[j]));
    out.push(t);
    i = j;
  }
  return out;
}

/** The keys of data, two levels down. */
function shapeOf(v: unknown, depth = 0, indent = "  "): string[] {
  if (Array.isArray(v))
    return [
      `${indent}list of ${v.length}${v.length > 0 && typeof v[0] === "object" && v[0] ? `, each with ${Object.keys(v[0]).slice(0, 12).join(", ")}` : ""}`,
    ];
  if (!v || typeof v !== "object") return [];
  const all = Object.entries(v);
  return [
    ...all.slice(0, 40).flatMap(([k, x]) => {
      const kind = Array.isArray(x)
        ? `list of ${x.length}`
        : x === null
          ? "null"
          : typeof x === "object"
            ? `${Object.keys(x).length} keys`
            : typeof x;
      return [
        `${indent}${k}: ${kind}`,
        ...(depth < 1 && x && typeof x === "object" && !Array.isArray(x)
          ? shapeOf(x, depth + 1, `${indent}  `).slice(0, 12)
          : []),
      ];
    }),
    ...(all.length > 40 ? [`${indent}and ${all.length - 40} more`] : []),
  ];
}
const data = (text: string, file: string) =>
  /\.json$/i.test(file) ? JSON.parse(text) : parseYaml(text);

async function open(ide: IDE, given: unknown, what = "path") {
  if (typeof given !== "string" || !given.trim())
    throw wrong(`\`${what}\` is missing.`);
  const { index, path: rel } = await indexOf(ide, given.trim());
  if (
    !index.files.includes(rel) &&
    !(await ide.fileExists(toFileUri(index, rel)))
  )
    throw wrong(`There is no ${given} in the workspace.`);
  if (rel.startsWith("..") || isSecurityConcern(rel))
    throw wrong(
      `${given} may hold credentials or is outside of the workspace, and is not read.`,
    );
  const text = await ide.readFile(toFileUri(index, rel));
  if (text.length > MAX) throw wrong(`${rel} is too large for this.`);
  return { index, rel, text: asText(text, rel) };
}

function structure(rel: string, text: string): string[] {
  const n = text.split("\n").length;
  if (DATA.test(rel)) {
    try {
      return [
        `${rel}: ${n.toLocaleString("en")} lines`,
        ...shapeOf(data(text, rel)),
      ];
    } catch (e) {
      return [
        `${rel} cannot be read as ${/json/i.test(rel) ? "JSON" : "YAML"}: ${(e as Error).message.split("\n")[0]}`,
      ];
    }
  }
  if (!DOC.test(rel))
    return [
      `${rel} is no document that this takes apart. For source there is file_outline, for tables of data data_inspect.`,
    ];
  const s = sections(text, rel);
  const t = tables(text);
  return [
    `${rel}: ${n.toLocaleString("en")} lines, ${s.length} headings, ${t.length} tables`,
    ...(s.length === 0
      ? [
          "It has no headings that are known here; read it with read_file_range.",
        ]
      : s
          .slice(0, 120)
          .map(
            (h) => `${"  ".repeat(h.level)}${h.title} (${h.line}-${h.end})`,
          )),
    ...(s.length > 120 ? [`and ${s.length - 120} more headings`] : []),
  ];
}

function section(rel: string, text: string, name: string): string[] {
  const all = sections(text, rel);
  const q = name.toLowerCase();
  const s =
    all.find((h) => h.title.toLowerCase() === q) ??
    all.find((h) => h.title.toLowerCase().includes(q));
  if (!s)
    throw wrong(
      `${rel} has no section "${name}". It has: ${all
        .slice(0, 30)
        .map((h) => h.title)
        .join("; ")}`,
    );
  return [
    `${rel}, lines ${s.line}-${s.end}`,
    ...text.split("\n").slice(s.line - 1, s.end),
  ];
}

function compareStructure(
  a: { rel: string; text: string },
  b: { rel: string; text: string },
  index: ProjectIndex,
): string[] {
  const names = (x: typeof a): Map<string, string> => {
    if (DATA.test(x.rel)) {
      const out = new Map<string, string>();
      const walk = (v: unknown, p: string, depth: number) => {
        if (
          !v ||
          typeof v !== "object" ||
          Array.isArray(v) ||
          depth > 6 ||
          out.size > 5000
        )
          return void out.set(
            p,
            Array.isArray(v)
              ? `list of ${v.length}`
              : v === null
                ? "null"
                : typeof v,
          );
        for (const [k, y] of Object.entries(v))
          walk(y, p ? `${p}.${k}` : k, depth + 1);
      };
      walk(data(x.text, x.rel), "", 0);
      return out;
    }
    if (DOC.test(x.rel)) {
      const lines = x.text.split("\n");
      return new Map(
        sections(x.text, x.rel).map((s, i, all) => [
          s.title,
          hash(
            lines
              .slice(s.line, (all[i + 1]?.line ?? lines.length + 1) - 1)
              .join("\n")
              .trim(),
          ),
        ]),
      );
    }
    return new Map(
      (index.facts.get(x.rel)?.declared ?? []).map((d) => [
        d.name,
        d.exported ? "exported" : "not exported",
      ]),
    );
  };
  const [ma, mb] = [names(a), names(b)];
  const what = DATA.test(a.rel)
    ? "keys"
    : DOC.test(a.rel)
      ? "sections"
      : "declarations";
  const only = (x: Map<string, string>, y: Map<string, string>) =>
    [...x.keys()].filter((k) => !y.has(k));
  const other = [...ma]
    .filter(([k, v]) => mb.has(k) && mb.get(k) !== v)
    .map(([k, v]) => (what === "sections" ? k : `${k} (${v}, ${mb.get(k)})`));
  const list = (t: string, l: string[]) =>
    l.length > 0
      ? [
          `${t} (${l.length}): ${l.slice(0, 40).join("; ")}${l.length > 40 ? " …" : ""}`,
        ]
      : [];
  if (ma.size + mb.size === 0)
    return ["Neither has a structure that is known here."];
  const same = [...ma].filter(([k, v]) => mb.get(k) === v).length;
  return [
    `${a.rel}: ${ma.size} ${what}, ${b.rel}: ${mb.size} ${what}; ${same} are the same`,
    ...list(`Only in ${a.rel}`, only(ma, mb)),
    ...list(`Only in ${b.rel}`, only(mb, ma)),
    ...list(what === "sections" ? "Other text" : "Different", other),
  ];
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/** Links that lead nowhere, and who leads here. */
async function references(
  ide: IDE,
  index: ProjectIndex,
  rel: string,
  text: string,
): Promise<string[]> {
  const heads = new Set(sections(text, rel).map((s) => slug(s.title)));
  const broken: string[] = [];
  let good = 0;
  const lines = text.split("\n");
  for (const [i, l] of lines.entries())
    for (const m of l.matchAll(
      /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\)|^\s*\[[^\]]+\]:\s*(\S+)/g,
    )) {
      const to = m[1] ?? m[2];
      if (/^(\w+:|\/\/)/.test(to)) continue;
      const [file, anchor] = decodeSafe(to).split("#");
      const at = file
        ? path.posix
            .normalize(
              file.startsWith("/")
                ? file.slice(1)
                : path.posix.join(path.posix.dirname(rel), file),
            )
            .replace(/\/$/, "")
        : rel;
      const there =
        index.files.includes(at) ||
        index.files.some((f) => f.startsWith(`${at}/`)) ||
        (await ide.fileExists(toFileUri(index, at)).catch(() => false));
      if (!there) broken.push(`line ${i + 1}: ${to} (there is no ${at})`);
      else if (!file && anchor && !heads.has(anchor.toLowerCase()))
        broken.push(`line ${i + 1}: #${anchor} (there is no such heading)`);
      else good++;
    }
  const base = path.posix.basename(rel);
  const from: string[] = [];
  for (const f of index.files
    .filter(
      (x) => x !== rel && (DOC.test(x) || DATA.test(x) || index.facts.has(x)),
    )
    .slice(0, 4000)) {
    if (isSecurityConcern(f)) continue;
    // of source files only those that can have it: importers are known without reading
    if (
      index.facts.has(f) &&
      (index.importsOf.get(f) ?? []).some((e) => e.to === rel)
    ) {
      from.push(`${f} (imports it)`);
      continue;
    }
    if (index.facts.has(f) && !DOC.test(rel)) continue;
    const t = await ide.readFile(toFileUri(index, f)).catch(() => "");
    const n =
      t.length < MAX ? t.split("\n").findIndex((l) => l.includes(base)) : -1;
    if (n >= 0) from.push(`${f}:${n + 1}`);
  }
  return [
    ...(DOC.test(rel)
      ? [
          `${good} links of ${rel} lead to something in the workspace; addresses on the web are not tried.`,
          ...(broken.length > 0
            ? [
                `Broken (${broken.length}):`,
                ...broken.slice(0, 40).map((b) => `  ${b}`),
              ]
            : ["None is broken."]),
        ]
      : []),
    from.length > 0
      ? `Named in ${from.length} files:`
      : `No other file names ${base}.`,
    ...from.slice(0, 40).map((f) => `  ${f}`),
  ];
}
const decodeSafe = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/`|\*|_{2}/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s/g, "-");

async function stats(ide: IDE, index: ProjectIndex, folder: string) {
  const files = index.files.filter(
    (f) => !folder || f.startsWith(folder.replace(/^\.?\/|\/$/g, "") + "/"),
  );
  const out: { f: string; size: number }[] = [];
  for (let i = 0; i < files.length; i += 500) {
    const part = files.slice(i, i + 500);
    const s = await ide
      .getFileStats(part.map((f) => toFileUri(index, f)))
      .catch(() => ({}) as any);
    part.forEach(
      (f) =>
        s[toFileUri(index, f)] &&
        out.push({ f, size: s[toFileUri(index, f)].size }),
    );
  }
  return out;
}

export const fileInspectImpl: ToolImpl = async (args, extras) => {
  const { ide } = extras;
  const what = String(args.what ?? "structure");
  const job = async (): Promise<string[]> => {
    switch (what) {
      case "structure": {
        const f = await open(ide, args.path);
        return structure(f.rel, f.text);
      }
      case "section": {
        const f = await open(ide, args.path);
        if (!args.name) throw wrong("`name` is missing: the heading.");
        return section(f.rel, f.text, String(args.name));
      }
      case "tables": {
        const f = await open(ide, args.path);
        const t = tables(f.text);
        if (t.length === 0) return [`${f.rel} has no tables.`];
        const pick = args.name
          ? t.filter(
              (x, i) =>
                String(i + 1) === String(args.name) ||
                x.header
                  .join(" ")
                  .toLowerCase()
                  .includes(String(args.name).toLowerCase()),
            )
          : t;
        return pick.flatMap((x) => [
          `Table ${t.indexOf(x) + 1} in line ${x.line}, ${x.rows.length} rows: ${x.header.join(" | ")}`,
          ...x.rows
            .slice(0, pick.length === 1 ? 200 : 5)
            .map((r) => `  ${r.join(" | ")}`),
          ...(pick.length > 1 && x.rows.length > 5
            ? [
                `  and ${x.rows.length - 5} more; name="${t.indexOf(x) + 1}" shows all`,
              ]
            : []),
        ]);
      }
      case "references": {
        const f = await open(ide, args.path);
        return references(ide, f.index, f.rel, f.text);
      }
      case "compare": {
        const [a, b] = [
          await open(ide, args.path),
          await open(ide, args.with, "with"),
        ];
        return compareStructure(a, b, a.index);
      }
      case "duplicates": {
        const index = await getProjectIndex(ide);
        const by = new Map<number, string[]>();
        for (const s of await stats(ide, index, String(args.path ?? "")))
          if (s.size > 40) by.set(s.size, [...(by.get(s.size) ?? []), s.f]);
        const groups: { files: string[]; size: number }[] = [];
        for (const [n, files] of by) {
          if (files.length < 2 || n > MAX) continue;
          const h = new Map<string, string[]>();
          for (const f of files) {
            if (isSecurityConcern(f)) continue;
            const k = hash(
              await ide.readFile(toFileUri(index, f)).catch(() => f),
            );
            h.set(k, [...(h.get(k) ?? []), f]);
          }
          for (const same of h.values())
            if (same.length > 1) groups.push({ files: same, size: n });
        }
        groups.sort(
          (a, b) =>
            b.size * (b.files.length - 1) - a.size * (a.files.length - 1),
        );
        return groups.length === 0
          ? [
              "No two files have the same content (empty and tiny files, and what Git ignores, are left out).",
            ]
          : [
              `${groups.length} groups of files with exactly the same content:`,
              ...groups
                .slice(0, 30)
                .map(
                  (g) =>
                    `  ${size(g.size)}: ${g.files.slice(0, 6).join(", ")}${g.files.length > 6 ? ` and ${g.files.length - 6} more` : ""}`,
                ),
            ];
      }
      case "large": {
        const all = (
          await stats(ide, await getProjectIndex(ide), String(args.path ?? ""))
        ).sort((a, b) => b.size - a.size);
        return [
          `${all.length.toLocaleString("en")} files, ${size(all.reduce((n, f) => n + f.size, 0))} (what Git ignores is left out). The largest:`,
          ...all.slice(0, 20).map((f) => `  ${size(f.size)} ${f.f}`),
        ];
      }
      case "related": {
        const { index, rel } = await open(ide, args.path);
        const stem = path.posix
          .basename(rel)
          .replace(
            /(\.(test|spec|e2e-spec|module|service|controller|entity|dto|stories|styles|d))*\.\w+$/,
            "",
          );
        const imports = [
          ...new Set((index.importsOf.get(rel) ?? []).map((e) => e.to)),
        ].sort();
        const by = [
          ...new Set(
            [
              ...(index.importedBy.get(rel) ?? []),
              ...(index.behindBy.get(rel) ?? []),
            ].map((e) => e.from),
          ),
        ].sort();
        const named = index.files.filter(
          (f) =>
            f !== rel &&
            path.posix.basename(f).startsWith(stem) &&
            !imports.includes(f) &&
            !by.includes(f),
        );
        const together = await changedWith(ide, rel).catch(() => []);
        const list = (t: string, l: string[]) =>
          l.length > 0
            ? [
                `${t}: ${l.slice(0, 12).join(", ")}${l.length > 12 ? ` and ${l.length - 12} more` : ""}`,
              ]
            : [];
        const out = [
          ...list("Imports", imports),
          ...list(
            "Imported by",
            by.filter((f) => !isForTests(f)),
          ),
          ...list(
            "Tests that import it",
            by.filter((f) => isForTests(f)),
          ),
          ...list("Of the same name", named),
          ...list(
            "Often changed in the same commit",
            together.map((t) => `${t.file} (${t.n} times)`),
          ),
        ];
        return out.length > 0
          ? [rel, ...out]
          : [`Nothing was found that belongs to ${rel}.`];
      }
      default:
        throw wrong(
          "`what` is one of structure, section, tables, references, compare, duplicates, large, related.",
        );
    }
  };
  return [
    {
      name: `Files: ${what}${args.path ? ` ${args.path}` : ""}`,
      description: "",
      content: cut((await job()).join("\n"), extras),
    },
  ];
};
