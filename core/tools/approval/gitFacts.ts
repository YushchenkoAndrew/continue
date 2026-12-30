import * as fs from "node:fs";
import * as path from "node:path";
import { runGit } from "../../git/gitCore";
import type { GitFacts } from "./plan";
import { programOf, ShellStep } from "./shellWords";

/** What only looks; a command of these alone is shown as an ordinary command. */
const READS =
  /^(status|log|diff|show|blame|rev-parse|ls-files|shortlog|describe|grep)$/;

const valueOf = (args: string[], ...names: string[]): string[] => {
  const out: string[] = [];
  args.forEach((a, i) => {
    for (const n of names) {
      if (a === n && args[i + 1] !== undefined) out.push(args[i + 1]);
      else if (n.startsWith("--") && a.startsWith(`${n}=`))
        out.push(a.slice(n.length + 1));
      // -m"text", and -am "text" for -a -m
      else if (
        /^-\w$/.test(n) &&
        new RegExp(`^-[a-zA-Z]+${n[1]}$`).test(a) &&
        a !== n &&
        args[i + 1] !== undefined
      )
        out.push(args[i + 1]);
    }
  });
  return out;
};
const short = (args: string[], letter: string) =>
  args.some((a) => new RegExp(`^-[a-zA-Z]*${letter}`).test(a));

interface GitAction {
  text: string;
  effect?: string;
}

/** The action of one git command in words, from its own words. */
function actionOf(sub: string, args: string[]): GitAction {
  const plain = args.filter((a) => !a.startsWith("-"));
  const has = (...f: string[]) => f.some((x) => args.includes(x));
  const [a, b] = plain;
  switch (sub) {
    case "add":
      return { text: "Stage files" };
    case "commit":
      return has("--amend")
        ? {
            text: "Replace the last commit (--amend)",
            effect: "Rewrites the last commit of the branch",
          }
        : { text: "Create commit", effect: "Adds a commit to the branch" };
    case "push": {
      const to = a ? ` to ${a}${b ? ` (${b})` : ""}` : " to its remote";
      const force =
        has("--force", "--force-with-lease") ||
        short(args, "f") ||
        plain.some((x) => x.startsWith("+"));
      return {
        text: `Push${to}${force ? " by force" : ""}`,
        effect:
          has("--delete") || short(args, "d")
            ? "Deletes a branch or tag on the remote"
            : force
              ? "Can overwrite commits on the remote"
              : "Sends commits to the remote, where others see them",
      };
    }
    case "pull":
      return {
        text: `Pull${a ? ` from ${a}${b ? ` (${b})` : ""}` : ""}`,
        effect: "Loads commits and changes the working tree",
      };
    case "fetch":
      return {
        text: `Fetch${a ? ` from ${a}` : ""}`,
        effect: "Loads commits; files stay as they are",
      };
    case "checkout":
    case "switch": {
      const [name] = valueOf(args, "-b", "-B", "-c", "-C", "--create");
      if (name) return { text: `Create branch ${name} and switch to it` };
      if (has("--") || a === ".")
        return {
          text: "Restore files",
          effect: "Discards changes that are not committed in these files",
        };
      return {
        text: a ? `Switch to ${a}` : "Switch branch",
        effect: "Changes the files of the working tree",
      };
    }
    case "restore":
      return has("--staged") || short(args, "S")
        ? { text: "Unstage files" }
        : {
            text: "Restore files",
            effect: "Discards changes that are not committed in these files",
          };
    case "reset":
      return has("--hard")
        ? {
            text: `Reset to ${a ?? "HEAD"} (--hard)`,
            effect: "Discards all changes that are not committed",
          }
        : {
            text: `Reset${a ? ` to ${a}` : ""}`,
            effect: "Changes the index or the branch; files stay as they are",
          };
    case "clean":
      return short(args, "n") || has("--dry-run")
        ? { text: "List untracked files" }
        : {
            text: "Delete untracked files",
            effect:
              "Deletes files that Git does not know. They cannot be restored",
          };
    case "branch":
      return short(args, "d") || short(args, "D") || has("--delete")
        ? {
            text: `Delete branch ${a ?? ""}`.trim(),
            effect: "Deletes a local branch",
          }
        : short(args, "m")
          ? { text: `Rename branch to ${b ?? a ?? ""}`.trim() }
          : { text: a ? `Create branch ${a}` : "List branches" };
    case "merge":
      return {
        text: a ? `Merge ${a}` : "Merge",
        effect: "Changes the branch and the working tree",
      };
    case "rebase":
      return {
        text: `Rebase${a ? ` onto ${a}` : ""}`,
        effect: "Rewrites the commits of the branch",
      };
    case "cherry-pick":
      return {
        text: `Apply commit ${a ?? ""}`.trim(),
        effect: "Adds a commit to the branch",
      };
    case "revert":
      return {
        text: `Revert commit ${a ?? ""}`.trim(),
        effect: "Adds a commit to the branch",
      };
    case "stash":
      return !a || a === "push" || a === "save"
        ? {
            text: "Stash changes",
            effect:
              "Takes changes that are not committed out of the working tree",
          }
        : a === "drop" || a === "clear"
          ? {
              text: "Delete stashed changes",
              effect: "Deletes stashed changes",
            }
          : { text: `Stash: ${a}` };
    case "tag":
      return { text: a ? `Create tag ${a}` : "List tags" };
    case "rm":
      return { text: "Delete files and stage it", effect: "Deletes files" };
    case "mv":
      return { text: "Rename a file and stage it", effect: "Renames files" };
    default:
      return { text: `git ${sub}` };
  }
}

