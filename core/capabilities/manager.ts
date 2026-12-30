/**
 * Skills, tools and workflows: what there is, drafts of new ones, and changes to what is installed.
 *
 * Who may do what: a draft is only files and the result of checks, so the agent makes it freely.
 * Nothing loads a draft. `apply` is the one way a capability is installed or changed, and there are
 * two callers: an approved plan (core/tools/approval, never without asking) and the user's own
 * click in the settings. Both name the content they mean by its hash.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { IDE, Tool } from "..";
import { describeChange } from "../edit/describeChange";
import type { PlanDraft } from "../tools/approval/registry";
import { BuiltInToolNames } from "../tools/builtIn";
import { CustomToolManager, VERSION } from "../tools/custom/manager";
import { describePermission } from "../tools/custom/permissions";
import { readTrust, writeTrust } from "../tools/custom/trustStore";
import { CUSTOM_TOOL_GROUP } from "../tools/custom/types";
import { similarity } from "../tools/memory/memoryStore";
import { realOf } from "../tools/policies/realPath";
import { ContinueError, ContinueErrorReason } from "../util/errors";
import { getContinueGlobalPath } from "../util/paths";
import { workspaceIdOf } from "../util/taskStore";
import {
  checkSkill,
  localPathsIn,
  parseSkill,
  secretsIn,
  SKILL_FILE,
  type SkillText,
} from "./skill";
import {
  allDrafts,
  changeRecord,
  type Draft,
  draftDir,
  fileProblems,
  hashOf,
  type Installed,
  keepVersion,
  LIMITS,
  readDraft,
  readFolder,
  readRecord,
  readVersion,
  removeDraft,
  writeDraft,
  writeFolder,
} from "./store";
import { checkTool, TESTS_FILE, TOOL_FILE } from "./toolPackage";
import type {
  CapabilityFacts,
  CapabilityInfo,
  CapabilityList,
  CapabilityStatus,
  ChangeAction,
  Check,
  DraftInfo,
  Files,
  Kind,
  Scope,
  Workflow,
  WorkflowRun,
} from "./types";
import { checkWorkflow, type KnownTool, parseWorkflow } from "./workflow";
import { describeStep } from "./workflowRun";

export const WORKFLOW_FILE = "workflow.yaml";
const FOLDER: Record<Kind, string> = {
  skill: "skills",
  tool: "tools",
  workflow: "workflows",
};
export const MAIN: Record<Kind, string> = {
  skill: SKILL_FILE,
  tool: TOOL_FILE,
  workflow: WORKFLOW_FILE,
};
const NAMES: Record<Kind, RegExp> = {
  skill: /^[a-z0-9][a-z0-9-]{1,59}$/,
  workflow: /^[a-z0-9][a-z0-9-]{1,59}$/,
  tool: /^[a-z][a-z0-9_]{1,59}$/,
};

const fail = (
  message: string,
  reason = ContinueErrorReason.Unspecified,
): never => {
  throw new ContinueError(reason, message);
};
const isUtf8File = (f: string) => {
  try {
    return fs.statSync(f).isFile();
  } catch {
    return false;
  }
};
const first = (s: string, max: number) =>
  s.length > max ? `${s.slice(0, max - 1)}…` : s;

/** A capability on the disk with what is known about it. */
interface Found extends CapabilityInfo {
  /** Files under the names they have in a package. */
  content: Files;
  skill?: SkillText;
  workflow?: Workflow;
}

export interface ChangeRequest {
  action: ChangeAction;
  kind: Kind;
  name: string;
  scope?: Scope;
  /** For revert: which version. */
  version?: string;
}

/** What an approved change does; the hash is that of the content the user saw. */
export interface ApprovedChange {
  readonly action: ChangeAction;
  readonly kind: Kind;
  readonly name: string;
  readonly scope: Scope;
  /** Main file on the disk. */
  readonly path: string;
  readonly hash: string;
}

export class CapabilityManager {
  private static instance: CapabilityManager | undefined;
  static getInstance(): CapabilityManager {
    return (this.instance ??= new CapabilityManager());
  }

  /** Tools of the last config load, to check workflows and look for the same thing twice. */
  private tools: Tool[] = [];
  setTools(tools: Tool[]) {
    this.tools = tools;
  }
  private known = (): KnownTool[] =>
    this.tools.map((t) => ({
      name: t.function.name,
      readonly: t.readonly,
      parameters: t.function.parameters,
    }));

  // --------------------------------------------------------------- what there is

  private async roots(ide: IDE): Promise<string[]> {
    return (await ide.getWorkspaceDirs())
      .filter((d) => d.startsWith("file:"))
      .map((d) => fileURLToPath(d));
  }
  private async workspace(ide: IDE) {
    return workspaceIdOf(await ide.getWorkspaceDirs());
  }

  /** The user's own come first: a repository cannot take their place under the same name. */
  private async folders(
    ide: IDE,
    kind: "skill" | "workflow",
  ): Promise<{ dir: string; scope: Scope }[]> {
    const name = FOLDER[kind];
    return [
      { dir: path.join(getContinueGlobalPath(), name), scope: "user" as const },
      ...(await this.roots(ide)).flatMap((r) => [
        { dir: path.join(r, ".continue", name), scope: "workspace" as const },
        ...(kind === "skill"
          ? [
              {
                dir: path.join(r, ".claude", name),
                scope: "workspace" as const,
              },
            ]
          : []),
      ]),
    ];
  }

