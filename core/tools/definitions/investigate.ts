import type { Tool } from "../..";
import { PURPOSE } from "../approval/plan";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const projectInspectTool: Tool = {
  type: "function",
  displayTitle: "Investigate Project",
  wouldLikeTo: "investigate the project: {{{ what }}} {{{ name }}}",
  isCurrently: "investigating the project: {{{ what }}} {{{ name }}}",
  hasAlready: "investigated the project: {{{ what }}} {{{ name }}}",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ProjectInspect,
    description:
      'Answers a question about the whole project in one call. feature (name): routes, services, data access, models and tests that belong to it; begin with this for "how does X work". routes: addresses that the source answers (name filters). environment: variables that are read, where, and whether they are set; names only. dependency (name): version of a package, where it is imported and what is taken from it. configuration: files by kind. untested: source files that no test imports (name: a folder).',
    parameters: {
      type: "object",
      required: ["what"],
      properties: {
        what: {
          type: "string",
          enum: [
            "feature",
            "routes",
            "environment",
            "dependency",
            "configuration",
            "untested",
          ],
        },
        name: { type: "string" },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
};

export const apiInspectTool: Tool = {
  type: "function",
  displayTitle: "Inspect API",
  wouldLikeTo: "inspect the API: {{{ what }}} {{{ endpoint }}}",
  isCurrently: "inspecting the API: {{{ what }}} {{{ endpoint }}}",
  hasAlready: "inspected the API: {{{ what }}} {{{ endpoint }}}",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ApiInspect,
    description:
      "OpenAPI/Swagger descriptions in the project, and the source against them. overview; endpoints (search); endpoint: parameters, body and answers of one; compare: described endpoints against the routes of the source, with bodies and query parameters; compare_versions: spec against with, and what would break a client; callers: code that asks for an endpoint; routes: what the source answers, without a description.",
    parameters: {
      type: "object",
      required: ["what"],
      properties: {
        what: {
          type: "string",
          enum: [
            "overview",
            "endpoints",
            "endpoint",
            "compare",
            "compare_versions",
            "callers",
            "routes",
          ],
        },
        endpoint: { type: "string", description: "GET /users/{id}" },
        search: { type: "string" },
        spec: {
          type: "string",
          description: "The file; can be left out if there is one",
        },
        with: {
          type: "string",
          description: "The file with the other version",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
};

export const apiRequestTool: Tool = {
  type: "function",
  displayTitle: "API Request",
  wouldLikeTo: "send {{{ method }}} {{{ url }}}",
  isCurrently: "sending {{{ method }}} {{{ url }}}",
  hasAlready: "sent {{{ method }}} {{{ url }}}",
  readonly: false,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ApiRequest,
    description:
      "Send one HTTP request, for example to the server that the user is developing. The user sees and approves each one. Redirects are not followed, secrets are not added, the answer is cut to what is useful. To read web pages use fetch_url.",
    parameters: {
      type: "object",
      required: ["url"],
      properties: {
        method: {
          type: "string",
          enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
        },
        url: { type: "string", description: "The whole address" },
        headers: { type: "object" },
        body: {
          type: ["string", "object", "array"],
          description: "Text or JSON",
        },
        purpose: PURPOSE,
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  // a GET can change something too: that is for the server to decide, and for the user to know
  evaluateToolCallPolicy: (base) =>
    base === "disabled" ? base : "allowedWithPermission",
};

export const gitInspectTool: Tool = {
  type: "function",
  displayTitle: "Explain Git Changes",
  wouldLikeTo: "look into the Git history: {{{ what }}} {{{ path }}}",
  isCurrently: "looking into the Git history: {{{ what }}} {{{ path }}}",
  hasAlready: "looked into the Git history: {{{ what }}} {{{ path }}}",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.GitInspect,
    description:
      "Explains Git data instead of listing it; read-only. changes: what the uncommitted changes do (or from..to): functions that are new, changed or gone, and signs of a regression, such as a removed function that is still used, changed parameters, a missing test, left debug output; task=true only for this task's files. trace: every commit that changed a function (path and symbol) or lines (path, line, end). introduced: the commit that brought a text into the code. Single commits, diffs and blame: the other git tools.",
    parameters: {
      type: "object",
      required: ["what"],
      properties: {
        what: { type: "string", enum: ["changes", "trace", "introduced"] },
        path: { type: "string" },
        symbol: { type: "string", description: "Function, method or class" },
        line: { type: "number" },
        end: { type: "number" },
        text: { type: "string", description: "Exact text, for introduced" },
        from: { type: "string", description: "Branch, tag or commit" },
        to: { type: "string" },
        task: { type: "boolean" },
        repo: { type: "string" },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
};

export const testInspectTool: Tool = {
  type: "function",
  displayTitle: "Explain Test Results",
  wouldLikeTo: "look at the test runs: {{{ what }}}",
  isCurrently: "looking at the test runs: {{{ what }}}",
  hasAlready: "looked at the test runs: {{{ what }}}",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.TestInspect,
    description:
      "Looks at test runs of this window; runs nothing. failure: the last failed run, with the place in the source, the way there, where the message is written, and which of these files were changed (name filters). compare: what fails now and did not before (a and b: run ids; default the last two of the same command). flaky: tests with another outcome although nothing was changed. runs: the list. error: the same as failure for an error or stack in text=, from a log or the user.",
    parameters: {
      type: "object",
      required: ["what"],
      properties: {
        what: {
          type: "string",
          enum: ["failure", "compare", "flaky", "runs", "error"],
        },
        name: {
          type: "string",
          description: "Part of the name of a test or file",
        },
        a: { type: "string", description: "Id of a run, for example R2" },
        b: { type: "string" },
        text: { type: "string", description: "The error with its stack" },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
};

export const fileInspectTool: Tool = {
  type: "function",
  displayTitle: "Inspect Files",
  wouldLikeTo: "inspect files: {{{ what }}} {{{ path }}}",
  isCurrently: "inspecting files: {{{ what }}} {{{ path }}}",
  hasAlready: "inspected files: {{{ what }}} {{{ path }}}",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.FileInspect,
    description:
      "Documents and files without reading them whole. structure: headings with their lines, or the keys of JSON/YAML. section (name): the text below one heading. tables: tables of a Markdown or HTML file. references: broken links, and which files name this one. compare (with): sections, keys or declarations that differ. related: what is imported, tested or changed together with a file. large, duplicates: over all files (path: a folder). For source code use file_outline, for CSV data_inspect.",
    parameters: {
      type: "object",
      required: ["what"],
      properties: {
        what: {
          type: "string",
          enum: [
            "structure",
            "section",
            "tables",
            "references",
            "compare",
            "related",
            "large",
            "duplicates",
          ],
        },
        path: { type: "string" },
        with: { type: "string", description: "The other file" },
        name: {
          type: "string",
          description: "A heading, or the number of a table",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
};
