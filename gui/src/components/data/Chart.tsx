import { formatValue } from "core/datasets/format";
import type { ChartView } from "core/datasets/types";
import {
  KeyboardEvent,
  memo,
  PointerEvent,
  ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import "./chart.css";
import { clip, compact, full, shownLabels, ticksOf } from "./scale";

const color = (i: number) => `var(--c${(i % 8) + 1})`;
const HEIGHT = 190;
const TOP = 8;
const BOTTOM = 20;

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(360);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const o = new ResizeObserver(([e]) => {
      if (e.contentRect.width > 0) setWidth(Math.round(e.contentRect.width));
    });
    o.observe(el);
    return () => o.disconnect();
  }, []);
  return { ref, width };
}

const Swatch = ({ fill }: { fill: string }) => (
  <span
    aria-hidden
    className="inline-block h-2 w-2 shrink-0 rounded-sm"
    style={{ background: fill }}
  />
);

function Legend({ names }: { names: string[] }) {
  if (names.length < 2) return null;
  return (
    <div className="text-foreground flex flex-wrap gap-x-3 gap-y-0.5">
      {names.map((n, i) => (
        <span key={i} className="flex min-w-0 items-center gap-1">
          <Swatch fill={color(i)} />
          <span className="[overflow-wrap:anywhere]">{n}</span>
        </span>
      ))}
    </div>
  );
}

/** What is under the pointer, in a line that is always there: nothing jumps and nothing is covered. */
const Reading = ({ children }: { children?: ReactNode }) => (
  <div
    className="text-description flex min-h-[1.2rem] flex-wrap gap-x-3 tabular-nums"
    data-testid="chart-reading"
  >
    {children}
  </div>
);

/** Numbers as the chart was asked to write them; on an axis in short. */
const inFull = (c: ChartView) => (v: number) =>
  c.format ? formatValue(v, c.format) : full(v);
const inShort = (c: ChartView) => (v: number) =>
  c.format ? formatValue(v, c.format, true) : compact(v);
const labelsOf = (c: ChartView) =>
  c.xFormat ? c.labels!.map((l) => formatValue(l, c.xFormat)) : c.labels!;

const Value = ({
  i,
  name,
  v,
  write = full,
}: {
  i?: number;
  name?: string;
  v: number | null;
  write?: (v: number) => string;
}) => (
  <span className="flex items-center gap-1">
    {i !== undefined && <Swatch fill={color(i)} />}
    {name && <span>{name}</span>}
    <span className="text-foreground font-medium">
      {v === null ? "missing" : write(v)}
    </span>
  </span>
);

const numbers = (c: ChartView) =>
  c.series.flatMap((s) => s.values ?? []).filter((v) => v !== null) as number[];
/** Along the axis in an order of their own: time or numbers. */
const totals = (c: ChartView) =>
  c.labels!.map((_, i) =>
    c.series.reduce((n, s) => n + (s.values![i] ?? 0), 0),
  );

const isOrdered = (c: ChartView) =>
  c.type === "histogram" ||
  (c.labels ?? []).every((l) => /^-?[\d.,]+$/.test(l) || /^\d{4}(-|$)/.test(l));

