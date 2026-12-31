import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ChartView, DataView, TableView } from "core/datasets/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { ToolCallDiv } from "../../pages/gui/ToolCallDiv";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { renderWithProviders } from "../../util/test/render";
import { DataPanel } from "./DataPanel";

/** Of a window whose datasets are there, or are gone when an answer is missing. */
async function show(
  ui: JSX.Element,
  answers: Record<string, (d: any) => any> = {},
) {
  const messenger = new MockIdeMessenger();
  const sent: [string, any][] = [];
  const request = messenger.request.bind(messenger);
  messenger.request = (async (type: string, data: any) => {
    if (!/^data\/|^saveTextAs$/.test(type)) return request(type as any, data);
    sent.push([type, data]);
    return { status: "success", content: await answers[type]?.(data) };
  }) as any;
  messenger.post = ((type: any, data: any) => sent.push([type, data])) as any;
  let r: any;
  await act(async () => {
    r = await renderWithProviders(ui, {
      store: createMockStore(getEmptyRootState(), messenger) as any,
      mockIdeMessenger: messenger,
    });
  });
  vi.spyOn(navigator.clipboard, "writeText").mockImplementation(
    async (t) => void copied.push(t),
  );
  return { sent, ...r };
}
const did = (sent: [string, any][], type: string) =>
  sent.filter(([t]) => t === type).map(([, d]) => d);
const settle = () =>
  act(async () => void (await new Promise((r) => setTimeout(r, 20))));

const copied: string[] = [];
/** What an observer of the size tells the charts (the one of renderWithProviders). */
const resize = (width: number) =>
  (ResizeObserver as any).mock.calls.forEach(([told]: any) =>
    told([{ contentRect: { width } }]),
  );
beforeEach(() => {
  copied.length = 0;
});

const table = (o: Partial<TableView> = {}): TableView => ({
  kind: "table",
  title: "Sales",
  from: "shop",
  display: true,
  columns: [
    { name: "product" },
    { name: "revenue", numeric: true, format: "currency:EUR" },
    { name: "since", format: "month" },
  ],
  rows: [
    ["Lamp", 60, "2026-01"],
    ["Desk", 1300.5, "2026-03"],
    ["Chair", null, "2025-12"],
  ],
  shown: "3 rows",
  ...o,
});
const column = (i: number) =>
  [...document.querySelectorAll("tbody tr")].map(
    (r) => r.children[i].textContent,
  );
const head = (name: string) => screen.getByRole("button", { name });

