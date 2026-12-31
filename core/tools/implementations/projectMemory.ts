import { CustomToolManager } from "../custom/manager";
import { ToolImpl } from ".";
import { IDE, ToolExtras } from "../..";
import {
  isUnfinished,
  renderBrief,
  renderMetrics,
  TaskSummary,
} from "../../util/taskLedger";
import {
  loadTask,
  taskOutcomes,
  unfinishedTasks,
  workspaceIdentity,
} from "../../util/taskStore";
import {
  applyMemoryOp,
  Doc,
  docOwner,
  MAX_FILE_CHARS,
  memoryPaths,
  MemoryOp,
  parseDoc,
  PROJECT_SECTIONS,
  readingLength,
  renderDoc,
  TASK_SECTIONS,
  validateEntryText,
} from "../memory/memoryStore";
import { doubtAbout, showEntry, sourcesOf } from "../memory/knowledge";
import { stepToLine } from "../memory/plan";
import { writeAsAi } from "./aiWrite";

async function root(ide: IDE): Promise<string> {
  const dir = (await ide.getWorkspaceDirs())[0];
  if (!dir) throw new Error("No workspace folder is open.");
  return dir;
}

async function readIfExists(ide: IDE, uri: string): Promise<string> {
  try {
    return (await ide.fileExists(uri)) ? await ide.readFile(uri) : "";
  } catch {
    return "";
  }
}

/** The file as `writeAsAi` wants it: its text, or undefined when there is none yet. */
export async function existingText(ide: IDE, uri: string) {
  return (await ide.fileExists(uri)) ? await ide.readFile(uri) : undefined;
}

function result(name: string, content: string) {
  return [{ name, description: name, content }];
}

function limit(text: string, section: string | undefined): string {
  if (!section) return text;
  const lines = text.split("\n");
  const start = lines.findIndex(
    (l) => l.trim().toLowerCase() === `## ${section.toLowerCase()}`,
  );
  if (start === -1) return `(no "${section}" section yet)`;
  let end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  if (end === -1) end = lines.length;
  return lines.slice(start, end).join("\n").trim();
}

export const getProjectMemoryImpl: ToolImpl = async (args, extras) => {
  const { project } = memoryPaths(await root(extras.ide));
  const text = await readIfExists(extras.ide, project);
  if (!text.trim()) {
    return result(
      "Project memory",
      "No project memory yet. Use update_project_memory to record verified facts.",
    );
  }
  // facts whose files changed are told apart from those that still hold
  const doc = parseDoc(text, PROJECT_SECTIONS);
  let doubtful = 0;
  const shown: string[] = [];
  for (const section of PROJECT_SECTIONS) {
    if (doc[section].length === 0) continue;
    shown.push(`## ${section}`);
    for (const e of doc[section]) {
      const doubt = await doubtAbout(extras.ide, e);
      if (doubt) doubtful++;
      shown.push(`- ${showEntry(e, doubt)}`);
    }
  }
  // written by hand in another form: as it is
  const readable = shown.length > 0 ? shown.join("\n") : text;
  const section = typeof args?.section === "string" ? args.section : undefined;
  return result(
    "Project memory",
    [
      limit(readable, section),
      ...(doubtful > 0
        ? [
            `${doubtful} to check again: look at the file, then op="update" (or "remove") with match.`,
          ]
        : []),
    ].join("\n"),
  );
};

export const updateProjectMemoryImpl: ToolImpl = async (args, extras) => {
  const { project } = memoryPaths(await root(extras.ide));
  const op = String(args?.op ?? "add") as MemoryOp;
  if (!["add", "update", "remove"].includes(op))
    throw new Error('op must be "add", "update" or "remove".');
  const section = String(args?.section ?? "").toLowerCase();
  const status =
    args?.status === "verified"
      ? "verified"
      : args?.status === "assumed"
        ? "assumed"
        : "";
  const base = await existingText(extras.ide, project);
  const doc: Doc = parseDoc(base ?? "", PROJECT_SECTIONS);
  // before looking for files in a text that is not going to be stored
  const wrong =
    op !== "remove" && typeof args?.text === "string"
      ? validateEntryText(args.text)
      : undefined;
  if (wrong) throw new Error(wrong);
  const { from, missing } =
    op === "remove"
      ? { from: undefined, missing: [] }
      : await sourcesOf(
          extras.ide,
          String(args?.text ?? ""),
          ([] as unknown[]).concat(args?.files ?? []).map(String),
        );
  if (missing.length > 0)
    throw new Error(`No such file: ${missing.join(", ")}. Nothing was stored.`);
  const message = applyMemoryOp(
    doc,
    section,
    op,
    args?.text,
    status,
    args?.match,
    from,
  );
  const rendered = renderDoc(
    "Project memory",
    doc,
    PROJECT_SECTIONS,
    "Maintained by the coding agent; entries are tagged [verified] or [assumed].",
  );
  if (readingLength(rendered) > MAX_FILE_CHARS) {
    throw new Error(
      `Project memory would exceed ${MAX_FILE_CHARS} characters. Remove outdated entries first.`,
    );
  }
  await writeAsAi(extras, project, rendered, {
    description: "Update project memory",
    base,
    internal: true,
  });
  return result(
    "Project memory",
    `${message}${from ? ` It is marked for a new check when ${from.files.map((f) => f.path).join(", ")} changes.` : status === "verified" ? " No file was named that shows it, so it cannot be told when it is out of date." : ""} (file: .continue/memory/project.md)`,
  );
};

