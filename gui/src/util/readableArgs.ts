import { maskSecrets } from "core/tools/approval/plan";

/**
 * Arguments of a tool nothing is known about, to be read by a person: names as words, lists as
 * lines, objects as indented lines. Nothing is left out but what is empty.
 */
export interface ReadableArg {
  name: string;
  text: string;
  masked: number;
}

const SECRET_NAME = /pass(word|wd)?$|secret|token|api_?key|credential/i;

const words = (key: string) => {
  const w = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return w.charAt(0).toUpperCase() + w.slice(1);
};
const isEmpty = (v: unknown): boolean =>
  v === undefined ||
  v === null ||
  v === "" ||
  (typeof v === "object" && Object.values(v).every(isEmpty));

function lines(v: unknown, indent = "", key = ""): string {
  if (SECRET_NAME.test(key) && typeof v === "string") return "•••";
  if (Array.isArray(v))
    return v
      .filter((x) => !isEmpty(x))
      .map((x) =>
        typeof x === "object"
          ? `${indent}• ${lines(x, `${indent}  `).trimStart()}`
          : `${indent}${v.length > 1 ? "• " : ""}${String(x)}`,
      )
      .join("\n");
  if (v && typeof v === "object")
    return Object.entries(v)
      .filter(([, x]) => !isEmpty(x))
      .map(([k, x]) =>
        x && typeof x === "object"
          ? `${indent}${words(k)}:\n${lines(x, `${indent}  `)}`
          : `${indent}${words(k)}: ${lines(x, "", k)}`,
      )
      .join("\n");
  return typeof v === "boolean" ? (v ? "yes" : "no") : String(v);
}

export function readableArgs(args: unknown): ReadableArg[] {
  if (!args || typeof args !== "object") return [];
  return Object.entries(args)
    .filter(([, v]) => !isEmpty(v))
    .map(([k, v]) => {
      const { text, masked } = maskSecrets(lines(v, "", k));
      return {
        name: words(k),
        text,
        masked: masked + (text === "•••" ? 1 : 0),
      };
    });
}
