import {
  assignmentKey,
  sameModel,
  type Assignment,
  type AssignmentRef,
  type CoreState,
  type ExecutionState,
  type DefinitionSummary,
  type FrozenWorker,
  type ModelRef,
  type StoredWorkerMessage,
  type Transition,
} from "../contracts/index.ts";
import { steerTarget } from "../core/accept.ts";
import {
  assignmentAttempts,
  blockedDependencyCount,
  dependentAssignments,
} from "../core/indexes.ts";
import { isOpenDecision } from "../core/messages.ts";
import { readinessFor } from "../core/readiness.ts";
import { assignmentUsage } from "../core/usage.ts";
import { safeLabel } from "../sources/preview.ts";

export function assignments(state: CoreState): Assignment[] {
  return Object.values(state.assignments).sort((left, right) => left.sequence - right.sequence);
}
export { steerTarget };
export function executionLabel(assignment: Assignment): string {
  const execution = assignment.execution;
  return execution.phase === "ended" ? execution.reason : execution.phase;
}
// The first live turn can arrive before the running revision commits.
// Keep the recorded phase visible, and stop showing activity on shutdown.
export function showsProgress(assignment?: Assignment): boolean {
  const phase = assignment?.execution.phase;
  return phase === "preparing" || phase === "running";
}
export function resultStatus(execution: ExecutionState): string {
  if (execution.phase !== "ended") return execution.phase;
  return execution.outputTruncated
    ? `${execution.reason} (model output limit reached)`
    : execution.reason;
}
export function contextLabel(state: CoreState, ref: AssignmentRef, ascii = false): string {
  const usage = state.contextUsage[assignmentKey(ref)];
  if (!usage) return "context unknown";
  return `context ${usage.tokens ?? "?"}/${usage.window ?? "?"} tokens (${usage.percent === null ? "?" : usage.percent.toFixed(1)}%) ${ascii ? "|" : "·"} ${usage.source} ${ascii ? "|" : "·"} ${new Date(usage.timestamp).toISOString()}`;
}
export type DetailGroup = { title: string; fields: [label: string, value: string][] };

function modelSource(worker: FrozenWorker): string | undefined {
  const source = worker.modelSource;
  if (!source) return;
  const parent = worker.parentAssignment;
  const caller = parent ? `${parent.worker}/${parent.assignment}` : "coordinator";
  const layer = source.layer ? source.layer + " " : "";
  switch (source.kind) {
    case "task":
      return "requested by " + caller;
    case "agent-config":
      return layer + "models." + worker.agent;
    case "definition":
      return `@${worker.agent} definition`;
    case "default-config":
      return layer + "models.default";
    case "parent":
      return "inherited from " + caller;
    case "fallback":
      return layer + "fallback" + (source.index ? ` #${source.index}` : "");
  }
}

function modelLabel(model: ModelRef, ascii: boolean): string {
  const name = `${safeLabel(model.provider)}/${safeLabel(model.id)}`;
  return name + (ascii ? " | " : " · ") + model.thinking;
}

export function modelSelection(
  worker: FrozenWorker,
  ascii = false,
): { model?: string; source?: string } {
  if (!worker.model) return {};
  return { model: modelLabel(worker.model, ascii), source: modelSource(worker) };
}

export function modelDiscrepancy(
  state: CoreState,
  assignment: Assignment,
  ascii = false,
): string | undefined {
  const selected = state.workers[assignment.ref.worker].model;
  const observed = assignmentAttempts(state, assignmentKey(assignment.ref)).at(-1)?.model;
  if (observed && (!selected || !sameModel(observed, selected))) return modelLabel(observed, ascii);
}

