import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  PreparationFailure,
  type BackendHandle,
  type BackendIdentity,
  type BackendLaunch,
  type BackendObservation,
  type ObservationSource,
  type BackendOutcome,
  type BackendPort,
  type CleanupReceipt,
  type PreparedWorkspace,
  type SessionCheckpoint,
  type WorkspacePort,
  type WorkspaceRequest,
} from "../../engine/contracts/backend.ts";
import {
  assignmentKey,
  type AssignmentRef,
  type CallerAuthority,
  type Grants,
  type ArtifactRef,
} from "../../engine/contracts/common.ts";
import {
  transitionArtifacts,
  type CommandReceipt,
  type Transition,
} from "../../engine/contracts/lifecycle.ts";
import { initialState, reduce, type CoreState } from "../../engine/core/state.ts";
import { indexSnapshot } from "../../engine/core/indexes.ts";
import { ChildBindings } from "../../engine/runtime/delegation.ts";
import { digestValue } from "../../engine/contracts/digest.ts";
import type { RuntimeEvent } from "../../engine/contracts/runtime.ts";
import { Runtime, type NotificationPort, type WorkerResolver } from "../../engine/runtime/index.ts";
import type { FaultHook } from "../../engine/storage/io.ts";
import { DurableStore, inspectStore } from "../../engine/storage/index.ts";

const grants: Grants = {
  access: "write",
  tools: ["read", "write"],
  workspaces: ["shared", "worktree"],
  inheritContext: false,
  memory: { scope: "none", access: "read" },
  delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
};
const caller: CallerAuthority = {
  id: "coordinator",
  kind: "coordinator",
  run: "execution-fixture",
  grants,
};
const ref = (worker: string, assignment = 1): AssignmentRef => ({
  run: caller.run,
  worker,
  assignment,
});
const worker = (id: string, after: unknown[] = []) => ({
  id,
  agent: "fixture",
  task: `Work on ${id}`,
  after,
});

function deferred<T>() {
  let resolve = (_value: T): void => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type ScriptRun = {
  launch: BackendLaunch;
  observe: (observation: BackendObservation, source?: ObservationSource) => Promise<void>;
  done: ReturnType<typeof deferred<BackendOutcome>>;
  messages: string[];
  outcome?: BackendOutcome;
  stopCount: number;
  checkpoint?: SessionCheckpoint;
};

class ScriptedBackend implements BackendPort {
  readonly kind = "in-process";
  readonly capabilities = {
    available: true,
    steer: true,
    continuation: true,
    conversationSeed: false,
    delegation: true,
    surviving: false,
    cleanup: "confirmed" as const,
  };
  readonly runs = new Map<string, ScriptRun>();
  readonly launches: BackendLaunch[] = [];
  readonly started = new Map<string, ReturnType<typeof deferred<ScriptRun>>>();
  readonly inputs = new Map<string, ReturnType<typeof deferred<void>>>();
  consumeInputs = true;
  unconfirmedCleanup = false;
  missingUsage = false;
  startHook?: () => Promise<void>;
  inputHook?: (id: string) => Promise<void>;
  checkpointError?: Error;
  reattach?: BackendPort["reattach"];

  async start(
    launch: BackendLaunch,
    observe: (observation: BackendObservation, source?: ObservationSource) => Promise<void>,
    _signal: AbortSignal,
  ): Promise<BackendHandle> {
    const key = assignmentKey(launch.ref);
    const messages: string[] = [];
    if (launch.continuation) {
      const saved = JSON.parse(
        Buffer.from(await launch.artifacts.read(launch.continuation.artifact)).toString("utf8"),
      );
      messages.push(...saved.messages);
    }
    const run: ScriptRun = {
      launch,
      observe,
      done: deferred<BackendOutcome>(),
      messages,
      stopCount: 0,
    };
    this.runs.set(key, run);
    this.launches.push(launch);
    const identity: BackendIdentity = {
      id: `${launch.attemptId}/session`,
      kind: this.kind,
      ownerEpoch: launch.ownerEpoch,
    };
    const enrollment = await launch.artifacts.put(
      Buffer.from(JSON.stringify({ identity, registered: true })),
    );
    await observe({ kind: "enrolled", identity, evidence: [enrollment] });
    await this.startHook?.();
    for (const message of launch.initialMessages) {
      run.messages.push(message.id);
      if (this.consumeInputs) {
        const checkpoint = await this.checkpoint(run);
        await observe({
          kind: "input_consumed",
          messageId: message.id,
          checkpoint: checkpoint.artifact,
          entryId: checkpoint.branch,
        });
      }
    }
    const ready = this.started.get(key) ?? deferred<ScriptRun>();
    this.started.set(key, ready);
    ready.resolve(run);
    return {
      identity,
      done: run.done.promise,
      input: async (message) => {
        run.messages.push(message.id);
        if (this.inputHook) await this.inputHook(message.id);
        if (this.consumeInputs) {
          const checkpoint = await this.checkpoint(run);
          await observe({
            kind: "input_consumed",
            messageId: message.id,
            checkpoint: checkpoint.artifact,
            entryId: checkpoint.branch,
          });
        }
        const received = this.inputs.get(message.id) ?? deferred<void>();
        this.inputs.set(message.id, received);
        received.resolve();
        return { status: "transport_handled" };
      },
      checkpoint: async () => {
        if (this.checkpointError) throw this.checkpointError;
        return this.checkpoint(run);
      },
      stop: async () => {
        run.stopCount++;
        const checkpoint = await this.checkpoint(run);
        const evidence = await launch.artifacts.put(
          Buffer.from(JSON.stringify({ identity, stopped: !this.unconfirmedCleanup })),
        );
        const cleanup: CleanupReceipt = this.unconfirmedCleanup
          ? {
              status: "unconfirmed",
              ownerEpoch: launch.ownerEpoch,
              identities: [identity.id],
              evidence: [evidence],
              reasons: ["Scripted owned descendant still has uncertain activity"],
            }
          : {
              status: "stopped",
              ownerEpoch: launch.ownerEpoch,
              identities: [identity.id],
              evidence: [evidence],
            };
        if (!run.outcome) {
          run.outcome = this.outcome(
            run,
            "cancelled",
            "Partial output before cancellation",
            checkpoint,
          );
          run.done.resolve(run.outcome);
        }
        return { cleanup, outcome: run.outcome, checkpoint };
      },
    };
  }

  waitStarted(target: AssignmentRef): Promise<ScriptRun> {
    const key = assignmentKey(target);
    const ready = this.started.get(key) ?? deferred<ScriptRun>();
    this.started.set(key, ready);
    return ready.promise;
  }

  waitInput(messageId: string): Promise<void> {
    const received = this.inputs.get(messageId) ?? deferred<void>();
    this.inputs.set(messageId, received);
    return received.promise;
  }

  private async checkpoint(run: ScriptRun): Promise<SessionCheckpoint> {
    const artifact = await run.launch.artifacts.put(
      Buffer.from(JSON.stringify({ messages: run.messages })),
    );
    const checkpoint: SessionCheckpoint = {
      id: `${run.launch.attemptId}/checkpoint/${run.messages.length}`,
      worker: run.launch.ref.worker,
      artifact,
      format: "scripted",
      branch: `entry-${run.messages.length}`,
    };
    run.checkpoint = checkpoint;
    return checkpoint;
  }

  private outcome(
    run: ScriptRun,
    reason: BackendOutcome["reason"],
    summary: string,
    checkpoint: SessionCheckpoint,
  ): BackendOutcome {
    const usage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, cost: 0.01 };
    return {
      reason,
      summary,
      artifacts: [],
      session: checkpoint,
      usage: {
        expectedAttempts: [run.launch.attemptId],
        observations: this.missingUsage
          ? []
          : [
              {
                attempt: run.launch.attemptId,
                source: `${run.launch.attemptId}/total`,
                kind: "attempt_total",
                usage,
              },
            ],
        complete: !this.missingUsage,
      },
    };
  }

  async complete(
    target: AssignmentRef,
    summary = `${target.worker}/${target.assignment} done`,
  ): Promise<void> {
    const run = await this.waitStarted(target);
    assert.equal(run.outcome, undefined, "Scripted completion occurs once");
    const checkpoint = await this.checkpoint(run);
    run.outcome = this.outcome(run, "completed", summary, checkpoint);
    run.done.resolve(run.outcome);
  }
}

class ScriptedWorkspace implements WorkspacePort {
  readonly directory: string;
  readonly resources = new Set<string>();
  readonly prepared: string[] = [];
  readonly captured: string[] = [];
  readonly released: string[] = [];
  prepareHook?: (request: WorkspaceRequest, signal: AbortSignal) => Promise<void>;
  releaseHook?: (prepared: PreparedWorkspace) => Promise<void>;
  captureError?: Error;
  captureErrors?: string[];
  captureSnapshot?: ArtifactRef;
  recover?: WorkspacePort["recover"];

  constructor(directory: string) {
    this.directory = directory;
  }

  async prepare(request: WorkspaceRequest, signal: AbortSignal): Promise<PreparedWorkspace> {
    const key = assignmentKey(request.ref);
    await this.prepareHook?.(request, signal);
    this.prepared.push(key);
    this.resources.add(key);
    return {
      cwd: this.directory,
      identity: key,
      artifacts: [],
    };
  }

  async capture(request: {
    prepared: PreparedWorkspace;
    ref: AssignmentRef;
    cleanup: CleanupReceipt;
  }): Promise<{ artifacts: []; errors?: string[]; snapshot?: ArtifactRef }> {
    assert.equal(request.cleanup.status, "stopped");
    if (this.captureError) throw this.captureError;
    this.captured.push(assignmentKey(request.ref));
    return {
      artifacts: [],
      ...(this.captureErrors ? { errors: this.captureErrors } : {}),
      ...(this.captureSnapshot ? { snapshot: this.captureSnapshot } : {}),
    };
  }

  async release(request: { prepared: PreparedWorkspace; cleanup: CleanupReceipt }): Promise<void> {
    assert.equal(request.cleanup.status, "stopped");
    await this.releaseHook?.(request.prepared);
    this.released.push(request.prepared.identity);
    this.resources.delete(request.prepared.identity);
  }
}

async function world(
  t: TestContext,
  configuration: {
    access?: "read" | "write";
    execution?: boolean;
    notifications?: NotificationPort;
    grants?: Grants;
    fault?: FaultHook;
    expectFence?: boolean;
  } = {},
) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-rewrite-execution-")));
  const backend = new ScriptedBackend();
  const workspace = new ScriptedWorkspace(directory);
  const resolveWorkers: WorkerResolver = async (requests, _caller, artifacts) => {
    const definition = await artifacts.putArtifact(Buffer.from("Fixture: no paid provider calls"));
    const resolvedGrants = configuration.grants ? _caller.grants : grants;
    const access = configuration.access ?? resolvedGrants.access;
    const tools = access === "read" ? ["read"] : resolvedGrants.tools;
    return requests.map((request) => ({
      id: request.id,
      agent: request.agent,
      definition,
      fallbacks: [],
      tools,
      access,
      workspace: request.workspace ?? "shared",
      backend: request.backend ?? "in-process",
      lifetime: request.lifetime ?? "attached",
      grants: {
        ...resolvedGrants,
        access,
        tools,
        delegation: {
          ...resolvedGrants.delegation,
          maxDepth: configuration.grants
            ? (request.delegation?.maxDepth ?? resolvedGrants.delegation.maxDepth)
            : resolvedGrants.delegation.maxDepth,
        },
      },
      depth: 0,
    }));
  };
  const options = {
    directory,
    resolveWorkers,
    execution: { backends: { "in-process": backend }, workspace },
    notifications: configuration.notifications,
    fault: configuration.fault,
  };
  let runtime = await Runtime.open({
    ...options,
    ...(configuration.execution === false ? { execution: undefined } : {}),
    manifest: {
      schemaVersion: 1,
      run: caller.run,
      workspace: directory,
      store: directory,
      createdAt: "2026-11-08T00:00:00.000Z",
    },
  });
  t.after(async () => {
    if (configuration.expectFence)
      await assert.rejects(runtime.close(), { code: "commit_unknown" });
    else await runtime.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    backend,
    workspace,
    directory,
    get runtime() {
      return runtime;
    },
    async reopen(additions: { notifications?: NotificationPort } = {}) {
      await runtime.close();
      runtime = await Runtime.open({ ...options, ...additions });
    },
    async status() {
      const query = await runtime.query({ kind: "status" }, caller);
      if (query.kind !== "status") throw new Error("Expected status");
      return query.state;
    },
  };
}

function accepted(
  receipt: CommandReceipt,
): asserts receipt is Extract<CommandReceipt, { status: "accepted" }> {
  assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
}

const sendInput = (requestId: string) => ({
  requestId,
  command: { kind: "send", worker: "base", messageId: requestId, text: "Check " + requestId },
});
const createBase = { requestId: "create", command: { kind: "create", workers: [worker("base")] } };

test(
  "settled waits keep target order and scope across live completions and reopen",
  { timeout: 10000 },
  async (t) => {
    const fixture = await world(t);
    const { runtime, backend } = fixture;
    const first = ref("base");
    const second = ref("other");
    accepted(
      await runtime.execute(
        {
          requestId: "create",
          command: {
            kind: "create",
            workers: [worker("base"), worker("other")],
            config: { execution: { maxConcurrent: 2 } },
          },
        },
        caller,
      ),
    );
    const complete = runtime.wait({}, caller);
    const partial = runtime.wait({ next: true }, caller);
    const stopped = new AbortController();
    const interrupted = runtime.wait({ targets: [second, first, second] }, caller, stopped.signal);
    await runtime.query({ kind: "receipt", requestId: "create" }, caller);
    await backend.complete(second);
    const next = await partial;
    assert.equal(next.status, "settled");
    assert.deepEqual(next.targets, [first, second]);
    assert.deepEqual(
      next.results.map((row) => row.ref),
      [second],
    );
    stopped.abort();
    const cancelled = await interrupted;
    assert.equal(cancelled.status, "aborted");
    assert.deepEqual(cancelled.targets, [second, first]);
    assert.deepEqual(cancelled.results, next.results);
    await backend.complete(first);
    const arrival = await complete;
    assert.deepEqual(
      arrival.results.map((row) => row.ref),
      [second, first],
    );
    const current = await runtime.wait({}, caller);
    assert.deepEqual(
      current.results.map((row) => row.ref),
      [first, second],
    );
    for (const reply of [next, cancelled, arrival, current]) {
      assert(
        Object.isFrozen(reply) && Object.isFrozen(reply.targets) && Object.isFrozen(reply.results),
      );
      assert(Object.isFrozen(reply.targets[0]) && Object.isFrozen(reply.results[0].execution));
      assert.throws(
        () => reply.results[0].artifacts.push({ size: 0, digest: "0".repeat(64) }),
        TypeError,
      );
    }
    assert.deepEqual(await runtime.wait({}, caller), current);
    const reordered = await runtime.wait({ workers: ["other", "base", "other"] }, caller);
    assert.deepEqual(reordered.targets, [second, first]);
    assert.deepEqual(reordered.results, arrival.results);
    assert.equal((await runtime.wait({}, caller, AbortSignal.abort())).status, "aborted");
    await assert.rejects(runtime.wait({}, { ...caller, run: "unrelated" }), {
      code: "capability_denied",
    });
    await assert.rejects(runtime.wait({ targets: [first, ref("other", 3)] }, caller), {
      code: "dependency_missing",
    });
    const empty = await runtime.wait({ targets: [] }, caller);
    assert.equal(empty.status, "nothing_pending");
    assert.deepEqual(empty.targets, []);
    assert.deepEqual((await runtime.wait({ workers: [] }, caller)).results, []);
    assert.equal((await runtime.wait({ next: true }, caller)).status, "nothing_pending");
    await fixture.reopen();
    assert.equal((await runtime.wait({}, caller)).status, "aborted");
    assert.deepEqual(await fixture.runtime.wait({}, caller), current);
    const prior = await fixture.runtime.query({ kind: "result", ref: first }, caller);
    if (prior.kind !== "result" || !prior.result) throw new Error("Missing result");
    assert(Object.isFrozen(prior.result.ref) && Object.isFrozen(prior.artifact));
    assert(prior.artifact);
    assert.deepEqual(prior.result, current.results[0]);
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "follow",
          command: { kind: "follow_up", worker: "base", messageId: "again", text: "Check again" },
        },
        caller,
      ),
    );
    const pending = await fixture.runtime.wait({}, caller, AbortSignal.abort());
    assert.deepEqual(pending.targets, [ref("base", 2), second]);
    assert.deepEqual(pending.results, next.results);
    await backend.complete(ref("base", 2));
    const final = await fixture.runtime.wait({}, caller);
    assert.equal(final.status, "settled");
    assert.deepEqual(final.targets, pending.targets);
    assert(final.cursor > current.cursor);
    assert.deepEqual(current.targets, [first, second]);
  },
);

test("stream subscribers share frozen events without freezing the backend's data", async (t) => {
  const fixture = await world(t);
  const { runtime, backend } = fixture;
  accepted(await runtime.execute(createBase, caller));
  const run = await backend.waitStarted(ref("base"));
  const batches: RuntimeEvent[][] = [[], []];
  const leave = batches.map((events) =>
    runtime.subscribe({}, caller, (event) => {
      if (event.kind === "activity" || event.kind === "progress") events.push(event);
    }),
  );
  const delta = { kind: "activity" as const, source: "stream", ordinal: 1, text: "one" };
  const action = { kind: "tool" as const, name: "read" };
  await run.observe(delta);
  await run.observe({ kind: "progress", ordinal: 1, current: { action, startedAt: 1, count: 1 } });
  delta.text = "two";
  action.name = "edit";
  for (const unsubscribe of leave) unsubscribe();
  const [first, second] = batches;
  assert.equal(first.length, 2);
  assert.deepEqual(first, second);
  const [activity, progress] = first;
  assert(activity.kind === "activity" && progress.kind === "progress");
  assert.equal(activity.text, "one");
  assert.equal(activity, second[0]);
  assert.equal(progress, second[1]);
  assert(Object.isFrozen(activity) && Object.isFrozen(activity.ref));
  assert(Object.isFrozen(progress) && Object.isFrozen(progress.ref));
  assert.deepEqual(progress.current?.action, { kind: "tool", name: "read" });
  assert(Object.isFrozen(progress.current) && Object.isFrozen(progress.current?.action));
  await backend.complete(ref("base"));
  await runtime.wait({}, caller);
});

for (const duringStart of [false, true]) {
  test(
    duringStart
      ? "starting a backend drains a message accepted after launch intent exactly once"
      : "starting a backend with no new messages needs no empty journal turn",
    { timeout: 10_000 },
    async (t) => {
      const f = await world(t);
      const entering = deferred<void>();
      const resume = deferred<void>();
      f.backend.startHook = async () => {
        entering.resolve();
        await resume.promise;
      };
      const writes = t.mock.method(Object.getPrototypeOf(f.runtime), "commitBatch");
      accepted(await f.runtime.execute(createBase, caller));
      try {
        await entering.promise;
        if (duringStart) accepted(await f.runtime.execute(sendInput("during"), caller));
      } finally {
        resume.resolve();
      }
      const run = await f.backend.waitStarted(ref("base"));
      if (duringStart) await f.backend.waitInput("during");
      await f.backend.complete(ref("base"));
      await f.runtime.wait({}, caller);
      await f.runtime.close();
      assert.deepEqual(
        run.messages,
        duringStart ? ["create/base/initial", "during"] : ["create/base/initial"],
      );
      assert(writes.mock.callCount() > 0);
      for (const call of writes.mock.calls) assert(call.arguments[0].length > 0);
    },
  );
}

