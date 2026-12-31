import { randomBytes } from "node:crypto";
import type { ToolImpl } from ".";
import type { ContextItem, IDE, Tool } from "../..";
import {
  ABOUT,
  callText,
  CATALOG_VERSION,
  CATEGORIES,
  Category,
  Operation,
  operationNamed,
  OPERATIONS,
  operationsOf,
  permissionOf,
  rank,
  toolsAsked,
} from "../../capabilities/catalog";
import { guideFor } from "../../capabilities/guide";
import {
  CapabilityManager,
  type ChangeRequest,
  MAIN,
} from "../../capabilities/manager";
import { procedureOf } from "../../capabilities/procedure";
import {
  type CapabilityInfo,
  KINDS,
  type Kind,
} from "../../capabilities/types";
import { describeStep, renderRun } from "../../capabilities/workflowRun";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { loadTask, workspaceIdentity } from "../../util/taskStore";
import type { PlanDraft } from "../approval/registry";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";
import { CUSTOM_TOOL_GROUP } from "../custom/types";
import { getStringArg } from "../parseArgs";
import { readBudgetChars } from "./readBudget";

const manager = () => CapabilityManager.getInstance();
const item = (name: string, content: string): ContextItem => ({
  name,
  description: "",
  content,
});
const wrong = (message: string) =>
  new ContinueError(ContinueErrorReason.InvalidArguments, message);

const STATE: Record<CapabilityInfo["status"], string> = {
  ready: "ready",
  "needs-approval": "waits for the user's approval",
  rejected: "the user said no to it",
  disabled: "switched off by the user",
  conflict: "not used, its name is taken",
  invalid: "cannot be loaded",
};
const line = (c: CapabilityInfo) =>
  `- ${c.kind} ${c.name}${c.version ? ` ${c.version}` : ""} [${c.scope === "user" ? "all workspaces" : "workspace"}, ${STATE[c.status]}]: ${c.description.replace(/\s+/g, " ").slice(0, 160)}${c.problem ? ` (${c.problem})` : ""}`;

const HOW: Record<Kind, string> = {
  skill: "read_skill",
  tool: "call it by its name",
  workflow: "run_workflow",
};

const HOW_TO_CALL =
  "Call the tool, not the operation; name=… shows one with its arguments.";
const operationLine = (o: Operation) =>
  `- ${o.name}: ${o.does}. → ${callText(o)}${permissionOf(o.tool) === "Read-only" ? "" : ` [${permissionOf(o.tool)}]`}`;

/** One operation, or a tool with all of its operations: with the arguments, limits and permission. */
function builtIn(name: string, tools: Tool[]): string | undefined {
  const o = operationNamed(name);
  const tool = tools.find((t) => t.function.name === (o?.tool ?? name));
  if (!tool || (!o && operationsOf(name).length === 0)) return undefined;
  const about = ABOUT[tool.function.name];
  const more = operationsOf(tool.function.name).filter((x) => x !== o);
  return [
    ...(o
      ? [
          `${o.name} (${o.category}): ${o.does}.`,
          `Call: ${callText(o)}`,
          `When: ${o.words.split(" ").slice(0, 12).join(", ")}`,
          ...(o.not ? [`Not for: ${o.not}`] : []),
          ...(o.returns ? [`Returns: ${o.returns}`] : []),
        ]
      : []),
    `Tool ${tool.function.name}: ${tool.function.description}`,
    `Arguments: ${JSON.stringify(tool.function.parameters)}`,
    `Permission: ${permissionOf(tool.function.name)}; ${tool.defaultToolPolicy === "allowedWithoutPermission" ? "runs without asking" : "the user is asked"}`,
    ...(about
      ? [
          `Side effects: ${about.effects}`,
          `Limits: ${about.limits}`,
          ...(about.needs ? [`Needs: ${about.needs}`] : []),
        ]
      : []),
    `Built in, version ${CATALOG_VERSION}, available`,
    ...(more.length > 0
      ? [`The same tool does: ${more.map((x) => x.name).join(", ")}`]
      : []),
  ].join("\n");
}