export function assignmentDetails(
  state: CoreState,
  assignment: Assignment,
  ascii = false,
): DetailGroup[] {
  const sep = ascii ? " | " : " · ";
  const key = assignmentKey(assignment.ref);
  const worker = state.workers[assignment.ref.worker];
  const result = state.results[key]?.result;
  const attempt = assignmentAttempts(state, key).at(-1);
  const delivery = Object.values(state.outbox).find(
    (notice) => "result" in notice && assignmentKey(notice.ref) === key,
  );
  const messages = Object.values(state.messages);
  const sent = messages.filter((message) => assignmentKey(message.from) === key).length;
  const received = messages.filter(
    (message) => message.to !== "coordinator" && assignmentKey(message.to) === key,
  ).length;
  const application = Object.values(state.applications).findLast(
    (operation) => assignmentKey(operation.intent.ref) === key,
  );
  const context = state.contextUsage[key];
  const usage = result?.usage ?? assignmentUsage(state, assignment.ref);
  const totals = usage.total ?? usage.observedTotal;
  const { model, source } = modelSelection(worker, ascii);
  const observed = modelDiscrepancy(state, assignment, ascii);
  const execution: DetailGroup = { title: "Execution", fields: [] };
  if (model) execution.fields.push(["Model", model]);
  if (source) execution.fields.push(["Source", source]);
  if (observed) execution.fields.push(["Observed", observed]);
  execution.fields.push(
    ["Backend", `${worker.backend}${sep}${worker.lifetime}`],
    ["Workspace", `${worker.workspace}${sep}${worker.access} access`],
    [
      "Cleanup",
      assignment.execution.phase === "ended"
        ? assignment.execution.cleanup
        : (attempt?.cleanup?.status ?? (attempt?.outcome ? "unconfirmed" : "pending")),
    ],
  );
  if (attempt) {
    execution.fields.push(["Attempt", attempt.attempt.id]);
    if (attempt.outcome) execution.fields.push(["Outcome", attempt.outcome.reason]);
    if (attempt.cleanup?.status === "unconfirmed")
      for (const reason of attempt.cleanup.reasons) execution.fields.push(["Reason", reason]);
  }
  if (worker.parentAssignment)
    execution.fields.push([
      "Parent",
      `${worker.parentAssignment.worker}/${worker.parentAssignment.assignment}${sep}depth ${worker.depth}`,
    ]);
  const handoff: DetailGroup = {
    title: "Handoff",
    fields: [
      [
        "Delivery",
        worker.workspace === "shared"
          ? "Shared checkout"
          : application?.receipt
            ? `${application.receipt.status}${sep}${application.receipt.operationId}`
            : `Isolated worktree${sep}no application receipt`,
      ],
      ["Notification", delivery?.state ?? "Not recorded"],
      ["Assessment", result?.report ? "Retained worker report" : "None"],
      ["Acceptance", `Not recorded${sep}correctness unknown`],
    ],
  };
  if (sent || received) handoff.fields.push(["Messages", `${sent} sent${sep}${received} received`]);
  if (result?.report) handoff.fields.push(["Report", result.report.digest]);
  if (result?.worktree) handoff.fields.push(["Worktree", result.worktree.path]);
  const resources: DetailGroup = { title: "Resources", fields: [] };
  resources.fields.push([
    "Context",
    context
      ? `${context.tokens ?? "?"} / ${context.window ?? "?"} tokens${context.percent === null ? "" : `${sep}${context.percent.toFixed(1)}%`}`
      : "Unknown",
  ]);
  if (context)
    resources.fields.push([
      "Measured",
      `${context.source}${sep}${new Date(context.timestamp).toISOString()}`,
    ]);
  resources.fields.push([
    "Usage",
    totals
      ? `${usage.complete && usage.total ? "" : "Partial" + sep}${totals.input} input${sep}${totals.output} output`
      : "Unknown",
  ]);
  if (totals)
    resources.fields.push(
      ["Cache", `${totals.cacheRead} read${sep}${totals.cacheWrite} written`],
      ["Cost", totals.cost === null ? "Unknown" : `$${totals.cost.toFixed(4)}`],
    );
  const groups = [execution, handoff, resources];
  const errors = [
    ...(result?.reportingError ? [result.reportingError] : []),
    ...(result?.finalizationErrors ?? []),
  ];
  if (errors.length) groups.push({ title: "Errors", fields: errors.map((error) => ["", error]) });
  return groups;
}

export function isFinished(assignment: Assignment): boolean {
  return assignment.execution.phase === "ended" && assignment.execution.cleanup === "confirmed";
}

type FleetDecisions = {
  open: StoredWorkerMessage[];
  closed: StoredWorkerMessage[];
};
type DecisionGroups = { bySender: ReadonlyMap<string, readonly StoredWorkerMessage[]> };
const questionsByState = new WeakMap<CoreState, DecisionGroups>();
const decisionViews = new WeakMap<CoreState, Map<string, FleetDecisions>>();

