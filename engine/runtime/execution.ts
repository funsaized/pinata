import {
  backendObservationSchema,
  backendObservationSourceSchema,
  backendOutcomeSchema,
  cleanupReceiptSchema,
  preparedWorkspaceSchema,
  sessionCheckpointSchema,
  transportReceiptSchema,
  workspaceCaptureSchema,
  PreparationFailure,
  BackendStartFailure,
  type ArtifactPort,
  type BackendHandle,
  type BackendLaunch,
  type BackendObservation,
  type ObservationSource,
  type BackendOutcome,
  type BackendPort,
  type CleanupReceipt,
  type PreparedWorkspace,
  type SessionCheckpoint,
  type TransportReceipt,
  type WorkspaceCapture,
  type WorkspacePort,
} from "../contracts/backend.ts";
import {
  assignmentKey,
  DomainError,
  type ArtifactRef,
  type AssignmentRef,
} from "../contracts/common.ts";
import type { FrozenWorker, RuntimeCommand } from "../contracts/commands.ts";
import { canonicalJson, digestValue } from "../contracts/digest.ts";
import type {
  Assignment,
  AssignmentResult,
  AttemptState,
  CoreState,
  InboxMessage,
  Transition,
} from "../contracts/lifecycle.ts";
import type { LeavePlan, RecoveryReceipt } from "../contracts/runtime.ts";
import { readyAssignments } from "../core/readiness.ts";
import {
  assignmentAttempts,
  assignmentEffects,
  assignmentInputs,
  cancelledQueue,
  hasQueuedAssignments,
  occupiedAssignments,
  occupiedCount,
  queuedCount,
} from "../core/indexes.ts";
import { dependencyResults } from "../core/state.ts";
import { assignmentUsage } from "../core/usage.ts";
import { verifyConversationArtifact } from "../storage/conversation.ts";
import { SerialQueue } from "../storage/serial-queue.ts";
import { mapFileBatch } from "../storage/file-batches.ts";
import { immutable } from "./immutable.ts";

export type ExecutionTransaction = {
  // The private tables are valid until the next commit. Take any needed
  // values before committing, and never return a table to an async reader.
  state(): CoreState;
  commitAll(transitions: readonly Transition[]): Promise<void>;
  commit(
    transition: Transition,
    identity?: { requestId: string; payloadDigest: string },
  ): Promise<void>;
};

export type ExecutionHost = {
  directory: string;
  ownerEpoch: string;
  artifacts: ArtifactPort;
  // A planner reads private staged state and must be pure. It may run again if
  // another worker's plan is rejected before the durability barrier.
  record(
    plan: (state: CoreState) => Transition | undefined,
    identity?: { requestId: string; payloadDigest: string },
  ): Promise<void>;
  recordAll(plan: (state: CoreState) => readonly Transition[]): Promise<void>;
  // Read only committed values. A selector must not retain the state or
  // its tables while awaiting a backend or file operation.
  read<T>(select: (state: CoreState) => T): T;
  transaction<T>(operation: (transaction: ExecutionTransaction) => Promise<T>): Promise<T>;
  assertOwner(): Promise<void>;
  activity(
    ref: AssignmentRef,
    observation: Extract<BackendObservation, { kind: "activity" | "progress" }>,
  ): void;
  diagnostic(message: string): void;
};

export type ExecutionOptions = {
  backends: Partial<Record<BackendPort["kind"], BackendPort>>;
  workspace: WorkspacePort;
};

type StopReceipt = Awaited<ReturnType<BackendHandle["stop"]>>;
type SelectedInput = { ref: AssignmentRef; stored: CoreState["results"][string] | undefined };
type ActiveAssignment = {
  assignment: Assignment;
  worker: FrozenWorker;
  attemptId: string;
  ownerEpoch: string;
  recovered: boolean;
  controller: AbortController;
  prepared?: PreparedWorkspace;
  handle?: BackendHandle;
  stop?: Promise<StopReceipt>;
  stopped: Promise<StopReceipt | undefined>;
  departing?: boolean;
  finishing?: boolean;
  resolveStopped: (receipt?: StopReceipt) => void;
  sending: Set<string>;
  delivery?: { pending: boolean };
  launchInvoked: boolean;
};

// Owns live resources; every authority change still goes through Runtime's short
// transaction queue. No provider or cleanup wait holds that queue.
export class ExecutionCoordinator {
  private readonly host: ExecutionHost;
  private readonly options: ExecutionOptions;
  private readonly active = new Map<string, ActiveAssignment>();
  private readonly blocked = new Map<string, RecoveryReceipt>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly dispatchChecks = new SerialQueue();
  private runCancellation?: Promise<void>;
  private pumpScheduled = false;
  private pumping = false;
  private closing = false;
  private halted = false;
  private held = false;

  get dispatchHeld(): boolean {
    return this.held;
  }

  holdDispatch(): void {
    this.held = this.host.read((state) => hasQueuedAssignments(state) || occupiedCount(state) > 0);
  }

  resumeDispatch(): void {
    this.held = false;
    this.wake();
  }

  constructor(host: ExecutionHost, options: ExecutionOptions) {
    this.host = host;
    this.options = options;
  }

  async focusWorkspace(ref: AssignmentRef, signal: AbortSignal): Promise<boolean> {
    await this.host.assertOwner();
    const active = this.active.get(assignmentKey(ref));
    if (!active?.handle?.focusWorkspace || active.stop || active.controller.signal.aborted)
      return false;
    return active.handle.focusWorkspace(AbortSignal.any([signal, active.controller.signal]));
  }

  async checkpoint(ref: AssignmentRef, owner?: object): Promise<SessionCheckpoint | undefined> {
    const checkpoint = await this.liveCheckpoint(ref);
    if (!checkpoint) return undefined;
    await verifyConversationArtifact(checkpoint.artifact, this.host.artifacts, owner);
    await this.host.assertOwner();
    return checkpoint;
  }

  // The preview reader verifies the assignment manifest and the bounded excerpt
  // it reads. Do not scan the whole worker's history for a sidebar preview.
  async previewCheckpoint(ref: AssignmentRef): Promise<SessionCheckpoint | undefined> {
    return this.liveCheckpoint(ref);
  }

  private async liveCheckpoint(ref: AssignmentRef): Promise<SessionCheckpoint | undefined> {
    const active = this.active.get(assignmentKey(ref));
    if (!active?.handle) return undefined;
    await this.host.assertOwner();
    const checkpoint = sessionCheckpointSchema.parse(await active.handle.checkpoint());
    if (checkpoint.worker !== ref.worker)
      throw new DomainError("context_unavailable", "Live checkpoint belongs to another worker");
    await this.host.assertOwner();
    return checkpoint;
  }

  validateWorkers(workers: FrozenWorker[]): void {
    for (const worker of workers) {
      const backend = this.options.backends[worker.backend];
      if (!backend?.capabilities.available)
        throw new DomainError(
          "unsupported",
          backend?.capabilities.reason ?? `Backend ${worker.backend} is not available`,
          "backend",
        );
      if (worker.grants.delegation.maxDepth && !backend.capabilities.delegation)
        throw new DomainError(
          "unsupported",
          `Backend ${worker.backend} cannot host scoped child commands`,
          "delegation",
        );
      if (worker.context && !backend.capabilities.conversationSeed)
        throw new DomainError(
          "unsupported",
          `Backend ${worker.backend} cannot import the requested parent conversation`,
          "inheritContext",
        );
      if (worker.lifetime === "surviving" && !backend.capabilities.surviving)
        throw new DomainError(
          "unsupported",
          `Backend ${worker.backend} cannot preserve detached execution`,
          "lifetime",
        );
    }
  }