export const findCapabilitiesImpl: ToolImpl = async (args, extras) => {
  const kind = args.kind as Kind | undefined;
  if (args.guide) {
    const { id } = await workspaceIdentity(extras.ide);
    const ledger = extras.ledgerId ? loadTask(id, extras.ledgerId) : undefined;
    const done = args.guide === "tool" ? undefined : procedureOf(ledger);
    return [
      item(`How to write a ${args.guide}`, guideFor(args.guide)),
      ...(done ? [item("What was done in this task", done)] : []),
    ];
  }
  const has = (tool: string) =>
    extras.config.tools.some((t) => t.function.name === tool);
  if (typeof args.name === "string" && !kind) {
    const text = builtIn(args.name.trim(), extras.config.tools);
    if (text) return [item(args.name.trim(), text)];
  }
  if (typeof args.category === "string" && args.category) {
    if (!(args.category in CATEGORIES))
      throw wrong(
        `\`category\` is one of ${Object.keys(CATEGORIES).join(", ")}.`,
      );
    return [
      item(
        `Capabilities: ${args.category}`,
        [
          CATEGORIES[args.category as Category],
          ...OPERATIONS.filter(
            (o) => o.category === args.category && has(o.tool),
          ).map(operationLine),
          HOW_TO_CALL,
        ].join("\n"),
      ),
    ];
  }
  const { capabilities, drafts } = await manager().list(extras.ide);
  if (args.name) {
    const name = getStringArg(args, "name");
    const c = await manager().find(extras.ide, name, kind);
    const d = drafts.find((x) => x.name === name && (!kind || x.kind === kind));
    if (!c && !d)
      throw wrong(
        `There is nothing called "${name}". Leave out name to see what there is.`,
      );
    const max = readBudgetChars(
      extras.config.selectedModelByRole.chat?.contextLength,
    );
    const files = (f: Record<string, string>) =>
      Object.entries(f)
        .map(([p, text]) => `=== ${p}\n${text}`)
        .join("\n")
        .slice(0, max);
    const out: string[] = [];
    if (c) {
      out.push(
        line(c),
        ...(c.needs.length > 0 ? [`Uses: ${c.needs.join("; ")}`] : []),
        ...(c.history.length > 1
          ? [`Versions: ${c.history.map((h) => h.version).join(", ")}`]
          : []),
        // a skill is read with read_skill, which keeps its version for the task
        c.kind === "skill" && c.status === "ready"
          ? `Files: ${c.files.join(", ")}. Read it with read_skill.`
          : files(c.content),
      );
    }
    if (d)
      out.push(
        `Draft ${d.kind} ${d.name} ${d.version}: ${d.state.replace(/_/g, " ")}`,
        ...d.checks.map(
          (x) =>
            `${x.ok ? "ok" : "WRONG"} ${x.name}${x.detail ? `: ${x.detail}` : ""}`,
        ),
        ...(c
          ? []
          : [
              files(
                (await manager().readDraft(extras.ide, d.kind, d.name))!.files,
              ),
            ]),
      );
    return [item(name, out.join("\n"))];
  }
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const found = query
    ? await manager().search(extras.ide, query, kind)
    : capabilities.filter((c) => !kind || c.kind === kind);
  const built = query && !kind ? rank(query).filter((x) => has(x.op.tool)) : [];
  const now = query && !kind ? toolsAsked({ query }).filter(has) : [];
  // of servers and extensions: they are in the list of the model already
  const words = query
    .toLowerCase()
    .split(/\W+/)
    .filter((w: string) => w.length > 3);
  const others = extras.config.tools.filter(
    (t) =>
      t.group !== CUSTOM_TOOL_GROUP &&
      t.group !== BUILT_IN_GROUP_NAME &&
      words.some((w: string) =>
        `${t.function.name} ${t.function.description}`
          .toLowerCase()
          .includes(w),
      ),
  );
  const own = drafts.filter((d) => (!kind || d.kind === kind) && !query);
  const usable = KINDS.filter((k) =>
    found.some((c) => c.kind === k && c.status === "ready"),
  );
  return [
    item(
      "Capabilities",
      [
        ...(built.length > 0
          ? [
              "Built-in:",
              ...built.map((x) => operationLine(x.op)),
              `In your list from now on: ${now.join(", ")}. ${HOW_TO_CALL}`,
              "",
            ]
          : []),
        found.length > 0
          ? found.slice(0, 30).map(line).join("\n")
          : query
            ? `${built.length > 0 ? "No skill, custom tool or workflow" : "Nothing"} fits "${query}".${built.length > 0 ? "" : ` Search with other words, or look at a category: ${Object.keys(CATEGORIES).join(", ")}. If it is really missing and wanted more than once, draft_capability can make it; the user decides about installing it.`}`
            : "There are no skills, custom tools or workflows yet.",
        ...(others.length > 0
          ? [
              "From servers and extensions, in your list already:",
              ...others
                .slice(0, 8)
                .map(
                  (t) =>
                    `- ${t.function.name} [${t.group}]: ${(t.function.description ?? "").replace(/\s+/g, " ").slice(0, 140)}`,
                ),
            ]
          : []),
        ...(query || kind
          ? []
          : [
              "",
              "Built-in, by category (category=… lists the operations, query=… searches them):",
              ...Object.entries(CATEGORIES).map(([k, v]) => `- ${k}: ${v}`),
            ]),
        ...(found.length > 30
          ? [`${found.length - 30} more; search with query.`]
          : []),
        ...(usable.length > 0
          ? [`To use: ${usable.map((k) => `${k}: ${HOW[k]}`).join("; ")}.`]
          : []),
        ...(own.length > 0
          ? [
              "Drafts:",
              ...own.map(
                (d) =>
                  `- ${d.kind} ${d.name} ${d.version}: ${d.state.replace(/_/g, " ")}`,
              ),
            ]
          : []),
      ].join("\n"),
    ),
  ];
};

