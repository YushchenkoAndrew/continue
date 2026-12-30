import type { InstallFacts } from "./plan";
import { programOf, ShellStep } from "./shellWords";

const LOCKS: Record<string, string[]> = {
  npm: ["package-lock.json", "npm-shrinkwrap.json"],
  pnpm: ["pnpm-lock.yaml"],
  yarn: ["yarn.lock"],
  bun: ["bun.lock", "bun.lockb"],
};
const ADDS: Record<string, RegExp> = {
  npm: /^(install|i|add|in|ins|isntall)$/,
  pnpm: /^(add|install|i)$/,
  yarn: /^(add|install)$/,
  bun: /^(add|install|i|a)$/,
  pip: /^install$/,
  pip3: /^install$/,
  uv: /^add$/,
  poetry: /^add$/,
  cargo: /^add$/,
  go: /^get$/,
};
/** Options that are followed by a value, so that word is no package. They differ by manager. */
const WITH_VALUE: Record<string, RegExp> = {
  npm: /^(-w|--workspace|--prefix|--registry|--tag)$/,
  pnpm: /^(--filter|-F|-C|--dir|--registry|--tag)$/,
  yarn: /^(--registry|--cwd)$/,
  bun: /^(--registry|--cwd|--filter)$/,
  pip: /^(-r|--requirement|-e|--editable|-c|--constraint|-i|--index-url|--extra-index-url|-t|--target)$/,
  uv: /^(--group|--index|--package|-r|--requirements)$/,
  poetry: /^(-G|--group|--source|--python|-E|--extras)$/,
  cargo:
    /^(-F|--features|-p|--package|--registry|--path|--git|--branch|--tag|--rev|--rename)$/,
};

/** `@scope/name@^1.2` or `name==1.2` into name and version; what the word does not say is left out. */
export function packageOf(word: string): { name: string; version?: string } {
  const npm = /^(@?[^@=<>~!\s]+)@(.+)$/.exec(word);
  if (npm) return { name: npm[1], version: npm[2] };
  const py = /^([\w.-]+(?:\[[^\]]*\])?)((?:==|>=|<=|~=|!=|>|<).+)$/.exec(word);
  return py ? { name: py[1], version: py[2] } : { name: word };
}

export interface ProjectFolder {
  /** Names in the folder the command runs in; undefined when it is not known. */
  names?: ReadonlySet<string>;
  /** Scripts of its package.json. */
  scripts?: Record<string, string>;
}

/** Facts about a command that is one installation and nothing else. */
export async function installFacts(
  steps: ShellStep[],
  /** Only read when the command does install something. */
  readFolder: () => Promise<ProjectFolder>,
): Promise<
  | {
      facts: InstallFacts;
      effects: string[];
      scripts: { name: string; text: string }[];
    }
  | undefined
> {
  if (steps.length !== 1 || steps[0].writes.length) return undefined;
  let { program: manager, args } = programOf(steps[0].words);
  if (
    /^python3?$/.test(manager) &&
    args[0] === "-m" &&
    /^pip/.test(args[1] ?? "")
  ) {
    manager = args[1];
    args = args.slice(2);
  }
  const at = args.findIndex((a) => !a.startsWith("-"));
  const verb = at === -1 ? "" : args[at];
  const yarnAll = manager === "yarn" && !verb;
  const ci = verb === "ci" && (manager === "npm" || manager === "pnpm");
  if (!ADDS[manager] || !(ADDS[manager].test(verb) || yarnAll || ci))
    return undefined;
  const folder = await readFolder();

  const rest = at === -1 ? args : args.slice(at + 1);
  const packages: { name: string; version?: string }[] = [];
  const valued = WITH_VALUE[manager.replace(/3$/, "")];
  rest.forEach((a, i) => {
    if (a.startsWith("-") || valued?.test(rest[i - 1] ?? "")) return;
    packages.push(packageOf(a));
  });
  const has = (...f: string[]) => f.some((x) => args.includes(x));
  const node = manager in LOCKS;
  const global = has("-g", "--global");
  const effects: string[] = [];
  const scripts: { name: string; text: string }[] = [];

  if (global)
    effects.push("Installs for your user account, outside of this project");
  else if (node) {
    const lock = LOCKS[manager].find((l) => folder.names?.has(l));
    const frozen = ci || has("--frozen-lockfile", "--immutable");
    if (frozen)
      effects.push(
        "Replaces node_modules; package.json and the lockfile stay as they are",
      );
    else if (!packages.length)
      effects.push(
        `Changes node_modules, and ${lock ?? "the lockfile"} if it is out of date`,
      );
    else if (has("--no-save"))
      effects.push("Changes node_modules only (--no-save)");
    else
      effects.push(
        `Changes package.json, ${lock ?? (folder.names ? `${LOCKS[manager][0]} (new)` : "the lockfile")} and node_modules`,
      );
  } else if (manager === "cargo") effects.push("Changes Cargo.toml");
  else if (manager === "go") effects.push("Changes go.mod and go.sum");
  else if (manager === "poetry" || manager === "uv")
    effects.push(`Changes pyproject.toml, ${manager}.lock and the environment`);
  else effects.push("Changes the Python environment that is active");

  if (!has("--offline"))
    effects.push(
      "Loads packages over the network, if they are not in the cache",
    );
  if ((manager === "npm" || manager === "yarn") && !has("--ignore-scripts"))
    effects.push("Packages can run install scripts of their own");
  // npm runs these scripts of the project itself only when everything is installed
  if (node && !packages.length && !global && !has("--ignore-scripts"))
    for (const n of ["preinstall", "install", "postinstall", "prepare"])
      if (folder.scripts?.[n])
        scripts.push({ name: n, text: folder.scripts[n] });

  return {
    facts: {
      manager,
      packages,
      ...(has("-D", "--save-dev", "--dev", "-d") && node ? { dev: true } : {}),
      ...(global ? { global } : {}),
    },
    effects,
    scripts,
  };
}
