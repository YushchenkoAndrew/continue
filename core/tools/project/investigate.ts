/** Questions about a project that take several searches to answer: where it is configured, which variables it reads, how a feature hangs together, what a package is used for, what no test reaches. */
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { IDE } from "../..";
import { withoutComments, lineOf } from "../../database/project/text";
import { parseEnv } from "../../database/config/values";
import { isSecurityConcern } from "../../indexing/ignore";
import { Declaration, countOf, hashWord, wordsIn } from "../projectIndex/facts";
import { fromEachFile } from "../projectIndex/derived";
import { ProjectIndex, toFileUri } from "../projectIndex/projectIndex";
import { findInstalledVersion } from "../web/dependencyVersion";
import { projectRoutes, routeLine, isForTests } from "./routes";

const read = (ide: IDE, index: ProjectIndex, f: string) =>
  isSecurityConcern(f)
    ? Promise.resolve("")
    : ide.readFile(toFileUri(index, f)).catch(() => "");
const strip = (text: string, f: string) =>
  withoutComments(text, /\.(py|rb)$/.test(f) ? "hash" : "slash");

/** In one order, whichever file was read first: the same question gets the same answer. */
const edges = (index: ProjectIndex, f: string, way: "in" | "out") =>
  (way === "in"
    ? [...(index.importedBy.get(f) ?? []), ...(index.behindBy.get(f) ?? [])]
    : [...(index.importsOf.get(f) ?? []), ...(index.behind.get(f) ?? [])]
  ).sort((a, b) => `${a.from} ${a.to}`.localeCompare(`${b.from} ${b.to}`));

// ------------------------------------------------------------------ configuration

