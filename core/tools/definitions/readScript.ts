import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const runReadScriptTool: Tool = {
  type: "function",
  displayTitle: "Read Script",
  wouldLikeTo: "look things up with a script",
  isCurrently: "looking things up with a script",
  hasAlready: "looked things up with a script",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.RunReadScript,
    description:
      "Do many lookups in one call and keep only the answer. code is the body of an async JavaScript function; what it returns is all you see. " +
      "Use it to filter, join or count over many files; use single calls for one or two. It only reads.\n" +
      "tools.search(regex, {path, limit}) → [{path, line, text}]; tools.find(words) → {files: [{path, why, symbols}], tests}; tools.outline(path) → [{from, to, kind, name}]; " +
      "tools.imports(path), tools.importedBy(path) → [path]; tools.files(glob) → [path]; tools.read(path, from, to), tools.symbol(path, name) → text; tools.call(name, args) → text of any reading tool.\n" +
      'Example: const hits = await tools.search("OrderDto"); const users = [...new Set(hits.map(h => h.path))].filter(p => !p.includes("spec")); return { users };',
    parameters: {
      type: "object",
      properties: {
        code: { type: "string" },
        show: {
          type: "string",
          description:
            'Instead of code: a single result of an earlier run, "S2.3"',
        },
      },
    },
  },
  // An experiment: off until it is switched on in the tool settings. While it is off it takes no
  // place in a request. See "Scripts that only read" in the README.
  defaultToolPolicy: "disabled",
};
