import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { readVerifiedBytes } from "../storage/artifact-reader.ts";
import {
  BackendStartFailure,
  canonicalJson,
  digestValue,
  DomainError,
  type ArtifactPort,
  type ArtifactRef,
  type BackendCapabilities,
  type BackendHandle,
  type BackendIdentity,
  type BackendLaunch,
  type BackendObservation,
  type BackendOutcome,
  type BackendPort,
  type BackendReattach,
  type CleanupReceipt,
  type InboxMessage,
  type ObservationSource,
  type SessionCheckpoint,
  type TransportReceipt,
} from "../contracts/index.ts";
import { isMissing, statOptional } from "../storage/io.ts";
import {
  attachSupervisor,
  launchSupervised,
  reconcileSupervisor,
  stopSupervisor,
  supervisionCapability,
  SupervisorLaunchError,
  type SupervisedProcess,
  type SupervisorIdentity,
} from "./supervision/index.ts";
import { readEvidence } from "./supervision/evidence.ts";
import {
  ControlReader,
  numberedPath,
  processEnrollmentSchema,
  processManifestSchema,
  processObservationSchema,
  processOutcomeSchema,
  processOptionsSchema,
  processReadySchema,
  processResponseSchema,
  processStopSchema,
  readCommandIndex,
  readStopCommand,
  verifyCommandRetry,
  writeCommand,
  readRecord,
  writeRecord,
  type ProcessCommand,
  type ProcessAction,
  type CommandProof,
  type ProcessManifest,
  type ProcessResponse,
  type WorkerProcessOptions,
} from "./process-transport.ts";
import { dependencyPreview } from "../agent/dependencies.ts";
import type { ChildPort } from "../contracts/delegation.ts";
import { serveFileChildren } from "./delegation-transport.ts";
import type { MessagePort } from "../contracts/messages.ts";
import { ProcessSignals } from "./process-signals.ts";

type Observe = (observation: BackendObservation, source?: ObservationSource) => Promise<void>;
export type ProcessBackendOptions = WorkerProcessOptions & {
  commandTimeoutMs?: number;
  children?(ref: BackendLaunch["ref"]): ChildPort;
  messages?(ref: BackendLaunch["ref"]): MessagePort;
};
export type WorkerProcessHandle = BackendHandle & {
  readonly detached: boolean;
  detach(): Promise<void>;
  handoff(runtimeOwnerEpoch: string): Promise<void>;
};

export function serializeProcessBrief(
  brief: BackendLaunch["brief"],
  options: Pick<WorkerProcessOptions, "bootstrapModule">,
): Buffer {
  // Trusted bootstrap hooks can read the original full brief through their manifest.
  const wire = options.bootstrapModule
    ? brief
    : { ...brief, dependencies: brief.dependencies.map(dependencyPreview) };
  return Buffer.from(canonicalJson(wire));
}

