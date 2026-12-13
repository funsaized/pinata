import { isDeepStrictEqual } from "node:util";
import {
  assignmentKey,
  digestValue,
  DomainError,
  type AcceptedReceipt,
  type AcceptedTransition,
  type CoreState,
  type InboxMessage,
} from "../contracts/index.ts";
import { validateAssignmentGraph } from "./graph.ts";
import { prepareDecisionAnswers } from "./messages.ts";
import { validateChildWorker } from "./delegation.ts";

type ReceiptData =
  | AcceptedReceipt["assignments"]
  | AcceptedReceipt["resolved"]
  | AcceptedReceipt["resolved"][number];

// Receipt rows are JSON data. An exact match needs no serialization.
// Keep the canonical comparison for omitted optional fields on replay.
export function receiptMatches(left: ReceiptData, right: ReceiptData): boolean {
  return isDeepStrictEqual(left, right) || digestValue(left) === digestValue(right);
}

export function validateAcceptance(
  state: CoreState,
  transition: AcceptedTransition,
  revision: number,
): void {
  const receipt = transition.receipt;
  if (transition.modelLayers && !transition.config)
    throw new DomainError("conflict", "Model sources require a frozen run configuration");
  if (
    receipt.revision !== revision ||
    receipt.requestId !== transition.requestId ||
    Object.hasOwn(state.receipts, transition.requestId)
  )
    throw new DomainError("conflict", "Invalid accepted receipt identity");
  const additions = new Map(
    transition.assignments.map((assignment) => [assignmentKey(assignment.ref), assignment]),
  );
  const newWorkers = new Map(transition.workers.map((worker) => [worker.id, worker]));
  if (
    newWorkers.size !== transition.workers.length ||
    additions.size !== transition.assignments.length
  )
    throw new DomainError("conflict", "Acceptance repeats a worker or assignment identity");
  for (const worker of transition.workers) {
    validateChildWorker(state, worker);
    if (
      worker.origin &&
      (worker.origin.run !== state.run ||
        !Object.hasOwn(state.assignments, assignmentKey(worker.origin)))
    )
      throw new DomainError(
        "conflict",
        "Replacement origin is not an existing assignment in this run",
      );
    if (
      Object.hasOwn(state.workers, worker.id) ||
      !additions.has(assignmentKey({ run: state.run, worker: worker.id, assignment: 1 }))
    )
      throw new DomainError("conflict", "New worker lacks its first accepted assignment");
  }
  const initial = new Map<string, InboxMessage>();
  if (transition.assignments.length) {
    for (const message of transition.messages) {
      const key = assignmentKey(message.target);
      if (initial.has(key))
        throw new DomainError("conflict", "Assignment and initial inbox message disagree");
      initial.set(key, message);
    }
  }
  const assignmentWorkers = new Set<string>();
  for (const assignment of transition.assignments) {
    const ref = assignment.ref;
    if (assignmentWorkers.has(ref.worker))
      throw new DomainError("conflict", "Acceptance repeats a worker assignment");
    assignmentWorkers.add(ref.worker);
    const latest = Object.hasOwn(state.latest, ref.worker) ? state.latest[ref.worker] : 0;
    if (
      ref.run !== state.run ||
      ref.assignment !== latest + 1 ||
      assignment.execution.phase !== "queued"
    )
      throw new DomainError(
        "conflict",
        "Accepted assignment has invalid identity or execution state",
      );
    if (latest === 0 && !newWorkers.has(ref.worker))
      throw new DomainError("conflict", "First assignment lacks a frozen worker");
    if (
      latest > 0 &&
      !assignment.after.some(
        (dependency) =>
          dependency.run === state.run &&
          dependency.worker === ref.worker &&
          dependency.assignment === latest,
      )
    )
      throw new DomainError("conflict", "Follow-up lacks its immutable FIFO predecessor");
    for (const input of assignment.inputs) {
      if (!Object.hasOwn(state.assignments, assignmentKey(input)))
        throw new DomainError(
          "dependency_missing",
          "Accepted input references an unknown assignment",
          "inputs",
        );
    }
    const message = initial.get(assignmentKey(ref));
    const expectedKind = latest === 0 ? "initial" : "follow_up";
    if (message?.kind !== expectedKind || message.text !== assignment.task)
      throw new DomainError("conflict", "Assignment and initial inbox message disagree");
  }
  if (
    receipt.messageAction &&
    (transition.messages.length !== 1 || transition.messages[0].kind !== receipt.messageAction)
  )
    throw new DomainError("conflict", "Send receipt disagrees with its inbox message");
  const decisions = transition.decisions;
  const batch = decisions && prepareDecisionAnswers(state, decisions.answers, decisions.sender);
  if (
    batch &&
    (transition.assignments.length ||
      transition.workers.length ||
      transition.config ||
      transition.maxConcurrent !== undefined ||
      digestValue(batch.messages) !== digestValue(transition.messages))
  )
    throw new DomainError("conflict", "Decision acceptance differs from its bound requests");
  if (
    !batch &&
    !transition.assignments.length &&
    (transition.workers.length ||
      transition.messages.length !== 1 ||
      transition.messages[0].kind !== "steer")
  )
    throw new DomainError("conflict", "Message-only acceptance must be one steering message");
  for (const message of transition.messages) {
    if (
      message.state !== "recorded" ||
      message.attempts.length ||
      Object.hasOwn(state.inbox, message.id)
    )
      throw new DomainError(
        "conflict",
        "New inbox message has prior identity or dispatch evidence",
      );
    if (transition.assignments.length && !additions.has(assignmentKey(message.target)))
      throw new DomainError("conflict", "Initial inbox message targets a different assignment");
    if (!transition.assignments.length) {
      const assignment = state.assignments[assignmentKey(message.target)];
      if (!assignment || assignment.execution.phase === "ended")
        throw new DomainError("conflict", "Steering targets unknown or ended work");
    }
  }
  validateAssignmentGraph(state, transition.assignments);
  const targets =
    batch?.targets ??
    (transition.assignments.length
      ? transition.assignments.map((assignment) => assignment.ref)
      : transition.messages.map((message) => message.target));
  if (!receiptMatches(receipt.assignments, targets) || receipt.resolved.length !== targets.length)
    throw new DomainError("conflict", "Receipt targets disagree with accepted work");
  for (const [index, target] of targets.entries()) {
    const worker =
      newWorkers.get(target.worker) ??
      (Object.hasOwn(state.workers, target.worker) ? state.workers[target.worker] : undefined);
    if (!worker) throw new DomainError("conflict", "Receipt targets a missing worker");
    const resolved = {
      ref: target,
      workspace: worker.workspace,
      backend: worker.backend,
      lifetime: worker.lifetime,
      grants: worker.grants,
    };
    if (!receiptMatches(receipt.resolved[index], resolved))
      throw new DomainError(
        "conflict",
        "Receipt resolved settings disagree with the frozen worker",
      );
  }
}
