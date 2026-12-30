#!/usr/bin/env node
/**
 * Compares two settings on your own machine: your model, your server, your editor, your project.
 *
 *   node scripts/trial/trial.mjs --project ~/work/shop --prompt prompt.txt --vsix extensions/vscode/build/continue-1.3.40.vsix
 *
 * A is your config.yaml as it is. B is the same with `parallel_tool_calls: false` for the chosen model.
 * For each run it makes a copy of the project at one commit and an editor profile and a Continue folder
 * of their own, all in a temporary folder. Your project, your editor settings and ~/.continue are only
 * read. Paste the prompt, accept what it asks for, close the window when it is done; then the next begins.
 *
 * Between the editor and the server stands a recorder. It passes everything on unchanged and writes down
 * times, token counts, names of tools and paths of files; no prompts, no code, no answers.
 */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startRecorder } from "./recorder.mjs";
import { analyse, table } from "./report.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const YAML = createRequire(path.join(here, "../../core/package.json"))("yaml");

const { values: o } = parseArgs({
  options: {
    project: { type: "string" },
    commit: { type: "string", default: "HEAD" },
    prompt: { type: "string" },
    vsix: { type: "string" },
    model: { type: "string" },
    order: { type: "string", default: "ABBA" },
    editor: { type: "string", default: "codium" },
    config: {
      type: "string",
      default: path.join(
        process.env.CONTINUE_GLOBAL_DIR ?? path.join(os.homedir(), ".continue"),
        "config.yaml",
      ),
    },
    out: { type: "string", default: "trial-results" },
    keep: { type: "boolean", default: false },
  },
});
const fail = (why) => {
  console.error(why);
  process.exit(1);
};
if (!o.project || !o.prompt || !o.vsix)
  fail("Needed: --project <folder> --prompt <file> --vsix <file>");
if (!/^[AB]+$/i.test(o.order)) fail("--order takes A and B, such as ABBA");

const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) fail(`git ${args[0]}: ${r.stderr}`);
  return r.stdout.trim();
};
const project = fs.realpathSync(o.project);
const commit = git(project, "rev-parse", `${o.commit}^{commit}`);
const branch = git(project, "rev-parse", "--abbrev-ref", "HEAD");
const prompt = fs.readFileSync(o.prompt, "utf8");
const configText = fs.readFileSync(o.config, "utf8");

/** The entry to compare: the one that is named, or the only local one that chats. */
const LOCAL =
  /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
const entries = (YAML.parse(configText).models ?? []).filter(
  (m) => LOCAL.test(m.apiBase ?? "") && (m.roles ?? ["chat"]).includes("chat"),
);
const wanted = o.model
  ? entries.filter((m) => m.name === o.model || m.model === o.model)
  : entries;
if (wanted.length !== 1)
  fail(
    `Say which model with --model "<name>". Local chat models in the config: ${entries.map((m) => `"${m.name}"`).join(", ") || "none"}`,
  );
const [model] = wanted;
const upstream = new URL(model.apiBase);

/** The config of a run: the chosen model alone chats, through the recorder. */
function configFor(variant, port) {
  const doc = YAML.parseDocument(configText);
  const models = doc.get("models");
  for (const item of [...models.items]) {
    const same = item.get("name") === model.name;
    const roles = item.toJSON().roles ?? ["chat"];
    if (!same && roles.includes("chat")) {
      models.items.splice(models.items.indexOf(item), 1);
      continue;
    }
    if (!same) continue;
    const base = new URL(model.apiBase);
    base.hostname = "127.0.0.1";
    base.port = String(port);
    item.set("apiBase", base.toString());
    if (variant === "B")
      item.setIn(
        ["requestOptions", "extraBodyProperties", "parallel_tool_calls"],
        false,
      );
  }
  return String(doc);
}

/** A copy at the commit; what Git ignores but the tests need comes along. */
function snapshot(dir) {
  git(os.tmpdir(), "clone", "-q", "--local", project, dir);
  git(
    dir,
    "checkout",
    "-q",
    "-B",
    branch === "HEAD" ? "trial" : branch,
    commit,
  );
  // a link is not the folder that `node_modules/` in .gitignore means
  fs.appendFileSync(path.join(dir, ".git/info/exclude"), "\nnode_modules\n");
  const packages = git(dir, "ls-files", "package.json", "**/package.json")
    .split("\n")
    .filter(Boolean)
    .map((f) => path.dirname(f));
  for (const p of packages) {
    const modules = path.join(project, p, "node_modules");
    const there = path.join(dir, p, "node_modules");
    if (fs.existsSync(modules) && !fs.existsSync(there))
      fs.symlinkSync(modules, there);
    for (const f of fs.existsSync(path.join(project, p))
      ? fs.readdirSync(path.join(project, p))
      : [])
      if (/^\.env/.test(f) && !fs.existsSync(path.join(dir, p, f)))
        fs.copyFileSync(path.join(project, p, f), path.join(dir, p, f));
  }
  return git(dir, "rev-parse", "HEAD");
}

