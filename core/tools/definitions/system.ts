import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const systemInspectTool: Tool = {
  type: "function",
  displayTitle: "Inspect System",
  wouldLikeTo: "look at the {{{ what }}} of this computer",
  isCurrently: "looking at the {{{ what }}} of this computer",
  hasAlready: "looked at the {{{ what }}} of this computer",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.SystemInspect,
    description:
      "Measures this computer; changes nothing. overview: memory, processor, disks, GPU and the largest processes. Or one of them: memory, cpu, disk, gpu, processes (name= filters). ports: what listens, or whether ports= are free. runtimes: versions of programs (name=node,python) and whether they fit what the project asks for. dependencies: packages that are missing or in a wrong version. service: state of one (name=). containers: Docker. Use it instead of shell commands.",
    parameters: {
      type: "object",
      required: ["what"],
      properties: {
        what: {
          type: "string",
          enum: [
            "overview",
            "memory",
            "cpu",
            "disk",
            "gpu",
            "processes",
            "ports",
            "runtimes",
            "dependencies",
            "service",
            "containers",
          ],
        },
        name: {
          type: "string",
          description: "Of a process, program or service",
        },
        ports: { type: "array", items: { type: "number" } },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
};