for (const cancel of [false, true]) {
  test(
    cancel
      ? "cancellation stops a blocked input queue without dispatching the remaining intents"
      : "an overlapping send cannot overtake a pending input",
    { timeout: 10_000 },
    async (t) => {
      const f = await world(t);
      const entered = deferred<void>();
      const release = deferred<void>();
      f.backend.inputHook = async (id) => {
        if (id !== "first") return;
        entered.resolve();
        await release.promise;
      };
      accepted(await f.runtime.execute(createBase, caller));
      const run = await f.backend.waitStarted(ref("base"));
      f.backend.consumeInputs = !cancel;
      try {
        await Promise.all(
          ["first", "second"].map((id) => f.runtime.execute(sendInput(id), caller).then(accepted)),
        );
        await entered.promise;
        accepted(await f.runtime.execute(sendInput("third"), caller));
        if (cancel) {
          accepted(
            await f.runtime.execute(
              { requestId: "stop", command: { kind: "cancel", scope: "run" } },
              caller,
            ),
          );
          await run.done.promise;
          assert.equal(run.stopCount, 1);
        }
        assert.equal((await f.status()).inbox.third.state, "recorded");
      } finally {
        release.resolve();
      }
      if (!cancel) {
        await Promise.all(["second", "third"].map((id) => f.backend.waitInput(id)));
        await f.backend.complete(ref("base"));
      }
      await f.runtime.wait({}, caller);
      await f.reopen();
      assert.deepEqual(run.messages.slice(1), cancel ? ["first"] : ["first", "second", "third"]);
      const { inbox } = await f.status();
      if (cancel) {
        assert.equal(inbox.first.state, "transport_handled");
        assert.equal(inbox.second.state, "recorded");
        assert.deepEqual(
          inbox.second.attempts.map((a) => a.state),
          ["dispatch_intent"],
        );
        assert.equal(inbox.third.state, "recorded");
        assert.deepEqual(inbox.third.attempts, []);
      } else
        for (const id of ["first", "second", "third"]) assert.equal(inbox[id].state, "consumed");
    },
  );
}

test(
  "adjacent inputs share sync and publish each revision in order up to a query",
  { timeout: 10_000 },
  async (t) => {
    const syncing = deferred<void>();
    const release = deferred<void>();
    let armed = false;
    let barriers = 0;
    const f = await world(t, {
      execution: false,
      async fault(point) {
        if (!armed || point !== "journal.sync.before") return;
        barriers++;
        if (barriers !== 2) return;
        syncing.resolve();
        await release.promise;
      },
    });
    accepted(await f.runtime.execute(createBase, caller));
    const published: number[] = [];
    function inspect() {
      f.runtime.subscribe({}, caller, (event) => {
        if (event.kind === "snapshot") published.push(event.snapshot.revision);
      })();
    }
    const stop = f.runtime.subscribe({}, caller, (event) => {
      if (event.kind === "committed") inspect();
    });
    const replies: number[] = [];
    const submit = async (index: number) => {
      const receipt = await f.runtime.execute(
        { ...sendInput("input-" + index), expectedRevision: index + 1 },
        caller,
      );
      accepted(receipt);
      replies.push(receipt.revision);
    };
    armed = true;
    const first = Array.from({ length: 18 }, (_, i) => submit(i));
    const status = f.status();
    const rest = [submit(18), submit(19), submit(20)];
    try {
      await syncing.promise;
      assert.deepEqual(replies, [2]);
      assert.deepEqual(published, [2]);
      inspect();
      assert.deepEqual(published, [2, 2]);
    } finally {
      release.resolve();
    }
    await Promise.all([...first, ...rest]);
    stop();
    const revisions = Array.from({ length: 21 }, (_, i) => i + 2);
    assert.deepEqual(replies, revisions);
    assert.deepEqual(published, [2, ...revisions]);
    assert.equal((await status).revision, 19);
    assert.equal(barriers, 5);
  },
);

function stopQueued(id: string, requestId = "stop-" + id) {
  return {
    requestId,
    command: { kind: "cancel", scope: "assignment", worker: id, assignment: 1, descendants: false },
  };
}

test(
  "adjacent queued stops publish one revision at a time and respect a query boundary",
  { timeout: 10000 },
  async (t) => {
    const entered = deferred<void>();
    const proceed = deferred<void>();
    const groups: number[] = [];
    let armed = false,
      writes = 0;
    const f = await world(t, {
      execution: false,
      async fault(point) {
        if (!armed) return;
        if (point === "journal.write.after") writes++;
        if (point !== "journal.sync.before") return;
        groups.push(writes);
        writes = 0;
        if (groups.length === 1) {
          entered.resolve();
          await proceed.promise;
        }
      },
    });
    const ids = Array.from({ length: 13 }, (_, i) => "job-" + i);
    accepted(
      await f.runtime.execute(
        { requestId: "team", command: { kind: "create", workers: ids.map((id) => worker(id)) } },
        caller,
      ),
    );
    const inputs = ids.map((id, i) => ({
      ...stopQueued(id, i === 0 ? "__proto__" : undefined),
      expectedRevision: i + 1,
    }));
    const views: CoreState[] = [];
    const inspect = () =>
      f.runtime.subscribe({}, caller, (event) => {
        if (event.kind === "snapshot") views.push(event.snapshot);
      })();
    const unsubscribe = f.runtime.subscribe({}, caller, (event) => {
      if (event.kind === "committed") inspect();
    });
    const execute = (input: (typeof inputs)[number]) => f.runtime.execute(input, caller);
    armed = true;
    const before = inputs.slice(0, 10).map(execute);
    const middle = f.status();
    const after = inputs.slice(10).map(execute);
    try {
      await entered.promise;
      assert.equal(views.length, 0);
      inspect();
      assert.equal(views[0].revision, 1);
      assert.deepEqual(views[0].cancelled, {});
    } finally {
      proceed.resolve();
    }
    const answers = await Promise.all([...before, ...after]);
    armed = false;
    unsubscribe();
    assert.deepEqual(groups, [8, 2, 3]);
    assert.equal((await middle).revision, 11);
    assert.equal(views.length, ids.length + 1);
    for (const [i, view] of views.entries()) {
      assert.equal(view.revision, i + 1);
      assert.equal(Object.keys(view.cancelled).length, i);
      assert.equal(Object.hasOwn(view.receipts, "__proto__"), i > 0);
      if (i < ids.length) assert(!Object.hasOwn(view.cancelled, assignmentKey(ref(ids[i]))));
    }
    for (const [i, receipt] of answers.entries()) {
      accepted(receipt);
      assert.deepEqual(receipt.assignments, [ref(ids[i])]);
      assert.equal(receipt.revision, i + 2);
    }
    await f.reopen();
    assert.equal((await f.runtime.wait({}, caller, AbortSignal.timeout(5000))).status, "settled");
    const restored = await f.status();
    assert.equal(Object.keys(restored.attempts).length, 0);
    for (const [i, input] of inputs.entries()) {
      assert.deepEqual(await execute(input), answers[i]);
      assert.deepEqual(restored.results[assignmentKey(ref(ids[i]))].result.execution, {
        phase: "ended",
        reason: "cancelled",
        cleanup: "confirmed",
      });
    }
  },
);

test(
  "a queued stop keeps its own turn if its target starts before the writer is free",
  { timeout: 10000 },
  async (t) => {
    const reserving = deferred<void>();
    const resume = deferred<void>();
    let writes = 0;
    const groups: number[] = [];
    const f = await world(t, {
      async fault(point) {
        if (point === "journal.write.after") writes++;
        if (point !== "journal.sync.before") return;
        groups.push(writes);
        writes = 0;
        if (groups.length === 2) {
          reserving.resolve();
          await resume.promise;
        }
      },
    });
    const workers = [worker("base"), worker("child", ["base"])];
    accepted(
      await f.runtime.execute({ requestId: "team", command: { kind: "create", workers } }, caller),
    );
    await reserving.promise;
    // During the reservation sync the public projection still shows two queued jobs.
    const stops = ["base", "child"].map((id) => f.runtime.execute(stopQueued(id), caller));
    resume.resolve();
    const [first, second] = await Promise.all(stops);
    accepted(first);
    accepted(second);
    assert.equal(second.revision, first.revision + 1);
    assert.deepEqual(groups.slice(2, 4), [1, 1]);
    const { results } = await f.runtime.wait({}, caller);
    assert.equal(results.length, 2);
    for (const result of results)
      assert.deepEqual(result.execution, {
        phase: "ended",
        reason: "cancelled",
        cleanup: "confirmed",
      });
    assert.equal(
      f.backend.launches.some((launch) => launch.ref.worker === "child"),
      false,
    );
  },
);

test("a coordinator steer can finish a group of queued stops without holding the next input", async (t) => {
  let writes = 0;
  const groups: number[] = [];
  const f = await world(t, {
    execution: false,
    fault(point) {
      if (point === "journal.write.after") writes++;
      if (point === "journal.directory-sync.after") {
        groups.push(writes);
        writes = 0;
      }
    },
  });
  const ids = Array.from({ length: 10 }, (_, i) => "job-" + i);
  accepted(
    await f.runtime.execute(
      {
        requestId: "create",
        command: { kind: "create", workers: ["base", ...ids].map((id) => worker(id)) },
      },
      caller,
    ),
  );
  const steer = (id: string) => ({
    requestId: id,
    command: { ...sendInput(id).command, kind: "steer" },
  });
  const stops = ids.map((id) => stopQueued(id));
  const requests = [
    ...stops.slice(0, 8),
    steer("one"),
    steer("two"),
    ...stops.slice(8),
    sendInput("three"),
    steer("four"),
  ].map((input, i) => ({ ...input, expectedRevision: i + 1 }));
  const responses = await Promise.all(requests.map((input) => f.runtime.execute(input, caller)));
  for (const [i, receipt] of responses.entries()) {
    accepted(receipt);
    assert.equal(receipt.revision, i + 2);
  }
  assert.deepEqual(groups, [1, 9, 1, 2, 1, 1]);
  const state = await f.status();
  assert.deepEqual(
    Object.values(state.inbox)
      .filter((m) => m.kind === "steer")
      .map((m) => m.id),
    ["one", "two", "three", "four"],
  );
  assert.deepEqual(await f.runtime.execute(requests[8], caller), responses[8]);
  const next = steer("five");
  const mixed = await Promise.all([
    f.runtime.execute(stopQueued(ids[0], "again"), caller),
    f.runtime.execute(next, { ...caller, run: "other" }),
    f.runtime.execute(stopQueued(ids[1], "last"), caller),
    f.runtime.execute({ ...next, expectedRevision: state.revision + 1 }, caller),
    f.runtime.execute(next, caller),
  ]);
  assert.deepEqual(
    mixed.map((r) => [r.revision, r.status === "accepted" ? r.status : r.error.code]),
    [
      [16, "accepted"],
      [16, "capability_denied"],
      [17, "accepted"],
      [17, "conflict"],
      [18, "accepted"],
    ],
  );
  assert.deepEqual((await f.status()).inbox.five.target, ref("base"));
});

test("a rejected queued stop cannot consume another caller's revision or reuse its request ID", async (t) => {
  const f = await world(t, { execution: false });
  accepted(await f.runtime.execute(createBase, caller));
  const first = stopQueued("base", "first");
  const second = stopQueued("base", "second");
  const replies = await Promise.all([
    f.runtime.execute(first, caller),
    f.runtime.execute({ ...second, expectedRevision: 1 }, caller),
    f.runtime.execute(second, { ...caller, run: "elsewhere" }),
    f.runtime.execute(first, caller),
    f.runtime.execute({ ...first, expectedRevision: 2 }, caller),
    f.runtime.execute({ ...second, expectedRevision: 2 }, caller),
  ]);
  assert.deepEqual(
    replies.map((r) => [r.revision, r.status === "accepted" ? r.status : r.error.code]),
    [
      [2, "accepted"],
      [2, "conflict"],
      [2, "capability_denied"],
      [2, "accepted"],
      [2, "conflict"],
      [3, "accepted"],
    ],
  );
  assert.deepEqual(replies[0], replies[3]);
  const status = await f.status();
  assert.equal(status.cancelled[assignmentKey(ref("base"))].requestId, "second");
  assert.deepEqual(Object.keys(status.receipts), ["create", "first", "second"]);
});

for (const point of ["journal.write.after", "journal.directory-sync.after"]) {
  test("uncertain queued cancellation at " + point + " publishes no prefix", async (t) => {
    let armed = false,
      written = 0;
    const f = await world(t, {
      execution: false,
      expectFence: true,
      fault(at) {
        if (!armed) return;
        if (at === "journal.write.after") written++;
        if (at === point && written >= 2) throw new Error("Injected cancellation failure");
      },
    });
    accepted(await f.runtime.execute(createBase, caller));
    let committed = 0;
    f.runtime.subscribe({}, caller, (e) => {
      if (e.kind === "committed") committed++;
    });
    armed = true;
    const requests = ["one", "two", "three"].map((id) => stopQueued("base", id));
    const replies = await Promise.all(requests.map((input) => f.runtime.execute(input, caller)));
    for (const reply of replies) {
      assert.equal(reply.status, "rejected");
      assert.equal(reply.error.code, "commit_unknown");
      assert.equal(reply.revision, 1);
    }
    assert.equal(committed, 0);
    await assert.rejects(f.runtime.close(), { code: "commit_unknown" });
    const inspection = await inspectStore(f.directory);
    assert(inspection.owner);
    assert.equal(written, point === "journal.write.after" ? 2 : 3);
    assert.deepEqual(
      inspection.frames.slice(1).map((frame) => frame.record.requestId),
      requests.slice(0, written).map((input) => input.requestId),
    );
  });
}

test("large input text keeps its own turn without truncation", async (t) => {
  const batches: number[] = [];
  let writes = 0;
  const f = await world(t, {
    execution: false,
    fault(point) {
      if (point === "journal.write.after") writes++;
      if (point === "journal.directory-sync.after") {
        batches.push(writes);
        writes = 0;
      }
    },
  });
  accepted(await f.runtime.execute(createBase, caller));
  const requests = ["first", "10", "2", "large", "__proto__", "last"].map(sendInput);
  const text = "🍬".repeat(128 * 1024);
  requests[3].command.text = text;
  for (const receipt of await Promise.all(
    requests.map((input) => f.runtime.execute(input, caller)),
  ))
    accepted(receipt);
  assert.deepEqual(batches, [1, 1, 2, 1, 2]);
  const state = await f.status();
  assert.equal(state.inbox.large.text, text);
  for (const { requestId } of requests) assert(Object.hasOwn(state.receipts, requestId));
});

test("a failed steering plan preserves exact retries, individual errors and cancellation order", async (t) => {
  const f = await world(t, { execution: false });
  accepted(await f.runtime.execute(createBase, caller));
  const first = sendInput("first");
  const inputs = [
    sendInput("lead"),
    first,
    { ...sendInput("stale"), expectedRevision: 2 },
    first,
    { ...sendInput("changed"), requestId: "first" },
    { ...first, requestId: "duplicate" },
    { ...sendInput("next"), expectedRevision: 3 },
    { requestId: "cancel", command: { kind: "cancel", scope: "run" } },
    sendInput("late"),
    sendInput("later"),
  ];
  const replies = await Promise.all(inputs.map((input) => f.runtime.execute(input, caller)));
  assert.deepEqual(
    replies.map((r) => [r.revision, r.status === "accepted" ? r.status : r.error.code]),
    [
      [2, "accepted"],
      [3, "accepted"],
      [3, "conflict"],
      [3, "accepted"],
      [3, "conflict"],
      [3, "conflict"],
      [4, "accepted"],
      [5, "accepted"],
      [5, "conflict"],
      [5, "conflict"],
    ],
  );
  assert.deepEqual(replies[3], replies[1]);
  assert.deepEqual(Object.keys((await f.status()).inbox), [
    "create/base/initial",
    "lead",
    "first",
    "next",
  ]);
});

test(
  "only authorized sends steer the new assignment after a follow-up",
  { timeout: 10_000 },
  async (t) => {
    const f = await world(t);
    accepted(await f.runtime.execute(createBase, caller));
    await f.backend.complete(ref("base"));
    await f.runtime.wait({}, caller);
    const unknown = sendInput("unknown");
    unknown.command.worker = "unknown";
    const [ignored, follow, next] = await Promise.all([
      f.runtime.execute(unknown, caller),
      f.runtime.execute(sendInput("follow"), caller),
      f.runtime.execute(sendInput("next"), caller),
    ]);
    assert.equal(ignored.status, "rejected");
    accepted(follow);
    accepted(next);
    assert.equal(follow.messageAction, "follow_up");
    assert.equal(next.messageAction, "steer");
    const second = ref("base", 2);
    assert.deepEqual(next.assignments, [second]);
    const run = await f.backend.waitStarted(second);
    assert(run.launch.initialMessages.some((message) => message.id === "next"));
    const [lead, denied, ok] = await Promise.all([
      f.runtime.execute(sendInput("lead"), caller),
      f.runtime.execute(sendInput("wrong-run"), { ...caller, run: "other" }),
      f.runtime.execute(sendInput("__proto__"), caller),
    ]);
    accepted(lead);
    assert.equal(denied.status, "rejected");
    assert.equal(denied.error.code, "capability_denied");
    accepted(ok);
    await f.backend.waitInput("__proto__");
    assert(!Object.hasOwn((await f.status()).inbox, "wrong-run"));
    await f.backend.complete(second);
    await f.runtime.wait({}, caller);
  },
);

for (const point of ["journal.write.after", "journal.directory-sync.after"]) {
  test("uncertain steering at " + point + " fences the whole group without retry", async (t) => {
    let armed = false;
    let written = 0;
    const f = await world(t, {
      execution: false,
      expectFence: true,
      fault(at) {
        if (!armed) return;
        if (at === "journal.write.after") written++;
        if (at === point && written >= 2) throw new Error("Injected steering failure");
      },
    });
    accepted(await f.runtime.execute(createBase, caller));
    let published = 0;
    f.runtime.subscribe({}, caller, (event) => {
      if (event.kind === "committed") {
        published++;
        armed = true;
      }
    });
    const inputs = ["a", "b", "c"].map(sendInput);
    const [first, ...replies] = await Promise.all(
      [sendInput("first"), ...inputs].map((input) => f.runtime.execute(input, caller)),
    );
    accepted(first);
    for (const receipt of replies) {
      assert.equal(receipt.status, "rejected");
      assert.equal(receipt.error.code, "commit_unknown");
      assert.equal(receipt.revision, 2);
    }
    assert.equal(published, 1);
    await assert.rejects(f.runtime.close(), { code: "commit_unknown" });
    const inspection = await inspectStore(f.directory);
    assert(inspection.owner);
    assert.equal(written, point === "journal.write.after" ? 2 : 3);
    assert.deepEqual(
      inspection.frames.slice(2).map((frame) => frame.record.requestId),
      inputs.slice(0, written).map((input) => input.requestId),
    );
  });
}

