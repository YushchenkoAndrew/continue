import { IDE } from "../..";
import { placeInWorkspace } from "../../util/workspacePath";
import { notFoundMessage, resolveEditPath } from "../resolveEditPath";
import {
  AlreadyApplied,
  FilePatch,
  Hunk,
  parsePatch,
  PatchError,
  planAdd,
  planUpdate,
} from "./applyPatch";

export interface PlannedFile {
  uri: string;
  path: string; // relative to the workspace
  isNew: boolean;
  /** the text the new content was computed from (updates only) */
  base?: string;
  content: string;
  label: string; // e.g. "src/a.ts (lines 10-14, 40)"
}

function rangesLabel(ranges: [number, number][]): string {
  return ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ");
}

const sameText = (a: string, b: string) =>
  a.replace(/\r\n/g, "\n").trimEnd() === b.replace(/\r\n/g, "\n").trimEnd();

/** The lines of a new file, for an update that only adds. */
function onlyAdded(hunks: Hunk[]): string[] | undefined {
  const lines = hunks.flatMap((h) => h.lines).filter((l) => l.s || !l.bare);
  return lines.every((l) => l.t === "+") ? lines.map((l) => l.s) : undefined;
}

/**
 * `checkPath` rejects paths the agent must not touch (secrets etc.). It is injected
 * because the security rules live in a Node-only module that the GUI bundle can't import.
 * The core-side preprocessing step passes it, and a failure there stops the tool call
 * before it is shown for approval.
 *
 * @param fallbackPath the file, for a patch that names none
 */
export async function planPatchFromIde(
  patchText: string,
  ide: IDE,
  checkPath?: (path: string) => void,
  fallbackPath?: string,
): Promise<PlannedFile[]> {
  const patches: FilePatch[] = parsePatch(patchText, fallbackPath);
  const seen = new Set<string>();
  const planned: PlannedFile[] = [];
  const errors: string[] = [];
  const already: string[] = [];

  const newFile = async (path: string, lines: string[]) => {
    const { uri } = await placeInWorkspace(path, ide);
    planned.push({
      uri,
      path,
      isNew: true,
      content: planAdd(lines),
      label: `${path} (new file, ${lines.length} lines)`,
    });
  };

  for (const fp of patches) {
    try {
      const { path, uri, outside } = await resolveEditPath(fp.path, ide);
      if (outside) {
        throw new PatchError(
          `${fp.path} is outside of the workspace. Use a path relative to the workspace folder, without "..".`,
        );
      }
      checkPath?.(path);
      if (seen.has(path)) {
        throw new PatchError(
          `${path} is in the patch as a new file and as an update. Put all of it under one heading.`,
        );
      }
      seen.add(path);

      if (!uri) {
        const lines = fp.kind === "add" ? fp.lines : onlyAdded(fp.hunks);
        if (!lines) throw new PatchError(await notFoundMessage(path, ide));
        await newFile(path, lines);
        continue;
      }
      const current = await ide.readFile(uri);
      let content: string;
      let label: string;
      if (fp.kind === "add") {
        if (sameText(current, planAdd(fp.lines))) {
          already.push(`${path} exists already with exactly this content.`);
          continue;
        }
        if (current.trim()) {
          throw new PatchError(
            `${path} exists already, so it cannot be added. Read it and change it with "*** Update File: ${path}".`,
          );
        }
        content = planAdd(fp.lines);
        label = `${path} (was empty, ${fp.lines.length} lines)`;
      } else {
        const plan = planUpdate(current, fp.hunks, path);
        content = plan.content;
        label = `${path} (lines ${rangesLabel(plan.ranges)}${
          plan.already.length
            ? `; hunk ${plan.already.join(", ")} was there already`
            : ""
        })`;
      }
      planned.push({ uri, path, isNew: false, base: current, content, label });
    } catch (e) {
      if (e instanceof AlreadyApplied) already.push(e.message);
      else errors.push(e instanceof Error ? e.message : String(e));
    }
  }

  if (errors.length > 0) {
    const good = planned.map((p) => p.path);
    throw new PatchError(
      [
        "Nothing was changed.",
        ...errors.slice(0, 5),
        ...already,
        good.length
          ? `The rest of the patch (${good.join(", ")}) fits. Send the whole patch again with this corrected.`
          : "Send the patch again with this corrected.",
      ].join("\n"),
    );
  }
  if (planned.length === 0) {
    throw new AlreadyApplied(
      `Nothing to do: ${already.join(" ")} Do not send this patch again, go on with the next step.`,
    );
  }
  return planned;
}
