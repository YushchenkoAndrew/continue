import { describe, expect, it } from "vitest";
import { taskTargets } from "./relevance";
import { viewOf } from "./resultView";
import { parseSearch, searchPage } from "./searchResults";
import { estimateTokens } from "./tokenEstimate";

const item = (content: string) => [{ name: "r", description: "", content }];
const o = { budget: 800, ref: "E4", byId: true };

/** 24 files with 8 matches each; one of them is what the task is about. */
const search = [
  '"output" in the workspace: 192 matches in 24 files.',
  ...Array.from({ length: 24 }, (_, f) => [
    `./src/${f === 17 ? "requests/request-details.dto" : `modules/module-${f}/module-${f}.service`}.ts`,
    ...Array.from({ length: 8 }, (_, i) => [
      `${i * 10 + 1}-  before ${i}`,
      `${i * 10 + 2}:  output_${f}_${i}: string;`,
      "--",
    ]).flat(),
  ]).flat(),
].join("\n");

describe("a search with many matches", () => {
  const targets = taskTargets("The output of the request details is wrong");

  it("comes as a page: total, the files that matter first, how to go on", () => {
    const v = viewOf("grep_search", item(search), {
      ...o,
      budget: 1200,
      targets,
    });
    const text = v.items[0].content;
    expect(v.status).toBe("partial");
    expect(v.tokens).toBeLessThan(800);
    expect(text).toContain("192 matches in 24 files");
    expect(text.split("\n")[1]).toBe(
      "./src/requests/request-details.dto.ts (8 matches)",
    );
    expect(text).toContain("2: output_17_0: string;");
    expect(text).toMatch(/Also in: .*module-\d+\.service\.ts \(8\)/);
    expect(text).toContain('get_task_state evidence="E4" part=2');
  });

  it("pages do not repeat each other and together are everything", () => {
    const data = parseSearch(search);
    const seen: string[] = [];
    let page = 1;
    for (;;) {
      const p = searchPage(data, 400, page, targets);
      let file = "";
      for (const l of p.text.split("\n")) {
        if (l.startsWith("./")) file = l.replace(/ \(.*/, "");
        else if (/^\d+: /.test(l)) seen.push(`${file} ${l}`);
      }
      if (page++ >= p.pages) break;
    }
    expect(seen).toHaveLength(192);
    expect(new Set(seen).size).toBe(192);
  });

  it("few matches come whole, with the lines around them", () => {
    const few = "2 matches\n./a.ts\n1-x\n2:output\n3-y\n--\n9:output";
    const v = viewOf("grep_search", item(few), o);
    expect(v.status).toBe("complete");
    expect(v.items[0].content).toContain(
      "1- x\n2: output\n3- y\n--\n9: output",
    );
  });
});

describe("the output of a command", () => {
  const lines = [
    "$ npm run build",
    ...Array.from({ length: 900 }, (_, i) =>
      i === 400
        ? "src/a.ts(12,3): error TS2322: Type 'string' is not assignable to type 'number'."
        : i === 401
          ? "  12   total: String(sum),"
          : i === 700
            ? "src/b.ts(3,1): error TS2304: Cannot find name 'foo'."
            : `[${i}/900] compiling module number ${i}`,
    ),
    "Found 2 errors in 2 files.",
    "Command failed with exit code 2",
  ];
  const v = viewOf("run_terminal_command", item(lines.join("\n")), o);
  const text = v.items[0].content;

  it("keeps what was run, the first error with what follows, the outcome and the end", () => {
    expect(v.tokens).toBeLessThan(o.budget);
    expect(text).toContain("$ npm run build");
    expect(text).toContain("error TS2322");
    expect(text).toContain("total: String(sum)");
    expect(text).toContain("error TS2304");
    expect(text).toContain("Found 2 errors");
    expect(text).toContain("exit code 2");
    expect(text).toMatch(/… \d+ lines left out …/);
    expect(text).toMatch(
      /\[E4: PARTIAL, about \d+ of \d+ tokens \(estimated\)/,
    );
  });

  it("the rest can be had by part or by text, from what was kept", () => {
    const find = viewOf("run_terminal_command", item(lines.join("\n")), {
      ...o,
      find: "module number 555",
    });
    expect(find.items[0].content).toContain("[555/900]");
    expect(find.items[0].content).toContain("[553/900]");
    expect(find.items[0].content).toContain('1 line with "module number 555"');
    const all: string[] = [];
    for (let part = 1; ; part++) {
      const p = viewOf("run_terminal_command", item(lines.join("\n")), {
        ...o,
        part,
      }).items[0].content;
      const body = p.split("\n");
      const [, at, of] = /part (\d+) of (\d+)/.exec(body.pop()!)!;
      expect(estimateTokens(p)).toBeLessThanOrEqual(o.budget);
      all.push(...body);
      if (at === of) break;
    }
    expect(all).toEqual(lines);
  });
});

describe("a large diff", () => {
  const patch = (f: string, n: number) =>
    [
      `--- ${f}`,
      "@@ -1,3 +1,3 @@",
      ...Array.from({ length: n }, (_, i) => `+${f} line ${i}`),
    ].join("\n");
  const text = [
    "repo: shop at /w/shop · HEAD 1234567890 (main)",
    "commit 1234567890abcdef",
    "subject: fix the output",
    "3 file(s) changed, +420 -0",
    "  M +200 -0 src/generated/schema.ts",
    "  M +20 -0 src/requests/output.ts",
    "  M +200 -0 src/other.ts",
    patch("src/generated/schema.ts", 200),
    patch("src/requests/output.ts", 20),
    patch("src/other.ts", 200),
  ].join("\n");

  it("keeps the commit, all files and the patch of the file the task is about", () => {
    const v = viewOf("git_show", item(text), {
      ...o,
      targets: taskTargets("the output of requests is wrong"),
    });
    const out = v.items[0].content;
    expect(v.tokens).toBeLessThan(o.budget * 1.1);
    expect(out).toContain("HEAD 1234567890");
    expect(out).toContain("+200 -0 src/other.ts");
    expect(out).toContain("+src/requests/output.ts line 19");
    expect(out).not.toContain("+src/other.ts line 199");
    expect(out).toMatch(/Patches left out: .*src\/other\.ts/);
  });
});

it("what fits stays as it is, marks next to the result are kept", () => {
  const items = [
    ...item("short"),
    { name: "note", description: "", hidden: true, content: "[a note]" },
  ];
  expect(viewOf("any_tool", items, o)).toMatchObject({
    items,
    status: "complete",
  });
  const long = [{ ...items[0], content: "word ".repeat(5000) }, items[1]];
  const v = viewOf("any_tool", long, o);
  expect(v.items[1]).toBe(long[1]);
  expect(v.items[0].content.length).toBeLessThan(2000);
});

it("without an id, as in Chat mode, it says to ask for less", () => {
  const text = Array.from({ length: 900 }, (_, i) => `line ${i}`).join("\n");
  const v = viewOf("ls", item(text), { budget: 500 });
  expect(v.items[0].content).toContain("Ask for less at once");
  expect(v.items[0].content).not.toContain("get_task_state");
});

it("colour codes do not count and are not in what was picked", () => {
  const red = (x: string) => `\u001b[1m\u001b[31m${x}\u001b[39m\u001b[22m`;
  const short = item(red("1 failed"));
  const whole = viewOf("run_terminal_command", short, o);
  expect(whole.items).toBe(short); // the chat shows them
  expect(whole.tokens).toBe(estimateTokens("1 failed"));
  const long = Array.from({ length: 400 }, (_, i) => red(`line ${i} of it`));
  const cut = viewOf("run_terminal_command", item(long.join("\n")), o);
  expect(cut.status).toBe("partial");
  expect(cut.items[0].content).not.toContain("\u001b");
});
