/**
 * A report: the findings are the words of the model; where the data is from, how it was worked out
 * and what is wrong with it is written here, from what was really read and run.
 */
import { many } from "./show";
import { chartOf, chartTable } from "./chart";
import { DatasetStore } from "./store";
import { DataError, Dataset, ReportView } from "./types";

export interface ReportArgs {
  title?: string;
  question: string;
  findings: string[];
  assumptions?: string[];
  limitations?: string[];
  datasets?: string[];
  charts?: string[];
}

const KEPT = 20;
const reports = new Map<string, ReportView>();
let last = 0;
export const reportOf = (id: string) => reports.get(id);

/** A dataset with everything it was made from, the sources first. */
function lineage(names: string[]): Dataset[] {
  const store = DatasetStore.getInstance();
  const out = new Map<string, Dataset>();
  const add = (name: string, from?: string) => {
    if (out.has(name)) return;
    const d = store.get(name);
    if (!d) {
      if (from) return;
      throw new DataError(
        `There is no dataset "${name}". There are: ${
          store
            .list()
            .map((s) => s.name)
            .join(", ") || "none"
        }.`,
      );
    }
    if (d.origin.kind === "derived")
      d.origin.from.forEach((n) => n !== name && add(n, name));
    out.set(name, d);
  };
  names.forEach((n) => add(n.toLowerCase()));
  return [...out.values()];
}

const sql = (s: string) => `\n\n\`\`\`sql\n${s.trim()}\n\`\`\``;

export function sourceLine(d: Dataset): string {
  const o = d.origin;
  const what =
    o.kind === "file"
      ? `the file \`${o.path}\` (${o.format})`
      : o.kind === "query"
        ? `a query of the connection ${o.connection}`
        : o.kind === "given"
          ? `values given with the call, from ${o.note}`
          : `worked out from ${o.from.join(", ") || "constants"}`;
  return `**${d.name}**: ${what}, ${many(d.rows)} rows, ${new Date(d.at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function makeReport(a: ReportArgs): ReportView {
  const clean = (l?: string[]) =>
    (l ?? []).map((s) => String(s).trim()).filter(Boolean);
  const findings = clean(a.findings);
  if (!a.question?.trim()) throw new DataError("question is missing.");
  if (findings.length === 0)
    throw new DataError("findings is empty: what came out?");
  const charts = (a.charts ?? []).map((id) => {
    const c = chartOf(id);
    if (!c)
      throw new DataError(
        `There is no chart "${id}". data_chart returns the id of each one.`,
      );
    return c;
  });
  const names = a.datasets?.length
    ? a.datasets
    : [
        ...new Set(
          charts
            .map((c) => c.from)
            .filter((n) => DatasetStore.getInstance().get(n)),
        ),
      ];
  if (names.length === 0)
    throw new DataError(
      `datasets is missing: which ones are the findings from? There are: ${
        DatasetStore.getInstance()
          .list()
          .map((s) => s.name)
          .join(", ") || "none; keep a result with save_as first"
      }.`,
    );
  const sets = lineage(names);
  const issues = sets.flatMap((d) => [
    ...(d.partial ? [`${d.name} is not complete: ${d.partial}.`] : []),
    ...d.issues.map((i) => `${d.name}: ${i}`),
    ...(d.origin.kind === "derived"
      ? []
      : d.columns
          .filter((c) => c.missing > 0 && c.missing < d.rows)
          .sort((x, y) => y.missing - x.missing)
          .slice(0, 5)
          .map(
            (c) =>
              `${d.name}.${c.name}: ${many(c.missing)} of ${many(d.rows)} values are missing.`,
          )),
  ]);
  const list = (title: string, l: string[]) =>
    l.length > 0 ? [`## ${title}`, l.map((s) => `- ${s}`).join("\n")] : [];
  const title = a.title?.trim() || a.question.trim();
  const markdown = [
    `# ${title}`,
    ...(a.title ? [`**Question:** ${a.question.trim()}`] : []),
    ...list("Findings", findings),
    ...(charts.length > 0
      ? [
          "## Charts",
          ...charts.map((c) =>
            [
              `### ${c.title}`,
              chartTable(c),
              ...(c.notes ?? []).map((n) => `_${n}_`),
            ].join("\n\n"),
          ),
        ]
      : []),
    ...list("Assumptions", clean(a.assumptions)),
    ...list("Data quality", issues),
    ...list("Limitations", clean(a.limitations)),
    "## Sources and how to repeat it",
    sets.map((d) => `- ${sourceLine(d)}`).join("\n"),
    ...sets.flatMap((d) =>
      d.origin.kind === "file" || d.origin.kind === "given"
        ? []
        : [
            `${d.name}${d.origin.kind === "query" ? ` (on ${d.origin.connection})` : ""}:${sql(d.origin.sql)}${d.origin.kind === "query" && d.origin.values ? `\n\nwith the values ${d.origin.values}` : ""}`,
          ],
    ),
  ].join("\n\n");
  const view: ReportView = {
    kind: "report",
    id: `report-${++last}`,
    title,
    from: sets.map((s) => s.name).join(", "),
    markdown,
    charts,
  };
  reports.set(view.id, view);
  for (const id of reports.keys()) {
    if (reports.size <= KEPT) break;
    reports.delete(id);
  }
  return view;
}
