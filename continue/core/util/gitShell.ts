import { BuiltInToolNames as T } from "../tools/builtIn";

/**
 * Recognises a shell command that only inspects Git in a way the built-in git_* tools cover, so it
 * can be turned into those calls. Deliberately narrow: an unknown flag, pipe, redirect or any
 * other program means "not covered", and the command is left to the terminal.
 */

export interface NativeGitCall {
  name: string;
  args: Record<string, unknown>;
}

/** Words and operators of a command line; undefined for syntax that is not understood. */
function tokenize(command: string): (string | { op: string })[] | undefined {
  const text = command
    .replace(/(^|\s)2>\s*(\/dev\/null|&1)(?=$|[\s;&|])/g, "$1")
    .replace(/\\\r?\n/g, " ");
  const out: (string | { op: string })[] = [];
  let word: string | undefined;
  const flush = () => {
    if (word !== undefined) out.push(word);
    word = undefined;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const end = text.indexOf(c, i + 1);
      if (end < 0) return undefined;
      const quoted = text.slice(i + 1, end);
      if (c === '"' && /[$`\\]/.test(quoted)) return undefined;
      word = (word ?? "") + quoted;
      i = end;
    } else if (c === " " || c === "\t" || c === "\r") {
      flush();
    } else if (c === "\n" || c === ";") {
      flush();
      out.push({ op: ";" });
    } else if (c === "&" || c === "|") {
      flush();
      if (text[i + 1] === c) {
        out.push({ op: c + c });
        i++;
      } else if (c === "|") {
        out.push({ op: "|" });
      } else {
        return undefined; // background job
      }
    } else if ("<>`$(){}\\".includes(c)) {
      return undefined;
    } else {
      word = (word ?? "") + c;
    }
  }
  flush();
  return out;
}

interface Parsed {
  flags: string[];
  values: string[];
  paths: string[];
}

function split(args: string[]): Parsed {
  const sep = args.indexOf("--");
  const head = sep < 0 ? args : args.slice(0, sep);
  return {
    flags: head.filter((a) => a.startsWith("-")),
    values: head.filter((a) => !a.startsWith("-")),
    paths: sep < 0 ? [] : args.slice(sep + 1),
  };
}

const only = (flags: string[], allowed: RegExp) =>
  flags.every((f) => allowed.test(f));

/** `A..B` / `A...B` / `A` as from/to arguments. */
function range(spec: string): Record<string, unknown> {
  const m = /^(.+?)(\.{2,3})(.*)$/.exec(spec);
  if (!m) return { from: spec };
  return {
    from: m[1],
    to: m[3] || "HEAD",
    ...(m[2] === "..." ? { merge_base: true } : {}),
  };
}

function gitLog(args: string[]): NativeGitCall | undefined {
  const out: Record<string, unknown> = {};
  // options that take their value as the next word
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-n" || a === "--max-count") {
      if (!/^\d+$/.test(args[i + 1] ?? "")) return undefined;
      out.limit = Number(args[++i]);
    } else rest.push(a);
  }
  const p = split(rest);
  for (const f of p.flags) {
    let m: RegExpExecArray | null;
    if ((m = /^(?:-n?|--max-count=)(\d+)$/.exec(f))) out.limit = Number(m[1]);
    else if (f === "--all") out.all_branches = true;
    else if ((m = /^--(?:since|after)=(.+)$/.exec(f))) out.since = m[1];
    else if ((m = /^--(?:until|before)=(.+)$/.exec(f))) out.until = m[1];
    else if ((m = /^--author=(.+)$/.exec(f))) out.author = m[1];
    else if ((m = /^--grep=(.+)$/.exec(f))) out.grep = m[1];
    else if (
      !/^(--oneline|--graph|--decorate(=\w+)?|--no-decorate|--abbrev-commit|--no-color|-i|--(pretty|format|date)=.*)$/.test(
        f,
      )
    )
      return undefined;
  }
  if (p.values.length > 1 || p.paths.length > 1) return undefined;
  if (p.values[0]?.includes("..")) return undefined;
  if (p.values[0]) out.ref = p.values[0];
  if (p.paths[0]) out.path = p.paths[0];
  return { name: T.GitLog, args: out };
}

function gitDiff(args: string[]): NativeGitCall | undefined {
  const p = split(args);
  if (
    !only(
      p.flags,
      /^(--staged|--cached|--stat|--name-only|--name-status|--no-color|--merge-base)$/,
    )
  )
    return undefined;
  if (p.values.length > 2 || p.paths.length > 1) return undefined;
  const staged = p.flags.some((f) => f === "--staged" || f === "--cached");
  const namesOnly = p.flags.some((f) => /^--(stat|name-)/.test(f));
  const out: Record<string, unknown> = {};
  if (p.values.length === 2) {
    out.from = p.values[0];
    out.to = p.values[1];
  } else if (p.values[0] && p.values[0] !== "HEAD") {
    Object.assign(out, range(p.values[0]));
  }
  if (p.flags.includes("--merge-base")) out.merge_base = true;
  if (p.paths[0]) out.path = p.paths[0];
  if (staged) out.staged = true;
  else if (!p.values.length) out.unstaged = true;
  if (namesOnly) {
    if (out.from) return { name: T.GitChangedFiles, args: out };
    out.patch = false;
  }
  return { name: T.GitDiff, args: out };
}

