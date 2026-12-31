import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { DatabaseInfo } from "core/database/types";
import type { ChartView, DataView, TableView } from "core/datasets/types";
import { expect, it } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { DatabasesSection } from "../../pages/config/sections/DatabasesSection";
import { ToolCallDiv } from "../../pages/gui/ToolCallDiv";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { renderWithProviders } from "../../util/test/render";
import { describeActivity } from "../../util/toolSummary";
import { DataPanel } from "./DataPanel";
import { shownLabels, ticksOf } from "./scale";

type Answers = Record<string, (data: any) => any>;
async function show(ui: JSX.Element, answers: Answers = {}) {
  const messenger = new MockIdeMessenger();
  const sent: [string, any][] = [];
  const request = messenger.request.bind(messenger);
  messenger.request = (async (type: string, data: any) => {
    if (!(type in answers)) return request(type as any, data);
    sent.push([type, data]);
    try {
      return { status: "success", content: answers[type](data) };
    } catch (e) {
      return { status: "error", error: (e as Error).message };
    }
  }) as any;
  messenger.post = ((type: any, data: any) => sent.push([type, data])) as any;
  const state = getEmptyRootState();
  const store = createMockStore(state, messenger);
  await act(async () => {
    await renderWithProviders(ui, {
      store: store as any,
      mockIdeMessenger: messenger,
    });
  });
  return { sent };
}
const did = (sent: [string, any][], type: string) =>
  sent.filter(([t]) => t === type).map(([, d]) => d);

const table: TableView = {
  kind: "table",
  title: "shop: query",
  from: "shop",
  columns: [{ name: "name" }, { name: "n", numeric: true }],
  rows: Array.from({ length: 20 }, (_, i) => [i === 1 ? null : `row ${i}`, i]),
  shown: "rows 1-20, there are more",
  access: "read-only",
  ms: 12,
  sql: "SELECT name, n FROM t",
  notes: ["The values of password are not shown."],
};
const chart = (o: Partial<ChartView>): ChartView => ({
  kind: "chart",
  id: "chart-1",
  type: "bar",
  title: "Revenue",
  from: "sales",
  x: "product",
  y: "revenue",
  labels: ["Desk", "Lamp", "Chair"],
  series: [{ name: "revenue", values: [300, 60, null] }],
  ...o,
});

it("rows: a few at first, all when asked, with the SQL and what is missing", async () => {
  await show(<DataPanel view={table} />);
  expect(screen.getByText("read-only")).toBeInTheDocument();
  expect(screen.getByText("rows 1-20, there are more")).toBeInTheDocument();
  expect(screen.getByText("NULL")).toBeInTheDocument();
  expect(screen.queryByText("row 12")).toBeNull();
  fireEvent.click(screen.getByLabelText("Next rows"));
  expect(screen.getByText("row 12")).toBeInTheDocument();
  expect(screen.queryByText(/SELECT name/)).toBeNull();
  fireEvent.click(screen.getByText("Show the SQL"));
  expect(screen.getByText(/SELECT name/)).toBeInTheDocument();
  expect(screen.getByText(/password are not shown/)).toBeInTheDocument();
});