async function burstDuringStart(
  t: TestContext,
  fixture: Awaited<ReturnType<typeof world>>,
  ids: string[],
  input: BackendHandle["input"],
  queuesInputsSynchronously?: true,
) {
  const entering = deferred<void>();
  const resume = deferred<void>();
  const { backend, runtime } = fixture;
  const start = backend.start.bind(backend);
  const startQueue: typeof backend.start = async (...args) => ({
    ...(await start(...args)),
    queuesInputsSynchronously,
    input,
  });
  t.mock.method(backend, "start", startQueue);
  backend.startHook = async () => {
    entering.resolve();
    await resume.promise;
  };
  accepted(await runtime.execute(createBase, caller));
  try {
    await entering.promise;
    for (const id of ids) accepted(await runtime.execute(sendInput(id), caller));
  } finally {
    resume.resolve();
  }
}

for (const local of [false, true]) {
  test(
    local
      ? "a local queue flushes ordered receipts around uncertain and undelivered inputs"
      : "a transport without a local queue commits each receipt before the next call",
    { timeout: 10_000 },
    async (t) => {
      const f = await world(t);
      const ids = ["one", "two", "lost", "three", "four", "refused", "five"];
      const sent: string[] = [];
      const committed: string[] = [];
      const priorReceipts: number[] = [];
      const complete = deferred<void>();
      t.after(
        f.runtime.subscribe({}, caller, (event) => {
          if (event.kind !== "committed") return;
          const change = event.transition;
          if (
            change.kind === "inbox_not_delivered" ||
            (change.kind === "inbox_state" &&
              change.state !== "dispatch_intent" &&
              ids.includes(change.messageId))
          ) {
            committed.push(change.messageId);
            if (change.messageId === "five") complete.resolve();
          }
        }),
      );
      await burstDuringStart(
        t,
        f,
        ids,
        async ({ id }) => {
          sent.push(id);
          priorReceipts.push(committed.length);
          if (id === "lost") throw new Error("Injected transport failure");
          return { status: id === "refused" ? "undelivered" : "transport_queued" };
        },
        local ? true : undefined,
      );
      await complete.promise;
      assert.deepEqual(sent, ids);
      assert.deepEqual(committed, ids);
      assert.deepEqual(priorReceipts, local ? [0, 0, 0, 3, 3, 3, 6] : [0, 1, 2, 3, 4, 5, 6]);
      await f.backend.complete(ref("base"));
      await f.runtime.wait({}, caller);
      await f.reopen();
      const { inbox } = await f.status();
      assert.deepEqual(
        ids.map((id) => inbox[id].state),
        [
          "transport_queued",
          "transport_queued",
          "uncertain",
          "transport_queued",
          "transport_queued",
          "recorded",
          "transport_queued",
        ],
      );
      for (const id of ids)
        assert.equal(
          inbox[id].attempts.filter((attempt) => attempt.state === "dispatch_intent").length,
          1,
        );
    },
  );
}

test(
  "cancelling a local queue keeps the sent receipt and returns remaining intents",
  { timeout: 10_000 },
  async (t) => {
    const f = await world(t);
    const sent: string[] = [];
    await burstDuringStart(
      t,
      f,
      ["first", "second", "third"],
      async ({ id }) => {
        sent.push(id);
        if (id === "first")
          accepted(
            await f.runtime.execute(
              { requestId: "stop", command: { kind: "cancel", scope: "run" } },
              caller,
            ),
          );
        return { status: "transport_queued" };
      },
      true,
    );
    await f.runtime.wait({}, caller);
    await f.reopen();
    assert.deepEqual(sent, ["first"]);
    const { inbox } = await f.status();
    assert.equal(inbox.first.state, "transport_queued");
    for (const id of ["second", "third"]) {
      assert.equal(inbox[id].state, "recorded");
      assert.deepEqual(
        inbox[id].attempts.map((a) => a.state),
        ["dispatch_intent"],
      );
    }
  },
);

for (const point of ["journal.write.after", "journal.directory-sync.after"]) {
  test(
    "a failed local queue receipt at " + point + " fences later handoffs",
    { timeout: 10_000 },
    async (t) => {
      const sent: string[] = [];
      const published: string[] = [];
      const injected = deferred<void>();
      let written = 0;
      const f = await world(t, {
        expectFence: true,
        fault(at) {
          if (!sent.length) return;
          if (at === "journal.write.after") written++;
          if (at === point && written >= 2) {
            injected.resolve();
            throw new Error("Injected transport receipt failure");
          }
        },
      });
      const ids = Array.from({ length: 35 }, (_, i) => "queue-" + i);
      t.after(
        f.runtime.subscribe({}, caller, (event) => {
          if (
            event.kind === "committed" &&
            event.transition.kind === "inbox_state" &&
            event.transition.state === "transport_queued"
          )
            published.push(event.transition.messageId);
        }),
      );
      await burstDuringStart(
        t,
        f,
        ids,
        async ({ id }) => {
          sent.push(id);
          return { status: "transport_queued" };
        },
        true,
      );
      await injected.promise;
      await assert.rejects(f.runtime.close(), { code: "commit_unknown" });
      assert.deepEqual(published, []);
      assert.deepEqual(sent, ids.slice(0, 32));
      const inspection = await inspectStore(f.directory);
      assert(inspection.owner);
      assert.equal(written, point === "journal.write.after" ? 2 : 32);
      const receipts = inspection.frames.flatMap(({ record: { transition } }) =>
        transition.kind === "inbox_state" && transition.state === "transport_queued"
          ? [transition.messageId]
          : [],
      );
      assert.deepEqual(receipts, sent.slice(0, written));
    },
  );
}

test(
  "a burst of live inputs reaches the backend in order with independent consumption evidence",
  { timeout: 10_000 },
  async (t) => {
    const f = await world(t);
    accepted(await f.runtime.execute(createBase, caller));
    const active = await f.backend.waitStarted(ref("base"));
    const ids = Array.from({ length: 19 }, (_, i) => "burst-" + i);
    const receipts = await Promise.all(
      ids.map((id, i) => {
        const request = sendInput(id);
        if (i % 2) request.command.kind = "steer";
        return f.runtime.execute(request, caller);
      }),
    );
    for (const receipt of receipts) accepted(receipt);
    await Promise.all(ids.map((id) => f.backend.waitInput(id)));
    assert.deepEqual(active.messages.slice(-ids.length), ids);
    const state = await f.status();
    for (const id of ids) {
      assert.equal(state.inbox[id].state, "consumed");
      assert.equal(
        state.inbox[id].attempts.filter((entry) => entry.state === "dispatch_intent").length,
        1,
      );
      assert(state.inbox[id].attempts.at(-1)?.checkpoint);
    }
    await f.backend.complete(ref("base"));
    await f.runtime.wait({}, caller);
  },
);

test(
  "scripted execution retains outcome and checkpoint before cleanup and releases dependencies after settlement",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "create",
          command: { kind: "create", workers: [worker("base"), worker("audit", ["base"])] },
        },
        caller,
      ),
    );
    await fixture.backend.waitStarted(ref("base"));
    assert.equal(fixture.backend.launches.length, 1);
    await fixture.backend.complete(ref("base"), "Immutable predecessor summary");
    const audit = await fixture.backend.waitStarted(ref("audit"));
    assert.deepEqual(
      audit.launch.brief.dependencies.map((entry) => entry.result.summary),
      ["Immutable predecessor summary"],
    );
    const beforeAudit = await fixture.status();
    const baseAttempt = Object.values(beforeAudit.attempts).find(
      (attempt) => attempt.attempt.ref.worker === "base",
    );
    assert(baseAttempt?.outcomeArtifact);
    assert.equal(baseAttempt.cleanup?.status, "stopped");
    assert(beforeAudit.sessions.base);
    await fixture.backend.complete(ref("audit"));
    const result = await fixture.runtime.wait({}, caller);
    assert.equal(result.status, "settled");
    assert.equal(result.results.length, 2);
    assert(
      result.results.every(
        (assignment) =>
          assignment.execution.phase === "ended" && assignment.execution.cleanup === "confirmed",
      ),
    );
    assert(result.results.every((assignment) => assignment.usage.complete));
    assert.equal(Object.keys((await fixture.status()).outbox).length, 2);
  },
);

test(
  "send steers pending work and follows up on completion, including after receipt replay",
  { timeout: 10_000 },
  async (t) => {
    const f = await world(t);
    const launch = {
      requestId: "start",
      command: {
        kind: "launch",
        workers: [
          { agent: "fixture", task: "First task" },
          { ...worker("next"), after: ["fixture"] },
        ],
      },
    };
    accepted(await f.runtime.execute(launch, caller));
    await f.backend.waitStarted(ref("fixture"));
    const send = {
      requestId: "live",
      command: { kind: "send", worker: "fixture", text: "Check the parser" },
    };
    const active = await f.runtime.execute(send, caller);
    accepted(active);
    assert.equal(active.messageAction, "steer");
    assert.deepEqual(active.assignments, [ref("fixture")]);
    await f.backend.waitInput("live/send");
    const queued = await f.runtime.execute(
      {
        requestId: "queued",
        command: { ...send.command, worker: "next", messageId: "for-next" },
      },
      caller,
    );
    accepted(queued);
    assert.equal(queued.messageAction, "steer");
    await f.backend.complete(ref("fixture"));
    const next = await f.backend.waitStarted(ref("next"));
    assert(next.launch.initialMessages.some((message) => message.id === "for-next"));
    await f.backend.complete(ref("next"));
    await f.runtime.wait({}, caller);
    await f.reopen();
    assert.deepEqual(await f.runtime.execute(send, caller), active);
    const follow = { ...send, requestId: "later" };
    const followReceipt = await f.runtime.execute(follow, caller);
    accepted(followReceipt);
    assert.equal(followReceipt.messageAction, "follow_up");
    assert.deepEqual(followReceipt.assignments, [ref("fixture", 2)]);
    assert((await f.backend.waitStarted(ref("fixture", 2))).launch.continuation);
    assert.deepEqual(await f.runtime.execute(follow, caller), followReceipt);
    await f.backend.complete(ref("fixture", 2));
    await f.runtime.wait({}, caller);
    assert.equal((await f.status()).latest.fixture, 2);
  },
);

test(
  "two exact predecessor assignments reach the downstream brief and continuation keeps prior messages",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    const first = await fixture.backend.waitStarted(ref("base"));
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "follow",
          command: {
            kind: "follow_up",
            worker: "base",
            messageId: "base-message-2",
            text: "Second assignment",
          },
        },
        caller,
      ),
    );
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "audit",
          command: { kind: "add", workers: [worker("audit", [ref("base", 1), ref("base", 2)])] },
        },
        caller,
      ),
    );
    await fixture.backend.complete(ref("base"), "first summary");
    const second = await fixture.backend.waitStarted(ref("base", 2));
    assert(second.launch.continuation);
    assert(second.messages.includes(first.launch.initialMessages[0].id));
    assert(second.messages.includes("base-message-2"));
    assert.deepEqual(
      second.launch.brief.dependencies.map((entry) => entry.result.summary),
      ["first summary"],
    );
    await fixture.backend.complete(ref("base", 2), "second summary");
    const audit = await fixture.backend.waitStarted(ref("audit"));
    assert.deepEqual(
      audit.launch.brief.dependencies.map((entry) => entry.result.summary),
      ["first summary", "second summary"],
    );
    assert.notEqual(
      audit.launch.brief.dependencies[0].artifact.digest,
      audit.launch.brief.dependencies[1].artifact.digest,
    );
    await fixture.backend.complete(ref("audit"));
    await fixture.runtime.wait({}, caller);
  },
);

test(
  "next wait includes an earlier running assignment when a later follow-up is queued",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    await fixture.backend.waitStarted(ref("base"));
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "follow",
          command: {
            kind: "follow_up",
            worker: "base",
            messageId: "message-2",
            text: "Second assignment",
          },
        },
        caller,
      ),
    );
    await assert.rejects(
      fixture.runtime.wait({ workers: ["missing"], next: true }, caller),
      /Unknown worker/,
    );
    await assert.rejects(
      fixture.runtime.wait({ targets: [ref("base", 3)], next: true }, caller),
      /Unknown wait target/,
    );
    assert.equal(
      (await fixture.runtime.wait({ workers: [], next: true }, caller)).status,
      "nothing_pending",
    );
    const captured = await fixture.runtime.wait({ next: true }, caller, AbortSignal.abort());
    assert.deepEqual(captured.targets, [ref("base"), ref("base", 2)]);
    const repeated = await fixture.runtime.wait(
      { next: true, workers: ["base", "base"] },
      caller,
      AbortSignal.abort(),
    );
    assert.deepEqual(repeated.targets, captured.targets);
    const waiting = fixture.runtime.wait({ workers: ["base"], next: true }, caller);
    await fixture.runtime.query({ kind: "status" }, caller);
    await fixture.backend.complete(ref("base"));
    const result = await waiting;
    assert.deepEqual(result.targets, [ref("base"), ref("base", 2)]);
    assert.deepEqual(
      result.results.map((entry) => entry.ref),
      [ref("base")],
    );
    await fixture.backend.complete(ref("base", 2));
    await fixture.runtime.wait({}, caller);
    assert.equal((await fixture.runtime.wait({ next: true }, caller)).status, "nothing_pending");
  },
);

test(
  "ordinary wait captures exact targets and aborting a wait leaves work running",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    await fixture.backend.waitStarted(ref("base"));
    const ordinary = fixture.runtime.wait({ workers: ["base"] }, caller);
    const signal = new AbortController();
    const aborted = fixture.runtime.wait({ next: true }, caller, signal.signal);
    await fixture.runtime.query({ kind: "status" }, caller);
    signal.abort();
    assert.equal((await aborted).status, "aborted");
    const afterAbort = await fixture.status();
    assert(
      ["preparing", "running"].includes(
        afterAbort.assignments[assignmentKey(ref("base"))].execution.phase,
      ),
    );
    assert.equal(Object.hasOwn(afterAbort.cancelled, assignmentKey(ref("base"))), false);
    assert.equal(fixture.backend.runs.get(assignmentKey(ref("base")))?.stopCount, 0);
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "follow",
          command: {
            kind: "follow_up",
            worker: "base",
            messageId: "message-2",
            text: "Later work",
          },
        },
        caller,
      ),
    );
    await fixture.backend.complete(ref("base"));
    assert.deepEqual((await ordinary).targets, [ref("base")]);
    await fixture.backend.complete(ref("base", 2));
    await fixture.runtime.wait({}, caller);
  },
);

test(
  "active steer consumption requires a saved entry and handled transport alone remains unconsumed",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    await fixture.backend.waitStarted(ref("base"));
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "steer",
          command: {
            kind: "steer",
            worker: "base",
            messageId: "steer-1",
            text: "Check this input",
          },
        },
        caller,
      ),
    );
    await fixture.backend.waitInput("steer-1");
    let state = await fixture.status();
    assert.equal(state.inbox["steer-1"].state, "consumed");
    assert(state.inbox["steer-1"].attempts.at(-1)?.checkpoint);
    fixture.backend.consumeInputs = false;
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "handled",
          command: {
            kind: "steer",
            worker: "base",
            messageId: "steer-2",
            text: "Transport accepts this only",
          },
        },
        caller,
      ),
    );
    await fixture.backend.waitInput("steer-2");
    await fixture.backend.complete(ref("base"));
    await fixture.runtime.wait({}, caller);
    state = await fixture.status();
    assert.equal(state.inbox["steer-2"].state, "transport_handled");
    assert.equal(
      state.inbox["steer-2"].attempts.some((attempt) => attempt.state === "consumed"),
      false,
    );
  },
);

test(
  "worker cancellation stops active work once and cancels queued follow-ups without launching them",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    const active = await fixture.backend.waitStarted(ref("base"));
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "follow",
          command: {
            kind: "follow_up",
            worker: "base",
            messageId: "message-2",
            text: "Queued work",
          },
        },
        caller,
      ),
    );
    const request = {
      requestId: "cancel",
      command: { kind: "cancel", scope: "worker", worker: "base" },
    };
    const cancelled = await fixture.runtime.execute(request, caller);
    accepted(cancelled);
    assert.deepEqual(await fixture.runtime.execute(request, caller), cancelled);
    const waiting = await fixture.runtime.wait({ targets: [ref("base"), ref("base", 2)] }, caller);
    assert.equal(waiting.results.length, 2);
    assert(
      waiting.results.every(
        (entry) =>
          entry.execution.phase === "ended" &&
          entry.execution.reason === "cancelled" &&
          entry.execution.cleanup === "confirmed",
      ),
    );
    assert.equal(active.stopCount, 1);
    assert.equal(fixture.backend.launches.length, 1);
    assert.equal(
      waiting.results.find((entry) => entry.ref.assignment === 2)?.usage.total?.input,
      0,
    );
  },
);

test(
  "cancellation is accepted while preparation waits outside the command serializer",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    const entered = deferred<void>();
    fixture.workspace.prepareHook = async (request, signal) => {
      entered.resolve();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new PreparationFailure("Cancelled during fixture preparation", {
        cleanup: {
          status: "stopped",
          ownerEpoch: request.ownerEpoch,
          identities: [],
          evidence: [],
        },
        artifacts: [],
      });
    };
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    await entered.promise;
    accepted(
      await fixture.runtime.execute(
        { requestId: "cancel", command: { kind: "cancel", scope: "run" } },
        caller,
      ),
    );
    const result = await fixture.runtime.wait({}, caller);
    assert.equal(result.results[0].execution.phase, "ended");
    assert.equal(result.results[0].execution.reason, "cancelled");
    assert.equal(result.results[0].usage.total?.input, 0);
    assert.equal(fixture.backend.launches.length, 0);
  },
);

test(
  "runtime failure stops preparation without inventing a cancellation or blocking settlement",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    const preparing = deferred<void>();
    fixture.workspace.prepareHook = async (request, signal) => {
      if (request.ref.worker !== "dependent") return;
      preparing.resolve();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new PreparationFailure("Preparation stopped after runtime failure", {
        cleanup: {
          status: "stopped",
          ownerEpoch: request.ownerEpoch,
          identities: [],
          evidence: [],
        },
        artifacts: [],
      });
    };
    fixture.workspace.releaseHook = async (prepared) => {
      if (prepared.identity !== assignmentKey(ref("base"))) return;
      await preparing.promise;
      throw new Error("Workspace release failed after settlement");
    };
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "create",
          command: { kind: "create", workers: [worker("base"), worker("dependent", ["base"])] },
        },
        caller,
      ),
    );
    await fixture.backend.complete(ref("base"));
    const waiting = await fixture.runtime.wait({}, caller);
    assert.equal(waiting.status, "settled");
    assert.deepEqual(
      waiting.results.map((result) => [
        result.ref.worker,
        result.execution.phase === "ended" ? result.execution.reason : result.execution.phase,
      ]),
      [
        ["base", "completed"],
        ["dependent", "failed"],
      ],
    );
    const state = await fixture.status();
    assert.deepEqual(state.cancelled, {});
    assert.equal(fixture.backend.launches.length, 1);
    assert.equal(
      state.attempts[`${assignmentKey(ref("dependent"))}/attempt/1`].outcome?.reason,
      "failed",
    );
    assert.equal((await fixture.runtime.close()).status, "owner_unconfirmed");
    assert.equal(fixture.runtime.diagnostics().length, 1);
    assert.match(
      fixture.runtime.diagnostics()[0].message,
      /Workspace release failed after settlement/,
    );
  },
);