  async validateCommand(command: RuntimeCommand, state: CoreState): Promise<void> {
    if (command.kind !== "follow_up" && command.kind !== "continue" && command.kind !== "steer")
      return;
    const worker = Object.hasOwn(state.workers, command.worker)
      ? state.workers[command.worker]
      : undefined;
    if (!worker) return;
    const backend = this.options.backends[worker.backend];
    if (!backend?.capabilities.available)
      throw new DomainError("unsupported", `Backend ${worker.backend} is not available`, "backend");
    if (command.kind !== "steer" && !backend.capabilities.continuation)
      throw new DomainError(
        "unsupported",
        `Backend ${worker.backend} cannot restore a saved conversation`,
        "worker",
      );
    if (command.kind !== "steer") {
      const latest =
        state.assignments[
          assignmentKey({ run: state.run, worker: worker.id, assignment: state.latest[worker.id] })
        ];
      if (latest.execution.phase === "ended") {
        const checkpoint = Object.hasOwn(state.sessions, worker.id)
          ? state.sessions[worker.id]
          : undefined;
        if (!checkpoint)
          throw new DomainError(
            "context_unavailable",
            "Saved worker conversation is unavailable",
            "worker",
          );
        try {
          await verifyConversationArtifact(checkpoint.artifact, this.host.artifacts);
        } catch (error) {
          throw new DomainError(
            "context_unavailable",
            `Saved worker conversation cannot be restored: ${errorMessage(error)}`,
            "worker",
          );
        }
      }
    }
    if (command.kind !== "steer" || backend.capabilities.steer) return;
    const inputsFrozen = Object.values(state.effects).some(
      (entry) =>
        entry.effect.kind === "launch" &&
        entry.effect.ref.worker === worker.id &&
        state.assignments[assignmentKey(entry.effect.ref)].execution.phase !== "ended",
    );
    if (inputsFrozen)
      throw new DomainError(
        "unsupported",
        `Backend ${worker.backend} does not support steering active work`,
        "worker",
      );
  }

  committed(transition: Transition, state: CoreState): void {
    if (transition.kind === "control_accepted" && transition.action.kind === "cancel") {
      for (const ref of transition.action.targets) {
        const active = this.active.get(assignmentKey(ref));
        if (!active) continue;
        active.controller.abort(new Error("Assignment cancellation accepted"));
        if (active.handle) this.track(this.stop(active, "cancelled").then(() => undefined));
      }
    }
    if (transition.kind === "accepted") {
      const affected = new Set(transition.messages.map((message) => assignmentKey(message.target)));
      for (const key of affected) this.deliverInputs(this.active.get(key));
    }
    if (transition.kind === "message_sent" && transition.message.to !== "coordinator") {
      this.deliverInputs(this.active.get(assignmentKey(transition.message.to)));
    }
    if (transition.kind === "settled") {
      const parent = state.workers[transition.result.ref.worker].parentAssignment;
      if (parent) this.deliverInputs(this.active.get(assignmentKey(parent)));
    }
    if (this.held && !hasQueuedAssignments(state) && !occupiedCount(state)) this.held = false;
    // A replayed in-flight assignment has no live handle here. Its persisted phase
    // continues to occupy capacity until explicit backend reconciliation.
    if (
      (transition.kind === "accepted" ||
        transition.kind === "schedule_occurrence" ||
        transition.kind === "control_accepted" ||
        transition.kind === "capacity_changed" ||
        transition.kind === "effect_observed" ||
        transition.kind === "cleanup_observed" ||
        transition.kind === "settled") &&
      hasQueuedAssignments(state)
    )
      this.wake();
  }

