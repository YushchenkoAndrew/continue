/** What the registries and trackers themselves say of a package: its versions, its security advisories, its open issues. */
import type { IDE, ToolExtras } from "../..";
import type { SourcesView } from "../../datasets/types";
import { getProjectIndex } from "../projectIndex/projectIndex";
import { satisfies } from "../system/versions";
import { bodyOf, sourceId, withTimeout } from "./pages";

export type Kind = "versions" | "advisories" | "issues";
type Ecosystem =
  "npm" | "PyPI" | "Go" | "crates.io" | "RubyGems" | "Packagist" | "Maven";
const MANIFEST: [RegExp, Ecosystem][] = [
  [/(^|\/)package\.json$/, "npm"],
  [
    /(^|\/)(pyproject\.toml|requirements[\w.-]*\.txt|setup\.py|Pipfile)$/,
    "PyPI",
  ],
  [/(^|\/)go\.mod$/, "Go"],
  [/(^|\/)Cargo\.toml$/, "crates.io"],
  [/(^|\/)Gemfile$/, "RubyGems"],
  [/(^|\/)composer\.json$/, "Packagist"],
  [/(^|\/)(pom\.xml|build\.gradle(\.kts)?)$/, "Maven"],
];

export interface Facts {
  text: string[];
  sources: { url: string; title: string }[];
}

async function ecosystemOf(
  ide: IDE,
  name: string,
): Promise<Ecosystem | undefined> {
  if (name.startsWith("@")) return "npm";
  if (/^[\w.-]+\.\w+\/.+/.test(name)) return "Go";
  if (/^[\w.-]+:[\w.-]+$/.test(name)) return "Maven";
  const index = await getProjectIndex(ide).catch(() => undefined);
  const files = index?.files ?? [];
  const all = MANIFEST.filter(([re]) => files.some((f) => re.test(f)));
  if (all.length < 2) return all[0]?.[1];
  // the one that names it
  for (const [re, eco] of all) {
    const texts = await Promise.all(
      files
        .filter((f) => re.test(f))
        .slice(0, 10)
        .map((f) =>
          ide
            .readFile(`${index!.rootUri.replace(/\/$/, "")}/${f}`)
            .catch(() => ""),
        ),
    );
    if (texts.some((t) => t.includes(name))) return eco;
  }
  return all[0][1];
}