// The cursor can append to a private message table without replacing it.
// Give the questions their own identity so a new sender invalidates both
// the Attention rows and the tab counts, even after an ordinary note.
export function decisionGroups(state: CoreState): DecisionGroups {
  const prior = questionsByState.get(state);
  if (prior) return prior;
  const groups = new Map<string, StoredWorkerMessage[]>();
  for (const message of Object.values(state.messages)) {
    if (!message.decision) continue;
    const key = assignmentKey(message.from);
    const group = groups.get(key) ?? [];
    group.push(message);
    groups.set(key, group);
  }
  const decisions = { bySender: groups };
  questionsByState.set(state, decisions);
  return decisions;
}

export function projectDecisions(previous: CoreState, state: CoreState, change: Transition): void {
  const prior = questionsByState.get(previous);
  if (!prior) return;
  if (change.kind === "message_sent" && change.message.decision) {
    const question = state.messages[change.message.id];
    const key = assignmentKey(question.from);
    const groups = new Map(prior.bySender);
    groups.set(key, [...(prior.bySender.get(key) ?? []), question]);
    questionsByState.set(state, { bySender: groups });
  } else if (
    change.kind === "control_accepted" &&
    change.action.kind === "cancel" &&
    prior.bySender.size > 0 &&
    change.action.targets.some((ref) => prior.bySender.has(assignmentKey(ref)))
  ) {
    // The cursor can reuse its cancellation table. Keep the questions
    // but refresh the Attention rows and counts when a sender stops.
    questionsByState.set(state, { bySender: prior.bySender });
  } else if (change.kind === "message_sent" || previous.messages === state.messages) {
    questionsByState.set(state, prior);
  }
  // Answers replace the table. Rebuild on demand in table order to keep
  // the tie break for several questions answered at the same revision.
}

export function assignmentDecisions(
  state: CoreState,
  ref: AssignmentRef,
): FleetDecisions | undefined {
  const groups = decisionGroups(state).bySender;
  if (!groups.size) return;
  const key = assignmentKey(ref);
  const questions = groups.get(key);
  if (!questions) return;

  // An assignment can stop or be cancelled without changing its messages.
  let views = decisionViews.get(state);
  if (!views) {
    views = new Map();
    decisionViews.set(state, views);
  }
  const cached = views.get(key);
  if (cached) return cached;
  const open: StoredWorkerMessage[] = [];
  const closed: StoredWorkerMessage[] = [];
  for (const message of questions) {
    if (isOpenDecision(state, message)) open.push(message);
    else closed.push(message);
  }
  open.sort(
    (a, b) =>
      Number(b.decision === "wait") - Number(a.decision === "wait") || a.revision - b.revision,
  );
  closed.sort((a, b) => (b.answer?.revision ?? b.revision) - (a.answer?.revision ?? a.revision));
  const group = { open, closed };
  views.set(key, group);
  return group;
}

export function needsAttention(state: CoreState, assignment: Assignment): boolean {
  if (assignment.execution.phase !== "ended")
    return Boolean(assignmentDecisions(state, assignment.ref)?.open.length);
  if (assignment.execution.cleanup === "unconfirmed" || assignment.execution.outputTruncated)
    return true;
  if (!["failed", "interrupted"].includes(assignment.execution.reason)) return false;
  return (
    state.latest[assignment.ref.worker] === assignment.ref.assignment ||
    dependentAssignments(state, assignmentKey(assignment.ref)).some(
      (pending) => pending.execution.phase === "queued",
    )
  );
}

export const fleetFilters = ["unfinished", "working", "queued", "attention", "finished"] as const;
export type FleetFilter = (typeof fleetFilters)[number];

export function matchesFleetFilter(
  state: CoreState,
  assignment: Assignment,
  filter: FleetFilter,
): boolean {
  switch (filter) {
    case "unfinished":
      return !isFinished(assignment);
    case "working":
      return !["ended", "queued"].includes(assignment.execution.phase);
    case "queued":
      return assignment.execution.phase === "queued";
    case "attention":
      return needsAttention(state, assignment);
    case "finished":
      return isFinished(assignment);
  }
}

type QueueOptions = {
  previewCells?: number;
  compact?: boolean;
  header?: { width: number; label: (ref: AssignmentRef, width: number) => string };
};