  wake(): void {
    if (this.pumpScheduled || this.pumping || this.closing || this.halted) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.track(this.pump());
    });
  }

  // A queued run cancellation can make every new dispatch unnecessary.
  // Only the committed transition aborts work. A rejected command or a
  // retry releases the wait just like an accepted command.
  deferDispatch(turn: Promise<void>): void {
    this.runCancellation = turn;
    void turn.then(() => {
      if (this.runCancellation === turn) this.runCancellation = undefined;
    });
  }

  private track(operation: Promise<void>): void {
    const tracked = operation.catch((error: unknown) => {
      this.halted = true;
      this.host.diagnostic(`Execution halted with retained ownership: ${errorMessage(error)}`);
      for (const active of this.active.values()) {
        if (active.departing) continue;
        active.controller.abort(error);
        if (active.handle) void this.stop(active, "runtime failure");
      }
    });
    this.tasks.add(tracked);
    void tracked.then(() => this.tasks.delete(tracked));
  }

  private reserve(state: CoreState, assignment: Assignment): ActiveAssignment {
    const key = assignmentKey(assignment.ref);
    let resolveStopped = (_receipt?: StopReceipt): void => {};
    const stopped = new Promise<StopReceipt | undefined>((resolve) => {
      resolveStopped = resolve;
    });
    const active: ActiveAssignment = {
      assignment: immutable(assignment),
      worker: immutable(state.workers[assignment.ref.worker]),
      attemptId: `${key}/attempt/1`,
      ownerEpoch: this.host.ownerEpoch,
      recovered: false,
      controller: new AbortController(),
      stopped,
      resolveStopped,
      sending: new Set(),
      launchInvoked: false,
    };
    // Register before yielding so close can abort a reservation during sync.
    this.active.set(key, active);
    return active;
  }

  private queuedCancellations(state: CoreState): AssignmentResult[] {
    // Give live stops, starts and input delivery frequent turns at the
    // writer. A long-running worker alone shouldn't slow queue cleanup.
    const queued = cancelledQueue(state, 16 + this.active.size);
    let limit = 16;
    if (queued.length > 4) {
      for (const work of this.active.values()) {
        if (!work.handle || work.delivery || work.stop || work.controller.signal.aborted) {
          limit = 4;
          break;
        }
      }
    }
    const results: AssignmentResult[] = [];
    for (const key of queued) {
      if (this.active.has(key)) continue;
      const { ref } = state.assignments[key];
      results.push({
        ref,
        summary: "Cancelled before execution",
        execution: { phase: "ended", reason: "cancelled", cleanup: "confirmed" },
        artifacts: [],
        usage: assignmentUsage(state, ref),
      });
      if (results.length >= limit) break;
    }
    return results;
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.closing || this.halted) return;
    this.pumping = true;
    try {
      while (!this.closing && !this.halted && this.host.read(hasQueuedAssignments)) {
        const selected = await this.host.transaction(async (transaction) => {
          if (this.closing || this.halted) return [];
          if (this.runCancellation) return { wait: this.runCancellation };
          const state = transaction.state();
          const cancelled = this.queuedCancellations(state);
          if (cancelled.length) return { cancelled };
          // Every launch, including nested requests and dependency wakeups, passes
          // this check inside the transaction that records its reservation.
          if (this.held) return [];
          // Start the first worker without waiting on its peers. Subsequent
          // groups amortize the barrier and recheck capacity and cancellation
          // at each turn. This bounds reservation work, not running workers.
          const ready = readyAssignments(state, this.active.size ? 4 : 1);
          const reservations = [];
          const transitions: Transition[] = [];
          for (const assignment of ready) {
            const { ref } = assignment;
            if (this.active.has(assignmentKey(ref))) break;
            const active = this.reserve(state, assignment);
            transitions.push(
              { kind: "assignment_state", ref, execution: { phase: "preparing" } },
              {
                kind: "attempt_started",
                attempt: {
                  id: active.attemptId,
                  ref,
                  ordinal: 1,
                  backend: active.worker.backend,
                  ownerEpoch: this.host.ownerEpoch,
                },
              },
              {
                kind: "effect_intent",
                effect: { id: `${active.attemptId}/prepare`, ref, kind: "prepare" },
              },
            );
            const inputs = assignment.inputs.map((input) => ({
              ref: input,
              stored: state.results[assignmentKey(input)],
            }));
            reservations.push({ active, inputs: immutable(inputs) });
          }
          if (transitions.length) await transaction.commitAll(transitions);
          return reservations;
        });
        if ("wait" in selected) {
          // Never wait for a subsequent command inside a transaction.
          await selected.wait;
          continue;
        }
        if ("cancelled" in selected) {
          // The sole pump owns these queued assignments. Cancellation is
          // permanent and no attempt can start while the artifacts sync.
          const settlements = await mapFileBatch(selected.cancelled, (result) =>
            this.publishResult(result),
          );
          await this.host.recordAll(() => settlements);
          continue;
        }
        if (!selected.length) break;
        for (const reservation of selected) {
          const { active } = reservation;
          const execution = this.run(active, reservation.inputs);
          this.track(
            execution.finally(() => {
              this.active.delete(assignmentKey(active.assignment.ref));
              this.wake();
            }),
          );
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private async recoverReservation(transaction: ExecutionTransaction, ref: AssignmentRef) {
    const state = transaction.state();
    const key = assignmentKey(ref);
    const assignment = state.assignments[key];
    if (
      assignment?.execution.phase !== "preparing" ||
      this.active.has(key) ||
      Object.hasOwn(state.contextUsage, key) ||
      assignmentEffects(state, key).length
    )
      return;

    // A journal prefix can reserve a slot without reaching the prepare intent.
    // That intent must be durable before the first external workspace operation.
    const attempts = assignmentAttempts(state, key);
    if (attempts.length > 1) return;
    const entry = attempts[0];
    const attempt = entry?.attempt ?? {
      id: `${key}/attempt/1`,
      ref,
      ordinal: 1,
      backend: state.workers[ref.worker].backend,
      ownerEpoch: this.host.ownerEpoch,
    };
    const cleanup = this.noActivity(attempt.ownerEpoch);
    if (
      entry &&
      (entry.identity ||
        entry.prepared ||
        entry.outcome ||
        entry.capture ||
        entry.model ||
        entry.enrollmentEvidence.length ||
        entry.usageObservations.length ||
        Object.keys(entry.responses).length ||
        (entry.cleanup && digestValue(entry.cleanup) !== digestValue(cleanup)))
    )
      return;
    const outcome = this.emptyOutcome(
      Object.hasOwn(state.cancelled, key) ? "cancelled" : "failed",
      "Interrupted before workspace preparation began",
      attempt.id,
    );
    const artifact = await this.host.artifacts.put(Buffer.from(canonicalJson(outcome)));
    const transitions: Transition[] = [];
    if (!entry) transitions.push({ kind: "attempt_started", attempt });
    // A crash after cleanup but before outcome can replay this same recovery.
    if (!entry?.cleanup)
      transitions.push({ kind: "cleanup_observed", attemptId: attempt.id, receipt: cleanup });
    transitions.push({ kind: "attempt_outcome", attemptId: attempt.id, outcome, artifact });
    await transaction.commitAll(transitions);
  }

  recoveryBlocker(ref: AssignmentRef): RecoveryReceipt | undefined {
    return this.blocked.get(assignmentKey(ref));
  }

  blockers(): RecoveryReceipt[] {
    return [...this.blocked.values()];
  }

  async recover(targets?: AssignmentRef[]): Promise<RecoveryReceipt[]> {
    const recovery = this.reconcile(targets);
    const settled = recovery.then(
      () => {},
      () => {},
    );
    this.tasks.add(settled);
    try {
      return await recovery;
    } finally {
      this.tasks.delete(settled);
    }
  }

  private async reconcile(targets?: AssignmentRef[]): Promise<RecoveryReceipt[]> {
    if (this.closing || this.halted)
      throw new DomainError("conflict", "Runtime execution is closing or halted");
    const selected = await this.host.transaction(async (transaction) => {
      if (this.closing) throw new DomainError("conflict", "Runtime execution is closing");
      const refs =
        targets ?? occupiedAssignments(transaction.state()).map((assignment) => assignment.ref);
      if (refs.some((ref) => !Object.hasOwn(transaction.state().assignments, assignmentKey(ref))))
        throw new DomainError("dependency_missing", "Recovery assignment does not exist");
      for (const ref of refs) await this.recoverReservation(transaction, ref);
      const state = transaction.state();
      return refs.map((ref) => {
        const key = assignmentKey(ref);
        const assignment = state.assignments[key];
        const entry = assignmentAttempts(state, key).at(-1);
        if (this.active.has(key))
          return { receipt: { ref, attemptId: entry?.attempt.id, status: "active" as const } };
        if (
          !entry ||
          assignment.execution.phase === "queued" ||
          (assignment.execution.phase === "ended" && assignment.execution.cleanup === "confirmed")
        )
          return {
            receipt: {
              ref,
              attemptId: entry?.attempt.id,
              status: "unavailable" as const,
              detail: "No interrupted execution requires recovery",
            },
          };
        const preparation =
          !entry.identity && !Object.hasOwn(state.effects, `${entry.attempt.id}/launch`);
        const recoverWorkspace =
          preparation &&
          (entry.cleanup?.status !== "stopped" ||
            entry.prepared !== undefined ||
            assignmentEffects(state, key).length > 0);
        if (
          !(recoverWorkspace && this.options.workspace.recover) &&
          entry.cleanup?.status !== "stopped" &&
          (preparation ||
            (!this.options.backends[entry.attempt.backend]?.reattach &&
              !this.options.backends[entry.attempt.backend]?.verifyCleanup))
        ) {
          const receipt = immutable({
            ref,
            attemptId: entry.attempt.id,
            status: "unavailable" as const,
            detail: "Backend cannot reattach this execution; exclusion is retained",
          });
          this.blocked.set(key, receipt);
          return { receipt };
        }
        let resolveStopped = (_receipt?: StopReceipt): void => {};
        const stopped = new Promise<StopReceipt | undefined>((resolve) => {
          resolveStopped = resolve;
        });
        const active: ActiveAssignment = {
          assignment: immutable(assignment),
          worker: immutable(state.workers[ref.worker]),
          attemptId: entry.attempt.id,
          ownerEpoch: entry.attempt.ownerEpoch,
          recovered: true,
          controller: new AbortController(),
          prepared: structuredClone(entry.prepared),
          stopped,
          resolveStopped,
          sending: new Set(),
          launchInvoked: !preparation,
        };
        if (
          Object.hasOwn(state.cancelled, key) ||
          assignment.execution.phase === "ended" ||
          assignment.execution.phase === "stopping"
        )
          active.controller.abort(new Error("Recovering stopped or cancelled assignment"));
        this.blocked.delete(key);
        this.active.set(key, active);
        return { active, entry: immutable(entry), recoverWorkspace };
      });
    });
    const receipts: RecoveryReceipt[] = [];
    for (const selection of selected) {
      if (selection.receipt) {
        receipts.push(selection.receipt);
        continue;
      }
      const { active, entry, recoverWorkspace } = selection;
      const ref = active.assignment.ref;
      try {
        await this.host.assertOwner();
        if (recoverWorkspace && this.options.workspace.recover) {
          const recovered = await this.options.workspace.recover(
            {
              ref,
              worker: active.worker,
              ownerEpoch: active.ownerEpoch,
              artifacts: this.host.artifacts,
              prepared: entry.prepared,
            },
            new AbortController().signal,
          );
          const cleanup = cleanupReceiptSchema.parse(recovered.cleanup);
          if (cleanup.ownerEpoch !== active.ownerEpoch)
            throw new DomainError(
              "owner_unconfirmed",
              "Recovered preparation cleanup belongs to another attempt owner",
            );
          if (cleanup.status !== "stopped")
            throw new DomainError("owner_unconfirmed", cleanup.reasons.join("; "));
          if (recovered.prepared) {
            active.prepared = preparedWorkspaceSchema.parse(recovered.prepared);
            await this.record({
              kind: "workspace_recovered",
              attemptId: active.attemptId,
              prepared: active.prepared,
              evidence: recovered.artifacts,
            });
          }
          await this.recordEffectObservation(
            `${active.attemptId}/prepare`,
            "failed",
            "Interrupted preparation was reconciled without launching a worker",
          );
          const outcome = entry.outcome ?? {
            ...this.emptyOutcome(
              await this.stoppedReason(ref),
              "Workspace preparation was interrupted; retained files and helper evidence remain available",
              active.attemptId,
              true,
            ),
            artifacts: recovered.artifacts,
          };
          const execution = this.finalize(active, {
            outcome,
            cleanup,
            retained: entry,
          }).finally(() => {
            this.active.delete(assignmentKey(ref));
            this.wake();
          });
          this.track(execution);
          receipts.push({ ref, attemptId: active.attemptId, status: "finalizing" });
          continue;
        }
        let cleanup = entry.cleanup;
        if (cleanup?.status !== "stopped") {
          const backend = this.options.backends[entry.attempt.backend];
          const request = {
            ref,
            attemptId: active.attemptId,
            ownerEpoch: active.ownerEpoch,
            runtimeOwnerEpoch: this.host.ownerEpoch,
            identity: entry.identity,
            enrollmentEvidence: entry.enrollmentEvidence,
            storeDirectory: this.host.directory,
            artifacts: this.host.artifacts,
          };
          if (!backend?.reattach) {
            if (!backend?.verifyCleanup || !entry.identity)
              throw new DomainError("owner_unconfirmed", "No verifiable backend enrollment");
            cleanup = cleanupReceiptSchema.parse(
              await backend.verifyCleanup({
                ...request,
                outcome: entry.outcome,
              }),
            );
            if (cleanup.status !== "stopped")
              throw new DomainError("owner_unconfirmed", cleanup.reasons.join("; "));
            if (
              cleanup.ownerEpoch !== active.ownerEpoch ||
              !cleanup.identities.includes(entry.identity.id) ||
              !cleanup.evidence.length
            )
              throw new DomainError(
                "owner_unconfirmed",
                "Cleanup does not cover the original attempt",
              );
            await this.host.assertOwner();
            await this.recordEffectObservation(`${active.attemptId}/cleanup`, "completed");
          } else {
            const handle = await backend.reattach(
              request,
              (event, source) => this.observe(active, event, source),
              // Even a cancelled attempt must authenticate before it can be stopped.
              // The assignment controller suppresses input and invokes handle.stop.
              new AbortController().signal,
            );
            // A remote outcome may arrive before we finish recording the attachment.
            // resume observes the original promise, including a rejection.
            void handle.done.catch(() => {});
            if (
              handle.identity.ownerEpoch !== active.ownerEpoch ||
              handle.identity.kind !== active.worker.backend ||
              (entry.identity && digestValue(entry.identity) !== digestValue(handle.identity))
            )
              throw new DomainError(
                "capability_denied",
                "Reattached handle does not match the original attempt",
              );
            active.handle = handle;
            await this.recordEffectObservation(`${active.attemptId}/launch`, "completed");
          }
        }
        if (!active.handle && !entry.outcome)
          throw new DomainError("owner_unconfirmed", "Cleanup lacks a retained outcome");
        const execution = this.resume(active, entry, cleanup)
          .catch(async (error) => {
            if (active.handle) await this.stop(active, "Recovery failed");
            throw error;
          })
          .finally(() => {
            this.active.delete(assignmentKey(ref));
            this.wake();
          });
        this.track(execution);
        receipts.push({
          ref,
          attemptId: active.attemptId,
          status: cleanup?.status === "stopped" ? "finalizing" : "reattached",
        });
      } catch (cause) {
        if (active.handle) await this.stop(active, "Attachment failed");
        this.active.delete(assignmentKey(ref));
        this.host.diagnostic(
          `Recovery retained exclusion for ${active.attemptId}: ${errorMessage(cause)}`,
        );
        const receipt = immutable({
          ref,
          attemptId: active.attemptId,
          status: "uncertain" as const,
          detail: errorMessage(cause),
        });
        this.blocked.set(assignmentKey(ref), receipt);
        receipts.push(receipt);
      }
    }
    return immutable(receipts);
  }

  private async resume(
    active: ActiveAssignment,
    entry: AttemptState,
    verified?: CleanupReceipt,
  ): Promise<void> {
    let outcome = entry.outcome;
    let cleanup: CleanupReceipt | undefined = verified?.status === "stopped" ? verified : undefined;
    let checkpoint = outcome?.session;
    if (!outcome) {
      const handle = active.handle;
      if (!handle) throw new Error("Recovered cleanup lacks a retained outcome");
      if (active.controller.signal.aborted)
        this.track(this.stop(active, "recovered cancellation").then(() => undefined));
      else this.deliverInputs(active);
      const completed = handle.done.then(
        (value) => ({ kind: "outcome" as const, outcome: backendOutcomeSchema.parse(value) }),
        (error: unknown) => ({ kind: "error" as const, error }),
      );
      const completion = await Promise.race([
        completed,
        active.stopped.then((receipt) =>
          receipt ? { kind: "stopped" as const, receipt } : { kind: "detached" as const },
        ),
      ]);
      if (active.departing || completion.kind === "detached") return;
      active.finishing = true;
      if (completion.kind === "error") throw completion.error;
      if (completion.kind === "outcome") outcome = completion.outcome;
      else {
        cleanup = completion.receipt.cleanup;
        checkpoint = completion.receipt.checkpoint;
        outcome =
          completion.receipt.outcome ??
          this.emptyOutcome(
            await this.stoppedReason(active.assignment.ref),
            "Stopped before a final backend outcome was retained",
            active.attemptId,
            false,
          );
      }
      checkpoint ??= outcome.session;
    }
    await this.host.recordAll((state) =>
      assignmentInputs(state, assignmentKey(active.assignment.ref))
        .filter(
          (message) =>
            // The current sender still owns its receipt, even if done won the race.
            !active.sending.has(message.id) &&
            message.state === "dispatch_intent" &&
            message.attempts.at(-1)?.id === `${active.attemptId}/input/${message.id}`,
        )
        .map((message) => inputState(active, message, "uncertain")),
    );
    await this.finalize(active, { outcome, cleanup, checkpoint, retained: entry });
  }

  private async record(transition: Transition): Promise<void> {
    await this.host.record(() => transition);
  }

  private async prepareLaunch(
    active: ActiveAssignment,
    prepared: PreparedWorkspace,
  ): Promise<BackendLaunch | undefined> {
    const { attemptId, worker, assignment } = active;
    const { ref } = assignment;
    const id = `${attemptId}/launch`;
    await this.host.recordAll(() => [
      { kind: "workspace_prepared", attemptId, prepared },
      { kind: "effect_observed", effectId: `${attemptId}/prepare`, status: "completed" },
    ]);
    if (this.runCancellation) await this.runCancellation;
    if (active.controller.signal.aborted) return;

    // The assignment and settled dependencies are immutable. Steering can
    // change the initial inbox until the launch intent is committed.
    const continuationFor = (state: CoreState) =>
      Object.hasOwn(state.sessions, worker.id) ? state.sessions[worker.id] : undefined;
    const select = (state: CoreState) => {
      const continuation = continuationFor(state);
      if (ref.assignment > 1 && !continuation)
        throw new DomainError(
          "context_unavailable",
          "Saved worker conversation is unavailable; restore it before continuing",
        );
      const initialMessages = this.pendingInputs(active, state);
      const brief = {
        task: assignment.task,
        context: assignment.context,
        dependencies: dependencyResults(state, assignment),
      };
      return {
        ref,
        attemptId,
        worker,
        cwd: prepared.cwd,
        initialMessages,
        brief,
        continuation,
      };
    };
    const freeze = async (launch: ReturnType<typeof select>) => {
      const { continuation, initialMessages } = launch;
      if (continuation) {
        try {
          await verifyConversationArtifact(continuation.artifact, this.host.artifacts);
        } catch (cause) {
          throw new DomainError(
            "context_unavailable",
            `Saved worker conversation cannot be restored: ${errorMessage(cause)}`,
          );
        }
      }
      const input = await this.host.artifacts.put(Buffer.from(canonicalJson(launch)));
      const transitions: Transition[] = [
        ...initialMessages.map((message) => inputState(active, message, "dispatch_intent")),
        { kind: "effect_intent", effect: { id, ref, kind: "launch", input } },
      ];
      return { launch, transitions };
    };
    let pending = await freeze(this.host.read(select));
    await this.host.recordAll((current) => {
      if (active.controller.signal.aborted) return [];
      const messages = this.pendingInputs(active, current);
      const initial = pending.launch.initialMessages;
      if (
        pending.launch.continuation !== continuationFor(current) ||
        initial.length !== messages.length ||
        initial.some((message, index) => message !== messages[index])
      )
        return [];
      return pending.transitions;
    });
    if (!this.host.read((state) => Object.hasOwn(state.effects, id))) {
      if (active.controller.signal.aborted) return;
      // Rebuild once under the queue to avoid starvation under continuous input.
      const updated = await this.host.transaction(async (transaction) => {
        if (active.controller.signal.aborted) return;
        const next = await freeze(select(transaction.state()));
        await transaction.commitAll(next.transitions);
        return next;
      });
      if (!updated) return;
      pending = updated;
    }
    for (const message of pending.launch.initialMessages) active.sending.add(message.id);
    return {
      ...pending.launch,
      continuation: structuredClone(pending.launch.continuation),
      initialMessages: immutable(pending.launch.initialMessages),
      storeDirectory: this.host.directory,
      artifacts: this.host.artifacts,
      ownerEpoch: this.host.ownerEpoch,
    };
  }

  private checkDispatchOwner(): Promise<void> {
    // Concurrent filesystem reads can complete out of order. Check each
    // ready effect in turn, leaving actual preparation and launch concurrent.
    return this.dispatchChecks.run(async () => {
      if (this.runCancellation) await this.runCancellation;
      await this.host.assertOwner();
    });
  }

  private async run(active: ActiveAssignment, selectedInputs: SelectedInput[]): Promise<void> {
    const { ref } = active.assignment;
    let outcome: BackendOutcome | undefined;
    let cleanup: CleanupReceipt | undefined;
    let checkpoint: SessionCheckpoint | undefined;
    try {
      // Results are immutable. Capture them when selecting ready work, without
      // another queue turn before preparing its workspace. A missing result still
      // fails this assignment here rather than halting the scheduler.
      const inputs = selectedInputs.map(({ ref, stored }) => {
        if (!stored)
          throw new DomainError(
            "context_unavailable",
            `Snapshot input is unavailable: ${ref.worker}/${ref.assignment}`,
          );
        return { ref, ...stored };
      });
      await this.checkDispatchOwner();
      if (active.controller.signal.aborted)
        throw new PreparationFailure("Stopped before workspace preparation", {
          cleanup: this.noActivity(),
          artifacts: [],
        });
      const prepared = preparedWorkspaceSchema.parse(
        await this.options.workspace.prepare(
          {
            ref,
            worker: active.worker,
            inputs,
            artifacts: this.host.artifacts,
            ownerEpoch: this.host.ownerEpoch,
          },
          active.controller.signal,
        ),
      );
      active.prepared = prepared;
      const launch = await this.prepareLaunch(active, prepared);
      if (!launch) {
        cleanup = this.noActivity();
        outcome = this.emptyOutcome(
          await this.stoppedReason(ref),
          "Stopped before backend launch",
          active.attemptId,
        );
      } else {
        const backend = this.options.backends[active.worker.backend];
        if (!backend)
          throw new DomainError("unsupported", `Backend ${active.worker.backend} is unavailable`);
        await this.checkDispatchOwner();
        if (active.controller.signal.aborted)
          throw new PreparationFailure("Cancelled before backend launch", {
            cleanup: this.noActivity(),
            prepared: active.prepared,
            artifacts: active.prepared.artifacts,
          });
        active.launchInvoked = true;
        active.handle = await backend.start(
          launch,
          (event, source) => this.observe(active, event, source),
          active.controller.signal,
        );
        const completed = active.handle.done.then(
          (value) => {
            const parsed = backendOutcomeSchema.safeParse(value);
            return parsed.success
              ? { kind: "outcome" as const, outcome: parsed.data }
              : { kind: "error" as const, error: parsed.error };
          },
          (cause: unknown) => ({ kind: "error" as const, error: cause }),
        );
        await this.host.recordAll((state) => {
          const transitions: Transition[] = [
            {
              kind: "effect_observed",
              effectId: `${active.attemptId}/launch`,
              status: "completed",
            },
          ];
          if (state.assignments[assignmentKey(ref)].execution.phase !== "stopping")
            transitions.push({ kind: "assignment_state", ref, execution: { phase: "running" } });
          for (const message of launch.initialMessages) {
            if (state.inbox[message.id].state !== "consumed")
              transitions.push(inputState(active, message, "transport_queued"));
          }
          return transitions;
        });
        if (active.controller.signal.aborted)
          this.track(this.stop(active, "cancelled").then(() => undefined));
        else this.deliverInputs(active);
        const completion = await Promise.race([
          completed,
          active.stopped.then((receipt) =>
            receipt ? { kind: "stopped" as const, receipt } : { kind: "detached" as const },
          ),
        ]);
        if (active.departing || completion.kind === "detached") return;
        active.finishing = true;
        if (completion.kind === "error") throw completion.error;
        if (completion.kind === "outcome") outcome = completion.outcome;
        else {
          cleanup = completion.receipt.cleanup;
          checkpoint = completion.receipt.checkpoint;
          outcome =
            completion.receipt.outcome ??
            this.emptyOutcome(
              await this.stoppedReason(ref),
              "Stopped before a final backend outcome was retained",
              active.attemptId,
              false,
            );
        }
        if (outcome.session) checkpoint = outcome.session;
      }
    } catch (cause) {
      const error = errorMessage(cause);
      const reason = await this.stoppedReason(ref);
      if (cause instanceof PreparationFailure || cause instanceof BackendStartFailure) {
        cleanup = cleanupReceiptSchema.parse(cause.cleanup);
        if (cause instanceof PreparationFailure) {
          active.prepared = cause.prepared;
          const prepared = active.prepared;
          if (prepared && !this.host.read((state) => state.attempts[active.attemptId].prepared))
            await this.host.record((state) => {
              if (state.attempts[active.attemptId].prepared) return;
              return { kind: "workspace_prepared", attemptId: active.attemptId, prepared };
            });
        }
        outcome = {
          ...this.emptyOutcome(
            reason,
            error,
            active.attemptId,
            cleanup.status === "stopped" && !active.launchInvoked,
          ),
          artifacts: cause.artifacts,
        };
      } else {
        const knownStopped = Boolean(active.prepared && !active.launchInvoked);
        outcome = this.emptyOutcome(reason, error, active.attemptId, knownStopped);
        if (!active.handle)
          cleanup = knownStopped
            ? this.noActivity()
            : this.unknownCleanup(
                [],
                `Preparation or backend launch did not prove cleanup: ${error}`,
              );
      }
      // Resolve only outstanding intents. Each attempt keeps its effect and
      // input order when several cancelled launches reach the writer together.
      await this.host.recordAll((state) => {
        const transitions: Transition[] = [];
        for (const stage of ["prepare", "launch"] as const) {
          const effectId = `${active.attemptId}/${stage}`;
          const effect = state.effects[effectId];
          if (effect?.status === "intent")
            transitions.push({
              kind: "effect_observed",
              effectId,
              status: cleanup?.status === "stopped" ? "failed" : "uncertain",
              detail: error,
            });
        }
        for (const message of assignmentInputs(state, assignmentKey(ref))) {
          if (message.state === "dispatch_intent")
            transitions.push(inputState(active, message, "uncertain"));
        }
        return transitions;
      });
    }
    if (!outcome) throw new Error("Execution finished without an outcome observation");
    await this.finalize(active, { outcome, cleanup, checkpoint });
  }

  private stoppedReason(ref: AssignmentRef): Promise<"cancelled" | "failed"> {
    // Cancellation is permanent for this assignment. Otherwise wait for
    // commands already queued before deciding whether this was a failure.
    if (this.host.read((state) => Object.hasOwn(state.cancelled, assignmentKey(ref))))
      return Promise.resolve("cancelled");
    return this.host.transaction(async (transaction) =>
      Object.hasOwn(transaction.state().cancelled, assignmentKey(ref)) ? "cancelled" : "failed",
    );
  }

  private async finalize(
    active: ActiveAssignment,
    completion: {
      outcome: BackendOutcome;
      cleanup?: CleanupReceipt;
      checkpoint?: SessionCheckpoint;
      retained?: AttemptState;
    },
  ): Promise<void> {
    const { ref } = active.assignment;
    const { outcome, retained } = completion;
    let { cleanup, checkpoint } = completion;
    let capture = retained?.capture;
    const finalizationErrors: string[] = [];
    if (!retained?.outcome) {
      const artifact = await this.host.artifacts.put(Buffer.from(canonicalJson(outcome)));
      await this.record({
        kind: "attempt_outcome",
        attemptId: active.attemptId,
        outcome,
        artifact,
      });
    }
    if (checkpoint) {
      const saved = checkpoint;
      await this.host.record((state) => {
        const previous = state.sessions[active.worker.id];
        if (previous && digestValue(previous) === digestValue(saved)) return;
        return { kind: "session_checkpoint", worker: active.worker.id, checkpoint: saved };
      });
    }
    if (!checkpoint && active.handle && !cleanup) {
      const effectId = `${active.attemptId}/checkpoint`;
      await this.recordEffectIntent(active, "checkpoint");
      try {
        checkpoint = sessionCheckpointSchema.parse(await active.handle.checkpoint());
        await this.record({ kind: "session_checkpoint", worker: active.worker.id, checkpoint });
        await this.recordEffectObservation(effectId, "completed");
      } catch (cause) {
        const message = `Session checkpoint failed: ${errorMessage(cause)}`;
        finalizationErrors.push(message);
        await this.recordEffectObservation(effectId, "failed", message);
      }
    }
    await this.host.record((state) => {
      const { phase } = state.assignments[assignmentKey(ref)].execution;
      if (phase !== "ended" && phase !== "finalizing")
        return { kind: "assignment_state", ref, execution: { phase: "finalizing" } };
    });
    if (!cleanup) {
      const stopped = active.handle
        ? await this.stop(active, active.controller.signal.aborted ? "cancelled" : outcome.reason)
        : { cleanup: this.noActivity(active.ownerEpoch) };
      cleanup = stopped.cleanup;
      if (!checkpoint && stopped.checkpoint) {
        checkpoint = stopped.checkpoint;
        await this.record({ kind: "session_checkpoint", worker: active.worker.id, checkpoint });
      }
    }
    const receipt = cleanup;
    await this.host.recordAll((current) => {
      if (current.attempts[active.attemptId].cleanup?.status === "stopped") return [];
      return [{ kind: "cleanup_observed", attemptId: active.attemptId, receipt }];
    });
    // Only retained intents from older hosts require a checkout capture.
    const captureRequested = this.host.read((state) =>
      Object.hasOwn(state.effects, `${active.attemptId}/capture`),
    );
    if (captureRequested && cleanup.status === "stopped" && active.prepared && !capture) {
      await this.recordEffectIntent(active, "capture");
      try {
        await this.host.assertOwner();
        if (!this.options.workspace.capture)
          throw new Error("The workspace adapter cannot recover a legacy capture intent");
        // Cancellation must retain the final partial workspace too. Capture gets a
        // fresh signal because the model's cancellation has already been confirmed.
        capture = workspaceCaptureSchema.parse(
          await this.options.workspace.capture(
            {
              prepared: active.prepared,
              ref,
              cleanup,
              reason: outcome.reason,
              artifacts: this.host.artifacts,
            },
            new AbortController().signal,
          ),
        );
        await this.record({ kind: "workspace_captured", attemptId: active.attemptId, capture });
        await this.recordEffectObservation(`${active.attemptId}/capture`, "completed");
      } catch (cause) {
        const message = `Workspace capture failed: ${errorMessage(cause)}`;
        finalizationErrors.push(message);
        await this.recordEffectObservation(`${active.attemptId}/capture`, "failed", message);
      }
    }
    finalizationErrors.push(...(capture?.errors ?? []));
    await this.finish(active, {
      outcome,
      cleanup,
      checkpoint,
      capture,
      finalizationErrors,
    });
    if (cleanup.status === "stopped" && active.prepared) {
      await this.host.assertOwner();
      await this.options.workspace.release({
        ref,
        prepared: active.prepared,
        cleanup,
        artifacts: this.host.artifacts,
      });
    }
  }

  private async recordEffectIntent(
    active: ActiveAssignment,
    kind: "checkpoint" | "capture" | "cleanup",
  ): Promise<void> {
    await this.host.record((state) => {
      const id = `${active.attemptId}/${kind}`;
      if (!Object.hasOwn(state.effects, id))
        return {
          kind: "effect_intent",
          effect: { id, ref: active.assignment.ref, kind },
        };
    });
  }

  private async recordEffectObservation(
    effectId: string,
    status: "completed" | "failed" | "uncertain",
    detail?: string,
  ): Promise<void> {
    await this.host.record((state) => {
      const effect = state.effects[effectId];
      if (effect && (effect.status === "intent" || effect.status === "uncertain"))
        return {
          kind: "effect_observed",
          effectId,
          status,
          ...(detail ? { detail } : {}),
        };
    });
  }

  private async finish(
    active: ActiveAssignment,
    completion: {
      outcome: BackendOutcome;
      cleanup: CleanupReceipt;
      checkpoint?: SessionCheckpoint;
      capture?: WorkspaceCapture;
      finalizationErrors: string[];
    },
  ): Promise<void> {
    const ref = active.assignment.ref;
    // A recovery may prove cleanup after an interrupted result was already delivered.
    // Preserve that immutable result and its stable completion notification.
    const key = assignmentKey(ref);
    if (this.host.read((state) => Object.hasOwn(state.results, key))) return;
    const failedFinalization = this.host
      .read((state) => assignmentEffects(state, key))
      .filter(
        (entry) =>
          (entry.effect.kind === "checkpoint" || entry.effect.kind === "capture") &&
          entry.status === "failed",
      )
      .map((entry) => entry.detail ?? `${entry.effect.kind} failed`);
    const finalizationErrors = [
      ...new Set([...completion.finalizationErrors, ...failedFinalization]),
    ];
    // Attempts and usage are sealed by the outcome and cleanup. Cancellation
    // can still arrive while publishing the result. It only changes once.
    for (;;) {
      const cancelled = this.host.read((state) => Object.hasOwn(state.cancelled, key));
      const reason =
        completion.cleanup.status === "unconfirmed"
          ? "interrupted"
          : cancelled
            ? "cancelled"
            : failedFinalization.length
              ? "failed"
              : completion.outcome.reason;
      const result: AssignmentResult = {
        ref,
        summary: completion.outcome.summary,
        ...(finalizationErrors.length ? { finalizationErrors } : {}),
        execution: {
          phase: "ended",
          reason,
          cleanup: completion.cleanup.status === "stopped" ? "confirmed" : "unconfirmed",
          ...(completion.outcome.outputTruncated ? { outputTruncated: true } : {}),
        },
        artifacts: uniqueArtifacts([
          ...(active.prepared?.artifacts ?? []),
          ...completion.outcome.artifacts,
          ...(completion.capture?.artifacts ?? []),
          ...completion.cleanup.evidence,
          ...(completion.capture?.snapshot ? [completion.capture.snapshot] : []),
        ]),
        usage: this.host.read((state) => assignmentUsage(state, ref)),
        ...(completion.outcome.report ? { report: completion.outcome.report } : {}),
        ...(completion.outcome.reportingError
          ? { reportingError: completion.outcome.reportingError }
          : {}),
        ...(completion.outcome.transcript ? { transcript: completion.outcome.transcript } : {}),
        ...(completion.checkpoint ? { session: completion.checkpoint.artifact } : {}),
        ...(completion.capture?.snapshot ? { snapshot: completion.capture.snapshot } : {}),
        ...(active.prepared?.worktree ? { worktree: active.prepared.worktree } : {}),
      };
      const settlement = await this.publishResult(result);
      await this.host.recordAll((current) => {
        if (
          Object.hasOwn(current.cancelled, key) !== cancelled ||
          Object.hasOwn(current.results, key)
        )
          return [];
        return [settlement];
      });
      if (this.host.read((state) => Object.hasOwn(state.results, key))) return;
    }
  }

  private async publishResult(result: AssignmentResult): Promise<Transition> {
    const { ref } = result;
    const resultArtifact = await this.host.artifacts.put(Buffer.from(canonicalJson(result)));
    return {
      kind: "settled",
      result,
      resultArtifact,
      notificationId: `${ref.run}/${ref.worker}/${ref.assignment}/completed`,
    };
  }

  private pendingInputs(active: ActiveAssignment, state: CoreState): InboxMessage[] {
    const target = assignmentKey(active.assignment.ref);
    return assignmentInputs(state, target).filter(
      (message) => message.state === "recorded" && !active.sending.has(message.id),
    );
  }

  private deliverInputs(active: ActiveAssignment | undefined): void {
    if (this.closing || !active?.handle || active.stop || active.controller.signal.aborted) return;
    // One sender per worker. Later arrivals wake it without overtaking an
    // earlier batch or holding the runtime queue during backend I/O.
    if (active.delivery) {
      active.delivery.pending = true;
      return;
    }
    // A new handle usually has only its launch inputs. Skip the writer
    // turn in that case. Every later accepted input wakes delivery again.
    if (this.host.read((state) => this.pendingInputs(active, state).length > 0))
      this.track(this.drainInputs(active, active.handle));
  }

  private async drainInputs(active: ActiveAssignment, handle: BackendHandle): Promise<void> {
    const delivery = { pending: true };
    active.delivery = delivery;
    try {
      while (delivery.pending) {
        const messages = await this.host.transaction(async (transaction) => {
          delivery.pending = false;
          if (active.stop || active.controller.signal.aborted) return [];
          const pending = this.pendingInputs(active, transaction.state());
          if (!pending.length) return [];
          await transaction.commitAll(
            pending.map((message) => inputState(active, message, "dispatch_intent")),
          );
          for (const message of pending) active.sending.add(message.id);
          return immutable(pending);
        });
        await this.sendInputs(active, handle, messages);
      }
    } finally {
      active.delivery = undefined;
    }
  }

  private async sendInputs(
    active: ActiveAssignment,
    handle: BackendHandle,
    messages: readonly InboxMessage[],
  ): Promise<void> {
    const queued: InboxMessage[] = [];
    for (const [index, message] of messages.entries()) {
      let state: TransportReceipt["status"] | "uncertain" | "stopped" = "uncertain";
      try {
        await this.host.assertOwner();
        if (active.stop || active.controller.signal.aborted) state = "stopped";
        else state = transportReceiptSchema.parse(await handle.input(message)).status;
      } catch (error) {
        this.host.diagnostic(`Input ${message.id} transport is uncertain: ${errorMessage(error)}`);
      }

      // Only synchronous local enqueues can share a receipt write. Still
      // check ownership, cancellation and each acknowledgment in order.
      if (state === "transport_queued" && handle.queuesInputsSynchronously && messages.length > 1) {
        queued.push(message);
        if (queued.length < 32 && index + 1 < messages.length) continue;
      }
      if (queued.length) {
        await this.host.recordAll((current) =>
          queued
            .filter((item) => current.inbox[item.id].state !== "consumed")
            .map((item) => inputState(active, item, "transport_queued")),
        );
        queued.length = 0;
        if (state === "transport_queued") continue;
      }
      if (state === "stopped") {
        // These intents committed, but no transport call was made.
        await this.undelivered(active, messages.slice(index));
        return;
      }
      if (state === "undelivered") {
        await this.undelivered(active, [message]);
        continue;
      }
      await this.host.transaction(async (transaction) => {
        if (transaction.state().inbox[message.id].state !== "consumed")
          await transaction.commit(inputState(active, message, state));
      });
    }
  }

  private async undelivered(
    active: ActiveAssignment,
    messages: readonly InboxMessage[],
  ): Promise<void> {
    const receipt = await this.host.artifacts.put(
      Buffer.from(canonicalJson({ status: "undelivered" })),
    );
    await this.host.recordAll(() =>
      messages.map((message) => ({
        kind: "inbox_not_delivered",
        messageId: message.id,
        attemptId: `${active.attemptId}/input/${message.id}`,
        receipt,
      })),
    );
    for (const message of messages) active.sending.delete(message.id);
  }

  private async observe(
    active: ActiveAssignment,
    input: BackendObservation,
    sourceInput?: ObservationSource,
  ): Promise<void> {
    const observation = backendObservationSchema.parse(input);
    const source = sourceInput ? backendObservationSourceSchema.parse(sourceInput) : undefined;
    if (observation.kind === "activity" || observation.kind === "progress") {
      this.host.activity(active.assignment.ref, observation);
      return;
    }
    if (active.recovered && !source)
      throw new DomainError(
        "invalid_input",
        "Recovered backend observations require stable source identities",
      );
    const identity = source
      ? {
          requestId: `backend/${JSON.stringify([active.attemptId, source.sourceId, source.ordinal])}`,
          payloadDigest: digestValue({ source, observation }),
        }
      : undefined;
    await this.host.record((state) => {
      switch (observation.kind) {
        case "enrolled":
          if (
            observation.identity.ownerEpoch !== active.ownerEpoch ||
            observation.identity.kind !== active.worker.backend
          )
            throw new DomainError(
              "capability_denied",
              "Backend enrollment does not match this attempt",
            );
          return {
            kind: "backend_enrolled",
            attemptId: active.attemptId,
            identity: observation.identity,
            evidence: observation.evidence,
          };
        case "input_consumed": {
          const message = Object.hasOwn(state.inbox, observation.messageId)
            ? state.inbox[observation.messageId]
            : undefined;
          if (!message || assignmentKey(message.target) !== assignmentKey(active.assignment.ref))
            throw new DomainError(
              "capability_denied",
              "Backend consumption references another assignment",
            );
          if (message.state === "consumed" && !source) return;
          return {
            kind: "inbox_state",
            messageId: message.id,
            state: "consumed",
            attemptId: `${active.attemptId}/input/${message.id}`,
            checkpoint: observation.checkpoint,
          };
        }
        case "model":
          if (observation.attemptId !== active.attemptId)
            throw new DomainError(
              "capability_denied",
              "Model observation belongs to another attempt",
            );
          return {
            kind: "model_observed",
            attemptId: active.attemptId,
            model: observation.model,
          };
        case "usage":
          if (observation.attemptId !== active.attemptId)
            throw new DomainError("capability_denied", "Usage belongs to another attempt");
          return {
            kind: "usage_observed",
            attemptId: active.attemptId,
            observation: observation.observation,
          };
        case "response":
          if (observation.attemptId !== active.attemptId)
            throw new DomainError("capability_denied", "Response belongs to another attempt");
          return {
            kind: "response_observed",
            attemptId: active.attemptId,
            responseId: observation.responseId,
            status: observation.status,
          };
        case "context":
          if (observation.attemptId !== active.attemptId)
            throw new DomainError(
              "capability_denied",
              "Context observation belongs to another attempt",
            );
          return {
            kind: "context_observed",
            attemptId: active.attemptId,
            context: observation.context,
          };
      }
    }, identity);
  }

  private stop(active: ActiveAssignment, reason: string): Promise<StopReceipt> {
    if (active.stop) return active.stop;
    const handle = active.handle;
    if (!handle)
      return Promise.resolve({ cleanup: this.unknownCleanup([], "Backend handle is unavailable") });
    active.stop = (async () => {
      let intentCommitted = false;
      try {
        await this.host.recordAll((state) => {
          const transitions: Transition[] = [];
          const assignment = state.assignments[assignmentKey(active.assignment.ref)];
          // Cancellation can arrive while finalization waits for the cleanup
          // intent. Keep that phase so confirmed cleanup can still settle.
          if (
            active.controller.signal.aborted &&
            assignment.execution.phase !== "ended" &&
            assignment.execution.phase !== "finalizing" &&
            assignment.execution.phase !== "stopping"
          )
            transitions.push({
              kind: "assignment_state",
              ref: active.assignment.ref,
              execution: { phase: "stopping" },
            });
          const id = `${active.attemptId}/cleanup`;
          if (!Object.hasOwn(state.effects, id))
            transitions.push({
              kind: "effect_intent",
              effect: { id, ref: active.assignment.ref, kind: "cleanup" },
            });
          return transitions;
        });
        intentCommitted = true;
      } catch (error) {
        this.host.diagnostic(`Cleanup intent could not be committed: ${errorMessage(error)}`);
      }
      let receipt: StopReceipt;
      try {
        const stopped = await handle.stop(reason);
        const cleanup = cleanupReceiptSchema.parse(stopped.cleanup);
        if (
          cleanup.ownerEpoch !== active.ownerEpoch ||
          !cleanup.identities.includes(handle.identity.id)
        )
          receipt = {
            cleanup: this.unknownCleanup(
              [handle.identity.id],
              "Cleanup receipt does not cover the owned backend identity",
              active.ownerEpoch,
            ),
          };
        else
          receipt = {
            cleanup,
            ...(stopped.outcome ? { outcome: backendOutcomeSchema.parse(stopped.outcome) } : {}),
            ...(stopped.checkpoint
              ? { checkpoint: sessionCheckpointSchema.parse(stopped.checkpoint) }
              : {}),
          };
      } catch (error) {
        receipt = {
          cleanup: this.unknownCleanup(
            [handle.identity.id],
            errorMessage(error),
            active.ownerEpoch,
          ),
        };
      }
      if (intentCommitted) {
        try {
          await this.recordEffectObservation(
            `${active.attemptId}/cleanup`,
            receipt.cleanup.status === "stopped" ? "completed" : "uncertain",
            receipt.cleanup.status === "unconfirmed"
              ? receipt.cleanup.reasons.join("; ")
              : undefined,
          );
        } catch (error) {
          this.host.diagnostic(
            `Cleanup observation could not be committed: ${errorMessage(error)}`,
          );
        }
      }
      active.resolveStopped(receipt);
      return receipt;
    })();
    return active.stop;
  }

  private noActivity(ownerEpoch = this.host.ownerEpoch): CleanupReceipt {
    return { status: "stopped", ownerEpoch, identities: [], evidence: [] };
  }

  private unknownCleanup(
    identities: string[],
    reason: string,
    ownerEpoch = this.host.ownerEpoch,
  ): CleanupReceipt {
    return {
      status: "unconfirmed",
      ownerEpoch,
      identities,
      reasons: [reason],
      evidence: [],
    };
  }

  private emptyOutcome(
    reason: BackendOutcome["reason"],
    summary: string,
    attemptId: string,
    knownZero = true,
  ): BackendOutcome {
    return {
      reason,
      summary,
      artifacts: [],
      usage: {
        expectedAttempts: [attemptId],
        observations: knownZero
          ? [
              {
                attempt: attemptId,
                source: `${attemptId}/known-zero`,
                kind: "attempt_total",
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
              },
            ]
          : [],
        complete: knownZero,
        ...(knownZero
          ? {}
          : { reason: "Backend accounting is unavailable after interrupted execution" }),
      },
    };
  }

  leavePlan(): LeavePlan | undefined {
    if (this.closing || this.halted) return;
    return this.host.read((state) => {
      const plan: LeavePlan = {
        ownerEpoch: this.host.ownerEpoch,
        keep: [],
        stop: [],
        queued: queuedCount(state),
      };
      for (const { ref, execution } of occupiedAssignments(state)) {
        const active = this.active.get(assignmentKey(ref));
        if (
          execution.phase !== "running" ||
          !active?.handle ||
          active.stop ||
          active.delivery ||
          active.controller.signal.aborted ||
          active.finishing ||
          state.attempts[active.attemptId]?.outcome
        )
          return;
        const backend = this.options.backends[active.worker.backend];
        const canLeave =
          active.worker.lifetime === "surviving" &&
          backend?.capabilities.surviving &&
          backend.reattach &&
          active.handle.detach;
        (canLeave ? plan.keep : plan.stop).push(ref);
      }
      return plan.keep.length ? immutable(plan) : undefined;
    });
  }

  async close(reason: string, leave?: LeavePlan): Promise<boolean> {
    this.closing = true;
    const kept = new Set(leave?.keep.map(assignmentKey));
    // Mark every departure before yielding. An outcome racing detach stays
    // in the supervisor's outbox for the next controller.
    for (const key of kept) {
      const active = this.active.get(key);
      if (!active?.handle?.detach) throw new DomainError("conflict", "Departure plan changed");
      active.departing = true;
      active.resolveStopped();
      this.track(active.handle.detach());
    }
    for (const active of this.active.values()) {
      if (active.departing) continue;
      active.controller.abort(new Error(reason));
      if (active.handle) this.track(this.stop(active, reason).then(() => undefined));
    }
    while (this.tasks.size) await Promise.all(this.tasks);
    return this.host.transaction(async (transaction) => {
      const state = transaction.state();
      return (
        !this.halted && occupiedAssignments(state).every(({ ref }) => kept.has(assignmentKey(ref)))
      );
    });
  }
}

function inputState(
  active: ActiveAssignment,
  message: InboxMessage,
  state: "dispatch_intent" | "transport_queued" | "transport_handled" | "uncertain",
): Transition {
  return {
    kind: "inbox_state",
    messageId: message.id,
    state,
    attemptId: `${active.attemptId}/input/${message.id}`,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function uniqueArtifacts(artifacts: ArtifactRef[]): ArtifactRef[] {
  return [
    ...new Map(
      artifacts.map((artifact) => [`${artifact.digest}/${artifact.size}`, artifact]),
    ).values(),
  ];
}
