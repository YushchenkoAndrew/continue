import { Tool } from "../..";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { PATCH_EXAMPLE } from "../../edit/applyPatch/parse";
import { planPatchFromIde } from "../../edit/applyPatch/planFromIde";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const applyPatchTool: Tool = {
  type: "function",
  displayTitle: "Apply Patch",
  wouldLikeTo: "apply a patch",
  isCurrently: "applying a patch",
  hasAlready: "applied a patch",
  readonly: false,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ApplyPatch,
    description:
      "Edit several places or files in one call. Each change is found by the lines it quotes, so copy them from the file, with one or two unchanged lines around a change. All of the patch is applied or nothing.",
    parameters: {
      type: "object",
      required: ["patch"],
      properties: {
        patch: {
          type: "string",
          description: `Unchanged lines start with a space, removed ones with "-", added ones with "+". "@@" starts another place in the same file. Format:\n${PATCH_EXAMPLE.replace("*** End Patch", "*** Add File: src/new.ts\n+first line\n*** End Patch")}`,
        },
      },
    },
  },
  systemMessageDescription: {
    prefix: `To edit multiple places/files, use ${BuiltInToolNames.ApplyPatch}:`,
    exampleArgs: [["patch", PATCH_EXAMPLE]],
  },
  defaultToolPolicy: "allowedWithPermission",
  preprocessArgs: async (args, extras) => {
    const files = await planPatchFromIde(
      String(args.patch ?? ""),
      extras.ide,
      throwIfFileIsSecurityConcern,
    );
    return { ...args, summary: files.map((f) => f.label) };
  },
};