const KINDS: [RegExp, string][] = [
  [/(^|\/)(tsconfig[\w.-]*|jsconfig)\.json$/, "TypeScript"],
  [
    /(^|\/)(\.?eslint[\w.-]*|\.?prettier[\w.-]*|biome\.jsonc?|\.editorconfig|ruff\.toml|\.flake8|\.golangci\.ya?ml)$/,
    "Style and linting",
  ],
  [
    /(^|\/)(jest|vitest|playwright|cypress|karma)\.config\.\w+$|(^|\/)(pytest\.ini|conftest\.py|tox\.ini|\.mocharc\.\w+)$/,
    "Tests",
  ],
  [
    /(^|\/)(webpack|vite|rollup|esbuild|next|nuxt|astro|svelte|tsup|babel|postcss|tailwind)\.config\.\w+$|(^|\/)(nest-cli|angular|turbo|nx|lerna)\.json$/,
    "Build and framework",
  ],
  [
    /(^|\/)(Dockerfile[\w.-]*|(docker-)?compose[\w.-]*\.ya?ml|\.dockerignore)$/,
    "Containers",
  ],
  [
    /(^|\/)\.github\/workflows\/|(^|\/)(\.gitlab-ci\.yml|Jenkinsfile|azure-pipelines\.yml)$/,
    "Continuous integration",
  ],
  [
    /(^|\/)(schema\.prisma|ormconfig\.\w+|drizzle\.config\.\w+|knexfile\.\w+|alembic\.ini|data-?source\.\w+|database\.ya?ml)$/,
    "Database",
  ],
  [/(^|\/)(openapi|swagger)[\w.-]*\.(ya?ml|json)$/, "API contract"],
  [
    /(^|\/)(config|configuration|settings)\/[\w./-]+\.(ts|js|json|ya?ml|py|toml)$|(^|\/)(settings\.py|application[\w.-]*\.(ya?ml|properties)|appsettings[\w.-]*\.json|config\.(ts|js|json|ya?ml|py|go))$/,
    "Of the application",
  ],
  [
    /(^|\/)(package\.json|pyproject\.toml|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|composer\.json|Gemfile|flake\.nix|\.nvmrc|\.tool-versions)$/,
    "Package and versions",
  ],
];
export function configuration(index: ProjectIndex): string[] {
  const by = new Map<string, string[]>();
  for (const f of index.files) {
    if (/(^|\/)(node_modules|dist|build)\//.test(f)) continue;
    const kind = KINDS.find(([re]) => re.test(f))?.[1];
    if (kind) by.set(kind, [...(by.get(kind) ?? []), f]);
  }
  if (by.size === 0)
    return ["No file of a known kind of configuration was found."];
  return [
    ...KINDS.map(([, k]) => k)
      .filter((k) => by.has(k))
      .map(
        (k) =>
          `${k}: ${by.get(k)!.slice(0, 12).join(", ")}${by.get(k)!.length > 12 ? ` and ${by.get(k)!.length - 12} more` : ""}`,
      ),
    "Files with secrets (.env) are not listed: what=environment names their variables without the values.",
  ];
}

// ------------------------------------------------------------------ environment

const USES: [RegExp, number][] = [
  [/\bprocess\.env\.([A-Za-z_]\w*)/g, 1],
  [/\bprocess\.env\[\s*["'`]([A-Za-z_]\w*)["'`]/g, 1],
  [/\bimport\.meta\.env\.([A-Za-z_]\w*)/g, 1],
  [
    /\b(?:[cC]onfig\w*|this\.\w*[cC]onfig\w*)\.(?:get|getOrThrow)(?:<[^>]*>)?\(\s*["'`]([A-Z][A-Z0-9_]+)["'`]/g,
    1,
  ],
  [/\bos\.(?:getenv|environ\.get)\(\s*["']([A-Za-z_]\w*)["']/g, 1],
  [/\bos\.environ\[\s*["']([A-Za-z_]\w*)["']/g, 1],
  [/\bos\.(?:Getenv|LookupEnv)\(\s*"([A-Za-z_]\w*)"/g, 1],
  [/\benv::var(?:_os)?\(\s*"([A-Za-z_]\w*)"/g, 1],
  [/\bENV(?:\.fetch\(|\[)\s*["']([A-Za-z_]\w*)["']/g, 1],
  [/\bSystem\.getenv\(\s*"([A-Za-z_]\w*)"/g, 1],
  [/\bEnvironment\.GetEnvironmentVariable\(\s*"([A-Za-z_]\w*)"/g, 1],
  [/(?<![\w$>])(?:env|getenv)\(\s*["']([A-Z][A-Z0-9_]+)["']/g, 1],
];
const ENV_WORDS = ["env", "environ", "getenv", "config", "environment"].map(
  (w) => hashWord(wordsIn(w)[0] ?? w),
);

/** The variables a file reads, each with its line. */
function usesIn(source: string, f: string): [string, number][] {
  const text = strip(source, f);
  return USES.flatMap(([re]) =>
    [...text.matchAll(re)].map((m): [string, number] => [
      m[1],
      lineOf(text, m.index!),
    ]),
  );
}

/** Names only. Of a file with values, which names are in it and whether they have one. */
export async function environment(
  ide: IDE,
  index: ProjectIndex,
  search: string,
): Promise<string[]> {
  const uses = new Map<string, { at: string[]; n: number }>();
  const files = [...index.facts]
    .filter(
      ([f, x]) =>
        !isForTests(f) && ENV_WORDS.some((w) => countOf(x.words, w) > 0),
    )
    .map(([f]) => f);
  const found = await fromEachFile(ide, index, files, "environment", usesIn);
  for (const [f, list] of found)
    for (const [name, line] of list) {
      const u = uses.get(name) ?? { at: [], n: 0 };
      u.n++;
      if (u.at.length < 3) u.at.push(`${f}:${line}`);
      uses.set(name, u);
    }
  const set = new Map<string, string[]>();
  const names = await ide.listDir(index.rootUri).then(
    (l) => l.map(([n]) => n),
    () => [],
  );
  const envFiles = names.filter((n) => /^\.env(\.[\w-]+)*$/.test(n));
  for (const n of envFiles) {
    const text = await ide
      .readFile(`${index.rootUri.replace(/\/$/, "")}/${n}`)
      .catch(() => "");
    for (const [k, v] of parseEnv(text))
      set.set(k, [...(set.get(k) ?? []), v.value ? n : `${n} (empty)`]);
  }
  const wanted = (k: string) =>
    !search ||
    k.toLowerCase().includes(search.toLowerCase()) ||
    !!uses
      .get(k)
      ?.at.some((a) => a.toLowerCase().includes(search.toLowerCase()));
  const list = [...uses]
    .filter(([k]) => wanted(k))
    .sort((a, b) => a[0].localeCompare(b[0]));
  const missing = list
    .filter(
      ([k]) =>
        !set.has(k) &&
        envFiles.length > 0 &&
        !/^(NODE_ENV|CI|HOME|PATH|PORT|TZ)$/.test(k),
    )
    .map(([k]) => k);
  const unused = [...set.keys()].filter((k) => !uses.has(k) && wanted(k));
  return [
    `${list.length} variables are read by the source; names only, values are never shown.`,
    ...list
      .slice(0, 80)
      .map(
        ([k, u]) =>
          `  ${k}: ${u.at.join(", ")}${u.n > u.at.length ? ` and ${u.n - u.at.length} more` : ""}${set.has(k) ? `; set in ${set.get(k)!.join(", ")}` : ""}`,
      ),
    ...(list.length > 80
      ? [`  and ${list.length - 80} more; narrow it with name`]
      : []),
    ...(missing.length > 0
      ? [
          `Read, but in none of ${envFiles.join(", ")}: ${missing.join(", ")}. They can have a default, or be set elsewhere.`,
        ]
      : []),
    ...(unused.length > 0
      ? [
          `In these files, but not read under this name in the source: ${unused.slice(0, 40).join(", ")}. A library can read them by itself.`,
        ]
      : []),
  ];
}

// ------------------------------------------------------------------ a feature from end to end

const LAYERS: [string, RegExp][] = [
  [
    "Entry",
    /controller|resolver|route|router|handler|gateway|endpoint|(^|\/)(pages|app|views|urls)[/.]/i,
  ],
  [
    "Guards and middleware",
    /guard|middleware|interceptor|strategy|policy|permission/i,
  ],
  [
    "Services",
    /service|usecase|use-case|manager|provider|command|query|processor|worker|job/i,
  ],
  ["Data access", /repositor|dao|store|client|adapter|gateway/i],
  ["Models", /entit|model|schema|dto|types?\.|interface/i],
];
const layerOf = (f: string) =>
  LAYERS.find(([, re]) => re.test(f))?.[0] ?? "Other";

export async function feature(
  ide: IDE,
  index: ProjectIndex,
  name: string,
): Promise<string[]> {
  const words = [...new Set(wordsIn(name))];
  if (words.length === 0) return ["Say what the feature is called."];
  // authentication, authorize and auth are one thing to whoever asks
  const like = (w: string) =>
    words.some(
      (x) =>
        w === x ||
        (x.length >= 4 &&
          w.length >= 4 &&
          (w.startsWith(x.slice(0, Math.max(4, x.length - 5))) ||
            x.startsWith(w))),
    );
  const score = new Map<string, number>();
  const why = new Map<string, Declaration[]>();
  for (const [f, x] of index.facts) {
    if (isSecurityConcern(f)) continue;
    const inPath = wordsIn(f.replace(/\.\w+$/, "")).filter(like).length;
    const own = x.declared.filter((d) => wordsIn(d.name).some(like));
    const text = words.reduce(
      (n, w) => n + Math.min(3, countOf(x.words, hashWord(w))),
      0,
    );
    const s = inPath * 5 + Math.min(own.length, 4) * 3 + text;
    if (inPath + own.length > 0) {
      score.set(f, s);
      why.set(f, own);
    }
  }
  const { routes, prefix } = await projectRoutes(ide, index);
  const hit = routes.filter((r) =>
    wordsIn(`${r.path} ${r.handler ?? ""}`).some(like),
  );
  const core = [...score]
    .filter(([f]) => !isForTests(f))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 14)
    .map(([f]) => f);
  for (const r of hit) if (!core.includes(r.file)) core.push(r.file);
  if (core.length === 0)
    return [
      `Nothing in the source is called like "${name}": no file, no declaration and no route. Search for a word that the code uses.`,
    ];
  // what these use, and who uses them, one step each
  const near = new Map<string, string>();
  for (const f of core) {
    for (const e of edges(index, f, "out"))
      if (!core.includes(e.to) && !isForTests(e.to))
        near.set(e.to, near.get(e.to) ?? `used by ${path.posix.basename(f)}`);
    for (const e of edges(index, f, "in"))
      if (!core.includes(e.from) && !isForTests(e.from) && !near.has(e.from))
        near.set(e.from, `uses ${path.posix.basename(f)}`);
  }
  const tests = new Map<string, string[]>();
  for (const f of core)
    for (const e of edges(index, f, "in"))
      if (isForTests(e.from))
        tests.set(e.from, [
          ...(tests.get(e.from) ?? []),
          path.posix.basename(f),
        ]);
  for (const f of score.keys())
    if (isForTests(f) && !tests.has(f)) tests.set(f, ["by its name only"]);
  const line = (f: string) => {
    const d = why.get(f) ?? [];
    return `  ${f}${
      d.length > 0
        ? `: ${d
            .slice(0, 5)
            .map((x) => `${x.name}:${x.line}`)
            .join(", ")}${d.length > 5 ? " …" : ""}`
        : ""
    }`;
  };
  const uncovered = core.filter(
    (f) =>
      ![...tests.values()].flat().includes(path.posix.basename(f)) &&
      !/\.(module|dto|entity|types?|interface|constants?)\./.test(f),
  );
  return [
    ...(hit.length > 0
      ? [
          `Routes${prefix ? ` (all under /${prefix.replace(/^\//, "")})` : ""}:`,
          ...hit.slice(0, 20).map((r) => `  ${routeLine(r)}`),
          ...(hit.length > 20 ? [`  and ${hit.length - 20} more`] : []),
        ]
      : ["Routes: none is called like it"]),
    ...[...LAYERS.map(([l]) => l), "Other"].flatMap((l) => {
      const own = core.filter((f) => layerOf(f) === l);
      return own.length > 0 ? [`${l}:`, ...own.map(line)] : [];
    }),
    ...(near.size > 0
      ? [
          "One step away:",
          ...[...near]
            .sort(
              (a, b) =>
                Number(layerOf(a[0]) === "Other") -
                Number(layerOf(b[0]) === "Other"),
            )
            .slice(0, 12)
            .map(([f, w]) => `  ${f} (${w})`),
          ...(near.size > 12 ? [`  and ${near.size - 12} more`] : []),
        ]
      : []),
    ...(tests.size > 0
      ? [
          "Tests:",
          ...[...tests]
            .slice(0, 12)
            .map(
              ([f, of]) =>
                `  ${f} (${of.length === 1 && /only$/.test(of[0]) ? of[0] : `imports ${[...new Set(of)].join(", ")}`})`,
            ),
        ]
      : ["Tests: none imports these files or is called like it"]),
    ...(uncovered.length > 0 && tests.size > 0
      ? [`No test imports: ${uncovered.slice(0, 8).join(", ")}`]
      : []),
    "Found by names and imports. Read the ones that matter with read_symbol; what is put together while it runs cannot be seen here.",
  ];
}

// ------------------------------------------------------------------ a package

export async function dependency(
  ide: IDE,
  index: ProjectIndex,
  name: string,
): Promise<string[]> {
  const users: { f: string; line: number; names: string }[] = [];
  let count = 0;
  for (const [f, list] of index.externals) {
    if (!list.some((s) => s === name || s.startsWith(`${name}/`))) continue;
    count++;
    if (users.length >= 40) continue;
    const text = strip(await read(ide, index, f), f);
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
      `(?:import\\s+([^"';]*?)\\s+from\\s*|import\\s*\\(?\\s*|require\\(\\s*|export\\s+([^"';]*?)\\s+from\\s*)["']${esc}(/[^"']*)?["']|^\\s*(?:from|import)\\s+${esc}\\b([^\\n]*)`,
      "gm",
    );
    const names = [...text.matchAll(re)].map((m) => ({
      at: m.index!,
      names: (m[1] ?? m[2] ?? m[4] ?? "")
        .replace(/[{}\n]/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
      sub: m[3] ?? "",
    }));
    users.push({
      f,
      line: names[0] ? lineOf(text, names[0].at) : 1,
      names: names
        .map((n) => n.names + (n.sub ? ` (${name}${n.sub})` : ""))
        .filter(Boolean)
        .join("; "),
    });
  }
  const version = await findInstalledVersion(ide, name, [
    "",
    ...new Set(
      index.manifests
        .map((m) => path.posix.dirname(m))
        .filter((d) => d !== "."),
    ),
  ]).catch(() => undefined);
  const imported = new Map<string, number>();
  for (const u of users)
    for (const n of u.names
      .replace(/\([^)]*\)/g, "")
      .split(/[,;]/)
      .map((x) => x.replace(/\btype\b|\bimport\b|\bas\b.*$/g, "").trim())
      .filter(Boolean))
      imported.set(n, (imported.get(n) ?? 0) + 1);
  const [prod, test] = [
    users.filter((u) => !isForTests(u.f)),
    users.filter((u) => isForTests(u.f)),
  ];
  return [
    version
      ? `${name} ${version.version} ${version.exact ? "is installed" : "is asked for; the exact one was not found"} (${version.source})`
      : `${name}: which version is installed was not found`,
    count === 0
      ? "No source file imports it. It can be used by a tool, by configuration, or only by its types."
      : `Imported by ${count} files${test.length > 0 ? `, ${test.length} of them tests` : ""}.`,
    ...(imported.size > 0
      ? [
          `What is taken from it: ${[...imported]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 25)
            .map(([n, c]) => `${n}${c > 1 ? ` (${c})` : ""}`)
            .join(", ")}`,
        ]
      : []),
    ...prod
      .slice(0, 20)
      .map(
        (u) =>
          `  ${u.f}:${u.line}${u.names ? ` ${u.names.slice(0, 120)}` : ""}`,
      ),
    ...(count > 20 ? [`  and ${count - Math.min(20, prod.length)} more`] : []),
  ];
}

// ------------------------------------------------------------------ without a test

export function untested(index: ProjectIndex, search: string): string[] {
  const tests = index.sourceFiles.filter((f) => isForTests(f));
  if (tests.length === 0) return ["There are no test files in this project."];
  const direct = new Set<string>();
  const indirect = new Set<string>();
  const step = (from: string[], into: Set<string>) =>
    from
      .flatMap((f) =>
        [...(index.importsOf.get(f) ?? []), ...(index.behind.get(f) ?? [])].map(
          (e) => e.to,
        ),
      )
      .filter((t) => !into.has(t) && !!into.add(t));
  let next = step(tests, direct);
  for (let i = 0; i < 4 && next.length > 0; i++) next = step(next, indirect);
  const names = new Set(
    tests.map((t) =>
      path.posix
        .basename(t)
        .replace(/^test_|[._-](test|spec|e2e-spec)(?=\.)/gi, "")
        .replace(/\.\w+$/, "")
        .toLowerCase(),
    ),
  );
  const plain =
    /\.(d|module|config|dto|entity|types?|interface|constants?|enum)\.\w+$|(^|\/)(index|main|types|constants)\.\w+$|\.config\.\w+$|(^|\/)migrations?\//i;
  const open = index.sourceFiles
    .filter(
      (f) =>
        !isForTests(f) &&
        !direct.has(f) &&
        !plain.test(f) &&
        (!search || f.toLowerCase().includes(search.toLowerCase())),
    )
    .filter((f) => (index.facts.get(f)?.declared.length ?? 0) > 0)
    .map((f) => ({
      f,
      by:
        (index.importedBy.get(f)?.length ?? 0) +
        (index.behindBy.get(f)?.length ?? 0),
      size: index.facts.get(f)!.size,
      named: names.has(
        path.posix
          .basename(f)
          .replace(/\.\w+$/, "")
          .toLowerCase(),
      ),
    }))
    .filter((x) => !x.named)
    .sort((a, b) => b.by - a.by || b.size - a.size);
  const all = index.sourceFiles.filter(
    (f) =>
      !isForTests(f) &&
      !plain.test(f) &&
      (!search || f.toLowerCase().includes(search.toLowerCase())),
  ).length;
  return [
    `${tests.length} test files. ${open.length} of ${all} source files are imported by no test and have none of their name; files that only declare types or configuration are left out.`,
    ...open
      .slice(0, 30)
      .map(
        (x) =>
          `  ${x.f}: used by ${x.by} files${indirect.has(x.f) ? "; a test reaches it through another file" : "; no test reaches it by imports"}`,
      ),
    ...(open.length > 30
      ? [`  and ${open.length - 30} more; narrow it with name (a folder)`]
      : []),
    "This is about imports, not about lines that ran: a coverage report of the test runner says that.",
  ];
}

export async function routesText(
  ide: IDE,
  index: ProjectIndex,
  search: string,
): Promise<string[]> {
  const { routes, prefix } = await projectRoutes(ide, index);
  const list = search
    ? routes.filter((r) =>
        `${r.method} ${r.path} ${r.handler ?? ""} ${r.file}`
          .toLowerCase()
          .includes(search.toLowerCase()),
      )
    : routes;
  if (routes.length === 0)
    return [
      "No route was found. Known are NestJS, Express, Fastify, Next.js, FastAPI, Flask, Django, Spring, ASP.NET, Laravel, Rails and Go.",
    ];
  return [
    `${routes.length} routes (${[...new Set(routes.map((r) => r.framework))].join(", ")})${prefix ? `, all under /${prefix.replace(/^\//, "")}` : ""}${search ? `, ${list.length} fit "${search}"` : ""}`,
    ...list
      .slice(0, 100)
      .map((r) => `  ${routeLine(r)}${r.body ? `, body ${r.body}` : ""}`),
    ...(list.length > 100
      ? [`  and ${list.length - 100} more; narrow it with name`]
      : []),
  ];
}

export const localDir = (index: ProjectIndex) =>
  /^file:/i.test(index.rootUri) ? fileURLToPath(index.rootUri) : undefined;
