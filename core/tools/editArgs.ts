import { formatPatch, parsePatch } from "../edit/applyPatch/parse";
import { BuiltInToolNames as T } from "./builtIn";

/**
 * One spelling for the arguments of the edit tools.
 *
 * Models know several edit tools by heart and mix their argument names, send a list as a JSON
 * string, or one edit without the list. Every part of the extension that looks at an edit (the
 * guards, the task state, the preview, the tool itself) reads the arguments after this, so none
 * of them has to know the variants. Only names are changed here; a value is never made up.
 */

const PATH = ["path", "file_path", "filePath", "file", "filename"];
const OLD = ["oldString", "old_text", "oldText", "old_str", "old", "search"];
const NEW = [
  "newString",
  "new_text",
  "newText",
  "new_str",
  "new",
  "replace",
  "replacement",
];
const TEXT = [
  "new_text",
  "text",
  "content",
  "contents",
  "new_string",
  "newString",
  "newContent",
  "new_content",
];

const NAMES: Record<string, Record<string, string[]>> = {
  [T.ApplyPatch]: { patch: ["input", "diff", "patchText", "content", "text"] },
  [T.MultiEdit]: { filepath: PATH, edits: ["changes", "replacements"] },
  [T.SingleFindAndReplace]: {
    filepath: PATH,
    old_string: OLD,
    new_string: NEW,
    replace_all: ["replaceAll"],
  },
  [T.ReplaceLines]: {
    filepath: PATH,
    startLine: ["start_line", "start", "from", "line"],
    endLine: ["end_line", "end", "to"],
    newText: TEXT,
  },
  [T.InsertLines]: {
    filepath: PATH,
    afterLine: ["after_line", "after", "line", "insertLine", "insert_line"],
    newText: TEXT,
  },
  [T.CreateNewFile]: {
    filepath: PATH,
    contents: ["content", "text", "file_text", "code"],
  },
  [T.EditExistingFile]: { filepath: PATH },
};

const EDIT = NAMES[T.SingleFindAndReplace];

type Args = Record<string, unknown>;

function rename(args: Args, names: Record<string, string[]>): Args {
  const out = { ...args };
  for (const [name, others] of Object.entries(names)) {
    if (out[name] !== undefined && out[name] !== null) continue;
    // a name that is itself an argument of this tool means that one
    const other = others.find(
      (o) => !(o in names) && out[o] !== undefined && out[o] !== null,
    );
    if (other === undefined) continue;
    out[name] = out[other];
    delete out[other];
  }
  return out;
}

const isArgs = (x: unknown): x is Args =>
  !!x && typeof x === "object" && !Array.isArray(x);

function parsed(x: unknown): unknown {
  if (typeof x !== "string" || !/^\s*[[{]/.test(x)) return x;
  try {
    return JSON.parse(x);
  } catch {
    return x;
  }
}

function flag(x: unknown): unknown {
  if (x === null || x === "") return undefined;
  if (typeof x !== "string") return x;
  const v = x.trim().toLowerCase();
  return v === "true" ? true : v === "false" ? false : x;
}

function oneEdit(e: unknown): unknown {
  if (!isArgs(e)) return e;
  const { filepath: _path, ...names } = EDIT;
  const out = rename(e, names);
  if ("replace_all" in out) {
    out.replace_all = flag(out.replace_all);
    if (out.replace_all === undefined) delete out.replace_all;
  }
  return out;
}

export function normalizeEditArgs(
  tool: string,
  args: unknown,
): Record<string, any> {
  const names = NAMES[tool];
  if (!names || !isArgs(args)) return (args ?? {}) as Record<string, any>;
  // {"arguments": {...}} around the arguments
  const inner = parsed(args.arguments ?? args.parameters);
  let out = rename(
    Object.keys(args).length === 1 && isArgs(inner) ? inner : args,
    names,
  );

  if (tool === T.SingleFindAndReplace) out = oneEdit(out) as Args;
  if (tool === T.MultiEdit) {
    let edits = parsed(out.edits);
    if (isArgs(edits)) edits = [edits];
    if (edits === undefined || edits === null) {
      const { filepath, ...rest } = out;
      const single = oneEdit(rest);
      if (isArgs(single) && "old_string" in single) {
        out = { filepath };
        edits = [single];
      }
    }
    if (Array.isArray(edits)) {
      out = { ...out, edits: edits.map((e) => oneEdit(parsed(e))) };
    }
  }
  if (tool === T.ApplyPatch) {
    let patch = parsed(out.patch);
    if (isArgs(patch) && typeof patch.patch === "string") patch = patch.patch;
    if (Array.isArray(patch) && patch.every((l) => typeof l === "string")) {
      patch = patch.join("\n");
    }
    if (typeof patch === "string") {
      try {
        const file = [out.filepath, ...PATH.map((p) => out[p])].find(
          (p) => typeof p === "string" && p.trim(),
        ) as string | undefined;
        patch = formatPatch(parsePatch(patch, file));
      } catch {
        // stays as it was written: the tool says what is wrong with it
      }
      out = { ...out, patch };
    }
  }
  return out;
}
