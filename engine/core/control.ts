import {
  assignmentKey,
  digestValue,
  DomainError,
  type AssignmentRef,
  type CallerAuthority,
  type CommandEnvelope,
  type ControlTransition,
  type CoreState,
  type RuntimeCommand,
} from "../contracts/index.ts";
import { checkChildCommand } from "./delegation.ts";
import { cancellationCandidates } from "./indexes.ts";

function inScope(
  state: CoreState,
  command: Extract<RuntimeCommand, { kind: "cancel" }>,
  target: AssignmentRef,
): boolean {
  if (command.scope === "run") return true;
  // Follow exact parent assignments even through ancestors that have finished.
  let ref = target;
  while (ref.worker !== command.worker) {
    if (!command.descendants) return false;
    const worker = state.workers[ref.worker];
    const parent = worker.parentAssignment;
    if (
      !parent ||
      parent.run !== state.run ||
      !Object.hasOwn(state.workers, parent.worker) ||
      state.workers[parent.worker].depth >= worker.depth
    )
      return false;
    ref = parent;
  }
  return command.scope === "worker" || ref.assignment === command.assignment;
}

export function prepareControl(
  state: CoreState,
  envelope: CommandEnvelope,
  caller: CallerAuthority,
): ControlTransition {
  if (caller.run !== state.run || caller.kind === "viewer")
    throw new DomainError("capability_denied", "Caller cannot control this run");
  if (caller.kind === "worker") checkChildCommand(state, caller, envelope);
  if (envelope.expectedRevision !== undefined && envelope.expectedRevision !== state.revision)
    throw new DomainError("conflict", "Control request has a stale revision", "expectedRevision");
  if (Object.hasOwn(state.receipts, envelope.requestId))
    throw new DomainError("conflict", "Control request is already accepted", "requestId");
  const command = envelope.command;
  const targets: AssignmentRef[] = [];
  if (command.kind === "cancel") {
    if (
      command.scope !== "run" &&
      (!command.worker || !Object.hasOwn(state.workers, command.worker))
    )
      throw new DomainError("invalid_input", "Cancellation requires a known worker", "worker");
    if (
      command.scope === "assignment" &&
      (!command.assignment ||
        !command.worker ||
        !Object.hasOwn(
          state.assignments,
          assignmentKey({ run: state.run, worker: command.worker, assignment: command.assignment }),
        ))
    )
      throw new DomainError(
        "invalid_input",
        "Cancellation requires a known exact assignment",
        "assignment",
      );
    if (command.scope !== "assignment" && command.assignment !== undefined)
      throw new DomainError(
        "invalid_input",
        "assignment is only valid with assignment scope",
        "assignment",
      );
    if (command.scope === "run" && command.worker !== undefined)
      throw new DomainError("invalid_input", "worker is not valid with run scope", "worker");
    for (const { ref } of cancellationCandidates(
      state,
      command.worker,
      command.descendants,
      command.assignment,
    ))
      if (inScope(state, command, ref)) targets.push(ref);
  } else if (command.kind !== "background" && command.kind !== "capacity")
    throw new DomainError("unsupported", `${command.kind} is not a lifecycle control`);
  return {
    kind: "control_accepted",
    requestId: envelope.requestId,
    payloadDigest: digestValue(envelope),
    action:
      command.kind === "cancel"
        ? { kind: "cancel", targets }
        : command.kind === "capacity"
          ? { kind: "capacity", maxConcurrent: command.maxConcurrent }
          : { kind: "background" },
    receipt: {
      status: "accepted",
      requestId: envelope.requestId,
      revision: state.revision + 1,
      assignments: structuredClone(targets),
      resolved: targets.map((ref) => {
        const worker = state.workers[ref.worker];
        return {
          ref: structuredClone(ref),
          workspace: worker.workspace,
          backend: worker.backend,
          lifetime: worker.lifetime,
          grants: structuredClone(worker.grants),
        };
      }),
    },
  };
}
