/** The test runs of this window next to each other, and an error followed to the source it is from. */
import { isTestPath } from "../../util/testFile";
import type { IDE } from "../..";
import { countOf, hashWord, wordsIn } from "../projectIndex/facts";
import { ProjectIndex, toFileUri } from "../projectIndex/projectIndex";
import type { TestFailure, TestResult } from "./testResult";
import { countsLine } from "./testResult";

const KEPT = 30;
interface Kept {
  id: string;
  result: TestResult;
  /** Of the files the tests are in and of what they import, when it ran. */
  stamp: string;
}
let runs: Kept[] = [];
let last = 0;
export const forgetRuns = () => {
  runs = [];
  last = 0;
};
export const keptRuns = (): readonly Kept[] => runs;
export function keepRun(result: TestResult, stamp = ""): void {
  if (!["passed", "failed"].includes(result.status)) return;
  runs.push({ id: `R${++last}`, result, stamp });
  runs.splice(0, runs.length - KEPT);
}
export async function stampOf(
  ide: IDE,
  index: ProjectIndex | undefined,
  r: TestResult,
): Promise<string> {
  if (!index) return "";
  const own = r.files
    .map((f) =>
      index.files.find((x) => x === f.file || f.file.endsWith(`/${x}`)),
    )
    .filter((f): f is string => !!f);
  const all = new Set(own);
  let next = own;
  for (let i = 0; i < 3 && all.size < 400; i++) {
    next = next
      .flatMap((f) => (index.importsOf.get(f) ?? []).map((e) => e.to))
      .filter((f) => !all.has(f) && !!all.add(f));
  }
  const uris = [...all].sort().map((f) => toFileUri(index, f));
  const s = await ide.getFileStats(uris).catch(() => ({}) as any);
  return uris.map((u) => s[u]?.lastModified ?? 0).join(",");
}

const nameOf = (f: TestFailure) =>
  [f.file ?? "?", ...f.suites, f.name ?? "(the file itself)"].join(" › ");
/** All tests of a run with what became of them. */
function outcomes(r: TestResult): Map<string, "passed" | "failed" | "skipped"> {
  const out = new Map<string, "passed" | "failed" | "skipped">();
  for (const f of r.files)
    for (const t of f.tests) out.set(`${f.file} › ${t.name}`, t.status);
  return out;
}
const when = (r: TestResult) =>
  new Date(r.startedAt).toTimeString().slice(0, 8);
const head = (k: Kept) =>
  `${k.id} (${when(k.result)}, ${k.result.command.slice(0, 80)}): ${k.result.status}${countsLine(k.result.counts) ? `, ${countsLine(k.result.counts)}` : ""}`;

export function runList(): string[] {
  return runs.length === 0
    ? ["No test run is known in this window. run_tests keeps them."]
    : [`${runs.length} runs, newest last:`, ...runs.map((k) => `  ${head(k)}`)];
}