function waitingLabel(state: CoreState, assignment: Assignment, options: QueueOptions): string {
  const { compact, header } = options;
  const width = header?.width ?? Infinity;
  const prefix = "Waiting on ";
  const countLabel = (count: number) => {
    const label = prefix + count + " assignments";
    return label.length <= width ? label : prefix + count;
  };
  // Each name needs at least "a/1 (queued)". Keep full details in
  // the inspector. A clipped header can use the scheduler's count.
  if (compact || header) {
    const key = assignmentKey(assignment.ref);
    const count =
      state.assignments[key] === assignment ? blockedDependencyCount(state, key) : undefined;
    if (count !== undefined && count > 1 && (compact || count * "a/1 (queued)".length > width))
      return countLabel(count);
  }
  const blocked: AssignmentRef[] = [];
  for (const ref of assignment.after) {
    const parent = state.assignments[assignmentKey(ref)];
    if (parent && isFinished(parent)) continue;
    blocked.push(ref);
    // Each ASCII reference alone takes at least three cells (a/1).
    // Keep the complete word crossing the cutoff for Pi's line wrap.
    if (options.previewCells !== undefined && 3 * blocked.length > options.previewCells) break;
  }
  if (!blocked.length) return "Waiting on dependencies";
  if (compact && blocked.length > 1) return countLabel(blocked.length);
  const labels = blocked.map((ref) => {
    const name = ref.worker + "/" + ref.assignment;
    if (compact) return name;
    const parent = state.assignments[assignmentKey(ref)];
    const phase = parent ? executionLabel(parent) : "unavailable";
    const warning = parent?.execution.phase === "ended" ? "; cleanup unconfirmed" : "";
    return name + " (" + phase + warning + ")";
  });
  const full = prefix + labels.join(", ");
  if (!header || full.length <= width) return full;
  if (blocked.length > 1) return countLabel(blocked.length);
  const [ref] = blocked;
  if (state.assignments[assignmentKey(ref)]?.execution.phase === "ended") {
    const warning = " cleanup unconfirmed";
    return header.label(ref, width - warning.length) + warning;
  }
  return prefix + header.label(ref, width - prefix.length);
}

export function queueLabel(
  state: CoreState,
  assignment: Assignment,
  options: QueueOptions = {},
): string {
  const width = options.header?.width ?? Infinity;
  const reason = readinessFor(state, assignmentKey(assignment.ref)) ?? "dependency";
  switch (reason) {
    case "dependency":
      return waitingLabel(state, assignment, options);
    case "ready":
      return "Ready to start";
    case "capacity":
      return options.compact || width < "Waiting for a free execution slot".length
        ? "Waiting for slot"
        : "Waiting for a free execution slot";
    case "cancelled":
      return "Cancellation pending";
    case "effect_unconfirmed":
      return width < "Waiting for execution recovery".length
        ? "Waiting for recovery"
        : "Waiting for execution recovery";
    default:
      return reason.replaceAll("_", " ");
  }
}

export function requestedAccess(definition: DefinitionSummary["definition"]): string {
  const shells = definition.tools
    .filter((tool) => tool === "bash" || tool === "powershell")
    .map((tool) => (tool === "bash" ? "Bash" : "PowerShell"));
  return [`Requests ${definition.pinata.access} access`, ...shells].join(" + ");
}

export type ComposerAction =
  | "Steer"
  | "Follow up"
  | "Continue"
  | "History"
  | "Finishing"
  | "Recover"
  | "Inspect"
  | "Replace";
export function composerAction(
  state: CoreState,
  ref: AssignmentRef,
  control: boolean,
): ComposerAction {
  if (!control) return "Inspect";
  const key = assignmentKey(ref);
  const execution = state.assignments[key]?.execution;
  if (!execution) return "Inspect";
  const target = steerTarget(state, ref.worker);
  if ((target?.assignment ?? state.latest[ref.worker]) !== ref.assignment) return "History";
  if (execution.phase === "ended") {
    if (execution.cleanup !== "confirmed") return "Recover";
    if (execution.reason === "completed") return "Follow up";
    return Object.hasOwn(state.sessions, ref.worker) ? "Continue" : "Replace";
  }
  if (
    execution.phase === "finalizing" ||
    execution.phase === "stopping" ||
    Object.hasOwn(state.cancelled, key)
  )
    return "Finishing";
  return "Steer";
}

export function composerHint(action: ComposerAction): string {
  switch (action) {
    case "Steer":
    case "Follow up":
      return action;
    case "History":
      return "History · /latest";
    case "Continue":
      return "Use /continue <text>";
    case "Finishing":
      return "Finishing · wait";
    case "Recover":
      return "Cleanup unconfirmed";
    case "Replace":
      return "Conversation unavailable · Use /replace";
    case "Inspect":
      return "Commands only";
  }
}
