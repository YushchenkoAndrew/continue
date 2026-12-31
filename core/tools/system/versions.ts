/** Whether a version is in a range as npm writes them. Undefined where it is no such range (a tag, an address). */
type V = [number, number, number];
const parse = (s: string): { v: V; parts: number } | undefined => {
  const m =
    /^v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:[-+.][\w.+-]*)?$/.exec(
      s.trim(),
    );
  if (!m) return undefined;
  const n = [m[1], m[2], m[3]]
    .filter((x) => x !== undefined && /^\d+$/.test(x))
    .map(Number);
  return { v: [n[0], n[1] ?? 0, n[2] ?? 0], parts: n.length };
};
const compare = (a: V, b: V) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
/** The first version that is not meant any more by `1.2`. */
const after = (v: V, parts: number): V =>
  parts >= 3
    ? [v[0], v[1], v[2] + 1]
    : parts === 2
      ? [v[0], v[1] + 1, 0]
      : [v[0] + 1, 0, 0];

type Test = (v: V) => boolean;
function comparator(s: string): Test | undefined {
  if (/^[xX*]?$/.test(s)) return () => true;
  const m = /^(\^|~>?|>=|<=|>|<|==?|)\s*(.+)$/.exec(s);
  const p = m && parse(m[2]);
  if (!p) return undefined;
  const { v, parts } = p;
  switch (m![1]) {
    case "^": {
      const end: V =
        v[0] > 0 || parts === 1
          ? [v[0] + 1, 0, 0]
          : v[1] > 0 || parts === 2
            ? [0, v[1] + 1, 0]
            : [0, 0, v[2] + 1];
      return (x) => compare(x, v) >= 0 && compare(x, end) < 0;
    }
    case "~":
    case "~>": {
      const end: V = parts === 1 ? [v[0] + 1, 0, 0] : [v[0], v[1] + 1, 0];
      return (x) => compare(x, v) >= 0 && compare(x, end) < 0;
    }
    case ">=":
      return (x) => compare(x, v) >= 0;
    case ">":
      return (x) =>
        parts < 3 ? compare(x, after(v, parts)) >= 0 : compare(x, v) > 0;
    case "<":
      return (x) => compare(x, v) < 0;
    case "<=":
      return (x) => compare(x, after(v, parts)) < 0;
    default:
      return (x) => compare(x, v) >= 0 && compare(x, after(v, parts)) < 0;
  }
}

export function satisfies(
  version: string | undefined,
  range: string,
): boolean | undefined {
  const v = version
    ? parse(/\d+(?:\.\d+){0,2}/.exec(version)?.[0] ?? "")
    : undefined;
  if (!v) return undefined;
  let any = false;
  for (const part of range.split("||")) {
    const spaced = part
      .trim()
      .replace(/(\^|~>?|[<>]=?|==?)\s+/g, "$1")
      .replace(/^(\S+)\s+-\s+(\S+)$/, ">=$1 <=$2");
    const tests = spaced.split(/[\s,]+/).map(comparator);
    if (tests.some((t) => !t)) return undefined;
    any ||= tests.every((t) => t!(v.v));
  }
  return any;
}
