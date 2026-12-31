import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
} from "@heroicons/react/24/outline";
import type { Cell } from "core/database/types";
import { formatValue, full } from "core/datasets/format";
import { markdownTable, separated } from "core/datasets/separated";
import type { TableView } from "core/datasets/types";
import {
  memo,
  ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { copyToClipboard } from "../../hooks/useCopy";
import { isJetBrains } from "../../util";

const SIZES = [10, 25, 50, 100];
/** Into the clipboard, and into an editor tab; a file takes all of them. */
const MOST_COPIED = 10_000;
const MOST_OPENED = 2000;

type Sort = { column: number; desc: boolean };
type Props = Pick<TableView, "columns" | "rows"> &
  Partial<Pick<TableView, "data" | "more" | "title">> & {
    /** How a missing value is written: NULL is one of a database. */
    empty?: string;
  };

const LINK = /^https?:\/\/[^\s<>"']+$/;

/** Like the store orders them: numbers before words, missing values last whichever way. */
function compare(a: Cell, b: Cell, desc: boolean): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  const number = (v: Cell) =>
    typeof v === "number"
      ? v
      : typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)
        ? Number(v)
        : undefined;
  const [x, y] = [number(a), number(b)];
  const n =
    x !== undefined && y !== undefined
      ? x - y
      : x !== undefined
        ? -1
        : y !== undefined
          ? 1
          : String(a) < String(b)
            ? -1
            : String(a) > String(b)
              ? 1
              : 0;
  return desc ? -n : n;
}