describe("tables", () => {
  it("numbers and dates are written as asked for, at their side", async () => {
    await show(<DataPanel view={table({ note: "Per product." })} />);
    expect(screen.getByText("Per product.")).toBeInTheDocument();
    expect(column(1)).toEqual(["€60.00", "€1,300.50", "–"]);
    expect(column(2)).toEqual(["Jan 2026", "Mar 2026", "Dec 2025"]);
    expect(
      document.querySelector("tbody td:nth-child(2)")!.className,
    ).toContain("text-right");
    expect(screen.queryByLabelText("Next rows")).toBeNull();
  });
  it("is sorted by a click: the largest number first, words from A, and back; missing ones last", async () => {
    await show(<DataPanel view={table()} />);
    fireEvent.click(head("revenue"));
    expect(column(0)).toEqual(["Desk", "Lamp", "Chair"]);
    expect(document.querySelector("th:nth-child(2)")).toHaveAttribute(
      "aria-sort",
      "descending",
    );
    fireEvent.click(head("revenue"));
    expect(column(0)).toEqual(["Lamp", "Desk", "Chair"]);
    fireEvent.click(head("revenue"));
    expect(column(0)).toEqual(["Lamp", "Desk", "Chair"]);
    expect(document.querySelector("[aria-sort]")).toBeNull();
    fireEvent.click(head("product"));
    expect(column(0)).toEqual(["Chair", "Desk", "Lamp"]);
  });
  it("columns can be put away, but not all of them, and what is copied is what is seen", async () => {
    await show(<DataPanel view={table()} />);
    fireEvent.click(head("Columns"));
    fireEvent.click(screen.getByLabelText("since"));
    fireEvent.click(screen.getByLabelText("product"));
    expect(screen.getByText("Columns (1 of 3)")).toBeInTheDocument();
    expect(screen.getByLabelText("revenue")).toBeDisabled();
    fireEvent.click(screen.getByLabelText("product"));
    fireEvent.click(head("revenue"));
    for (const as of ["For a spreadsheet (TSV)", "CSV", "Markdown"]) {
      fireEvent.click(head("Copy"));
      fireEvent.click(head(as));
      await settle();
    }
    expect(copied).toEqual([
      "product\trevenue\nDesk\t1300.5\nLamp\t60\nChair\t\n",
      "product,revenue\nDesk,1300.5\nLamp,60\nChair,\n",
      "| product | revenue |\n| --- | --- |\n| Desk | 1300.5 |\n| Lamp | 60 |\n| Chair |  |",
    ]);
    expect(screen.getByRole("status")).toHaveTextContent("Copied 3 rows");
  });
  it("empty, NULL of a database, wide, links, and text that looks like markup", async () => {
    await show(<DataPanel view={table({ rows: [] })} />);
    expect(screen.getByText("No rows.")).toBeInTheDocument();
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `c${i}` }));
    const evil = `<img src=x onerror="alert(1)">`;
    const { sent } = await show(
      <DataPanel
        view={table({
          display: undefined,
          title: "wide",
          columns: many,
          rows: [
            many.map((_, i) =>
              i === 0
                ? null
                : i === 1
                  ? evil
                  : i === 2
                    ? "https://x.example/a"
                    : i,
            ),
          ],
        })}
      />,
    );
    expect(screen.getByText("NULL")).toBeInTheDocument();
    expect(document.querySelectorAll("thead th")).toHaveLength(40);
    expect(
      screen.getAllByRole("region", { name: "Rows" }).at(-1)!.className,
    ).toContain("overflow-auto");
    expect(screen.getByText(evil)).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
    fireEvent.click(screen.getByText("https://x.example/a"));
    expect(did(sent, "openUrl")).toEqual(["https://x.example/a"]);
  });

  const LARGE = 1000;
  const source = Array.from({ length: LARGE }, (_, i) => [
    `row ${i}`,
    (i * 7) % LARGE,
  ]);
  const large = table({
    title: "Large / one",
    columns: [
      { name: "Name", key: "name" },
      { name: "n", numeric: true },
    ],
    rows: source.slice(0, 200),
    data: { name: "big", key: "w:1", rows: LARGE },
    more: true,
    shown: "1,000 rows",
  });
  const store = (d: any) => {
    expect(d).toMatchObject({ name: "big", key: "w:1" });
    let rows = [...source];
    if (d.sort)
      rows.sort(
        (a, b) =>
          ((a[1] as number) - (b[1] as number)) * (d.sort.desc ? -1 : 1),
      );
    return rows.slice(d.offset, d.offset + d.limit);
  };
  it("pages: those that are here at once, the others from the dataset, sorted over all", async () => {
    const { sent } = await show(<DataPanel view={large} />, {
      "data/page": store,
    });
    expect(screen.getByText("1–10 of 1,000")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Next rows"));
    expect(column(0)[0]).toBe("row 10");
    expect(did(sent, "data/page")).toEqual([]);
    fireEvent.change(screen.getByLabelText("Rows per page"), {
      target: { value: "100" },
    });
    for (let i = 0; i < 2; i++)
      fireEvent.click(screen.getByLabelText("Next rows"));
    await waitFor(() => expect(column(0)[0]).toBe("row 200"));
    expect(did(sent, "data/page").at(-1)).toMatchObject({
      offset: 200,
      limit: 100,
      columns: ["name", "n"],
    });
    fireEvent.click(head("n"));
    await waitFor(() => expect(column(1)[0]).toBe("999"));
    expect(did(sent, "data/page").at(-1)).toMatchObject({
      offset: 0,
      sort: { column: "n", desc: true },
    });
    expect(document.querySelectorAll("tbody tr")).toHaveLength(100);
  });
  it("saves all rows into a file that the user chooses", async () => {
    const { sent } = await show(<DataPanel view={large} />, {
      "data/page": store,
      "data/text": (d) => `${d.names.join()}\nall\n`,
      saveTextAs: () => "/tmp/x.csv",
    });
    fireEvent.click(head("Save as CSV"));
    await settle();
    expect(did(sent, "saveTextAs")).toEqual([
      { name: "Large one.csv", text: "Name,n\nall\n" },
    ]);
    expect(screen.getByRole("status")).toHaveTextContent("Saved 1,000 rows");
    fireEvent.click(head("Open in editor"));
    await settle();
    expect(did(sent, "showVirtualFile")[0].content.split("\n")).toHaveLength(
      LARGE + 2,
    );
  });
  it("after a restart: what was saved with the chat, and it says that this is not all", async () => {
    const { sent } = await show(<DataPanel view={large} />, {
      saveTextAs: () => "/tmp/x.csv",
    });
    fireEvent.click(head("n"));
    await waitFor(() =>
      expect(
        screen.getByText(/Only the first 200 of 1,000 rows were saved/),
      ).toBeInTheDocument(),
    );
    expect(screen.getByText("1–10 of 200")).toBeInTheDocument();
    expect(screen.getByText(/Sorted among the 200 rows/)).toBeInTheDocument();
    expect(column(1)[0]).toBe(
      String(Math.max(...source.slice(0, 200).map((r) => r[1] as number))),
    );
    fireEvent.click(head("Save as CSV"));
    await settle();
    expect(did(sent, "saveTextAs")[0].text.trim().split("\n")).toHaveLength(
      201,
    );
    expect(screen.getByRole("status")).not.toHaveTextContent("1,000 rows");
  });
});