/** Bars from left to right, with room for names of any length. */
function Bars({ c }: { c: ChartView }) {
  const sums = c.stacked ? totals(c) : [];
  const all = c.stacked ? sums : numbers(c);
  const low = Math.min(0, ...all);
  const high = Math.max(0, ...all);
  const span = high - low || 1;
  const zero = (-low / span) * 100;
  const [long, brief] = [inFull(c), inShort(c)];
  const labels = labelsOf(c);
  const end = (v: ReactNode) => (
    <span className="text-foreground min-w-14 shrink-0 tabular-nums">{v}</span>
  );
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {labels.map((l, i) => (
        <div key={i} className="flex min-w-0 items-center gap-2">
          <span
            className="text-foreground w-[30%] shrink-0 truncate text-right"
            title={l}
          >
            {l}
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            {c.stacked ? (
              <div className="flex min-w-0 items-center gap-1">
                <div className="flex h-3 min-w-0 flex-1 gap-px">
                  {c.series.map((s, k) => {
                    const v = s.values![i];
                    return v ? (
                      <div
                        key={k}
                        title={`${l}, ${s.name}: ${long(v)}`}
                        className="h-3 last:rounded-r"
                        style={{
                          background: color(k),
                          width: `${(v / span) * 100}%`,
                        }}
                      />
                    ) : null;
                  })}
                </div>
                {end(brief(sums[i]))}
              </div>
            ) : (
              c.series.map((s, k) => {
                const v = s.values![i];
                const w = v === null ? 0 : (Math.abs(v) / span) * 100;
                return (
                  <div
                    key={k}
                    className="flex min-w-0 items-center gap-1"
                    title={`${l}, ${s.name}: ${v === null ? "missing" : long(v)}`}
                  >
                    <div className="relative h-3 min-w-0 flex-1">
                      {v !== null && (
                        <div
                          className={`absolute h-3 ${v < 0 ? "rounded-l" : "rounded-r"}`}
                          style={{
                            background: color(k),
                            left: `${v < 0 ? zero - w : zero}%`,
                            width: `max(1px, ${w}%)`,
                          }}
                        />
                      )}
                    </div>
                    {end(
                      v === null ? (
                        <span className="text-description">missing</span>
                      ) : (
                        brief(v)
                      ),
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Columns and lines over an ordered axis. */
function Plot({ c }: { c: ChartView }) {
  const { ref, width } = useWidth();
  const [at, setAt] = useState<number>();
  const labels = useMemo(() => labelsOf(c), [c]);
  const [long, brief] = [inFull(c), inShort(c)];
  const ticks = useMemo(() => {
    const all = c.stacked ? totals(c) : numbers(c);
    // more of them than arguments a function takes
    const min = all.reduce((a, b) => Math.min(a, b), Infinity);
    const max = all.reduce((a, b) => Math.max(a, b), -Infinity);
    // a column begins at zero; a line does too, unless all of it is far away from there
    const fromZero = c.type !== "line" || (min >= 0 && min < max / 2);
    return ticksOf(
      fromZero ? Math.min(0, min) : min,
      fromZero ? Math.max(0, max) : max,
    );
  }, [c]);
  const left = Math.max(...ticks.map((t) => brief(t).length)) * 6 + 8;
  const w = Math.max(60, width - left - 6);
  const h = HEIGHT - TOP - BOTTOM;
  const [lo, hi] = [ticks[0], ticks.at(-1)!];
  const y = (v: number) => TOP + h - ((v - lo) / (hi - lo)) * h;
  const slot = w / labels.length;
  const x = (i: number) => left + slot * (i + 0.5);
  const show = shownLabels(labels, w);
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const i = Math.floor((e.clientX - box.left - left) / slot);
    setAt(i >= 0 && i < labels.length ? i : undefined);
  };
  const keys = (e: KeyboardEvent) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    setAt(
      at === undefined
        ? step > 0
          ? 0
          : labels.length - 1
        : Math.min(labels.length - 1, Math.max(0, at + step)),
    );
  };
  /** Drawn once, not again for each move of the pointer. */
  const marks = useMemo(() => {
    const sets = c.series.map((s) => s.values!);
    if (c.type === "bar" || c.type === "histogram")
      return <Columns {...{ c, x, y, slot }} />;
    // on top of each other: from where the ones below end
    const floors = sets.map((_, k) =>
      labels.map((_, i) =>
        c.stacked ? sets.slice(0, k).reduce((n, o) => n + (o[i] ?? 0), 0) : 0,
      ),
    );
    return sets.map((values, k) => {
      const v = c.stacked ? values.map((n) => n ?? 0) : values;
      const top = (i: number) => y(v[i]! + floors[k][i]);
      return runsOf(v).map(([from, to]) => {
        const line = range(from, to)
          .map(
            (i, n) => `${n ? "L" : "M"}${x(i).toFixed(1)} ${top(i).toFixed(1)}`,
          )
          .join("");
        const back = range(from, to)
          .reverse()
          .map((i) => `L${x(i).toFixed(1)} ${y(floors[k][i]).toFixed(1)}`)
          .join("");
        return (
          <g key={`${k}-${from}`}>
            {c.type === "area" && from < to && (
              <path
                d={`${line}${back}Z`}
                fill={color(k)}
                opacity={c.stacked ? 0.55 : 0.2}
              />
            )}
            {from < to ? (
              <path
                d={line}
                fill="none"
                stroke={color(k)}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            ) : (
              // one between two gaps would not be seen as a line
              <circle cx={x(from)} cy={top(from)} r={4} fill={color(k)} />
            )}
          </g>
        );
      });
    });
    // x and y follow from these
  }, [c, width, ticks]);

  return (
    <div ref={ref} className="min-w-0">
      <Reading>
        {at !== undefined && (
          <>
            <span className="text-foreground">{labels[at]}</span>
            {c.series.map((s, i) => (
              <Value
                key={s.name}
                i={c.series.length > 1 ? i : undefined}
                name={c.series.length > 1 ? s.name : undefined}
                v={s.values![at]}
                write={long}
              />
            ))}
            {c.stacked && <Value name="all" v={totals(c)[at]} write={long} />}
          </>
        )}
      </Reading>
      <svg
        width={width}
        height={HEIGHT}
        role="img"
        aria-label={`${c.title}, ${labels.length} values`}
        onPointerMove={move}
        onPointerLeave={() => setAt(undefined)}
        onKeyDown={keys}
        onBlur={() => setAt(undefined)}
        tabIndex={0}
        className="focus-visible:outline-border-focus block max-w-full"
      >
        {ticks.map((t) => (
          <g key={t}>
            <line
              className={t === 0 ? "base" : "grid"}
              x1={left}
              x2={left + w}
              y1={y(t)}
              y2={y(t)}
            />
            <text x={left - 5} y={y(t) + 3} textAnchor="end">
              {brief(t)}
            </text>
          </g>
        ))}
        {at !== undefined && (
          <rect
            x={left + slot * at}
            y={TOP}
            width={slot}
            height={h}
            fill="currentColor"
            opacity={0.07}
          />
        )}
        {marks}
        {at !== undefined &&
          (c.type === "line" || (c.type === "area" && !c.stacked)) &&
          c.series.map((s, k) =>
            s.values![at] === null ? null : (
              <circle
                key={k}
                cx={x(at)}
                cy={y(s.values![at]!)}
                r={4}
                fill={color(k)}
              />
            ),
          )}
        {labels.map((l, i) => {
          if (!show.has(i)) return null;
          const half = clip(l).length * 3;
          const over = x(i) + half - width;
          // one that would be cut off says less than none
          return over > 8 && show.size > 1 ? null : (
            <text
              key={i}
              x={Math.max(half, x(i) - Math.max(0, over))}
              y={HEIGHT - 5}
              textAnchor="middle"
            >
              {clip(l)}
            </text>
          );
        })}
      </svg>
      <div className="text-description text-center text-[10px]">{c.x}</div>
    </div>
  );
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
/** From where to where there are values: no bridge is drawn over what is missing. */
function runsOf(values: (number | null)[]): [number, number][] {
  const out: [number, number][] = [];
  values.forEach((v, i) => {
    if (v === null) return;
    const last = out.at(-1);
    if (last && last[1] === i - 1) last[1] = i;
    else out.push([i, i]);
  });
  return out;
}

function Columns({
  c,
  x,
  y,
  slot,
}: {
  c: ChartView;
  x: (i: number) => number;
  y: (v: number) => number;
  slot: number;
}) {
  const side = c.stacked ? 1 : c.series.length;
  const thick = Math.max(
    1,
    Math.min(24, (slot * 0.8) / side - (side > 1 ? 2 : 0)),
  );
  const total = side * (thick + 2) - 2;
  const below = c.labels!.map(() => 0);
  return (
    <>
      {c.series.map((s, k) =>
        s.values!.map((v, i) => {
          if (v === null || (c.stacked && v === 0)) return null;
          const px = x(i) - total / 2 + (c.stacked ? 0 : k * (thick + 2));
          const floor = c.stacked ? below[i] : 0;
          if (c.stacked) below[i] += v;
          const [a, b] = [y(floor + Math.max(0, v)), y(floor + Math.min(0, v))];
          // only the end is round, and in a stack that is the last one with a value
          const isEnd =
            !c.stacked || !c.series.slice(k + 1).some((o) => o.values![i]);
          const r = isEnd ? Math.min(4, thick / 2, b - a) : 0;
          return (
            <path
              key={`${k}-${i}`}
              fill={color(k)}
              d={
                v >= 0
                  ? `M${px} ${b}V${a + r}q0 ${-r} ${r} ${-r}h${thick - 2 * r}q${r} 0 ${r} ${r}V${b}Z`
                  : `M${px} ${a}V${b - r}q0 ${r} ${r} ${r}h${thick - 2 * r}q${r} 0 ${r} ${-r}V${a}Z`
              }
            />
          );
        }),
      )}
    </>
  );
}

function Scatter({ c }: { c: ChartView }) {
  const { ref, width } = useWidth();
  const [at, setAt] = useState<{ k: number; p: [number, number] }>();
  const points = useMemo(
    () => c.series.flatMap((s, k) => s.points!.map((p) => ({ k, p }))),
    [c],
  );
  const [long, brief] = [inFull(c), inShort(c)];
  const reach = (i: 0 | 1) => {
    let [a, b] = [Infinity, -Infinity];
    for (const { p } of points) {
      a = Math.min(a, p[i]);
      b = Math.max(b, p[i]);
    }
    return ticksOf(a, b);
  };
  const [tx, ty] = useMemo(() => [reach(0), reach(1)], [points]);
  const left = Math.max(...ty.map((t) => brief(t).length)) * 6 + 8;
  const w = Math.max(60, width - left - 12);
  const h = HEIGHT - TOP - BOTTOM - 12;
  const x = (v: number) => left + ((v - tx[0]) / (tx.at(-1)! - tx[0])) * w;
  const y = (v: number) => TOP + h - ((v - ty[0]) / (ty.at(-1)! - ty[0])) * h;
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const [mx, my] = [e.clientX - box.left, e.clientY - box.top];
    let best: (typeof points)[number] | undefined;
    let d = 20 ** 2;
    for (const q of points) {
      const n = (x(q.p[0]) - mx) ** 2 + (y(q.p[1]) - my) ** 2;
      if (n < d) [best, d] = [q, n];
    }
    setAt(best);
  };
  const dots = useMemo(
    () =>
      points.map(({ k, p }, i) => (
        <circle
          key={i}
          cx={x(p[0])}
          cy={y(p[1])}
          r={points.length > 300 ? 2.5 : 4}
          fill={color(k)}
          opacity={points.length > 60 ? 0.6 : 0.9}
        />
      )),
    [points, width],
  );
  return (
    <div ref={ref} className="min-w-0">
      <Reading>
        {at && (
          <>
            {c.series.length > 1 && (
              <span className="flex items-center gap-1">
                <Swatch fill={color(at.k)} />
                {c.series[at.k].name}
              </span>
            )}
            <Value name={c.x} v={at.p[0]} />
            <Value name={c.y} v={at.p[1]} write={long} />
          </>
        )}
      </Reading>
      <svg
        width={width}
        height={HEIGHT}
        role="img"
        aria-label={`${c.title}, ${points.length} points`}
        onPointerMove={move}
        onPointerLeave={() => setAt(undefined)}
        className="block max-w-full"
      >
        {ty.map((t) => (
          <g key={t}>
            <line
              className="grid"
              x1={left}
              x2={left + w}
              y1={y(t)}
              y2={y(t)}
            />
            <text x={left - 5} y={y(t) + 3} textAnchor="end">
              {brief(t)}
            </text>
          </g>
        ))}
        {tx.map((t) => (
          <text key={t} x={x(t)} y={TOP + h + 13} textAnchor="middle">
            {compact(t)}
          </text>
        ))}
        <text x={left + w / 2} y={HEIGHT - 3} textAnchor="middle">
          {clip(c.x, 40)}
        </text>
        {dots}
        {at && (
          <circle
            cx={x(at.p[0])}
            cy={y(at.p[1])}
            r={6}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
          />
        )}
      </svg>
    </div>
  );
}

function Pie({ c }: { c: ChartView }) {
  const values = c.series[0].values as number[];
  const labels = labelsOf(c);
  const long = inFull(c);
  const total = values.reduce((n, v) => n + v, 0);
  const R = 60;
  const fill = (i: number) =>
    i === 7 && / others$/.test(labels[i]) ? "var(--c-rest)" : color(i);
  let turn = -Math.PI / 2;
  const slices = values.map((v) => {
    const from = turn;
    turn += (v / total) * 2 * Math.PI;
    const p = (t: number) =>
      `${(R + R * Math.cos(t)).toFixed(2)} ${(R + R * Math.sin(t)).toFixed(2)}`;
    return v === total
      ? `M${R} 0a${R} ${R} 0 1 1 -0.01 0Z`
      : `M${R} ${R}L${p(from)}A${R} ${R} 0 ${turn - from > Math.PI ? 1 : 0} 1 ${p(turn)}Z`;
  });
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-4">
      <svg width={2 * R} height={2 * R} role="img" aria-label={c.title}>
        {slices.map((d, i) => (
          <path
            key={i}
            d={d}
            fill={fill(i)}
            stroke="var(--vscode-sideBar-background, var(--vscode-editor-background, #1e1e1e))"
            strokeWidth={values.length > 1 ? 2 : 0}
          >
            <title>{`${labels[i]}: ${long(values[i])}`}</title>
          </path>
        ))}
      </svg>
      <table className="border-none tabular-nums">
        <tbody>
          {labels.map((l, i) => (
            <tr key={i}>
              <td className="border-none py-0.5 pl-0 pr-2">
                <span className="flex items-center gap-1.5">
                  <Swatch fill={fill(i)} />
                  <span className="[overflow-wrap:anywhere]">{l}</span>
                </span>
              </td>
              <td className="border-none px-2 py-0.5 text-right">
                {long(values[i])}
              </td>
              <td className="text-description border-none px-0 py-0.5 text-right">
                {((100 * values[i]) / total).toFixed(1)}%
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The axis would only say again what the legend says. */
const isLegend = (c: ChartView) =>
  c.series.length > 1 && c.y === c.series.map((s) => s.name).join(", ");

export const Chart = memo(function Chart({ chart: c }: { chart: ChartView }) {
  const Form =
    c.type === "scatter"
      ? Scatter
      : c.type === "pie"
        ? Pie
        : c.type === "bar" && !isOrdered(c)
          ? Bars
          : Plot;
  return (
    <figure className="data-chart m-0 flex min-w-0 flex-col gap-1.5">
      {c.type !== "pie" && <Legend names={c.series.map((s) => s.name)} />}
      {c.type !== "pie" && c.type !== "scatter" && !isLegend(c) && (
        <div className="text-description">{c.y}</div>
      )}
      <Form c={c} />
    </figure>
  );
});
