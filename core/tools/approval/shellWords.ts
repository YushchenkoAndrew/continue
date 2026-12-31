import { parse } from "shell-quote";

/** Words in front of the program that is really started. */
const BEFORE = new Set([
  "sudo",
  "doas",
  "env",
  "time",
  "nohup",
  "exec",
  "command",
  "cross-env",
  "npx",
  "bunx",
  "pnpx",
]);

export interface ShellStep {
  words: string[];
  /** Operators that write a file, e.g. ">". */
  writes: string[];
  /** What stands before it: "&&", "|", ";" ... nothing for the first. */
  after?: string;
}

/** A line break ends a command as ";" does, unless it is quoted or escaped. */
function onOneLine(command: string): string {
  let quote = "";
  let out = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "\\" && quote !== "'") {
      const next = command[++i] ?? "";
      out += next === "\n" ? " " : c + next;
      continue;
    }
    if (quote ? c === quote : c === "'" || c === '"') quote = quote ? "" : c;
    // behind an operator it goes on
    if (c === "\n" && !quote) out += /(?:&&|\|\|?|;)\s*$/.test(out) ? " " : ";";
    else out += c;
  }
  return out;
}

const MOST_BRACKETS = 1000;

/** The programs of a command line, one after the other; undefined when it cannot be read. */
export function shellSteps(command: string): ShellStep[] | undefined {
  // reading it would take minutes, and it is no command that anybody meant
  if (command.split("(").length > MOST_BRACKETS) return undefined;
  let words: (
    string | { op: string; pattern?: string } | { comment: string }
  )[];
  try {
    words = parse(
      onOneLine(command.trim()),
      (name) => `$${name}`,
    ) as typeof words;
  } catch {
    return undefined;
  }
  const steps: ShellStep[] = [];
  let step: ShellStep = { words: [], writes: [] };
  const end = (after?: string) => {
    if (step.words.length) steps.push(step);
    step = { words: [], writes: [], ...(after ? { after } : {}) };
  };
  for (const w of words) {
    if (typeof w === "string") step.words.push(w);
    else if ("comment" in w) continue;
    else if (w.op === "glob") step.words.push(w.pattern ?? "*");
    else if (/^>>?|^>&$|^&>/.test(w.op)) {
      if (w.op !== ">&") step.writes.push(w.op);
      step.words.push(w.op);
    } else if (w.op === "<") step.words.push(w.op);
    else end(w.op);
  }
  end();
  return steps;
}

/** The program a step starts, without what stands in front of it. */
export function programOf(words: string[]): {
  program: string;
  args: string[];
  admin: boolean;
} {
  let i = 0;
  let admin = false;
  while (i < words.length && (/^\w+=/.test(words[i]) || BEFORE.has(words[i]))) {
    if (words[i] === "sudo" || words[i] === "doas") admin = true;
    i++;
  }
  return {
    program: (words[i] ?? "").split(/[\\/]/).pop()!,
    args: words.slice(i + 1),
    admin,
  };
}

/**
 * The steps without a `cd` at the start, and the folder it goes to when that is a plain path.
 * `dir` is undefined when it cannot be told where the rest runs.
 */
export function withoutCd(steps: ShellStep[]): {
  steps: ShellStep[];
  dir: string | undefined;
} {
  const [first, ...rest] = steps;
  const { program, args } = first
    ? programOf(first.words)
    : { program: "", args: [] };
  if (program !== "cd") {
    const later = rest.some((s) => programOf(s.words).program === "cd");
    return { steps, dir: later ? undefined : "" };
  }
  const plain =
    args.length === 1 && !/[$~*?`]/.test(args[0]) && args[0] !== "-";
  const again = rest.some((s) => programOf(s.words).program === "cd");
  return {
    steps: rest,
    dir: plain && !again && rest[0]?.after === "&&" ? args[0] : undefined,
  };
}
