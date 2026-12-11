import { uiText } from "./text.ts";
import {
  assignmentKey,
  type AssignmentRef,
  type CoreState,
  type RecoveryReceipt,
} from "../contracts/index.ts";
import { safePreview } from "../sources/preview.ts";

const recoverySteps = {
  reattached: "Follow the original attempt in Fleet.",
  active: "Follow the active attempt in Fleet.",
  finalizing: "Wait for the result and cleanup.",
  unavailable: "Inspect the result and saved conversation.",
  uncertain: "Check ownership and cleanup before continuing.",
};

export function recoverySummary(receipt: RecoveryReceipt): string {
  const { ref, status, detail } = receipt;
  const reason = detail ? " - " + safePreview(detail) : "";
  return `${status}${uiText(" · ")}${ref.worker}/${ref.assignment}${reason}${uiText(" · ")}${recoverySteps[status]}`;
}

export type Delivery = { id: string; ref: AssignmentRef };
export function deliveryFeedback(
  state: CoreState,
  { id, ref }: Delivery,
): { text: string; tone: "success" | "warning" } {
  const key = assignmentKey(ref);
  const message = state.inbox[id];
  const delivery =
    message?.id === id && assignmentKey(message.target) === key ? message.state : "recorded";
  const target = `${ref.worker}/${ref.assignment}`;
  if (delivery === "consumed") return { tone: "success", text: `Message consumed by ${target}` };
  if (delivery === "uncertain")
    return { tone: "warning", text: `Delivery uncertain for ${target}. Inspect before resending.` };
  if (state.assignments[key]?.execution.phase === "ended")
    return { tone: "warning", text: `${target} ended. Message consumption unconfirmed.` };
  const label = {
    recorded: "Message saved for",
    dispatch_intent: "Dispatch started for",
    transport_queued: "Message queued for",
    transport_handled: "Transport handled input for",
  }[delivery];
  return { tone: "success", text: label + " " + target };
}