const out = path.resolve(o.out);
fs.mkdirSync(out, { recursive: true });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "continue-trial-"));
fs.chmodSync(temp, 0o700); // the config can hold keys
const clean = () => {
  if (!o.keep) fs.rmSync(temp, { recursive: true, force: true });
};
process.on("exit", clean);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => process.exit(130));

/** The slot of the server is not to have the last run in it, and the model is to be loaded. */
async function emptySlot() {
  await fetch(new URL("chat/completions", slash(upstream)), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(model.apiKey ? { Authorization: `Bearer ${model.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: model.model,
      max_tokens: 1,
      messages: [{ role: "user", content: `Say one word. ${Math.random()}` }],
    }),
  }).then((r) => r.text());
}
const slash = (u) => (String(u).endsWith("/") ? String(u) : `${u}/`);

console.log(`Project ${project} at ${commit.slice(0, 10)} (${branch})
Model "${model.name}" (${model.model}) at ${upstream.origin}
Runs: ${[...o.order.toUpperCase()].join(" ")}. Results: ${out}

The prompt to paste in every run:
${"-".repeat(60)}\n${prompt.trim()}\n${"-".repeat(60)}`);

const runs = [];
for (const [i, variant] of [...o.order.toUpperCase()].entries()) {
  const name = `${String(i + 1).padStart(2, "0")}-${variant}`;
  const dir = path.join(temp, name);
  const folder = path.join(dir, path.basename(project));
  const home = path.join(dir, "continue");
  fs.mkdirSync(home, { recursive: true });
  const head = snapshot(folder);
  // rules, prompts and tools of yours belong to the setup, chats and the index do not
  for (const own of ["rules", "prompts", "tools"]) {
    const from = path.join(path.dirname(o.config), own);
    if (fs.existsSync(from))
      fs.cpSync(from, path.join(home, own), { recursive: true });
  }
  const log = path.join(out, `${name}.jsonl`);
  fs.rmSync(log, { force: true });
  const recorder = await startRecorder(upstream.origin, log);
  fs.writeFileSync(
    path.join(home, "config.yaml"),
    configFor(variant, recorder.port),
    { mode: 0o600 },
  );
  const profile = [
    "--user-data-dir",
    path.join(dir, "profile"),
    "--extensions-dir",
    path.join(dir, "extensions"),
  ];
  const [command, ...before] = o.editor.split(" ");
  const env = { ...process.env, CONTINUE_GLOBAL_DIR: home };
  const installed = spawnSync(
    command,
    [...before, ...profile, "--install-extension", path.resolve(o.vsix)],
    { env, encoding: "utf8" },
  );
  if (installed.error || installed.status !== 0)
    fail(
      `Could not install the extension with "${o.editor}": ${installed.error?.message ?? installed.stderr}`,
    );
  await emptySlot();
  console.log(
    `\nRun ${i + 1} of ${o.order.length}, ${variant === "A" ? "your setting" : "one call per answer"}: open Continue, Agent mode, paste the prompt. Close the window when it is done.`,
  );
  await new Promise((done) => {
    const e = spawn(
      command,
      [...before, ...profile, "--wait", "--new-window", folder],
      { env, stdio: "ignore" },
    );
    e.on("close", done);
    e.on("error", (x) => fail(x.message));
  });
  await recorder.stop();
  const changed = [
    ...git(folder, "diff", "--name-only", head).split("\n"),
    ...git(folder, "ls-files", "--others", "--exclude-standard").split("\n"),
  ].filter(Boolean);
  // to judge the test itself; this one file does hold code, and stays with you
  git(folder, "add", "-A");
  fs.writeFileSync(
    path.join(out, `${name}.diff`),
    `${git(folder, "diff", "--cached", head)}\n`,
  );
  const result = { name, variant, head, changed, ...analyse(log) };
  runs.push(result);
  fs.writeFileSync(
    path.join(out, "results.json"),
    JSON.stringify(
      { commit, model: model.name, alias: model.model, order: o.order, runs },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(out, "results.md"), table(runs));
  console.log(table([result]));
}
console.log(`\nAll runs:\n${table(runs)}\nFiles: ${out}`);
