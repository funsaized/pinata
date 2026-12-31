import { SerialQueue } from "../storage/serial-queue.ts";
import type { LaunchInfo } from "../contracts/runtime.ts";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { ZodError } from "zod";
import type { BackendObservation, SessionCheckpoint } from "../contracts/backend.ts";
import {
  assignmentKey,
  DomainError,
  type ArtifactRef,
  type AssignmentRef,
  type CallerAuthority,
  type CommandError,
  type ModelRef,
} from "../contracts/common.ts";
import {
  commandEnvelopeSchema,
  type CommandEnvelope,
  type RuntimeCommand,
  type FrozenWorker,
  type WorkerRequest,
} from "../contracts/commands.ts";
import { canonicalJson, digestValue } from "../contracts/digest.ts";
import {
  configSchema,
  modelLayersSchema,
  type Config,
  type ConfigLayer,
  type ModelLayers,
} from "../contracts/config.ts";
import {
  transitionArtifacts,
  notificationAcknowledgmentRequestSchema,
  type NotificationAcknowledgmentReceipt,
  type CommandReceipt,
  type AssignmentResult,
  type CoreState,
  type Effect,
  type Transition,
} from "../contracts/lifecycle.ts";
import {
  runtimeQuerySchema,
  recoveryRequestSchema,
  type RecoveryReceipt,
  queryResultSchema,
  subscriptionSchema,
  waitRequestSchema,
  type QueryResult,
  type AssignmentProgress,
  type RuntimeEvent,
  type LeavePlan,
  type ShutdownReceipt,
  type ShutdownRequest,
  type WaitRequest,
  type WaitResult,
} from "../contracts/runtime.ts";
import { exportSchemas } from "../contracts/schemas.ts";
import type { Manifest } from "../contracts/storage.ts";
import type { DefinitionSummary } from "../contracts/definition.ts";
import { messageTarget, prepareCommand, resolveCommand } from "../core/accept.ts";
import { prepareControl } from "../core/control.ts";
import {
  validateInSteps,
  isLargeAcceptance,
  StateSnapshots,
  validatedTransition,
} from "../core/snapshot.ts";
import {
  assignmentsForWorkers,
  nestedWorkerIds,
  outstandingAssignments,
  snapshotProjection,
} from "../core/indexes.ts";
import { initialState, ProjectionWriter } from "../core/state.ts";
import { artifactReader } from "../storage/artifact-reader.ts";
import { DurableStore, type AppendRequest } from "../storage/index.ts";
import { StorageError, type FaultHook } from "../storage/io.ts";
import { artifactWriter } from "../storage/file-batches.ts";
import { finishReplay } from "../storage/replay.ts";
import { RuntimeApplications, type RuntimeApplicationPort } from "./application.ts";
import { ChangeQueries } from "./changes.ts";
import { ChildBindings } from "./delegation.ts";
import {
  blockingDecisionScope,
  decisionInScope,
  isOpenDecision,
  messageReceipt,
  MessageQueries,
  validateMessage,
} from "../core/messages.ts";
import {
  workerMessageRequestSchema,
  type MessagePort,
  type WorkerMessage,
} from "../contracts/messages.ts";
import type { ChildPort } from "../contracts/delegation.ts";
import { checkChildCaller, checkChildCommand } from "../core/delegation.ts";
import { freezeOwned, immutable } from "./immutable.ts";
import { ConversationQueries, savedConversation } from "./queries.ts";
import {
  ExecutionCoordinator,
  type ExecutionOptions,
  type ExecutionTransaction,
  type ExecutionHost,
} from "./execution.ts";
import {
  CompletionDelivery,
  type NotificationDelivery,
  type NotificationPort,
} from "./delivery.ts";

export type { ExecutionOptions } from "./execution.ts";
export type { RuntimeApplicationPort } from "./application.ts";
export type {
  CompletionNotice,
  NotificationNotice,
  NotificationDelivery,
  NotificationPort,
} from "./delivery.ts";

export type WorkerResolver = (
  requests: readonly WorkerRequest[],
  caller: CallerAuthority,
  artifacts: { putArtifact(bytes: Uint8Array): Promise<ArtifactRef> },
  context?: {
    config?: Config;
    modelLayers?: ModelLayers;
    parentModel?: ModelRef;
    parentCheckpoint?: SessionCheckpoint;
  },
) => Promise<FrozenWorker[]>;

export type EffectObservation = {
  status: "completed" | "failed" | "uncertain";
  detail?: string;
};

// An inert port records effect observations without launching a worker. Execution
// adapters use the backend and workspace contracts instead.
export type InertEffectPort = {
  dispatch(effect: Effect): Promise<EffectObservation>;
};

export type RuntimeDiagnostic = { kind: "subscriber_failed" | "execution_failed"; message: string };
export type { QueryResult } from "../contracts/runtime.ts";

type Subscriber = {
  listener?: {
    owner: Set<Subscriber>;
    consume: (event: RuntimeEvent) => void | Promise<void>;
  };
};

// An immediate scheduled during a timer can run in the same turn.
// Cross a poll phase without holding input for a fixed timer.
async function pollInput(): Promise<void> {
  await setImmediate();
  await setImmediate();
}

// Disposers can outlive both the view and the run. Retain only the empty
// subscriber after removal, even when a callback fails during replay.
function unsubscribe(subscriber: Subscriber): void {
  subscriber.listener?.owner.delete(subscriber);
  subscriber.listener = undefined;
}

type ConfigResolution = Config | { config: Config; modelLayers: ModelLayers };

export type RuntimeOptions = {
  recovery?: boolean;
  directory: string;
  manifest?: Manifest;
  fault?: FaultHook;
  resolveWorkers?: WorkerResolver;
  resolveConfig?: (config?: ConfigLayer) => ConfigResolution | Promise<ConfigResolution>;
  launchInfo?: (caller: CallerAuthority, config?: Config) => LaunchInfo;
  discoverDefinitions?: () => Promise<DefinitionSummary[]>;
  effectPort?: InertEffectPort;
  execution?: ExecutionOptions;
  application?: RuntimeApplicationPort;
  notifications?: NotificationPort;
  onDiagnostic?: (diagnostic: RuntimeDiagnostic) => void;
};