test(
  "shutdown during preparation retains a failed result without an accepted cancellation",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    const preparing = deferred<void>();
    fixture.workspace.prepareHook = async (request, signal) => {
      preparing.resolve();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new PreparationFailure("Preparation stopped during shutdown", {
        cleanup: {
          status: "stopped",
          ownerEpoch: request.ownerEpoch,
          identities: [],
          evidence: [],
        },
        artifacts: [],
      });
    };
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    await preparing.promise;
    assert.equal((await fixture.runtime.close()).status, "closed");
    const state = await fixture.status();
    assert.deepEqual(state.cancelled, {});
    assert.deepEqual(state.results[assignmentKey(ref("base"))].result.execution, {
      phase: "ended",
      reason: "failed",
      cleanup: "confirmed",
    });
    assert.deepEqual(fixture.runtime.diagnostics(), []);
  },
);

test(
  "unconfirmed cleanup retains workspace resources and capacity and blocks explicit continuation",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    fixture.backend.unconfirmedCleanup = true;
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "create",
          command: {
            kind: "create",
            workers: [worker("base"), worker("other")],
            config: { execution: { maxConcurrent: 1 } },
          },
        },
        caller,
      ),
    );
    await fixture.backend.waitStarted(ref("base"));
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "cancel",
          command: { kind: "cancel", scope: "assignment", worker: "base", assignment: 1 },
        },
        caller,
      ),
    );
    const result = await fixture.runtime.wait({ targets: [ref("base")] }, caller);
    assert.deepEqual(result.results[0].execution, {
      phase: "ended",
      reason: "interrupted",
      cleanup: "unconfirmed",
    });
    const state = await fixture.status();
    assert.equal(state.assignments[assignmentKey(ref("other"))].execution.phase, "queued");
    assert.equal(fixture.backend.launches.length, 1);
    assert.equal(fixture.workspace.resources.size, 1);
    assert.equal(fixture.workspace.released.length, 0);
    const sent = await fixture.runtime.execute(
      {
        requestId: "send",
        command: { kind: "send", worker: "base", text: "Try again" },
      },
      caller,
    );
    assert(sent.status === "rejected");
    assert.equal(sent.error.code, "owner_unconfirmed");
    const continued = await fixture.runtime.execute(
      {
        requestId: "continue",
        command: {
          kind: "continue",
          worker: "base",
          messageId: "continue-input",
          text: "Try again",
        },
      },
      caller,
    );
    assert.equal(continued.status, "rejected");
    assert.equal((await fixture.runtime.close()).status, "owner_unconfirmed");
  },
);

test(
  "background only changes attachment and unavailable backends reject before preparation",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    const unsupported = await fixture.runtime.execute(
      {
        requestId: "unsupported",
        command: { kind: "create", workers: [{ ...worker("base"), backend: "process" }] },
      },
      caller,
    );
    assert.equal(unsupported.status, "rejected");
    assert.equal(fixture.workspace.prepared.length, 0);
    assert.equal(Object.keys((await fixture.status()).workers).length, 0);
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    const active = await fixture.backend.waitStarted(ref("base"));
    accepted(
      await fixture.runtime.execute(
        { requestId: "background", command: { kind: "background" } },
        caller,
      ),
    );
    assert.equal((await fixture.status()).attachment, "background");
    assert.equal(fixture.backend.launches.length, 1);
    assert.equal(active.stopCount, 0);
    await fixture.backend.complete(ref("base"));
    await fixture.runtime.wait({}, caller);
  },
);

test(
  "missing attempt usage remains unknown even when execution completes",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    fixture.backend.missingUsage = true;
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    await fixture.backend.complete(ref("base"));
    const result = await fixture.runtime.wait({}, caller);
    assert.equal(result.results[0].usage.complete, false);
    assert.equal(result.results[0].usage.total, null);
    assert.equal(result.results[0].usage.missingAttempts?.length, 1);
  },
);

test(
  "offline completion survives reopen and parent delivery is separate from checkpoint consumption",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    await fixture.backend.complete(ref("base"));
    await fixture.runtime.wait({}, caller);
    const id = `${caller.run}/base/1/completed`;
    assert.equal((await fixture.status()).outbox[id].state, "recorded");
    const observed: string[] = [];
    const checkpoints = new Map<string, ArtifactRef>();
    const notifications: NotificationPort = {
      deduplicates: true,
      async deliver(notice, context) {
        observed.push(notice.id);
        checkpoints.set(
          notice.id,
          await context.artifacts.put(
            Buffer.from(JSON.stringify({ notificationId: notice.id, entryId: "parent-entry" })),
          ),
        );
        return { status: "delivered" };
      },
    };
    await fixture.reopen({ notifications });
    assert.deepEqual(await fixture.runtime.deliverNotifications(caller), [
      { id, state: "delivered" },
    ]);
    assert.equal((await fixture.status()).outbox[id].state, "delivered");
    assert.deepEqual(await fixture.runtime.deliverNotifications(caller), []);
    const checkpoint = checkpoints.get(id);
    assert(checkpoint);
    await fixture.runtime.recordNotificationConsumption(id, checkpoint, caller);
    await fixture.runtime.recordNotificationConsumption(id, checkpoint, caller);
    assert.equal((await fixture.status()).outbox[id].state, "consumed");
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "follow",
          command: {
            kind: "follow_up",
            worker: "base",
            messageId: "message-2",
            text: "Second assignment",
          },
        },
        caller,
      ),
    );
    await fixture.backend.complete(ref("base", 2));
    await fixture.runtime.wait({}, caller);
    await fixture.runtime.deliverNotifications(caller);
    assert.deepEqual(observed, [id, `${caller.run}/base/2/completed`]);
  },
);

test(
  "closing preserves the notification abort reason and refuses further sends",
  { timeout: 10_000 },
  async (t) => {
    const started = deferred<AbortSignal>();
    let calls = 0;
    const fixture = await world(t, {
      notifications: {
        deduplicates: true,
        async deliver(_notice, { signal }) {
          calls++;
          started.resolve(signal);
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          return { status: "undelivered" };
        },
      },
    });
    accepted(await fixture.runtime.execute(createBase, caller));
    await fixture.backend.complete(ref("base"));
    await fixture.runtime.wait({}, caller);
    const sending = fixture.runtime.deliverNotifications(caller);
    const signal = await started.promise;
    const id = Object.keys((await fixture.status()).outbox)[0];
    const close = fixture.runtime.close();
    assert.deepEqual(await sending, [{ id, state: "uncertain" }]);
    assert.equal((await close).status, "closed");
    assert(signal.aborted);
    assert.throws(() => signal.throwIfAborted(), /Runtime is closing/);
    await assert.rejects(fixture.runtime.deliverNotifications(caller), { code: "conflict" });
    assert.equal(calls, 1);
  },
);

for (const mode of ["full", "targeted"])
  test(
    "closing during a " + mode + " notification claim drains the intent before releasing the owner",
    { timeout: 10_000 },
    async (t) => {
      const fixture = await world(t);
      accepted(
        await fixture.runtime.execute(
          { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
          caller,
        ),
      );
      await fixture.backend.complete(ref("base"));
      await fixture.runtime.wait({}, caller);
      await fixture.runtime.close();
      const syncing = deferred<void>();
      const release = deferred<void>();
      const sent: string[] = [];
      const notifications: NotificationPort = {
        deduplicates: true,
        async deliver(notice) {
          sent.push(notice.id);
          return { status: "delivered" };
        },
      };
      // A host can open an existing run just to drain its outbox, without a backend.
      const runtime = await Runtime.open({
        directory: fixture.directory,
        notifications,
        fault: async (point) => {
          if (point !== "journal.sync.before") return;
          syncing.resolve();
          await release.promise;
        },
      });
      const id = `${caller.run}/base/1/completed`;
      const delivery = runtime.deliverNotifications(
        caller,
        mode === "full" ? {} : { notificationId: id },
      );
      await syncing.promise;
      const closing = runtime.close();
      await new Promise<void>((resolve) => setImmediate(resolve));
      release.resolve();
      const [attempt, shutdown] = await Promise.allSettled([delivery, closing]);
      assert.equal(shutdown.status, "fulfilled");
      assert.deepEqual(sent, []);
      assert.deepEqual(attempt, { status: "fulfilled", value: [{ id, state: "uncertain" }] });
      await fixture.reopen({ notifications });
      assert.equal((await fixture.status()).outbox[id].state, "uncertain");
      assert.deepEqual(await fixture.runtime.deliverNotifications(caller), [
        { id, state: "delivered" },
      ]);
      assert.deepEqual(sent, [id]);
    },
  );

test(
  "a lost parent transport receipt retries the same completion ID without claiming consumption",
  { timeout: 10_000 },
  async (t) => {
    let attempts = 0;
    const parentEntries = new Set<string>();
    const notifications: NotificationPort = {
      deduplicates: true,
      async deliver(notice) {
        attempts++;
        parentEntries.add(notice.id);
        if (attempts === 1)
          throw new Error("Parent recorded the notification, but its reply was lost");
        return { status: "delivered" };
      },
    };
    const fixture = await world(t, { notifications });
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    await fixture.backend.complete(ref("base"));
    await fixture.runtime.wait({}, caller);
    const id = `${caller.run}/base/1/completed`;
    assert.deepEqual(await fixture.runtime.deliverNotifications(caller), [
      { id, state: "uncertain" },
    ]);
    assert.deepEqual(await fixture.runtime.deliverNotifications(caller), [
      { id, state: "delivered" },
    ]);
    assert.equal(parentEntries.size, 1);
    assert.equal(attempts, 2);
    assert.equal((await fixture.status()).outbox[id].state, "delivered");
    assert.equal(
      (await fixture.status()).outbox[id].attempts.filter(
        (attempt) => attempt.state === "dispatch_intent",
      ).length,
      2,
    );
  },
);

test(
  "explicit preparation recovery retains partial workspace evidence without launching a backend",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t, { execution: false });
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    await fixture.runtime.close();
    const store = await DurableStore.open({ directory: fixture.directory });
    const attemptId = `${assignmentKey(ref("base"))}/attempt/1`;
    const originalEpoch = store.owner.epoch;
    const transitions: Transition[] = [
      { kind: "assignment_state", ref: ref("base"), execution: { phase: "preparing" } },
      {
        kind: "attempt_started",
        attempt: {
          id: attemptId,
          ref: ref("base"),
          ordinal: 1,
          backend: "in-process",
          ownerEpoch: originalEpoch,
        },
      },
      {
        kind: "effect_intent",
        effect: { id: `${attemptId}/prepare`, ref: ref("base"), kind: "prepare" },
      },
    ];
    for (const [index, transition] of transitions.entries())
      await store.append({
        requestId: `interrupted-prepare-${index}`,
        payloadDigest: digestValue(transition),
        transition,
      });
    await store.close();
    let reconciliations = 0;
    fixture.workspace.recover = async (request) => {
      reconciliations += 1;
      assert.equal(request.ownerEpoch, originalEpoch);
      const evidence = await request.artifacts.put(
        Buffer.from("Retained helper cleanup and partial workspace"),
      );
      const identity = assignmentKey(request.ref);
      fixture.workspace.resources.add(identity);
      return {
        prepared: {
          cwd: fixture.directory,
          identity,
          artifacts: [evidence],
        },
        cleanup: {
          status: "stopped",
          ownerEpoch: originalEpoch,
          identities: ["preparation-helper"],
          evidence: [evidence],
        },
        artifacts: [evidence],
      };
    };
    await fixture.reopen();
    assert.equal((await fixture.runtime.recover({}, caller))[0].status, "finalizing");
    const waited = await fixture.runtime.wait({}, caller);
    assert.equal(waited.status, "settled");
    assert.equal(reconciliations, 1);
    assert.equal(fixture.backend.launches.length, 0);
    assert.equal(fixture.workspace.captured.length, 0);
    const result = waited.results[0];
    assert.equal(result.execution.phase, "ended");
    if (result.execution.phase === "ended") {
      assert.equal(result.execution.reason, "failed");
      assert.equal(result.execution.cleanup, "confirmed");
    }
    assert(result.artifacts.length > 0);
    await fixture.runtime.close();
    assert.equal(fixture.workspace.resources.size, 0);
    const state = await fixture.status();
    assert.equal(state.attempts[attemptId].cleanup?.ownerEpoch, originalEpoch);
  },
);

for (const prefix of ["reservation", "attempt", "recovery cleanup"] as const) {
  test(
    `recovery releases capacity after a durable ${prefix} without a prepare intent`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await world(t, { execution: false });
      accepted(
        await fixture.runtime.execute(
          {
            requestId: "create",
            command: {
              kind: "create",
              workers: [worker("base"), worker("other")],
              config: { execution: { maxConcurrent: 1 } },
            },
          },
          caller,
        ),
      );
      await fixture.runtime.close();
      const store = await DurableStore.open({ directory: fixture.directory });
      const base = ref("base");
      const attemptId = `${assignmentKey(base)}/attempt/1`;
      const ownerEpoch = store.owner.epoch;
      const transitions: Transition[] = [
        { kind: "assignment_state", ref: base, execution: { phase: "preparing" } },
      ];
      if (prefix !== "reservation")
        transitions.push({
          kind: "attempt_started",
          attempt: { id: attemptId, ref: base, ordinal: 1, backend: "in-process", ownerEpoch },
        });
      if (prefix === "recovery cleanup")
        transitions.push({
          kind: "cleanup_observed",
          attemptId,
          receipt: { status: "stopped", ownerEpoch, identities: [], evidence: [] },
        });
      for (const [index, transition] of transitions.entries())
        await store.append({
          requestId: `prefix-${index}`,
          payloadDigest: digestValue(transition),
          transition,
        });
      await store.close();
      await fixture.reopen();
      fixture.workspace.recover = async () => {
        throw new Error("Unexpected workspace recovery");
      };
      if (prefix === "attempt")
        accepted(
          await fixture.runtime.execute(
            { requestId: "cancel", command: { kind: "cancel", scope: "worker", worker: "base" } },
            caller,
          ),
        );
      assert.equal((await fixture.runtime.recover({}, caller))[0]?.status, "finalizing");
      const [result] = (await fixture.runtime.wait({ targets: [base] }, caller)).results;
      assert.deepEqual(result.execution, {
        phase: "ended",
        reason: prefix === "attempt" ? "cancelled" : "failed",
        cleanup: "confirmed",
      });
      assert.equal(result.usage.complete, true);
      assert.equal(result.usage.total?.input, 0);
      await fixture.backend.waitStarted(ref("other"));
      assert.deepEqual(fixture.workspace.prepared, [assignmentKey(ref("other"))]);
      assert.deepEqual(
        fixture.backend.launches.map((launch) => launch.ref),
        [ref("other")],
      );
      const entry = (await fixture.status()).attempts[attemptId];
      assert.deepEqual(entry.cleanup, {
        status: "stopped",
        ownerEpoch: entry.attempt.ownerEpoch,
        identities: [],
        evidence: [],
      });
      if (prefix !== "reservation") assert.equal(entry.attempt.ownerEpoch, ownerEpoch);
      await fixture.backend.complete(ref("other"));
      await fixture.runtime.wait({}, caller);
      await fixture.reopen();
      assert.deepEqual(await fixture.runtime.recover({}, caller), []);
    },
  );
}

test(
  "recovered in-flight intent is not relaunched and conservatively occupies capacity",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t, { execution: false });
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "create",
          command: {
            kind: "create",
            workers: [worker("base"), worker("other")],
            config: { execution: { maxConcurrent: 1 } },
          },
        },
        caller,
      ),
    );
    await fixture.runtime.close();
    const store = await DurableStore.open({ directory: fixture.directory });
    const attemptId = `${assignmentKey(ref("base"))}/attempt/1`;
    const transitions: Transition[] = [
      { kind: "assignment_state", ref: ref("base"), execution: { phase: "preparing" } },
      {
        kind: "attempt_started",
        attempt: {
          id: attemptId,
          ref: ref("base"),
          ordinal: 1,
          backend: "in-process",
          ownerEpoch: store.owner.epoch,
        },
      },
      {
        kind: "effect_intent",
        effect: { id: `${attemptId}/launch`, ref: ref("base"), kind: "launch" },
      },
    ];
    for (const [index, transition] of transitions.entries())
      await store.append({
        requestId: `historical-${index}`,
        payloadDigest: digestValue(transition),
        transition,
      });
    await store.close();
    await fixture.reopen();
    const status = await fixture.status();
    assert.equal(status.assignments[assignmentKey(ref("base"))].execution.phase, "preparing");
    assert.equal(status.assignments[assignmentKey(ref("other"))].execution.phase, "queued");
    assert.equal(fixture.backend.launches.length, 0);
    assert.equal((await fixture.runtime.recover({}, caller))[0].status, "unavailable");
    fixture.backend.reattach = async () => {
      throw new Error("Backend identity cannot be proven");
    };
    assert.equal((await fixture.runtime.recover({}, caller))[0].status, "uncertain");
    assert.equal(fixture.backend.launches.length, 0);
    assert.equal(
      (await fixture.status()).assignments[assignmentKey(ref("other"))].execution.phase,
      "queued",
    );
    assert.equal((await fixture.runtime.close()).status, "owner_unconfirmed");
  },
);

test(
  "source-numbered backend observations deduplicate before lifecycle validation and reject changed replay",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    const run = await fixture.backend.waitStarted(ref("base"));
    const source = { sourceId: "durable-backend-outbox", ordinal: 1 };
    const started: BackendObservation = {
      kind: "response",
      attemptId: run.launch.attemptId,
      responseId: "response-one",
      status: "started",
    };
    await run.observe(started, source);
    await run.observe(started, source);
    const replayed = await fixture.runtime.query({ kind: "events", since: 0 }, caller);
    if (replayed.kind !== "events") throw new Error("Expected events");
    assert.equal(
      replayed.events.filter(
        (event) =>
          event.kind === "committed" &&
          event.transition.kind === "response_observed" &&
          event.transition.responseId === "response-one" &&
          event.transition.status === "started",
      ).length,
      1,
    );
    await assert.rejects(
      run.observe({ ...started, status: "completed" }, source),
      /different content/,
    );
    await run.observe(
      {
        kind: "usage",
        attemptId: run.launch.attemptId,
        observation: {
          attempt: run.launch.attemptId,
          source: "response-usage",
          kind: "response",
          responseId: "response-one",
          usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, cost: 0.01 },
        },
      },
      { ...source, ordinal: 2 },
    );
    await run.observe({ ...started, status: "completed" }, { ...source, ordinal: 3 });
    const message = run.launch.initialMessages[0];
    const currentCheckpoint = run.checkpoint;
    assert(currentCheckpoint);
    const consumed: BackendObservation = {
      kind: "input_consumed",
      messageId: message.id,
      checkpoint: currentCheckpoint.artifact,
    };
    const attemptsBefore = (await fixture.status()).inbox[message.id].attempts.length;
    await run.observe(consumed, { ...source, ordinal: 4 });
    const consumedRevision = (await fixture.status()).revision;
    await run.observe(consumed, { ...source, ordinal: 4 });
    assert.equal((await fixture.status()).revision, consumedRevision);
    assert.equal((await fixture.status()).inbox[message.id].attempts.length, attemptsBefore);
    await fixture.backend.complete(ref("base"));
    const results = await fixture.runtime.wait({}, caller);
    assert.equal(results.results[0].usage.total?.input, 10);
    const settledRevision = (await fixture.status()).revision;
    await run.observe(started, source);
    assert.equal((await fixture.status()).revision, settledRevision);
    await fixture.reopen();
    const collision = await fixture.runtime.execute(
      {
        requestId: `backend/${JSON.stringify([run.launch.attemptId, source.sourceId, source.ordinal])}`,
        command: { kind: "add", workers: [worker("audit")] },
      },
      caller,
    );
    assert.equal(collision.status, "rejected");
    assert.equal(Object.hasOwn((await fixture.status()).workers, "audit"), false);
  },
);