function gitShow(args: string[]): NativeGitCall | undefined {
  const p = split(args);
  if (
    !only(
      p.flags,
      /^(--stat|--name-only|--name-status|--oneline|--no-color|-s|--no-patch|-p|--patch)$/,
    )
  )
    return undefined;
  if (p.values.length > 1 || p.paths.length > 1) return undefined;
  if (p.values[0]?.includes(":")) return undefined; // a file at a revision
  const out: Record<string, unknown> = {};
  if (p.values[0]) out.rev = p.values[0];
  if (p.paths[0]) out.path = p.paths[0];
  if (!p.flags.some((f) => /^(--stat|--name-|-s$|--no-patch)/.test(f)))
    out.patch = true;
  return { name: T.GitShow, args: out };
}

function gitBlame(args: string[]): NativeGitCall | undefined {
  const out: Record<string, unknown> = { start_line: 1 };
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("-L")) {
      const spec = a.length > 2 ? a.slice(2) : (args[++i] ?? "");
      const m = /^(\d+),(\+?)(\d+)$/.exec(spec);
      if (!m) return undefined;
      out.start_line = Number(m[1]);
      out.end_line = m[2] ? Number(m[1]) + Number(m[3]) - 1 : Number(m[3]);
    } else if (a === "--" || a === "-w") continue;
    else if (a.startsWith("-")) return undefined;
    else files.push(a);
  }
  if (files.length !== 1) return undefined;
  out.path = files[0];
  return { name: T.GitBlame, args: out };
}

function toCall(sub: string, args: string[]): NativeGitCall | undefined {
  const p = split(args);
  switch (sub) {
    case "status":
      return only(
        p.flags,
        /^(-s|-b|-sb|--short|--branch|--long|--porcelain(=v\d)?|-u(no|all|normal)?)$/,
      ) && !p.values.length
        ? { name: T.GitStatus, args: {} }
        : undefined;
    case "branch":
      return only(
        p.flags,
        /^(-a|-r|-v|-vv|-av|-avv|--all|--remotes|--list|--verbose|--show-current|--no-color)$/,
      ) && !p.values.length
        ? { name: T.GitBranches, args: {} }
        : undefined;
    case "rev-parse":
      return args.join(" ") === "--abbrev-ref HEAD"
        ? { name: T.GitBranches, args: {} }
        : undefined;
    case "log":
      return gitLog(args);
    case "diff":
      return gitDiff(args);
    case "show":
      return gitShow(args);
    case "blame":
      return gitBlame(args);
    default:
      return undefined;
  }
}

export function nativeGitCalls(command: string): NativeGitCall[] | undefined {
  const tokens = tokenize(command);
  if (!tokens) return undefined;
  const commands: { words: string[]; piped: boolean }[] = [
    { words: [], piped: false },
  ];
  for (const t of tokens) {
    if (typeof t === "string") commands[commands.length - 1].words.push(t);
    else commands.push({ words: [], piped: t.op === "|" });
  }

  const calls: NativeGitCall[] = [];
  let repo: string | undefined;
  for (const { words, piped } of commands) {
    if (!words.length) continue;
    const [program, ...args] = words;
    if (piped) {
      // `| head -20` shortens a log; any other filter changes what is asked for
      const last = calls[calls.length - 1];
      if (program === "cat" && !args.length) continue;
      const m = /^head(?: -n ?| -)(\d+)$/.exec(words.join(" "));
      if (!m || last?.name !== T.GitLog) return undefined;
      last.args.limit ??= Number(m[1]);
      continue;
    }
    if (program === "cd") {
      if (args[0] && args[0] !== ".") repo = args[0];
      continue;
    }
    if (program === "echo") continue;
    if (program !== "git") return undefined;
    let i = 0;
    while (args[i] === "--no-pager" || args[i] === "-C") {
      if (args[i] === "-C") repo = args[++i];
      i++;
    }
    const call = toCall(args[i] ?? "", args.slice(i + 1));
    if (!call) return undefined;
    if (repo) call.args.repo = repo;
    calls.push(call);
  }
  return calls.length ? calls : undefined;
}

/** The user asked for the command itself, so the terminal is what they want. */
export function userAsksForShell(text: string): boolean {
  return /\b(terminal|shell|bash|command[- ]?line|cli)\b|`git |\b(run|execute)\b[^.?!\n]{0,40}\b(git|command)\b/i.test(
    text,
  );
}

export function gitRedirectMessage(calls: NativeGitCall[]): string {
  const list = calls
    .map((c) => `${c.name} ${JSON.stringify(c.args)}`)
    .join("; ");
  return `Not run: the built-in Git tools do this. Call ${list}. They find the repository themselves. If they cannot give you what you need, send the same command again and it will run.`;
}
