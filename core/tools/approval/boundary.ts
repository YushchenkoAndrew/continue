import type { IDE, Tool, ToolCall, ToolExtras } from "../..";
import { patchPaths } from "../../edit/applyPatch/parse";
import { resolveEditPath } from "../../edit/resolveEditPath";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import type { CallFacts } from "../../util/toolHealth";
import { placeInWorkspace } from "../../util/workspacePath";
import { BuiltInToolNames, CLIENT_TOOLS_IMPLS } from "../builtIn";
import { takeFacts } from "../callFacts";
import { callTool } from "../callTool";
import { refuseUnreadableText } from "../implementations/readText";
import { refuseCapabilityFiles, refuseEditOutside } from "../policies/realPath";
import { parseToolCallArgs } from "../parseArgs";
import { checkArgs } from "../toolArgs";
import { toolError } from "../toolError";
import type { ExecutionPlan } from "./plan";
import { Approval, claimPlan, needsPlan, planCall } from "./registry";

/**
 * The two steps of a tool call in core: checking it, before the user is asked, and running it.
 * Tools that start a command get their plan in the first and run exactly that one in the second.
 */

export async function checkCall(
  ...call: Parameters<typeof check>
): Promise<Record<string, unknown> | undefined> {
  try {
    return await check(...call);
  } catch (e) {
    // the same words and the same kind of error as from the call itself
    const { errorMessage, errorReason } = toolError(e, call[0]);
    throw new ContinueError(
      errorReason ?? ContinueErrorReason.Unspecified,
      errorMessage,
    );
  }
}

async function check(
  tool: Tool,
  args: Record<string, unknown>,
  ide: IDE,
  toolCallId?: string,
): Promise<Record<string, unknown> | undefined> {
  const { name } = tool.function;
  args = checkArgs(tool, args).args;
  // first, so that the tool does not look for its place in half a file
  await checkFiles(name, args, ide);
  const processed = await tool.preprocessArgs?.(args, { ide });
  return needsPlan(name)
    ? { ...processed, plan: await planCall(name, args, ide, toolCallId) }
    : processed;
}

/** The files an edit names are in the workspace on the disk too, and are text that can be written back. */
async function checkFiles(name: string, args: any, ide: IDE): Promise<void> {
  if (!CLIENT_TOOLS_IMPLS.includes(name as BuiltInToolNames)) return;
  const paths: unknown[] =
    name === BuiltInToolNames.ApplyPatch
      ? patchPaths(args.patch)
      : [args.filepath];
  for (const p of paths) {
    if (typeof p !== "string") continue;
    const { uri, outside } = await resolveEditPath(p, ide);
    // a new file of a patch
    const at = uri ?? (outside ? undefined : await placed(p, ide));
    if (at) await refuseEditOutside(at, p, ide);
    if (at) refuseCapabilityFiles(at, p);
    if (uri) await refuseUnreadableText(ide, uri, p);
  }
}
const placed = (path: string, ide: IDE) =>
  placeInWorkspace(path, ide).then(
    (f) => f.uri,
    () => undefined,
  );

type Ran = Awaited<ReturnType<typeof callTool>>;

async function runChecked(
  tool: Tool,
  toolCall: ToolCall,
  extras: ToolExtras,
  approval: Approval | undefined,
): Promise<Ran | { contextItems: []; ask: ExecutionPlan }> {
  const { name } = tool.function;
  if (!needsPlan(name)) return callTool(tool, toolCall, extras);
  let plan: ExecutionPlan;
  try {
    const { args } = checkArgs(tool, parseToolCallArgs(toolCall));
    const claim = await claimPlan(
      name,
      args,
      extras.ide,
      toolCall.id,
      approval,
    );
    if ("ask" in claim) return { contextItems: [], ask: claim.ask };
    plan = claim.run;
  } catch (e) {
    return { contextItems: [], ...toolError(e, tool) };
  }
  return callTool(tool, toolCall, { ...extras, plan });
}

export async function runCall(
  ...call: Parameters<typeof runChecked>
): Promise<Awaited<ReturnType<typeof runChecked>> & { facts?: CallFacts }> {
  const result = await runChecked(...call);
  const facts = takeFacts(call[1].id);
  return facts ? { ...result, facts } : result;
}