test(
  "steering before launch augments initial input even when the backend cannot steer live work",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    fixture.backend.capabilities.steer = false;
    const entered = deferred<void>();
    const release = deferred<void>();
    fixture.workspace.prepareHook = async () => {
      entered.resolve();
      await release.promise;
    };
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    await entered.promise;
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "steer",
          command: {
            kind: "steer",
            worker: "base",
            messageId: "before-launch",
            text: "Include this in initial work",
          },
        },
        caller,
      ),
    );
    release.resolve();
    const run = await fixture.backend.waitStarted(ref("base"));
    assert(run.launch.initialMessages.some((message) => message.id === "before-launch"));
    await fixture.backend.complete(ref("base"));
    await fixture.runtime.wait({}, caller);
  },
);

test(
  "steering a backend without live input support is rejected after launch intent freezes its inputs",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    fixture.backend.capabilities.steer = false;
    const entered = deferred<void>();
    const release = deferred<void>();
    fixture.backend.startHook = async () => {
      entered.resolve();
      await release.promise;
    };
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    await entered.promise;
    const receipt = await fixture.runtime.execute(
      {
        requestId: "steer",
        command: {
          kind: "steer",
          worker: "base",
          messageId: "after-launch",
          text: "This cannot be delivered",
        },
      },
      caller,
    );
    assert.equal(receipt.status, "rejected");
    assert.equal(Object.hasOwn((await fixture.status()).inbox, "after-launch"), false);
    release.resolve();
    await fixture.backend.complete(ref("base"));
    await fixture.runtime.wait({}, caller);
  },
);

for (const [access, workspace] of [
  ["read", "shared"],
  ["write", "shared"],
  ["read", "worktree"],
  ["write", "worktree"],
] as const) {
  for (const reason of ["completed", "failed"] as const) {
    test(`${access} workers in ${workspace} mode settle ${reason} without checkout capture`, async (t) => {
      const fixture = await world(t, { access });
      fixture.workspace.captureError = new Error("Checkout keeps changing during capture");
      accepted(
        await fixture.runtime.execute(
          {
            requestId: "create",
            command: { kind: "create", workers: [{ ...worker("base"), workspace }] },
          },
          caller,
        ),
      );
      const run = await fixture.backend.waitStarted(ref("base"));
      const transcript = await run.launch.artifacts.put(Buffer.from("Retained worker transcript"));
      const outcome: BackendOutcome = {
        reason,
        summary: "Completed worker report",
        artifacts: [transcript],
        transcript,
        usage: { expectedAttempts: [run.launch.attemptId], observations: [], complete: false },
      };
      run.outcome = outcome;
      run.done.resolve(outcome);
      const result = (await fixture.runtime.wait({}, caller)).results[0];
      assert.equal(fixture.workspace.captured.length, 0);
      assert.equal(result.summary, outcome.summary);
      assert.deepEqual(result.transcript, transcript);
      assert(result.session);
      assert(result.artifacts.some((artifact) => artifact.digest === transcript.digest));
      assert.deepEqual(result.execution, {
        phase: "ended",
        reason,
        cleanup: "confirmed",
      });
      const state = await fixture.status();
      assert(state.attempts[run.launch.attemptId].prepared);
      assert.deepEqual(state.attempts[run.launch.attemptId].outcome, outcome);
      assert.equal(Object.hasOwn(state.effects, `${run.launch.attemptId}/capture`), false);
      assert.equal(result.snapshot, undefined);
      assert.deepEqual(await fixture.runtime.query({ kind: "changes", ref: ref("base") }, caller), {
        kind: "changes",
        ref: ref("base"),
        source: "unavailable",
        changes: [],
      });
      await fixture.runtime.close();
      assert.deepEqual(fixture.workspace.released, [assignmentKey(ref("base"))]);
      assert.equal(fixture.workspace.resources.size, 0);
    });
  }
}

test(
  "shared writers settle and unblock dependents while another writer keeps running",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    fixture.workspace.captureError = new Error("Checkout keeps changing during capture");
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "create",
          command: {
            kind: "create",
            workers: [worker("base"), worker("other"), worker("audit", ["base"])],
            config: { execution: { maxConcurrent: 2 } },
          },
        },
        caller,
      ),
    );
    await fixture.backend.waitStarted(ref("base"));
    const other = await fixture.backend.waitStarted(ref("other"));
    await fixture.backend.complete(ref("base"));
    const audit = await fixture.backend.waitStarted(ref("audit"));
    const result = (await fixture.runtime.wait({ targets: [ref("base")] }, caller)).results[0];
    assert.deepEqual(result.execution, {
      phase: "ended",
      reason: "completed",
      cleanup: "confirmed",
    });
    assert.equal(result.snapshot, undefined);
    assert.equal(audit.launch.brief.dependencies[0].result.summary, result.summary);
    assert.equal(other.stopCount, 0);
    assert.equal(other.outcome, undefined);
    assert.equal(fixture.workspace.resources.has(assignmentKey(ref("base"))), false);
    assert.equal(fixture.workspace.resources.has(assignmentKey(ref("other"))), true);
    assert.equal(fixture.workspace.captured.length, 0);
    await fixture.backend.complete(ref("other"));
    await fixture.backend.complete(ref("audit"));
    const completed = await fixture.runtime.wait({}, caller);
    assert(
      completed.results.every(
        (result) => result.execution.phase === "ended" && result.execution.reason === "completed",
      ),
    );
    await fixture.runtime.close();
    assert.equal(fixture.workspace.resources.size, 0);
  },
);

for (const access of ["read", "write"] as const) {
  for (const workspace of ["shared", "worktree"] as const) {
    test(`cancelling a ${workspace} ${access} worker preserves its session and cleanup without a checkout observation`, async (t) => {
      const fixture = await world(t, { access });
      accepted(
        await fixture.runtime.execute(
          {
            requestId: "create",
            command: { kind: "create", workers: [{ ...worker("base"), workspace }] },
          },
          caller,
        ),
      );
      const run = await fixture.backend.waitStarted(ref("base"));
      accepted(
        await fixture.runtime.execute(
          {
            requestId: "cancel",
            command: { kind: "cancel", scope: "worker", worker: "base" },
          },
          caller,
        ),
      );
      const result = (await fixture.runtime.wait({}, caller)).results[0];
      assert.deepEqual(result.execution, {
        phase: "ended",
        reason: "cancelled",
        cleanup: "confirmed",
      });
      assert(result.session);
      assert.equal(result.snapshot, undefined);
      assert.equal(fixture.workspace.captured.length, 0);
      assert.equal(
        Object.hasOwn((await fixture.status()).effects, `${run.launch.attemptId}/capture`),
        false,
      );
      await fixture.runtime.close();
      assert.equal(fixture.workspace.resources.size, 0);
    });
  }

  for (const captureState of ["completed", "failed", "diagnostic"] as const) {
    test(`legacy shared ${access} capture recovery retains ${captureState} evidence`, async (t) => {
      const fixture = await world(t, { access, execution: false });
      accepted(
        await fixture.runtime.execute(
          { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
          caller,
        ),
      );
      await fixture.runtime.close();
      const store = await DurableStore.open({ directory: fixture.directory });
      if (captureState === "failed")
        fixture.workspace.captureError = new Error("Legacy capture unavailable");
      if (captureState === "diagnostic")
        fixture.workspace.captureErrors = ["Legacy checkpoint publication interrupted"];
      const attemptId = `${assignmentKey(ref("base"))}/attempt/1`;
      const ownerEpoch = store.owner.epoch;
      const identity: BackendIdentity = { id: "stopped-worker", kind: "in-process", ownerEpoch };
      const evidence = await store.putArtifact(Buffer.from("Retained stopped worker evidence"));
      const prepared: PreparedWorkspace = {
        identity: assignmentKey(ref("base")),
        cwd: fixture.directory,
        artifacts: [evidence],
      };
      fixture.workspace.resources.add(prepared.identity);
      const outcome: BackendOutcome = {
        reason: "completed",
        summary: "Worker completed before capture interruption",
        artifacts: [evidence],
        usage: { expectedAttempts: [attemptId], observations: [], complete: false },
      };
      const artifact = await store.putArtifact(Buffer.from(JSON.stringify(outcome)));
      const transitions: Transition[] = [
        { kind: "assignment_state", ref: ref("base"), execution: { phase: "preparing" } },
        {
          kind: "attempt_started",
          attempt: {
            id: attemptId,
            ref: ref("base"),
            ordinal: 1,
            backend: "in-process",
            ownerEpoch,
          },
        },
        { kind: "workspace_prepared", attemptId, prepared },
        {
          kind: "effect_intent",
          effect: { id: `${attemptId}/launch`, ref: ref("base"), kind: "launch" },
        },
        { kind: "backend_enrolled", attemptId, identity, evidence: [evidence] },
        { kind: "attempt_outcome", attemptId, outcome, artifact },
        { kind: "assignment_state", ref: ref("base"), execution: { phase: "finalizing" } },
        {
          kind: "cleanup_observed",
          attemptId,
          receipt: {
            status: "stopped",
            ownerEpoch,
            identities: [identity.id],
            evidence: [evidence],
          },
        },
        {
          kind: "effect_intent",
          effect: { id: `${attemptId}/capture`, ref: ref("base"), kind: "capture" },
        },
      ];
      for (const [index, transition] of transitions.entries())
        await store.append({
          requestId: `worker-capture-${index}`,
          payloadDigest: digestValue(transition),
          transition,
          artifacts: transitionArtifacts(transition),
        });
      await store.close();
      await fixture.reopen();
      assert.equal((await fixture.runtime.recover({}, caller))[0].status, "finalizing");
      const result = (await fixture.runtime.wait({}, caller)).results[0];
      assert.equal(result.summary, outcome.summary);
      assert.equal(fixture.workspace.captured.length, captureState === "failed" ? 0 : 1);
      assert.equal(
        (await fixture.status()).effects[`${attemptId}/capture`].status,
        captureState === "failed" ? "failed" : "completed",
      );
      assert.equal(
        result.execution.phase === "ended" && result.execution.reason,
        captureState === "failed" ? "failed" : "completed",
      );
      if (captureState === "diagnostic")
        assert.deepEqual(result.finalizationErrors, fixture.workspace.captureErrors);
      await fixture.runtime.close();
      assert.equal(fixture.workspace.resources.size, 0);
    });
  }
}

for (const failure of ["checkpoint", "capture"] as const) {
  test(
    `${failure} errors preserve backend evidence and only requested finalization affects completion`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await world(t);
      accepted(
        await fixture.runtime.execute(
          {
            requestId: "create",
            command: {
              kind: "create",
              workers: [
                { ...worker("base"), workspace: failure === "capture" ? "worktree" : "shared" },
              ],
            },
          },
          caller,
        ),
      );
      const run = await fixture.backend.waitStarted(ref("base"));
      const transcript = await run.launch.artifacts.put(Buffer.from("original transcript"));
      const report = await run.launch.artifacts.put(Buffer.from("original structured report"));
      const outcome: BackendOutcome = {
        reason: "completed",
        summary: "Original backend summary",
        artifacts: [],
        transcript,
        report,
        usage: {
          expectedAttempts: [run.launch.attemptId],
          observations: [
            {
              attempt: run.launch.attemptId,
              source: "original-total",
              kind: "attempt_total",
              usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0.02 },
            },
          ],
          complete: true,
        },
      };
      if (failure === "checkpoint")
        fixture.backend.checkpointError = new Error("checkpoint unavailable");
      else fixture.workspace.captureError = new Error("capture unavailable");
      run.outcome = outcome;
      run.done.resolve(outcome);
      const waiting = await fixture.runtime.wait({}, caller);
      const result = waiting.results[0];
      assert.equal(result.summary, outcome.summary);
      assert.deepEqual(result.transcript, transcript);
      assert.deepEqual(result.report, report);
      assert.equal(result.usage.total?.input, 7);
      assert.deepEqual(result.execution, {
        phase: "ended",
        reason: failure === "checkpoint" ? "failed" : "completed",
        cleanup: "confirmed",
      });
      if (failure === "checkpoint")
        assert(
          result.finalizationErrors?.some((error) => error.includes(`${failure} unavailable`)),
        );
      else assert.equal(result.finalizationErrors, undefined);
      assert.deepEqual((await fixture.status()).attempts[run.launch.attemptId].outcome, outcome);
      if (failure === "capture") {
        const history = await fixture.runtime.query({ kind: "events", since: 0 }, caller);
        assert.equal(history.kind, "events");
        if (history.kind === "events")
          assert.equal(
            history.events.filter(
              (event) =>
                event.kind === "committed" && event.transition.kind === "session_checkpoint",
            ).length,
            1,
          );
        await fixture.runtime.close();
        assert.equal(fixture.workspace.resources.size, 0);
      }
      await fixture.reopen();
      assert.equal(
        (await fixture.status()).results[assignmentKey(ref("base"))].result.summary,
        outcome.summary,
      );
    },
  );
}

test(
  "explicit recovery reattaches the original attempt and replays observations without relaunching or resending uncertain input",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t, { execution: false });
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "steer",
          command: {
            kind: "steer",
            worker: "base",
            messageId: "recorded-input",
            text: "New input",
          },
        },
        caller,
      ),
    );
    const state = await fixture.status();
    const initial = Object.values(state.inbox).find((message) => message.kind === "initial");
    assert(initial);
    await fixture.runtime.close();
    const store = await DurableStore.open({ directory: fixture.directory });
    const attemptId = `${assignmentKey(ref("base"))}/attempt/1`;
    const ownerEpoch = store.owner.epoch;
    const identity: BackendIdentity = { id: "durable-worker", kind: "in-process", ownerEpoch };
    const prepared: PreparedWorkspace = {
      identity: assignmentKey(ref("base")),
      cwd: fixture.directory,
      artifacts: [],
    };
    fixture.workspace.resources.add(prepared.identity);
    const evidence = await store.putArtifact(Buffer.from("durable enrollment"));
    const observation: BackendObservation = { kind: "enrolled", identity, evidence: [evidence] };
    const source = { sourceId: "worker-outbox", ordinal: 0 };
    const transitions: Transition[] = [
      { kind: "assignment_state", ref: ref("base"), execution: { phase: "preparing" } },
      {
        kind: "attempt_started",
        attempt: { id: attemptId, ref: ref("base"), ordinal: 1, backend: "in-process", ownerEpoch },
      },
      { kind: "workspace_prepared", attemptId, prepared },
      {
        kind: "effect_intent",
        effect: { id: `${attemptId}/launch`, ref: ref("base"), kind: "launch" },
      },
      {
        kind: "inbox_state",
        messageId: initial.id,
        state: "dispatch_intent",
        attemptId: `${attemptId}/input/${initial.id}`,
      },
      {
        kind: "inbox_state",
        messageId: initial.id,
        state: "transport_handled",
        attemptId: `${attemptId}/input/${initial.id}`,
      },
    ];
    for (const [index, transition] of transitions.entries())
      await store.append({
        requestId: `seed-${index}`,
        payloadDigest: digestValue(transition),
        transition,
      });
    await store.append({
      requestId: `backend/${JSON.stringify([attemptId, source.sourceId, source.ordinal])}`,
      payloadDigest: digestValue({ source, observation }),
      artifacts: [evidence],
      transition: { kind: "backend_enrolled", attemptId, identity, evidence: [evidence] },
    });
    await store.close();
    let reattachments = 0;
    const delivered = deferred<void>();
    const done = deferred<BackendOutcome>();
    const inputs: string[] = [];
    fixture.backend.reattach = async (request, observe) => {
      reattachments++;
      assert.equal(request.ownerEpoch, ownerEpoch);
      assert.notEqual(request.runtimeOwnerEpoch, ownerEpoch);
      assert.deepEqual(request.identity, identity);
      await observe(observation, source);
      await observe(observation, source);
      const artifact = await request.artifacts.put(Buffer.from("restored checkpoint"));
      const checkpoint: SessionCheckpoint = {
        id: "restored",
        worker: "base",
        artifact,
        format: "scripted",
        branch: "restored-branch",
      };
      await observe(
        { kind: "input_consumed", messageId: initial.id, checkpoint: artifact },
        { ...source, ordinal: 1 },
      );
      return {
        identity,
        done: done.promise,
        checkpoint: async () => checkpoint,
        input: async (message) => {
          inputs.push(message.id);
          delivered.resolve();
          return { status: "transport_handled" };
        },
        stop: async () => ({
          cleanup: {
            status: "stopped",
            ownerEpoch,
            identities: [identity.id],
            evidence: [artifact],
          },
          checkpoint,
        }),
      };
    };
    await fixture.reopen();
    assert.equal(fixture.backend.launches.length, 0);
    assert.deepEqual(await fixture.runtime.recover({}, caller), [
      { ref: ref("base"), attemptId, status: "reattached" },
    ]);
    await delivered.promise;
    assert.deepEqual(inputs, ["recorded-input"]);
    assert.equal((await fixture.runtime.recover({}, caller))[0].status, "active");
    done.resolve({
      reason: "completed",
      summary: "Recovered work",
      artifacts: [],
      usage: {
        expectedAttempts: [attemptId],
        observations: [
          {
            attempt: attemptId,
            source: "total",
            kind: "attempt_total",
            usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
          },
        ],
        complete: true,
      },
    });
    const waiting = await fixture.runtime.wait({}, caller);
    assert.equal(waiting.results[0].summary, "Recovered work");
    assert.equal(waiting.results[0].usage.total?.input, 2);
    assert.equal(reattachments, 1);
    assert.equal(fixture.backend.launches.length, 0);
    const recovered = await fixture.status();
    assert.equal(recovered.inbox[initial.id].state, "consumed");
    assert.equal(Object.keys(recovered.attempts).length, 1);
    assert.equal(Object.keys(recovered.outbox).length, 1);
    assert.equal(recovered.attempts[attemptId].cleanup?.ownerEpoch, ownerEpoch);
    await fixture.reopen();
    assert.deepEqual(fixture.workspace.released, [prepared.identity]);
    assert.equal(Object.keys((await fixture.status()).outbox).length, 1);
  },
);

