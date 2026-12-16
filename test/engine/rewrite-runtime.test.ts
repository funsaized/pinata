import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import {
  link,
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { assignmentKey, type CallerAuthority, type Grants } from "../../engine/contracts/common.ts";
import { canonicalJson, digestValue } from "../../engine/contracts/digest.ts";
import {
  transitionArtifacts,
  type AssignmentResult,
  type CommandReceipt,
  type Transition,
} from "../../engine/contracts/lifecycle.ts";
import type { BackendOutcome } from "../../engine/contracts/backend.ts";
import type { Manifest } from "../../engine/contracts/storage.ts";
import { assignmentOrder, indexSnapshot, readiness } from "../../engine/core/indexes.ts";
import { dependencyResults, initialState, reduce } from "../../engine/core/state.ts";
import { assignmentUsage } from "../../engine/core/usage.ts";
import { Runtime, type RuntimeOptions, type WorkerResolver } from "../../engine/runtime/index.ts";
import { openSavedSource } from "../../engine/sources/saved.ts";
import { checkpointCursor, matchesCheckpoint } from "../../engine/storage/checkpoint.ts";
import { DurableStore, readOwner, reconcileStore } from "../../engine/storage/index.ts";
import { SerialQueue } from "../../engine/storage/serial-queue.ts";
import { finishReplay } from "../../engine/storage/replay.ts";

const executeFile = promisify(execFile);
const runtimeUrl = new URL("../../engine/runtime/index.ts", import.meta.url).href;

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
  run: "run-fixture",
  grants,
};
const resolveWorkers: WorkerResolver = async (requests, _caller, artifacts) => {
  const definition = await artifacts.putArtifact(
    Buffer.from("Fixture definition. No model is invoked."),
  );
  return requests.map((request) => ({
    id: request.id,
    agent: request.agent,
    ...(request.origin ? { origin: request.origin } : {}),
    definition,
    fallbacks: [],
    tools: ["read", "write"],
    access: "write",
    workspace: request.workspace ?? "shared",
    backend: request.backend ?? "in-process",
    lifetime: request.lifetime ?? "attached",
    depth: 0,
    grants,
  }));
};
const worker = (id: string, after: unknown[] = []) => ({
  id,
  agent: "fixture",
  task: `Inspect ${id}`,
  after,
});
const create = { requestId: "create", command: { kind: "create", workers: [worker("base")] } };