/**
 * The state file as this call may continue it. It describes one task; when it was written for
 * another one, its contents are not mixed into this one. That task has its own ledger, except in
 * files from before ledgers existed, which are kept next to it.
 */
export async function openTaskDoc(
  extras: ToolExtras,
  uri: string,
  previousUri: string,
): Promise<{ base: string | undefined; doc: Doc }> {
  const base = await existingText(extras.ide, uri);
  const owner = docOwner(base ?? "");
  if (!base?.trim() || !extras.ledgerId || owner === extras.ledgerId)
    return { base, doc: parseDoc(base ?? "", TASK_SECTIONS) };
  if (!owner) {
    await writeAsAi(extras, previousUri, base, {
      description: "Keep the previous task state",
      base: await existingText(extras.ide, previousUri),
      internal: true,
    });
  }
  const doc = parseDoc("", TASK_SECTIONS);
  // a task taken up again brings its plan, so progress is updated instead of planned anew
  const { id } = await workspaceIdentity(extras.ide);
  for (const step of loadTask(id, extras.ledgerId)?.steps ?? []) {
    if (step.state === "superseded") continue;
    const status =
      step.state === "completed"
        ? "done"
        : step.state === "needs_verification"
          ? "in_progress"
          : step.state;
    doc.plan.push({
      status: "",
      text: stepToLine({ text: step.text, status, note: step.note }),
    });
  }
  return { base, doc };
}

const TASK_ARRAY_FIELDS = [
  "done",
  "findings",
  "files",
  "decisions",
  "remaining",
] as const;

export const saveTaskStateImpl: ToolImpl = async (args, extras) => {
  const { task, previousTask } = memoryPaths(await root(extras.ide));
  const { base, doc } = await openTaskDoc(extras, task, previousTask);

  // Provided sections replace the old ones, so the state never accumulates stale entries.
  const set = (section: string, items: unknown) => {
    const list = (Array.isArray(items) ? items : [items])
      .map((x) => String(x).trim())
      .filter(Boolean);
    for (const t of list) {
      const problem = validateEntryText(t);
      if (problem) throw new Error(`${section}: ${problem}`);
    }
    doc[section] = list
      .slice(0, 25)
      .map((text) => ({ status: "" as const, text }));
  };
  if (typeof args?.objective === "string" && args.objective.trim())
    set("objective", [args.objective]);
  for (const f of TASK_ARRAY_FIELDS)
    if (args?.[f] !== undefined) set(f, args[f]);

  const rendered = renderDoc(
    "Task state",
    doc,
    TASK_SECTIONS,
    "Progress of the current task; overwritten as work advances.",
    extras.ledgerId,
  );
  if (rendered.length > MAX_FILE_CHARS)
    throw new Error(
      `Task state would exceed ${MAX_FILE_CHARS} characters; condense it.`,
    );
  await writeAsAi(extras, task, rendered, {
    description: "Save task state",
    base,
    internal: true,
  });
  return result("Task state", "Task state saved (.continue/memory/task.md).");
};

function taskLine(t: TaskSummary): string {
  const files = t.files.length ? `; changed ${t.files.join(", ")}` : "";
  return `- id=${t.id} [${t.status}, ${t.done}/${t.total}] ${t.request.slice(0, 160)}${files}`;
}

/** Runs of the user's own tools in this window, for `/report`: counts and errors, no output. */
function customToolActivity(): string[] {
  const used = CustomToolManager.getInstance()
    .list()
    .tools.filter((t) => t.runs > 0);
  return used.length === 0
    ? []
    : [
        `Custom tools: ${used
          .map(
            (t) =>
              `${t.name} ${t.runs} runs${t.failures ? `, ${t.failures} failed` : ""}`,
          )
          .join("; ")}`,
      ];
}

/**
 * The state of the current task, or of the one asked for, from its ledger. It is found by task and
 * workspace: that it was worked on in another conversation says nothing against it.
 */
export const getTaskStateImpl: ToolImpl = async (args, extras) => {
  const { id: workspace } = await workspaceIdentity(extras.ide);
  const wanted =
    typeof args?.task === "string" && args.task.trim()
      ? args.task.trim()
      : undefined;
  const id = wanted ?? extras.ledgerId;
  const ledger = id ? loadTask(workspace, id) : undefined;
  if (wanted && !ledger)
    throw new Error(`No task "${wanted}" in this workspace.`);

  const others = unfinishedTasks(workspace).filter((t) => t.id !== id);
  const parts: string[] = [];
  if (ledger) {
    parts.push(
      `Task ${ledger.id} (${ledger.status}${wanted && isUnfinished(ledger) ? ", now the task of this conversation" : ""})`,
      renderBrief(ledger, true),
    );
    if (args?.activity) {
      const outcomes = Object.entries(taskOutcomes(workspace))
        .map(([k, n]) => `${n} ${k}`)
        .join(", ");
      parts.push(
        "Agent activity:",
        ...renderMetrics(ledger),
        ...customToolActivity(),
        `Tasks: ${outcomes}`,
      );
    }
  } else {
    const { task } = memoryPaths(await root(extras.ide));
    parts.push(
      (await readIfExists(extras.ide, task)).trim() || "No saved task state.",
    );
  }
  if (others.length > 0)
    parts.push(
      "Other unfinished tasks in this workspace (read one with task=<id>, only if the user means it):",
      ...others.slice(0, 6).map(taskLine),
    );
  return result("Task state", parts.join("\n"));
};
