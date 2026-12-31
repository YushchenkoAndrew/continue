/** The projects the ranking is measured on, and the labelled questions about them. */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { diskIde } from "../../custom/testing";
import { writeMonorepo } from "./monorepo";

export interface Question {
  query: string;
  /** What has to be found. */
  files: string[];
  tests: string[];
  /** Weights were chosen by looking at `tune` only; `check` is what is reported. */
  part: "tune" | "check";
}
export interface Corpus {
  name: string;
  root: string;
  questions: Question[];
}

const REPO = path.join(__dirname, "../../../..");
const TEST =
  /[._-](test|spec|vitest)\.|(^|\/)test_|_test\.|(^|\/)(tests?|__tests__)\//;
/** Every other question, in the order they were written down. */
const split = (q: Omit<Question, "part">[]): Question[] =>
  q.map((x, i) => ({ ...x, part: i % 2 ? "check" : "tune" }));

/** Commit subjects with the files they changed: questions nobody wrote for this purpose. */
function commits(max = 60): Question[] {
  const log = execFileSync(
    "git",
    ["log", "--no-merges", "--format=%x00%s", "--name-only", "-n", "300"],
    { cwd: REPO, encoding: "utf8" },
  );
  const out: Omit<Question, "part">[] = [];
  for (const c of log.split("\0").slice(1)) {
    const [subject, ...names] = c.split("\n");
    const there = names.filter(
      (f) => /\.(ts|tsx)$/.test(f) && fs.existsSync(path.join(REPO, f)),
    );
    const files = there.filter((f) => !TEST.test(f));
    if (files.length < 1 || files.length > 12) continue;
    out.push({
      query: subject.replace(/^\w+(\([\w-]+\))?!?:\s*/, ""),
      files,
      tests: there.filter((f) => TEST.test(f)),
    });
  }
  return split(out.slice(0, max));
}

export function corpora(only?: string[]): Corpus[] {
  const labels = JSON.parse(
    fs.readFileSync(path.join(__dirname, "labels.json"), "utf8"),
  ) as Record<string, [string, string[]][]>;
  const of = (k: string) =>
    split(labels[k].map(([query, files]) => ({ query, files, tests: [] })));
  const mono = path.join(os.tmpdir(), "acme-monorepo");
  fs.rmSync(mono, { recursive: true, force: true });
  const wanted = (n: string) => !only || only.includes(n);
  const all: Corpus[] = [];
  if (wanted("continue"))
    all.push({ name: "continue", root: REPO, questions: of("continue") });
  if (wanted("commits"))
    all.push({ name: "commits", root: REPO, questions: commits() });
  if (wanted("python"))
    all.push({
      name: "python",
      root: process.env.PYTHON_LIB ?? "/usr/lib/python3.12",
      questions: of("python"),
    });
  if (wanted("go"))
    all.push({
      name: "go",
      root: process.env.GO_SRC ?? "/usr/local/go/src",
      questions: of("go"),
    });
  if (wanted("monorepo"))
    all.push({
      name: "monorepo",
      root: mono,
      questions: split(
        writeMonorepo(mono, Number(process.env.MONOREPO ?? 8000)),
      ),
    });
  return all.filter((c) => fs.existsSync(c.root));
}

/** The files as they are on the disk, with times, so that the index behaves as in an editor. */
export function ideFor(root: string): any {
  return {
    ...diskIde(root),
    getFileStats: async (uris: string[]) =>
      Object.fromEntries(
        uris.flatMap((u) => {
          try {
            const s = fs.statSync(new URL(u));
            return [[u, { lastModified: s.mtimeMs, size: s.size }]];
          } catch {
            return [];
          }
        }),
      ),
    listDir: async (u: string) => {
      try {
        return fs
          .readdirSync(new URL(u), { withFileTypes: true })
          .map((e) => [
            e.name,
            e.isSymbolicLink() ? 64 : e.isDirectory() ? 2 : 1,
          ]);
      } catch {
        return []; // gone while it was walked, or not to be read
      }
    },
    getIdeSettings: async () => ({}),
    getCurrentFile: async () => undefined,
    getBranch: async () => "main",
  };
}

export interface Score {
  n: number;
  r5: number;
  r10: number;
  p5: number;
  mrr: number;
  /** Share of the questions where the first file is right. */
  top1: number;
  test: number;
  asked: number;
}
export function score(
  results: { q: Question; files: string[]; tests: string[] }[],
): Score {
  const mean = (f: (r: (typeof results)[0]) => number) =>
    results.reduce((n, r) => n + f(r), 0) / Math.max(1, results.length);
  const hits = (r: (typeof results)[0], k: number) =>
    r.files.slice(0, k).filter((f) => r.q.files.includes(f)).length;
  const withTests = results.filter((r) => r.q.tests.length > 0);
  return {
    n: results.length,
    r5: mean((r) => hits(r, 5) / Math.min(5, r.q.files.length)),
    r10: mean((r) => hits(r, 10) / Math.min(10, r.q.files.length)),
    p5: mean((r) => hits(r, 5) / 5),
    mrr: mean((r) => {
      const at = r.files.slice(0, 10).findIndex((f) => r.q.files.includes(f));
      return at === -1 ? 0 : 1 / (at + 1);
    }),
    top1: mean((r) => (r.q.files.includes(r.files[0]) ? 1 : 0)),
    asked: withTests.length,
    test:
      withTests.filter((r) =>
        [...r.tests.slice(0, 5), ...r.files.slice(0, 5)].some((f) =>
          r.q.tests.includes(f),
        ),
      ).length / Math.max(1, withTests.length),
  };
}
export const row = (name: string, s: Score) =>
  `${name.padEnd(34)} n=${String(s.n).padStart(3)}  R@5 ${s.r5.toFixed(2)}  R@10 ${s.r10.toFixed(2)}  P@5 ${s.p5.toFixed(2)}  MRR ${s.mrr.toFixed(2)}  first ${s.top1.toFixed(2)}${s.asked ? `  test ${s.test.toFixed(2)}` : ""}`;
