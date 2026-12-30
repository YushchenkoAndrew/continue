import type { Tool } from "core";
import { getBaseToolDefinitions, serializeTool } from "core/tools";
import { editFileTool } from "core/tools/definitions";

/** Tools for a config of a test. A call of a tool that is not in the config is not run. */
export const offeredTools = (): Tool[] => [
  ...getBaseToolDefinitions().map(serializeTool),
  serializeTool(editFileTool),
  // tools of nobody, for scripted answers: they always ask
  ...["write_file", "make_file"].map((name) => ({
    ...serializeTool(editFileTool),
    group: "Test",
    function: { name, description: "Write a file" },
  })),
];
