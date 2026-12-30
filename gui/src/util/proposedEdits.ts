import type { ToolCallState } from "core";
import { describeChange } from "core/edit/describeChange";
import type { FileChange } from "core/tools/approval/plan";
import { findUriInDirs } from "core/util/uri";
import type { IIdeMessenger } from "../context/IdeMessenger";
import { setProcessedToolCallArgs } from "../redux/slices/sessionSlice";
import type { AppThunkDispatch, RootState } from "../redux/store";
import { findToolCallById } from "../redux/util";

/**
 * What an edit consists of, for its card. Taken from the texts that are sent to the editor, not
 * from the arguments: the editor reviews and applies exactly those.
 */

export interface ProposedFile {
  filepath: string;
  text: string;
  /** What `text` was made from. Absent: a new file, or an edit only the editor can complete. */
  base?: string;
}

interface EditNotes {
  /** All files of the edit. (Not `changes`: that is an argument of edit_existing_file.) */
  proposal?: FileChange[];
  /** The editor shows them as one change and waits for the answer of the chat. */
  awaiting?: boolean;
}

export const editNotes = (
  call: Pick<ToolCallState, "processedArgs">,
): EditNotes => call.processedArgs ?? {};

function note(
  dispatch: AppThunkDispatch,
  call: ToolCallState,
  notes: EditNotes,
) {
  dispatch(
    setProcessedToolCallArgs({
      toolCallId: call.toolCallId,
      newArgs: { ...call.processedArgs, ...notes },
    }),
  );
}

/**
 * Records the files of an edit when it goes to the editor. The first record of a call stays. Only
 * for what the card says: a failure here never stops the edit.
 */
export async function noteProposal(
  ...args: Parameters<typeof record>
): Promise<void> {
  try {
    await record(...args);
  } catch (e) {
    console.warn("The card of an edit has no details", e);
  }
}

async function record(
  toolCallId: string,
  files: ProposedFile[],
  o: { isWhole: boolean },
  extras: {
    dispatch: AppThunkDispatch;
    getState: () => RootState;
    ideMessenger: IIdeMessenger;
  },
): Promise<void> {
  const find = () =>
    findToolCallById(extras.getState().session?.history ?? [], toolCallId);
  if (!find() || editNotes(find()!).proposal) return;
  const dirs = await extras.ideMessenger.ide.getWorkspaceDirs().catch(() => []);
  const changes = files.map((f): FileChange => {
    const at = findUriInDirs(f.filepath, dirs);
    const about = {
      uri: f.filepath,
      path: at.foundInDir
        ? at.relativePathOrBasename
        : decodeURIComponent(f.filepath.replace(/^file:\/\//, "")),
    };
    if (f.base !== undefined)
      return { ...about, op: "modify", ...describeChange(f.base, f.text) };
    return o.isWhole
      ? { ...about, op: "create", ...describeChange("", f.text) }
      : { ...about, op: "modify" };
  });
  const call = find();
  if (call && !editNotes(call).proposal)
    note(extras.dispatch, call, { proposal: changes });
}

/** The editor waits for a yes or no to this call, or does not any more. */
export const editAwaiting =
  (toolCallId: string, waiting: boolean) =>
  (dispatch: AppThunkDispatch, getState: () => RootState): "asked" | "gone" => {
    const call = findToolCallById(getState().session.history, toolCallId);
    if (!call || call.status !== "calling") return "gone";
    note(dispatch, call, { awaiting: waiting });
    return "asked";
  };

/**
 * Says no for the user when the call is stopped, rejected or gone while the editor still asks:
 * a yes that comes after that must not change files. Ends with `over`.
 */
export function watchQuestion(
  toolCallId: string,
  getState: () => RootState,
  ideMessenger: IIdeMessenger,
): { over: () => void } {
  const timer = setInterval(() => {
    const call = findToolCallById(
      getState().session?.history ?? [],
      toolCallId,
    );
    if (call?.status === "calling") return;
    clearInterval(timer);
    ideMessenger.post("edit/decide", { toolCallId, accept: false });
  }, 200);
  return { over: () => clearInterval(timer) };
}
