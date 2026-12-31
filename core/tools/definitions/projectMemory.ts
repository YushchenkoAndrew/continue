import { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

const base = {
  type: "function" as const,
  group: BUILT_IN_GROUP_NAME,
  isInstant: true,
  toolCallIcon: "BookOpenIcon" as const,
};

export const getProjectMemoryTool: Tool = {
  ...base,
  displayTitle: "Get Project Memory",
  wouldLikeTo: "read project memory",
  isCurrently: "reading project memory",
  hasAlready: "read project memory",
  readonly: true,
  function: {
    name: BuiltInToolNames.GetProjectMemory,
    description:
      "Read stored facts about this project (architecture, conventions, dependencies, decisions, limitations).",
    parameters: {
      type: "object",
      properties: {
        section: { type: "string", description: "Optional: one section name" },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
};

export const updateProjectMemoryTool: Tool = {
  ...base,
  displayTitle: "Update Project Memory",
  wouldLikeTo: "update project memory ({{{ section }}})",
  isCurrently: "updating project memory ({{{ section }}})",
  hasAlready: "updated project memory ({{{ section }}})",
  readonly: false,
  function: {
    name: BuiltInToolNames.UpdateProjectMemory,
    description:
      "Add, update or remove one short fact (never code, secrets or file contents). Mark status verified only if you checked it in the code.",
    parameters: {
      type: "object",
      required: ["section"],
      properties: {
        op: {
          type: "string",
          enum: ["add", "update", "remove"],
          description: "Default add",
        },
        section: {
          type: "string",
          enum: [
            "architecture",
            "conventions",
            "dependencies",
            "decisions",
            "limitations",
          ],
        },
        text: {
          type: "string",
          description: "The fact (max 300 chars); for add and update",
        },
        status: { type: "string", enum: ["verified", "assumed"] },
        files: {
          type: "array",
          items: { type: "string" },
          description:
            "Files that show it; when they change it is marked for a new check",
        },
        match: {
          type: "string",
          description: "Substring of the entry to update/remove",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
};

export const saveTaskStateTool: Tool = {
  ...base,
  displayTitle: "Save Task State",
  wouldLikeTo: "save task progress",
  isCurrently: "saving task progress",
  hasAlready: "saved task progress",
  readonly: false,
  function: {
    name: BuiltInToolNames.SaveTaskState,
    description:
      "Record what you found out about the current task: files, commands and results are kept automatically, conclusions are not. Each field you pass replaces its previous value.",
    parameters: {
      type: "object",
      properties: {
        objective: { type: "string" },
        done: { type: "array", items: { type: "string" } },
        findings: { type: "array", items: { type: "string" } },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Affected files",
        },
        decisions: {
          type: "array",
          items: { type: "string" },
          description: "What was decided, and why",
        },
        dead_ends: {
          type: "array",
          items: { type: "string" },
          description: "What was tried and did not work, and why",
        },
        unknowns: {
          type: "array",
          items: { type: "string" },
          description: "Questions still open; [] when none",
        },
        hypotheses: {
          type: "array",
          description: "Explanations you consider, with what the evidence says",
          items: {
            type: "object",
            required: ["text", "state"],
            properties: {
              text: { type: "string" },
              state: {
                type: "string",
                enum: [
                  "unconfirmed",
                  "supported",
                  "confirmed",
                  "disproved",
                  "superseded",
                ],
              },
              evidence: { type: "string" },
            },
          },
        },
        remaining: {
          type: "array",
          items: { type: "string" },
          description: "Next steps",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
};

export const getTaskStateTool: Tool = {
  ...base,
  displayTitle: "Get Task State",
  wouldLikeTo: "restore saved task progress",
  isCurrently: "restoring saved task progress",
  hasAlready: "restored saved task progress",
  readonly: true,
  function: {
    name: BuiltInToolNames.GetTaskState,
    description:
      "Read the recorded state of the current task (or of task=<id>) and list the unfinished tasks of this workspace, whatever conversation they are from.",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "Id of an unfinished task" },
        evidence: {
          type: "string",
          description:
            "Id of an earlier result (E4): returns it without running anything",
        },
        part: {
          type: "number",
          description: "With evidence: this part of a long result, from 1",
        },
        find: {
          type: "string",
          description: "With evidence: only the lines around this text",
        },
        review: {
          type: "string",
          description:
            "What is known about a file that was read: FR3 or its path",
        },
        facts: {
          type: "string",
          description: "Findings with these words or ids, older ones included",
        },
        refresh: {
          type: "string",
          description:
            "With evidence: why it has to be collected again. Only then the call is really made again",
        },
        activity: {
          type: "boolean",
          description: "Include counts of tool calls and repeats",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
};