const Small = ({
  children,
  ...o
}: { children: ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>) => (
  <button
    type="button"
    {...o}
    className="text-description hover:text-foreground focus-visible:outline-border-focus flex cursor-pointer items-center rounded border-none bg-transparent p-0 text-xs disabled:cursor-default disabled:opacity-40"
  >
    {children}
  </button>
);

function CellText({
  v,
  format,
  empty,
  open,
}: {
  v: Cell;
  format?: string;
  empty: string;
  open: (url: string) => void;
}) {
  if (v === null)
    return <span className="text-description opacity-70">{empty}</span>;
  if (format) return <>{formatValue(v, format)}</>;
  // whole numbers may be ids: they stay as they are
  if (typeof v === "number") return <>{Number.isInteger(v) ? v : full(v)}</>;
  if (typeof v === "string" && LINK.test(v))
    return (
      <a
        href={v}
        className="text-link"
        onClick={(e) => {
          e.preventDefault();
          open(v);
        }}
      >
        {v}
      </a>
    );
  return <>{String(v)}</>;
}

/**
 * Rows of any result. The chat keeps the first ones; the others come from the dataset, as long as the
 * window is open. Sorting is over all rows then, and over those that are here afterwards, which it says.
 */
export const DataTable = memo(function DataTable({
  columns,
  rows,
  data,
  more,
  title = "table",
  empty = "NULL",
}: Props) {
  const messenger = useContext(IdeMessengerContext);
  const [size, setSize] = useState(SIZES[0]);
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState<Sort>();
  const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set());
  const [choosing, setChoosing] = useState(false);
  const [copying, setCopying] = useState(false);
  const [said, setSaid] = useState<string>();
  /** The dataset is gone: another window, or a restart. */
  const [gone, setGone] = useState(false);
  const [far, setFar] = useState<{ of: string; rows: Cell[][] }>();
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);

  const ref = gone ? undefined : data;
  const total = Math.max(rows.length, ref?.rows ?? 0);
  const isAll = rows.length >= total;
  const local = useMemo(
    () =>
      sort
        ? [...rows].sort((a, b) =>
            compare(a[sort.column], b[sort.column], sort.desc),
          )
        : rows,
    [rows, sort],
  );
  const from = Math.min(page * size, Math.max(0, total - 1));
  const to = Math.min(total, from + size);
  // what is here needs no question; an order of all rows does
  const isHere = !ref || isAll || (!sort && to <= rows.length);
  const wanted = JSON.stringify([from, size, sort]);
  const part = (o: Sort | undefined) => ({
    name: ref!.name,
    key: ref!.key,
    columns: columns.map((c) => c.key ?? c.name),
    ...(o && {
      sort: {
        column: columns[o.column].key ?? columns[o.column].name,
        desc: o.desc,
      },
    }),
  });

  useEffect(() => {
    if (isHere || far?.of === wanted) return;
    let current = true;
    void messenger
      .request("data/page", { ...part(sort), offset: from, limit: size })
      .then((r) => {
        if (!current) return;
        if (r.status === "success" && r.content)
          setFar({ of: wanted, rows: r.content });
        else {
          setGone(true);
          setPage(0);
        }
      });
    return () => void (current = false);
  }, [isHere, wanted]);

  if (columns.length === 0 || (rows.length === 0 && total === 0))
    return <div className="text-description">No rows.</div>;

  const waiting = !isHere && far?.of !== wanted;
  // the page before stays until the next one is there, so nothing jumps
  const shown = isHere ? local.slice(from, to) : (far?.rows ?? []);
  const visible = columns.flatMap((_, i) => (hidden.has(i) ? [] : [i]));
  const cell = "border-command-border border-0 border-b border-solid px-2 py-1";

  const order = (column: number) => {
    setPage(0);
    setSort(
      sort?.column !== column
        ? // the largest is what one looks for in numbers
          { column, desc: !!columns[column].numeric }
        : sort.desc === !!columns[column].numeric
          ? { column, desc: !sort.desc }
          : undefined,
    );
  };

  const names = visible.map((i) => columns[i].name);
  const pick = (r: Cell[]) => visible.map((i) => r[i]);
  /** As it is shown: these columns, in this order. Values without their format, to go on with. */
  async function all(most: number): Promise<{ rows: Cell[][]; of: number }> {
    if (ref && !isAll) {
      const r = await messenger.request("data/page", {
        ...part(sort),
        offset: 0,
        limit: most,
      });
      if (r.status === "success" && r.content)
        return { rows: r.content.map(pick), of: total };
      setGone(true);
    }
    return { rows: local.slice(0, most).map(pick), of: total };
  }
  const tell = (text: string) => {
    if (!alive.current) return;
    setSaid(text);
    setTimeout(() => alive.current && setSaid(undefined), 4000);
  };
  const count = (n: number, of: number) =>
    n < of || (gone && more)
      ? `${n.toLocaleString("en")} of ${more && of === n ? "more" : of.toLocaleString("en")} rows`
      : `${n.toLocaleString("en")} rows`;

  async function copy(as: "tsv" | "csv" | "md") {
    setCopying(false);
    const got = await all(MOST_COPIED);
    copyToClipboard(
      messenger,
      as === "md"
        ? markdownTable(names, got.rows)
        : separated([names, ...got.rows], as),
    );
    tell(`Copied ${count(got.rows.length, got.of)}`);
  }
  const fileName = `${
    title
      .replace(/[^\p{L}\p{N}._ -]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60) || "table"
  }.csv`;
  async function save() {
    let text: string | undefined;
    if (ref && !isAll) {
      const r = await messenger.request("data/text", {
        ...part(sort),
        columns: visible.map((i) => columns[i].key ?? columns[i].name),
        names,
        format: "csv",
      });
      if (r.status === "error") return tell(r.error);
      text = r.content;
      if (!text) setGone(true);
    }
    const r = await messenger.request("saveTextAs", {
      name: fileName,
      text: text ?? separated([names, ...local.map(pick)], "csv"),
    });
    if (r.status === "error") tell(r.error);
    else if (r.content)
      tell(`Saved ${count(text ? total : local.length, total)}`);
  }
  async function open() {
    const got = await all(MOST_OPENED);
    messenger.post("showVirtualFile", {
      name: fileName,
      content: separated([names, ...got.rows], "csv"),
    });
    if (got.rows.length < got.of)
      tell(`Opened ${count(got.rows.length, got.of)}`);
  }

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div
        className={`min-w-0 overflow-auto ${size > 10 ? "max-h-[60vh]" : ""} ${waiting ? "opacity-60" : ""}`}
        tabIndex={0}
        role="region"
        aria-label="Rows"
        aria-busy={waiting}
      >
        <table className="w-max min-w-full border-collapse border-none tabular-nums">
          <thead>
            <tr>
              {visible.map((i) => {
                const c = columns[i];
                const by = sort?.column === i ? sort : undefined;
                const Arrow = by?.desc ? ChevronDownIcon : ChevronUpIcon;
                return (
                  <th
                    key={i}
                    scope="col"
                    title={c.type}
                    aria-sort={
                      by ? (by.desc ? "descending" : "ascending") : undefined
                    }
                    className={`${cell} bg-editor text-description sticky top-0 whitespace-nowrap font-medium ${c.numeric ? "text-right" : "text-left"}`}
                  >
                    <button
                      type="button"
                      onClick={() => order(i)}
                      className="hover:text-foreground focus-visible:outline-border-focus inline-flex cursor-pointer items-center gap-0.5 rounded border-none bg-transparent p-0 text-xs font-medium text-inherit"
                    >
                      {c.name}
                      {by && <Arrow className="h-3 w-3" aria-hidden />}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map((r, k) => (
              <tr key={k}>
                {visible.map((i) => (
                  <td
                    key={i}
                    title={
                      typeof r[i] === "string" && (r[i] as string).length > 40
                        ? (r[i] as string)
                        : undefined
                    }
                    className={`${cell} text-foreground max-w-[18rem] truncate whitespace-nowrap ${columns[i].numeric ? "text-right" : "text-left"}`}
                  >
                    <CellText
                      v={r[i]}
                      format={columns[i].format}
                      empty={empty}
                      open={(url) => messenger.post("openUrl", url)}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {gone && data && data.rows > rows.length && (
        <div className="text-warning">
          Only the first {rows.length.toLocaleString("en")} of{" "}
          {data.rows.toLocaleString("en")} rows were saved with the chat.
        </div>
      )}
      {sort && !ref && more && (
        <div className="text-description">
          Sorted among the {rows.length.toLocaleString("en")} rows that are
          here, not among all.
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        {total > SIZES[0] && (
          <span className="flex items-center gap-1">
            <Small
              aria-label="Previous rows"
              disabled={from === 0}
              onClick={() => setPage(page - 1)}
            >
              <ChevronLeftIcon className="h-3.5 w-3.5" aria-hidden />
            </Small>
            <span className="text-description tabular-nums">
              {`${(from + 1).toLocaleString("en")}–${to.toLocaleString("en")} of ${total.toLocaleString("en")}`}
            </span>
            <Small
              aria-label="Next rows"
              disabled={to >= total}
              onClick={() => setPage(page + 1)}
            >
              <ChevronRightIcon className="h-3.5 w-3.5" aria-hidden />
            </Small>
            <select
              aria-label="Rows per page"
              value={size}
              onChange={(e) => {
                setSize(Number(e.target.value));
                setPage(0);
              }}
              className="text-description hover:text-foreground cursor-pointer rounded border-none bg-transparent p-0 text-xs"
            >
              {SIZES.map((n) => (
                <option key={n} value={n}>
                  {n} rows
                </option>
              ))}
            </select>
          </span>
        )}
        {columns.length > 2 && (
          <Small
            aria-expanded={choosing}
            onClick={() => setChoosing(!choosing)}
          >
            {hidden.size > 0
              ? `Columns (${visible.length} of ${columns.length})`
              : "Columns"}
          </Small>
        )}
        <Small aria-expanded={copying} onClick={() => setCopying(!copying)}>
          Copy
        </Small>
        {!isJetBrains() && (
          <Small onClick={() => void save()}>Save as CSV</Small>
        )}
        <Small onClick={() => void open()}>Open in editor</Small>
        <span role="status" className="text-description empty:hidden">
          {said}
        </span>
      </div>
      {copying && (
        <div className="flex flex-wrap gap-x-3" aria-label="Copy as">
          <Small onClick={() => void copy("tsv")}>
            For a spreadsheet (TSV)
          </Small>
          <Small onClick={() => void copy("csv")}>CSV</Small>
          <Small onClick={() => void copy("md")}>Markdown</Small>
        </div>
      )}
      {choosing && (
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {columns.map((c, i) => (
            <label
              key={i}
              className="text-foreground flex cursor-pointer items-center gap-1"
            >
              <input
                type="checkbox"
                className="m-0"
                checked={!hidden.has(i)}
                // one has to be left
                disabled={!hidden.has(i) && visible.length === 1}
                onChange={() => {
                  const h = new Set(hidden);
                  if (!h.delete(i)) h.add(i);
                  setHidden(h);
                }}
              />
              {c.name}
            </label>
          ))}
        </div>
      )}
    </div>
  );
});
