import { scriptChain } from "./packageScripts";
import type { Command, ProjectFacts } from "../verification/verify";
import { maskSecrets, RUNNERS, ShownCommand, shownFolder } from "./plan";

/** Set for tests and checks, next to the variables the extension itself was started with. */
export const RUN_ENV = {
  CI: "1",
  FORCE_COLOR: "0",
  NO_COLOR: "1",
  // `npx jest` without jest in the project would download the newest one and run it
  npm_config_yes: "false",
};

const DATABASES =
  /^(typeorm|@prisma\/client|prisma|sequelize|knex|mongoose|mongodb|pg|mysql2?|mariadb|better-sqlite3|sqlite3|ioredis|redis|drizzle-orm|@mikro-orm\/core)$/;

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

function scopeOf(c: Command): string {
  const targets = c.targets ?? [];
  const only = c.filter ? ", only tests that match the filter" : "";
  if (targets.length === 0)
    return c.filter
      ? "All test files, only tests that match the filter"
      : c.runner
        ? "Full test suite"
        : "Everything the script runs";
  if (c.runner === "go") {
    return targets.length === 1 && targets[0] === "./..."
      ? `All packages${only}`
      : `${targets.length === 1 ? "One package" : plural(targets.length, "package")}${only}`;
  }
  const isFile = (t: string) => /\.[A-Za-z0-9]+$/.test(t);
  if (targets.every(isFile)) {
    const kinds = new Set(
      targets.map((t) =>
        /(?:^|[/._-])(e2e|integration|unit)(?=[/._-])/i
          .exec(t.slice(t.lastIndexOf("/") + 1))?.[1]
          .toLowerCase(),
      ),
    );
    const [kind] = kinds.size === 1 ? kinds : [];
    const file = `${kind ? `${kind} ` : ""}test file`;
    return `${targets.length === 1 ? `One ${file}` : plural(targets.length, file)}${only}`;
  }
  if (!targets.some(isFile))
    return `${targets.length === 1 ? "One folder" : plural(targets.length, "folder")}${only}`;
  return `${plural(targets.length, "file or folder", "files and folders")}${only}`;
}

const scriptsOf = (c: Command, f: ProjectFacts) =>
  scriptChain(f.pkg?.scripts, c.script, c.cmd);

function configOf(
  c: Command,
  f: ProjectFacts,
  text: string,
): string | undefined {
  const named =
    /(?:^|\s)(?:-c|--config|--configuration|--project)(?:=|\s+)["']?([^\s"']+)/.exec(
      text,
    )?.[1];
  if (named) return named;
  const file = (re: RegExp) => [...f.has].find((n) => re.test(n));
  switch (c.runner) {
    case "jest":
      return (
        file(/^jest\.config\.\w+$/) ??
        (f.pkg?.jest ? "package.json" : undefined)
      );
    case "vitest":
      return file(/^vitest\.config\.\w+$/) ?? file(/^vite\.config\.\w+$/);
    case "pytest":
      return file(/^pytest\.ini$/) ?? file(/^tox\.ini$/);
    default:
      return undefined;
  }
}

function effectsOf(
  c: Command,
  f: ProjectFacts,
  text: string,
  tests: boolean,
): string[] {
  const out: string[] = [];
  const flag =
    /(?:^|\s)(-u|--updateSnapshot|--update-snapshots?|--update)(?=\s|=|$)/.exec(
      text,
    )?.[1];
  if (flag) out.push(`Writes snapshots (${flag})`);
  else if (
    (c.runner === "jest" || c.runner === "vitest") &&
    !/--ci=false|--no-ci|\bCI=/.test(text)
  )
    out.push("Writes no new snapshots (it runs with CI=1)");
  if (
    /(?:^|\s)--(?:coverage|cov)\b(?!=false)/.test(text) ||
    /"collectCoverage":true/.test(JSON.stringify(f.pkg?.jest ?? {}))
  )
    out.push("Writes a coverage report");
  if (/(?:^|\s)--fix\b/.test(text)) out.push("Changes files (--fix)");
  if (c.cmd === "cargo") out.push("Compiles the crate into target/");
  if (!tests && c.script === "build")
    out.push("Writes the output of the build");
  if (tests) {
    const db = (f.pkg?.deps ?? []).filter((d) => DATABASES.test(d));
    if (db.length)
      out.push(
        `The project uses a database (${db.slice(0, 4).join(", ")}). It is not known whether these tests connect to one, or to which.`,
      );
  }
  return out;
}

/** What there is to say about a command before it runs, from the command and the project alone. */
export function showCommand(
  c: Command,
  f: ProjectFacts,
  cwd: string,
  tests: boolean,
  notes: string[],
): ShownCommand {
  const { text, masked } = maskSecrets(c.label);
  const scripts = scriptsOf(c, f);
  return {
    command: text,
    ...(masked ? { masked } : {}),
    cwd: shownFolder(cwd, cwd),
    env: Object.entries(RUN_ENV).map(([k, v]) => `${k}=${v}`),
    ...(scripts.length
      ? { scripts: scripts.map(({ raw: _, ...s }) => s) }
      : {}),
    effects: effectsOf(c, f, allText(c, f), tests),
    effectsKnown: false,
    notes,
  };
}

const allText = (c: Command, f: ProjectFacts) =>
  [c.label, ...scriptsOf(c, f).map((s) => s.raw)].join(" ");

/** The same for tests, with what is known of the runner. */
export function showTests(
  c: Command,
  f: ProjectFacts,
  cwd: string,
  notes: string[],
) {
  const config = configOf(c, f, allText(c, f));
  return {
    ...showCommand(c, f, cwd, true, notes),
    runner: c.runner
      ? RUNNERS[c.runner]
      : `Not recognised (script "${c.script}")`,
    scope: scopeOf(c),
    ...(c.targets?.length ? { targets: c.targets } : {}),
    ...(c.filter ? { filter: c.filter } : {}),
    ...(f.pkg?.name ? { project: f.pkg.name } : {}),
    ...(config ? { config } : {}),
  };
}