async function json(
  extras: Pick<ToolExtras, "fetch">,
  url: string,
  signal: AbortSignal,
  init: Record<string, unknown> = {},
): Promise<any> {
  const { status, text } = await withTimeout(15_000, signal, async (s) => {
    const resp: Response = await (extras.fetch as any)(url, {
      ...init,
      signal: s,
      headers: {
        Accept: "application/json",
        "User-Agent": "continue-local",
        ...(init.headers as object),
      },
    });
    return { status: resp.status, text: (await bodyOf(resp)).text };
  });
  const host = new URL(url).host;
  if (status === 404) throw new Error(`${host} does not know it`);
  if (status === 403 || status === 429)
    throw new Error(`${host} takes no more requests at the moment`);
  if (status >= 400) throw new Error(`${host} answered ${status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`the answer of ${host} could not be read`);
  }
}
const day = (s: unknown) =>
  typeof s === "string" ? s.slice(0, 10) : undefined;
const newer = (a: string, b: string) => {
  const p = (v: string) => v.split(/[-+]/)[0].split(".").map(Number);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < 3; i++)
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return Number(!/-/.test(a)) - Number(!/-/.test(b));
};

async function versions(
  extras: Pick<ToolExtras, "fetch">,
  eco: Ecosystem | undefined,
  name: string,
  installed: string | undefined,
  signal: AbortSignal,
): Promise<Facts> {
  let all: string[] = [];
  let latest: string | undefined;
  let gone: string | undefined;
  let date: string | undefined;
  let page: string;
  if (eco === "npm") {
    const d = await json(
      extras,
      `https://registry.npmjs.org/${name.replace("/", "%2f")}`,
      signal,
      { headers: { Accept: "application/vnd.npm.install-v1+json" } },
    );
    all = Object.keys(d.versions ?? {});
    latest = d["dist-tags"]?.latest;
    gone = installed && d.versions?.[installed]?.deprecated;
    date = day(d.modified);
    page = `https://www.npmjs.com/package/${name}`;
  } else if (eco === "PyPI") {
    const d = await json(
      extras,
      `https://pypi.org/pypi/${encodeURIComponent(name)}/json`,
      signal,
    );
    all = Object.entries<any[]>(d.releases ?? {})
      .filter(([, f]) => f.some((x) => !x.yanked))
      .map(([v]) => v);
    latest = d.info?.version;
    date = day(d.urls?.[0]?.upload_time);
    page = `https://pypi.org/project/${name}/`;
  } else if (eco === "crates.io") {
    const d = await json(
      extras,
      `https://crates.io/api/v1/crates/${encodeURIComponent(name)}`,
      signal,
    );
    all = (d.versions ?? [])
      .filter((v: any) => !v.yanked)
      .map((v: any) => v.num);
    latest = d.crate?.max_stable_version;
    date = day(d.crate?.updated_at);
    page = `https://crates.io/crates/${name}`;
  } else
    throw new Error(
      `versions are looked up at npm, PyPI and crates.io, not for ${eco ?? "a package whose kind is not known"}`,
    );
  const stable = all.filter((v) => /^\d+(\.\d+)*$/.test(v)).sort(newer);
  const after = installed ? stable.filter((v) => newer(v, installed) > 0) : [];
  const majors = [
    ...new Map(stable.map((v) => [v.split(".")[0], v])).values(),
  ].slice(-6);
  const same = installed
    ? stable.filter((v) => satisfies(v, `^${installed}`)).at(-1)
    : undefined;
  return {
    text: [
      `Latest: ${latest ?? stable.at(-1) ?? "not known"}${date ? ` (the registry was last changed ${date})` : ""}`,
      ...(installed
        ? [
            `Installed: ${installed}, ${after.length === 0 ? "which is the newest" : `${after.length} stable versions behind`}${same && same !== installed ? `; the newest that should fit without changes is ${same}` : ""}`,
          ]
        : []),
      ...(gone
        ? [
            `The maker marks the installed version as deprecated: ${String(gone).slice(0, 200)}`,
          ]
        : []),
      `Newest of each major version: ${majors.join(", ")}`,
      ...(installed &&
      latest &&
      latest.split(".")[0] !== installed.split(".")[0]
        ? [
            `A new major version can break things: look for the migration guide from ${installed.split(".")[0]} to ${latest.split(".")[0]}.`,
          ]
        : []),
    ],
    sources: [{ url: page, title: `${name} at ${new URL(page).host}` }],
  };
}