test(
  "capacity changes preserve active work and pump queued workers in acceptance order",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "create",
          command: {
            kind: "create",
            workers: [worker("a"), worker("b"), worker("c"), worker("d")],
            config: { execution: { maxConcurrent: 1 } },
          },
        },
        caller,
      ),
    );
    await fixture.backend.waitStarted(ref("a"));
    assert.equal(fixture.backend.launches.length, 1);
    accepted(
      await fixture.runtime.execute(
        { requestId: "raise", command: { kind: "capacity", maxConcurrent: 2 } },
        caller,
      ),
    );
    await fixture.backend.waitStarted(ref("b"));
    accepted(
      await fixture.runtime.execute(
        { requestId: "lower", command: { kind: "capacity", maxConcurrent: 1 } },
        caller,
      ),
    );
    await fixture.backend.complete(ref("a"));
    await fixture.runtime.wait({ workers: ["a"] }, caller);
    assert.equal(fixture.backend.launches.length, 2);
    assert.equal(fixture.backend.runs.get(assignmentKey(ref("b")))?.stopCount, 0);
    accepted(
      await fixture.runtime.execute(
        { requestId: "unbounded", command: { kind: "capacity", maxConcurrent: null } },
        caller,
      ),
    );
    await fixture.backend.waitStarted(ref("d"));
    assert.deepEqual(
      fixture.backend.launches.map((launch) => launch.ref.worker),
      ["a", "b", "c", "d"],
    );
    for (const id of ["b", "c", "d"]) await fixture.backend.complete(ref(id));
    await fixture.runtime.wait({}, caller);
  },
);

for (const point of ["journal.write.after", "journal.directory-sync.after"]) {
  test(
    `a cancelled launch retains its unpublished evidence after failure at ${point}`,
    { timeout: 10_000 },
    async (t) => {
      let cancelled = false;
      const failed = deferred<void>();
      const published: string[] = [];
      const { runtime, backend, directory } = await world(t, {
        expectFence: true,
        fault(at) {
          if (cancelled && at === point) {
            failed.resolve();
            throw new Error("Injected failure after cancellation");
          }
        },
      });
      const response = new Promise<CommandReceipt>((resolve) => {
        t.after(
          runtime.subscribe({}, caller, (event) => {
            if (event.kind !== "committed") return;
            const change = event.transition;
            if (cancelled) published.push(change.kind);
            if (change.kind === "control_accepted") cancelled = true;
            if (change.kind === "effect_intent" && change.effect.kind === "launch")
              resolve(
                runtime.execute(
                  { requestId: "cancel", command: { kind: "cancel", scope: "run" } },
                  caller,
                ),
              );
          }),
        );
      });
      accepted(await runtime.execute(createBase, caller));
      const receipt = await response;
      accepted(receipt);
      await failed.promise;
      await assert.rejects(runtime.close(), { code: "commit_unknown" });
      assert.equal(backend.launches.length, 0);
      assert.deepEqual(published, []);
      const inspection = await inspectStore(directory);
      assert(inspection.owner);
      const retained = inspection.frames
        .slice(receipt.revision)
        .map(({ record }) => record.transition);
      assert.deepEqual(
        retained.map((transition) => transition.kind),
        point === "journal.write.after" ? ["effect_observed"] : ["effect_observed", "inbox_state"],
      );
      assert.equal(retained[0].kind, "effect_observed");
      assert.equal(retained[0].status, "failed");
      if (retained.length > 1) {
        assert.equal(retained[1].kind, "inbox_state");
        assert.equal(retained[1].state, "uncertain");
      }
    },
  );
}

for (const kind of ["prepare", "launch"] as const) {
  for (const stale of [false, true]) {
    test(
      `a ${stale ? "stale" : "repeated"} run cancellation at ${kind} intent releases dispatch`,
      { timeout: 10_000 },
      async (t) => {
        const { runtime, backend, workspace } = await world(t);
        const cancel = {
          requestId: "cancel",
          command: { kind: "cancel", scope: "run" },
          ...(stale ? { expectedRevision: 0 } : {}),
        };
        const replies = new Promise<CommandReceipt[]>((resolve) => {
          const unsubscribe = runtime.subscribe({}, caller, (event) => {
            if (
              event.kind !== "committed" ||
              event.transition.kind !== "effect_intent" ||
              event.transition.effect.kind !== kind
            )
              return;
            unsubscribe();
            resolve(
              Promise.all([runtime.execute(cancel, caller), runtime.execute(cancel, caller)]),
            );
          });
          t.after(unsubscribe);
        });
        accepted(
          await runtime.execute(
            {
              requestId: "create",
              command: { kind: "create", workers: [worker("a"), worker("b")] },
            },
            caller,
          ),
        );
        const [first, second] = await replies;
        assert.deepEqual(first, second);
        if (stale) {
          assert.equal(first.status, "rejected");
          assert.equal(first.error.code, "conflict");
          await backend.complete(ref("a"));
          await backend.complete(ref("b"));
        } else {
          accepted(first);
          assert.equal(first.assignments.length, 2);
        }
        const { results } = await runtime.wait({}, caller);
        assert.equal(results.length, 2);
        for (const result of results) {
          assert.equal(result.execution.phase, "ended");
          assert.equal(result.execution.reason, stale ? "completed" : "cancelled");
          assert.equal(result.execution.cleanup, "confirmed");
        }
        assert.equal(backend.launches.length, stale ? 2 : 0);
        if (!stale && kind === "prepare") assert.equal(workspace.prepared.length, 0);
        assert.equal((await runtime.close()).status, "closed");
        assert.deepEqual(workspace.released.toSorted(), workspace.prepared.toSorted());
      },
    );
  }

  test(
    `cancellation during the ${kind} ownership check leaves no unconfirmed activity`,
    { timeout: 10_000 },
    async (t) => {
      const { runtime, backend, workspace } = await world(t);
      const entered = deferred<void>();
      const resume = deferred<void>();
      const host = runtime["execution"]?.["host"];
      assert(host);
      const assertOwner = host.assertOwner.bind(host);
      let ready = false;
      const unsubscribe = runtime.subscribe({}, caller, (event) => {
        if (event.kind === "committed" && event.transition.kind === "effect_intent")
          ready = event.transition.effect.kind === kind;
      });
      t.mock.method(host, "assertOwner", async () => {
        if (ready) {
          entered.resolve();
          await resume.promise;
        }
        await assertOwner();
      });
      const prepare = t.mock.method(workspace, "prepare");
      workspace.prepareHook = async (_request, signal) => signal.throwIfAborted();
      try {
        accepted(
          await runtime.execute(
            { requestId: "create", command: { kind: "create", workers: [worker("a")] } },
            caller,
          ),
        );
        await entered.promise;
        accepted(
          await runtime.execute(
            { requestId: "cancel", command: { kind: "cancel", scope: "run" } },
            caller,
          ),
        );
      } finally {
        unsubscribe();
        resume.resolve();
      }
      const [result] = (await runtime.wait({}, caller)).results;
      assert.equal(result.execution.phase, "ended");
      assert.equal(result.execution.reason, "cancelled");
      assert.equal(result.execution.cleanup, "confirmed");
      assert.equal(result.usage.total?.input, 0);
      assert.equal(prepare.mock.callCount(), kind === "prepare" ? 0 : 1);
      assert.equal(backend.launches.length, 0);
      assert.equal((await runtime.close()).status, "closed");
      assert.deepEqual(workspace.released, workspace.prepared);
    },
  );

  test(
    `a slow ${kind} ownership check cannot reorder ready workers`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await world(t);
      const { runtime, backend, workspace } = fixture;
      accepted(
        await runtime.execute(
          {
            requestId: "create",
            command: {
              kind: "create",
              workers: [worker("a"), worker("b"), worker("c")],
              config: { execution: { maxConcurrent: 1 } },
            },
          },
          caller,
        ),
      );
      await backend.waitStarted(ref("a"));
      const paused = deferred<void>();
      const resume = deferred<void>();
      const bothReady = deferred<void>();
      let pauseNext = false;
      const unsubscribe = runtime.subscribe({}, caller, (event) => {
        if (event.kind !== "committed" || event.transition.kind !== "effect_intent") return;
        const { effect } = event.transition;
        if (effect.kind !== kind) return;
        if (effect.ref.worker === "b") pauseNext = true;
        if (effect.ref.worker === "c") bothReady.resolve();
      });
      // Only delay dispatch. The store and commands have their own ownership checks.
      const host = runtime["execution"]?.["host"];
      assert(host);
      const assertOwner = host.assertOwner.bind(host);
      t.mock.method(host, "assertOwner", async () => {
        if (pauseNext) {
          pauseNext = false;
          paused.resolve();
          await resume.promise;
        }
        await assertOwner();
      });
      try {
        accepted(
          await runtime.execute(
            { requestId: "raise", command: { kind: "capacity", maxConcurrent: null } },
            caller,
          ),
        );
        await Promise.all([paused.promise, bothReady.promise]);
        // An unrelated command can sync while both effects wait to dispatch.
        accepted(
          await runtime.execute({ requestId: "detach", command: { kind: "background" } }, caller),
        );
        if (kind === "prepare") assert.deepEqual(workspace.prepared, [assignmentKey(ref("a"))]);
        assert.deepEqual(
          backend.launches.map((launch) => launch.ref.worker),
          ["a"],
        );
      } finally {
        unsubscribe();
        resume.resolve();
      }
      await backend.waitStarted(ref("c"));
      assert.deepEqual(
        backend.launches.map((launch) => launch.ref.worker),
        ["a", "b", "c"],
      );
      for (const id of ["a", "b", "c"]) await backend.complete(ref(id));
      await runtime.wait({}, caller);
    },
  );
}

test(
  "one slow workspace does not hold later workers at dispatch",
  { timeout: 10_000 },
  async (t) => {
    const { runtime, backend, workspace } = await world(t);
    const resume = deferred<void>();
    workspace.prepareHook = async (request) => {
      if (request.ref.worker === "b") await resume.promise;
    };
    try {
      accepted(
        await runtime.execute(
          {
            requestId: "create",
            command: { kind: "create", workers: [worker("a"), worker("b"), worker("c")] },
          },
          caller,
        ),
      );
      await backend.waitStarted(ref("c"));
      assert(!backend.launches.some((launch) => launch.ref.worker === "b"));
    } finally {
      resume.resolve();
    }
    for (const id of ["a", "b", "c"]) await backend.complete(ref(id));
    await runtime.wait({}, caller);
  },
);

const nestedGrants: Grants = {
  ...grants,
  delegation: {
    maxDepth: 2,
    agents: ["fixture"],
    tools: grants.tools,
    workspaces: grants.workspaces,
  },
};
const nestedCaller: CallerAuthority = { ...caller, grants: nestedGrants };

test(
  "capacity-one child wait yields and parent completion preserves children and idle notices",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t, { grants: nestedGrants });
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "create",
          command: {
            kind: "create",
            workers: [worker("parent")],
            config: { execution: { maxConcurrent: 1 } },
          },
        },
        nestedCaller,
      ),
    );
    await fixture.backend.waitStarted(ref("parent"));
    const children = fixture.runtime.bindChild(ref("parent"));
    accepted(
      await children.execute({
        requestId: "spawn",
        command: { kind: "add", workers: [worker("child")] },
      }),
    );
    const blocked = await children.wait({});
    assert.equal(blocked.status, "capacity_blocked");
    assert.match(blocked.guidance ?? "", /finish this parent/);
    assert.equal(fixture.backend.launches.length, 1);
    await fixture.backend.complete(ref("parent"));
    await fixture.backend.waitStarted(ref("child"));
    await fixture.backend.complete(ref("child"));
    const result = await fixture.runtime.wait({}, caller);
    assert.equal(result.results.length, 2);
    assert.equal(
      result.results.reduce((total, item) => total + (item.usage.total?.input ?? 0), 0),
      20,
    );
    const state = await fixture.status();
    assert.equal(state.workers.child.depth, 1);
    assert.deepEqual(state.workers.child.parentAssignment, ref("parent"));
    const notice = Object.values(state.inbox).find((message) => message.kind === "notice");
    assert.deepEqual(notice?.target, ref("parent"));
    assert.equal(notice?.state, "recorded");
    assert.equal(state.latest.parent, 1);
  },
);

test(
  "nested depth and descendant authority hold and parent cancellation reaches depth two",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t, { grants: nestedGrants });
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "create",
          command: { kind: "create", workers: [worker("parent"), worker("sibling")] },
        },
        nestedCaller,
      ),
    );
    await fixture.backend.waitStarted(ref("parent"));
    await fixture.backend.waitStarted(ref("sibling"));
    const children = fixture.runtime.bindChild(ref("parent"));
    accepted(
      await children.execute({
        requestId: "spawn",
        command: { kind: "add", workers: [worker("child")] },
      }),
    );
    await fixture.backend.waitStarted(ref("child"));
    accepted(
      await fixture.runtime
        .bindChild(ref("child"))
        .execute({ requestId: "spawn", command: { kind: "add", workers: [worker("grandchild")] } }),
    );
    await fixture.backend.waitStarted(ref("grandchild"));
    const snapshot = structuredClone(await fixture.status());
    const sibling = snapshot.workers.sibling;
    let siblingReads = 0;
    Object.defineProperty(snapshot.workers, "sibling", {
      enumerable: true,
      get() {
        siblingReads++;
        return sibling;
      },
    });
    const bound = new ChildBindings(fixture.runtime, async (select) => select(snapshot)).bind(
      ref("parent"),
    );
    const lookup = { kind: "result", ref: { worker: "grandchild", assignment: 1 } };
    assert.deepEqual(await bound.query(lookup), { kind: "result", result: null });
    assert.equal(siblingReads, 0);
    snapshot.workers.child.parentAssignment = ref("sibling");
    await assert.rejects(bound.query(lookup), { code: "capability_denied" });
    await assert.rejects(
      fixture.runtime
        .bindChild(ref("grandchild"))
        .execute({ requestId: "spawn", command: { kind: "add", workers: [worker("too-deep")] } }),
      /disabled/,
    );
    const denied = await children.execute({
      requestId: "sibling",
      command: { kind: "steer", worker: "sibling", messageId: "escape", text: "No" },
    });
    assert.equal(denied.status, "rejected");
    await assert.rejects(
      children.query({ kind: "result", ref: { worker: "sibling", assignment: 1 } }),
      /outside/,
    );
    accepted(
      await fixture.runtime.execute(
        { requestId: "cancel", command: { kind: "cancel", scope: "worker", worker: "parent" } },
        caller,
      ),
    );
    await fixture.runtime.wait({ workers: ["parent", "child", "grandchild"] }, caller);
    await assert.rejects(children.query(lookup), { code: "capability_denied" });
    const state = await fixture.status();
    for (const id of ["parent", "child", "grandchild"]) {
      const execution = state.results[assignmentKey(ref(id))].result.execution;
      assert.equal(execution.phase, "ended");
      if (execution.phase === "ended") assert.equal(execution.reason, "cancelled");
    }
    assert.equal(state.workers.grandchild.depth, 2);
    assert.equal(state.assignments[assignmentKey(ref("sibling"))].execution.phase, "running");
    await fixture.backend.complete(ref("sibling"));
    await fixture.runtime.wait({}, caller);
  },
);

test(
  "child status keeps completion order across parent follow-ups and rebuilt snapshots",
  { timeout: 10_000 },
  async (t) => {
    const { runtime, backend, status } = await world(t, { grants: nestedGrants });
    accepted(
      await runtime.execute(
        {
          requestId: "create",
          command: {
            kind: "create",
            workers: [worker("lead")],
            config: { execution: { maxConcurrent: 3 } },
          },
        },
        nestedCaller,
      ),
    );
    await backend.waitStarted(ref("lead"));
    const first = runtime.bindChild(ref("lead"));
    accepted(
      await first.execute({
        requestId: "add",
        command: { kind: "add", workers: [worker("slow"), worker("fast")] },
      }),
    );
    await backend.waitStarted(ref("slow"));
    await backend.waitStarted(ref("fast"));
    const complete = async (id: string) => {
      await backend.complete(ref(id));
      await runtime.wait({ workers: [id] }, caller);
    };
    await complete("fast");
    const prior = await first.query({ kind: "status" });
    assert(prior.kind === "status");
    assert.deepEqual(
      prior.notices.map((notice) => notice.target),
      [ref("lead")],
    );
    await complete("lead");
    accepted(
      await runtime.execute(
        {
          requestId: "more",
          command: { kind: "follow_up", worker: "lead", messageId: "more", text: "continue" },
        },
        nestedCaller,
      ),
    );
    const next = ref("lead", 2);
    await backend.waitStarted(next);
    const second = runtime.bindChild(next);
    accepted(
      await second.execute({
        requestId: "add",
        command: { kind: "add", workers: [worker("late")] },
      }),
    );
    await backend.waitStarted(ref("late"));
    await complete("late");
    await complete("slow");
    const current = await second.query({ kind: "status" });
    assert(current.kind === "status");
    assert.deepEqual(
      current.workers.map((item) => item.id),
      ["slow", "fast", "late"],
    );
    assert.deepEqual(
      current.notices.map((notice) => notice.target),
      [ref("lead"), next, ref("lead")],
    );
    assert.equal(prior.workers.length, 2);
    assert.equal(prior.notices.length, 1);
    await assert.rejects(first.query({ kind: "status" }), { code: "capability_denied" });
    const saved = await status();
    for (const state of [saved, structuredClone(saved), indexSnapshot(structuredClone(saved))]) {
      const bound = new ChildBindings(runtime, async (select) => select(state)).bind(next);
      assert.deepEqual(await bound.query({ kind: "status" }), current);
    }
    await backend.complete(next);
    await runtime.wait({}, caller);
  },
);

test(
  "a child dependent on its active parent reports dependency blocking separately",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t, { grants: nestedGrants });
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("parent")] } },
        nestedCaller,
      ),
    );
    await fixture.backend.waitStarted(ref("parent"));
    const children = fixture.runtime.bindChild(ref("parent"));
    accepted(
      await children.execute({
        requestId: "spawn",
        command: { kind: "add", workers: [worker("child", ["parent"])] },
      }),
    );
    assert.equal((await children.wait({})).status, "dependency_blocked");
    await fixture.backend.complete(ref("parent"));
    await fixture.backend.waitStarted(ref("child"));
    await fixture.backend.complete(ref("child"));
    await fixture.runtime.wait({}, caller);
  },
);

test(
  "coordinator follow-ups use ordinary cleanup and saved worker continuation",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    accepted(
      await fixture.runtime.execute(
        { requestId: "initial", command: { kind: "create", workers: [worker("continued")] } },
        caller,
      ),
    );
    const first = await fixture.backend.waitStarted(ref("continued"));
    await fixture.backend.complete(ref("continued"));
    await fixture.runtime.wait({}, caller);
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "again",
          command: {
            kind: "follow_up",
            worker: "continued",
            messageId: "again",
            text: "Inspect again",
          },
        },
        caller,
      ),
    );
    const second = await fixture.backend.waitStarted(ref("continued", 2));
    assert(second.launch.continuation);
    assert(second.messages.includes(first.launch.initialMessages[0].id));
    assert.equal(fixture.workspace.released.length, 1);
    await fixture.backend.complete(ref("continued", 2));
    await fixture.runtime.wait({}, caller);
    await fixture.runtime.close();
    assert.equal(fixture.workspace.released.length, 2);
  },
);

