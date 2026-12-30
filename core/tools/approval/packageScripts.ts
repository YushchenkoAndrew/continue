import { maskSecrets } from "./plan";
import { programOf, type ShellStep } from "./shellWords";

type Scripts = Record<string, string> | undefined;

export interface StartedScript {
  name: string;
  when?: "before" | "after";
  /** As it stands in package.json: for the comparison, not for the screen. */
  raw: string;
  text: string;
}

/** The scripts of package.json that are started: the named one, and what goes around it. */
export function scriptChain(
  all: Scripts,
  name: string | undefined,
  manager: string,
): StartedScript[] {
  if (!name || !all?.[name]) return [];
  const always = manager === "npm" || manager === "bun";
  return [`pre${name}`, name, `post${name}`]
    .filter((n) => all[n])
    .map((n) => ({
      name:
        n === name || always
          ? n
          : `${n} (only if ${manager} is set up to run it)`,
      ...(n === name
        ? {}
        : {
            when: n.startsWith("pre")
              ? ("before" as const)
              : ("after" as const),
          }),
      raw: all[n],
      text: maskSecrets(all[n]).text,
    }));
}

const MANAGER = /^(npm|pnpm|yarn|bun)$/;
const DIRECT = new Set(["test", "start", "stop", "restart"]);

/** Which script a command starts, when it is one of the package in its own folder. */
function scriptOf(
  words: string[],
): { manager: string; name: string } | undefined {
  const { program: manager, args } = programOf(words);
  if (!MANAGER.test(manager)) return undefined;
  const [first, second] = args.filter((a) => !/^(-s|--silent)$/.test(a));
  // another option in front can mean another package (-w, -C, --prefix, --filter)
  if (first === "run" || first === "run-script")
    return second && !second.startsWith("-")
      ? { manager, name: second }
      : undefined;
  if (first && DIRECT.has(first) && !(manager === "bun" && first === "test"))
    return { manager, name: first };
  // these also run a script by its name alone
  return first && /^(yarn|pnpm)$/.test(manager) && /^[\w:.-]+$/.test(first)
    ? { manager, name: first }
    : undefined;
}

/** The scripts of the project that a command line starts. package.json is only read for one. */
export async function startedScripts(
  steps: ShellStep[],
  read: () => Promise<Scripts>,
): Promise<StartedScript[]> {
  const wanted = steps.flatMap((s) => scriptOf(s.words) ?? []);
  if (!wanted.length) return [];
  // "npm run build --workspace a", "npm run build -w a": not the one in this folder
  if (
    steps.some((s) => {
      const end = s.words.indexOf("--");
      return s.words
        .slice(0, end === -1 ? undefined : end)
        .some((w) =>
          /^(-w|-ws|-C|-F|--workspaces?|--prefix|--filter|--dir|--cwd)(=|$)/.test(
            w,
          ),
        );
    })
  )
    return [];
  const all = await read();
  const seen = new Set<string>();
  return wanted
    .flatMap((w) => scriptChain(all, w.name, w.manager))
    .filter((s) => !seen.has(s.name) && !!seen.add(s.name));
}
