import { planPatchFromIde } from "core/edit/applyPatch/planFromIde";
import { applyForEditTool } from "../../redux/thunks/handleApplyStateUpdate";
import { noteProposal } from "../proposedEdits";
import { ClientToolImpl } from "./callClientTool";
import { applyAsTransaction, startMultiFileApply } from "./multiFileApply";

export const applyPatchImpl: ClientToolImpl = async (
  args,
  toolCallId,
  extras,
) => {
  // Re-planned now (not reused from preprocessing): files may have changed
  // while the call was waiting for approval. Any failure aborts everything.
  const files = await planPatchFromIde(
    String(args.patch ?? ""),
    extras.ideMessenger.ide,
  );
  const pending = files.map((f) => ({
    filepath: f.uri,
    text: f.content,
    base: f.base,
    label: f.label,
  }));
  const together = await applyAsTransaction(
    toolCallId,
    "Apply patch",
    pending,
    extras,
  );
  if (together) return together;
  // reviewed one after the other: the card still names all of them
  await noteProposal(toolCallId, pending, { isWhole: true }, extras);
  const first = startMultiFileApply(toolCallId, pending);
  void extras.dispatch(applyForEditTool(first));
  return { respondImmediately: false, output: undefined };
};
