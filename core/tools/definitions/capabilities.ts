import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";
import { PURPOSE } from "../approval/plan";

const KIND = { type: "string", enum: ["skill", "tool", "workflow"] };

/**
 * Four tools for skills, custom tools and workflows (core/capabilities). Their schemas are the same
 * in every conversation; what there is and how something is written is asked for, not told in here.
 */
export const findCapabilitiesTool: Tool = {
  type: "function",
  displayTitle: "Find Capabilities",
  wouldLikeTo: "look for skills, tools and workflows",
  isCurrently: "looking for skills, tools and workflows",
  hasAlready: "looked for skills, tools and workflows",
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.FindCapabilities,
    description:
      'Find a tool for something that is not in your list, before you fall back to the terminal. Say in query what you want to do ("compare two schemas", "is a port free", "check the API against the code"): it answers with the operations that fit and adds their tools to your list. There are tools for databases, data files, the project (features, routes, env variables), HTTP APIs, Git history, test failures, this computer, documents, and web research. It also finds skills (instructions), custom tools and workflows of the workspace, installed ones and drafts. name shows one in full, category lists one area, guide says how to write one: read it before draft_capability.',
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words of the task" },
        name: { type: "string" },
        category: { type: "string", description: "For example database" },
        kind: KIND,
        guide: { ...KIND, description: "How to write one of this kind" },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
};

export const draftCapabilityTool: Tool = {
  type: "function",
  displayTitle: "Draft Capability",
  wouldLikeTo: "draft the {{{ kind }}} {{{ name }}}",
  isCurrently: "drafting and checking the {{{ kind }}} {{{ name }}}",
  hasAlready: "drafted the {{{ kind }}} {{{ name }}}",
  // of the workspace nothing is touched, and nothing is loaded; it is still not for Plan mode
  readonly: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DraftCapability,
    description:
      "Create or change a draft and check it (for a tool also its tests). A draft is not active. Only when the user wants something reusable; look with find_capabilities first whether it exists.",
    parameters: {
      type: "object",
      required: ["kind", "name", "files"],
      properties: {
        kind: KIND,
        name: {
          type: "string",
          description:
            "skill, workflow: words-with-dashes; tool: words_with_underscores",
        },
        files: {
          type: "array",
          description:
            "skill: SKILL.md, references/*.md; tool: index.js, tests.json; workflow: workflow.yaml. Files not sent stay as they are; empty content removes one",
          items: {
            type: "object",
            required: ["path", "content"],
            properties: {
              path: { type: "string" },
              content: { type: "string" },
            },
          },
        },
        update: {
          type: "boolean",
          description: "New version of an installed one",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
};

export const changeCapabilityTool: Tool = {
  type: "function",
  displayTitle: "Change Capability",
  wouldLikeTo: "{{{ action }}} the {{{ kind }}} {{{ name }}}",
  isCurrently: "changing the {{{ kind }}} {{{ name }}}",
  hasAlready: "changed the {{{ kind }}} {{{ name }}}",
  readonly: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ChangeCapability,
    description:
      "Ask the user to install a checked draft, or to enable, disable, revert or remove an installed one. The user always decides; their no is final for that version.",
    parameters: {
      type: "object",
      required: ["action", "kind", "name"],
      properties: {
        action: {
          type: "string",
          enum: ["install", "enable", "disable", "revert", "remove"],
        },
        kind: KIND,
        name: { type: "string" },
        scope: {
          type: "string",
          enum: ["workspace", "user"],
          description:
            "Where to install: this workspace (default) or all of the user's",
        },
        version: { type: "string", description: "For revert" },
        purpose: PURPOSE,
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  // no setting changes this: whoever may install capabilities may do anything
  evaluateToolCallPolicy: (policy) =>
    policy === "disabled" ? policy : "allowedWithPermission",
};

export const runWorkflowTool: Tool = {
  type: "function",
  displayTitle: "Run Workflow",
  wouldLikeTo: "run the workflow {{{ name }}}",
  isCurrently: "starting the workflow {{{ name }}}",
  hasAlready: "started the workflow {{{ name }}}",
  readonly: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.RunWorkflow,
    description:
      "Start an installed workflow with name and inputs; its steps then run by themselves. For a step that is given to you: step, ok and result when you have done it. resume=true goes on after a stop or a failure.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        inputs: { type: "object", additionalProperties: true },
        step: { type: "string", description: "Your step that has ended" },
        ok: { type: "boolean" },
        result: { type: "string", description: "What came of it, short" },
        resume: { type: "boolean" },
        purpose: PURPOSE,
      },
    },
  },
  // Only the start is a decision, and it always is one: to say that a step is done, or to go on,
  // needs none. A call can be asked about more strictly than its tool, never less.
  defaultToolPolicy: "allowedWithoutPermission",
  evaluateToolCallPolicy: (policy, args) =>
    policy === "disabled" || args.step || args.resume
      ? policy
      : "allowedWithPermission",
};