  private mainFiles(dir: string, kind: "skill" | "workflow"): string[] {
    const out: string[] = [];
    const walk = (at: string, depth: number) => {
      let names: string[];
      try {
        names = fs.readdirSync(at).sort();
      } catch {
        return;
      }
      if (kind === "skill" && names.includes(SKILL_FILE)) {
        out.push(path.join(at, SKILL_FILE));
        return; // what is below belongs to it
      }
      for (const n of names) {
        if (n.startsWith(".") || out.length >= 200) continue;
        const f = path.join(at, n);
        if (kind === "workflow" && /\.ya?ml$/.test(n) && isUtf8File(f))
          out.push(f);
        else if (depth < 3 && !isUtf8File(f)) walk(f, depth + 1);
      }
    };
    walk(dir, 1);
    return out;
  }

  /** The files of one that is installed, under the names of a package. */
  private contentOf(kind: Kind, main: string): Files {
    const read = (f: string) => {
      try {
        return fs.readFileSync(f, "utf8");
      } catch {
        return undefined;
      }
    };
    if (kind === "workflow") return { [WORKFLOW_FILE]: read(main) ?? "" };
    if (kind === "skill" || isFolderTool(main))
      return readFolder(path.dirname(main));
    // a script of its own, as before there were packages
    const tests = read(testsBeside(main));
    return {
      [TOOL_FILE]: read(main) ?? "",
      ...(tests !== undefined && { [TESTS_FILE]: tests }),
    };
  }

  private async found(ide: IDE): Promise<Found[]> {
    const { installed } = readRecord();
    const out: Found[] = [];
    const base = (kind: Kind, main: string, scope: Scope) => {
      const content = this.contentOf(kind, main);
      const i = installed[main];
      return {
        kind,
        scope,
        path: main,
        uri: pathToFileURL(main).toString(),
        content,
        files: Object.keys(content),
        hash: hashOf(content),
        history: i?.history ?? [],
        installedAt: i?.installedAt,
        lastUsedAt: i?.lastUsedAt,
      };
    };
    for (const kind of ["skill", "workflow"] as const) {
      const names = new Map<string, string>();
      for (const { dir, scope } of await this.folders(ide, kind))
        for (const main of this.mainFiles(dir, kind)) {
          const b = base(kind, main, scope);
          const i = installed[main];
          let status: CapabilityStatus = i?.disabled ? "disabled" : "ready";
          let problem: string | undefined;
          let about: Pick<Found, "name" | "description" | "version" | "needs">;
          let extra: Partial<Found> = {};
          if (kind === "skill") {
            const { skill, problems } = parseSkill(b.content[SKILL_FILE] ?? "");
            if (!skill || problems.length > 0) {
              status = "invalid";
              problem = problems.join("; ");
            } else if (i && i.hash !== b.hash)
              problem = "Changed on the disk since it was installed.";
            about = {
              name: skill?.name || path.basename(path.dirname(main)),
              description: skill?.description ?? "",
              version: skill?.version ?? "",
              needs: skill?.tools ?? [],
            };
            extra = { skill };
          } else {
            const { workflow, problems } = parseWorkflow(
              b.content[WORKFLOW_FILE],
            );
            if (!workflow || problems.length > 0) {
              status = "invalid";
              problem = problems.join("; ");
            } else if (status === "ready" && i?.hash !== b.hash) {
              // it leads to calls one after the other: nobody has looked at this one
              status = "needs-approval";
              if (i) problem = "Changed since it was approved.";
            }
            about = {
              name:
                workflow?.name || path.basename(main).replace(/\.ya?ml$/, ""),
              description: workflow?.description ?? "",
              version: workflow?.version ?? "",
              needs: [
                ...new Set(
                  workflow?.steps.flatMap((s) => (s.tool ? [s.tool] : [])),
                ),
              ],
            };
            extra = {
              workflow,
              ...(workflow && { parameters: inputSchema(workflow) }),
            };
          }
          const other = names.get(about.name);
          if (other) {
            status = "conflict";
            problem = `The name belongs to ${other}, which comes first.`;
          } else if (status !== "invalid") names.set(about.name, main);
          out.push({ ...b, ...about, ...extra, status, problem });
        }
    }
    for (const t of CustomToolManager.getInstance().list().tools)
      out.push({
        ...base("tool", t.path, t.source),
        name: t.name,
        description: t.description ?? "",
        version: t.version ?? "",
        status: t.status,
        problem:
          t.problem ??
          (t.changedSinceApproval && t.pinned
            ? "The code changed since it was approved."
            : undefined),
        needs: t.permissions.map(describePermission),
        parameters: t.parameters,
        lastUsedAt: t.lastRun?.at ?? installed[t.path]?.lastUsedAt,
      });
    return out;
  }

  async list(ide: IDE): Promise<CapabilityList> {
    const workspace = await this.workspace(ide);
    return {
      capabilities: (await this.found(ide)).map(info),
      drafts: allDrafts(workspace).map((d) => this.draftInfo(workspace, d)),
    };
  }

  /** The one that is used under this name; without a kind the first of any. */
  async find(ide: IDE, name: string, kind?: Kind): Promise<Found | undefined> {
    const all = (await this.found(ide)).filter(
      (c) => c.name === name && (!kind || c.kind === kind),
    );
    return all.find((c) => c.status !== "conflict") ?? all[0];
  }