it.each<[string, ChartView, RegExp | null]>([
  ["bars with names", chart({}), /missing/],
  [
    "columns over time",
    chart({ labels: ["2026-01", "2026-02", "2026-03"] }),
    null,
  ],
  [
    "columns below zero, several series",
    chart({
      labels: ["1", "2"],
      series: [
        { name: "a", values: [-5, 3] },
        { name: "b", values: [2, null] },
      ],
    }),
    /^b$/,
  ],
  [
    "a line with a gap",
    chart({
      type: "line",
      labels: ["2026-01", "2026-02", "2026-03"],
      series: [{ name: "x", values: [1, null, 3] }],
    }),
    null,
  ],
  [
    "a histogram",
    chart({
      type: "histogram",
      labels: ["0 to 5", "5 to 10"],
      series: [{ name: "rows", values: [0, 4] }],
    }),
    null,
  ],
  [
    "a pie",
    chart({
      type: "pie",
      labels: ["web", "mail"],
      series: [{ name: "rows", values: [3, 1] }],
    }),
    /75\.0%/,
  ],
  [
    "a pie of one",
    chart({
      type: "pie",
      labels: ["web"],
      series: [{ name: "rows", values: [3] }],
    }),
    /100\.0%/,
  ],
  [
    "points",
    chart({
      type: "scatter",
      labels: undefined,
      series: [
        {
          name: "a",
          points: [
            [1, 2],
            [3, 4],
          ],
        },
      ],
    }),
    null,
  ],
  [
    "one point",
    chart({
      type: "scatter",
      labels: undefined,
      series: [{ name: "a", points: [[1, 2]] }],
    }),
    null,
  ],
  [
    "one value",
    chart({
      type: "line",
      labels: ["2026"],
      series: [{ name: "a", values: [0] }],
    }),
    null,
  ],
])(
  "%s: drawn without a broken number, and there as a table",
  async (_, view, text) => {
    await show(<DataPanel view={view} />);
    const figure = document.querySelector("figure")!;
    expect(figure.innerHTML).not.toMatch(/NaN|Infinity|undefined/);
    if (text)
      expect(within(figure).getAllByText(text).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByText("Show as table"));
    expect(document.querySelector("figure")).toBeNull();
    expect(document.querySelectorAll("tbody tr").length).toBe(
      view.labels?.length ?? view.series[0].points!.length,
    );
  },
);

it("axes: round numbers around the values, names that fit", () => {
  expect(ticksOf(0, 97)).toEqual([0, 50, 100]);
  expect(ticksOf(-3, 12)).toEqual([-5, 0, 5, 10, 15]);
  expect(ticksOf(0.001, 0.0042).at(-1)).toBeGreaterThanOrEqual(0.0042);
  expect(ticksOf(5, 5).length).toBeGreaterThan(1);
  expect(
    shownLabels(
      Array.from({ length: 100 }, () => "2026-01-01"),
      300,
    ).size,
  ).toBeLessThan(6);
});

const sources: DataView = {
  kind: "sources",
  title: "Pool size?",
  from: "DuckDuckGo",
  queries: ["pool size"],
  sources: [
    {
      id: "Sabcd",
      title: "Docs",
      url: "https://docs.example.com/pool",
      opened: true,
      official: true,
      date: "2026-03-02",
    },
    {
      id: "Sefgh",
      title: "Blog",
      url: "https://blog.example.com/",
      opened: false,
      error: "HTTP 503",
    },
  ],
};
const call = (
  name: string,
  view: DataView | undefined,
  o: object = {},
): any => ({
  toolCallId: "t",
  toolCall: { id: "t", type: "function", function: { name, arguments: "{}" } },
  status: "done",
  parsedArgs: { sql: "SELECT name, n FROM t" },
  output: [{ name: "r", description: "", content: "text", view }],
  ...o,
});

