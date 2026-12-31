import { createHash, randomUUID } from "node:crypto";
import type { IDE } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { BuiltInToolNames as T } from "../builtIn";
import { planShellCommand } from "../implementations/runTerminalCommand";
import { planVerification } from "../implementations/verification";
import {
  planChangeCapability,
  planRunWorkflow,
} from "../implementations/capabilities";
import { planCreateFile } from "../implementations/createNewFile";
import { planDbWrite } from "../implementations/database";
import { planApiRequest } from "../implementations/apiTools";
import { planUseConfig } from "../implementations/databaseConfig";
import { planDataExport } from "../implementations/data";
import { ExecutionPlan, frozen } from "./plan";

/**
 * The boundary between "the user saw this" and "this runs". A plan is made when a call is checked,
 * before the user is asked, and kept here. An approval names a plan by its id. What runs is the
 * plan that was kept, and it can be taken once.
 */

type Draft<P> = P extends unknown
  ? Omit<P, "id" | "fingerprint" | "toolCallId">
  : never;
export type PlanDraft = Draft<ExecutionPlan>;

/** The same for the same action, whenever and for whichever call it is described. */
const fingerprintOf = (draft: PlanDraft) =>
  createHash("sha256")
    .update(JSON.stringify([draft.tool, draft.kind, draft.run, draft.shown]))
    .digest("hex")
    .slice(0, 32);

const PLANNERS: Record<
  string,
  (args: Record<string, any>, ide: IDE) => Promise<PlanDraft>
> = {
  [T.RunTests]: (args, ide) => planVerification(T.RunTests, args, ide),
  [T.RunChecks]: (args, ide) => planVerification(T.RunChecks, args, ide),
  [T.RunTerminalCommand]: planShellCommand,
  [T.CreateNewFile]: planCreateFile,
  [T.ChangeCapability]: planChangeCapability,
  [T.RunWorkflow]: planRunWorkflow,
  [T.DbWrite]: planDbWrite,
  [T.DbUseConfig]: planUseConfig,
  [T.ApiRequest]: planApiRequest,
  [T.DataExport]: planDataExport,
};

/** What the agent can do from now on, what is changed in a database, the use of credentials that it found, and what is sent to a server, is never decided without the user, whatever is set. */
const ALWAYS_ASKED = new Set<string>([
  T.ChangeCapability,
  T.DbWrite,
  T.DbUseConfig,
  T.ApiRequest,
]);

export const needsPlan = (tool: string) => tool in PLANNERS;

const MAX_KEPT = 100;
const kept = new Map<string, ExecutionPlan>();

/** Makes the plan of a call and keeps it. A plan made before for the same call is void. */
export async function planCall(
  tool: string,
  args: Record<string, any>,
  ide: IDE,
  toolCallId?: string,
): Promise<ExecutionPlan> {
  const draft = await PLANNERS[tool](args, ide);
  const plan = frozen<ExecutionPlan>({
    ...draft,
    id: randomUUID(),
    fingerprint: fingerprintOf(draft),
    ...(toolCallId ? { toolCallId } : {}),
  });
  if (toolCallId) {
    for (const [id, old] of kept)
      if (old.toolCallId === toolCallId) kept.delete(id);
  }
  kept.set(plan.id, plan);
  for (const id of kept.keys()) {
    if (kept.size <= MAX_KEPT) break;
    kept.delete(id);
  }
  return plan;
}

export interface Approval {
  /** The plan the user saw and approved. */
  planId?: string;
  /** Of what stood on the card. */
  fingerprint?: string;
  /** The tool is allowed without asking: nobody was shown a plan. */
  auto?: boolean;
}

export type Claim =
  | { run: ExecutionPlan }
  /** What would run now is not what the user saw: this is the new one to show. */
  | { ask: ExecutionPlan };

/**
 * Takes the approved plan, once. The command is worked out again only to compare: when a script,
 * the runner, the folder or the branch is another one by now, nothing runs and the user is asked again.
 */
export async function claimPlan(
  tool: string,
  args: Record<string, any>,
  ide: IDE,
  toolCallId: string | undefined,
  approval: Approval | undefined,
): Promise<Claim> {
  if (approval?.auto && !ALWAYS_ASKED.has(tool)) {
    const plan = await planCall(tool, args, ide, toolCallId);
    // a file that is there is replaced only when the user has seen that it is
    if (plan.kind === "export" && plan.run.replaces) return { ask: plan };
    kept.delete(plan.id);
    return { run: plan };
  }
  const seen = approval?.planId ? kept.get(approval.planId) : undefined;
  if (seen) {
    if (seen.tool !== tool || seen.toolCallId !== toolCallId) {
      throw new ContinueError(
        ContinueErrorReason.Unspecified,
        "Not run: the approval belongs to another call.",
      );
    }
    // before anything is waited for: the same approval a second time finds nothing
    kept.delete(seen.id);
  } else if (approval?.planId && taken.has(approval.planId)) {
    throw new ContinueError(
      ContinueErrorReason.Unspecified,
      "Not run again: this approval was used already.",
    );
  }
  if (approval?.planId) remember(approval.planId);
  const now = await planCall(tool, args, ide, toolCallId);
  const same =
    seen?.fingerprint === now.fingerprint &&
    (approval?.fingerprint ?? now.fingerprint) === now.fingerprint;
  if (!seen || !same) return { ask: now };
  kept.delete(now.id);
  return { run: seen };
}

const taken = new Set<string>();
function remember(id: string) {
  taken.add(id);
  for (const old of taken) {
    if (taken.size <= MAX_KEPT) break;
    taken.delete(old);
  }
}

/** The call was rejected, stopped or is gone: its plan can never be approved any more. */
export function dropPlan(toolCallId: string): ExecutionPlan | undefined {
  let dropped: ExecutionPlan | undefined;
  for (const [id, plan] of kept) {
    if (plan.toolCallId !== toolCallId) continue;
    kept.delete(id);
    remember(id);
    dropped = plan;
  }
  return dropped;
}