test(
  "grouped preparation publishes no lifecycle events or backend launch before its shared durability barrier",
  { timeout: 10_000 },
  async (t) => {
    const entered = deferred<void>();
    const release = deferred<void>();
    let writes = 0;
    let syncs = 0;
    const fixture = await world(t, {
      fault: async (point) => {
        if (point === "journal.write.after") writes++;
        if (point === "journal.sync.before") {
          syncs++;
          if (syncs === 2) {
            entered.resolve();
            await release.promise;
          }
        }
      },
    });
    const revisions: number[] = [];
    const unsubscribe = await fixture.runtime.subscribe({}, caller, (event) => {
      if (event.kind === "committed") revisions.push(event.revision);
    });
    accepted(
      await fixture.runtime.execute(
        { requestId: "create", command: { kind: "create", workers: [worker("grouped")] } },
        caller,
      ),
    );
    await entered.promise;
    const duringSync: CoreState[] = [];
    const leave = fixture.runtime.subscribe({}, caller, (event) => {
      if (event.kind === "snapshot") duringSync.push(event.snapshot);
    });
    leave();
    assert.equal(writes, 4);
    assert.equal(syncs, 2);
    assert.deepEqual(revisions, [1]);
    assert.equal(fixture.backend.launches.length, 0);
    release.resolve();
    await fixture.backend.waitStarted(ref("grouped"));
    assert.deepEqual(revisions.slice(0, 4), [1, 2, 3, 4]);
    assert.equal(duringSync.length, 1);
    assert.equal(duringSync[0].revision, 1);
    assert.deepEqual(duringSync[0].attempts, {});
    assert.deepEqual(duringSync[0].effects, {});
    assert.equal(
      duringSync[0].assignments[assignmentKey(ref("grouped"))].execution.phase,
      "queued",
    );
    await fixture.backend.complete(ref("grouped"));
    assert.equal((await fixture.runtime.wait({}, caller)).status, "settled");
    unsubscribe();
  },
);

test("subscribing inside a committed group observes only the published prefix, exactly once", async (t) => {
  const fixture = await world(t);
  const { runtime, backend } = fixture;
  const nested: number[] = [];
  const atJoin: number[] = [];
  const snapshots: number[] = [];
  const unsubscribe = runtime.subscribe({ since: 0 }, caller, (event) => {
    if (event.kind !== "committed" || event.revision !== 2) return;
    const leave = runtime.subscribe({ since: 1 }, caller, (entry) => {
      if (entry.kind === "committed") {
        assert(Object.isFrozen(entry.transition));
        nested.push(entry.revision);
      }
    });
    t.after(leave);
    atJoin.push(...nested);
    const stop = runtime.subscribe({}, caller, (snapshot) => {
      if (snapshot.kind === "snapshot") {
        snapshots.push(snapshot.snapshot.revision);
        assert(Object.isFrozen(snapshot.snapshot.assignments));
      }
    });
    stop();
  });
  t.after(unsubscribe);
  accepted(
    await runtime.execute(
      { requestId: "create", command: { kind: "create", workers: [worker("join")] } },
      caller,
    ),
  );
  await backend.waitStarted(ref("join"));
  await backend.complete(ref("join"));
  assert.equal((await runtime.wait({}, caller)).status, "settled");
  assert.deepEqual(atJoin, [2]);
  assert.deepEqual(snapshots, [2]);
  assert(nested.length >= 3);
  assert.deepEqual(
    nested,
    Array.from({ length: nested.length }, (_, i) => i + 2),
  );
  assert.deepEqual(runtime.diagnostics(), []);
});

test(
  "waiting observations share a sync without crossing a query, exposing prefixes or coupling validation errors",
  { timeout: 10000 },
  async (t) => {
    const entered = deferred<void>();
    const release = deferred<void>();
    let watching = false;
    let syncs = 0;
    const fixture = await world(t, {
      fault: async (point) => {
        if (watching && point === "journal.sync.before") {
          syncs++;
          if (syncs === 1) {
            entered.resolve();
            await release.promise;
          }
        }
      },
    });
    const { runtime, backend } = fixture;
    const ready = deferred<void>();
    let running = 0;
    const responses: string[] = [];
    const leave = runtime.subscribe({}, caller, (event) => {
      if (event.kind !== "committed") return;
      const transition = event.transition;
      if (
        transition.kind === "assignment_state" &&
        transition.execution.phase === "running" &&
        ++running === 2
      )
        ready.resolve();
      if (transition.kind === "response_observed")
        responses.push(transition.responseId + "/" + transition.status);
    });
    t.after(leave);
    accepted(
      await runtime.execute(
        {
          requestId: "create",
          command: { kind: "create", workers: [worker("one"), worker("two")] },
        },
        caller,
      ),
    );
    const one = await backend.waitStarted(ref("one"));
    const two = await backend.waitStarted(ref("two"));
    await ready.promise;
    const before = await fixture.status();
    const send = (
      run: ScriptRun,
      id: string,
      status: "started" | "completed",
      source?: ObservationSource,
    ) =>
      run.observe(
        {
          kind: "response",
          attemptId: run.launch.attemptId,
          responseId: id,
          status,
        },
        source,
      );
    const source = { sourceId: "stream", ordinal: 1 };
    watching = true;
    let acknowledged = 0;
    const first = Promise.all(
      [
        send(one, "one", "started", source),
        send(one, "one", "started", source),
        send(two, "two", "started"),
      ].map(async (write) => {
        await write;
        acknowledged++;
      }),
    );
    const between = fixture.status();
    const second = Promise.all([send(one, "one", "completed"), send(two, "two", "completed")]);
    await entered.promise;
    try {
      assert.equal(acknowledged, 0);
      assert.deepEqual(responses, []);
    } finally {
      release.resolve();
    }
    await first;
    assert.equal((await between).revision, before.revision + 2);
    await second;
    assert.equal(syncs, 2);
    assert.deepEqual(responses, ["one/started", "two/started", "one/completed", "two/completed"]);
    const partial = await Promise.allSettled([
      send(one, "three", "started"),
      send(two, "missing", "completed"),
      send(one, "three", "completed"),
      send(one, "changed", "started", source),
    ]);
    assert.deepEqual(
      partial.map((result) => result.status),
      ["fulfilled", "rejected", "fulfilled", "rejected"],
    );
    assert.deepEqual(responses.slice(4), ["three/started", "three/completed"]);
    watching = false;
    await Promise.all([backend.complete(ref("one")), backend.complete(ref("two"))]);
    assert.equal((await runtime.wait({}, caller)).status, "settled");
    const final = await fixture.status();
    await fixture.reopen();
    assert.deepEqual(await fixture.status(), final);
  },
);

for (const [point, prefix] of [
  ["journal.write.before", 0],
  ["journal.write.after", 1],
  ["journal.write.after", 2],
  ["journal.write.after", 3],
  ["journal.sync.before", 3],
  ["journal.sync.after", 3],
  ["journal.directory-sync.before", 3],
  ["journal.directory-sync.after", 3],
] as const) {
  test(
    "group error at " +
      point +
      " after " +
      prefix +
      " frames retains the exact prefix and fences every observation",
    { timeout: 10000 },
    async (t) => {
      let interrupt = false;
      let written = 0;
      const fixture = await world(t, {
        expectFence: true,
        fault(at) {
          if (!interrupt) return;
          if (at === "journal.write.after") written++;
          if (at === point && written === prefix) throw new Error("Injected group failure");
        },
      });
      const { runtime, backend } = fixture;
      const ready = deferred<void>();
      let seen = 0;
      runtime.subscribe({}, caller, (event) => {
        if (event.kind !== "committed") return;
        const transition = event.transition;
        if (transition.kind === "assignment_state" && transition.execution.phase === "running")
          ready.resolve();
        if (transition.kind === "response_observed") seen++;
      });
      accepted(
        await runtime.execute(
          { requestId: "create", command: { kind: "create", workers: [worker("group")] } },
          caller,
        ),
      );
      const run = await backend.waitStarted(ref("group"));
      await ready.promise;
      const before = await fixture.status();
      const observe = (ordinal: number) =>
        run.observe(
          {
            kind: "response",
            attemptId: run.launch.attemptId,
            responseId: "response-" + ordinal,
            status: "started",
          },
          { sourceId: "source", ordinal },
        );
      interrupt = true;
      const outcomes = await Promise.allSettled([observe(1), observe(2), observe(3)]);
      for (const outcome of outcomes) {
        assert(outcome.status === "rejected");
        assert.equal(outcome.reason.code, "commit_unknown");
      }
      interrupt = false;
      assert.equal(written, prefix);
      assert.equal(seen, 0);
      assert.deepEqual(await fixture.status(), before);
      await assert.rejects(observe(1), { code: "commit_unknown" });
      await assert.rejects(runtime.close(), { code: "commit_unknown" });
      const inspection = await inspectStore(fixture.directory);
      assert(inspection.owner);
      assert.equal(inspection.tail.length, 0);
      const retained = inspection.frames.slice(before.revision);
      assert.equal(retained.length, prefix);
      for (const [index, frame] of retained.entries()) {
        assert.equal(
          frame.record.requestId,
          "backend/" + JSON.stringify([run.launch.attemptId, "source", index + 1]),
        );
      }
    },
  );
}

test(
  "a reservation wave waits for sync, respects capacity and yields to cancellation",
  { timeout: 10000 },
  async (t) => {
    const syncing = deferred<void>();
    const release = deferred<void>();
    let syncs = 0;
    let writes = 0;
    const fixture = await world(t, {
      async fault(point) {
        if (point === "journal.write.after") writes++;
        if (point === "journal.sync.before" && ++syncs === 3) {
          syncing.resolve();
          await release.promise;
        }
      },
    });
    const preparation: string[] = [];
    const observed: string[] = [];
    fixture.workspace.prepareHook = async (request, signal) => {
      preparation.push(request.ref.worker);
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new PreparationFailure("Cancelled during wave", {
        cleanup: {
          status: "stopped",
          ownerEpoch: request.ownerEpoch,
          identities: [],
          evidence: [],
        },
        artifacts: [],
      });
    };
    const unsubscribe = fixture.runtime.subscribe({}, caller, (event) => {
      if (event.kind === "committed" && event.transition.kind === "attempt_started")
        observed.push(event.transition.attempt.ref.worker);
    });
    t.after(unsubscribe);
    const workers = Array.from({ length: 10 }, (_, i) => worker("w" + i));
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "create",
          command: { kind: "create", config: { execution: { maxConcurrent: 4 } }, workers },
        },
        caller,
      ),
    );
    await syncing.promise;
    const cancel = fixture.runtime.execute(
      { requestId: "stop", command: { kind: "cancel", scope: "run" } },
      caller,
    );
    try {
      assert.equal(writes, 1 + 4 * 3);
      assert.deepEqual(observed, ["w0"]);
      assert(preparation.every((id) => id === "w0"));
    } finally {
      release.resolve();
    }
    accepted(await cancel);
    const results = await fixture.runtime.wait({}, caller);
    assert.equal(results.results.length, workers.length);
    assert(
      results.results.every(
        (result) => result.execution.phase === "ended" && result.execution.reason === "cancelled",
      ),
    );
    assert.deepEqual(observed, ["w0", "w1", "w2", "w3"]);
    assert(preparation.every((id) => observed.includes(id)));
    assert.equal(fixture.backend.launches.length, 0);
    assert.equal(fixture.workspace.resources.size, 0);
  },
);

for (const control of ["steer", "cancel"] as const) {
  test(
    `${control} during launch input publication takes effect before the intent`,
    { timeout: 10000 },
    async (t) => {
      const writing = deferred<void>();
      const release = deferred<void>();
      let prepared = false;
      const fixture = await world(t, {
        fault: async (point) => {
          if (prepared && point === "artifact.write.before") {
            prepared = false;
            writing.resolve();
            await release.promise;
          }
        },
      });
      const { backend, runtime } = fixture;
      backend.capabilities.steer = false;
      t.after(
        runtime.subscribe({}, caller, (event) => {
          if (event.kind === "committed" && event.transition.kind === "workspace_prepared")
            prepared = true;
        }),
      );
      accepted(
        await runtime.execute(
          { requestId: "start", command: { kind: "create", workers: [worker("base")] } },
          caller,
        ),
      );
      await writing.promise;
      const response = runtime.execute(
        {
          requestId: control,
          command:
            control === "steer"
              ? { kind: control, worker: "base", messageId: "late", text: "Before the intent" }
              : { kind: control, scope: "run" },
        },
        caller,
      );
      release.resolve();
      accepted(await response);
      if (control === "steer") {
        const run = await backend.waitStarted(ref("base"));
        assert.equal(
          run.launch.initialMessages.filter((message) => message.id === "late").length,
          1,
        );
        const input = (await fixture.status()).effects[`${run.launch.attemptId}/launch`].effect
          .input;
        assert(input);
        const frozen = JSON.parse(
          Buffer.from(await run.launch.artifacts.read(input)).toString("utf8"),
        );
        assert.deepEqual(frozen.initialMessages, run.launch.initialMessages);
        await backend.complete(ref("base"));
        await runtime.wait({}, caller);
        assert.equal(run.messages.filter((id) => id === "late").length, 1);
      } else {
        const [result] = (await runtime.wait({}, caller)).results;
        assert.equal(result.execution.phase === "ended" && result.execution.reason, "cancelled");
        assert.equal(backend.launches.length, 0);
        assert(
          !Object.values((await fixture.status()).effects).some(
            (entry) => entry.effect.kind === "launch",
          ),
        );
      }
      await runtime.close();
      assert.equal(fixture.workspace.resources.size, 0);
    },
  );
}

test(
  "cancellation at the start of finalization preserves cleanup and settles exactly once",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t);
    const { runtime, backend } = fixture;
    const phases: string[] = [];
    const cancel = { requestId: "cancel", command: { kind: "cancel", scope: "run" } };
    const cancellation = new Promise<CommandReceipt>((resolve) => {
      const unsubscribe = runtime.subscribe({}, caller, (event) => {
        if (event.kind !== "committed") return;
        const change = event.transition;
        if (change.kind === "settled") phases.push("ended");
        if (change.kind !== "assignment_state") return;
        phases.push(change.execution.phase);
        if (change.execution.phase === "finalizing") resolve(runtime.execute(cancel, caller));
      });
      t.after(unsubscribe);
    });
    accepted(await runtime.execute(createBase, caller));
    const run = await backend.waitStarted(ref("base"));
    await backend.complete(ref("base"));
    const receipt = await cancellation;
    accepted(receipt);
    assert.deepEqual(receipt.assignments, [ref("base")]);
    const [result] = (await runtime.wait({}, caller)).results;
    assert.deepEqual(result.execution, {
      phase: "ended",
      reason: "cancelled",
      cleanup: "confirmed",
    });
    assert.deepEqual(phases, ["preparing", "running", "finalizing", "ended"]);
    assert.deepEqual(runtime.diagnostics(), []);
    await fixture.reopen();
    assert.deepEqual(await fixture.runtime.execute(cancel, caller), receipt);
    const state = await fixture.status();
    assert.equal(state.attempts[run.launch.attemptId].outcome?.reason, "completed");
    assert.equal(state.attempts[run.launch.attemptId].cleanup?.status, "stopped");
    assert.deepEqual(state.results[assignmentKey(ref("base"))].result, result);
    assert.equal(Object.keys(state.outbox).length, 1);
    assert.equal(run.stopCount, 1);
    assert.equal(fixture.workspace.resources.size, 0);
  },
);

test(
  "cancellation during result publication retains one cancelled result and matching notification",
  { timeout: 10000 },
  async (t) => {
    const writing = deferred<void>();
    const release = deferred<void>();
    let cleaned = false;
    const fixture = await world(t, {
      fault: async (point) => {
        if (cleaned && point === "artifact.write.before") {
          cleaned = false;
          writing.resolve();
          await release.promise;
        }
      },
    });
    const { backend, runtime } = fixture;
    t.after(
      runtime.subscribe({}, caller, (event) => {
        if (event.kind === "committed" && event.transition.kind === "cleanup_observed")
          cleaned = true;
      }),
    );
    accepted(
      await runtime.execute(
        { requestId: "start", command: { kind: "create", workers: [worker("base")] } },
        caller,
      ),
    );
    const run = await backend.waitStarted(ref("base"));
    await backend.complete(ref("base"));
    await writing.promise;
    const cancellation = runtime.execute(
      { requestId: "cancel", command: { kind: "cancel", scope: "run" } },
      caller,
    );
    release.resolve();
    accepted(await cancellation);
    const [result] = (await runtime.wait({}, caller)).results;
    assert.equal(result.execution.phase === "ended" && result.execution.reason, "cancelled");
    await fixture.reopen();
    const state = await fixture.status();
    const key = assignmentKey(ref("base"));
    assert.equal(state.attempts[run.launch.attemptId].outcome?.reason, "completed");
    assert.equal(run.stopCount, 1);
    assert.equal(state.results[key].artifact.digest, digestValue(result));
    assert.deepEqual(
      Object.values(state.outbox).map((record) => "result" in record && record.result),
      [state.results[key].artifact],
    );
    assert.deepEqual(state.results[key].result, result);
    assert.equal(fixture.workspace.resources.size, 0);
  },
);

for (const lost of ["first", "adjacent"])
  test(
    "losing the " + lost + " intent barrier fences just-written targeted sends",
    { timeout: 10000 },
    async (t) => {
      let syncs = 0;
      let checking = false;
      const sent: string[] = [];
      const fixture = await world(t, {
        expectFence: true,
        notifications: {
          deduplicates: true,
          async deliver(notice) {
            sent.push(notice.id);
            return { status: "delivered" };
          },
        },
        fault(point) {
          if (checking && point === "journal.sync.after" && ++syncs === (lost === "first" ? 1 : 2))
            throw new Error("lost intent sync");
        },
      });
      const workers = ["a", "b", "c"];
      accepted(
        await fixture.runtime.execute(
          {
            requestId: "create",
            command: { kind: "create", workers: workers.map((id) => worker(id)) },
          },
          caller,
        ),
      );
      for (const id of workers) await fixture.backend.complete(ref(id));
      await fixture.runtime.wait({}, caller);
      const before = await fixture.status();
      const ids = Object.keys(before.outbox);
      checking = true;
      await Promise.all(
        ids.map((notificationId) =>
          assert.rejects(fixture.runtime.deliverNotifications(caller, { notificationId }), {
            code: "commit_unknown",
          }),
        ),
      );
      const after = await fixture.status();
      assert.equal(after.revision, before.revision + (lost === "first" ? 0 : 1));
      if (lost === "first") assert.deepEqual(sent, []);
      else {
        assert.deepEqual(sent, ids.slice(0, sent.length));
        assert(sent.length <= 1);
        assert.equal(after.outbox[ids[0]].state, "dispatch_intent");
      }
      for (const id of ids.slice(lost === "first" ? 0 : 1))
        assert.deepEqual(after.outbox[id], before.outbox[id]);
      await assert.rejects(fixture.runtime.close(), { code: "commit_unknown" });
      const inspection = await inspectStore(fixture.directory);
      assert(inspection.owner);
      assert.equal(inspection.tail.length, 0);
      const attempts = inspection.frames
        .slice(before.revision)
        .map((frame) => frame.record.transition);
      assert.equal(attempts.length, lost === "first" ? 1 : ids.length);
      for (const [i, attempt] of attempts.entries()) {
        assert(attempt.kind === "outbox_state");
        assert.equal(attempt.state, "dispatch_intent");
        assert.equal(attempt.notificationId, ids[i]);
      }
    },
  );

