import { ApplyTransactionResponse } from "core";
import { TransactionResult } from "core/edit/proposal/transaction";

/** The result of a transaction as the chat tool reports it to the model. */
export function describeTransaction(
  result: TransactionResult,
): ApplyTransactionResponse {
  switch (result.status) {
    case "applied":
      return { status: "applied" };
    case "cancelled":
      return { status: "declined" };
    case "noop":
      return { status: "noop" };
    case "conflict":
      return {
        status: "failed",
        message:
          result.reason === "review-pending"
            ? `Nothing was changed: ${result.uri} has a change waiting to be accepted or rejected. Ask the user to decide it first.`
            : `Nothing was changed: ${result.uri} (${result.reason}). Read the file again and send a new change.`,
      };
    case "failed":
      return {
        status: "failed",
        message:
          result.damaged.length === 0
            ? "The editor could not make all the changes, so none were kept."
            : `The editor could not make all the changes; check these files: ${result.damaged.join(", ")}`,
      };
  }
}
