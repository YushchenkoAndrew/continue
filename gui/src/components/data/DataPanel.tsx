import { ArrowTopRightOnSquareIcon } from "@heroicons/react/24/outline";
import type {
  ChartView,
  DataView,
  ReportView,
  SourcesView,
  TableView,
} from "core/datasets/types";
import { brokenView } from "core/datasets/view";
import { memo, ReactNode, useContext, useMemo, useState } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import {
  Code,
  More,
  Note,
  TextBlock,
} from "../../pages/gui/ToolCallDiv/approvalParts";
import StyledMarkdownPreview from "../StyledMarkdownPreview";
import { Chart } from "./Chart";
import { DataTable } from "./DataTable";

const FIRST_SOURCES = 6;

function Frame({
  title,
  about,
  note,
  children,
  notes,
}: {
  title: string;
  about?: ReactNode;
  note?: string;
  children: ReactNode;
  notes?: string[];
}) {
  return (
    <section
      aria-label={title}
      className="border-command-border bg-editor flex min-w-0 max-w-full flex-col gap-2 rounded border border-solid p-2 text-xs"
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <span className="text-foreground font-semibold [overflow-wrap:anywhere]">
          {title}
        </span>
        {about && <span className="text-description">{about}</span>}
      </div>
      {note && (
        <div className="text-foreground [overflow-wrap:anywhere]">{note}</div>
      )}
      {children}
      {notes?.map((n) => (
        <Note key={n}>{n}</Note>
      ))}
    </section>
  );
}

export const AccessBadge = ({ write }: { write?: boolean }) => (
  <span
    className={`shrink-0 rounded border border-solid px-1 ${write ? "border-warning text-warning" : "border-command-border text-description"}`}
  >
    {write ? "write" : "read-only"}
  </span>
);

function TablePanel({ view }: { view: TableView }) {
  const [sql, setSql] = useState(false);
  return (
    <Frame
      title={view.title}
      about={
        <span className="flex flex-wrap items-center gap-x-2">
          {view.from !== view.title && <span>{view.from}</span>}
          {view.access && <AccessBadge write={view.access === "write"} />}
          <span>{view.shown}</span>
          {view.ms !== undefined && <span>{view.ms} ms</span>}
        </span>
      }
      note={view.note}
      notes={view.notes}
    >
      <DataTable
        columns={view.columns}
        rows={view.rows}
        data={view.data}
        more={view.more}
        title={view.title}
        // what a query returned is NULL; in a table for the reader it is not there
        empty={view.display ? "–" : "NULL"}
      />
      {view.sql && (
        <div className="flex min-w-0 flex-col gap-1">
          <More open={sql} onClick={() => setSql(!sql)}>
            {sql ? "Hide the SQL" : "Show the SQL"}
          </More>
          {sql && <TextBlock label="SQL" text={view.sql} />}
        </div>
      )}
    </Frame>
  );
}

/** The numbers of a chart as rows: nothing is saved twice for that. */
function rowsOf(view: ChartView): Pick<TableView, "columns" | "rows"> {
  const value = (name: string) => ({
    name,
    numeric: true,
    ...(view.format && { format: view.format }),
  });
  if (view.labels)
    return {
      columns: [
        { name: view.x, ...(view.xFormat && { format: view.xFormat }) },
        ...view.series.map((s) => value(s.name)),
      ],
      rows: view.labels.map((l, i) => [
        l,
        ...view.series.map((s) => s.values![i]),
      ]),
    };
  const several = view.series.length > 1;
  return {
    columns: [
      ...(several ? [{ name: "group" }] : []),
      { name: view.x, numeric: true },
      value(view.y),
    ],
    rows: view.series.flatMap((s) =>
      s.points!.map((p) => [...(several ? [s.name] : []), ...p]),
    ),
  };
}

function ChartPanel({ view }: { view: ChartView }) {
  const [table, setTable] = useState(false);
  return (
    <Frame
      title={view.title}
      about={view.from}
      note={view.note}
      notes={view.notes}
    >
      {table ? (
        <DataTable {...rowsOf(view)} title={view.title} empty="missing" />
      ) : (
        <Chart chart={view} />
      )}
      <More open={table} onClick={() => setTable(!table)}>
        {table ? "Show as chart" : "Show as table"}
      </More>
    </Frame>
  );
}

