import type {
  AssignmentRef,
  ExecutionState,
  RuntimeEvent,
  SurfaceReply,
} from "../contracts/index.ts";
import { indexSnapshot } from "../core/indexes.ts";
import type { DefinitionSource } from "../definitions/markdown.ts";
import { assignmentBrief, safeLabel, safePreview } from "../sources/preview.ts";
import {
  assignments,
  assignmentDecisions,
  modelDiscrepancy,
  modelSelection,
  queueLabel,
  resultStatus,
} from "../ui/projection.ts";

const terminal = await import("@earendil-works/pi-tui").catch((error: unknown) => {
  if (error instanceof Error && "code" in error && error.code === "ERR_MODULE_NOT_FOUND")
    return undefined;
  throw error;
});

function excerpt(value: string): string {
  const text = safePreview(value);
  const width = Math.max(process.stdout.columns ?? 100, 24);
  if (terminal)
    return terminal.stripTerminalSequences(terminal.truncateToWidth(text, width, "..."));

  // Saved inspection also works in a runtime-only install. Reserve two cells
  // for non-ASCII graphemes when Pi's terminal width tables are unavailable.
  let remaining = width - 3;
  for (const { segment, index } of new Intl.Segmenter().segment(text)) {
    remaining -= segment.length === 1 && segment.charCodeAt(0) < 128 ? 1 : 2;
    if (remaining < 0) return text.slice(0, index) + "...";
  }
  return text;
}

function label(ref: AssignmentRef): string {
  return `${ref.worker}/${ref.assignment}`;
}

function status(execution: ExecutionState): string {
  return (
    resultStatus(execution) + (execution.phase === "ended" ? `  cleanup ${execution.cleanup}` : "")
  );
}

function eventSummary(event: RuntimeEvent): string {
  if (event.kind !== "committed") return event.kind;
  const transition = event.transition;
  const kind = transition.kind.replaceAll("_", " ");
  switch (transition.kind) {
    case "accepted":
      return kind + " " + transition.receipt.assignments.map(label).join(", ");
    case "attempt_started":
      return kind + " " + label(transition.attempt.ref);
    case "assignment_state":
      return label(transition.ref) + " " + status(transition.execution);
    case "settled":
      return kind + " " + label(transition.result.ref) + " " + status(transition.result.execution);
    case "message_sent":
      return (
        label(transition.message.from) +
        (transition.message.decision ? " asked for a decision" : " sent a message")
      );
    case "control_accepted":
      return kind + " " + transition.action.kind;
    default:
      return kind;
  }
}

function messageParts(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part: unknown) => {
      if (!part || typeof part !== "object" || !("type" in part)) return [];
      if (part.type === "toolCall" && "name" in part && typeof part.name === "string")
        return [`[tool ${part.name}]`];
      if (part.type === "text" && "text" in part && typeof part.text === "string")
        return [part.text];
      return [];
    })
    .join(" ");
}

function transcript(entries: unknown[]): string[] {
  const inputTexts = new Set<string>();
  return entries.flatMap((entry): string[] => {
    if (
      entry &&
      typeof entry === "object" &&
      "customType" in entry &&
      entry.customType === "pinata.input" &&
      "content" in entry &&
      typeof entry.content === "string"
    ) {
      inputTexts.add(entry.content);
      return [excerpt("user  " + entry.content)];
    }
    if (!entry || typeof entry !== "object" || !("message" in entry)) return [];
    const message = entry.message;
    if (!message || typeof message !== "object" || !("role" in message) || !("content" in message))
      return [];
    const { role, content } = message;
    if (role === "toolResult") return ["  Tool result retained"];
    if (role !== "assistant" && role !== "user") return [];
    const body = typeof content === "string" ? content : messageParts(content);
    const brief = role === "user" ? assignmentBrief(body, inputTexts) : undefined;
    if (brief !== undefined || role === "assistant") inputTexts.clear();
    const summary = brief ?? body;
    return summary ? [excerpt(role + "  " + summary)] : [];
  });
}

export function describeReply(reply: SurfaceReply): string {
  if (reply.status === "error") return safeLabel(reply.error.message);
  if (reply.response.method !== "query") throw new Error("Expected a saved query");
  const value = reply.response.result;
  switch (value.kind) {
    case "status": {
      const state = indexSnapshot(value.state);
      return [
        `Run ${safeLabel(state.run)}  revision ${state.revision}  read-only`,
        ...assignments(state).flatMap((assignment) => {
          const decision = assignmentDecisions(state, assignment.ref)?.open[0];
          let detail = "";
          if (decision)
            detail =
              (decision.decision === "wait" ? "waiting for decision" : "open question") +
              "  " +
              excerpt(decision.text);
          else if (assignment.execution.phase === "queued")
            detail = queueLabel(state, assignment, { compact: true });
          const { model, source } = modelSelection(state.workers[assignment.ref.worker], true);
          const observed = modelDiscrepancy(state, assignment, true);
          return [
            `${label(assignment.ref)}  ${status(assignment.execution)}${detail ? "  " + detail : ""}`,
            ...(model ? [`  Model     ${model}${source ? " | " + source : ""}`] : []),
            ...(observed ? [`  Observed  ${observed}`] : []),
          ];
        }),
        ...(Object.keys(state.workers).length ? [] : ["No workers yet."]),
      ].join("\n");
    }
    case "events":
      return [
        ...value.events.map((event) => `#${event.revision}  ${eventSummary(event)}`),
        `Cursor ${value.cursor}`,
      ].join("\n");
    case "result": {
      const result = value.result;
      if (!result) return "No retained result for this assignment.";
      return [
        label(result.ref) + "  " + status(result.execution),
        excerpt(result.summary),
        ...(result.worktree ? ["Worktree  " + safeLabel(result.worktree.path)] : []),
      ].join("\n");
    }
    case "conversation":
      return [
        `${label(value.ref)}  ${value.source}  ${value.entries.length} entries`,
        ...transcript(value.entries),
        ...(value.cursor
          ? ["More entries available. Open pinata view for the full conversation."]
          : []),
      ].join("\n");
    case "changes":
      if (value.source === "unavailable")
        return label(value.ref) + "  No retained snapshot. Inspect current files in the workspace.";
      return [
        `${label(value.ref)}  retained snapshot  ${value.changes.length} changes`,
        ...value.changes.map((change) => {
          const action = !change.before ? "added" : change.after ? "modified" : "removed";
          return action + "  " + safeLabel(change.path);
        }),
      ].join("\n");
    default:
      throw new Error("Unsupported human summary");
  }
}

export function describeDefinitions(action: string, definitions: DefinitionSource[]): string {
  if (!definitions.length) return "0 agents. No definitions found in the selected directories.";
  const rows = definitions.flatMap(({ definition, path, workspaceDeclared }) => {
    const { name, handoffDescription, tools, pinata, model } = definition;
    const rows = [
      `@${name}  ${excerpt(handoffDescription)}`,
      `  requests ${pinata.access}  tools: ${safePreview(tools.join(", ")) || "none"}`,
    ];
    if (action === "show")
      rows.push(
        `  model: ${model ? safePreview(model) : "from config or parent"}  workspace: ${workspaceDeclared ? pinata.workspace : "from config"}`,
      );
    if (action !== "list") rows.push("  " + safeLabel(path));
    return rows;
  });
  return [
    ...rows,
    `${definitions.length} agent${definitions.length === 1 ? "" : "s"}${action === "validate" ? " validated with selected skills. Model and tool availability unchecked." : ""}`,
  ].join("\n");
}