export function compareRuns(a?: string, b?: string): string[] {
  const find = (id: string) =>
    runs.find((k) => k.id.toLowerCase() === id.toLowerCase());
  const second = b ? find(b) : a ? runs.at(-1) : runs.at(-1);
  const first = a
    ? find(a)
    : second &&
      [...runs]
        .reverse()
        .find(
          (k) => k !== second && k.result.command === second.result.command,
        );
  if (!second || !first || first === second)
    return [
      "There are not two runs to compare: without names, the last run is compared with the one before it of the same command.",
      ...runList(),
    ];
  const [x, y] = [outcomes(first.result), outcomes(second.result)];
  const fails = (r: TestResult) =>
    new Map(r.failures.map((f) => [nameOf(f), f]));
  const [fx, fy] = [fails(first.result), fails(second.result)];
  const out: string[] = [`${head(first)}`, `${head(second)}`];
  const show = (title: string, l: string[]) =>
    l.length > 0 &&
    out.push(
      `${title} (${l.length}):`,
      ...l.slice(0, 25).map((t) => `  - ${t}`),
      ...(l.length > 25 ? [`  and ${l.length - 25} more`] : []),
    );
  const message = (f: TestFailure | undefined) =>
    f ? `: ${f.message.split("\n")[0].slice(0, 140)}` : "";
  if (x.size > 0 && y.size > 0) {
    const f = (n: string, m: Map<string, TestFailure>) =>
      [...m].find(
        ([k]) =>
          k.endsWith(n.split(" › ").at(-1)!) && k.startsWith(n.split(" › ")[0]),
      )?.[1];
    const pick = (
      want: (was: string | undefined, is: string | undefined) => boolean,
    ) =>
      [...new Set([...x.keys(), ...y.keys()])].filter((n) =>
        want(x.get(n), y.get(n)),
      );
    show(
      "Fail now and did not before",
      pick((w, i) => i === "failed" && w !== "failed").map(
        (n) => `${n}${message(f(n, fy))}`,
      ),
    );
    show(
      "Pass now and failed before",
      pick((w, i) => w === "failed" && i === "passed"),
    );
    show(
      "Fail in both",
      pick((w, i) => w === "failed" && i === "failed").map((n) => {
        const [m1, m2] = [
          f(n, fx)?.message.split("\n")[0],
          f(n, fy)?.message.split("\n")[0],
        ];
        return `${n}${m1 && m2 && m1 !== m2 ? `: another message now: ${m2.slice(0, 140)}` : ""}`;
      }),
    );
    show(
      "Did not run the second time",
      pick((w, i) => !!w && w !== "skipped" && (!i || i === "skipped")),
    );
  } else {
    // a runner that says only what failed
    show(
      "Fail now and did not before",
      [...fy].filter(([n]) => !fx.has(n)).map(([n, f]) => `${n}${message(f)}`),
    );
    show(
      "Failed before and not now",
      [...fx.keys()].filter((n) => !fy.has(n)),
    );
    show(
      "Fail in both",
      [...fy.keys()].filter((n) => fx.has(n)),
    );
    out.push(
      "The runner did not name the tests that passed, so what did not run cannot be told.",
    );
  }
  if (first.stamp && second.stamp)
    out.push(
      first.stamp === second.stamp
        ? "The tests and what they import were not changed in between: a different outcome comes from something else (time, order, data, another process)."
        : "Files of these tests were changed in between.",
    );
  return out;
}

export function flaky(): string[] {
  const seen = new Map<string, { k: Kept; is: string }[]>();
  for (const k of runs) {
    const all = outcomes(k.result);
    for (const [n, is] of all)
      if (is !== "skipped") seen.set(n, [...(seen.get(n) ?? []), { k, is }]);
  }
  const sure: string[] = [];
  const maybe: string[] = [];
  for (const [n, list] of seen) {
    const bad = list.filter((l) => l.is === "failed").length;
    if (bad === 0 || bad === list.length) continue;
    // the same files and another outcome
    const same = list.some((a) =>
      list.some((b) => a.is !== b.is && a.k.stamp && a.k.stamp === b.k.stamp),
    );
    (same ? sure : maybe).push(
      `${n}: failed in ${bad} of ${list.length} runs (${list.map((l) => `${l.k.id} ${l.is}`).join(", ")})`,
    );
  }
  return [
    `Looked at ${runs.length} runs of this window.`,
    ...(sure.length > 0
      ? [
          "Another outcome although nothing was changed in the tests and what they import: these are not reliable",
          ...sure.map((s) => `  - ${s}`),
        ]
      : ["No test had another outcome while its files stayed the same."]),
    ...(maybe.length > 0
      ? [
          "Another outcome, but files were changed in between, which can be the reason:",
          ...maybe.slice(0, 20).map((s) => `  - ${s}`),
        ]
      : []),
    ...(runs.length < 3
      ? [
          "That is little to go by: run the same tests several times to see more.",
        ]
      : []),
  ];
}

// ------------------------------------------------------------------ an error, followed