function ReportPanel({ view }: { view: ReportView }) {
  const [open, setOpen] = useState(true);
  // the charts are drawn below; as tables they are for the file
  const text = view.markdown
    .replace(/^# .*\n/, "")
    .replace(/\n## Charts\n[\s\S]*?(?=\n## )/, "\n");
  return (
    <Frame title={view.title} about={`Report · ${view.from}`}>
      {open && (
        <>
          <div className="max-h-[60vh] min-w-0 overflow-y-auto">
            <StyledMarkdownPreview source={text} useParentBackgroundColor />
          </div>
          {view.charts.map((c) => (
            <ChartPanel key={c.id} view={c} />
          ))}
        </>
      )}
      <More open={open} onClick={() => setOpen(!open)}>
        {open ? "Hide the report" : "Show the report"}
      </More>
    </Frame>
  );
}

function SourcesPanel({ view }: { view: SourcesView }) {
  const messenger = useContext(IdeMessengerContext);
  const [all, setAll] = useState(false);
  const shown = all ? view.sources : view.sources.slice(0, FIRST_SOURCES);
  return (
    <Frame title={view.title} notes={view.notes}>
      {view.queries.length > 0 && (
        <div className="text-description [overflow-wrap:anywhere]">
          Searched ({view.from}):{" "}
          {view.queries.map((q, i) => (
            <span key={q}>
              {i > 0 && ", "}
              <Code>{q}</Code>
            </span>
          ))}
        </div>
      )}
      <ul className="m-0 flex min-w-0 list-none flex-col gap-1.5 p-0">
        {shown.map((s) => (
          <li key={s.id} className="min-w-0">
            <button
              type="button"
              title={s.url}
              onClick={() => messenger.post("openUrl", s.url)}
              className="text-link flex max-w-full cursor-pointer items-baseline gap-1 border-none bg-transparent p-0 text-left text-xs hover:underline"
            >
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {s.title || s.url}
              </span>
              <ArrowTopRightOnSquareIcon
                className="h-3 w-3 shrink-0 self-center"
                aria-hidden
              />
            </button>
            <div className="text-description flex flex-wrap gap-x-2">
              <Code>{s.id}</Code>
              <span>{hostOf(s.url)}</span>
              {s.official && (
                <span className="text-foreground">by the makers</span>
              )}
              {s.date && <span>{s.date}</span>}
              <span>{s.opened ? "read" : s.error ? "" : "not opened"}</span>
              {s.error && <span className="text-warning">{s.error}</span>}
            </div>
          </li>
        ))}
      </ul>
      {view.sources.length === 0 && (
        <div className="text-description">Nothing was found.</div>
      )}
      {view.sources.length > FIRST_SOURCES && (
        <More open={all} onClick={() => setAll(!all)}>
          {all
            ? "Show fewer sources"
            : `Show ${view.sources.length - FIRST_SOURCES} more sources`}
        </More>
      )}
    </Frame>
  );
}

function hostOf(url: string) {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function Panel({ view }: { view: DataView }) {
  switch (view.kind) {
    case "table":
      return <TablePanel view={view} />;
    case "chart":
      return <ChartPanel view={view} />;
    case "report":
      return <ReportPanel view={view} />;
    case "sources":
      return <SourcesPanel view={view} />;
  }
}

const Unreadable = ({ why }: { why: string }) => (
  <section
    role="note"
    className="border-command-border text-description rounded border border-solid p-2 text-xs"
  >
    This result cannot be shown: {why}. What the agent read of it is in the
    details of the call.
  </section>
);

/**
 * What a tool returned, as the reader wants to see it. It may come out of an old or damaged chat: that
 * is said in its place, and the rest of the conversation is not touched by it.
 */
export const DataPanel = memo(function DataPanel({ view }: { view: DataView }) {
  const broken = useMemo(() => brokenView(view), [view]);
  if (broken) return <Unreadable why={broken} />;
  return (
    <ErrorBoundary fallback={<Unreadable why="it could not be drawn" />}>
      <Panel view={view} />
    </ErrorBoundary>
  );
});
