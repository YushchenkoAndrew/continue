import type { ToolImpl } from ".";
import type { IDE, ToolExtras } from "../..";
import { GitUserError, isNoisyPath } from "../../git/gitCore";
import {
  ChangedPlace,
  Changes,
  collect,
  introduced,
  nameIn,
  trace,
} from "../../git/gitInsight";
import { loadTask, workspaceIdentity } from "../../util/taskStore";
import { countOf, hashWord, wordsIn } from "../projectIndex/facts";
import {
  getProjectIndex,
  ProjectIndex,
  toFileUri,
} from "../projectIndex/projectIndex";
import { isForTests } from "../project/routes";
import { cut } from "./database";

const EXPORTED =
  /^\s*(?:export\b|module\.exports|exports\.|public\s|def\s|func\s+(?:\([^)]*\)\s*)?[A-Z])/;
const SIGNS: [RegExp, string][] = [
  [/^\s*(?:<{7}|={7}$|>{7})/, "a conflict that is not resolved"],
  [
    /\b(?:describe|it|test)\.only\(|\bf(?:describe|it)\(/,
    "a test that keeps the others from running (only)",
  ],
  [
    /\b(?:describe|it|test)\.skip\(|\bx(?:describe|it)\(|@pytest\.mark\.skip|t\.Skip\(/,
    "a test that is skipped",
  ],
  [
    /^\s*(?:console\.(?:log|debug)\(|debugger\b|print\(|binding\.pry|dbg!\()/,
    "output for debugging",
  ],
  [
    /@ts-ignore|@ts-nocheck|eslint-disable|# type: ignore|# noqa/,
    "a check that is switched off",
  ],
  [
    /catch\s*(?:\([^)]*\))?\s*\{\s*\}|except[^:]*:\s*pass\b/,
    "an error that is swallowed",
  ],
];
const KINDS: [string, RegExp][] = [
  ["Migrations and schema", /(^|\/)migrations?\/|\.(sql|prisma)$/i],
  [
    "Dependencies",
    /(^|\/)(package\.json|go\.mod|Cargo\.toml|requirements[\w.-]*\.txt|pyproject\.toml|pom\.xml|composer\.json|Gemfile)$/,
  ],
  ["Generated and lock files", /./],
  [
    "Configuration",
    /\.(ya?ml|toml|ini|json|env[\w.]*)$|(^|\/)(Dockerfile|\.[\w-]+rc)|\.config\.\w+$/i,
  ],
  ["Documentation", /\.(md|rst|txt|adoc)$/i],
];
const kindOf = (f: string) =>
  isForTests(f)
    ? "Tests"
    : (KINDS.find(([k, re]) =>
        k === "Generated and lock files" ? isNoisyPath(f) : re.test(f),
      )?.[0] ?? "Source");

export async function explainChanges(
  ide: IDE,
  index: ProjectIndex | undefined,
  c: Changes,
  only?: { files: string[]; request: string },
): Promise<string[]> {
  const rel = (f: string) => f;
  const files = only
    ? c.files.filter((f) =>
        only.files.some(
          (x) =>
            x === f.file ||
            x.endsWith(`/${f.file}`) ||
            f.file.endsWith(`/${x}`),
        ),
      )
    : c.files;
  const fresh = only
    ? c.untracked.filter((f) =>
        only.files.some(
          (x) => x === f || x.endsWith(`/${f}`) || f.endsWith(`/${x}`),
        ),
      )
    : c.untracked;
  if (files.length + fresh.length === 0)
    return [
      `${c.label}: no changes${only ? " of this task" : ""}.${only && c.files.length > 0 ? ` ${c.files.length} other files are changed.` : ""}`,
    ];
  const by = new Map<string, string[]>();
  const put = (k: string, l: string) => by.set(k, [...(by.get(k) ?? []), l]);
  const names = (f: ChangedPlace) => {
    const added = f.plus
      .map((l) => nameIn(l.text))
      .filter((n): n is string => !!n);
    const removed = f.minus
      .map((l) => nameIn(l.text))
      .filter((n): n is string => !!n);
    const [a, r] = [new Set(added), new Set(removed)];
    return {
      new: [...a].filter((n) => !r.has(n)),
      gone: [...r].filter((n) => !a.has(n)),
      changed: [
        ...new Set([...[...a].filter((n) => r.has(n)), ...f.places]),
      ].filter((n) => !(a.has(n) && !r.has(n)) && !(r.has(n) && !a.has(n))),
    };
  };
  const list = (l: string[], n = 8) =>
    `${l.slice(0, n).join(", ")}${l.length > n ? ` and ${l.length - n} more` : ""}`;
  for (const f of files) {
    const n = names(f);
    const what = isNoisyPath(f.file)
      ? []
      : [
          n.new.length > 0 && `new: ${list(n.new)}`,
          n.changed.length > 0 && `changed in: ${list(n.changed)}`,
          n.gone.length > 0 && `gone: ${list(n.gone)}`,
        ].filter(Boolean);
    put(
      kindOf(f.file),
      `  ${f.status} ${rel(f.file)} +${f.added} -${f.removed}${what.length > 0 ? `; ${what.join("; ")}` : ""}`,
    );
  }
  for (const f of fresh) put(kindOf(f), `  new, not added to Git yet: ${f}`);

  // ---- signs, each with the place that it was seen in
  const signs: string[] = [];
  for (const f of files) {
    if (isNoisyPath(f.file)) continue;
    for (const [re, what] of SIGNS) {
      if (
        /^output/.test(what) &&
        (isForTests(f.file) || /(^|\/)(scripts?|bin|cli)\//.test(f.file))
      )
        continue;
      const hit = f.plus.find((l) => re.test(l.text));
      if (hit) signs.push(`${f.file}:${hit.line} adds ${what}`);
    }
    const gone = names(f).gone.filter((n) =>
      f.minus.some((l) => nameIn(l.text) === n && EXPORTED.test(l.text)),
    );
    if (index && gone.length > 0) {
      const p =
        index.files.find(
          (x) =>
            x === f.file ||
            f.file.endsWith(`/${x}`) ||
            x.endsWith(`/${f.file}`),
        ) ?? f.file;
      for (const n of gone.slice(0, 5)) {
        const words = wordsIn(n).map(hashWord);
        const near = [
          ...(index.importedBy.get(p) ?? []),
          ...(index.behindBy.get(p) ?? []),
        ]
          .map((e) => e.from)
          .filter((x) =>
            words.every(
              (w) =>
                countOf(index.facts.get(x)?.words ?? new Uint32Array(), w) > 0,
            ),
          );
        const users: string[] = [];
        for (const x of [...new Set(near)].slice(0, 30))
          if (
            new RegExp(`\\b${n.replace(/\$/g, "\\$")}\\b`).test(
              await ide.readFile(toFileUri(index, x)).catch(() => ""),
            )
          )
            users.push(x);
        if (users.length > 0)
          signs.push(
            `${n} is gone from ${f.file}, and ${list(users, 4)} ${users.length === 1 ? "names" : "name"} it`,
          );
      }
    }
    // same name, other parameters
    for (const m of f.minus) {
      const n = nameIn(m.text);
      const now = n && f.plus.find((l) => nameIn(l.text) === n);
      const args = (t: string) =>
        /\(([^)]*)/.exec(t)?.[1].replace(/\s+/g, " ").trim();
      if (
        n &&
        now &&
        EXPORTED.test(m.text) &&
        args(m.text) !== undefined &&
        args(m.text) !== args(now.text)
      )
        signs.push(
          `${f.file}:${now.line} ${n} has other parameters: (${args(m.text)}) → (${args(now.text)})`,
        );
    }
  }
  const source = files.filter(
    (f) => kindOf(f.file) === "Source" && f.added + f.removed > 0,
  );
  const tests = [...files.map((f) => f.file), ...fresh].filter((f) =>
    isForTests(f),
  );
  if (source.length > 0 && tests.length === 0)
    signs.push("source files are changed, and no test is");
  const pkg = files.find(
    (f) =>
      /package\.json$/.test(f.file) &&
      f.plus.some((l) => /"[^"]+":\s*"[~^\d]/.test(l.text)),
  );
  if (pkg && !files.some((f) => /lock/.test(f.file)))
    signs.push(
      `${pkg.file} has other dependencies, and no lock file is changed`,
    );
  const [add, del] = [
    files.reduce((n, f) => n + f.added, 0),
    files.reduce((n, f) => n + f.removed, 0),
  ];
  return [
    `${only ? `Changes of the task "${only.request.slice(0, 80)}", ` : ""}${c.label}: ${files.length + fresh.length} files, +${add} -${del}${c.cut ? " (cut: too many changes)" : ""}`,
    ...["Source", "Tests", ...KINDS.map(([k]) => k)].flatMap((k) =>
      by.has(k)
        ? [
            `${k}:`,
            ...by.get(k)!.slice(0, 40),
            ...(by.get(k)!.length > 40
              ? [`  and ${by.get(k)!.length - 40} more`]
              : []),
          ]
        : [],
    ),
    ...(signs.length > 0
      ? [
          "Worth a look (seen in the change, not proven to be wrong):",
          ...[...new Set(signs)].slice(0, 20).map((s) => `  - ${s}`),
        ]
      : [
          "Nothing that usually goes wrong was seen in the change. That is no test of it.",
        ]),
    ...(only && c.files.length > files.length
      ? [
          `${c.files.length - files.length} other changed files are not of this task.`,
        ]
      : []),
    "The lines themselves: git_diff with path.",
  ];
}

async function ofTask(extras: ToolExtras) {
  const { id } = await workspaceIdentity(extras.ide);
  const ledger = extras.ledgerId ? loadTask(id, extras.ledgerId) : undefined;
  if (!ledger)
    throw new GitUserError(
      "Nothing is known of a task here. Leave out task to see all changes.",
    );
  return {
    request: ledger.request,
    files: [
      ...new Set(
        ledger.changes
          .filter((c) => c.state === "applied")
          .flatMap((c) => c.files),
      ),
    ].map((f) => decodeURIComponent(f.replace(/^file:\/\//, ""))),
  };
}

export const gitInspectImpl: ToolImpl = async (args, extras) => {
  const what = String(args.what ?? "changes");
  try {
    const text =
      what === "trace"
        ? await trace(extras.ide, args)
        : what === "introduced"
          ? await introduced(extras.ide, args)
          : (
              await explainChanges(
                extras.ide,
                await getProjectIndex(extras.ide).catch(() => undefined),
                await collect(extras.ide, args),
                args.task === true ? await ofTask(extras) : undefined,
              )
            ).join("\n");
    return [
      {
        name: `Git: ${what}`,
        description: "read-only Git data",
        content: cut(text, extras),
      },
    ];
  } catch (e) {
    if (e instanceof GitUserError) throw new Error(e.message);
    throw e;
  }
};
