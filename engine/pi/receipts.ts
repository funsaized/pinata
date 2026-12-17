import { truncateToWidth } from "@earendil-works/pi-tui";
import { z } from "zod";
import {
  assignmentKey,
  assignmentRefSchema,
  executionSchema,
  type AssignmentRef,
  type CommandReceipt,
  type WaitResult,
} from "../contracts/index.ts";
import { safePreview } from "../sources/preview.ts";
import { resultStatus } from "../ui/projection.ts";
import { runArgument, uiText } from "../ui/text.ts";

export const resultCardSchema = z.object({
  ref: assignmentRefSchema,
  execution: executionSchema,
  summary: z.string(),
});
export type ResultCard = z.infer<typeof resultCardSchema>;
export const noticeSchema = z
  .object({
    id: z.string().optional(),
    ref: assignmentRefSchema,
    text: z.string().optional(),
    decision: z.enum(["wait", "continue"]).optional(),
    evidence: z.string().optional(),
    result: resultCardSchema.optional(),
  })
  .refine(({ ref, result }) => !result || assignmentKey(ref) === assignmentKey(result.ref));

export function preview(value: string, cells = 120): string {
  const text = safePreview(value);
  // With controls and tabs removed, even double-width text fits this bound.
  return text.length * 2 <= cells ? text : truncateToWidth(text, cells, uiText("…"));
}

// Only presentation fields are copied to custom-message details. The original
// notification text, marker and artifact still establish delivery and evidence.
export function resultCard({ ref, execution, summary }: ResultCard): ResultCard {
  return { ref, execution, summary: preview(summary, 240) };
}

export function assignmentName(ref: AssignmentRef): string {
  return `${ref.worker}/${ref.assignment}`;
}

export function conversationCommand(ref: AssignmentRef): string {
  return `/pinata-conversation ${ref.worker} ${ref.assignment} --run ${runArgument(ref.run)}`;
}

export function receiptSummary(receipt: CommandReceipt, action?: string): string {
  if (receipt.status === "rejected") {
    const status = receipt.error.code === "commit_unknown" ? "Receipt uncertain" : "Rejected";
    return `${status}: ${preview(receipt.error.message)}`;
  }
  const targets = receipt.assignments.map(assignmentName);
  const names =
    targets.slice(0, 5).join(", ") + (targets.length > 5 ? ` +${targets.length - 5}` : "");
  const suffix = names ? ` for ${names}` : "";
  switch (receipt.messageAction ?? action) {
    case "steer":
      return "Steering recorded" + suffix;
    case "follow_up":
      return "Follow-up accepted" + suffix;
    case "continue":
      return "Continuation accepted" + suffix;
    case "add":
    case "create":
    case "launch":
      return "Assigned " + (names || "work");
    case "background":
      return "Foreground wait released. Workers keep running.";
    case "cancel":
      return "Stop requested" + suffix + ". Check cleanup in Fleet.";
    case "answer":
      return "Answer recorded" + suffix;
    case "capacity":
      return "Capacity updated";
    case "integrate":
    case "rollback":
      return "Operation accepted. Inspect its application receipt.";
    default:
      return "Update accepted" + suffix;
  }
}

export function resultLine({ ref, execution, summary }: ResultCard): string {
  const cleanup =
    execution.phase === "ended" && execution.cleanup === "unconfirmed"
      ? " (cleanup unconfirmed)"
      : "";
  return `${assignmentName(ref)}: ${resultStatus(execution)}${cleanup}. ${preview(summary)}`.trimEnd();
}

export function batchSummary(results: ResultCard[]): string {
  if (results.length === 1) return resultLine(results[0]);
  const counts = new Map<string, number>();
  const problems: string[] = [];
  const completed: string[] = [];
  for (const result of results) {
    const { execution } = result;
    const outcome = execution.phase === "ended" ? execution.reason : execution.phase;
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
    if (
      execution.phase === "ended" &&
      execution.reason === "completed" &&
      execution.cleanup === "confirmed" &&
      !execution.outputTruncated
    )
      completed.push(resultLine(result));
    else problems.push(resultLine(result));
  }
  const countsLine = [...counts]
    .map(([outcome, count]) => `${count} ${outcome}`)
    .join(uiText(" · "));
  return [
    countsLine,
    ...problems,
    ...completed.slice(0, 4),
    ...(completed.length > 4 ? [`Expand for ${completed.length - 4} more results`] : []),
  ].join("\n");
}

export function waitSummary(wait: WaitResult): string {
  const questions = (wait.decisions ?? []).map(
    ({ from, question, decision }) =>
      `? ${assignmentName(from)}${decision === "continue" ? " (still working)" : ""}: ${preview(question)}`,
  );
  const rows = [];
  if (wait.status === "decision_requested")
    rows.push("Decision requested. Answer with pinata_answer.", ...questions);
  if (wait.status === "aborted") rows.push("Wait released. Workers keep running.");
  if (wait.status === "nothing_pending") rows.push("Nothing pending");
  if (wait.results.length) rows.push(batchSummary(wait.results));
  return rows.join("\n") || "Wait settled";
}