const chart = (o: Partial<ChartView>): ChartView => ({
  kind: "chart",
  id: "chart-1",
  type: "bar",
  title: "Visits",
  from: "visits",
  x: "month",
  y: "visits",
  labels: ["2026-01", "2026-02", "2026-03", "2026-04"],
  series: [
    { name: "web", values: [10, 20, null, 5] },
    { name: "mail", values: [5, null, 7, 5] },
  ],
  ...o,
});
const svg = () => document.querySelector("figure svg")!;

describe("charts", () => {
  it.each(["line", "area", "bar"] as const)(
    "%s: gaps stay gaps, axes have names",
    async (type) => {
      await show(<DataPanel view={chart({ type, note: "Both channels." })} />);
      expect(screen.getByText("Both channels.")).toBeInTheDocument();
      expect(
        screen.getByText("visits", { selector: "figure > div" }),
      ).toBeInTheDocument();
      expect(screen.getByText("month")).toBeInTheDocument();
      const d = [...svg().querySelectorAll("path")].map((p) =>
        p.getAttribute("d")!,
      );
      expect(d.join()).not.toMatch(/NaN|undefined|Infinity/);
      // web: one line of two points, and one point alone
      if (type === "line") {
        expect(d.filter((x) => x.includes("L"))).toHaveLength(2);
        expect(svg().querySelectorAll("circle")).toHaveLength(2);
      }
      if (type === "area")
        expect(d.filter((x) => x.endsWith("Z"))).toHaveLength(2);
      if (type === "bar") expect(d).toHaveLength(6);
    },
  );
  it("stacked: the axis reaches the sum, and the reading says it", async () => {
    for (const type of ["bar", "area"] as const) {
      const { unmount } = await show(
        <DataPanel view={chart({ type, stacked: true, format: "integer" })} />,
      );
      const ticks = [...svg().querySelectorAll("text")].map((t) =>
        Number(t.textContent),
      );
      expect(Math.max(...ticks.filter(Number.isFinite))).toBeGreaterThanOrEqual(
        20,
      );
      fireEvent.keyDown(svg(), { key: "ArrowRight" });
      expect(screen.getByTestId("chart-reading")).toHaveTextContent(
        "2026-01web10mail5all15",
      );
      unmount();
    }
    // names instead of an order: bars from left to right
    await show(
      <DataPanel
        view={chart({
          labels: ["a", "b", "c", "d"],
          stacked: true,
          format: "ms",
        })}
      />,
    );
    expect(screen.getByTitle("a, web: 10 ms")).toBeInTheDocument();
    expect(screen.getByText("15 ms")).toBeInTheDocument();
  });
  it("is read with the pointer or the arrow keys, in the format that was asked for", async () => {
    await show(
      <DataPanel
        view={chart({ type: "line", format: "currency:EUR", xFormat: "month" })}
      />,
    );
    const reading = screen.getByTestId("chart-reading");
    fireEvent.keyDown(svg(), { key: "ArrowLeft" });
    expect(reading).toHaveTextContent("Apr 2026web€5.00mail€5.00");
    fireEvent.keyDown(svg(), { key: "ArrowLeft" });
    expect(reading).toHaveTextContent("Mar 2026webmissingmail€7.00");
    fireEvent.blur(svg());
    expect(reading).toBeEmptyDOMElement();
    expect(svg().textContent).toContain("EUR");
  });
  it("follows the width of the panel", async () => {
    await show(<DataPanel view={chart({ type: "area" })} />);
    for (const w of [260, 900]) {
      act(() => resize(w));
      expect(svg()).toHaveAttribute("width", String(w));
      const xs = [...svg().querySelectorAll("path")]
        .flatMap((p) => p.getAttribute("d")!.match(/[ML](-?[\d.]+)/g)!)
        .map((x) => Number(x.slice(1)));
      expect(Math.max(...xs)).toBeLessThan(w);
      expect(Math.min(...xs)).toBeGreaterThan(0);
    }
  });
  it("takes its colors from the theme, not from the chart", async () => {
    await show(<DataPanel view={chart({ type: "line" })} />);
    const used = [...svg().querySelectorAll("path")].map((p) =>
      p.getAttribute("stroke"),
    );
    expect(used.every((c) => /^var\(--c\d\)$/.test(c!))).toBe(true);
  });
  it("draws as many points as a chart may have, once", async () => {
    const labels = Array.from({ length: 1500 }, (_, i) => String(i));
    const began = performance.now();
    await show(
      <DataPanel
        view={chart({
          type: "line",
          labels,
          series: [{ name: "a", values: labels.map((_, i) => i % 90) }],
        })}
      />,
    );
    const line = svg().querySelector("path");
    const before = performance.now();
    for (let i = 0; i < 50; i++)
      fireEvent.keyDown(svg(), { key: "ArrowRight" });
    // the same element with the same line: only the mark moves
    expect(svg().querySelector("path")).toBe(line);
    expect(performance.now() - before).toBeLessThan(2500);
    expect(before - began).toBeLessThan(3000);
  });
  it("as a table: the same numbers, with sorting and copying", async () => {
    await show(<DataPanel view={chart({ type: "line" })} />);
    fireEvent.click(screen.getByText("Show as table"));
    fireEvent.click(head("web"));
    expect(column(1)).toEqual(["20", "10", "5", "missing"]);
    fireEvent.click(screen.getByText("Show as chart"));
    expect(svg()).toBeInTheDocument();
  });
});