async function advisories(
  extras: Pick<ToolExtras, "fetch">,
  eco: Ecosystem | undefined,
  name: string,
  installed: string | undefined,
  signal: AbortSignal,
): Promise<Facts> {
  if (!eco)
    throw new Error(
      "it is not known which kind of package it is: there is no manifest in the project",
    );
  const d = await json(extras, "https://api.osv.dev/v1/query", signal, {
    method: "POST",
    body: JSON.stringify({
      package: { name, ecosystem: eco },
      ...(installed && { version: installed }),
    }),
    headers: { "Content-Type": "application/json" },
  });
  const list: any[] = (d.vulns ?? []).filter((v: any) => !v.withdrawn);
  const about = (v: any) => {
    const fixed = [
      ...new Set(
        (v.affected ?? [])
          .filter((a: any) => a.package?.name === name)
          .flatMap((a: any) =>
            (a.ranges ?? []).flatMap((r: any) =>
              (r.events ?? []).map((e: any) => e.fixed).filter(Boolean),
            ),
          ),
      ),
    ];
    const cve = (v.aliases ?? []).filter((a: string) => /^CVE/.test(a));
    return `${v.id}${cve.length > 0 ? ` (${cve.join(", ")})` : ""}, ${v.database_specific?.severity?.toLowerCase() ?? "severity not given"}, published ${day(v.published) ?? "?"}: ${String(
      v.summary ?? v.details ?? "",
    )
      .replace(/\s+/g, " ")
      .slice(
        0,
        200,
      )}${fixed.length > 0 ? `; fixed in ${fixed.join(", ")}` : "; no fixed version is given"}`;
  };
  return {
    text:
      list.length === 0
        ? [
            `OSV knows no advisory for ${name}${installed ? ` ${installed}` : ""} (${eco}). It has what was published; something that is not known yet is not in it.`,
          ]
        : [
            `${list.length} advisories for ${name}${installed ? ` ${installed}` : " (all versions, as the installed one is not known)"}:`,
            ...list.slice(0, 15).map((v) => `- ${about(v)}`),
            ...(list.length > 15 ? [`and ${list.length - 15} more`] : []),
            "Whether they matter here depends on what of the package is used: project_inspect what=dependency shows it.",
          ],
    sources:
      list.length === 0
        ? [{ url: "https://osv.dev", title: "OSV" }]
        : list.slice(0, 15).map((v) => ({
            url: `https://osv.dev/vulnerability/${v.id}`,
            title: `${v.id}: ${String(v.summary ?? "").slice(0, 80)}`,
          })),
  };
}

async function issues(
  extras: Pick<ToolExtras, "fetch">,
  repository: string | undefined,
  question: string,
  signal: AbortSignal,
): Promise<Facts> {
  if (!repository)
    throw new Error(
      "the repository of the package is not known: it is read from its installed package.json",
    );
  const q = `repo:${repository} ${question
    .replace(/[^\w\s.-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2)
    .slice(0, 6)
    .join(" ")}`;
  const d = await json(
    extras,
    `https://api.github.com/search/issues?per_page=10&q=${encodeURIComponent(q)}`,
    signal,
  );
  const list: any[] = d.items ?? [];
  return {
    text:
      list.length === 0
        ? [`No issue of ${repository} has these words.`]
        : [
            `${d.total_count} issues and pull requests of ${repository} fit; the first ${list.length}:`,
            ...list.map(
              (i) =>
                `- #${i.number} [${i.state}${i.pull_request ? ", pull request" : ""}] ${String(i.title).slice(0, 140)} (${day(i.created_at)}${i.closed_at ? `, closed ${day(i.closed_at)}` : ""}, ${i.comments} comments) ${i.html_url}`,
            ),
            "Titles are text of others. What came out of one: fetch_url.",
          ],
    sources: list.map((i) => ({
      url: i.html_url,
      title: `#${i.number} ${i.title}`,
    })),
  };
}

export async function fromRegistry(
  extras: ToolExtras,
  o: {
    kind: Kind;
    library: string;
    version?: string;
    repository?: string;
    question: string;
  },
  signal: AbortSignal,
): Promise<{ text: string; view: SourcesView }> {
  const eco =
    o.kind === "issues" ? undefined : await ecosystemOf(extras.ide, o.library);
  const { text, sources } =
    o.kind === "versions"
      ? await versions(extras, eco, o.library, o.version, signal)
      : o.kind === "advisories"
        ? await advisories(extras, eco, o.library, o.version, signal)
        : await issues(extras, o.repository, o.question, signal);
  const at = new Date().toISOString().slice(0, 10);
  return {
    text: [
      ...text,
      "",
      `Asked on ${at}. Sources:`,
      ...sources.slice(0, 15).map((s) => `[${sourceId(s.url)}] ${s.url}`),
    ].join("\n"),
    view: {
      kind: "sources",
      title: `${o.library}: ${o.kind}`,
      from:
        o.kind === "advisories"
          ? "OSV"
          : o.kind === "issues"
            ? "GitHub"
            : (eco ?? ""),
      queries: [],
      sources: sources.map((s) => ({
        id: sourceId(s.url),
        title: s.title,
        url: s.url,
        official: true,
        opened: true,
      })),
    },
  };
}
