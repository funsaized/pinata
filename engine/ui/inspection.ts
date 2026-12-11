import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  assignmentKey,
  type AssignmentRef,
  type CoreState,
  type RecoveryReceipt,
  type QueryResult,
} from "../contracts/index.ts";
import { safeLabel, safePreviewBlock } from "../sources/preview.ts";
import { recoverySummary } from "./feedback.ts";
import type { Paint } from "./palette.ts";
import { fit, lines, uiText } from "./text.ts";

export function recoveryDetails(receipt: RecoveryReceipt, width: number, paint: Paint): string[] {
  return [
    ...lines(recoverySummary(receipt), width).map((line) => paint("strong", line)),
    ...lines(
      "Recover checks the original attempt. Continue starts a new assignment with saved context after confirmed cleanup. Replace starts a new worker.",
      width,
    ),
    ...lines(JSON.stringify(receipt, null, 2), width).map((line) => paint("muted", line)),
  ];
}

function diffColor(row: string): string {
  if (row.startsWith("diff --git ")) return "strong";
  if (row.startsWith("@@")) return "accent.cyan";
  if (row.startsWith("+")) return "success";
  if (row.startsWith("-")) return "error";
  if (row === "[Preview limited to 32 KiB]") return "warning";
  return "text";
}

export function patchRows(
  state: CoreState,
  ref: AssignmentRef,
  patch: string,
  width: number,
  paint: Paint,
): string[] {
  const key = assignmentKey(ref);
  const worktree = state.results[key]?.result.worktree;
  // Hide continuation lines of a suspected secret in both the diff and the file list.
  const preview = safePreviewBlock(patch);
  const rows = preview.split("\n");
  const files = rows.filter((line) => line.startsWith("diff --git "));
  const output: string[] = [];
  function add(text: string, token = "text") {
    for (const line of lines(text, width)) output.push(paint(token, line));
  }

  add(uiText("Current worktree · changes since frozen base"), "strong");
  if (patch.endsWith("[Preview limited to 32 KiB]"))
    add("Preview limited to 32 KiB. File list may be incomplete.", "warning");
  if (preview.endsWith("[redacted]")) add("Possible secret. Rest of preview hidden.", "warning");
  if (worktree) add(safeLabel(worktree.path) + "\nBase " + worktree.base);
  if (files.length) {
    add(`${files.length} file${files.length === 1 ? "" : "s"} in preview`, "strong");
    for (const file of files) add(file.replace(/^diff --git (?:a\/.*? b\/)?/, ""));
  }

  const journals = new Set<string>();
  for (const { intent, receipt, error, status } of Object.values(state.applications)) {
    if (assignmentKey(intent.ref) !== key) continue;
    const label = receipt ? "Receipt " + receipt.status : "Application " + status;
    add(label + uiText(" · ") + safeLabel(intent.id), "strong");
    if (receipt) {
      if (receipt.operationId !== intent.id)
        add("Recorded operation " + safeLabel(receipt.operationId));
      add("Destination at receipt: " + receipt.freshness);
    }
    if (error) {
      const message = safeLabel(error.message);
      add(
        error.code === "conflict" && /conflict/i.test(message)
          ? message
          : error.code + uiText(" · ") + message,
        "error",
      );
    }
    journals.add(join(intent.destination, ".pinata", "applications", "journal.json"));
  }
  for (const path of journals) add("Journal path  " + safeLabel(path), "muted");
  add(
    "Later edits can change this diff. Apply uses current files from the latest stopped assignment. Confirm cleanup, pause edits on both sides and resolve conflicts.",
  );
  output.push("");
  for (const row of rows) add(row, diffColor(row));
  return output;
}

export type Inspection = {
  ref: AssignmentRef;
  scroll: number;
  content:
    | { kind: "patch"; patch: string }
    | { kind: "recovery"; receipt: RecoveryReceipt }
    | Extract<QueryResult, { kind: "changes" | "result" }>;
};

export function inspectRows(
  state: CoreState,
  inspection: Inspection,
  width: number,
  height: number,
  paint: Paint,
): string[] {
  const { ref, content } = inspection;
  const output: string[] = [];
  switch (content.kind) {
    case "patch":
      output.push(...patchRows(state, ref, content.patch, width, paint));
      break;
    case "recovery":
      output.push(...recoveryDetails(content.receipt, width, paint));
      break;
    case "changes":
      output.push(paint("strong", "Retained snapshot changes"));
      if (content.source === "unavailable") output.push("No retained snapshot");
      else if (!content.changes.length) output.push("No file changes");
      else
        for (const change of content.changes) {
          const status = change.before ? (change.after ? "Modified" : "Deleted") : "Added";
          output.push(...lines(status + "  " + change.path, width));
        }
      break;
    case "result":
      output.push(
        paint("strong", "Retained result"),
        ...lines(JSON.stringify(content, null, 2), width),
      );
      break;
  }
  // Recovery already names the assignment immediately after the outcome.
  const title =
    content.kind === "recovery"
      ? []
      : [paint("accent.cyan", fit(`${ref.worker}/${ref.assignment}`, width))];
  const available = Math.max(0, height - title.length - 1);
  inspection.scroll = Math.max(
    0,
    Math.min(inspection.scroll, output.length - Math.max(1, available)),
  );
  const range = `${inspection.scroll + 1}/${output.length}`;
  const choices = [
    uiText(range + " · Esc back · ↑↓ scroll · PageUp/PageDown"),
    uiText(range + " · Esc back · ↑↓ scroll"),
    uiText(range + " · Esc back · ↑↓"),
    uiText(range + " · Esc back"),
    "Esc back",
  ];
  const footer = choices.find((text) => visibleWidth(text) <= width) ?? fit("Esc", width);
  if (height <= 1) return [paint("muted", footer)];
  return [
    ...title,
    ...output.slice(inspection.scroll, inspection.scroll + available),
    paint("muted", footer),
  ];
}