const MAX_FILES = 50;
const OPS: Record<string, string> = {
  A: "new",
  D: "deleted",
  R: "renamed",
  "?": "new",
};

/** Files the commit will contain, as Git has them now. Only read, nothing is refreshed. */
async function commitFiles(
  dir: string,
  steps: { sub: string; args: string[] }[],
): Promise<GitFacts["files"]> {
  const { stdout, truncated } = await runGit(
    ["status", "--porcelain", "-z", "--untracked-files=all"],
    { cwd: dir },
  );
  if (truncated) return undefined;
  const at = steps.findIndex((s) => s.sub === "commit");
  const commit = steps[at];
  const all = short(commit.args, "a") || commit.args.includes("--all");
  const added = steps.slice(0, at).filter((s) => s.sub === "add");
  const everything = added.some((s) =>
    s.args.some((x) => x === "." || x === "-A" || x === "--all"),
  );
  const paths = added
    .flatMap((s) => s.args.filter((x) => !x.startsWith("-")))
    .map((x) => x.replace(/^\.\//, "").replace(/\/$/, ""));
  if (paths.some((x) => /[*?[]/.test(x))) return undefined;
  const root = (
    await runGit(["rev-parse", "--show-prefix"], { cwd: dir })
  ).stdout.trim();
  const out: { path: string; op?: string }[] = [];
  const parts = stdout.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const m = /^(.)(.) ([\s\S]+)$/.exec(parts[i]);
    if (!m) continue;
    const [, staged, work, file] = m;
    if (staged === "R" || staged === "C") i++; // the old name follows
    const here = file.startsWith(root) ? file.slice(root.length) : undefined;
    const taken =
      everything ||
      (staged !== " " && staged !== "?") ||
      (all && work !== " " && work !== "?") ||
      (here !== undefined &&
        paths.some((x) => here === x || here.startsWith(`${x}/`)));
    const code = staged !== " " ? staged : work;
    if (taken)
      out.push({ path: file, ...(OPS[code] ? { op: OPS[code] } : {}) });
  }
  return out.slice(0, MAX_FILES);
}

/**
 * Facts about a command that is made of Git commands only, and changes something. `dir` is where
 * they run, undefined when that is not known; then only the words of the command count.
 */
export async function gitFacts(
  steps: ShellStep[],
  dir: string | undefined,
): Promise<{ facts: GitFacts; effects: string[] } | undefined> {
  const git = steps.map((s) => {
    const { program, args } = programOf(s.words);
    // `git -C dir` and `git -c x=y` run somewhere or somehow else: only the command says it
    return program === "git" && args[0] && !args[0].startsWith("-")
      ? { sub: args[0], args: args.slice(1) }
      : undefined;
  });
  if (!git.length || git.some((g) => !g)) return undefined;
  const list = git as { sub: string; args: string[] }[];
  const writes = list.filter((g) => !READS.test(g.sub));
  if (!writes.length) return undefined;
  const actions = writes.map((g) => actionOf(g.sub, g.args));
  const commit = list.find((g) => g.sub === "commit");
  const message =
    commit && valueOf(commit.args, "-m", "--message").join("\n\n");
  const effects = actions.flatMap((a) => (a.effect ? [a.effect] : []));

  let branch: string | undefined;
  let files: GitFacts["files"];
  if (dir) {
    try {
      branch =
        (
          await runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir })
        ).stdout.trim() || undefined;
    } catch {
      /* a repository without a commit, or none */
    }
    if (commit) {
      files = await commitFiles(dir, list).catch(() => undefined);
      const hook = ["pre-commit", "commit-msg"].find((h) =>
        fs.existsSync(path.join(dir, ".husky", h)),
      );
      if (
        hook &&
        !commit.args.includes("--no-verify") &&
        !commit.args.includes("-n")
      )
        effects.push(`Runs the commit hooks of the project (.husky/${hook})`);
    }
  }
  return {
    facts: {
      actions: actions.map((a) => a.text),
      ...(branch
        ? { branch: branch === "HEAD" ? "none (detached HEAD)" : branch }
        : {}),
      ...(message ? { message } : {}),
      ...(files?.length ? { files } : {}),
      ...(commit ? { review: true } : {}),
    },
    effects: [...new Set(effects)],
  };
}