function processDirectory(storeDirectory: string, attemptId: string): string {
  return join(storeDirectory, "workers", digestValue(attemptId));
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function retainSupervisorEvidence(
  identity: SupervisorIdentity,
  cleanup: CleanupReceipt,
  artifacts: ArtifactPort,
): Promise<CleanupReceipt> {
  const evidence = [];
  for (const reference of cleanup.evidence)
    evidence.push(await artifacts.put(await readEvidence(identity.directory, reference)));
  return { ...cleanup, evidence };
}

async function retainProcessOutput(
  identity: SupervisorIdentity,
  artifacts: ArtifactPort,
): Promise<ArtifactRef[]> {
  const output: ArtifactRef[] = [];
  for (const stream of ["stdout.bin", "stderr.bin", "events.jsonl"]) {
    try {
      output.push(await artifacts.put(await readFile(join(identity.directory, stream))));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return output;
}

async function verifyWorkerCleanup(
  request: BackendReattach,
  cleanup: CleanupReceipt,
  session?: SessionCheckpoint,
): Promise<void> {
  // The inner Pi session has its own identity. Confirm that the worker
  // stopped that session, even when its guardian is still alive.
  let proof: Buffer | undefined;
  for (const ref of cleanup.evidence)
    proof = await readVerifiedBytes(
      ref,
      request.artifacts,
      () => new Error("Worker cleanup evidence changed"),
    );

  const verified =
    proof &&
    z
      .object({
        schemaVersion: z.literal(1),
        kind: z.literal("pi-session-cleanup"),
        identity: z.object({
          id: z.literal(cleanup.identities[0]),
          kind: z.literal("in-process"),
          ownerEpoch: z.literal(request.ownerEpoch),
        }),
        session: session ? z.literal(session.id) : z.string(),
        disposed: z.literal(true),
        idle: z.literal(true),
        reasons: z.array(z.string()).length(0),
      })
      .safeParse(JSON.parse(proof.toString("utf8")));
  if (!verified?.success)
    throw new DomainError(
      "owner_unconfirmed",
      "Cleanup evidence differs from the stopped worker session",
    );
}

export class ProcessHandle implements BackendHandle {
  readonly identity: BackendIdentity;
  readonly done: Promise<BackendOutcome>;
  private readonly directory: string;
  private readonly supervisor: SupervisedProcess;
  private readonly artifacts: ArtifactPort;
  private readonly observe: Observe;
  private readonly commandTimeoutMs: number;
  private runtimeOwnerEpoch: string;
  private active = true;
  private outcome?: BackendOutcome;
  private resolveDone: (outcome: BackendOutcome) => void = () => {};
  private rejectDone: (error: unknown) => void = () => {};
  private polling: Promise<void> = Promise.resolve();
  private commands: Promise<void> = Promise.resolve();
  private stopping?: ReturnType<BackendHandle["stop"]>;
  private removeAbort: () => void = () => {};
  private children?: ReturnType<typeof serveFileChildren>;
  private readonly childPort?: ChildPort;
  private readonly messagePort?: MessagePort;
  private readonly signals: ProcessSignals;
  private readonly removeSupervisorEvents: () => void;
  private readonly responses = new ControlReader();
  private commandIndex?: Map<string, CommandProof>;

  constructor(options: {
    directory: string;
    manifest: ProcessManifest;
    supervisor: SupervisedProcess;
    artifacts: ArtifactPort;
    observe: Observe;
    runtimeOwnerEpoch: string;
    commandTimeoutMs: number;
    children?: ChildPort;
    messages?: MessagePort;
  }) {
    this.identity = structuredClone(options.manifest.identity);
    this.directory = options.directory;
    this.supervisor = options.supervisor;
    this.artifacts = options.artifacts;
    this.observe = options.observe;
    this.runtimeOwnerEpoch = options.runtimeOwnerEpoch;
    this.commandTimeoutMs = options.commandTimeoutMs;
    this.childPort = options.children;
    this.messagePort = options.messages;
    this.signals = new ProcessSignals(
      this.supervisor.identity,
      "coordinator",
      join(this.directory, "responses"),
    );
    this.removeSupervisorEvents = this.supervisor.events(() => this.signals.wake());
    this.done = new Promise((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    // A launch can fail before its caller receives the handle. The original
    // promise remains rejected for the caller once it owns the handle.
    void this.done.catch(() => {});
  }

  begin(signal: AbortSignal): void {
    if (this.childPort || this.messagePort) {
      this.children = serveFileChildren(
        this.directory,
        this.childPort,
        this.signals,
        this.messagePort,
      );
      void this.children.done.catch((error: unknown) => {
        if (!this.detached) this.rejectDone(error);
      });
    }
    const abort = () => {
      void this.stop("Worker cancellation requested").catch((error: unknown) =>
        this.rejectDone(error),
      );
    };
    signal.addEventListener("abort", abort, { once: true });
    this.removeAbort = () => signal.removeEventListener("abort", abort);
    this.polling = this.pollObservations().catch((error: unknown) => {
      if (!this.detached) this.rejectDone(error);
    });
    if (signal.aborted) abort();
  }

  private async pollObservations(): Promise<void> {
    let ordinal = 1;
    let activityOrdinal = -1;
    let progressOrdinal = -1;
    let inspectAt = 0;
    while (this.active) {
      const version = this.signals.version;
      const progress = this.signals.progress;
      if (progress && progress.ordinal > progressOrdinal) {
        progressOrdinal = progress.ordinal;
        await this.observe(progress);
      }
      const activity = this.signals.activity;
      if (activity && activity.ordinal > activityOrdinal) {
        activityOrdinal = activity.ordinal;
        await this.observe({
          kind: "activity",
          source: activity.source,
          ordinal: activity.ordinal,
          text: activity.text,
          snapshot: true,
        });
      }
      const record = await readRecord(
        numberedPath(this.directory, "observations", ordinal),
        processObservationSchema,
      );
      if (this.detached) return;
      if (record) {
        if (record.sourceId !== this.identity.id || record.ordinal !== ordinal)
          throw new Error("Worker observation identity or ordinal differs from its enrollment");
        await this.observe(record.observation, { sourceId: record.sourceId, ordinal });
        ordinal++;
        continue;
      }
      const ended = await readRecord(join(this.directory, "outcome.json"), processOutcomeSchema);
      if (this.detached) return;
      if (ended) {
        if (ordinal <= ended.throughOrdinal) {
          const flushed = await readRecord(
            numberedPath(this.directory, "observations", ordinal),
            processObservationSchema,
          );
          if (!flushed) throw new Error("Worker outcome references a missing durable observation");
          continue;
        }
        // Outcome publication follows the observation stream flush.
        this.outcome = ended.outcome;
        this.resolveDone(ended.outcome);
        return;
      }
      if (performance.now() >= inspectAt) {
        const status = await this.supervisor.inspect();
        inspectAt = performance.now() + 1000;
        if (status.exit || status.phase === "failed") {
          if (await readRecord(join(this.directory, "outcome.json"), processOutcomeSchema))
            continue;
          throw new Error("Worker process ended before publishing its durable outcome");
        }
      }
      await this.signals.wait(version);
    }
  }

  async waitReady(): Promise<void> {
    await this.signals.connect();
    const deadline = performance.now() + this.commandTimeoutMs;
    let inspectAt = 0;
    while (true) {
      const version = this.signals.version;
      const ready = await readRecord(join(this.directory, "ready.json"), processReadySchema);
      if (ready?.status === "ready") return;
      if (ready?.status === "failed") throw new Error(`Worker setup failed: ${ready.error}`);
      if (performance.now() >= inspectAt) {
        const status = await this.supervisor.inspect();
        inspectAt = performance.now() + 1000;
        if (status.exit || status.phase === "failed") {
          if (await readRecord(join(this.directory, "ready.json"), processReadySchema)) continue;
          throw new Error("Worker exited during setup");
        }
      }
      if (performance.now() >= deadline) throw new Error("Worker setup acknowledgment timed out");
      await this.signals.wait(version);
    }
  }

  private request(id: string, command: ProcessAction): Promise<ProcessResponse> {
    const operation = this.commands.then(async () => {
      if (!this.active) throw new Error("Worker handle is detached or stopped");
      this.commandIndex ??= await readCommandIndex(this.directory);
      const prior = this.commandIndex.get(id);
      const ordinal = prior?.ordinal ?? this.commandIndex.size + 1;
      if (prior) {
        await verifyCommandRetry(this.directory, prior, id, command);
      } else {
        const proof = await writeCommand(this.directory, {
          schemaVersion: 1,
          id,
          ordinal,
          runtimeOwnerEpoch: this.runtimeOwnerEpoch,
          command,
        });
        this.commandIndex.set(id, proof);
        this.signals.notify();
      }
      const deadline = performance.now() + this.commandTimeoutMs;
      let inspectAt = 0;
      const path = numberedPath(this.directory, "responses", ordinal);
      while (true) {
        const version = this.signals.version;
        const response = await this.responses.read(path, processResponseSchema);
        if (response) {
          if (response.id !== id || response.ordinal !== ordinal)
            throw new Error("Worker response does not acknowledge the requested command");
          if (response.status === "error") throw new Error(response.error);
          return response;
        }
        if (performance.now() >= inspectAt) {
          if (prior && inspectAt === 0) this.signals.notify();
          // Check for exit immediately. Monitoring and slow commands still
          // refresh enrollment. Only a matching durable response can succeed.
          const status =
            inspectAt === 0
              ? await this.supervisor.observedStatus()
              : await this.supervisor.inspect();
          inspectAt = performance.now() + 1000;
          if (status.exit || status.phase === "failed") {
            if (await readRecord(path, processResponseSchema)) continue;
            throw new Error("Worker ended before its command acknowledgment");
          }
        }
        if (performance.now() >= deadline)
          throw new Error("Worker command acknowledgment timed out");
        if (!this.active) throw new Error("Worker handle is detached or stopped");
        await this.signals.wait(version);
      }
    });
    this.commands = operation.then(
      () => {},
      () => {},
    );
    return operation;
  }

  async claimRuntime(runtimeOwnerEpoch: string): Promise<void> {
    const response = await this.request(`attach/${runtimeOwnerEpoch}`, {
      action: "attach",
      runtimeOwnerEpoch,
    });
    if (response.status !== "ok" || response.runtimeOwnerEpoch !== runtimeOwnerEpoch)
      throw new Error("Worker runtime attachment was not durably acknowledged");
    this.runtimeOwnerEpoch = runtimeOwnerEpoch;
  }

  async input(message: InboxMessage): Promise<TransportReceipt> {
    const response = await this.request(`input/${message.id}`, {
      action: "input",
      message: { ...message, state: "recorded", attempts: [] },
    });
    if (response.status !== "ok" || !response.receipt)
      throw new Error("Worker input receipt is missing");
    return response.receipt;
  }

  async checkpoint(): Promise<SessionCheckpoint> {
    const response = await this.request(`checkpoint/${randomUUID()}`, { action: "checkpoint" });
    if (response.status !== "ok" || !response.checkpoint)
      throw new Error("Worker checkpoint receipt is missing");
    return response.checkpoint;
  }

  async handoff(runtimeOwnerEpoch: string): Promise<void> {
    if (this.supervisor.identity.lifetime !== "surviving")
      throw new DomainError("unsupported", "Attached workers cannot survive a runtime handoff");
    await this.claimRuntime(runtimeOwnerEpoch);
    await this.detach();
  }

  get detached(): boolean {
    return !this.active && !this.stopping;
  }

  async detach(): Promise<void> {
    if (this.stopping) throw new Error("Stopping workers cannot detach");
    if (this.supervisor.identity.lifetime !== "surviving")
      throw new DomainError("unsupported", "Attached workers cannot detach from their runtime");
    this.active = false;
    this.removeAbort();
    // Stop forwarding requests before closing the host can turn a pending
    // decision into a durable error reply. Drain all work before release.
    const children = this.children?.close();
    this.signals.close();
    this.removeSupervisorEvents();
    try {
      await children;
    } finally {
      await Promise.all([this.polling, this.commands]);
      this.supervisor.detach();
    }
  }

  stop(reason: string): ReturnType<BackendHandle["stop"]> {
    if (this.stopping) return this.stopping;
    if (this.detached)
      return Promise.resolve({
        cleanup: {
          status: "unconfirmed",
          ownerEpoch: this.identity.ownerEpoch,
          identities: [this.identity.id],
          evidence: [],
          reasons: ["Detached worker belongs to another controller"],
        },
      });
    this.stopping = this.stopOwned(reason);
    return this.stopping;
  }

  private async stopOwned(reason: string): ReturnType<BackendHandle["stop"]> {
    this.removeAbort();
    const reasons: string[] = [];
    try {
      await this.children?.close();
    } catch (error) {
      reasons.push(`Child command transport cleanup failed: ${errorMessage(error)}`);
    }
    let stopped: Awaited<ReturnType<BackendHandle["stop"]>> | undefined;
    try {
      const ready = await readRecord(join(this.directory, "ready.json"), processReadySchema);
      if (ready?.status === "failed" && ready.cleanup) stopped = { cleanup: ready.cleanup };
      else {
        const response = await this.request("stop", { action: "stop", reason });
        if (response.status !== "ok" || !response.stopped)
          throw new Error("Worker stop receipt is missing");
        stopped = response.stopped;
      }
      if (stopped.cleanup.status === "unconfirmed") reasons.push(...stopped.cleanup.reasons);
    } catch (error) {
      reasons.push(`Worker session cleanup is unconfirmed: ${errorMessage(error)}`);
    }
    const guardianCleanup = await this.supervisor.stop({ reason });
    if (guardianCleanup.status === "unconfirmed") reasons.push(...guardianCleanup.reasons);
    this.active = false;
    this.signals.close();
    this.removeSupervisorEvents();
    await this.polling;
    const evidence = [...(stopped?.cleanup.evidence ?? [])];
    let output: ArtifactRef[] = [];
    try {
      evidence.push(
        ...(
          await retainSupervisorEvidence(this.supervisor.identity, guardianCleanup, this.artifacts)
        ).evidence,
      );
      output = await retainProcessOutput(this.supervisor.identity, this.artifacts);
    } catch (error) {
      reasons.push(`Worker evidence retention failed: ${errorMessage(error)}`);
    }
    const identities = [
      this.identity.id,
      ...guardianCleanup.identities,
      ...(stopped?.cleanup.identities ?? []),
    ];
    const cleanup: CleanupReceipt = reasons.length
      ? {
          status: "unconfirmed",
          ownerEpoch: this.identity.ownerEpoch,
          identities,
          evidence,
          reasons,
        }
      : { status: "stopped", ownerEpoch: this.identity.ownerEpoch, identities, evidence };
    const retained = await readRecord(join(this.directory, "outcome.json"), processOutcomeSchema);
    const outcome = stopped?.outcome ?? this.outcome ?? retained?.outcome;
    const receipt = {
      cleanup,
      ...(outcome ? { outcome: { ...outcome, artifacts: [...outcome.artifacts, ...output] } } : {}),
      ...(stopped?.checkpoint ? { checkpoint: stopped.checkpoint } : {}),
    };
    await writeRecord(join(this.directory, "backend-stop.json"), processStopSchema.parse(receipt));
    return receipt;
  }
}

export class ProcessBackend implements BackendPort {
  readonly kind = "process" as const;
  readonly capabilities: BackendCapabilities;
  private readonly options: WorkerProcessOptions;
  private readonly commandTimeoutMs: number;
  private readonly children?: ProcessBackendOptions["children"];
  private readonly messages?: ProcessBackendOptions["messages"];

  constructor(options: ProcessBackendOptions) {
    this.options = processOptionsSchema.parse({
      agentDir: resolve(options.agentDir),
      ...(options.codemode === undefined ? {} : { codemode: options.codemode }),
      ...(options.extensions
        ? { extensions: options.extensions.map((path) => resolve(path)) }
        : {}),
      ...(options.bootstrapModule ? { bootstrapModule: resolve(options.bootstrapModule) } : {}),
      ...(options.nodeCommand ? { nodeCommand: options.nodeCommand } : {}),
    });
    this.commandTimeoutMs = options.commandTimeoutMs ?? 30_000;
    this.children = options.children;
    this.messages = options.messages;
    const capability = supervisionCapability();
    this.capabilities = {
      ...capability,
      steer: true,
      continuation: true,
      conversationSeed: true,
      skills: true,
      fallbacks: true,
      surviving: true,
      delegation: Boolean(options.children),
      messaging: Boolean(options.messages),
    };
  }

  async start(
    launch: BackendLaunch,
    observe: Observe,
    signal: AbortSignal,
    startInPane?: (argv: string[]) => Promise<void>,
  ): Promise<ProcessHandle> {
    signal.throwIfAborted();
    if (!this.capabilities.available)
      throw new DomainError(
        "unsupported",
        this.capabilities.reason ?? "Process backend unavailable",
      );
    if (launch.worker.grants.delegation.maxDepth && !this.children)
      throw new DomainError("unsupported", "Process delegation requires a host-bound child port");
    const directory = processDirectory(launch.storeDirectory, launch.attemptId);
    const identity: BackendIdentity = {
      id: randomUUID(),
      kind: this.kind,
      ownerEpoch: launch.ownerEpoch,
    };
    const initialMessages = await launch.artifacts.put(
      Buffer.from(canonicalJson(launch.initialMessages)),
    );
    const brief = await launch.artifacts.put(serializeProcessBrief(launch.brief, this.options));
    const { artifacts: _artifacts, ...wire } = launch;
    const manifest = processManifestSchema.parse({
      schemaVersion: 1,
      identity,
      options: this.options,
      messaging: Boolean(this.messages),
      launch: { ...wire, initialMessages, brief },
    });
    for (const stream of ["commands", "responses"])
      await mkdir(join(directory, stream), { recursive: true, mode: 0o700 });
    await writeRecord(join(directory, "manifest.json"), manifest);
    await mkdir(this.options.agentDir, { recursive: true, mode: 0o700 });
    let supervisor: SupervisedProcess | undefined;
    let handle: ProcessHandle | undefined;
    try {
      const node = this.options.nodeCommand ?? (process.versions.bun ? "node" : process.execPath);
      const loader = ["--import", new URL("../typescript.mjs", import.meta.url).href];
      const worker = fileURLToPath(new URL("./process-worker.ts", import.meta.url));
      supervisor = await launchSupervised({
        directory: join(directory, "guardian"),
        command: node,
        args: [
          ...loader,
          startInPane ? fileURLToPath(new URL("./herdr-lifetime.ts", import.meta.url)) : worker,
          directory,
        ],
        cwd: launch.cwd,
        ownerEpoch: launch.ownerEpoch,
        lifetime: launch.worker.lifetime,
        nodeCommand: this.options.nodeCommand,
        async onEnrolled(owned) {
          const enrollment = processEnrollmentSchema.parse({
            schemaVersion: 1,
            identity,
            supervisor: owned,
          });
          await writeRecord(join(directory, "enrollment.json"), enrollment);
          const evidence = await launch.artifacts.put(Buffer.from(canonicalJson(enrollment)));
          const observation: BackendObservation = {
            kind: "enrolled",
            identity,
            evidence: [evidence],
          };
          await writeRecord(numberedPath(directory, "observations", 1), {
            schemaVersion: 1,
            sourceId: identity.id,
            ordinal: 1,
            observation,
          });
          await observe(observation, { sourceId: identity.id, ordinal: 1 });
          signal.throwIfAborted();
        },
      });
      if (startInPane) {
        signal.throwIfAborted();
        await startInPane([node, ...loader, worker, directory, "--herdr"]);
      }
      handle = new ProcessHandle({
        directory,
        manifest,
        supervisor,
        artifacts: launch.artifacts,
        observe,
        runtimeOwnerEpoch: launch.ownerEpoch,
        commandTimeoutMs: this.commandTimeoutMs,
        messages: this.messages?.(launch.ref),
        ...(launch.worker.grants.delegation.maxDepth
          ? { children: this.children?.(launch.ref) }
          : {}),
      });
      await handle.waitReady();
      handle.begin(signal);
      signal.throwIfAborted();
      return handle;
    } catch (error) {
      let cleanup: CleanupReceipt;
      if (handle) cleanup = (await handle.stop("Process backend setup failed")).cleanup;
      else if (supervisor)
        cleanup = await supervisor.stop({ reason: "Process backend setup failed" });
      else if (error instanceof SupervisorLaunchError) cleanup = error.cleanup;
      else
        cleanup = {
          status: "unconfirmed",
          ownerEpoch: launch.ownerEpoch,
          identities: [identity.id],
          evidence: [],
          reasons: [`Process launch cleanup is unconfirmed: ${errorMessage(error)}`],
        };
      if (!handle) {
        const evidence = [];
        for (const reference of cleanup.evidence)
          evidence.push(
            await launch.artifacts.put(await readEvidence(join(directory, "guardian"), reference)),
          );
        cleanup = { ...cleanup, evidence };
      }
      throw new BackendStartFailure(
        errorMessage(error),
        { identity, cleanup, artifacts: cleanup.evidence },
        { cause: error },
      );
    }
  }

  async reattach(
    request: BackendReattach,
    observe: Observe,
    signal: AbortSignal,
    options: { stoppedOnly?: boolean } = {},
  ): Promise<WorkerProcessHandle> {
    signal.throwIfAborted();
    const directory = processDirectory(request.storeDirectory, request.attemptId);
    const manifest = await readRecord(join(directory, "manifest.json"), processManifestSchema);
    const enrollment = await readRecord(
      join(directory, "enrollment.json"),
      processEnrollmentSchema,
    );
    if (
      !manifest ||
      !enrollment ||
      canonicalJson(manifest.launch.ref) !== canonicalJson(request.ref) ||
      manifest.launch.attemptId !== request.attemptId ||
      manifest.launch.ownerEpoch !== request.ownerEpoch ||
      enrollment.supervisor.ownerEpoch !== request.ownerEpoch ||
      manifest.launch.storeDirectory !== request.storeDirectory ||
      enrollment.supervisor.directory !== join(directory, "guardian") ||
      manifest.launch.worker.id !== request.ref.worker ||
      manifest.launch.worker.lifetime !== enrollment.supervisor.lifetime ||
      manifest.identity.ownerEpoch !== request.ownerEpoch ||
      manifest.identity.kind !== this.kind ||
      canonicalJson(manifest.identity) !== canonicalJson(enrollment.identity) ||
      (request.identity && canonicalJson(request.identity) !== canonicalJson(manifest.identity))
    )
      throw new DomainError(
        "owner_unconfirmed",
        "Retained worker enrollment does not match this attempt",
      );
    const first = await readRecord(
      numberedPath(directory, "observations", 1),
      processObservationSchema,
    );
    const evidence =
      request.enrollmentEvidence?.[0] ??
      (first?.observation.kind === "enrolled" ? first.observation.evidence[0] : undefined);
    const retained =
      evidence &&
      (await readVerifiedBytes(
        evidence,
        request.artifacts,
        () => new Error("Enrollment evidence changed"),
      ));
    if (
      !retained ||
      first?.ordinal !== 1 ||
      first.sourceId !== manifest.identity.id ||
      first.observation.kind !== "enrolled" ||
      canonicalJson(first.observation.identity) !== canonicalJson(manifest.identity) ||
      canonicalJson(first.observation.evidence) !== canonicalJson([evidence]) ||
      !retained.equals(Buffer.from(canonicalJson(enrollment)))
    )
      throw new DomainError(
        "owner_unconfirmed",
        "Supervisor differs from the original worker enrollment",
      );

    // A worker exits immediately after acknowledging stop. Its guardian can
    // still be listening if the host died before requesting supervisor cleanup.
    // Never append an attach command behind that terminal command.
    const stop = await readStopCommand(directory);
    if (stop)
      return this.recoverStopped(request, manifest, enrollment.supervisor, observe, signal, stop);
    if (options.stoppedOnly)
      throw new DomainError("owner_unconfirmed", "Missing Herdr pane has no worker stop receipt");
    signal.throwIfAborted();
    const supervisor = await attachSupervisor(enrollment.supervisor);
    const handle = new ProcessHandle({
      directory,
      manifest,
      supervisor,
      artifacts: request.artifacts,
      observe,
      runtimeOwnerEpoch: request.runtimeOwnerEpoch,
      commandTimeoutMs: this.commandTimeoutMs,
      ...(manifest.messaging ? { messages: this.messages?.(request.ref) } : {}),
      ...(manifest.launch.worker.grants.delegation.maxDepth
        ? { children: this.children?.(request.ref) }
        : {}),
    });
    try {
      await handle.waitReady();
      await handle.claimRuntime(request.runtimeOwnerEpoch);
      handle.begin(signal);
      return handle;
    } catch (error) {
      if (enrollment.supervisor.lifetime === "surviving") await handle.detach();
      else await handle.stop("Runtime reattachment failed");
      throw error;
    }
  }

  private async recoverStopped(
    request: BackendReattach,
    manifest: ProcessManifest,
    supervisor: SupervisorIdentity,
    observe: Observe,
    signal: AbortSignal,
    command: ProcessCommand,
  ): Promise<WorkerProcessHandle> {
    const directory = processDirectory(request.storeDirectory, request.attemptId);
    const path = numberedPath(directory, "responses", command.ordinal);
    const reader = new ControlReader();
    const deadline = performance.now() + this.commandTimeoutMs;
    let response = await reader.read(path, processResponseSchema);
    while (
      !response &&
      performance.now() < deadline &&
      !(await statOptional(join(supervisor.directory, "stop.json")))
    ) {
      await delay(50, undefined, { signal });
      response = await reader.read(path, processResponseSchema);
    }
    const ended = await readRecord(join(directory, "outcome.json"), processOutcomeSchema);
    const stopped =
      response?.status === "ok" &&
      response.id === command.id &&
      response.ordinal === command.ordinal
        ? response.stopped
        : undefined;
    if (
      !ended ||
      !stopped?.outcome ||
      stopped.cleanup.status !== "stopped" ||
      stopped.cleanup.ownerEpoch !== request.ownerEpoch ||
      !stopped.cleanup.identities.length ||
      !stopped.cleanup.evidence.length ||
      (stopped.checkpoint && stopped.checkpoint.worker !== request.ref.worker) ||
      (ended.outcome.session && ended.outcome.session.worker !== request.ref.worker) ||
      canonicalJson(stopped.outcome) !== canonicalJson(ended.outcome)
    )
      throw new DomainError(
        "owner_unconfirmed",
        "Worker has no matching durable terminal outcome and stop receipt",
      );
    await verifyWorkerCleanup(
      request,
      stopped.cleanup,
      stopped.checkpoint ?? ended.outcome.session,
    );
    signal.throwIfAborted();
    const reason = `Runtime ${request.runtimeOwnerEpoch} recovered stopped attempt ${request.attemptId}`;
    const cleanupReceipt = await stopSupervisor(supervisor, { reason });
    const guardian = await retainSupervisorEvidence(
      supervisor,
      cleanupReceipt.status === "stopped"
        ? cleanupReceipt
        : await reconcileSupervisor(supervisor, { reason }),
      request.artifacts,
    );
    if (guardian.status !== "stopped")
      throw new BackendStartFailure("Stopped worker supervision remains unconfirmed", {
        identity: manifest.identity,
        cleanup: guardian,
        artifacts: guardian.evidence,
      });
    const output = await retainProcessOutput(supervisor, request.artifacts);
    const outcome: BackendOutcome = {
      ...ended.outcome,
      artifacts: [...ended.outcome.artifacts, ...output],
    };
    const cleanup: CleanupReceipt = {
      status: "stopped",
      ownerEpoch: request.ownerEpoch,
      identities: [manifest.identity.id, ...stopped.cleanup.identities, ...guardian.identities],
      evidence: [...stopped.cleanup.evidence, ...guardian.evidence],
    };
    const receipt = processStopSchema.parse({
      cleanup,
      outcome,
      ...(stopped.checkpoint ? { checkpoint: stopped.checkpoint } : {}),
    });
    const completed = await readRecord(join(directory, "backend-stop.json"), processStopSchema);
    if (
      completed &&
      (completed.cleanup.status !== "stopped" ||
        completed.cleanup.ownerEpoch !== request.ownerEpoch ||
        !completed.cleanup.identities.includes(manifest.identity.id) ||
        !completed.outcome ||
        canonicalJson(completed.outcome) !== canonicalJson(outcome))
    )
      throw new DomainError(
        "owner_unconfirmed",
        "Backend stop receipt does not confirm the original worker outcome",
      );
    await writeRecord(
      join(directory, `recovered-stop-${digestValue(request.runtimeOwnerEpoch)}.json`),
      receipt,
    );
    for (let ordinal = 1; ordinal <= ended.throughOrdinal; ordinal++) {
      signal.throwIfAborted();
      const record = await readRecord(
        numberedPath(directory, "observations", ordinal),
        processObservationSchema,
      );
      if (!record || record.ordinal !== ordinal || record.sourceId !== manifest.identity.id)
        throw new DomainError(
          "owner_unconfirmed",
          "Stopped worker observation stream is incomplete or mismatched",
        );
      await observe(record.observation, { sourceId: record.sourceId, ordinal });
    }
    return {
      identity: structuredClone(manifest.identity),
      detached: false,
      done: Promise.resolve(outcome),
      input: async () => ({ status: "undelivered" }),
      stop: async () => structuredClone(receipt),
      async checkpoint() {
        const checkpoint = stopped.checkpoint ?? outcome.session;
        if (!checkpoint)
          throw new DomainError(
            "context_unavailable",
            "Stopped worker has no retained conversation checkpoint",
          );
        return structuredClone(checkpoint);
      },
      async detach() {
        throw new DomainError("unsupported", "Stopped worker has no live process to detach");
      },
      async handoff() {
        throw new DomainError("unsupported", "Stopped worker has no live process to hand off");
      },
    };
  }
}