// A rejected delivery still reports its failure after close. A pending
// promise needs the diagnostic sink, never the runtime or its history.
function diagnosticSink(failures: RuntimeDiagnostic[], observe: RuntimeOptions["onDiagnostic"]) {
  function remember(diagnostic: RuntimeDiagnostic): void {
    failures.push(diagnostic);
    if (failures.length > 100) failures.shift();
  }
  return (diagnostic: RuntimeDiagnostic): void => {
    remember(diagnostic);
    try {
      observe?.(immutable(diagnostic));
    } catch (cause) {
      remember({
        kind: "subscriber_failed",
        message: `Diagnostic observer failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }
  };
}

function subscriberFailed(
  subscriber: Subscriber,
  report: (diagnostic: RuntimeDiagnostic) => void,
  error: unknown,
): void {
  unsubscribe(subscriber);
  report({
    kind: "subscriber_failed",
    message: error instanceof Error ? error.message : String(error),
  });
}

function requestFor(
  transition: Transition,
  identity?: { requestId: string; payloadDigest: string },
): AppendRequest {
  return {
    requestId: identity?.requestId ?? randomUUID(),
    payloadDigest: identity?.payloadDigest ?? digestValue(transition),
    transition,
  };
}

type Plan = (state: ReturnType<typeof initialState>) => readonly AppendRequest[];
type WriteGroup = { plans: Plan[]; result: Promise<Map<number, unknown>> };
type PendingInput = { request: CommandEnvelope; caller: CallerAuthority };
type InputGroup = {
  cancelling: boolean;
  inputs: PendingInput[];
  units: number;
  result?: Promise<CommandReceipt[] | undefined>;
};

// Live stops need their own turn. A queued target can start or gain
// descendants while it waits, so check again at the head of the writer.
function queuedStopTarget(
  state: CoreState,
  command: RuntimeCommand,
  caller: CallerAuthority,
): string | undefined {
  if (command.kind !== "cancel" || command.scope !== "assignment" || caller.kind !== "coordinator")
    return;
  const { worker, assignment, descendants } = command;
  if (!worker || !assignment || (descendants && nestedWorkerIds(state).length)) return;
  const key = assignmentKey({ run: state.run, worker, assignment });
  return state.assignments[key]?.execution.phase === "queued" ? worker : undefined;
}

// Share the sync with one explicit steer following queued stops. Seal
// there so later stops can't delay delivery. A send may need a follow-up.
function acceptsInput(group: InputGroup, input: PendingInput): boolean {
  const { kind } = input.request.command;
  if (!group.cancelling) return kind !== "cancel";
  if (kind === "cancel") return group.inputs.length < 8;
  return kind === "steer" && input.caller.kind === "coordinator";
}

function canSplit(error: unknown): boolean {
  return (
    error instanceof DomainError ||
    error instanceof ZodError ||
    (error instanceof StorageError && error.code === "conflict")
  );
}

export class Runtime {
  private readonly store: DurableStore;
  private readonly options: RuntimeOptions;
  private state: ReturnType<typeof initialState>;
  private publicState?: ReturnType<typeof initialState>;
  // Default waits can share one complete answer at this revision. An
  // idle host should not have to keep the target and result lists alive.
  private settledWait?: WeakRef<WaitResult>;
  private readonly snapshots: StateSnapshots;
  private readonly messages = new MessageQueries();
  private writer?: ProjectionWriter;
  private readonly queue = new SerialQueue();
  private collecting?: WriteGroup;
  private pendingInputs?: InputGroup;
  private closing = false;
  private checkpointAttemptRevision = 0;
  private checkpointPending?: Promise<void>;
  private readonly subscribers = new Set<Subscriber>();
  private readonly progress = new Map<string, AssignmentProgress>();
  private readonly failures: RuntimeDiagnostic[] = [];
  private readonly diagnostic: (diagnostic: RuntimeDiagnostic) => void;
  private readonly execution?: ExecutionCoordinator;
  private readonly applications?: RuntimeApplications;
  private readonly delivery?: CompletionDelivery;
  private readonly children: ChildBindings;
  private readonly conversations: ConversationQueries;
  private readonly changes: ChangeQueries;
  private shutdown?: Promise<ShutdownReceipt> | { receipt: ShutdownReceipt } | { failure: unknown };
  private readonly decisionWaiters = new Set<() => void>();
  private readonly waitCancellations = new Set<() => void>();

  private constructor(
    store: DurableStore,
    options: RuntimeOptions,
    { state, checkpointRevision }: ReturnType<DurableStore["restore"]>,
  ) {
    this.store = store;
    this.options = options;
    this.diagnostic = diagnosticSink(this.failures, options.onDiagnostic);
    this.children = new ChildBindings(this, (select) =>
      this.serialize(async () => select(this.state)),
    );
    this.checkpointAttemptRevision = checkpointRevision;
    this.state = state;
    this.snapshots = new StateSnapshots(state);
    const transaction = <T>(
      operation: (transaction: ExecutionTransaction) => Promise<T>,
    ): Promise<T> =>
      this.serialize(() =>
        operation({
          state: () => this.state,
          commitAll: (transitions) =>
            this.commitBatch(transitions.map((transition) => requestFor(transition))),
          commit: (transition, identity) => this.commit(requestFor(transition, identity)),
        }),
      );
    const recordAll: ExecutionHost["recordAll"] = (plan) =>
      this.record((state) => plan(state).map((transition) => requestFor(transition)));
    const read: ExecutionHost["read"] = (select) => select(this.state);
    const artifacts = {
      put: (bytes: Uint8Array) => store.putArtifact(bytes),
      read: (artifact: ArtifactRef) => store.readArtifact(artifact),
    };
    // Pages can use the store's file verifier directly, including for a
    // byte range. Keep the bounded preview reads on the ordinary port.
    const files = { read: artifactReader(store.directory) };
    this.conversations = new ConversationQueries(files, artifacts);
    this.changes = new ChangeQueries(store.directory);
    if (options.application)
      this.applications = new RuntimeApplications(
        {
          ownerEpoch: store.owner.epoch,
          artifacts,
          transaction,
          assertOwner: () => store.assertOwner(),
        },
        options.application,
      );
    if (options.notifications)
      this.delivery = new CompletionDelivery(
        { transaction, recordAll, read, artifacts, assertOwner: () => store.assertOwner() },
        options.notifications,
        this.state.outbox,
      );
    if (options.execution) {
      this.execution = new ExecutionCoordinator(
        {
          directory: store.directory,
          ownerEpoch: store.owner.epoch,
          artifacts: { put: artifacts.put, read: files.read },
          record: (plan, identity) =>
            this.record((state) => {
              const transition = plan(state);
              return transition ? [requestFor(transition, identity)] : [];
            }),
          recordAll,
          read,
          transaction,
          assertOwner: () => store.assertOwner(),
          activity: (ref, observation) => this.publishActivity(ref, observation),
          diagnostic: (message) => this.diagnostic({ kind: "execution_failed", message }),
        },
        options.execution,
      );
    }
  }

  static async open(options: RuntimeOptions): Promise<Runtime> {
    const store = await DurableStore.open(options);
    try {
      const runtime = new Runtime(store, options, await store.resume());
      if (options.recovery) runtime.execution?.holdDispatch();
      runtime.execution?.wake();
      return runtime;
    } catch (error) {
      await store.close();
      throw error;
    }
  }

  private snapshot(): ReturnType<typeof initialState> {
    return (this.publicState ??= snapshotProjection(this.state, this.snapshots));
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    // Any intervening transaction seals the preceding group. A later writer
    // must never cross a command, query, cancellation or shutdown.
    this.collecting = undefined;
    this.pendingInputs = undefined;
    return this.queue.run(operation);
  }

  async execute(input: unknown, caller: CallerAuthority): Promise<CommandReceipt> {
    const parsed = commandEnvelopeSchema.safeParse(input);
    if (!parsed.success) {
      const requestId = requestIdentity(input);
      const issue = parsed.error.issues[0];
      return immutable({
        status: "rejected",
        requestId,
        revision: this.state.revision,
        error: {
          code: "invalid_input",
          message: issue?.message ?? "Invalid command envelope",
          ...(issue?.path.length ? { field: issue.path.join(".") } : {}),
        },
      });
    }
    const request = parsed.data;
    if (this.closing)
      return this.rejection(
        request.requestId,
        new DomainError("conflict", "Runtime is closing; reopen it before issuing commands"),
      );
    let parentCheckpoint: SessionCheckpoint | undefined;
    if (caller.kind === "worker") {
      try {
        this.authorize(caller, true);
        checkChildCommand(this.state, caller, request);
        if (
          request.command.kind === "add" &&
          !Object.hasOwn(this.state.receipts, request.requestId) &&
          caller.grants.inheritContext &&
          caller.parentAssignment
        )
          parentCheckpoint = await this.parentCheckpoint(caller.parentAssignment, caller);
      } catch (error) {
        return this.rejection(request.requestId, error);
      }
    }
    if (
      request.command.kind === "apply" ||
      request.command.kind === "rollback" ||
      request.command.kind === "reconcile"
    ) {
      try {
        this.authorize(caller, true);
        if (!this.applications)
          throw new DomainError("unsupported", "No application port is configured");
        return await this.applications.execute({ ...request, command: request.command }, caller);
      } catch (error) {
        return this.rejection(request.requestId, error);
      }
    }
    const execute = async () => {
      try {
        if (this.closing) throw new DomainError("conflict", "Runtime is closing");
        this.authorize(caller, true);
        await this.store.assertOwner();
        const payloadDigest = digestValue(request);
        const previous = Object.hasOwn(this.state.receipts, request.requestId)
          ? this.state.receipts[request.requestId]
          : undefined;
        if (previous) {
          if (previous.payloadDigest !== payloadDigest)
            throw new DomainError(
              "conflict",
              "Request ID already has a different accepted payload",
              "requestId",
            );
          return this.snapshots.receipt(previous);
        }
        const prepared = await this.prepare(request, caller, parentCheckpoint);
        // Keep the serialized turn, but let timers and input run between
        // preparing, validating and projecting a large team.
        if (isLargeAcceptance(prepared)) await pollInput();
        await this.commit({
          requestId: request.requestId,
          payloadDigest,
          transition: prepared,
        });
        return this.snapshots.receipt(this.state.receipts[request.requestId]);
      } catch (error) {
        return this.rejection(request.requestId, error);
      }
    };
    const { command, requestId } = request;
    const target = queuedStopTarget(this.state, command, caller);
    if (target)
      return this.enqueueInput(
        { request, caller },
        target.length + requestId.length + caller.id.length,
        execute,
      );
    if (command.kind !== "send" && command.kind !== "steer") {
      const response = this.serialize(execute);
      if (
        command.kind === "cancel" &&
        command.scope === "run" &&
        caller.kind === "coordinator" &&
        caller.run === this.state.run &&
        !Object.hasOwn(this.state.receipts, requestId)
      )
        this.execution?.deferDispatch(this.queue.pending);
      return response;
    }
    const units =
      command.text.length +
      (command.messageId ?? requestId).length +
      requestId.length +
      caller.id.length;
    return this.enqueueInput({ request, caller }, units, execute);
  }

  private enqueueInput(
    input: PendingInput,
    units: number,
    execute: () => Promise<CommandReceipt>,
  ): Promise<CommandReceipt> {
    const cancelling = input.request.command.kind === "cancel";
    let group = this.pendingInputs;
    if (!group || !acceptsInput(group, input) || group.units + units > 256 * 1024) {
      const tail: InputGroup = { inputs: [], units: 0, cancelling };
      // Let the first message reach its worker alone. The tail can share
      // the next sync. A queued stop has no worker waiting for delivery.
      if (!cancelling) {
        const first = this.serialize(() => {
          if (this.pendingInputs === tail) this.pendingInputs = undefined;
          return execute();
        });
        this.pendingInputs = tail;
        return first;
      }
      group = tail;
    }
    const index = group.inputs.push(input) - 1;
    group.units += units;
    const pending = this.serialize(async () => {
      if (this.pendingInputs === group) this.pendingInputs = undefined;
      if (group.inputs.length === 1) return execute();
      const receipts = await (group.result ??= this.tryInputs(group.inputs));
      // Keep individual turns for retries, conflicts and follow-ups. An
      // earlier reply must never wait for a later conversation restore.
      return receipts ? receipts[index] : execute();
    });
    if (group.cancelling ? cancelling : group.inputs.length < 16) this.pendingInputs = group;
    return pending;
  }

  private async tryInputs(inputs: readonly PendingInput[]): Promise<CommandReceipt[] | undefined> {
    if (this.closing) return;
    const before = this.state;
    try {
      const plans: Plan[] = [];
      for (const { request, caller } of inputs) {
        this.authorize(caller, true);
        if (Object.hasOwn(before.receipts, request.requestId)) return;
        const command = resolveCommand(before, request);
        if (command.kind !== "steer" && !queuedStopTarget(before, command, caller)) return;
        await this.execution?.validateCommand(command, before);
        plans.push((state) => {
          // Check identity, grants and expected revision on each staged state.
          const transition =
            command.kind === "cancel"
              ? prepareControl(state, request, caller)
              : prepareCommand(state, request, caller);
          return [requestFor(transition, transition)];
        });
      }
      const checks = await Promise.allSettled(inputs.map(() => this.store.assertOwner()));
      for (const check of checks) if (check.status === "rejected") throw check.reason;
      await this.commitBatch(plans);
      return inputs.map(({ request }) =>
        this.snapshots.receipt(this.state.receipts[request.requestId]),
      );
    } catch (error) {
      if (this.state === before && canSplit(error)) return;
      return inputs.map(({ request }) => this.rejection(request.requestId, error));
    }
  }

  private async prepare(
    request: CommandEnvelope,
    caller: CallerAuthority,
    parentCheckpoint?: SessionCheckpoint,
  ) {
    const command = resolveCommand(this.state, request);
    await this.execution?.validateCommand(command, this.state);
    if (command.kind === "cancel" || command.kind === "background" || command.kind === "capacity")
      return prepareControl(this.state, request, caller);
    if (command.kind !== "create" && command.kind !== "add")
      return prepareCommand(this.state, request, caller);
    const resolveWorkers = this.options.resolveWorkers;
    if (!resolveWorkers)
      throw new DomainError(
        "unsupported",
        "No worker definition resolver is configured",
        "command.workers",
      );
    let resolvedConfig: Config | undefined;
    let modelLayers: ModelLayers | undefined;
    if (command.kind === "create") {
      const resolved = this.options.resolveConfig
        ? await this.options.resolveConfig(command.config)
        : command.config;
      if (resolved && "config" in resolved) {
        resolvedConfig = configSchema.parse(resolved.config);
        modelLayers = modelLayersSchema.parse(resolved.modelLayers);
      } else if (resolved) resolvedConfig = configSchema.parse(resolved);
    } else if (this.state.config) {
      const bytes = await this.store.readArtifact(this.state.config);
      resolvedConfig = configSchema.parse(JSON.parse(Buffer.from(bytes).toString("utf8")));
      modelLayers = this.state.modelLayers;
    }
    const parent =
      caller.kind === "worker" && caller.parentAssignment
        ? this.state.workers[caller.parentAssignment.worker]
        : undefined;
    const workers = await resolveWorkers(
      immutable(command.workers),
      immutable(caller),
      artifactWriter((bytes) => this.store.putArtifact(bytes)),
      immutable({
        config: resolvedConfig,
        modelLayers,
        parentModel: parent?.model,
        ...(parentCheckpoint ? { parentCheckpoint } : {}),
      }),
    );
    if (parent && caller.parentAssignment) {
      for (const worker of workers) {
        worker.parentAssignment = structuredClone(caller.parentAssignment);
        worker.depth = parent.depth + 1;
      }
    }
    this.execution?.validateWorkers(workers);
    const config =
      command.kind === "create" && resolvedConfig
        ? await this.store.putArtifact(Buffer.from(canonicalJson(resolvedConfig)))
        : undefined;
    return prepareCommand(this.state, request, caller, {
      workers,
      config,
      resolvedConfig,
      modelLayers,
    });
  }

  async focusWorkspace(
    ref: AssignmentRef,
    caller: CallerAuthority,
    signal: AbortSignal,
  ): Promise<boolean> {
    this.authorize(caller, true);
    if (caller.kind !== "coordinator" || ref.run !== caller.run)
      throw new DomainError(
        "capability_denied",
        "Workspace navigation requires the owning coordinator",
      );
    return this.execution?.focusWorkspace(ref, signal) ?? false;
  }

  bindChild(parentAssignment: AssignmentRef): ChildPort {
    return this.children.bind(parentAssignment);
  }

  bindMessages(sender: AssignmentRef): MessagePort {
    const from = immutable(sender);
    return {
      send: async (input, signal) => {
        signal?.throwIfAborted();
        const request = workerMessageRequestSchema.parse(input);
        const id = `worker-message:${digestValue([from, request.messageId])}`;
        const requestDigest = digestValue(request);
        const receipt = await this.serialize(async () => {
          signal?.throwIfAborted();
          if (this.closing) throw new DomainError("conflict", "Runtime is closing");
          await this.store.assertOwner();
          const previous = this.state.messages[id];
          if (previous) {
            if (previous.requestDigest !== requestDigest)
              throw new DomainError(
                "conflict",
                "Message ID already has different content",
                "messageId",
              );
            return immutable(messageReceipt(previous));
          }
          const message: WorkerMessage = {
            id,
            from,
            to: messageTarget(this.state, from, request.to),
            text: request.text,
            ...(request.decision ? { decision: request.decision } : {}),
            requestDigest,
            revision: this.state.revision + 1,
          };
          validateMessage(this.state, message);
          if (message.decision === "continue" && this.options.execution) {
            const backend = this.state.workers[from.worker].backend;
            if (!this.options.execution.backends[backend]?.capabilities.steer)
              throw new DomainError(
                "unsupported",
                `Backend ${backend} cannot receive answers while working; use decision: wait`,
              );
          }
          if (message.to !== "coordinator" && this.options.execution) {
            const target = this.state.assignments[assignmentKey(message.to)];
            const worker = this.state.workers[message.to.worker];
            const backend = this.options.execution.backends[worker.backend];
            if (target.execution.phase !== "queued" && !backend?.capabilities.steer)
              throw new DomainError(
                "unsupported",
                `Backend ${worker.backend} cannot receive live messages`,
              );
          }
          await this.commit({
            requestId: id,
            payloadDigest: requestDigest,
            transition: { kind: "message_sent", message },
          });
          return immutable(messageReceipt(message));
        });
        if (request.decision !== "wait") return receipt;
        // Release the transaction before waiting so the coordinator can commit its answer.
        return { ...receipt, answer: await this.waitForDecisionAnswer(id, signal) };
      },
    };
  }

  private waitForDecisionAnswer(id: string, signal?: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      const check = (): void => {
        const request = this.state.messages[id];
        if (signal?.aborted || this.closing)
          reject(signal?.reason ?? new DomainError("conflict", "Decision wait interrupted"));
        else if (request.answer) resolve(request.answer.text);
        else if (!isOpenDecision(this.state, request))
          reject(new DomainError("conflict", "Decision requester is no longer active"));
        else return;
        this.decisionWaiters.delete(check);
        signal?.removeEventListener("abort", check);
      };
      this.decisionWaiters.add(check);
      signal?.addEventListener("abort", check, { once: true });
      check();
    });
  }

  async parentCheckpoint(
    ref: AssignmentRef,
    caller: CallerAuthority,
  ): Promise<SessionCheckpoint | undefined> {
    await this.serialize(async () => {
      this.authorize(caller, false);
      if (
        caller.kind === "worker" &&
        (!caller.parentAssignment || assignmentKey(caller.parentAssignment) !== assignmentKey(ref))
      )
        throw new DomainError(
          "capability_denied",
          "A worker can snapshot only its bound parent assignment",
        );
      if (ref.run !== this.state.run || !Object.hasOwn(this.state.assignments, assignmentKey(ref)))
        throw new DomainError("invalid_input", "Unknown parent assignment");
    });
    return this.execution?.checkpoint(ref);
  }

  private authorize(caller: CallerAuthority, mutation: boolean): void {
    if (caller.run !== this.store.manifest.run)
      throw new DomainError("capability_denied", "Caller authority does not cover this run");
    if (caller.kind === "worker") checkChildCaller(this.state, caller);
    if (mutation && caller.kind === "viewer")
      throw new DomainError(
        "capability_denied",
        "Only a coordinator can mutate the acceptance runtime",
      );
  }

  private rejection(requestId: string, error: unknown): CommandReceipt {
    let detail: CommandError;
    if (error instanceof DomainError) detail = error.toJSON();
    else if (error instanceof StorageError) detail = { code: error.code, message: error.message };
    else throw error;
    return immutable({
      status: "rejected",
      requestId,
      revision: this.state.revision,
      error: detail,
    });
  }

  private async record(plan: Plan): Promise<void> {
    // Drain only observations already waiting when this turn starts. No timer
    // delays a lone observation. Bound the work ahead of urgent controls.
    if (!this.collecting) {
      const plans: Plan[] = [];
      const result = this.serialize(() => {
        if (this.collecting?.plans === plans) this.collecting = undefined;
        return this.flush(plans);
      });
      this.collecting = { plans, result };
    }
    const { plans, result } = this.collecting;
    const index = plans.push(plan) - 1;
    if (plans.length >= 32) this.collecting = undefined;
    const errors = await result;
    if (errors.has(index)) throw errors.get(index);
  }

  private async flush(plans: Plan[]): Promise<Map<number, unknown>> {
    const errors = new Map<number, unknown>();
    const before = this.state;
    try {
      await this.commitBatch(plans);
    } catch (error) {
      // Invalid evidence from one backend must not reject independent work.
      // Only validation and pre-write conflicts are safe to split. Uncertain
      // writes and ownership failures always fail the group together.
      if (plans.length === 1 || this.state !== before || !canSplit(error)) throw error;
      for (const [index, plan] of plans.entries()) {
        try {
          await this.commitBatch([plan]);
        } catch (cause) {
          errors.set(index, cause);
        }
      }
    }
    return errors;
  }

  private async commit(input: AppendRequest): Promise<void> {
    await this.commitBatch([input]);
  }

  private async commitBatch(inputs: readonly (AppendRequest | Plan)[]): Promise<void> {
    // Reuse the draft only after publishing every revision in order. A
    // failed plan or write leaves the next group starting from committed state.
    const writer = this.writer ?? new ProjectionWriter(this.state, this.snapshots);
    this.writer = undefined;
    const staged = new Map<
      string,
      {
        input: {
          requestId: string;
          payloadDigest: string;
          transition: Transition;
          artifacts: ArtifactRef[];
        };
        publish: () => ReturnType<typeof initialState>;
      }
    >();
    for (const operation of inputs) {
      const requests = typeof operation === "function" ? operation(writer.current) : [operation];
      for (const input of requests) {
        const large = isLargeAcceptance(input.transition);
        const transition = large
          ? await finishReplay(validateInSteps(input.transition), 1)
          : validatedTransition(input.transition);
        if (large) await pollInput();
        const pending = staged.get(input.requestId);
        const previous = pending
          ? {
              payloadDigest: pending.input.payloadDigest,
              transitionDigest: digestValue(pending.input.transition),
            }
          : this.store.requestIdentity(input.requestId);
        if (previous) {
          if (
            previous.payloadDigest !== input.payloadDigest ||
            previous.transitionDigest !== digestValue(transition)
          )
            throw new DomainError(
              "conflict",
              "A committed source identity was reused with different content",
            );
          continue;
        }
        const publish = writer.stage(transition);
        const artifacts = [
          ...new Map(
            [...(input.artifacts ?? []), ...transitionArtifacts(transition)].map((artifact) => [
              `${artifact.digest}/${artifact.size}`,
              artifact,
            ]),
          ).values(),
        ];
        staged.set(input.requestId, {
          input: { ...input, transition, artifacts },
          publish,
        });
      }
    }
    if (!staged.size) {
      await this.store.assertOwner();
      this.writer = writer;
      return;
    }
    // Stage only deterministic transitions. No state, receipt, subscriber event
    // or execution effect becomes visible until the complete sync barrier passes.
    const entries = [...staged.values()];
    const frames = await this.store.appendBatch(
      entries.map((entry) => entry.input),
      { shareTransitions: true },
    );
    for (const [index, entry] of entries.entries()) {
      this.state = entry.publish();
      this.publicState = undefined;
      this.settledWait = undefined;
      const transition = entry.input.transition;
      if (transition.kind === "settled") this.progress.delete(assignmentKey(transition.result.ref));
      this.messages.committed(this.state, transition);
      this.delivery?.committed(transition, this.state.outbox);
      if (this.subscribers.size) this.publish(this.event(frames[index].record.revision));
      if (
        (transition.kind === "accepted" && transition.decisions) ||
        transition.kind === "control_accepted" ||
        transition.kind === "assignment_state" ||
        transition.kind === "settled"
      )
        for (const check of this.decisionWaiters) check();
      this.execution?.committed(transition, this.state);
    }
    this.writer = writer;
    // The journal is durable. Queue the rebuildable checkpoint before
    // returning so no later writer can pass it. Reads and exact retries
    // need only the committed projection.
    if (this.state.revision - this.checkpointAttemptRevision >= 256) {
      const checkpoint = this.checkpoint().finally(() => {
        if (this.checkpointPending === checkpoint) this.checkpointPending = undefined;
      });
      this.checkpointPending = checkpoint;
    }
  }

  private async checkpoint(force = false): Promise<void> {
    const once = force && !this.checkpointAttemptRevision;
    this.checkpointAttemptRevision = this.state.revision;
    try {
      if (force && (await this.store.confirmCheckpoint(this.state.revision))) return;
      // A small run closing before its first periodic checkpoint has no
      // later use for cached rows. Larger receipts need a sliced write.
      if (once && this.state.nextSequence <= 32) await this.store.checkpoint(this.state);
      else if (this.snapshots.current(this.state))
        await this.store.checkpoint(this.state, this.snapshots);
      else await this.store.checkpoint(this.snapshot());
    } catch (error) {
      this.diagnostic({
        kind: "execution_failed",
        message: `Checkpoint projection was not saved; the journal remains authoritative: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async query(input: unknown, caller: CallerAuthority): Promise<QueryResult> {
    const request = runtimeQuerySchema.parse(input);
    if (request.kind === "wait")
      return { kind: "wait", wait: await this.wait(request.wait, caller) };
    if (request.kind === "config") {
      const artifact = await this.serialize(async () => {
        this.authorize(caller, false);
        return this.state.config;
      });
      return immutable({
        kind: "config",
        config: artifact
          ? configSchema.parse(
              JSON.parse(Buffer.from(await this.store.readArtifact(artifact)).toString("utf8")),
            )
          : null,
      });
    }
    if (request.kind === "changes") {
      const snapshot = await this.serialize(async () => {
        this.authorize(caller, false);
        if (
          request.ref.run !== this.state.run ||
          !Object.hasOwn(this.state.assignments, assignmentKey(request.ref))
        )
          throw new DomainError("invalid_input", "Unknown changes assignment", "ref");
        return this.state.results[assignmentKey(request.ref)]?.result.snapshot;
      });
      return this.changes.query(request.ref, snapshot, "frozen");
    }
    if (request.kind === "conversation" || request.kind === "conversation_preview") {
      const saved = await this.serialize(async () => {
        this.authorize(caller, false);
        return savedConversation(this.state, request.ref);
      });
      if (request.kind === "conversation" && (request.cursor || saved))
        return this.conversations.query(request, saved, "frozen");
      if (request.kind === "conversation_preview" && saved)
        return immutable(await this.conversations.preview(request.ref, saved));
      // Backend checkpointing may flush observations through the runtime queue.
      // Keep that wait outside serialization so queries cannot deadlock control.
      const checkpoint =
        request.kind === "conversation_preview"
          ? await this.execution?.previewCheckpoint(request.ref)
          : await this.execution?.checkpoint(request.ref, this.conversations.verificationOwner);
      const snapshot = checkpoint
        ? request.kind === "conversation_preview" && checkpoint.transcript
          ? { source: "assignment" as const, artifact: checkpoint.transcript }
          : { source: "checkpoint" as const, artifact: checkpoint.artifact }
        : await this.serialize(async () => savedConversation(this.state, request.ref));
      if (request.kind === "conversation_preview")
        return immutable(await this.conversations.preview(request.ref, snapshot));
      return this.conversations.query(request, snapshot, "frozen");
    }
    return this.serialize(async () => {
      this.authorize(caller, false);
      switch (request.kind) {
        case "status": {
          const steps = this.snapshots.prepareRecovered(this.state);
          if (steps) await finishReplay(steps);
          const recovery = this.execution?.blockers();
          return Object.freeze({
            kind: "status",
            ...(recovery?.length ? { recovery: freezeOwned(recovery) } : {}),
            state: this.snapshot(),
            ...(this.execution?.dispatchHeld ? { dispatchHeld: true } : {}),
          });
        }
        case "messages":
          return immutable(this.messages.query(this.state, request));
        case "application":
          return immutable({
            kind: "application",
            operation: Object.hasOwn(this.state.applications, request.operationId)
              ? this.state.applications[request.operationId]
              : null,
          });
        case "receipt": {
          const stored = Object.hasOwn(this.state.receipts, request.requestId)
            ? this.state.receipts[request.requestId]
            : undefined;
          return Object.freeze({
            kind: "receipt",
            receipt: stored ? this.snapshots.receipt(stored) : null,
          });
        }
        case "result": {
          const stored = this.state.results[assignmentKey(request.ref)];
          if (!stored) return Object.freeze({ kind: "result", result: null });
          const { result, artifact } = this.snapshots.result(stored);
          return Object.freeze({ kind: "result", result, artifact });
        }
        case "events": {
          const cursor = this.state.revision;
          const events: RuntimeEvent[] = [];
          for (let revision = request.since + 1; revision <= cursor; revision++)
            events.push(this.event(revision));
          Object.freeze(events);
          return Object.freeze({ kind: "events", events, cursor });
        }
        case "schemas": {
          const schemas = exportSchemas(request.name);
          return immutable(
            queryResultSchema.parse({
              kind: "schemas",
              schemas,
            }),
          );
        }
        case "definitions": {
          const config = this.state.config
            ? configSchema.parse(
                JSON.parse(
                  Buffer.from(await this.store.readArtifact(this.state.config)).toString("utf8"),
                ),
              )
            : undefined;
          const launch = this.options.launchInfo?.(caller, config);
          const parent =
            caller.kind === "worker" && caller.parentAssignment
              ? this.state.workers[caller.parentAssignment.worker]
              : undefined;
          return immutable(
            queryResultSchema.parse({
              kind: "definitions",
              definitions: (await this.options.discoverDefinitions?.()) ?? [],
              ...(launch
                ? { launch: parent ? { ...launch, parentModel: parent.model } : launch }
                : {}),
            }),
          );
        }
        default:
          throw new DomainError("unsupported", "Unsupported runtime query");
      }
    });
  }

  private waitTargets(request: WaitRequest) {
    const { run, workers, assignments, latest } = this.state;
    for (const worker of request.workers ?? []) {
      if (!Object.hasOwn(workers, worker))
        throw new DomainError("invalid_input", `Unknown worker: ${worker}`, "workers");
    }
    let selected = request.targets;
    if (!selected) {
      if (request.next) {
        const outstanding = request.workers
          ? assignmentsForWorkers(this.state, new Set(request.workers), "outstanding")
          : outstandingAssignments(this.state);
        selected = outstanding.map((assignment) => assignment.ref);
      } else {
        selected = (request.workers ?? Object.keys(workers)).map((worker) => ({
          run,
          worker,
          assignment: latest[worker],
        }));
      }
    }
    // Existing results follow the requested order. The subscription
    // appends later completions in the order the writer publishes them.
    const targets: AssignmentRef[] = [];
    const targetKeys = new Set<string>();
    const results = new Map<string, AssignmentResult>();
    for (const ref of selected) {
      const key = assignmentKey(ref);
      if (ref.run !== run || !Object.hasOwn(assignments, key))
        throw new DomainError(
          "dependency_missing",
          `Unknown wait target: ${ref.run}/${ref.worker}/${ref.assignment}`,
          "targets",
        );
      if (targetKeys.has(key) || (request.next && assignments[key].execution.phase === "ended"))
        continue;
      targetKeys.add(key);
      targets.push(Object.freeze({ ...ref }));
      const stored = this.state.results[key];
      if (stored) results.set(key, this.snapshots.result(stored).result);
    }
    Object.freeze(targets);
    return { targets, targetKeys, results };
  }

  async wait(input: unknown, caller: CallerAuthority, signal?: AbortSignal): Promise<WaitResult> {
    const request = waitRequestSchema.parse(input);
    const captured = await this.serialize(async () => {
      this.authorize(caller, false);
      if (request.includeDecisions && caller.kind === "worker")
        throw new DomainError(
          "capability_denied",
          "Coordinator decision requests are outside the child wait scope",
        );
      const cursor = this.state.revision;
      const isDefault =
        !request.next && !request.workers && !request.targets && !request.includeDecisions;
      const previous = isDefault ? this.settledWait?.deref() : undefined;
      if (previous?.cursor === cursor && !signal?.aborted && !this.closing)
        return { completion: Promise.resolve(previous) };
      const { targets, targetKeys, results } = this.waitTargets(request);
      const questions = (messages: WorkerMessage[]) => {
        let blockers: Set<string> | undefined;
        return messages.flatMap((message) => {
          const { id, from, text, decision } = message;
          if (!decision || (decision !== "wait" && request.includeDecisions !== true)) return [];
          if (!isOpenDecision(this.state, message)) return [];
          const scope =
            decision === "wait"
              ? (blockers ??= blockingDecisionScope(this.state, targetKeys))
              : targetKeys;
          return decisionInScope(this.state, from, scope)
            ? [{ decisionId: id, from, question: text, decision }]
            : [];
        });
      };
      const response = (
        status: WaitResult["status"],
        revision = cursor,
        decisions?: WaitResult["decisions"],
      ): WaitResult => {
        // Completed results are immutable rows from the snapshot or a
        // committed event. Only the order and decision list belong to this wait.
        const ordered = [...results.values()];
        Object.freeze(ordered);
        const progress: AssignmentProgress[] = [];
        if (status === "aborted") {
          for (const key of targetKeys) {
            const update = this.progress.get(key);
            if (update && !results.has(key)) progress.push(update);
          }
        }
        return Object.freeze({
          status,
          targets,
          results: ordered,
          ...(progress.length ? { progress: immutable(progress) } : {}),
          cursor: revision,
          ...(decisions ? { decisions: immutable(decisions) } : {}),
        });
      };
      if (signal?.aborted || this.closing)
        return { completion: Promise.resolve(response("aborted")) };
      if (request.includeDecisions) {
        const decisions = questions(Object.values(this.state.messages));
        if (decisions.length)
          return { completion: Promise.resolve(response("decision_requested", cursor, decisions)) };
      }
      if (!targets.length) return { completion: Promise.resolve(response("nothing_pending")) };
      if (!request.next && targets.length === results.size) {
        const reply = response("settled");
        if (isDefault) this.settledWait = new WeakRef(reply);
        return { completion: Promise.resolve(reply) };
      }
      let complete = (_value: WaitResult): void => {};
      const completion = new Promise<WaitResult>((resolve) => {
        complete = resolve;
      });
      let unsubscribe = (): void => {};
      const cancel = (): void => finish("aborted", this.state.revision);
      const finish = (
        status: WaitResult["status"],
        revision: number,
        decisions?: WaitResult["decisions"],
      ): void => {
        unsubscribe();
        signal?.removeEventListener("abort", cancel);
        this.waitCancellations.delete(cancel);
        complete(response(status, revision, decisions));
      };
      unsubscribe = this.subscribe({ since: cursor }, caller, (event) => {
        if (event.kind !== "committed") return;
        if (
          request.includeDecisions &&
          event.transition.kind === "message_sent" &&
          event.transition.message.decision
        ) {
          const decisions = questions([event.transition.message]);
          if (decisions.length) finish("decision_requested", event.revision, decisions);
          return;
        }
        if (event.transition.kind !== "settled") return;
        const result = event.transition.result;
        const key = assignmentKey(result.ref);
        if (!targetKeys.has(key)) return;
        results.set(key, result);
        if (request.next || results.size === targets.length) finish("settled", event.revision);
      });
      this.waitCancellations.add(cancel);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      return { completion };
    });
    return captured.completion;
  }

  subscribe(
    input: unknown,
    caller: CallerAuthority,
    consume: (event: RuntimeEvent) => void | Promise<void>,
  ): () => void {
    this.authorize(caller, false);
    const request = subscriptionSchema.parse(input);
    if (this.closing) throw new DomainError("conflict", "Runtime is closing");
    if (request.since !== undefined && request.since > this.state.revision)
      throw new DomainError("conflict", "Subscription cursor is ahead of this run");
    const subscriber: Subscriber = { listener: { owner: this.subscribers, consume } };
    this.subscribers.add(subscriber);
    // Registration, cursor capture and replay are synchronous: a commit cannot
    // slip between choosing the history and installing its live listener.
    if (request.since === undefined) {
      this.deliver(
        subscriber,
        Object.freeze({
          schemaVersion: 1,
          kind: "snapshot",
          id: `${this.store.manifest.run}/snapshot/${this.store.owner.epoch}/${this.state.revision}`,
          ownerEpoch: this.store.owner.epoch,
          revision: this.state.revision,
          snapshot: this.snapshot(),
          ...(this.progress.size ? { progress: immutable([...this.progress.values()]) } : {}),
        }),
      );
    } else {
      // A subscriber can join from another subscriber's callback. A durable
      // group may still have later revisions awaiting publication.
      const through = this.state.revision;
      for (let revision = request.since + 1; revision <= through; revision++) {
        if (!subscriber.listener) break;
        this.deliver(subscriber, this.event(revision));
      }
      for (const progress of this.progress.values())
        this.deliver(
          subscriber,
          immutable({
            ...progress,
            schemaVersion: 1,
            ownerEpoch: this.store.owner.epoch,
            revision: this.state.revision,
          }),
        );
    }
    return unsubscribe.bind(undefined, subscriber);
  }

  private event(revision: number): RuntimeEvent {
    const { digest, transition } = this.store.committedTransition(revision);
    return Object.freeze({
      schemaVersion: 1,
      kind: "committed",
      id: `${this.store.manifest.run}/transaction/${revision}/${digest}`,
      revision,
      ownerEpoch: this.store.owner.epoch,
      transition,
    });
  }

  private publish(event: RuntimeEvent): void {
    // A hook may subscribe during delivery. Its replay already includes this event.
    const recipients = [...this.subscribers];
    for (const subscriber of recipients) this.deliver(subscriber, event);
  }

  private deliver(subscriber: Subscriber, event: RuntimeEvent): void {
    const consume = subscriber.listener?.consume;
    if (!consume) return;
    try {
      const delivery = consume(event);
      if (delivery instanceof Promise)
        void delivery.catch(subscriberFailed.bind(undefined, subscriber, this.diagnostic));
    } catch (error) {
      subscriberFailed(subscriber, this.diagnostic, error);
    }
  }

  private publishActivity(
    ref: AssignmentRef,
    observation: Extract<BackendObservation, { kind: "activity" | "progress" }>,
  ): void {
    const event: RuntimeEvent = {
      schemaVersion: 1,
      ...observation,
      ownerEpoch: this.store.owner.epoch,
      revision: this.state.revision,
      ref,
    };
    if (observation.kind === "progress") {
      const key = assignmentKey(ref);
      if (
        this.state.assignments[key]?.execution.phase === "ended" ||
        (this.progress.get(key)?.ordinal ?? -1) >= observation.ordinal
      )
        return;
      this.progress.set(key, { ...observation, ref });
    }
    // Execution parsed the observation into private data and the assignment
    // is already immutable. Share one frozen event across all subscribers.
    if (this.subscribers.size) this.publish(freezeOwned(event));
  }

  recoveryBlocker(ref: AssignmentRef): RecoveryReceipt | undefined {
    return this.execution?.recoveryBlocker(ref);
  }

  dispatchHeld(): boolean {
    return this.execution?.dispatchHeld ?? false;
  }

  diagnostics(): readonly RuntimeDiagnostic[] {
    return immutable(this.failures);
  }

  async recover(input: unknown, caller: CallerAuthority): Promise<RecoveryReceipt[]> {
    this.authorize(caller, true);
    if (this.closing) throw new DomainError("conflict", "Runtime is closing");
    const request = recoveryRequestSchema.parse(input);
    if (!this.execution) throw new DomainError("unsupported", "No execution backend is configured");
    await this.store.assertOwner();
    if (caller.kind !== "coordinator")
      throw new DomainError("capability_denied", "Recovery requires coordinator control");
    if (request.resumeQueued && request.targets)
      throw new DomainError("invalid_input", "Resume the entire queue without targets");
    const receipts = await this.execution.recover(request.targets);
    if (request.resumeQueued) {
      await this.serialize(async () => {
        if (this.closing) throw new DomainError("conflict", "Runtime is closing");
        await this.store.assertOwner();
        this.execution?.resumeDispatch();
      });
    }
    return receipts;
  }

  async deliverNotifications(
    caller: CallerAuthority,
    options: { notificationId?: string } = {},
  ): Promise<NotificationDelivery[]> {
    this.authorize(caller, true);
    if (!this.delivery)
      throw new DomainError("unsupported", "No parent notification transport is attached");
    return this.delivery.deliver(options.notificationId);
  }

  async acknowledgeNotification(
    input: unknown,
    caller: CallerAuthority,
  ): Promise<NotificationAcknowledgmentReceipt> {
    const request = notificationAcknowledgmentRequestSchema.parse(input);
    return this.serialize(async () => {
      this.authorize(caller, true);
      if (this.closing) throw new DomainError("conflict", "Runtime is closing");
      await this.store.assertOwner();
      const notice = Object.hasOwn(this.state.outbox, request.id)
        ? this.state.outbox[request.id]
        : undefined;
      if (!notice || assignmentKey(notice.ref) !== assignmentKey(request.ref))
        throw new DomainError(
          "invalid_input",
          "Notification does not match the exact assignment",
          "ref",
        );
      if (notice.acknowledgment) {
        if (notice.acknowledgment.recipient !== request.recipient)
          throw new DomainError(
            "conflict",
            "Another recipient already acknowledged this notification",
          );
        return immutable({
          id: request.id,
          ref: notice.ref,
          acknowledgment: notice.acknowledgment,
        });
      }
      const transition: Transition = {
        kind: "notification_acknowledged",
        notificationId: request.id,
        ref: request.ref,
        recipient: request.recipient,
      };
      const acknowledgment = {
        recipient: request.recipient,
        revision: this.state.revision + 1,
        deliveryState: notice.state,
      };
      await this.commit({
        requestId: `notification-ack:${digestValue(request)}`,
        payloadDigest: digestValue(transition),
        transition,
      });
      return immutable({ id: request.id, ref: notice.ref, acknowledgment });
    });
  }

  async recordNotificationConsumption(
    id: string,
    checkpoint: ArtifactRef,
    caller: CallerAuthority,
  ): Promise<void> {
    this.authorize(caller, true);
    if (!this.delivery)
      throw new DomainError("unsupported", "No parent notification transport is attached");
    await this.delivery.consumed(id, checkpoint);
  }

  async dispatch(ref: AssignmentRef, caller: CallerAuthority): Promise<EffectObservation> {
    if (this.closing) throw new DomainError("conflict", "Runtime is closing");
    return this.serialize(async () => {
      this.authorize(caller, true);
      await this.store.assertOwner();
      const assignment = this.state.assignments[assignmentKey(ref)];
      if (!assignment) throw new DomainError("dependency_missing", "Assignment does not exist");
      const effectId = `${assignmentKey(ref)}:prepare`;
      const previous = this.state.effects[effectId];
      if (previous) {
        if (previous.status === "intent")
          return {
            status: "uncertain",
            detail:
              "An earlier dispatch intent has no confirmed observation; explicit reconciliation is required",
          };
        return immutable({
          status: previous.status,
          ...(previous.detail ? { detail: previous.detail } : {}),
        });
      }
      const port = this.options.effectPort;
      if (!port) throw new DomainError("unsupported", "No inert effect dispatcher is configured");
      const effect: Effect = { id: effectId, ref, kind: "prepare" };
      const intent: Transition = { kind: "effect_intent", effect };
      await this.commit({
        requestId: randomUUID(),
        payloadDigest: digestValue(intent),
        transition: intent,
      });
      let observation: EffectObservation;
      try {
        await this.store.assertOwner();
        observation = await port.dispatch(immutable(effect));
      } catch (error) {
        observation = {
          status: "uncertain",
          detail:
            error instanceof Error
              ? error.message
              : "Effect dispatch did not return a confirmed observation",
        };
      }
      const transition: Transition = { kind: "effect_observed", effectId, ...observation };
      await this.commit({
        requestId: randomUUID(),
        payloadDigest: digestValue(transition),
        transition,
      });
      return immutable(observation);
    });
  }

  get isClosing(): boolean {
    return this.closing;
  }

  leavePlan(): LeavePlan | undefined {
    if (!this.closing) return this.execution?.leavePlan();
  }

  async leaveRunning(plan: LeavePlan, caller: CallerAuthority): Promise<ShutdownReceipt> {
    const { closing } = await this.serialize(async () => {
      this.authorize(caller, true);
      if (caller.kind !== "coordinator")
        throw new DomainError("capability_denied", "Only a coordinator can leave workers running");
      await this.store.assertOwner();
      const current = this.leavePlan();
      if (!current || digestValue(current) !== digestValue(plan))
        throw new DomainError("conflict", "Fleet changed. Review which workers can stay running.");
      // Begin teardown inside the reservation queue, drain it outside.
      return { closing: this.shutdownHost({ reason: "Leave running" }, current) };
    });
    return closing;
  }

  close(request: ShutdownRequest = { reason: "Runtime closed" }): Promise<ShutdownReceipt> {
    return this.shutdownHost(request);
  }

  private async shutdownHost(
    request: ShutdownRequest,
    leave?: LeavePlan,
  ): Promise<ShutdownReceipt> {
    if (this.shutdown) {
      if ("failure" in this.shutdown) throw this.shutdown.failure;
      return "receipt" in this.shutdown ? this.shutdown.receipt : this.shutdown;
    }
    this.closing = true;
    this.shutdown = (async (): Promise<ShutdownReceipt> => {
      const stopping = this.execution?.close(request.reason, leave);
      for (const check of this.decisionWaiters) check();
      const confirmed = (await stopping) ?? true;
      const applicationConfirmed = (await this.applications?.close()) ?? true;
      await this.delivery?.close();
      return this.serialize(async () => {
        for (const cancel of this.waitCancellations) cancel();
        for (const subscriber of this.subscribers) unsubscribe(subscriber);
        await this.checkpointPending;
        this.writer = undefined;
        if (!confirmed || !applicationConfirmed) {
          await this.store.close({ retainOwner: true });
          return {
            status: "owner_unconfirmed",
            revision: this.state.revision,
            reason:
              "Owned activity is unconfirmed; the run claim and workspace recovery evidence are retained",
          };
        }
        await this.checkpoint(true);
        await this.store.close();
        return { status: "closed", revision: this.state.revision };
      });
    })();
    try {
      const receipt = await this.shutdown;
      this.shutdown = { receipt };
      return receipt;
    } catch (failure) {
      this.shutdown = { failure };
      throw failure;
    } finally {
      this.conversations.clear();
      this.changes.close();
      this.settledWait = undefined;
    }
  }
}

function requestIdentity(input: unknown): string {
  if (
    input !== null &&
    typeof input === "object" &&
    "requestId" in input &&
    typeof input.requestId === "string" &&
    input.requestId.length &&
    !input.requestId.includes("\0")
  )
    return input.requestId;
  return "invalid-request";
}