  /** What fits a question best first, by words. Nothing is asked for that needs a model. */
  async search(
    ide: IDE,
    query: string,
    kind?: Kind,
  ): Promise<CapabilityInfo[]> {
    const words = wordsOf(query);
    return (await this.found(ide))
      .filter((c) => !kind || c.kind === kind)
      .map((c) => {
        const strong = wordsOf(
          `${c.name} ${c.skill?.keywords.join(" ") ?? ""} ${c.skill?.whenToUse ?? ""}`,
        );
        const weak = wordsOf(c.description);
        const score = [...words].reduce(
          (n, w) => n + (has(strong, w) ? 3 : has(weak, w) ? 1 : 0),
          0,
        );
        return { c, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => info(x.c));
  }

  /** What exists already and may be the same thing. */
  private async alike(ide: IDE, kind: Kind, name: string, description: string) {
    const own = [
      ...(await this.found(ide)),
      ...this.tools
        .filter((t) => t.group !== CUSTOM_TOOL_GROUP)
        .map((t) => ({
          kind: "tool" as const,
          name: t.function.name,
          description: t.function.description ?? "",
          builtIn: true,
        })),
    ];
    return own
      .filter((c) => !(c.kind === kind && c.name === name))
      .map((c) => ({
        c,
        score: Math.max(
          similarity(c.name.replace(/[-_]/g, " "), name.replace(/[-_]/g, " ")),
          similarity(first(c.description, 300), description) * 1.4,
        ),
      }))
      .filter((x) => x.score >= 0.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(
        ({ c }) =>
          `${"builtIn" in c ? "the built-in tool" : `the ${c.kind}`} ${c.name}: ${first(c.description.replace(/\s+/g, " "), 100)}`,
      );
  }

  // --------------------------------------------------------------------- drafts

  private async check(
    ide: IDE,
    kind: Kind,
    name: string,
    files: Files,
    from: string | undefined,
  ): Promise<{
    checks: Check[];
    description: string;
    version: string;
    permissions?: string[];
  }> {
    const wrong = fileProblems(files);
    if (wrong.length > 0)
      return {
        checks: [{ name: "Files", ok: false, detail: wrong.join("; ") }],
        description: "",
        version: "",
      };
    let checks: Check[];
    let description = "";
    let version = "";
    let permissions: string[] | undefined;
    if (kind === "skill") {
      const names = new Set([
        ...this.tools.map((t) => t.function.name),
        ...(await this.found(ide)).map((c) => c.name),
      ]);
      checks = checkSkill(files, name, (n) => names.has(n));
      const { skill } = parseSkill(files[SKILL_FILE] ?? "");
      description = skill?.description ?? "";
      version = skill?.version ?? "";
    } else if (kind === "workflow") {
      if (files[WORKFLOW_FILE] === undefined)
        checks = [
          { name: "Files", ok: false, detail: `${WORKFLOW_FILE} is missing` },
        ];
      else {
        const { workflow, problems } = parseWorkflow(files[WORKFLOW_FILE]);
        description = workflow?.description ?? "";
        version = workflow?.version ?? "";
        if (workflow && workflow.name !== name)
          problems.push(
            `name is "${workflow.name}", but the workflow is called "${name}"`,
          );
        if (workflow && description.length < 20)
          problems.push("description is too short: say what it is for");
        const more = Object.keys(files).filter((f) => f !== WORKFLOW_FILE);
        if (more.length > 0)
          problems.push(`a workflow is one file; not ${more.join(", ")}`);
        checks = [
          {
            name: "Definition",
            ok: problems.length === 0,
            detail: problems.join("; ") || undefined,
          },
          ...(workflow ? checkWorkflow(workflow, this.known()).checks : []),
        ];
      }
    } else {
      const { checks: c, definition } = await checkTool(files, name);
      checks = c;
      description = definition?.description ?? "";
      version = definition?.version ?? "";
      permissions = definition?.permissions;
    }
    const about: string[] = [];
    if (!VERSION.test(version)) about.push('version must look like "1.0.0"');
    else if (from !== undefined && compare(version, from) <= 0)
      about.push(
        `version ${version} is not newer than the installed ${from || "one"}`,
      );
    checks.push({
      name: "Version",
      ok: about.length === 0,
      detail: about.join("; ") || (from ? `${from} → ${version}` : version),
    });
    const secrets = secretsIn(files);
    const local = localPathsIn(files);
    checks.push({
      name: "Private data",
      ok: secrets.length === 0,
      detail:
        [
          secrets.length > 0 &&
            `looks like a password or key: ${secrets.join(", ")}`,
          local.length > 0 && `paths of this machine: ${local.join(", ")}`,
        ]
          .filter(Boolean)
          .join("; ") || undefined,
    });
    return { checks, description, version, permissions };
  }

  /** Makes or changes a draft and checks it at once. Nothing is loaded or offered because of it. */
  async draft(
    ide: IDE,
    o: { kind: Kind; name: string; files: Files; update?: boolean },
  ): Promise<{ draft: DraftInfo; alike: string[] }> {
    const { kind, name } = o;
    if (!NAMES[kind].test(name))
      fail(
        `"${name}" is not usable: ${kind === "tool" ? "lower case letters, digits and _" : "lower case letters, digits and -"}, at least 2 characters.`,
        ContinueErrorReason.InvalidArguments,
      );
    const workspace = await this.workspace(ide);
    const there = await this.find(ide, name, kind);
    const before = readDraft(workspace, kind, name);
    const reserved =
      kind === "tool" &&
      (Object.values(BuiltInToolNames).includes(name as BuiltInToolNames) ||
        this.tools.some(
          (t) => t.function.name === name && t.group !== CUSTOM_TOOL_GROUP,
        ));
    if (reserved)
      fail(`${name} is a built-in tool. Use it, or choose another name.`);
    if (there && there.status !== "conflict" && !o.update && !before)
      fail(
        `There is a ${kind} "${name}" already (${there.status}): ${first(there.description, 200)} Use it, or send update=true to propose a new version of it.`,
      );
    if (!there && o.update && !before)
      fail(`There is no ${kind} "${name}" to update. Leave out update.`);
    if (!before && allDrafts(workspace).length >= LIMITS.drafts)
      fail(
        `There are ${LIMITS.drafts} drafts already. Finish or drop one first (Settings → Tools → Capabilities).`,
      );
    // the files that are sent replace theirs; the others stay as they are
    const files: Files = {
      ...(before?.files ?? (there ? there.content : {})),
      ...o.files,
    };
    for (const [f, text] of Object.entries(files))
      if (text === "") delete files[f];
    // before anything is written: a path may lead out of the draft
    const wrong = fileProblems(files);
    if (wrong.length > 0)
      fail(
        `Nothing was saved: ${wrong.join("; ")}.`,
        ContinueErrorReason.InvalidArguments,
      );
    const hash = hashOf(files);
    if (before?.draft.rejected === hash)
      fail(
        "The user said no to exactly this. Change it by what they said, or ask them.",
      );
    const now = Date.now();
    const draft: Draft = {
      kind,
      name,
      hash,
      ...(there && { replaces: there.path }),
      ...(await this.check(ide, kind, name, files, there?.version)),
      ...(before?.draft.rejected && { rejected: before.draft.rejected }),
      createdAt: before?.draft.createdAt ?? now,
      updatedAt: now,
    };
    writeDraft(workspace, draft, files);
    return {
      draft: this.draftInfo(workspace, draft),
      alike: there ? [] : await this.alike(ide, kind, name, draft.description),
    };
  }

  private draftInfo(workspace: string, d: Draft): DraftInfo {
    const dir = path.join(draftDir(workspace, d.kind, d.name), "files");
    return {
      kind: d.kind,
      name: d.name,
      description: d.description,
      version: d.version,
      hash: d.hash,
      files: Object.keys(readFolder(dir)),
      path: dir,
      state: d.checks.some((c) => !c.ok)
        ? "validation_failed"
        : d.rejected === d.hash
          ? "rejected"
          : "awaiting_approval",
      checks: d.checks,
      replaces: d.replaces
        ? readRecord().installed[d.replaces]?.version
        : undefined,
      updatedAt: d.updatedAt,
    };
  }

  async readDraft(ide: IDE, kind: Kind, name: string) {
    return readDraft(await this.workspace(ide), kind, name);
  }
  async dropDraft(ide: IDE, kind: Kind, name: string) {
    removeDraft(await this.workspace(ide), kind, name);
  }

  /** Checks the installed one or its draft again, as it is on the disk now. */
  async validate(ide: IDE, kind: Kind, name: string): Promise<Check[]> {
    const workspace = await this.workspace(ide);
    const d = readDraft(workspace, kind, name);
    if (d) {
      const there = await this.find(ide, name, kind);
      const draft = {
        ...d.draft,
        hash: hashOf(d.files),
        ...(await this.check(ide, kind, name, d.files, there?.version)),
      };
      writeDraft(workspace, draft);
      return draft.checks;
    }
    const c = await this.find(ide, name, kind);
    if (!c) return fail(`There is no ${kind} "${name}".`);
    return (await this.check(ide, kind, name, c.content, undefined)).checks;
  }

  // ------------------------------------------------------------------- changes

  private place(
    ide: IDE,
    roots: string[],
    kind: Kind,
    name: string,
    scope: Scope,
  ) {
    const root =
      scope === "user"
        ? getContinueGlobalPath()
        : roots[0]
          ? path.join(roots[0], ".continue")
          : fail(
              "No local folder is open. Install it for all workspaces (scope=user).",
            );
    return kind === "workflow"
      ? path.join(root, FOLDER.workflow, `${name}.yaml`)
      : path.join(root, FOLDER[kind], name, MAIN[kind]);
  }

  private shown(main: string, roots: string[]): string {
    const of = (root: string, as: string) => {
      const r = path.relative(root, main);
      return r.startsWith("..") || path.isAbsolute(r)
        ? undefined
        : path.posix.join(as, ...r.split(path.sep));
    };
    for (const r of roots) {
      const s = of(r, roots.length > 1 ? path.basename(r) : "");
      if (s) return s;
    }
    return of(getContinueGlobalPath(), "~/.continue") ?? main;
  }

  /** What a change comes to, in full: this is shown to the user, and this is what happens. */
  async plan(
    ide: IDE,
    r: ChangeRequest,
  ): Promise<{
    run: ApprovedChange;
    facts: CapabilityFacts;
    trust?: string[];
  }> {
    const { kind, name, action } = r;
    const roots = await this.roots(ide);
    const there = await this.find(ide, name, kind);
    if (action === "install") {
      const d = readDraft(await this.workspace(ide), kind, name);
      if (!d)
        // written by hand, or changed since: approving it is installing it where it is
        return there?.status === "needs-approval" ||
          there?.status === "rejected"
          ? this.factsOf(roots, there, "install", there.content, there.scope)
          : fail(
              `There is no draft of a ${kind} "${name}". Make one with draft_capability first.`,
            );
      const hash = hashOf(d.files);
      if (hash === d.draft.rejected)
        fail(
          "The user said no to exactly this. Change it by what they said, or ask them.",
        );
      // somebody edited the draft: the results are about another text
      const checks =
        hash === d.draft.hash
          ? d.draft.checks
          : await this.validate(ide, kind, name);
      const wrong = checks.filter((c) => !c.ok);
      if (wrong.length > 0)
        fail(
          `The draft is not ready:\n${wrong.map((c) => `- ${c.name}: ${c.detail}`).join("\n")}\nCorrect it with draft_capability.`,
        );
      const scope = there?.scope ?? r.scope ?? "workspace";
      const main = there?.path ?? this.place(ide, roots, kind, name, scope);
      if (!there && fs.existsSync(main))
        fail(
          `${this.shown(main, roots)} exists already and is something else.`,
        );
      return this.factsOf(
        roots,
        there,
        action,
        d.files,
        scope,
        main,
        checks,
        await this.alike(ide, kind, name, d.draft.description),
        // to be looked at before there is anything at the place it goes to
        path.join(draftDir(await this.workspace(ide), kind, name), "files"),
      );
    }
    if (!there) return fail(`There is no installed ${kind} "${name}".`);
    if (action === "revert") {
      const earlier = there.history.filter((h) => h.hash !== there.hash);
      const to = r.version
        ? earlier.filter((h) => h.version === r.version).at(-1)
        : earlier.at(-1);
      const files = to && readVersion(to.hash);
      if (!to || !files)
        return fail(
          earlier.length === 0
            ? `There is no earlier version of ${name}.`
            : `There is no version ${r.version}; there are ${[...new Set(earlier.map((h) => h.version))].join(", ")}.`,
        );
      return this.factsOf(roots, there, action, files, there.scope);
    }
    if (action === "remove") this.refuseForeign(there, roots);
    if (action === "enable" && there.status !== "disabled")
      fail(`${name} is not switched off (${there.status}).`);
    if (action === "disable" && there.status === "disabled")
      fail(`${name} is switched off already.`);
    return this.factsOf(roots, there, action, there.content, there.scope);
  }

  /** Only what lies in the folders for capabilities is taken away. */
  private refuseForeign(c: Found, roots: string[]) {
    const homes = [
      getContinueGlobalPath(),
      ...roots.map((r) => path.join(r, ".continue")),
    ].map((h) => path.join(h, FOLDER[c.kind]) + path.sep);
    if (!homes.some((h) => c.path.startsWith(h)))
      fail(
        `${c.name} lies in ${c.path}, which is not a folder for capabilities. Remove the file yourself, or switch it off.`,
      );
  }

  private async factsOf(
    roots: string[],
    there: Found | undefined,
    action: ChangeAction,
    files: Files,
    scope: Scope,
    main = there!.path,
    checks: Check[] = [],
    notes: string[] = [],
    /** Folder of a draft, whose files are not at their place yet. */
    lies?: string,
  ): Promise<{
    run: ApprovedChange;
    facts: CapabilityFacts;
    trust?: string[];
  }> {
    const kind = there?.kind ?? kindOf(main);
    const writes = action === "install" || action === "revert";
    const now = there?.content ?? {};
    const about = await this.about(kind, files);
    const names = [
      ...new Set([...Object.keys(files), ...(writes ? Object.keys(now) : [])]),
      // what matters first: SKILL.md, index.js, then what belongs to it
    ].sort(
      (a, b) =>
        Number(b === "SKILL.md" || b === "index.js") -
        Number(a === "SKILL.md" || a === "index.js"),
    );
    const uri = (f: string) =>
      pathToFileURL(
        lies && f in files
          ? path.join(lies, ...f.split("/"))
          : fileOf(kind, main, f),
      ).toString();
    const granted = there
      ? (readTrust()[there.path]?.decision === "approved" &&
          readTrust()[there.path].permissions) ||
        []
      : [];
    return {
      run: {
        action,
        kind,
        name: about.name || there!.name,
        scope,
        path: main,
        hash: hashOf(files),
      },
      trust: about.permissions,
      facts: {
        action,
        what: kind,
        name: about.name || there!.name,
        description: about.description,
        version: about.version,
        ...(writes && there && there.hash !== hashOf(files)
          ? { from: there.version || "without a version" }
          : {}),
        place: this.shown(main, roots),
        files: names.map((f) => ({
          path: f,
          uri: uri(f),
          op:
            action === "remove" || !(f in files)
              ? ("delete" as const)
              : f in now
                ? ("modify" as const)
                : ("create" as const),
          // approved where it is, all of it is new to the user
          ...(writes
            ? describeChange(
                there && there.hash === hashOf(files) ? "" : (now[f] ?? ""),
                files[f] ?? "",
              )
            : action === "remove"
              ? { added: 0, removed: (now[f] ?? "").split("\n").length }
              : {}),
        })),
        ...(about.permissions && {
          permissions: about.permissions.map((p) => ({
            text: describePermission(p),
            isNew: !granted.includes(p),
          })),
        }),
        checks,
        notes: [
          ...notes.map((n) => `Similar to ${n}`),
          ...(kind === "tool" &&
          about.permissions?.some((p) => p.startsWith("run:"))
            ? ["A program it may run has all the rights you have."]
            : []),
        ],
        ...(about.workflow && {
          steps: about.workflow.steps.map(describeStep),
        }),
        ...(about.parameters && {
          parameters: JSON.stringify(about.parameters, null, 2),
        }),
      },
    };
  }

  private async about(kind: Kind, files: Files) {
    if (kind === "skill") {
      const { skill } = parseSkill(files[SKILL_FILE] ?? "");
      return {
        name: skill?.name ?? "",
        description: skill?.description ?? "",
        version: skill?.version ?? "",
      };
    }
    if (kind === "workflow") {
      const { workflow } = parseWorkflow(files[WORKFLOW_FILE] ?? "");
      return {
        name: workflow?.name ?? "",
        description: workflow?.description ?? "",
        version: workflow?.version ?? "",
        workflow,
        parameters: workflow && inputSchema(workflow),
      };
    }
    const { understandScript } = await import("../tools/custom/manager");
    const { definition: d } = await understandScript(
      files[TOOL_FILE] ?? "",
      TOOL_FILE,
    );
    return {
      name: d?.name ?? "",
      description: d?.description ?? "",
      version: d?.version ?? "",
      permissions: d?.permissions,
      parameters: d?.parameters,
    };
  }

  /** For the approval: see core/tools/approval/registry.ts. */
  async planChange(ide: IDE, r: ChangeRequest): Promise<PlanDraft> {
    const { run, facts } = await this.plan(ide, r);
    const what = facts.what === "tool" ? "custom tool" : facts.what;
    const words: Record<ChangeAction, [string, string]> = {
      install: facts.from
        ? [`Update ${what}`, "Approve & Update"]
        : [`Install ${what}`, "Approve & Install"],
      enable: [`Switch on ${what}`, "Switch on"],
      disable: [`Switch off ${what}`, "Switch off"],
      revert: [`Go back to an earlier ${what}`, "Go back"],
      remove: [`Remove ${what}`, "Remove"],
    };
    const [title, approve] = words[facts.action as ChangeAction];
    return {
      tool: BuiltInToolNames.ChangeCapability,
      kind: "capability",
      title,
      approve,
      run: { by: "capability", ...run },
      shown: {
        capability: facts,
        effects: [EFFECT[run.action][run.kind]],
        effectsKnown: true,
        notes: facts.notes,
      },
    };
  }

  /**
   * Does what was approved. The content is taken again and has to be the one with that hash; if the
   * new version cannot be loaded, the one before it is put back.
   */
  async apply(ide: IDE, run: ApprovedChange): Promise<string> {
    const r = await this.plan(ide, {
      ...run,
      // a version that is on the way back is known by its content
      version:
        run.action === "revert"
          ? this.versionOf(run.path, run.hash)
          : undefined,
    });
    if (r.run.hash !== run.hash || r.run.path !== run.path)
      fail("Nothing was changed: it is not what was approved any more.");
    const { kind, name, scope, path: main, action } = run;
    const roots = await this.roots(ide);
    if (scope === "workspace") {
      const real = realOf(main);
      if (
        !real ||
        !roots.some((root) => {
          const home = realOf(root);
          return !!home && real.startsWith(home + path.sep);
        })
      )
        fail(
          `Nothing was changed: ${this.shown(main, roots)} leads out of the workspace.`,
        );
    }
    const tools = CustomToolManager.getInstance();
    const audit = (more: object = {}) => ({
      at: Date.now(),
      action,
      kind,
      name,
      scope,
      version: r.facts.version,
      hash: run.hash,
      ...more,
    });

    if (action === "remove") {
      keepVersion(this.contentOf(kind, main));
      if (kind === "tool") tools.forget(main);
      if (kind === "workflow") fs.rmSync(main, { force: true });
      else if (kind === "skill" || isFolderTool(main))
        fs.rmSync(path.dirname(main), { recursive: true, force: true });
      else {
        fs.rmSync(main, { force: true });
        fs.rmSync(testsBeside(main), { force: true });
      }
      changeRecord((rec) => {
        delete rec.installed[main];
        rec.audit.push(audit());
      });
      await this.reload();
      return `${name} was removed. It cannot be used any more.`;
    }
    if (action === "enable" || action === "disable") {
      if (kind === "tool") tools.setEnabled(main, action === "enable");
      changeRecord((rec) => {
        const i = (rec.installed[main] ??= entry(run, r.facts.version));
        i.disabled = action === "disable" || undefined;
        rec.audit.push(audit());
      });
      await this.reload();
      return `${name} is switched ${action === "enable" ? "on" : "off"}.`;
    }

    // install, update or revert
    const files =
      action === "revert"
        ? readVersion(run.hash)!
        : ((await this.readDraft(ide, kind, name))?.files ??
          this.contentOf(kind, main));
    const existed = fs.existsSync(main);
    const before = existed ? this.contentOf(kind, main) : undefined;
    const beforeTrust = readTrust()[main];
    const put = (f: Files | undefined) => {
      if (kind === "skill" || (kind === "tool" && isFolderTool(main)))
        replaceFolder(path.dirname(main), f);
      else {
        if (!f) fs.rmSync(main, { force: true });
        for (const [name_, text] of Object.entries(f ?? {}))
          writeWhole(fileOf(kind, main, name_), text);
        // the tests of a single script lie next to it
        if (kind === "tool" && !f?.[TESTS_FILE])
          fs.rmSync(testsBeside(main), { force: true });
      }
    };
    if (before) keepVersion(before);
    keepVersion(files);
    if (kind === "tool") tools.forget(main);
    try {
      if (!before || hashOf(before) !== run.hash) put(files);
      if (kind === "tool") {
        await tools.refresh();
        await tools.decide(main, true, r.trust ?? [], undefined, true);
      }
      if (hashOf(this.contentOf(kind, main)) !== run.hash)
        throw new Error("the files on the disk are not the ones approved");
      changeRecord((rec) => {
        const old = rec.installed[main];
        const h = {
          version: r.facts.version,
          hash: run.hash,
          at: Date.now(),
          action:
            action === "revert"
              ? ("revert" as const)
              : before && r.facts.from
                ? ("update" as const)
                : ("install" as const),
        };
        const history = old?.history ?? [];
        // it was there before there was a record of it
        if (!old && before && h.action === "update")
          history.push({
            version: r.facts.from!,
            hash: hashOf(before),
            at: Date.now(),
            action: "install",
          });
        rec.installed[main] = {
          ...entry(run, r.facts.version),
          lastUsedAt: old?.lastUsedAt,
          history: [...history, h],
        };
        rec.audit.push(
          audit({
            action: h.action,
            ...(r.trust && { permissions: r.trust }),
          }),
        );
      });
      const now = await this.find(ide, name, kind);
      if (now?.path !== main || now.status !== "ready")
        throw new Error(now?.problem ?? `it is ${now?.status ?? "not there"}`);
    } catch (e) {
      // as it was before, with the approval of before
      let undone = true;
      try {
        put(before);
        if (kind === "tool") writeTrust(main, beforeTrust);
        changeRecord((rec) => {
          const i = rec.installed[main];
          if (before && i?.history.length) {
            i.history.pop();
            const last = i.history.at(-1);
            if (last) {
              i.hash = last.hash;
              i.version = last.version;
            } else delete rec.installed[main];
          } else if (!before) delete rec.installed[main];
        });
        await tools.refresh();
      } catch {
        undone = false;
      }
      fail(
        `It could not be installed: ${e instanceof Error ? e.message : e}. ${undone ? "Everything is as it was before." : `Putting the earlier files back failed, too; look at ${main}.`}`,
      );
    }
    if (action === "install")
      removeDraft(await this.workspace(ide), kind, name);
    await this.reload();
    return `${name} ${r.facts.version} is installed (${this.shown(main, roots)}). ${USE[kind]}`;
  }

  private versionOf(main: string, hash: string) {
    return readRecord()
      .installed[main]?.history.filter((h) => h.hash === hash)
      .at(-1)?.version;
  }

  /** The next request to the model has to have it, so this is waited for. */
  private async reload() {
    await CustomToolManager.getInstance().refresh();
    await CustomToolManager.getInstance().onChange?.();
  }

  /** The user said no to the plan of a change. */
  async rejected(ide: IDE, run: ApprovedChange) {
    changeRecord((rec) =>
      rec.audit.push({
        at: Date.now(),
        action: "reject",
        kind: run.kind,
        name: run.name,
        scope: run.scope,
        hash: run.hash,
      }),
    );
    if (run.action !== "install") return;
    const workspace = await this.workspace(ide);
    const d = readDraft(workspace, run.kind, run.name);
    if (d && hashOf(d.files) === run.hash)
      writeDraft(workspace, { ...d.draft, rejected: run.hash });
  }

  // ---------------------------------------------------------------- using them

  /**
   * A skill for a task. The version a task has begun with stays its version: one that is installed
   * meanwhile is named, and taken only when it is asked for.
   */
  async skill(
    ide: IDE,
    name: string,
    task: string | undefined,
    refresh = false,
  ): Promise<{ skill: SkillText; files: Files; newer?: string; uri: string }> {
    const c = await this.find(ide, name, "skill");
    const pinned =
      c && task && !refresh ? readRecord().pins[task]?.[c.path] : undefined;
    if (c?.status === "disabled") fail(`The skill "${name}" is switched off.`);
    if (!c || !c.skill || c.status === "invalid") {
      const names = (await this.found(ide))
        .filter((x) => x.kind === "skill" && x.status === "ready")
        .map((x) => x.name);
      return fail(
        c
          ? `The skill "${name}" cannot be used: ${c.problem}`
          : `Skill "${name}" not found. Available skills: ${names.join(", ") || "none"}`,
        ContinueErrorReason.SkillNotFound,
      );
    }
    const old = pinned && pinned !== c.hash ? readVersion(pinned) : undefined;
    const files = old ?? c.content;
    const skill = old ? parseSkill(old[SKILL_FILE] ?? "").skill : c.skill;
    keepVersion(files);
    changeRecord((rec) => {
      if (task) (rec.pins[task] ??= {})[c.path] = hashOf(files);
      const i = rec.installed[c.path];
      if (i) i.lastUsedAt = Date.now();
    });
    return {
      skill: skill ?? c.skill,
      files,
      uri: c.uri,
      ...(old && { newer: c.version || "without a number" }),
    };
  }

  /** For the list in the description of read_skill. */
  async skills(ide: IDE): Promise<CapabilityInfo[]> {
    return (await this.found(ide))
      .filter((c) => c.kind === "skill" && c.status === "ready")
      .map(info)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** A run of a workflow with everything fixed that must not change while it is under way. */
  async startWorkflow(
    ide: IDE,
    name: string,
    given: Record<string, unknown>,
    id: string,
  ): Promise<WorkflowRun> {
    const c = await this.find(ide, name, "workflow");
    if (!c)
      return fail(
        `There is no workflow "${name}".`,
        ContinueErrorReason.InvalidArguments,
      );
    if (c.status !== "ready" || !c.workflow)
      return fail(
        `The workflow "${name}" cannot be run: ${c.problem ?? c.status}.${c.status === "needs-approval" ? " The user has to approve it first (Settings → Tools → Capabilities)." : ""}`,
      );
    const { checks, readOnly } = checkWorkflow(c.workflow, this.known());
    const wrong = checks.filter((x) => !x.ok);
    if (wrong.length > 0)
      fail(
        `The workflow cannot run now: ${wrong.map((x) => x.detail).join("; ")}`,
      );
    const inputs: Record<string, string> = {};
    for (const [k, i] of Object.entries(c.workflow.inputs)) {
      const v = given[k] ?? i.default;
      if (v === undefined && i.required)
        fail(
          `The workflow needs the input "${k}"${i.description ? ` (${i.description})` : ""}.`,
          ContinueErrorReason.InvalidArguments,
        );
      if (v !== undefined)
        inputs[k] = typeof v === "string" ? v : JSON.stringify(v);
    }
    const unknown = Object.keys(given).filter(
      (k) => !(k in c.workflow!.inputs),
    );
    if (unknown.length > 0)
      fail(
        `The workflow has no input ${unknown.join(", ")}; it takes ${Object.keys(c.workflow.inputs).join(", ") || "none"}.`,
        ContinueErrorReason.InvalidArguments,
      );
    return { id, workflow: c.workflow, hash: c.hash, inputs, readOnly };
  }

  noteUse(main: string) {
    changeRecord((rec) => {
      const i = rec.installed[main];
      if (i) i.lastUsedAt = Date.now();
    });
  }
}

// ------------------------------------------------------------------ small things

const EFFECT: Record<ChangeAction, Record<Kind, string>> = {
  install: {
    skill:
      "The agent can read these instructions from now on. A skill runs nothing.",
    tool: "The agent can call this script from now on, with the permissions above and no others.",
    workflow:
      "The agent can start these steps. Each is an ordinary tool call and asks where that tool asks.",
  },
  enable: {
    skill: "The agent can read it again.",
    tool: "The agent can call it again.",
    workflow: "The agent can start it again.",
  },
  disable: {
    skill: "The agent does not see it any more.",
    tool: "The agent cannot call it any more.",
    workflow: "The agent cannot start it any more.",
  },
  revert: {
    skill: "The files are replaced by those of the earlier version.",
    tool: "The script is replaced by the earlier one, with its permissions.",
    workflow: "The steps are replaced by the earlier ones.",
  },
  remove: {
    skill: "The files are deleted. The record of its versions is kept.",
    tool: "The files are deleted, a run that is under way is ended, and its permissions are withdrawn.",
    workflow: "The file is deleted.",
  },
};
const USE: Record<Kind, string> = {
  skill: "Read it with read_skill when a task needs it.",
  tool: "It is a tool of its own from the next step on.",
  workflow: "Start it with run_workflow.",
};

const entry = (run: ApprovedChange, version: string): Installed => ({
  kind: run.kind,
  name: run.name,
  scope: run.scope,
  version,
  hash: run.hash,
  installedAt: Date.now(),
  history: [],
});

const info = ({ content, skill, workflow, ...c }: Found): CapabilityInfo => c;

/** `tools/<name>/index.js`; every other script is a tool of its own without a folder. */
const isFolderTool = (main: string) => path.basename(main) === TOOL_FILE;
const testsBeside = (main: string) =>
  main.replace(/\.m?js$/, "") + `.${TESTS_FILE}`;

function fileOf(kind: Kind, main: string, f: string): string {
  if (f === MAIN[kind]) return main;
  if (kind === "tool" && !isFolderTool(main)) return testsBeside(main);
  return path.join(path.dirname(main), ...f.split("/"));
}
const kindOf = (main: string): Kind =>
  path.basename(main) === SKILL_FILE
    ? "skill"
    : /\.ya?ml$/.test(main)
      ? "workflow"
      : "tool";

function writeWhole(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.tmp`,
  );
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, file);
}

/** The new folder is complete before it takes the place of the old one. */
function replaceFolder(dir: string, files: Files | undefined) {
  const beside = (n: string) =>
    path.join(path.dirname(dir), `.${path.basename(dir)}.${process.pid}.${n}`);
  const [next, old] = [beside("new"), beside("old")];
  fs.rmSync(next, { recursive: true, force: true });
  fs.rmSync(old, { recursive: true, force: true });
  if (files) {
    fs.mkdirSync(next, { recursive: true });
    writeFolder(next, files);
  }
  if (fs.existsSync(dir)) fs.renameSync(dir, old);
  try {
    if (files) fs.renameSync(next, dir);
  } catch (e) {
    if (fs.existsSync(old)) fs.renameSync(old, dir);
    throw e;
  }
  fs.rmSync(old, { recursive: true, force: true });
}

const numbers = (v: string) => v.split(".").map((n) => Number(n) || 0);
function compare(a: string, b: string): number {
  const [x, y] = [numbers(a), numbers(b)];
  for (let i = 0; i < 3; i++)
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

const SMALL =
  /^(the|and|for|with|that|this|how|what|use|when|from|into|a|an|of|to|in|is)$/;
const wordsOf = (s: string) =>
  new Set(
    s
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 1 && !SMALL.test(w)),
  );
/** `test` finds `tests` and `testing`. */
const has = (words: Set<string>, w: string) =>
  words.has(w) ||
  (w.length > 3 &&
    [...words].some(
      (x) => x.startsWith(w) || (x.length > 3 && w.startsWith(x)),
    ));

function inputSchema(w: Workflow): Record<string, unknown> {
  return {
    type: "object",
    required: Object.entries(w.inputs)
      .filter(([, i]) => i.required)
      .map(([k]) => k),
    properties: Object.fromEntries(
      Object.entries(w.inputs).map(([k, i]) => [
        k,
        {
          type: "string",
          ...(i.description && { description: i.description }),
          ...(i.default !== undefined && { default: i.default }),
        },
      ]),
    ),
  };
}