async function fixture(t: TestContext, options: Partial<RuntimeOptions> = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pinata-rewrite-runtime-")));
  const manifest: Manifest = {
    schemaVersion: 1,
    run: caller.run,
    workspace: directory,
    store: directory,
    createdAt: "2026-11-08T00:00:00.000Z",
  };
  let runtime = await Runtime.open({ directory, manifest, resolveWorkers, ...options });
  t.after(async () => {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    manifest,
    get runtime() {
      return runtime;
    },
    async reopen(replacement: Partial<RuntimeOptions> = {}) {
      await runtime.close();
      runtime = await Runtime.open({ directory, resolveWorkers, ...options, ...replacement });
      return runtime;
    },
  };
}

function accepted(
  receipt: CommandReceipt,
): asserts receipt is Extract<CommandReceipt, { status: "accepted" }> {
  assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
}

test("replacement origins require an existing same-run assignment and survive replay without copying context or authority", async (t) => {
  const world = await fixture(t);
  accepted(await world.runtime.execute(create, caller));
  const origin = { run: caller.run, worker: "base", assignment: 1 };
  for (const invalidOrigin of [
    { ...origin, assignment: 2 },
    { ...origin, worker: "missing" },
    { ...origin, run: "another-run" },
  ]) {
    const before = await world.runtime.query({ kind: "status" }, caller);
    const rejected = await world.runtime.execute(
      {
        requestId: `invalid-${JSON.stringify(invalidOrigin)}`,
        command: { kind: "add", workers: [{ ...worker("replacement"), origin: invalidOrigin }] },
      },
      caller,
    );
    assert.equal(rejected.status, "rejected");
    if (rejected.status !== "rejected") throw new Error("Expected invalid origin rejection");
    assert.equal(rejected.error.field, "origin");
    assert.deepEqual(await world.runtime.query({ kind: "status" }, caller), before);
  }
  const request = {
    requestId: "replacement",
    command: {
      kind: "add",
      workers: [{ ...worker("replacement"), origin, workspace: "worktree" }],
    },
  };
  const receipt = await world.runtime.execute(request, caller);
  accepted(receipt);
  await world.reopen();
  assert.deepEqual(await world.runtime.execute(request, caller), receipt);
  const status = await world.runtime.query({ kind: "status" }, caller);
  assert(status.kind === "status");
  assert.deepEqual(status.state.workers.replacement.origin, origin);
  assert.equal(status.state.workers.replacement.workspace, "worktree");
  assert.equal(status.state.workers.replacement.context, undefined);
  assert.deepEqual(status.state.workers.replacement.grants, grants);
  const assignment = status.state.assignments[assignmentKey({ ...origin, worker: "replacement" })];
  assert.deepEqual(assignment.after, []);
  assert.deepEqual(assignment.inputs, []);
  assert.deepEqual(assignment.context, []);
});

test("replacement acceptance rejects missing exact dependencies without reserving a worker", async (t) => {
  const world = await fixture(t);
  accepted(await world.runtime.execute(create, caller));
  const invalid = await world.runtime.execute(
    {
      requestId: "audit-invalid",
      command: {
        kind: "add",
        workers: [worker("audit", [{ run: caller.run, worker: "base", assignment: 999 }])],
      },
    },
    caller,
  );
  assert.equal(invalid.status, "rejected");
  if (invalid.status !== "rejected") return;
  assert.equal(invalid.error.code, "dependency_missing");
  const before = await world.runtime.query({ kind: "status" }, caller);
  assert.equal(before.kind, "status");
  if (before.kind !== "status") return;
  assert.deepEqual(Object.keys(before.state.workers), ["base"]);
  assert.equal(before.state.revision, 1);
  assert.equal(Object.keys(before.state.inbox).length, 1);
  const corrected = await world.runtime.execute(
    {
      requestId: "audit-corrected",
      command: { kind: "add", workers: [worker("audit", ["base"])] },
    },
    caller,
  );
  accepted(corrected);
  assert.equal(corrected.revision, 2);
  const after = await world.runtime.query({ kind: "status" }, caller);
  if (after.kind !== "status") throw new Error("Expected status");
  assert.deepEqual(
    after.state.assignments[assignmentKey({ run: caller.run, worker: "audit", assignment: 1 })]
      .after,
    [{ run: caller.run, worker: "base", assignment: 1 }],
  );
});

test("an exact retry shares only the authorized immutable receipt of its run", async (t) => {
  const world = await fixture(t);
  const lookup = { kind: "receipt", requestId: create.requestId };
  const receipt = await world.runtime.execute(create, caller);
  accepted(receipt);
  assert(Object.isFrozen(receipt.resolved[0].grants.tools));
  assert.throws(() => receipt.resolved[0].grants.tools.pop(), TypeError);
  const other = { ...caller, run: "different" };
  const denied = await world.runtime.execute(create, other);
  assert(denied.status === "rejected");
  assert.equal(denied.error.code, "capability_denied");
  await assert.rejects(world.runtime.query(lookup, other), { code: "capability_denied" });
  const conflict = await world.runtime.execute({ ...create, expectedRevision: 0 }, caller);
  assert(conflict.status === "rejected");
  assert.equal(conflict.error.code, "conflict");
  accepted(
    await world.runtime.execute({ requestId: "detach", command: { kind: "background" } }, caller),
  );
  const { runtime } = world;
  assert.equal(await runtime.execute(create, caller), receipt);
  const query = await runtime.query(lookup, caller);
  assert(query.kind === "receipt" && Object.isFrozen(query));
  assert.equal(query.receipt, receipt);
  const status = await runtime.query({ kind: "status" }, caller);
  assert(status.kind === "status");
  assert.equal(status.state.receipts.create.receipt, receipt);
  await world.reopen();
  const replay = await world.runtime.query(lookup, caller);
  assert(replay.kind === "receipt");
  assert.deepEqual(replay.receipt, receipt);
  assert.notEqual(replay.receipt, receipt);
  assert.equal(await world.runtime.execute(create, caller), replay.receipt);
  const recovered = await world.runtime.query({ kind: "status" }, caller);
  assert(recovered.kind === "status");
  assert.equal(recovered.state.receipts.create.receipt, replay.receipt);
  assert.equal(await world.runtime.execute(create, caller), replay.receipt);
});

test("lost acceptance replies and concurrent exact retries preserve one receipt and inbox message", async (t) => {
  const world = await fixture(t);
  accepted(await world.runtime.execute(create, caller));
  const followUp = {
    requestId: "follow-up",
    expectedRevision: 1,
    command: { kind: "follow_up", worker: "base", messageId: "message-2", text: "Continue" },
  };
  const receipts = await Promise.all(
    Array.from({ length: 8 }, () => world.runtime.execute(followUp, caller)),
  );
  accepted(receipts[0]);
  for (const receipt of receipts) assert.deepEqual(receipt, receipts[0]);
  assert.equal(receipts[0].assignments[0].assignment, 2);
  const before = await world.runtime.query({ kind: "status" }, caller);
  await world.reopen({
    resolveWorkers: async () => {
      throw new Error("An exact retry must not resolve definitions again");
    },
  });
  const after = await world.runtime.query({ kind: "status" }, caller);
  assert.deepEqual(after, before);
  assert.deepEqual(await world.runtime.execute(followUp, caller), receipts[0]);
  const conflict = await world.runtime.execute(
    { ...followUp, command: { ...followUp.command, text: "Different" } },
    caller,
  );
  assert.equal(conflict.status, "rejected");
  if (conflict.status !== "rejected") return;
  assert.equal(conflict.error.code, "conflict");
  const status = await world.runtime.query({ kind: "status" }, caller);
  if (status.kind !== "status") throw new Error("Expected status");
  assert.equal(status.state.latest.base, 2);
  assert.equal(Object.keys(status.state.inbox).length, 2);
});

test("concurrent follow-up and add resolve name dependencies at their accepted revision", async (t) => {
  const world = await fixture(t);
  accepted(await world.runtime.execute(create, caller));
  const [followUp, addition] = await Promise.all([
    world.runtime.execute(
      {
        requestId: "follow-up",
        command: { kind: "follow_up", worker: "base", messageId: "message-2", text: "Continue" },
      },
      caller,
    ),
    world.runtime.execute(
      { requestId: "add", command: { kind: "add", workers: [worker("audit", ["base"])] } },
      caller,
    ),
  ]);
  accepted(followUp);
  accepted(addition);
  assert.equal(followUp.revision, 2);
  assert.equal(addition.revision, 3);
  const status = await world.runtime.query({ kind: "status" }, caller);
  if (status.kind !== "status") throw new Error("Expected status");
  assert.equal(
    status.state.assignments[assignmentKey({ run: caller.run, worker: "audit", assignment: 1 })]
      .after[0].assignment,
    2,
  );
});

test("steering and follow-up messages commit atomically and duplicate message IDs do not allocate assignments", async (t) => {
  const world = await fixture(t);
  accepted(await world.runtime.execute(create, caller));
  accepted(
    await world.runtime.execute(
      {
        requestId: "steer",
        command: { kind: "steer", worker: "base", messageId: "steer-1", text: "Look here first" },
      },
      caller,
    ),
  );
  const rejected = await world.runtime.execute(
    {
      requestId: "follow",
      command: { kind: "follow_up", worker: "base", messageId: "steer-1", text: "Continue" },
    },
    caller,
  );
  assert.equal(rejected.status, "rejected");
  const status = await world.runtime.query({ kind: "status" }, caller);
  if (status.kind !== "status") throw new Error("Expected status");
  assert.equal(status.state.latest.base, 1);
  assert.equal(status.state.inbox["steer-1"].target.assignment, 1);
  assert.equal(status.state.inbox["steer-1"].state, "recorded");
  assert.equal(status.state.revision, 2);
});

test("large acceptance and queued cancellation publish only after their own sync barriers", async (t) => {
  const visible: number[] = [];
  const committed: number[] = [];
  const world = await fixture(t, {
    fault(point) {
      if (point !== "journal.sync.before") return;
      const stop = world.runtime.subscribe({}, caller, (event) => {
        if (event.kind === "snapshot") visible.push(event.snapshot.revision);
      });
      stop();
    },
  });
  const workers = Array.from({ length: 513 }, (_, i) => worker("peer-" + i));
  const stop = world.runtime.subscribe({ since: 0 }, caller, (event) => {
    if (event.kind === "committed") committed.push(event.revision);
  });
  const [first, middle, last] = await Promise.all([
    world.runtime.execute({ requestId: "all", command: { kind: "create", workers } }, caller),
    world.runtime.query({ kind: "status" }, caller),
    world.runtime.execute({ requestId: "stop", command: { kind: "cancel", scope: "run" } }, caller),
  ]);
  stop();
  accepted(first);
  accepted(last);
  assert.equal(first.assignments.length, workers.length);
  assert.deepEqual(last.resolved, first.resolved);
  assert.deepEqual(visible, [0, 1]);
  assert.deepEqual(committed, [1, 2]);
  assert(middle.kind === "status");
  assert.equal(middle.state.revision, 1);
  assert.deepEqual(middle.state.cancelled, {});
  await world.reopen();
  const final = await world.runtime.query({ kind: "status" }, caller);
  assert(final.kind === "status");
  assert.equal(Object.keys(final.state.cancelled).length, workers.length);
  assert.deepEqual(final.state.receipts.stop.receipt, last);
});

test("subscriptions replay committed IDs, isolate failing hooks and preserve immutable state", async (t) => {
  const world = await fixture(t);
  accepted(await world.runtime.execute(create, caller));
  const events: string[] = [];
  const unsubscribe = world.runtime.subscribe({ since: 0 }, caller, (event) => {
    if ("id" in event) events.push(event.id);
  });
  world.runtime.subscribe({ since: 0 }, caller, (event) => {
    if (event.kind === "committed" && event.transition.kind === "accepted")
      event.transition.workers[0].tools.push("unauthorized");
  });
  accepted(
    await world.runtime.execute(
      {
        requestId: "follow",
        command: { kind: "follow_up", worker: "base", messageId: "message-2", text: "Continue" },
      },
      caller,
    ),
  );
  assert.equal(events.length, 2);
  assert.equal(world.runtime.diagnostics().length, 1);
  const status = await world.runtime.query({ kind: "status" }, caller);
  if (status.kind !== "status") throw new Error("Expected status");
  assert.deepEqual(status.state.workers.base.tools, ["read", "write"]);
  assert.throws(() => status.state.workers.base.tools.push("unauthorized"), TypeError);
  unsubscribe();
  const oldEvents = [...events];
  await world.reopen();
  const replay = await world.runtime.query({ kind: "events", since: 0 }, caller);
  if (replay.kind !== "events") throw new Error("Expected events");
  assert.deepEqual(
    replay.events.map((event) => ("id" in event ? event.id : "")),
    oldEvents,
  );
  const suffix: string[] = [];
  const stopReplay = world.runtime.subscribe({ since: 1 }, caller, (event) => {
    if (event.kind === "committed") suffix.push(event.id);
  });
  assert.deepEqual(suffix, oldEvents.slice(1));
  const queried = await world.runtime.query({ kind: "events", since: 1 }, caller);
  assert.deepEqual(queried, { kind: "events", events: replay.events.slice(1), cursor: 2 });
  for (const since of [2, 3]) {
    assert.deepEqual(await world.runtime.query({ kind: "events", since }, caller), {
      kind: "events",
      events: [],
      cursor: 2,
    });
  }
  accepted(
    await world.runtime.execute(
      { requestId: "capacity", command: { kind: "capacity", maxConcurrent: 1 } },
      caller,
    ),
  );
  assert.equal(suffix.length, 2);
  stopReplay();
});

test("history readers share only immutable transitions within an owner", async (t) => {
  const world = await fixture(t);
  const live: Transition[] = [];
  const stop = world.runtime.subscribe({ since: 0 }, caller, (event) => {
    if (event.kind === "committed") live.push(event.transition);
  });
  accepted(await world.runtime.execute(create, caller));
  accepted(
    await world.runtime.execute(
      {
        requestId: "capacity",
        command: { kind: "capacity", maxConcurrent: 2 },
      },
      caller,
    ),
  );
  stop();
  const read = async () => {
    const result = await world.runtime.query({ kind: "events", since: 0 }, caller);
    assert(result.kind === "events");
    assert(Object.isFrozen(result) && Object.isFrozen(result.events));
    assert.equal(result.cursor, 2);
    const first = result.events[0];
    assert(first.kind === "committed" && first.transition.kind === "accepted");
    assert(Object.isFrozen(first));
    const tools = first.transition.workers[0].tools;
    assert.throws(() => tools.push("forged"), TypeError);
    assert.deepEqual(tools, ["read", "write"]);
    return first;
  };
  const original = await read();
  assert.equal(live.length, 2);
  assert.equal(original.transition, live[0]);
  await world.reopen();

  const seen: Transition[] = [];
  const visits = t.mock.method(DurableStore.prototype, "committedTransition");
  world.runtime.subscribe({ since: 0 }, caller, (event) => {
    if (event.kind === "committed") seen.push(event.transition);
    throw new Error("viewer left");
  })();
  assert.equal(visits.mock.callCount(), 1);
  assert.equal(seen.length, 1);
  assert.equal(world.runtime.diagnostics().length, 1);
  const replay = await read();
  assert.equal(replay.id, original.id);
  assert.notEqual(replay.ownerEpoch, original.ownerEpoch);
  assert.notEqual(replay.transition, original.transition);
  assert.equal(replay.transition, seen[0]);
  assert.equal((await read()).transition, seen[0]);
  assert.deepEqual(replay.transition, original.transition);
});

test("detached subscriptions still report pending failures after shutdown", async (t) => {
  const observed: string[] = [];
  const world = await fixture(t, {
    onDiagnostic(diagnostic) {
      observed.push(diagnostic.message);
      if (diagnostic.message === "view detached") throw new Error("diagnostic failed");
    },
  });
  const reject: Array<(error: Error) => void> = [];
  let calls = 0;
  function pending(): Promise<void> {
    calls++;
    return new Promise((_, fail) => {
      reject.push(fail);
    });
  }
  const remove = world.runtime.subscribe({}, caller, pending);
  remove();
  remove();
  accepted(await world.runtime.execute(create, caller));
  const afterClose = world.runtime.subscribe({}, caller, pending);
  await world.runtime.close();
  assert.equal(calls, 2);
  reject[0](new Error("view detached"));
  reject[1](new Error("host closed"));
  await Promise.resolve();
  afterClose();
  assert.deepEqual(observed, ["view detached", "host closed"]);
  assert.deepEqual(world.runtime.diagnostics(), [
    { kind: "subscriber_failed", message: "view detached" },
    { kind: "subscriber_failed", message: "Diagnostic observer failed: diagnostic failed" },
    { kind: "subscriber_failed", message: "host closed" },
  ]);
});

test("a failing diagnostic observer shares the runtime's recent error limit", async (t) => {
  const world = await fixture(t, {
    onDiagnostic() {
      throw new Error("observer failed");
    },
  });
  for (let i = 0; i < 150; i++) {
    world.runtime.subscribe({}, caller, () => {
      throw new Error(`view ${i}`);
    });
  }
  const errors = world.runtime.diagnostics();
  assert.equal(errors.length, 100);
  assert.equal(errors[0].message, "view 100");
  assert.equal(errors.at(-2)?.message, "view 149");
  assert.equal(errors.at(-1)?.message, "Diagnostic observer failed: observer failed");
});

test("a committed effect intent is never automatically replayed or repeated by the inert dispatcher", async (t) => {
  let dispatches = 0;
  const world = await fixture(t, {
    effectPort: {
      async dispatch() {
        dispatches++;
        throw new Error("Lost effect reply");
      },
    },
  });
  accepted(await world.runtime.execute(create, caller));
  const ref = { run: caller.run, worker: "base", assignment: 1 };
  const observation = await world.runtime.dispatch(ref, caller);
  assert.equal(observation.status, "uncertain");
  assert.equal(dispatches, 1);
  await world.reopen();
  assert.equal(dispatches, 1);
  assert.deepEqual(await world.runtime.dispatch(ref, caller), observation);
  assert.equal(dispatches, 1);
});

test("read-only and cross-run callers cannot accept work", async (t) => {
  const world = await fixture(t);
  for (const authority of [
    { ...caller, kind: "viewer" as const },
    { ...caller, run: "another-run" },
  ]) {
    const receipt = await world.runtime.execute(create, authority);
    assert.equal(receipt.status, "rejected");
    if (receipt.status !== "rejected") throw new Error("Expected rejection");
    assert.equal(receipt.error.code, "capability_denied");
  }
  const status = await world.runtime.query({ kind: "status" }, caller);
  if (status.kind !== "status") throw new Error("Expected status");
  assert.equal(status.state.revision, 0);
});

test("opaque request and message IDs cannot collide with object prototypes", async (t) => {
  const world = await fixture(t);
  const request = {
    requestId: "__proto__",
    command: { kind: "create", workers: [{ ...worker("constructor"), messageId: "__proto__" }] },
  };
  const receipt = await world.runtime.execute(request, caller);
  accepted(receipt);
  assert.deepEqual(await world.runtime.execute(request, caller), receipt);
  await world.reopen();
  assert.deepEqual(await world.runtime.execute(request, caller), receipt);
  const status = await world.runtime.query({ kind: "status" }, caller);
  if (status.kind !== "status") throw new Error("Expected status");
  assert.equal(Object.hasOwn(status.state.workers, "constructor"), true);
  assert.equal(Object.hasOwn(status.state.inbox, "__proto__"), true);
  assert.equal(Object.hasOwn(status.state.receipts, "__proto__"), true);
});

test("fresh-process replay and exact retry return the same committed follow-up", async (t) => {
  const world = await fixture(t);
  accepted(await world.runtime.execute(create, caller));
  const followUp = {
    requestId: "fresh-process-follow",
    command: { kind: "follow_up", worker: "base", messageId: "message-2", text: "Continue" },
  };
  const receipt = await world.runtime.execute(followUp, caller);
  accepted(receipt);
  const before = await world.runtime.query({ kind: "status" }, caller);
  await world.runtime.close();
  const script = `
    import { Runtime } from ${JSON.stringify(runtimeUrl)};
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    const runtime = await Runtime.open({ directory: process.argv[1] });
    const caller = ${JSON.stringify(caller)};
    const receipt = await runtime.execute(${JSON.stringify(followUp)}, caller);
    const status = await runtime.query({ kind: "status" }, caller);
    await runtime.close();
    await writeFile(join(process.argv[1], "child-result.json"), JSON.stringify({ receipt, status }));
  `;
  await executeFile(process.execPath, ["--input-type=module", "-e", script, world.directory]);
  assert.deepEqual(JSON.parse(await readFile(join(world.directory, "child-result.json"), "utf8")), {
    receipt,
    status: before,
  });
  await world.reopen();
});

test("a failed writer releases just its turn and each queued operation runs in its own context", async () => {
  const callers = new AsyncLocalStorage<string>();
  const queue = new SerialQueue();
  const steps: string[] = [];
  let resume = () => {};
  const blocked = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const run = (id: string) =>
    callers.run(id, () =>
      queue.run(async () => {
        assert.equal(callers.getStore(), id);
        steps.push(id);
        if (id === "failed") throw new Error("failed write");
        if (id === "held") await blocked;
        assert.equal(callers.getStore(), id);
      }),
    );
  try {
    const first = run("failed");
    const second = run("held");
    await assert.rejects(first, /failed write/);
    const third = run("next");
    const completed = queue.pending;
    await Promise.resolve();
    assert.deepEqual(steps, ["failed", "held"]);
    resume();
    await completed;
    assert.deepEqual(steps, ["failed", "held", "next"]);
    await Promise.all([second, third]);
    assert.equal(callers.getStore(), undefined);
    await run("later");
  } finally {
    resume();
    callers.disable();
  }
});

test("an interrupted commit reports uncertainty and recovers one receipt after owner reconciliation", async (t) => {
  const world = await fixture(t);
  accepted(await world.runtime.execute(create, caller));
  await world.runtime.close();
  const followUp = {
    requestId: "uncertain-follow",
    command: {
      kind: "follow_up",
      worker: "base",
      messageId: "message-2",
      text: "Continue after an interrupted receipt",
    },
  };
  const script = `
    import { Runtime } from ${JSON.stringify(runtimeUrl)};
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    const runtime = await Runtime.open({
      directory: process.argv[1],
      fault(point) { if (point === "journal.sync.after") throw new Error("Lost receipt after sync"); },
    });
    const caller = ${JSON.stringify(caller)};
    const receipt = await runtime.execute(${JSON.stringify(followUp)}, caller);
    const status = await runtime.query({ kind: "status" }, caller);
    const pending = [runtime.close(),runtime.close()];
    const attempts=await Promise.allSettled(pending);
    attempts.push(...await Promise.allSettled([runtime.close()]));
    for (const attempt of attempts) {
      if(attempt.status!=="rejected")throw new Error("Expected uncertain shutdown");
      const error=attempt.reason;
      if (!(error instanceof Error) || !("code" in error) || error.code !== "commit_unknown") throw error;
      if(error!==attempts[0].reason)throw new Error("Repeated shutdown lost its original failure");
    }
    await writeFile(join(process.argv[1], "child-result.json"), JSON.stringify({ receipt, status }));
  `;
  await executeFile(process.execPath, ["--input-type=module", "-e", script, world.directory]);
  const interrupted = JSON.parse(
    await readFile(join(world.directory, "child-result.json"), "utf8"),
  );
  assert.equal(interrupted.receipt.status, "rejected");
  assert.equal(interrupted.receipt.error.code, "commit_unknown");
  assert.equal(interrupted.status.state.revision, 1);
  const owner = await readOwner(world.directory);
  assert(owner);
  await reconcileStore({
    directory: world.directory,
    expectedOwnerToken: owner.token,
    reason: "Fixture process exited after its synced receipt was lost",
  });
  await world.reopen();
  const receipt = await world.runtime.execute(followUp, caller);
  accepted(receipt);
  assert.equal(receipt.revision, 2);
  assert.equal(receipt.assignments[0].assignment, 2);
  const status = await world.runtime.query({ kind: "status" }, caller);
  if (status.kind !== "status") throw new Error("Expected status");
  assert.equal(Object.keys(status.state.inbox).length, 2);
  assert.equal(status.state.latest.base, 2);
});

test("full assignment result references retain both predecessor payloads through runtime replay", async (t) => {
  const world = await fixture(t);
  accepted(await world.runtime.execute(create, caller));
  accepted(
    await world.runtime.execute(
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
  const refs = [1, 2].map((assignment) => ({ run: caller.run, worker: "base", assignment }));
  accepted(
    await world.runtime.execute(
      { requestId: "downstream", command: { kind: "add", workers: [worker("audit", refs)] } },
      caller,
    ),
  );
  await world.runtime.close();
  // Scripted committed outcomes exercise the result boundary without introducing
  // model execution or workspace effects into the acceptance milestone.
  const store = await DurableStore.open({ directory: world.directory });
  let state = initialState(caller.run);
  for (const frame of store.frames)
    state = reduce(state, frame.record.transition, frame.record.revision);
  const append = async (transition: Transition): Promise<void> => {
    const revision = state.revision + 1;
    state = reduce(state, transition, revision);
    await store.append({
      requestId: `fixture-effect-${revision}`,
      payloadDigest: digestValue(transition),
      transition,
      artifacts: transitionArtifacts(transition),
    });
  };
  for (const ref of refs) {
    const attemptId = `${assignmentKey(ref)}/attempt/1`;
    const identity = {
      id: `${attemptId}/scripted`,
      kind: "in-process" as const,
      ownerEpoch: store.owner.epoch,
    };
    const evidence = await store.putArtifact(
      Buffer.from(canonicalJson({ identity, stopped: true })),
    );
    await append({ kind: "assignment_state", ref, execution: { phase: "preparing" } });
    await append({
      kind: "attempt_started",
      attempt: {
        id: attemptId,
        ref,
        ordinal: 1,
        backend: "in-process",
        ownerEpoch: store.owner.epoch,
      },
    });
    await append({ kind: "backend_enrolled", attemptId, identity, evidence: [evidence] });
    await append({ kind: "assignment_state", ref, execution: { phase: "running" } });
    const outcome: BackendOutcome = {
      reason: "completed",
      summary: `result-${ref.assignment}`,
      artifacts: [],
      usage: {
        expectedAttempts: [attemptId],
        observations: [
          {
            attempt: attemptId,
            source: `${attemptId}/total`,
            kind: "attempt_total",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
          },
        ],
        complete: true,
      },
    };
    const outcomeArtifact = await store.putArtifact(Buffer.from(canonicalJson(outcome)));
    await append({ kind: "attempt_outcome", attemptId, outcome, artifact: outcomeArtifact });
    await append({ kind: "assignment_state", ref, execution: { phase: "finalizing" } });
    await append({
      kind: "cleanup_observed",
      attemptId,
      receipt: {
        status: "stopped",
        ownerEpoch: store.owner.epoch,
        identities: [identity.id],
        evidence: [evidence],
      },
    });
    const result: AssignmentResult = {
      ref,
      summary: `result-${ref.assignment}`,
      execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
      artifacts: [],
      usage: assignmentUsage(state, ref),
    };
    const artifact = await store.putArtifact(Buffer.from(canonicalJson(result)));
    const transition: Transition = {
      kind: "settled",
      result,
      resultArtifact: artifact,
      notificationId: `${caller.run}/base/${ref.assignment}/completed`,
    };
    await append(transition);
  }
  await store.close();
  await world.reopen();
  const results = await Promise.all(
    refs.map((ref) => world.runtime.query({ kind: "result", ref }, caller)),
  );
  assert.deepEqual(
    results.map((result) => (result.kind === "result" ? result.result?.summary : undefined)),
    ["result-1", "result-2"],
  );
  assert(results.every((result) => result.kind === "result" && result.artifact));
  if (results[0].kind !== "result" || results[1].kind !== "result")
    throw new Error("Expected assignment results");
  assert.notEqual(results[0].artifact?.digest, results[1].artifact?.digest);
  const status = await world.runtime.query({ kind: "status" }, caller);
  if (status.kind !== "status") throw new Error("Expected status");
  const saved = await openSavedSource(world.directory);
  const exact = await saved.request({ method: "query", input: { kind: "result", ref: refs[0] } });
  assert(
    exact.status === "ok" &&
      exact.response.method === "query" &&
      exact.response.result.kind === "result",
  );
  const result = exact.response.result;
  assert.deepEqual(result, results[0]);
  assert(result.artifact && Object.isFrozen(result.artifact));
  assert(Object.isFrozen(result.result));
  assert.deepEqual(saved.snapshot().snapshot, status.state);
  const downstream =
    status.state.assignments[assignmentKey({ run: caller.run, worker: "audit", assignment: 1 })];
  assert.deepEqual(
    dependencyResults(status.state, downstream).map((entry) => entry.result.summary),
    ["result-1", "result-2"],
  );
});

test("runtime freezes resolved config layers without turning omitted fields into run overrides", async (t) => {
  const resolved: Array<unknown> = [];
  const capture: WorkerResolver = async (requests, authority, artifacts, context) => {
    resolved.push(context?.config);
    return resolveWorkers(
      requests.map((request) => ({
        ...request,
        workspace: request.workspace ?? context?.config?.workspace,
      })),
      authority,
      artifacts,
      context,
    );
  };
  const { configSchema } = await import("../../engine/contracts/config.ts");
  const f = await fixture(t, {
    resolveWorkers: capture,
    resolveConfig: (layer) => {
      assert.equal(Object.hasOwn(layer ?? {}, "workspace"), false);
      return configSchema.parse({
        workspace: "worktree",
        execution: { maxConcurrent: 2 },
        ...layer,
      });
    },
  });
  const config = { models: { fixture: { provider: "fixture", id: "model", thinking: "off" } } };
  const request = {
    requestId: "layered",
    command: { kind: "launch", workers: [{ agent: "fixture", task: "First worker" }], config },
  };
  const receipt = await f.runtime.execute(request, caller);
  accepted(receipt);
  assert.equal(receipt.resolved[0].workspace, "worktree");
  assert.equal(receipt.assignments[0].worker, "fixture");
  const collision = await f.runtime.execute(
    {
      requestId: "collision",
      command: {
        kind: "launch",
        workers: [worker("unreserved"), { agent: "fixture", task: "Another instance" }],
      },
    },
    caller,
  );
  assert(collision.status === "rejected");
  assert.match(collision.error.message, /unique id/);
  const laterConfig = await f.runtime.execute(
    {
      requestId: "later-config",
      command: { ...request.command, workers: [worker("later")] },
    },
    caller,
  );
  assert(laterConfig.status === "rejected");
  assert.equal(laterConfig.error.field, "config");
  const explicitDefault = await f.runtime.execute(
    { ...request, command: { ...request.command, config: { ...config, workspace: "shared" } } },
    caller,
  );
  assert.equal(explicitDefault.status, "rejected");
  await f.reopen({
    resolveWorkers: capture,
    resolveConfig: () => {
      throw new Error("Accepted configuration must be reused");
    },
  });
  assert.deepEqual(await f.runtime.execute(request, caller), receipt);
  accepted(
    await f.runtime.execute(
      { requestId: "later", command: { kind: "launch", workers: [worker("later")] } },
      caller,
    ),
  );
  assert.deepEqual(resolved.at(-1), resolved[0]);
  const state = await f.runtime.query({ kind: "status" }, caller);
  if (state.kind !== "status") throw new Error("Expected status");
  assert.equal(state.state.maxConcurrent, 2);
  assert.equal(state.state.workers.later.workspace, "worktree");
  assert.deepEqual(Object.keys(state.state.workers).sort(), ["fixture", "later"]);
});

test("later launches use the frozen source of model entries after a restart", async (t) => {
  const { resolveRunConfig } = await import("../../engine/definitions/config.ts");
  const model = { provider: "fixture", id: "same", thinking: "low" };
  const local = {
    personal: { models: { default: model, fixture: model } },
    project: { models: { fixture: model }, fallbacks: { default: [model] } },
  };
  const world = await fixture(t, {
    resolveConfig: (layer) => resolveRunConfig(local, layer),
  });
  accepted(
    await world.runtime.execute(
      {
        ...create,
        command: { ...create.command, config: { models: { default: model } } },
      },
      caller,
    ),
  );
  await world.reopen({
    resolveConfig: () => resolveRunConfig({ personal: local.personal }),
    resolveWorkers: async (requests, authority, artifacts, context) => {
      assert.deepEqual(context?.modelLayers, {
        "models.fixture": "project",
        "models.default": "run",
        "fallbacks.default": "project",
      });
      return resolveWorkers(requests, authority, artifacts, context);
    },
  });
  accepted(
    await world.runtime.execute(
      {
        requestId: "later",
        command: { kind: "add", workers: [worker("later")] },
      },
      caller,
    ),
  );
});

test("reduced state checkpoints preserve replayed tails, exact receipts and semantic validation", async (t) => {
  const world = await fixture(t);
  accepted(await world.runtime.execute(create, caller));
  for (let index = 1; index <= 260; index++)
    accepted(
      await world.runtime.execute(
        {
          requestId: `capacity-${index}`,
          command: { kind: "capacity", maxConcurrent: 1 + (index % 3) },
        },
        caller,
      ),
    );
  const path = join(world.directory, "checkpoints", "latest.json");
  const prior = await readFile(path);
  const checkpoint = JSON.parse(prior.toString("utf8"));
  assert.equal(checkpoint.projection, "core");
  assert.equal(checkpoint.revision, 256);
  const projection = checkpoint.snapshot;
  assert.equal(projection.revision, 256);
  assert.equal(Array.isArray(projection), false);
  const expected = await world.runtime.query({ kind: "status" }, caller);
  const receipt = await world.runtime.execute(create, caller);
  await world.runtime.close();
  await writeFile(path, prior);
  await world.reopen();
  assert.deepEqual(await world.runtime.query({ kind: "status" }, caller), expected);
  assert.deepEqual(await world.runtime.execute(create, caller), receipt);
  await world.runtime.close();
  // A schema-valid replacement projection cannot substitute for journal state.
  projection.maxConcurrent = 99;
  await writeFile(path, JSON.stringify({ ...checkpoint, snapshot: projection }));
  const store = await DurableStore.open({ directory: world.directory });
  assert.equal(store.replayState, undefined);
  assert.match(store.replayWarnings[0], /does not match journal/);
  await store.close();
  await world.reopen();
  assert.deepEqual(await world.runtime.query({ kind: "status" }, caller), expected);
});

test("recovery checks every group of a large checkpoint before using it with a tail", async (t) => {
  const world = await fixture(t);
  const directory = world.directory;
  const workers = Array.from({ length: 129 }, (_, i) => ({
    ...worker("worker-" + i),
    task: "Task " + i + " " + '🪅"\n'.repeat(300),
  }));
  const request = { requestId: "team", command: { kind: "create", workers } };
  const receipt = await world.runtime.execute(request, caller);
  accepted(receipt);
  const original = await world.runtime.query({ kind: "status" }, caller);
  assert(original.kind === "status");
  await world.runtime.close();

  const path = join(directory, "checkpoints", "latest.json");
  const bytes = await readFile(path);
  const store = await DurableStore.open({ directory });
  try {
    assert.deepEqual(store.replayWarnings, []);
    const saved = store.replayState;
    assert(saved);
    assert.deepEqual(saved, original.state);
    const cursor = checkpointCursor(bytes, store.frames);
    assert(cursor);
    let clock = 0;
    const now = t.mock.method(performance, "now", () => (clock += 10));
    let yielded = false;
    const turn = setImmediate(() => {
      yielded = true;
    });
    try {
      assert(await finishReplay(matchesCheckpoint(bytes, cursor, saved)));
      assert(yielded);
    } finally {
      clearImmediate(turn);
      now.mock.restore();
    }
    saved.workers["worker-128"].tools.push("forged");
    assert.equal(await finishReplay(matchesCheckpoint(bytes, cursor, saved)), false);
    assert.deepEqual(store.restore().state, original.state);
    const transition = { kind: "capacity_changed" as const, maxConcurrent: 7 };
    await store.append({ requestId: "tail", transition, payloadDigest: digestValue(transition) });
  } finally {
    await store.close();
  }

  const journal = await readFile(join(directory, "journal.jsonl"));
  const text = bytes.toString("utf8");
  const changed = text.replace("Task 128 ", "Fake 128 ");
  assert.notEqual(changed, text);
  assert.equal(Buffer.byteLength(changed), bytes.length);
  const reordered = canonicalJson(JSON.parse(text));
  assert.notEqual(reordered, text);
  const damaged = [
    changed,
    text.replace(/"digest":"[0-9a-f]{64}"/, '"digest":""'),
    text.slice(0, -1),
    text + "x",
    text.slice(0, -1) + ',"unexpected":true}',
  ];
  for (const encoding of [text, reordered, text + "\n", ...damaged]) {
    await writeFile(path, encoding);
    const reader = await DurableStore.open({ directory });
    try {
      const invalid = damaged.includes(encoding);
      assert.equal(reader.replayWarnings.length, invalid ? 1 : 0);
      assert.deepEqual(reader.replayState, invalid ? undefined : original.state);
      const detached = reader.restore();
      const resumed = await reader.resume();
      assert.deepEqual(resumed, detached);
      assert.equal(resumed.checkpointRevision, invalid ? 0 : receipt.revision);
      assert.equal(resumed.state.maxConcurrent, 7);
      assert.equal(resumed.state.revision, receipt.revision + 1);
      assert.equal(reader.replayState, undefined);
      detached.state.workers["worker-128"].tools.push("edited");
      assert.throws(() => resumed.state.workers["worker-128"].tools.push("edited"), TypeError);
      assert.deepEqual(reader.restore().state, resumed.state);
    } finally {
      await reader.close();
    }
    assert.equal(await readFile(path, "utf8"), encoding);
    assert.deepEqual(await readFile(join(directory, "journal.jsonl")), journal);
  }
  await writeFile(path, bytes);
  await world.reopen();
  assert.deepEqual(await world.runtime.execute(request, caller), receipt);
  accepted(
    await world.runtime.execute(
      { requestId: "extra", command: { kind: "add", workers: [worker("later", ["worker-128"])] } },
      caller,
    ),
  );
  const latest = await world.runtime.query({ kind: "status" }, caller);
  assert(latest.kind === "status");
  assert.equal(latest.state.maxConcurrent, 7);
  assert.equal(latest.state.latest.later, 1);
  assert.equal(Object.hasOwn(original.state.latest, "later"), false);
});

test("closing a recovered owner rechecks the last checkpoint through EOF and repairs stale bytes", async (t) => {
  const world = await fixture(t);
  const workerRequest = { ...worker("large"), task: "start " + "x".repeat(1024 * 1024) + " end" };
  const request = { requestId: "first", command: { kind: "create", workers: [workerRequest] } };
  const receipt = await world.runtime.execute(request, caller);
  accepted(receipt);
  await world.runtime.close();
  const path = join(world.directory, "checkpoints", "latest.json");
  const before = await readFile(path, "utf8");
  const changed = before.replace(" end", " bad");
  assert(before.indexOf(" end") > 1024 * 1024);
  assert.equal(Buffer.byteLength(before), Buffer.byteLength(changed));
  const phases: string[] = [];
  const reopen = async () => {
    phases.length = 0;
    await world.reopen({
      fault: (point) => {
        if (point.startsWith("checkpoint.")) phases.push(point);
      },
    });
  };
  const close = async () => {
    assert.equal((await world.runtime.close()).status, "closed");
    assert.deepEqual(world.runtime.diagnostics(), []);
    assert.equal(await readOwner(world.directory), undefined);
  };

  await reopen();
  assert.deepEqual(await world.runtime.execute(request, caller), receipt);
  await close();
  if (process.platform === "linux") {
    assert.deepEqual(phases, [
      "checkpoint.sync.before",
      "checkpoint.sync.after",
      "checkpoint.directory-sync.before",
      "checkpoint.directory-sync.after",
    ]);
  } else assert(phases.includes("checkpoint.publish.after"));
  assert.equal(await readFile(path, "utf8"), before);

  for (const replace of [
    () => writeFile(path, changed),
    () => writeFile(path, before + "x"),
    () => unlink(path),
  ]) {
    await reopen();
    await replace();
    await close();
    assert(phases.includes("checkpoint.publish.after"));
    assert.equal(await readFile(path, "utf8"), before);
  }
  await reopen();
  accepted(
    await world.runtime.execute(
      { requestId: "next", command: { kind: "capacity", maxConcurrent: 3 } },
      caller,
    ),
  );
  await close();
  assert(phases.includes("checkpoint.publish.after"));
  const updated = JSON.parse(await readFile(path, "utf8"));
  assert.equal(updated.revision, receipt.revision + 1);
  assert.equal(updated.snapshot.maxConcurrent, 3);
});

test(
  "an unchanged Linux checkpoint must stay private and pass both flushes",
  { skip: process.platform !== "linux" },
  async (t) => {
    const world = await fixture(t);
    const workers = [{ ...worker("large"), task: "x".repeat(300 * 1024) }];
    accepted(
      await world.runtime.execute(
        { requestId: "team", command: { kind: "create", workers } },
        caller,
      ),
    );
    await world.runtime.close();
    const path = join(world.directory, "checkpoints", "latest.json");
    const other = join(world.directory, "other");
    const original = await readFile(path);
    await world.reopen();
    await link(path, other);
    await world.runtime.close();
    assert.equal((await lstat(path)).nlink, 1);
    assert.deepEqual(await readFile(other), original);

    const phases: string[] = [];
    await world.reopen({
      fault: async (point) => {
        if (!point.startsWith("checkpoint.")) return;
        phases.push(point);
        if (point === "checkpoint.sync.after" && !phases.includes("checkpoint.write.before")) {
          await writeFile(other, "unverified");
          await rename(other, path);
        }
      },
    });
    await world.runtime.close();
    assert(phases.includes("checkpoint.publish.after"));
    assert.deepEqual(await readFile(path), original);

    for (const failed of ["checkpoint.sync.before", "checkpoint.directory-sync.before"]) {
      await world.reopen({
        fault: (point) => {
          if (point === failed) throw new Error("injected failure at " + point);
        },
      });
      // The projection is rebuildable. The confirmed close must still
      // report a failed checkpoint and leave the durable journal readable.
      assert.equal((await world.runtime.close()).status, "closed");
      assert(
        world.runtime
          .diagnostics()
          .some((entry) => entry.message.includes("injected failure at " + failed)),
      );
      assert.deepEqual(await readFile(path), original);
      assert.equal(await readOwner(world.directory), undefined);
    }
    await world.reopen();
    const status = await world.runtime.query({ kind: "status" }, caller);
    assert(status.kind === "status");
    assert.equal(status.state.latest.large, 1);
  },
);

for (const fail of [false, true]) {
  test(
    "reads and exact retries can pass a pending checkpoint but writes and close drain it, failure=" +
      fail,
    { timeout: 30_000 },
    async (t) => {
      let enter = () => {};
      let resume = () => {};
      let preparing = () => {};
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const release = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const adding = new Promise<void>((resolve) => {
        preparing = resolve;
      });
      t.signal.addEventListener("abort", resume, { once: true });
      const steps: string[] = [];
      const diagnostics: string[] = [];
      const world = await fixture(t, {
        async resolveWorkers(...args) {
          if (args[0][0].id === "next") preparing();
          return resolveWorkers(...args);
        },
        async fault(point) {
          if (point === "checkpoint.sync.before" && !steps.length) {
            steps.push("blocked");
            enter();
            await release;
            steps.push("resumed");
            if (fail) throw new Error("Injected projection failure");
          }
          if (point === "checkpoint.directory-sync.after") steps.push("published");
          if (point === "journal.write.before" && steps.length) steps.push("append");
        },
        onDiagnostic(diagnostic) {
          diagnostics.push(diagnostic.message);
        },
      });
      const { runtime } = world;
      const first = await runtime.execute(create, caller);
      accepted(first);
      for (let index = 2; index < 256; index++) {
        accepted(
          await runtime.execute(
            {
              requestId: `cap-${index}`,
              command: { kind: "capacity", maxConcurrent: 1 + (index % 3) },
            },
            caller,
          ),
        );
      }
      const boundary = runtime.execute(
        { requestId: "checkpoint", command: { kind: "background" } },
        caller,
      );
      try {
        await entered;
        const receipt = await boundary;
        accepted(receipt);
        assert.equal(receipt.revision, 256);
        assert.equal(await runtime.execute(create, caller), first);
        const status = await runtime.query({ kind: "status" }, caller);
        assert(status.kind === "status" && status.state.revision === 256);
        const next = runtime.execute(
          {
            requestId: "next",
            command: { kind: "add", workers: [worker("next")] },
          },
          caller,
        );
        await adding;
        const close = runtime.close();
        assert(await readOwner(world.directory));
        assert.deepEqual(steps, ["blocked"]);
        resume();
        accepted(await next);
        assert.deepEqual(await close, { status: "closed", revision: 257 });
        assert.deepEqual(steps, [
          "blocked",
          "resumed",
          ...(fail ? [] : ["published"]),
          "append",
          "published",
        ]);
        assert.equal(diagnostics.length, fail ? 1 : 0);
        if (fail) assert.match(diagnostics[0], /Injected projection failure/);
        assert.equal(await readOwner(world.directory), undefined);
        const saved = JSON.parse(
          await readFile(join(world.directory, "checkpoints", "latest.json"), "utf8"),
        );
        assert.equal(saved.snapshot.revision, 257);
        assert(saved.snapshot.workers.next);
      } finally {
        resume();
        t.signal.removeEventListener("abort", resume);
      }
    },
  );
}

for (const timing of ["before", "during"] as const) {
  test(`the first restored snapshot stays immutable ${timing} the first new write`, async (t) => {
    const world = await fixture(t);
    accepted(await world.runtime.execute(create, caller));
    const views: ReturnType<typeof initialState>[] = [];
    const capture = () => {
      const stop = world.runtime.subscribe({}, caller, (event) => {
        if (event.kind === "snapshot") views.push(event.snapshot);
      });
      stop();
    };
    const runtime = await world.reopen({
      fault(point) {
        if (point === "journal.sync.before") capture();
      },
    });
    if (timing === "before") capture();
    for (const id of ["a", "b"]) {
      const request = {
        requestId: id,
        command: { kind: "follow_up", worker: "base", messageId: id, text: "Continue" },
      };
      const receipt = await runtime.execute(request, caller);
      accepted(receipt);
      assert.equal(await runtime.execute(request, caller), receipt);
    }
    if (timing === "before") {
      assert.equal(views[0], views[1]);
      views.shift();
    }
    const status = await runtime.query({ kind: "status" }, caller);
    assert(status.kind === "status");
    assert.deepEqual(
      views.map((view) => view.revision),
      [1, 2],
    );
    const [prior, middle] = views;
    assert.equal(prior.workers, status.state.workers);
    assert.throws(() => prior.workers.base.tools.push("extra"), TypeError);
    assert.equal(prior.latest.base, 1);
    assert.equal(middle.latest.base, 2);
    assert.equal(status.state.latest.base, 3);
    assert(!Object.hasOwn(prior.inbox, "a"));
    assert(Object.hasOwn(middle.inbox, "a"));
    assert(!Object.hasOwn(middle.inbox, "b"));
    assert(Object.hasOwn(status.state.inbox, "b"));
    const reopened = await world.reopen();
    assert.deepEqual(await reopened.query({ kind: "status" }, caller), status);
  });
}

test("readers share immutable snapshots until the next published revision", async (t) => {
  const world = await fixture(t);
  const { runtime } = world;
  accepted(await runtime.execute(create, caller));
  const first = await runtime.query({ kind: "status" }, caller);
  assert(first.kind === "status");
  const same = await runtime.query({ kind: "status" }, caller);
  assert(same.kind === "status");
  assert.equal(first.state, same.state);
  let shared = false;
  const stop = runtime.subscribe({}, caller, (event) => {
    if (event.kind === "snapshot") shared = event.snapshot === first.state;
  });
  stop();
  assert(shared);
  assert.throws(() => first.state.workers.base.tools.push("new-tool"), TypeError);
  accepted(
    await runtime.execute(
      { requestId: "limit", command: { kind: "capacity", maxConcurrent: 2 } },
      caller,
    ),
  );
  const next = await runtime.query({ kind: "status" }, caller);
  assert(next.kind === "status");
  assert.notEqual(next.state, first.state);
  assert.equal(next.state.workers, first.state.workers);
  assert.equal(next.state.assignments, first.state.assignments);
  assert.equal(next.state.latest, first.state.latest);
  assert.equal(next.state.inbox, first.state.inbox);
  assert.equal(next.state.workers.base, first.state.workers.base);
  assert.equal(next.state.receipts.create, first.state.receipts.create);
  assert.notEqual(next.state.receipts, first.state.receipts);
  assert(Object.isFrozen(next.state.receipts.limit));
  assert(!Object.hasOwn(first.state.receipts, "limit"));
  assert.equal(first.state.revision, 1);
  assert.equal(next.state.revision, 2);
  accepted(
    await runtime.execute(
      {
        requestId: "follow",
        command: { kind: "follow_up", worker: "base", messageId: "message", text: "Continue" },
      },
      caller,
    ),
  );
  const changed = await runtime.query({ kind: "status" }, caller);
  assert(changed.kind === "status");
  assert.equal(changed.state.workers, next.state.workers);
  assert.notEqual(changed.state.assignments, next.state.assignments);
  assert.notEqual(changed.state.latest, next.state.latest);
  assert.notEqual(changed.state.inbox, next.state.inbox);
  assert.equal(changed.state.latest.base, 2);
  assert.equal(next.state.latest.base, 1);
  assert(!Object.hasOwn(next.state.inbox, "message"));
  assert(Object.isFrozen(changed.state.inbox.message.target));
});

test("only the exact published snapshot shares private scheduling indexes", async (t) => {
  const world = await fixture(t);
  accepted(await world.runtime.execute(create, caller));
  const first = await world.runtime.query({ kind: "status" }, caller);
  assert(first.kind === "status");
  const saved = await openSavedSource(world.directory);
  const earlier = saved.snapshot().snapshot;
  accepted(
    await world.runtime.execute(
      {
        requestId: "follow-up",
        command: { kind: "follow_up", worker: "base", messageId: "message-2", text: "Continue" },
      },
      caller,
    ),
  );
  const next = await world.runtime.query({ kind: "status" }, caller);
  assert(next.kind === "status");
  const later = (await openSavedSource(world.directory)).snapshot().snapshot;
  for (const snapshot of [first.state, earlier, next.state, later]) {
    assert.deepEqual(Object.getOwnPropertySymbols(snapshot), []);
    const keys = assignmentOrder(indexSnapshot(snapshot));
    assert(Object.isFrozen(keys));
    assert.equal(assignmentOrder(indexSnapshot(snapshot)), keys);
    assert.equal(keys.length, snapshot.revision);
    const copy = structuredClone(snapshot);
    assert.notEqual(assignmentOrder(indexSnapshot(copy)), keys);
    assert.deepEqual(readiness(indexSnapshot(copy)), readiness(indexSnapshot(snapshot)));
    Object.freeze(copy);
    const original = indexSnapshot(copy);
    delete copy.assignments[keys[0]];
    assert.deepEqual(assignmentOrder(indexSnapshot(copy)), keys.slice(1));
    assert.deepEqual(assignmentOrder(indexSnapshot(original)), keys.slice(1));
    assert.deepEqual(assignmentOrder(snapshot), keys);
  }
});

test("large saved views freeze events even before the first snapshot and isolate later readers", async (t) => {
  const world = await fixture(t);
  const workers = Array.from({ length: 257 }, (_, i) => worker("w" + i));
  accepted(
    await world.runtime.execute(
      { requestId: "start", command: { kind: "create", workers } },
      caller,
    ),
  );
  const first = await openSavedSource(world.directory);
  const events = await first.request({ method: "query", input: { kind: "events", since: 0 } });
  assert(
    events.status === "ok" &&
      events.response.method === "query" &&
      events.response.result.kind === "events",
  );
  const event = events.response.result.events[0];
  assert(event.kind === "committed" && event.transition.kind === "accepted");
  const acceptedWorker = event.transition.workers[256];
  assert.throws(() => acceptedWorker.grants.tools.push("extra"), TypeError);
  const receipt = await first.request({
    method: "query",
    input: { kind: "receipt", requestId: "start" },
  });
  assert(
    receipt.status === "ok" &&
      receipt.response.method === "query" &&
      receipt.response.result.kind === "receipt",
  );
  const copy = receipt.response.result.receipt;
  assert(copy?.status === "accepted");
  copy.resolved[256].grants.tools.push("extra");
  accepted(
    await world.runtime.execute(
      { requestId: "stop", command: { kind: "cancel", scope: "run" } },
      caller,
    ),
  );
  const [second, third] = await Promise.all([
    openSavedSource(world.directory),
    openSavedSource(world.directory),
  ]);
  const previous = first.snapshot().snapshot;
  assert.equal(previous.revision, 1);
  assert.deepEqual(previous.cancelled, {});
  const stored = previous.receipts.start.receipt;
  assert.deepEqual(stored.resolved[256].grants.tools, grants.tools);
  const current = second.snapshot().snapshot;
  assert.equal(current, third.snapshot().snapshot);
  assert.equal(current.revision, 2);
  assert.equal(Object.keys(current.cancelled).length, workers.length);
  assert.equal(current.workers.w256, acceptedWorker);
  assert.throws(() => current.receipts.stop.receipt.assignments.pop(), TypeError);
  const live = await world.runtime.query({ kind: "status" }, caller);
  assert(live.kind === "status");
  assert.deepEqual(current, live.state);
});

test("saved snapshots and tail queries share only frozen data and preserve live event identities", async (t) => {
  const world = await fixture(t);
  accepted(await world.runtime.execute(create, caller));
  for (let i = 0; i < 8; i++)
    accepted(
      await world.runtime.execute(
        { requestId: "capacity-" + i, command: { kind: "capacity", maxConcurrent: i + 1 } },
        caller,
      ),
    );
  const saved = await openSavedSource(world.directory);
  const query = (input: unknown) => saved.request({ method: "query", input });
  const first = saved.snapshot();
  assert.equal(first, saved.snapshot());
  assert(Object.isFrozen(first));
  assert.throws(() => first.snapshot.workers.base.tools.push("grant"), TypeError);
  const current = await query({ kind: "status" });
  assert(
    current.status === "ok" &&
      current.response.method === "query" &&
      current.response.result.kind === "status",
  );
  assert.equal(first.snapshot, current.response.result.state);
  let observed = false;
  const stop = await saved.subscribe((event) => {
    observed = event === first;
  });
  stop();
  assert(observed);
  for (const since of [0, 1, 7, 8, 9, 10]) {
    const live = await world.runtime.query({ kind: "events", since }, caller);
    const reply = await query({ kind: "events", since });
    assert(
      reply.status === "ok" &&
        reply.response.method === "query" &&
        reply.response.result.kind === "events",
    );
    const tail = reply.response.result;
    assert.deepEqual(tail, live);
    assert(Object.isFrozen(tail.events));
    for (const event of tail.events) {
      assert(event.kind === "committed");
      assert(Object.isFrozen(event.transition));
    }
  }
});