export interface Frame {
  file: string;
  line: number;
  name?: string;
}
/** Stacks of Node, Python, Java, Go, Rust, .NET, PHP and Ruby. */
export function frames(text: string): Frame[] {
  const out: Frame[] = [];
  for (const l of text.split("\n")) {
    const js =
      /^\s*at\s+(?:(?:async\s+)?(.+?)\s+\()?(?:file:\/\/)?((?:[A-Za-z]:)?[^\s()]+?):(\d+)(?::\d+)?\)?\s*$/.exec(
        l,
      );
    const py = /^\s*File "([^"]+)", line (\d+)(?:, in (.+))?/.exec(l);
    const java = /^\s*at\s+([\w.$<>]+)\((\w+\.(?:java|kt|scala)):(\d+)\)/.exec(
      l,
    );
    const go = /^\s+(\S+\.go):(\d+)/.exec(l);
    const net = /^\s*at\s+(.+?)\s+in\s+(.+?):line\s+(\d+)/.exec(l);
    const plain =
      /^\s*(?:❯\s+(?:(\S+)\s+)?|-->\s+|#\d+\s+)?((?:[\w.@-]+\/)*[\w.@-]+\.(?:[cm]?[jt]sx?|py|go|rs|rb|php|java|kt|cs)):(\d+)(?::\d+)?/.exec(
        l,
      );
    if (java)
      out.push({
        file: java[2],
        line: +java[3],
        name: java[1].split(".").slice(-2).join("."),
      });
    else if (net) out.push({ file: net[2], line: +net[3], name: net[1] });
    else if (js)
      out.push({ file: js[2], line: +js[3], ...(js[1] && { name: js[1] }) });
    else if (py)
      out.push({ file: py[1], line: +py[2], ...(py[3] && { name: py[3] }) });
    else if (go) out.push({ file: go[1], line: +go[2] });
    else if (plain)
      out.push({
        file: plain[2],
        line: +plain[3],
        ...(plain[1] && { name: plain[1] }),
      });
  }
  return out;
}
/** The file of the project that a path from a stack means; undefined for one of a library. */
export function own(index: ProjectIndex, f: string): string | undefined {
  if (
    /(^|\/)(node_modules|site-packages|dist-packages|vendor|\.venv|venv)\/|^node:|^<|^internal\//.test(
      f,
    )
  )
    return undefined;
  const p = decodeURIComponent(f.replace(/\\/g, "/").replace(/^\w+:\/\//, ""));
  if (index.sourceFiles.includes(p)) return p;
  const fit = index.sourceFiles.filter(
    (x) => p.endsWith(`/${x}`) || (!p.includes("/") && x.endsWith(`/${p}`)),
  );
  return fit.length === 1
    ? fit[0]
    : fit.sort((a, b) => b.length - a.length).find((x) => p.endsWith(`/${x}`));
}

const excerpt = (text: string, line: number, n = 2) => {
  const all = text.split("\n");
  return all.slice(Math.max(0, line - 1 - n), line + n).map((l, i) => {
    const at = Math.max(1, line - n) + i;
    return `    ${at === line ? ">" : " "} ${at}: ${l.slice(0, 160)}`;
  });
};

/** The words of a message that stand in the source: without numbers and what was put in. */
function fixedPart(message: string): string | undefined {
  const parts = message
    .replace(/^(?:\w*(?:Error|Exception)):\s*/, "")
    .split(/["'`][^"'`]*["'`]|\b\d+\b|\b[0-9a-f-]{12,}\b|[:<>{}[\]]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 10);
  return parts.sort((a, b) => b.length - a.length)[0]?.slice(0, 80);
}

export async function follow(
  ide: IDE,
  index: ProjectIndex,
  o: { message: string; stack: string; changed: string[] },
): Promise<string[]> {
  const out: string[] = [];
  const list = frames(o.stack || o.message).map((f) => ({
    ...f,
    own: own(index, f.file),
  }));
  const mine = list.filter((f) => f.own);
  const code = mine.filter((f) => !isTestPath(f.own!));
  const read = (f: string) => ide.readFile(toFileUri(index, f)).catch(() => "");
  const at = (f: (typeof mine)[number]) => {
    const d = [...(index.facts.get(f.own!)?.declared ?? [])]
      .filter((x) => x.line <= f.line)
      .at(-1);
    return `${f.own}:${f.line}${f.name ? ` in ${f.name}` : d ? ` in ${d.name}` : ""}`;
  };
  const top = code[0] ?? mine[0];
  if (top) {
    out.push(
      `Observed: it comes out at ${at(top)}`,
      ...excerpt(await read(top.own!), top.line),
    );
    const way = [...new Set(mine.map(at))].slice(0, 8);
    if (way.length > 1) out.push(`  The way there: ${way.join(" ← ")}`);
    if (list.length > mine.length)
      out.push(
        `  ${list.length - mine.length} places of libraries and the runner are left out.`,
      );
  } else if (list.length > 0)
    out.push(
      `The stack has ${list.length} places, and none of them is in a source file of this project.`,
    );
  else
    out.push(
      "There is no stack in it, so where it comes from is not observed.",
    );

  const fixed = fixedPart(o.message.split("\n")[0]);
  if (fixed) {
    const words = wordsIn(fixed).slice(0, 5).map(hashWord);
    const files = [...index.facts]
      .filter(
        ([, x]) =>
          words.length > 0 && words.every((w) => countOf(x.words, w) > 0),
      )
      .map(([f]) => f);
    const said: string[] = [];
    for (const f of files.slice(0, 80)) {
      const lines = (await read(f)).split("\n");
      const n = lines.findIndex((l) => l.includes(fixed));
      if (n >= 0) said.push(`${f}:${n + 1}: ${lines[n].trim().slice(0, 140)}`);
    }
    const src = said.filter((s) => !isTestPath(s.split(":")[0]));
    if (src.length > 0)
      out.push(
        `The message is written in ${src.length === 1 ? "one place" : `${src.length} places`} of the source${src.length > 1 ? "; which one it was, only the stack says" : ""}:`,
        ...src.slice(0, 6).map((s) => `  ${s}`),
      );
    else if (!top)
      out.push(
        "The words of the message are not in the source: they are from a library, or put together.",
      );
  }
  const touched = [...new Set(mine.map((f) => f.own!))].filter((f) =>
    o.changed.some(
      (c) => c === f || c.endsWith(`/${f}`) || f.endsWith(`/${c}`),
    ),
  );
  if (touched.length > 0)
    out.push(
      `Likely: ${touched.join(", ")} ${touched.length === 1 ? "is" : "are"} on the way and changed since the last commit. That makes it the first place to look, not the proven cause.`,
    );
  return out;
}

export async function explainFailure(
  ide: IDE,
  index: ProjectIndex,
  r: TestResult,
  changed: string[],
  search: string,
): Promise<string[]> {
  const list = search
    ? r.failures.filter((f) =>
        nameOf(f).toLowerCase().includes(search.toLowerCase()),
      )
    : r.failures;
  if (r.failures.length === 0)
    return [
      `${r.command}: ${r.status}. No failure was read from what it printed${r.status === "failed" ? "; look at the end of its output" : ""}.`,
    ];
  if (list.length === 0)
    return [
      `No failure has "${search}" in its name. There are: ${r.failures.map(nameOf).slice(0, 10).join("; ")}`,
    ];
  const out: string[] = [`${r.command}: ${countsLine(r.counts) ?? r.status}`];
  // the same message in many tests is one thing that is wrong
  const by = new Map<string, TestFailure[]>();
  for (const f of list) {
    const k = f.message.split("\n")[0].replace(/\d+/g, "#").slice(0, 160);
    by.set(k, [...(by.get(k) ?? []), f]);
  }
  for (const [, group] of [...by].slice(0, 5)) {
    const f = group[0];
    out.push(
      "",
      `${nameOf(f)}${group.length > 1 ? ` and ${group.length - 1} more with the same message` : ""}`,
      ...f.message
        .split("\n")
        .slice(0, 10)
        .map((l) => `  ${l.slice(0, 200)}`),
    );
    out.push(
      ...(await follow(ide, index, {
        message: f.message,
        stack:
          f.stack ??
          (f.location ? `${f.location.file}:${f.location.line}` : ""),
        changed,
      })),
    );
  }
  if (by.size > 5)
    out.push(
      "",
      `${by.size - 5} other kinds of failure are left out; pick one with name.`,
    );
  out.push(
    "",
    "What is said to be observed is from the run. Why it happens has to be checked: read the place, form one hypothesis, and test it with a small change or a single test.",
  );
  return out;
}