test("reattaching a large outbox never sends a durable prefix on its own", async (t) => {
  let syncing = false;
  let syncs = 0;
  const sent: string[] = [];
  const fixture = await world(t, {
    expectFence: true,
    notifications: {
      deduplicates: true,
      async deliver(notice) {
        sent.push(notice.id);
        return { status: "delivered" };
      },
    },
    fault(point) {
      if (syncing && point === "journal.sync.after" && ++syncs === 2)
        throw new Error("lost final intent sync");
    },
  });
  accepted(await fixture.runtime.execute(createBase, caller));
  await fixture.backend.waitStarted(ref("base"));
  const messages = fixture.runtime.bindMessages(ref("base"));
  for (let index = 0; index < 128; index++)
    await messages.send({ messageId: "update-" + index, text: "Progress" });
  await fixture.backend.complete(ref("base"));
  await fixture.runtime.wait({}, caller);
  const before = await fixture.status();
  const ids = Object.keys(before.outbox);
  assert.equal(ids.length, 129);
  syncing = true;
  await assert.rejects(fixture.runtime.deliverNotifications(caller), { code: "commit_unknown" });
  assert.deepEqual(sent, []);
  const after = await fixture.status();
  assert.equal(after.revision, before.revision + 128);
  assert.deepEqual(after.outbox[ids[128]], before.outbox[ids[128]]);
  await assert.rejects(fixture.runtime.close(), { code: "commit_unknown" });
  const inspection = await inspectStore(fixture.directory);
  assert(inspection.owner);
  const attempts = inspection.frames.slice(before.revision);
  assert.deepEqual(
    attempts.map(({ record: { transition } }) => {
      assert(transition.kind === "outbox_state");
      assert.equal(transition.state, "dispatch_intent");
      return transition.notificationId;
    }),
    ids,
  );
});

test("an uncertain sync publishes none of the parent receipts and retains every proof", async (t) => {
  const saved = deferred<ArtifactRef>();
  let consuming = false;
  const fixture = await world(t, {
    expectFence: true,
    notifications: {
      deduplicates: true,
      async deliver(_notice, { artifacts }) {
        saved.resolve(await artifacts.put(Buffer.from("parent branch")));
        return { status: "delivered" };
      },
    },
    fault(point) {
      if (consuming && point === "journal.sync.after") throw new Error("lost receipt sync");
    },
  });
  const workers = ["a", "b", "c"];
  accepted(
    await fixture.runtime.execute(
      {
        requestId: "create",
        command: { kind: "create", workers: workers.map((id) => worker(id)) },
      },
      caller,
    ),
  );
  for (const id of workers) await fixture.backend.complete(ref(id));
  await fixture.runtime.wait({}, caller);
  await fixture.runtime.deliverNotifications(caller);
  const before = await fixture.status();
  const checkpoint = await saved.promise;
  const ids = Object.keys(before.outbox);
  assert.equal(ids.length, workers.length);
  consuming = true;
  await Promise.all(
    ids.map((id) =>
      assert.rejects(fixture.runtime.recordNotificationConsumption(id, checkpoint, caller), {
        code: "commit_unknown",
      }),
    ),
  );
  assert.deepEqual(await fixture.status(), before);
  await assert.rejects(fixture.runtime.close(), { code: "commit_unknown" });
  const inspection = await inspectStore(fixture.directory);
  assert(inspection.owner);
  assert.equal(inspection.tail.length, 0);
  const receipts = inspection.frames.slice(before.revision);
  assert.equal(receipts.length, ids.length);
  for (const [i, frame] of receipts.entries()) {
    const receipt = frame.record.transition;
    assert(receipt.kind === "outbox_state");
    assert.equal(receipt.state, "consumed");
    assert.equal(receipt.notificationId, ids[i]);
    assert.deepEqual(receipt.checkpoint, checkpoint);
  }
});

test("evidence of parent consumption outranks a late targeted transport reply", async (t) => {
  const sending = deferred<ArtifactRef>();
  const reply = deferred<void>();
  const fixture = await world(t, {
    notifications: {
      deduplicates: true,
      async deliver(notice, { artifacts }) {
        sending.resolve(await artifacts.put(Buffer.from(notice.id)));
        await reply.promise;
        return { status: "delivered" };
      },
    },
  });
  accepted(await fixture.runtime.execute(createBase, caller));
  await fixture.backend.complete(ref("base"));
  await fixture.runtime.wait({}, caller);
  const notificationId = Object.keys((await fixture.status()).outbox)[0];
  const delivery = fixture.runtime.deliverNotifications(caller, { notificationId });
  const checkpoint = await sending.promise;
  try {
    await fixture.runtime.recordNotificationConsumption(notificationId, checkpoint, caller);
    assert.deepEqual(await fixture.runtime.deliverNotifications(caller, { notificationId }), []);
  } finally {
    reply.resolve();
  }
  assert.deepEqual(await delivery, [{ id: notificationId, state: "consumed" }]);
  assert.deepEqual(
    (await fixture.status()).outbox[notificationId].attempts.map((a) => a.state),
    ["dispatch_intent", "consumed"],
  );
});

test(
  "targeted deliveries start with one intent, group the rest and reserve each attempt once",
  { timeout: 10_000 },
  async (t) => {
    const atSync = deferred<void>();
    const release = deferred<void>();
    const sent: string[] = [];
    let checking = false;
    let writes = 0;
    const barriers: number[] = [];
    const fixture = await world(t, {
      fault: async (point) => {
        if (!checking) return;
        if (point === "journal.write.after") writes++;
        if (point !== "journal.sync.before") return;
        barriers.push(writes);
        if (barriers.length === 1) {
          atSync.resolve();
          await release.promise;
        }
      },
    });
    const workers = ["a", "b", "c"];
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "start",
          command: { kind: "create", workers: workers.map((id) => worker(id)) },
        },
        caller,
      ),
    );
    for (const id of workers) await fixture.backend.complete(ref(id));
    await fixture.runtime.wait({}, caller);
    await fixture.reopen({
      notifications: {
        deduplicates: true,
        async deliver(notice) {
          sent.push(notice.id);
          return { status: "delivered" };
        },
      },
    });
    const ids = Object.keys((await fixture.status()).outbox);
    checking = true;
    const send = (notificationId: string) =>
      fixture.runtime.deliverNotifications(caller, { notificationId });
    const first = ids.map(send);
    const duplicate = send(ids[0]);
    const all = fixture.runtime.deliverNotifications(caller);
    await atSync.promise;
    try {
      assert.equal(writes, 1);
      assert.deepEqual(sent, []);
    } finally {
      release.resolve();
    }
    assert.deepEqual(
      await Promise.all(first),
      ids.map((id) => [{ id, state: "delivered" }]),
    );
    assert.deepEqual(await duplicate, []);
    assert.deepEqual(await all, []);
    assert.deepEqual(barriers.slice(0, 2), [1, ids.length]);
    assert.deepEqual(sent.sort(), ids.toSorted());
    const state = await fixture.status();
    for (const id of ids) {
      const { attempts } = state.outbox[id];
      assert.deepEqual(
        attempts.map((a) => a.state),
        ["dispatch_intent", "delivered"],
      );
      assert.equal(attempts[0].id, attempts[1].id);
    }
  },
);

test("an invalid targeted notice cannot skip a valid neighbor or block a retry after a lost reply", async (t) => {
  let attempts = 0;
  const fixture = await world(t, {
    notifications: {
      deduplicates: true,
      async deliver() {
        if (++attempts === 1) throw new Error("lost acknowledgment");
        return { status: "delivered" };
      },
    },
  });
  accepted(await fixture.runtime.execute(createBase, caller));
  await fixture.backend.complete(ref("base"));
  await fixture.runtime.wait({}, caller);
  const id = Object.keys((await fixture.status()).outbox)[0];
  const send = (notificationId: string) =>
    fixture.runtime.deliverNotifications(caller, { notificationId });
  const [first, , duplicate] = await Promise.all([
    send(id),
    assert.rejects(send("__proto__"), { code: "invalid_input" }),
    send(id),
  ]);
  assert.deepEqual(first, [{ id, state: "uncertain" }]);
  assert.deepEqual(duplicate, []);
  assert.deepEqual(await send(id), [{ id, state: "delivered" }]);
  assert.equal(attempts, 2);
  const history = (await fixture.status()).outbox[id].attempts;
  assert.deepEqual(
    history.map((a) => a.state),
    ["dispatch_intent", "uncertain", "dispatch_intent", "delivered"],
  );
  assert.notEqual(history[0].id, history[2].id);
});

test(
  "pending notices rebuild in journal order and share sync without early or duplicate delivery",
  { timeout: 10000 },
  async (t) => {
    const syncing = deferred<void>();
    const release = deferred<void>();
    const seen: string[] = [];
    let checking = false;
    let writes = 0;
    let syncs = 0;
    let checkpoint: ArtifactRef | undefined;
    const fixture = await world(t, {
      fault: async (point) => {
        if (!checking) return;
        if (point === "journal.write.after") writes++;
        if (point === "journal.sync.before" && ++syncs === 1) {
          syncing.resolve();
          await release.promise;
        }
      },
    });
    const workers = ["a", "b", "c"];
    accepted(
      await fixture.runtime.execute(
        {
          requestId: "start",
          command: { kind: "create", workers: workers.map((id) => worker(id)) },
        },
        caller,
      ),
    );
    for (const id of workers) await fixture.backend.complete(ref(id));
    await fixture.runtime.wait({}, caller);
    const ids = Object.keys((await fixture.status()).outbox);
    await fixture.reopen({
      notifications: {
        deduplicates: true,
        async deliver(notice, context) {
          seen.push(notice.id);
          checkpoint = await context.artifacts.put(Buffer.from("saved parent"));
          return { status: "delivered" };
        },
      },
    });
    checking = true;
    const first = fixture.runtime.deliverNotifications(caller);
    await syncing.promise;
    const duplicate = fixture.runtime.deliverNotifications(caller);
    try {
      assert.deepEqual(seen, []);
      assert.equal(writes, ids.length);
    } finally {
      release.resolve();
    }
    assert.deepEqual(
      (await first).map((item) => item.id),
      ids,
    );
    assert.deepEqual(await duplicate, []);
    assert.deepEqual(seen.sort(), ids.slice().sort());
    assert.deepEqual(await fixture.runtime.deliverNotifications(caller), []);
    const parent = checkpoint;
    assert(parent);
    const before = syncs;
    await Promise.all(
      ids.map((id) => fixture.runtime.recordNotificationConsumption(id, parent, caller)),
    );
    assert.equal(syncs, before + 1);
    assert.equal(writes, ids.length * 3);
    assert(
      Object.values((await fixture.status()).outbox).every((entry) => entry.state === "consumed"),
    );
  },
);

test("reentrant subscription snapshots keep every published revision across later writes", async (t) => {
  const { runtime, backend } = await world(t);
  const snapshots: CoreState[] = [];
  const transitions: Transition[] = [];
  const unsubscribe = runtime.subscribe({ since: 0 }, caller, (event) => {
    if (event.kind !== "committed") return;
    transitions.push(event.transition);
    const leave = runtime.subscribe({}, caller, (view) => {
      if (view.kind === "snapshot") snapshots.push(view.snapshot);
    });
    leave();
  });
  t.after(unsubscribe);
  accepted(
    await runtime.execute(
      {
        requestId: "create",
        command: { kind: "create", workers: [worker("one"), worker("two")] },
      },
      caller,
    ),
  );
  const one = await backend.waitStarted(ref("one"));
  await backend.waitStarted(ref("two"));
  await Promise.all(
    (["started", "completed"] as const).map((status) =>
      one.observe({
        kind: "response",
        attemptId: one.launch.attemptId,
        responseId: "__proto__",
        status,
      }),
    ),
  );
  await Promise.all([backend.complete(ref("two")), backend.complete(ref("one"))]);
  assert.equal((await runtime.wait({}, caller)).status, "settled");
  assert.equal(snapshots.length, transitions.length);
  assert.deepEqual(runtime.diagnostics(), []);
  let expected = initialState(caller.run);
  for (const [index, transition] of transitions.entries()) {
    expected = reduce(expected, transition, index + 1);
    assert.deepEqual(snapshots[index], expected);
    assert(Object.isFrozen(snapshots[index].attempts));
  }
});

test(
  "a child wait checks a shared chain once, keeps target order and separates both blocking reasons",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await world(t, { grants: nestedGrants });
    const { runtime } = fixture;
    accepted(
      await runtime.execute(
        {
          requestId: "start",
          command: {
            kind: "create",
            workers: [worker("lead"), worker("outside")],
            config: { execution: { maxConcurrent: 1 } },
          },
        },
        nestedCaller,
      ),
    );
    await fixture.backend.waitStarted(ref("lead"));
    const port = runtime.bindChild(ref("lead"));
    const chain = Array.from({ length: 48 }, (_, i) =>
      worker("child-" + i, i ? ["child-" + (i - 1)] : []),
    );
    const leaves = Array.from({ length: 48 }, (_, i) => worker("leaf-" + i, ["child-47"]));
    const children = [...chain, ...leaves];
    accepted(
      await port.execute({
        requestId: "more",
        command: { kind: "add", workers: [...children, worker("blocked", ["lead", "child-47"])] },
      }),
    );
    const requested = children.map((child) => child.id);
    const response = await port.wait({ workers: requested.toReversed(), next: true });
    assert.equal(response.status, "capacity_blocked");
    assert.deepEqual(
      response.targets,
      requested.map((id) => ref(id)),
    );
    assert(response.targets.every(Object.isFrozen));
    const blocked = await port.wait({});
    assert.equal(blocked.status, "dependency_blocked");
    assert.deepEqual(blocked.targets, [...response.targets, ref("blocked")]);
    await assert.rejects(port.wait({ workers: ["outside"] }), { code: "capability_denied" });
    const state = indexSnapshot(structuredClone(await fixture.status()));
    let visits = 0;
    for (const assignment of Object.values(state.assignments)) {
      const after = assignment.after;
      Object.defineProperty(assignment, "after", {
        enumerable: true,
        get() {
          visits++;
          return after;
        },
      });
    }
    const probe = new ChildBindings(runtime, async (select) => select(state)).bind(ref("lead"));
    assert.deepEqual(await probe.wait({ workers: requested }), response);
    assert(visits <= 2 * children.length);
    assert.equal((await runtime.close()).status, "closed");
    assert.equal(fixture.backend.launches.length, 1);
    assert.equal(fixture.workspace.resources.size, 0);
  },
);

test(
  "queued stops release the command queue during publication, sync together and resume after close",
  { timeout: 10_000 },
  async (t) => {
    const writing = deferred<void>();
    const allowWrites = deferred<void>();
    const syncing = deferred<void>();
    const allowSync = deferred<void>();
    const settled: string[] = [];
    let paused = false;
    let waitForSync = false;
    let writes = 0;
    let artifacts = 0;
    const fixture = await world(t, {
      execution: false,
      async fault(point) {
        if (paused && point === "artifact.write.before") {
          paused = false;
          writing.resolve();
          await allowWrites.promise;
        }
        if (point === "artifact.sync.after") artifacts++;
        if (waitForSync && point === "journal.write.after") writes++;
        if (waitForSync && point === "journal.sync.before") {
          waitForSync = false;
          syncing.resolve();
          await allowSync.promise;
        }
      },
    });
    const names = Array.from({ length: 37 }, (_, i) => "w" + i);
    const stop = { requestId: "stop", command: { kind: "cancel", scope: "run" } };
    accepted(
      await fixture.runtime.execute(
        { requestId: "start", command: { kind: "create", workers: names.map((id) => worker(id)) } },
        caller,
      ),
    );
    const receipt = await fixture.runtime.execute(stop, caller);
    accepted(receipt);
    paused = true;
    artifacts = 0;
    await fixture.reopen();
    t.after(
      fixture.runtime.subscribe({}, caller, (event) => {
        if (event.kind === "committed" && event.transition.kind === "settled")
          settled.push(event.transition.result.ref.worker);
      }),
    );
    try {
      await writing.promise;
      assert.deepEqual(await fixture.runtime.execute(stop, caller), receipt);
      assert.deepEqual((await fixture.status()).results, {});
      waitForSync = true;
      allowWrites.resolve();
      await syncing.promise;
      assert(writes > 1 && writes < names.length);
      assert.equal(artifacts, writes);
      assert.deepEqual(settled, []);
      const closing = fixture.runtime.close();
      allowSync.resolve();
      assert.equal((await closing).status, "closed");
      assert.deepEqual(settled, names.slice(0, writes));
    } finally {
      allowWrites.resolve();
      allowSync.resolve();
    }

    await fixture.reopen();
    const { results } = await fixture.runtime.wait({}, caller);
    assert.equal(results.length, names.length);
    assert.deepEqual(
      Object.keys((await fixture.status()).results),
      names.map((id) => assignmentKey(ref(id))),
    );
    for (const result of results) {
      assert.deepEqual(result.execution, {
        phase: "ended",
        reason: "cancelled",
        cleanup: "confirmed",
      });
      assert.equal(result.usage.total?.input, 0);
    }
    assert.equal(fixture.backend.launches.length, 0);
    assert.equal(fixture.workspace.resources.size, 0);
    assert.deepEqual(await fixture.runtime.execute(stop, caller), receipt);
  },
);

for (const point of [
  "artifact.sync.before",
  "journal.write.after",
  "journal.directory-sync.after",
]) {
  test(
    "a queued cancellation failure at " +
      point +
      " fences publication and retains the written prefix",
    { timeout: 10_000 },
    async (t) => {
      const injected = deferred<void>();
      let writing = false;
      let written = 0;
      let calls = 0;
      const fixture = await world(t, {
        execution: false,
        expectFence: true,
        fault(at) {
          if (!writing) return;
          if (at === "journal.write.after") written++;
          if (at === point && ++calls === (point === "journal.directory-sync.after" ? 1 : 2)) {
            injected.resolve();
            throw new Error("Injected cancellation failure");
          }
        },
      });
      const workers = Array.from({ length: 4 }, (_, i) => worker("queued-" + i));
      accepted(
        await fixture.runtime.execute(
          {
            requestId: "create",
            command: { kind: "create", workers },
          },
          caller,
        ),
      );
      accepted(
        await fixture.runtime.execute(
          {
            requestId: "stop",
            command: { kind: "cancel", scope: "run" },
          },
          caller,
        ),
      );
      const before = await fixture.status();
      writing = true;
      await fixture.reopen();
      let seen = 0;
      fixture.runtime.subscribe({}, caller, (event) => {
        if (event.kind === "committed") seen++;
      });
      await injected.promise;
      await assert.rejects(fixture.runtime.close(), { code: "commit_unknown" });
      assert.equal(seen, 0);
      assert.equal(fixture.backend.launches.length, 0);
      const inspection = await inspectStore(fixture.directory);
      assert(inspection.owner);
      assert.equal(inspection.tail.length, 0);
      const retained = inspection.frames.slice(before.revision);
      assert.equal(retained.length, written);
      assert.equal(
        written,
        point === "artifact.sync.before" ? 0 : point === "journal.write.after" ? 2 : workers.length,
      );
      for (const [i, frame] of retained.entries()) {
        const transition = frame.record.transition;
        assert(transition.kind === "settled");
        assert.deepEqual(transition.result.ref, ref(workers[i].id));
      }
    },
  );
}
