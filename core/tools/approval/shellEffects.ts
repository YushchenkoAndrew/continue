import { programOf, shellSteps } from "./shellWords";

/**
 * What a shell command does to files or to the outside, as far as its words say it beyond doubt.
 * `known` is true only when every program in it is one that just prints something.
 */

const PRINTS = new Set(
  "ls pwd echo printf cat head tail wc sort uniq cut grep egrep rg which whereis type uname whoami date tree file stat du df ps env printenv true false basename dirname realpath jq diff cmp".split(
    " ",
  ),
);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const DATABASE = new Set([
  "psql",
  "mysql",
  "mariadb",
  "mongosh",
  "mongo",
  "sqlite3",
  "redis-cli",
  "createdb",
  "dropdb",
  "pg_restore",
]);

export function shellEffects(command: string): {
  effects: string[];
  known: boolean;
} {
  const effects = new Set<string>();
  let known = true;
  const list = shellSteps(command);
  if (!list) return { effects: [], known: false };
  // what a substitution or a second language line does is not looked at
  if (/\$\(|`|<<|\beval\b|\bxargs\b|-exec\b/.test(command)) known = false;

  const judge = (w: string[]) => {
    const { program, args: rest, admin } = programOf(w);
    if (admin) effects.add("Runs with administrator rights (sudo)");
    const verb = rest.find((r) => !r.startsWith("-")) ?? "";
    const has = (...flags: string[]) => flags.some((f) => rest.includes(f));

    if (!program || program === "cd") return;
    if (
      PRINTS.has(program) &&
      !(program === "sort" && /(^| )-\w*o/.test(rest.join(" ")))
    )
      return;
    if (
      program === "git" &&
      /^(status|log|diff|show|blame|rev-parse|ls-files)$/.test(verb)
    )
      return;
    known = false;
    if (/^(rm|rmdir|unlink|shred|del|erase|rd|Remove-Item)$/i.test(program))
      effects.add(`Deletes files (${program})`);
    else if (program === "find" && has("-delete"))
      effects.add("Deletes files (find -delete)");
    else if (
      /^(mv|cp|mkdir|touch|tee|chmod|chown|ln|install|rsync|patch|truncate|dd)$/.test(
        program,
      )
    )
      effects.add(`Changes files (${program})`);
    else if (program === "sed" && rest.some((r) => /^(-i|--in-place)/.test(r)))
      effects.add("Changes files (sed -i)");
    else if (program === "git") {
      if (verb === "push") effects.add("Sends commits to a remote (git push)");
      else if (/^(fetch|clone|pull)$/.test(verb))
        effects.add(`Loads from a remote (git ${verb})`);
      else if (verb === "clean" || (verb === "reset" && has("--hard")))
        effects.add(
          `Discards local changes (git ${verb}${verb === "reset" ? " --hard" : ""})`,
        );
      else if (verb === "restore" || (verb === "checkout" && has("--", ".")))
        effects.add(`Can discard local changes (git ${verb})`);
      else if (verb) effects.add(`Can change the repository (git ${verb})`);
    } else if (PACKAGE_MANAGERS.has(program)) {
      if (
        /^(install|i|ci|add|update|upgrade|remove|uninstall)$/.test(verb) ||
        (program === "yarn" && !verb)
      )
        effects.add("Loads packages and changes node_modules");
      else if (verb === "publish") effects.add("Publishes a package");
    } else if (/^pip3?$/.test(program) && verb === "install")
      effects.add("Loads and installs packages (pip)");
    else if (/^(curl|wget|Invoke-WebRequest|ssh|scp|gh)$/.test(program))
      effects.add(`Connects to another computer (${program})`);
    else if (DATABASE.has(program))
      effects.add(`Works on a database (${program})`);
    else if (
      /^(docker|podman|docker-compose|kubectl|helm|terraform|systemctl|nixos-rebuild)$/.test(
        program,
      )
    )
      effects.add(`Can change services or containers (${program})`);
    else if (/^(kill|pkill|killall)$/.test(program))
      effects.add(`Ends processes (${program})`);
  };

  for (const step of list) {
    for (const op of step.writes) effects.add(`Writes a file (${op})`);
    judge(step.words);
  }
  return { effects: [...effects], known: known && effects.size === 0 };
}