it("sources open in the browser, and say which were read", async () => {
  const { sent } = await show(<DataPanel view={sources} />);
  expect(screen.getByText("by the makers")).toBeInTheDocument();
  expect(screen.getByText("read")).toBeInTheDocument();
  expect(screen.getByText("HTTP 503")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Docs"));
  expect(did(sent, "openUrl")).toEqual(["https://docs.example.com/pool"]);
  expect(describeActivity(call("research", sources))).toMatchObject({
    label: "Researching",
    summary: "1 page read, 1 more found",
  });
});

it("in the chat a chart is seen at once, rows when the call is opened", async () => {
  await show(
    <ToolCallDiv toolCallStates={[call("db_query", table)]} historyIndex={0} />,
  );
  expect(screen.getByText("Querying")).toBeInTheDocument();
  expect(screen.getByText("rows 1-20, there are more")).toBeInTheDocument();
  expect(screen.queryByText("row 3")).toBeNull();
  fireEvent.click(screen.getByText("Querying"));
  expect(screen.getByText("row 3")).toBeInTheDocument();
  await show(
    <ToolCallDiv
      toolCallStates={[call("data_chart", chart({}))]}
      historyIndex={0}
    />,
  );
  expect(document.querySelector("figure")).not.toBeNull();
});

it("a report shows its words and draws its charts", async () => {
  await show(
    <DataPanel
      view={{
        kind: "report",
        id: "report-1",
        title: "Sales",
        from: "sales",
        charts: [chart({})],
        markdown:
          "# Sales\n\n## Findings\n\n- Desk leads.\n\n## Charts\n\n### Revenue\n\n| a |\n| --- |\n\n## Sources and how to repeat it\n\n- the file",
      }}
    />,
  );
  await waitFor(() =>
    expect(screen.getByText("Desk leads.")).toBeInTheDocument(),
  );
  expect(document.querySelectorAll("figure")).toHaveLength(1);
  // the table of the file is not there as well
  expect(screen.getAllByText("Revenue")).toHaveLength(1);
});

it("the card for a change of a database shows where, each statement, its values and what it warns of", async () => {
  const plan: any = {
    id: "p",
    fingerprint: "f",
    tool: "db_write",
    kind: "database",
    title: "Change data",
    approve: "Run it anyway",
    run: { by: "database" },
    shown: {
      database: {
        connection: "shop",
        server: "PostgreSQL 16, database shop, user app",
        address: "db.example.com:5432/shop",
        statements: [
          {
            sql: "UPDATE orders SET status = $1 WHERE id = $2",
            values: ["'paid'", "4"],
            what: "Update orders",
            rows: { n: 1, exact: true },
            warnings: [],
          },
          {
            sql: "DELETE FROM reviews",
            values: [],
            what: "Delete from reviews",
            rows: { n: 1200, exact: false },
            warnings: ["There is no WHERE: every row of reviews is deleted."],
          },
        ],
      },
      effects: [
        "All statements are one transaction: if anything fails, nothing is changed.",
      ],
      effectsKnown: true,
      notes: [],
    },
  };
  await show(
    <ToolCallDiv
      toolCallStates={[
        call("db_write", undefined, {
          status: "generated",
          output: undefined,
          processedArgs: { plan },
        }),
      ]}
      historyIndex={0}
    />,
  );
  const card = screen.getByTestId("approval-card");
  for (const t of [
    /db\.example\.com:5432\/shop/,
    /UPDATE orders SET status/,
    /'paid'/,
    /about 1200 rows \(estimate\)/,
    /every row of reviews is deleted/,
    /one transaction/,
  ])
    expect(within(card).getByText(t)).toBeInTheDocument();
  expect(
    within(card).getByRole("button", { name: "Run it anyway" }),
  ).toBeInTheDocument();
  expect(
    within(card).getByRole("button", { name: "Reject" }),
  ).toBeInTheDocument();
});

const LIMITS = {
  rows: 200,
  seconds: 30,
  saved: 200000,
  concurrent: 3,
  connections: 5,
};
const db = (o: Partial<DatabaseInfo>): DatabaseInfo => ({
  id: "a1",
  name: "shop",
  kind: "postgres",
  access: "read",
  host: "localhost",
  port: 5432,
  user: "app",
  status: "not-connected",
  active: false,
  hasPassword: true,
  ...o,
});

it("connections: add one, test it, and a password that is never shown", async () => {
  let list: DatabaseInfo[] = [];
  const { sent } = await show(<DatabasesSection />, {
    "db/list": () => ({ connections: list, limits: LIMITS }),
    "db/history": () => [],
    "db/test": ({ password }) => {
      if (password !== "s3cret-pw")
        throw new Error("The server refused the password of app.");
      return "PostgreSQL 16, database shop, user app";
    },
    "db/save": ({ profile }) => {
      list = [db({ ...profile, id: "a1" })];
      return list[0];
    },
  });
  await waitFor(() =>
    expect(screen.getByText("No connections yet.")).toBeInTheDocument(),
  );
  fireEvent.click(document.querySelector('[data-testid="databases"] button')!);
  const set = (name: string, value: string) =>
    fireEvent.change(screen.getByLabelText(name), { target: { value } });
  set("Name", "shop");
  set("Host", "localhost");
  set("User", "app");
  set("Password", "wrong");
  expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
  await act(async () => void fireEvent.click(screen.getByText("Test")));
  expect(screen.getByRole("alert")).toHaveTextContent("refused the password");
  set("Password", "s3cret-pw");
  await act(async () => void fireEvent.click(screen.getByText("Test")));
  expect(screen.getByRole("status")).toHaveTextContent(
    "It works: PostgreSQL 16",
  );
  await act(async () => void fireEvent.click(screen.getByText("Save")));
  expect(did(sent, "db/save")).toEqual([
    {
      profile: expect.objectContaining({
        name: "shop",
        kind: "postgres",
        access: "read",
        ssl: "verify",
      }),
      password: "s3cret-pw",
      here: true,
    },
  ]);
  await waitFor(() =>
    expect(screen.getByTestId("db-connection")).toBeInTheDocument(),
  );
  // nothing typed on edit: the stored one stays, and is not there to be read
  fireEvent.click(screen.getByText("Edit"));
  expect(screen.getByLabelText("Password")).toHaveValue("");
  expect(screen.getByLabelText("Password")).toHaveAttribute(
    "placeholder",
    "stored; type to replace",
  );
  await act(async () => void fireEvent.click(screen.getByText("Save")));
  expect(did(sent, "db/save")[1].password).toBeUndefined();
  expect(document.body.innerHTML).not.toContain("s3cret-pw");
});

it("a connected one: browse it, stop a query, disconnect; removing asks once more", async () => {
  const list = [
    db({
      status: "connected",
      active: true,
      server: "PostgreSQL 16",
      access: "write",
    }),
    db({ id: "b2", name: "old", status: "error", error: "connection refused" }),
  ];
  const { sent } = await show(<DatabasesSection />, {
    "db/list": () => ({ connections: list, limits: LIMITS }),
    "db/history": () => [
      {
        id: "Q2",
        connection: "shop",
        sql: "SELECT pg_sleep(100)",
        at: Date.now(),
        state: "running",
      },
      {
        id: "Q1",
        connection: "shop",
        sql: "UPDATE t SET a = 1",
        at: Date.now(),
        ms: 4,
        rows: 1,
        state: "done",
        write: true,
      },
    ],
    "db/tables": () => [
      {
        schema: "public",
        name: "orders",
        kind: "table",
        columns: 5,
        count: { n: 6, exact: false },
      },
    ],
    "db/table": () => "Columns:\n  id integer",
    "db/cancel": () => undefined,
    "db/disconnect": () => undefined,
    "db/remove": () => undefined,
    "db/limits": () => undefined,
  });
  await waitFor(() =>
    expect(screen.getAllByTestId("db-connection")).toHaveLength(2),
  );
  expect(screen.getByText("connection refused")).toBeInTheDocument();
  await act(async () => void fireEvent.click(screen.getByText("Tables")));
  expect(screen.getByText("public.orders")).toBeInTheDocument();
  expect(screen.getByText(/about 6 rows/)).toBeInTheDocument();
  await act(
    async () => void fireEvent.click(screen.getByText("public.orders")),
  );
  expect(screen.getByText(/id integer/)).toBeInTheDocument();
  await act(async () => void fireEvent.click(screen.getByText("Stop")));
  expect(did(sent, "db/cancel")).toEqual([{ id: "Q2" }]);
  fireEvent.click(screen.getAllByText("Remove")[1]);
  expect(did(sent, "db/remove")).toEqual([]);
  await act(
    async () => void fireEvent.click(screen.getByText(/Yes, remove it/)),
  );
  expect(did(sent, "db/remove")).toEqual([{ id: "b2" }]);
  const rows = screen.getByLabelText("Rows of one answer");
  fireEvent.change(rows, { target: { value: "500" } });
  await act(async () => void fireEvent.blur(rows));
  expect(did(sent, "db/limits")).toEqual([{ ...LIMITS, rows: 500 }]);
  await act(async () => void fireEvent.click(screen.getByText("Disconnect")));
  expect(did(sent, "db/disconnect")).toEqual([{ id: "a1" }]);
});

const FOUND = {
  name: ".env:DATABASE_URL",
  status: "COMPLETE",
  kind: "postgres",
  host: "localhost",
  port: 5432,
  database: "application_dev",
  user: "app_user",
  hasPassword: true,
  ssl: "off",
  environment: "Development",
  evidence: ["Development: the server is on this computer"],
  sources: [".env:3"],
  variables: ["DATABASE_URL"],
  missing: [],
  notes: [],
} as const;

it("the card for a connection of the project shows where it leads and that the password is hidden", async () => {
  const plan: any = {
    id: "p",
    fingerprint: "f",
    tool: "db_use_config",
    kind: "connection",
    title: "Connect to the project's database",
    approve: "Connect",
    run: { by: "connection", config: FOUND.name, token: "t", name: "shop" },
    shown: {
      connection: {
        ...FOUND,
        as: "shop development",
        warnings: ["This looks like the production database."],
      },
      effects: ["The connection only reads."],
      effectsKnown: true,
      notes: [],
    },
  };
  await show(
    <ToolCallDiv
      toolCallStates={[
        call("db_use_config", undefined, {
          status: "generated",
          output: undefined,
          processedArgs: { plan },
        }),
      ]}
      historyIndex={0}
    />,
  );
  const card = screen.getByTestId("approval-card");
  for (const t of [
    "shop development",
    "PostgreSQL",
    "localhost:5432",
    "application_dev",
    "app_user",
    "Available (hidden)",
    ".env:3",
    /looks like the production database/,
    /only reads/,
  ])
    expect(within(card).getByText(t)).toBeInTheDocument();
  expect(
    within(card).getByRole("button", { name: "Connect" }),
  ).toBeInTheDocument();
});

it("what the project is configured for: looked for on request, connected with a click, or completed by hand", async () => {
  let list: DatabaseInfo[] = [];
  let saved: string | undefined;
  const { sent } = await show(<DatabasesSection />, {
    "db/list": () => ({ connections: list, limits: LIMITS }),
    "db/history": () => [],
    "db/found": () => ({
      found: [
        { ...FOUND, token: "tok", ...(saved && { saved }) },
        {
          ...FOUND,
          name: ".env.staging:DB_*",
          status: "INCOMPLETE",
          host: "db.staging.example",
          hasPassword: false,
          environment: "Staging",
          evidence: ["Staging: the file is called .env.staging"],
          notes: ["Missing: password (DB_PASSWORD has no value)."],
        },
      ],
      notes: [".envrc is a script of the shell and is not run or read."],
    }),
    "db/useFound": () => {
      saved = "shop development";
      list = [
        db({
          name: saved,
          status: "connected",
          source: { config: FOUND.name },
        }),
      ];
      return "PostgreSQL 16";
    },
  });
  // the files are not read by opening the settings
  expect(did(sent, "db/found")).toEqual([]);
  await act(
    async () => void fireEvent.click(screen.getByText("Look in this project")),
  );
  const found = screen.getByTestId("db-found");
  expect(within(found).getByText(/\.envrc is a script/)).toBeInTheDocument();
  fireEvent.click(within(found).getByText(FOUND.name));
  expect(within(found).getByText("Available (hidden)")).toBeInTheDocument();
  await act(
    async () => void fireEvent.click(screen.getByText("Connect, read-only")),
  );
  // exactly what was shown, by its token
  expect(did(sent, "db/useFound")).toEqual([
    { name: FOUND.name, token: "tok" },
  ]);
  await waitFor(() =>
    expect(screen.getByTestId("db-connection")).toHaveTextContent(
      "from .env:DATABASE_URL",
    ),
  );
  expect(within(found).queryByText("Connect, read-only")).toBeNull();
  expect(within(found).getByText(/set up as shop development/)).toBeVisible();
  fireEvent.click(within(found).getByText(".env.staging:DB_*"));
  fireEvent.click(within(found).getByText("Enter the rest"));
  expect(screen.getByLabelText("Host")).toHaveValue("db.staging.example");
  expect(screen.getByLabelText("Database")).toHaveValue("application_dev");
  expect(screen.getByLabelText("Password")).toHaveValue("");
});