const call = (
  id: string,
  name: string,
  view: DataView | undefined,
  o = {},
): any => ({
  toolCallId: id,
  toolCall: { id, type: "function", function: { name, arguments: "{}" } },
  status: "done",
  parsedArgs: {},
  output: [{ name: "r", description: "", content: "text", view }],
  ...o,
});

describe("in the conversation", () => {
  it("several of different kinds in one answer, each at its call; rows of a query stay below theirs", async () => {
    await show(
      <ToolCallDiv
        historyIndex={0}
        toolCallStates={[
          call("a", "db_query", table({ display: undefined, title: "query" })),
          call("b", "data_chart", chart({ type: "line" })),
          call("c", "data_table", table()),
          call(
            "d",
            "data_chart",
            chart({
              type: "pie",
              series: [{ name: "x", values: [1, 2, 3, 4] }],
            }),
          ),
        ]}
      />,
    );
    expect(document.querySelectorAll("figure")).toHaveLength(2);
    expect(screen.getAllByRole("region", { name: "Rows" })).toHaveLength(1);
  });
  it("one that was stopped shows nothing", async () => {
    await show(
      <ToolCallDiv
        historyIndex={0}
        toolCallStates={[
          call("a", "data_chart", chart({}), { status: "canceled" }),
        ]}
      />,
    );
    expect(document.querySelector("figure")).toBeNull();
  });
  it("a damaged one says so in its place, and the others are not touched", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await show(
      <ToolCallDiv
        historyIndex={0}
        toolCallStates={[
          call(
            "a",
            "data_chart",
            chart({ series: [{ name: "a", values: ["1"] }] } as any),
          ),
          call("b", "data_chart", { kind: "chart" } as any),
          call("c", "research", {
            kind: "sources",
            title: "t",
            from: "f",
          } as any),
          call("d", "data_table", { ...table(), columns: "x" } as any),
          call("e", "data_chart", chart({ type: "line" })),
        ]}
      />,
    );
    expect(
      screen.getAllByText(/cannot be shown/).length,
    ).toBeGreaterThanOrEqual(3);
    expect(document.querySelectorAll("figure")).toHaveLength(1);
    quiet.mockRestore();
  });
});
