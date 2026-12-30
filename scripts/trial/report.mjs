import * as fs from "node:fs";

const EDITS =
  /^(multi_edit|replace_lines|insert_lines|apply_patch|create_new_file|edit_existing_file|single_find_and_replace|rename_symbol)$/;
const READS = /^(read_file|read_symbol|file_outline)$/;
const sum = (list, of) => list.reduce((n, x) => n + (of(x) ?? 0), 0);

/** The numbers of one run, from what the recorder wrote. */
export function analyse(file) {
  const lines = fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  // requests without tools are not steps of the agent (a title, a summary)
  const all = lines.filter((l) => l.kind === "chat");
  const steps = all.filter((l) => l.tools > 0);
  if (steps.length === 0) return { empty: true };
  const start = steps[0].at;
  const end = steps.at(-1).end;
  const withCalls = steps.filter((s) => s.asked.length > 0);
  const asked = withCalls.flatMap((s) =>
    s.asked.map((c) => ({ ...c, at: s.end })),
  );
  // calls that stand in the first request, before the model has said anything
  const look = steps[0].calls ?? [];
  const lookFiles = [...new Set(look.flatMap((c) => c.files))];
  const later = new Set(asked.flatMap((c) => c.files));
  const edit = asked.find((c) => EDITS.test(c.tool));
  const tests = new Map(
    steps.flatMap((s) => s.tests ?? []).map((t) => [t.id, t]),
  );
  const marks = asked.map((c) => c.mark);
  const last = [...tests.values()].at(-1);
  return {
    parallel: [...new Set(steps.map((s) => String(s.parallel)))].join("/"),
    propsAsked: lines.some((l) => l.kind === "props" && l.status === 200),
    requests: steps.length,
    otherRequests: all.length - steps.length,
    answersWithCalls: withCalls.length,
    calls: asked.length,
    answersWithSeveral: withCalls.filter((s) => s.asked.length > 1).length,
    mostCalls: Math.max(0, ...withCalls.map((s) => s.asked.length)),
    several: withCalls
      .filter((s) => s.asked.length > 1)
      .map((s) => s.asked.map((c) => c.tool).join(" + ")),
    wallMs: end - start,
    firstEditMs: edit && edit.at - start,
    modelMs: sum(steps, (s) => s.end - s.at),
    /** Tools, and you: accepting a call counts here, too. */
    betweenMs: sum(steps.slice(1), (s) =>
      Math.max(0, s.at - steps[steps.indexOf(s) - 1].end),
    ),
    firstTokenMs: steps.map((s) => s.firstToken).filter(Boolean),
    prompt: sum(steps, (s) => s.prompt),
    cached: sum(steps, (s) => s.cached),
    written: sum(steps, (s) => s.written),
    repeated: marks.length - new Set(marks).size,
    stopped: steps.filter((s) => s.stopped).length,
    failed: steps.filter((s) => s.status >= 400).length,
    firstLook: {
      calls: look.map(
        (c) => `${c.tool}${c.files.length ? ` ${c.files.join(" ")}` : ""}`,
      ),
      readAgain: lookFiles.filter((f) =>
        asked.some((c) => READS.test(c.tool) && c.files.includes(f)),
      ),
      edited: lookFiles.filter((f) =>
        asked.some((c) => EDITS.test(c.tool) && c.files.includes(f)),
      ),
      notNamedAgain: lookFiles.filter((f) => !later.has(f)),
    },
    tests: [...tests.values()].map(
      ({ outcome, counts }) => `${outcome}${counts ? `, ${counts}` : ""}`,
    ),
    outcome: last?.outcome ?? "not run",
  };
}

const s = (ms) => (ms === undefined ? "-" : `${Math.round(ms / 1000)} s`);
const k = (n) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));
const median = (list) => {
  const l = list.filter((x) => typeof x === "number").sort((a, b) => a - b);
  return l.length === 0
    ? undefined
    : l.length % 2
      ? l[(l.length - 1) / 2]
      : (l[l.length / 2 - 1] + l[l.length / 2]) / 2;
};

export function table(runs) {
  const rows = runs.map((r) =>
    r.empty
      ? [r.name, "no request came through"]
      : [
          r.name,
          r.parallel,
          r.requests,
          `${(r.calls / Math.max(1, r.answersWithCalls)).toFixed(1)} (most ${r.mostCalls})`,
          `${r.answersWithSeveral} of ${r.answersWithCalls}`,
          s(r.firstEditMs),
          s(r.wallMs),
          s(r.modelMs),
          s(median(r.firstTokenMs)),
          s(Math.max(0, ...r.firstTokenMs)),
          `${k(r.prompt)} / ${k(r.prompt - r.cached)}`,
          r.repeated,
          `${r.firstLook.calls.length} / ${r.firstLook.readAgain.length}`,
          r.outcome,
          r.changed?.length ?? "-",
        ],
  );
  const head = [
    "Run",
    "parallel_tool_calls sent",
    "Requests",
    "Calls per answer",
    "Answers with several",
    "First edit",
    "Whole run",
    "Model",
    "First token, median",
    "First token, longest",
    "Prompt tokens, all / processed",
    "Same call again",
    "First look: calls / files read again",
    "Last test run",
    "Files changed",
  ];
  const line = (cells) =>
    `| ${head.map((_, i) => cells[i] ?? "").join(" | ")} |`;
  const out = [line(head), line(head.map(() => "---")), ...rows.map(line)];
  const of = (v) => runs.filter((r) => r.variant === v && !r.empty);
  if (of("A").length && of("B").length) {
    out.push("", "Medians:", "");
    for (const v of ["A", "B"]) {
      const l = of(v);
      out.push(
        `- ${v === "A" ? "A, your setting" : "B, one call per answer"} (${l.length} runs): first edit ${s(median(l.map((r) => r.firstEditMs)))}, whole run ${s(median(l.map((r) => r.wallMs)))}, model ${s(median(l.map((r) => r.modelMs)))}, ${median(l.map((r) => r.requests))} requests`,
      );
    }
    if (Math.min(of("A").length, of("B").length) < 3)
      out.push(
        "",
        "Fewer than three runs of each: take it as a first impression, not as a result.",
      );
    if (!of("A").some((r) => r.answersWithSeveral > 0))
      out.push(
        "",
        "In no run of A did the model ask for several tools in one answer. A difference between A and B then has another cause.",
      );
  }
  return `${out.join("\n")}\n`;
}

// node report.mjs trial-results/*.jsonl
if (process.argv[1]?.endsWith("report.mjs"))
  console.log(
    table(
      process.argv.slice(2).map((f) => {
        const name = f.replace(/^.*\/|\.jsonl$/g, "");
        return { name, variant: name.split("-")[1], ...analyse(f) };
      }),
    ),
  );
