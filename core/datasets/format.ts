/** How values are written on charts and in tables. Shared by core and chat, so it needs nothing else. */

export const FORMAT_NAMES = [
  "integer",
  "number",
  "percent",
  "ratio",
  "currency:EUR",
  "bytes",
  "ms",
  "month",
  "date",
  "datetime",
  "text",
] as const;

const KINDS = new Set(FORMAT_NAMES.map((f) => f.split(":")[0]));

/** What is wrong with a format, if anything is. */
export function badFormat(f: unknown): string | undefined {
  const [kind, code, more] = String(f).split(":");
  const good =
    typeof f === "string" &&
    more === undefined &&
    KINDS.has(kind) &&
    (kind === "currency" ? /^[A-Z]{3}$/.test(code ?? "") : code === undefined);
  return good
    ? undefined
    : `${JSON.stringify(f)?.slice(0, 40)} is no format. There are: ${FORMAT_NAMES.join(", ")}.`;
}

const N = (o: Intl.NumberFormatOptions) => {
  const f = Intl.NumberFormat("en", o);
  return (n: number) => f.format(n);
};
const plain = N({ maximumFractionDigits: 6 });
const whole = N({ maximumFractionDigits: 0 });
const two = N({ maximumFractionDigits: 2 });
const four = N({ maximumSignificantDigits: 4 });
const short = N({ notation: "compact", maximumFractionDigits: 1 });
const money = new Map<string, (n: number) => string>();

/** On an axis, where there is little room. */
export const compact = (n: number) =>
  Math.abs(n) >= 10_000 ? short(n) : four(n);
export const full = plain;

function scaled(n: number, step: number, units: string[]) {
  let i = 0;
  let v = n;
  while (Math.abs(v) >= step && i < units.length - 1) {
    v /= step;
    i++;
  }
  return `${i === 0 ? plain(v) : two(v)} ${units[i]}`;
}

function duration(ms: number, brief: boolean) {
  const a = Math.abs(ms);
  if (a < 1000) return `${brief ? four(ms) : plain(ms)} ms`;
  if (a < 60_000) return `${two(ms / 1000)} s`;
  if (a < 3_600_000) return `${two(ms / 60_000)} min`;
  return `${two(ms / 3_600_000)} h`;
}

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
/** Dates are texts: nothing is moved to another time zone. A number is taken for seconds or milliseconds, UTC. */
function dated(v: string | number, kind: string): string {
  let s = String(v);
  if (typeof v === "number") {
    if (v >= 1000 && v <= 9999 && Number.isInteger(v)) return s;
    const d = new Date(Math.abs(v) > 1e11 ? v : v * 1000);
    if (Number.isNaN(d.getTime())) return s;
    s = d.toISOString();
  }
  const m = /^(\d{4})-(\d\d)(?:-(\d\d)(?:[T ](\d\d:\d\d(?::\d\d)?))?)?/.exec(s);
  if (!m) return s;
  const [, y, month, day, time] = m;
  if (kind === "month") return `${MONTHS[Number(month) - 1] ?? month} ${y}`;
  if (!day) return `${y}-${month}`;
  return kind === "date" || !time
    ? `${y}-${month}-${day}`
    : `${y}-${month}-${day} ${time}`;
}

/**
 * A value as text. One that does not fit the format (a word in a column of money) stays what it is;
 * null is for the caller, who knows whether it is NULL or missing.
 */
export function formatValue(
  v: string | number | boolean,
  format?: string,
  brief = false,
): string {
  const [kind, code] = (format ?? "").split(":");
  if (kind === "month" || kind === "date" || kind === "datetime")
    return typeof v === "boolean" ? String(v) : dated(v, kind);
  if (kind === "text") return String(v);
  // numeric columns of PostgreSQL are texts, so that no digit is lost
  const n =
    typeof v === "number"
      ? v
      : format && typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)
        ? Number(v)
        : undefined;
  if (n === undefined || !Number.isFinite(n)) return String(v);
  switch (kind) {
    case "integer":
      return brief ? compact(Math.round(n)) : whole(n);
    case "percent":
      return `${brief ? four(n) : two(n)}%`;
    case "ratio":
      return `${brief ? four(n * 100) : two(n * 100)}%`;
    case "currency": {
      if (brief) return `${compact(n)} ${code}`;
      if (!money.has(code))
        money.set(code, N({ style: "currency", currency: code }));
      return money.get(code)!(n);
    }
    case "bytes":
      return scaled(n, 1024, ["B", "KB", "MB", "GB", "TB"]);
    case "ms":
      return duration(n, brief);
    default:
      return brief ? compact(n) : plain(n);
  }
}