export const draftCapabilityImpl: ToolImpl = async (args, extras) => {
  const kind = args.kind as Kind;
  const files: Record<string, string> = {};
  for (const f of args.files as { path: string; content: string }[])
    // a model likes to name the folder, too
    files[
      f.path
        .replace(/^\.\//, "")
        .replace(
          new RegExp(
            `^(?:\\.continue/)?(?:skills|tools|workflows)/(?:${String(args.name).replace(/[^\w-]/g, "")}/)?`,
          ),
          "",
        )
    ] = f.content;
  const { draft: d, alike } = await manager().draft(extras.ide, {
    kind,
    name: getStringArg(args, "name"),
    files,
    update: args.update === true,
  });
  const ready = d.state === "awaiting_approval";
  return [
    item(
      `Draft: ${d.name}`,
      [
        `Draft of the ${kind} ${d.name} ${d.version}: ${ready ? "all checks passed" : "NOT ready"}. It is not active.`,
        ...d.checks.map(
          (c) =>
            `${c.ok ? "ok" : "WRONG"} ${c.name}${c.detail ? `: ${c.detail}` : ""}`,
        ),
        ...(alike.length > 0
          ? [
              `Similar and there already: ${alike.join("; ")}. If one of them does it, use or extend it and say so to the user.`,
            ]
          : []),
        ready
          ? `Next: change_capability action=install kind=${kind} name=${d.name}; the user then sees it and decides.`
          : `Send the corrected files with draft_capability again (${MAIN[kind]}${kind === "tool" ? " or tests.json" : ""}); the others stay.`,
      ].join("\n"),
    ),
  ];
};

export const planChangeCapability = (args: any, ide: IDE): Promise<PlanDraft> =>
  manager().planChange(ide, args as ChangeRequest);

export const changeCapabilityImpl: ToolImpl = async (_args, extras) => {
  const run = extras.plan?.run;
  // there is no way here without the plan the user has seen
  if (run?.by !== "capability")
    throw new Error("Not run: the user has to approve this first.");
  const { by: _, ...change } = run;
  return [item("Capability", await manager().apply(extras.ide, change))];
};

/** Starting one is shown to the user as the steps it consists of. */
export async function planRunWorkflow(args: any, ide: IDE): Promise<PlanDraft> {
  if (args.step || args.resume)
    return {
      tool: BuiltInToolNames.RunWorkflow,
      kind: "workflow",
      title: "Go on with the workflow",
      approve: "Go on",
      run: { by: "none" },
      shown: {
        effects: [
          "The steps that are left run. Edits and commands ask you as they always do.",
        ],
        effectsKnown: true,
        notes: [],
      },
    };
  if (!args.name)
    throw wrong(
      "`name` is missing: which workflow? find_capabilities lists them.",
    );
  const run = await manager().startWorkflow(
    ide,
    getStringArg(args, "name"),
    args.inputs ?? {},
    "0",
  );
  const { workflow: w } = run;
  return {
    tool: BuiltInToolNames.RunWorkflow,
    kind: "workflow",
    title: "Run workflow",
    approve: "Run",
    run: { by: "workflow", name: w.name, hash: run.hash, inputs: run.inputs },
    shown: {
      capability: {
        action: "run",
        what: "workflow",
        name: w.name,
        description: w.description,
        version: w.version,
        place: "",
        files: [],
        checks: [],
        notes: [],
        steps: w.steps.map(describeStep),
        ...(Object.keys(run.inputs).length > 0 && {
          parameters: Object.entries(run.inputs)
            .map(([k, v]) => `${k}: ${v}`)
            .join("\n"),
        }),
      },
      effects: [
        "Its steps are ordinary tool calls. Edits and commands ask you as they always do.",
      ],
      effectsKnown: true,
      notes: [],
    },
  };
}

export const runWorkflowImpl: ToolImpl = async (args, extras) => {
  // the chat keeps the account of a run (gui/src/util/workflowSteps.ts); here it only begins
  if (args.step || args.resume)
    return [
      item(
        "Workflow",
        args.resume
          ? "The workflow goes on."
          : `Noted for the step "${args.step}".`,
      ),
    ];
  const plan = extras.plan?.run;
  const run = await manager().startWorkflow(
    extras.ide,
    getStringArg(args, "name"),
    plan?.by === "workflow" ? plan.inputs : (args.inputs ?? {}),
    randomBytes(4).toString("hex"),
  );
  if (plan?.by === "workflow" && plan.hash !== run.hash)
    throw new Error("Not run: the workflow has changed since it was shown.");
  const main = await manager().find(extras.ide, run.workflow.name, "workflow");
  if (main) manager().noteUse(main.path);
  return [
    {
      ...item(
        `Workflow: ${run.workflow.name}`,
        `The workflow ${run.workflow.name} ${run.workflow.version} has begun. Its steps:\n${renderRun(run, [])}\nThey run by themselves; wait for the ones that are given to you.`,
      ),
      workflow: run,
    },
  ];
};
