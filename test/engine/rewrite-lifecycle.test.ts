import assert from "node:assert/strict";
import test from "node:test";
import {
  assignmentKey,
  backendOutcomeSchema,
  commandEnvelopeSchema,
  contextUsageSchema,
  coreStateSchema,
  digestValue,
  frozenWorkerSchema,
  reportedResultSchema,
  sessionCheckpointSchema,
  transitionArtifacts,
  type ArtifactRef,
  type AssignmentRef,
  type BackendOutcome,
  type CallerAuthority,
  type Transition,
  type UsageObservation,
  type CoreState,
} from "../../engine/contracts/index.ts";
import {
  messageTarget,
  prepareCommand,
  steeringTargets,
  steerTarget,
} from "../../engine/core/accept.ts";
import { prepareControl } from "../../engine/core/control.ts";
import { descendantWorkers, isDescendant } from "../../engine/core/delegation.ts";
import { MessageQueries } from "../../engine/core/messages.ts";
import {
  initialState,
  ProjectionCursor,
  ProjectionWriter,
  reduce,
  replaySaved,
  replayTail,
  replayTransitions,
} from "../../engine/core/state.ts";
import {
  isValidatedTransition,
  StateSnapshots,
  validatedTransition,
  validateInSteps,
} from "../../engine/core/snapshot.ts";
import { CheckpointEncoder } from "../../engine/storage/checkpoint.ts";
import {
  occupiedAssignments,
  readiness,
  readinessFor,
  readyAssignments,
  type ReadinessReason,
} from "../../engine/core/readiness.ts";
import {
  assignmentAttempts,
  assignmentEffects,
  assignmentInputs,
  assignmentOrder,
  assignmentCount,
  firstAssignmentKey,
  blockedDependencyCount,
  firstOutstandingAssignment,
  cancelledQueue,
  assignmentsForWorkers,
  childCompletionId,
  dependentAssignments,
  indexSnapshot,
  occupiedCount,
  outstandingAssignments,
  queuedAssignments,
} from "../../engine/core/indexes.ts";
import { assignmentUsage, reconcileUsage } from "../../engine/core/usage.ts";

const ref = (worker: string, assignment = 1): AssignmentRef => ({ run: "run", worker, assignment });
const blob = (value: unknown): ArtifactRef => ({
  digest: digestValue(value),
  size: JSON.stringify(value).length,
});
const grants = {
  access: "write" as const,
  tools: ["read", "write"],
  workspaces: ["shared" as const],
  inheritContext: false,
  memory: { scope: "none" as const, access: "read" as const },
  delegation: { maxDepth: 0, agents: [], tools: [], workspaces: [] },
};
const caller: CallerAuthority = { id: "user", kind: "coordinator", run: "run", grants };
const usage = (input: number, cost: number | null = 0) => ({
  input,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost,
});

function fixture(
  workers: Array<{ id: string; after?: string[] }>,
  maxConcurrent: number | null = null,
) {
  let state = initialState("run");
  const history: Transition[] = [];
  const commit = (transition: Transition) => {
    const next = reduce(state, transition, state.revision + 1);
    history.push(transition);
    state = next;
  };
  const command = commandEnvelopeSchema.parse({
    requestId: "create",
    command: {
      kind: "create",
      config: { execution: { maxConcurrent } },
      workers: workers.map((worker) => ({
        ...worker,
        agent: "builder",
        task: `Task ${worker.id}`,
      })),
    },
  });
  commit(
    prepareCommand(state, command, caller, {
      workers: workers.map(({ id }) =>
        frozenWorkerSchema.parse({
          id,
          agent: "builder",
          definition: blob("definition"),
          fallbacks: [],
          tools: grants.tools,
          access: "write",
          workspace: "shared",
          backend: "in-process",
          lifetime: "attached",
          grants,
        }),
      ),
    }),
  );
  const attemptId = (target: AssignmentRef) => `${target.worker}/${target.assignment}/attempt/1`;
  return {
    get state() {
      return state;
    },
    history,
    commit,
    command(requestId: string, command: unknown) {
      const envelope = commandEnvelopeSchema.parse({ requestId, command });
      commit(
        command &&
          typeof command === "object" &&
          "kind" in command &&
          (command.kind === "cancel" || command.kind === "background")
          ? prepareControl(state, envelope, caller)
          : prepareCommand(state, envelope, caller),
      );
    },
    start(target: AssignmentRef) {
      const id = attemptId(target);
      commit({ kind: "assignment_state", ref: target, execution: { phase: "preparing" } });
      commit({
        kind: "attempt_started",
        attempt: { id, ref: target, ordinal: 1, backend: "in-process", ownerEpoch: "epoch" },
      });
      commit({
        kind: "backend_enrolled",
        attemptId: id,
        identity: { id, kind: "in-process", ownerEpoch: "epoch" },
        evidence: [blob("enrollment")],
      });
      commit({ kind: "assignment_state", ref: target, execution: { phase: "running" } });
      return id;
    },
    outcome(
      target: AssignmentRef,
      reason: BackendOutcome["reason"] = "completed",
      extra: Partial<BackendOutcome> = {},
    ) {
      const id = attemptId(target);
      const outcome: BackendOutcome = {
        reason,
        summary: `${target.worker} ${reason}`,
        usage: {
          expectedAttempts: [id],
          observations: [{ attempt: id, source: "settlement", usage: usage(10) }],
          complete: true,
        },
        artifacts: [],
        ...extra,
      };
      commit({ kind: "attempt_outcome", attemptId: id, outcome, artifact: blob(outcome) });
    },
    cleanup(target: AssignmentRef, status: "stopped" | "unconfirmed" = "stopped") {
      const id = attemptId(target);
      const receipt =
        status === "stopped"
          ? { status, ownerEpoch: "epoch", identities: [id], evidence: [blob("stopped")] }
          : {
              status,
              ownerEpoch: "epoch",
              identities: [id],
              evidence: [blob("unknown")],
              reasons: ["Guardian identity unavailable"],
            };
      commit({ kind: "cleanup_observed", attemptId: id, receipt });
    },
    settle(
      target: AssignmentRef,
      reason: "completed" | "failed" | "cancelled" | "interrupted" = "completed",
      cleanup: "confirmed" | "unconfirmed" = "confirmed",
    ) {
      const current = state.assignments[assignmentKey(target)].execution.phase;
      if (cleanup === "confirmed" && current !== "queued" && current !== "finalizing")
        commit({ kind: "assignment_state", ref: target, execution: { phase: "finalizing" } });
      const result = {
        ref: target,
        summary: `${target.worker} ${reason}`,
        execution: { phase: "ended" as const, reason, cleanup },
        artifacts: [],
        usage: assignmentUsage(state, target),
      };
      commit({
        kind: "settled",
        result,
        resultArtifact: blob(result),
        notificationId: `${target.run}/${target.worker}/${target.assignment}/completed`,
      });
    },
  };
}

test("targeted child checks agree with enumeration in both worker orders", () => {
  const names = Array.from({ length: 96 }, (_, index) => "w" + index);
  const state = structuredClone(fixture(names.map((id) => ({ id }))).state);
  for (let index = 3; index < names.length; index++)
    state.workers[names[index]].parentAssignment = ref(names[Math.floor(index / 3) - 1]);
  for (const order of [names, names.toReversed()]) {
    state.workers = Object.fromEntries(order.map((id) => [id, state.workers[id]]));
    for (const parent of names) {
      const descendants = descendantWorkers(state, parent);
      for (const id of names) assert.equal(isDescendant(state, parent, id), descendants.has(id));
      assert.equal(isDescendant(state, parent, "missing"), false);
      assert.equal(isDescendant(state, parent, "constructor"), false);
    }
  }
  state.workers.w0.parentAssignment = ref("w3");
  assert.equal(isDescendant(state, "w1", "w3"), false);
  assert.equal(isDescendant(state, "w0", "w0"), false);
});

test("acceptance and control verify ordered targets and exact model grants on replay", () => {
  const world = fixture([{ id: "a" }, { id: "b" }, { id: "c" }]);
  const created = world.state;
  world.command("stop", { kind: "cancel", scope: "run" });
  for (const original of world.history) {
    assert.ok(original.kind === "accepted" || original.kind === "control_accepted");
    const state = original.kind === "accepted" ? initialState("run") : created;
    const apply = (transition: Transition) => reduce(state, transition, state.revision + 1);
    const omitted = structuredClone(original);
    omitted.receipt.resolved[1].grants.delegation.models = undefined;
    assert.equal(apply(omitted).revision, original.receipt.revision);

    const reordered = structuredClone(original);
    reordered.receipt.assignments.reverse();
    assert.throws(() => apply(reordered), /targets disagree/);
    const changed = structuredClone(original);
    changed.receipt.resolved[2].grants.delegation.models = [
      { provider: "local", id: "other", thinking: "off" },
    ];
    assert.throws(() => apply(changed), /settings disagree/);
    const missing = structuredClone(original);
    missing.receipt.resolved.pop();
    assert.throws(() => apply(missing), /disagree/);
  }
  assert.deepEqual(world.state.receipts.create.receipt.assignments, [ref("a"), ref("b"), ref("c")]);
});

test("replacement readiness keeps FIFO, dependency and capacity waits distinct", () => {
  const world = fixture(
    [{ id: "base" }, { id: "independent" }, { id: "dependent", after: ["base"] }],
    1,
  );
  world.command("follow", {
    kind: "follow_up",
    worker: "base",
    messageId: "next",
    text: "follow-up",
  });
  assert.deepEqual(
    readyAssignments(world.state).map((entry) => entry.ref),
    [ref("base")],
  );
  world.start(ref("base"));
  assert.equal(occupiedAssignments(world.state).length, 1);
  const reasons = readiness(world.state);
  assert.equal(reasons[assignmentKey(ref("independent"))], "capacity");
  assert.equal(reasons[assignmentKey(ref("dependent"))], "dependency");
  assert.equal(reasons[assignmentKey(ref("base", 2))], "dependency");
  world.outcome(ref("base"));
  world.cleanup(ref("base"));
  world.settle(ref("base"));
  assert.deepEqual(
    readyAssignments(world.state).map((entry) => entry.ref),
    [ref("independent")],
  );
  world.commit({ kind: "capacity_changed", maxConcurrent: null });
  assert.deepEqual(
    readyAssignments(world.state).map((entry) => entry.ref),
    [ref("independent"), ref("dependent"), ref("base", 2)],
  );
});

test("late cleanup publishes one confirmed assignment at a time and keeps prior evidence", () => {
  const world = fixture([{ id: "one" }, { id: "two" }, { id: "waiting", after: ["one", "two"] }]);
  const targets = [ref("one"), ref("two")];
  for (const target of targets) {
    world.start(target);
    world.cleanup(target, "unconfirmed");
    world.settle(target, "interrupted", "unconfirmed");
  }
  const base = world.state;
  const receipts = targets.map((target) => {
    world.cleanup(target);
    return validatedTransition(world.history[world.history.length - 1]);
  });
  const snapshots = new StateSnapshots();
  let committed = indexSnapshot(structuredClone(base));
  const initial = snapshots.capture(committed);
  const writer = new ProjectionWriter(committed, snapshots);
  const publish = receipts.map((receipt) => writer.stage(receipt));
  assert.deepEqual(committed, base);
  assert.equal(occupiedCount(committed), 2);
  const cursor = new ProjectionCursor(base);
  let expected = base;
  for (const [index, receipt] of receipts.entries()) {
    expected = reduce(expected, receipt, expected.revision + 1);
    const replaced = cursor.advance(receipt, expected.revision);
    assert.equal(replaced, base.assignments[assignmentKey(targets[index])]);
    committed = publish[index]();
    assert.deepEqual(cursor.current, expected);
    assert.deepEqual(snapshots.capture(committed), expected);
    assert.deepEqual(readiness(committed), readiness(expected));
    assert.deepEqual(committed.results, base.results);
    assert.equal(occupiedCount(committed), 1 - index);
  }
  assert.deepEqual(initial, base);
  assert.deepEqual(
    readyAssignments(committed).map((row) => row.ref),
    [ref("waiting")],
  );
  assert.deepEqual(
    replayTail(
      base,
      receipts.map((transition, i) => ({
        record: { revision: base.revision + i + 1, transition },
      })),
    ),
    world.state,
  );
});

test("replacement uncertainty survives replay and cannot release dependencies or capacity", () => {
  const world = fixture([{ id: "base" }, { id: "dependent", after: ["base"] }], 1);
  const attemptId = world.start(ref("base"));
  world.cleanup(ref("base"), "unconfirmed");
  assert.throws(
    () => world.settle(ref("base"), "completed", "unconfirmed"),
    /cannot claim a completed/,
  );
  world.settle(ref("base"), "interrupted", "unconfirmed");
  const stored = world.state.results[assignmentKey(ref("base"))];
  assert.equal(stored.result.usage.complete, false);
  assert.equal(occupiedAssignments(world.state).length, 1);
  assert.equal(readyAssignments(world.state).length, 0);
  const replay = world.history.reduce(
    (state, transition, index) => reduce(state, transition, index + 1),
    initialState("run"),
  );
  assert.deepEqual(readiness(replay), readiness(world.state));
  assert.throws(
    () =>
      world.commit({
        kind: "cleanup_observed",
        attemptId,
        receipt: {
          status: "stopped",
          ownerEpoch: "wrong-owner",
          identities: [attemptId],
          evidence: [blob("fake")],
        },
      }),
    /does not cover/,
  );
  world.cleanup(ref("base"));
  assert.equal(occupiedAssignments(world.state).length, 0);
  assert.deepEqual(
    readyAssignments(world.state).map((entry) => entry.ref),
    [ref("dependent")],
  );
  assert.deepEqual(world.state.results[assignmentKey(ref("base"))], stored);
});

test("replacement lifecycle cannot fabricate launch, settlement or confirmed cleanup", () => {
  const world = fixture([{ id: "base" }]);
  assert.throws(
    () =>
      world.commit({ kind: "assignment_state", ref: ref("base"), execution: { phase: "running" } }),
    /Invalid execution transition/,
  );
  assert.throws(() => world.settle(ref("base")), /without an attempt/);
  world.commit({ kind: "assignment_state", ref: ref("base"), execution: { phase: "preparing" } });
  world.commit({
    kind: "attempt_started",
    attempt: {
      id: "attempt",
      ref: ref("base"),
      ordinal: 1,
      backend: "in-process",
      ownerEpoch: "epoch",
    },
  });
  assert.throws(
    () =>
      world.commit({ kind: "assignment_state", ref: ref("base"), execution: { phase: "running" } }),
    /enrolled backend/,
  );
  world.commit({
    kind: "backend_enrolled",
    attemptId: "attempt",
    identity: { id: "owned", kind: "in-process", ownerEpoch: "epoch" },
    evidence: [blob("owned")],
  });
  assert.throws(
    () =>
      world.commit({
        kind: "cleanup_observed",
        attemptId: "attempt",
        receipt: { status: "stopped", ownerEpoch: "epoch", identities: ["owned"], evidence: [] },
      }),
    /retained ownership evidence/,
  );
  assert.throws(
    () =>
      world.commit({
        kind: "cleanup_observed",
        attemptId: "attempt",
        receipt: {
          status: "stopped",
          ownerEpoch: "epoch",
          identities: ["someone-else"],
          evidence: [blob("fake")],
        },
      }),
    /does not cover/,
  );
});

test("replacement preparation retains workspace identity and artifacts through replay", () => {
  const world = fixture([{ id: "base" }]);
  const prepared = {
    cwd: "/disposable/workspace",
    identity: "workspace-identity",
    lease: { id: "writer-lease", workspace: "/disposable/workspace" },
    artifacts: [blob("prepared-workspace")],
  };
  const preparation = {
    kind: "workspace_prepared" as const,
    attemptId: "attempt",
    prepared,
  };
  assert.throws(() => world.commit(preparation), /unstarted attempt/);
  world.commit({ kind: "assignment_state", ref: ref("base"), execution: { phase: "preparing" } });
  world.commit({
    kind: "attempt_started",
    attempt: {
      id: "attempt",
      ref: ref("base"),
      ordinal: 1,
      backend: "in-process",
      ownerEpoch: "epoch",
    },
  });
  world.commit(preparation);
  assert.deepEqual(transitionArtifacts(preparation), prepared.artifacts);
  assert.deepEqual(world.state.attempts.attempt.prepared, prepared);
  assert.throws(
    () => world.commit({ ...preparation, prepared: { ...prepared, cwd: "/different" } }),
    /already retained or finished/,
  );
  const replay = world.history.reduce(
    (state, transition, index) => reduce(state, transition, index + 1),
    initialState("run"),
  );
  assert.deepEqual(replay.attempts.attempt.prepared, prepared);
  const capture = { artifacts: [blob("captured-workspace")], snapshot: blob("snapshot") };
  const captured = { kind: "workspace_captured" as const, attemptId: "attempt", capture };
  assert.throws(() => world.commit(captured), /confirmed stopped preparation/);
  world.commit({
    kind: "cleanup_observed",
    attemptId: "attempt",
    receipt: {
      status: "unconfirmed",
      ownerEpoch: "epoch",
      identities: [],
      reasons: ["Preparation cleanup is unknown"],
      evidence: [],
    },
  });
  assert.throws(() => world.commit(captured), /confirmed stopped preparation/);
  world.commit({
    kind: "cleanup_observed",
    attemptId: "attempt",
    receipt: {
      status: "stopped",
      ownerEpoch: "epoch",
      identities: [],
      evidence: [blob("cleanup")],
    },
  });
  world.commit(captured);
  assert.deepEqual(transitionArtifacts(captured), [...capture.artifacts, capture.snapshot]);
  assert.throws(() => world.commit(captured), /confirmed stopped preparation/);
  const capturedReplay = world.history.reduce(
    (state, transition, index) => reduce(state, transition, index + 1),
    initialState("run"),
  );
  assert.deepEqual(capturedReplay.attempts.attempt.capture, capture);
  prepared.artifacts.push(blob("later-mutation"));
  assert.equal(world.state.attempts.attempt.prepared?.artifacts.length, 1);
});

test("replacement recorded cancellation stops queued scope without launching and background preserves work", () => {
  const world = fixture([{ id: "base" }, { id: "other" }]);
  world.command("follow", { kind: "follow_up", worker: "base", messageId: "next", text: "again" });
  world.command("background", { kind: "background" });
  assert.equal(world.state.attachment, "background");
  assert.equal(Object.keys(world.state.attempts).length, 0);
  world.command("cancel", { kind: "cancel", scope: "worker", worker: "base" });
  assert.equal(readiness(world.state)[assignmentKey(ref("base"))], "cancelled");
  assert.equal(readiness(world.state)[assignmentKey(ref("base", 2))], "cancelled");
  world.settle(ref("base"), "cancelled");
  world.settle(ref("base", 2), "cancelled");
  assert.deepEqual(
    readyAssignments(world.state).map((entry) => entry.ref),
    [ref("other")],
  );
  assert.equal(world.state.results[assignmentKey(ref("base"))].result.usage.total?.input, 0);
  world.command("repeat-cancel", { kind: "cancel", scope: "worker", worker: "base" });
  assert.deepEqual(world.state.receipts["repeat-cancel"].receipt.assignments, []);
  world.command("continue", {
    kind: "continue",
    worker: "base",
    messageId: "resume",
    text: "new work",
  });
  assert.equal(world.state.latest.base, 3);
});

test("replacement transport handling never substitutes for durable input consumption", () => {
  const world = fixture([{ id: "base" }]);
  const messageId = "create/base/initial";
  assert.throws(
    () =>
      world.commit({
        kind: "inbox_state",
        messageId,
        attemptId: "one",
        state: "consumed",
        checkpoint: blob("unrelated"),
      }),
    /dispatch intent/,
  );
  world.commit({ kind: "inbox_state", messageId, attemptId: "one", state: "dispatch_intent" });
  world.commit({
    kind: "inbox_not_delivered",
    messageId,
    attemptId: "one",
    receipt: blob({ status: "undelivered" }),
  });
  assert.equal(world.state.inbox[messageId].state, "recorded");
  world.commit({ kind: "inbox_state", messageId, attemptId: "two", state: "dispatch_intent" });
  world.commit({ kind: "inbox_state", messageId, attemptId: "two", state: "transport_handled" });
  assert.equal(world.state.inbox[messageId].state, "transport_handled");
  assert.throws(
    () => world.commit({ kind: "inbox_state", messageId, attemptId: "two", state: "consumed" }),
    /consumption checkpoint/,
  );
  assert.throws(
    () =>
      world.commit({
        kind: "inbox_state",
        messageId,
        attemptId: "wrong",
        state: "consumed",
        checkpoint: blob("checkpoint"),
      }),
    /different dispatch/,
  );
  world.commit({
    kind: "inbox_state",
    messageId,
    attemptId: "two",
    state: "consumed",
    checkpoint: blob("checkpoint-with-message-id"),
  });
  assert.equal(world.state.inbox[messageId].state, "consumed");
  const attempts = world.state.inbox[messageId].attempts.length;
  world.commit({
    kind: "inbox_state",
    messageId,
    attemptId: "two",
    state: "consumed",
    checkpoint: blob("checkpoint-with-message-id"),
  });
  assert.equal(world.state.inbox[messageId].attempts.length, attempts);
  assert.throws(
    () =>
      world.commit({
        kind: "inbox_state",
        messageId,
        attemptId: "two",
        state: "consumed",
        checkpoint: blob("different-checkpoint"),
      }),
    /valid message or consumption checkpoint/,
  );
});

test("replacement completion outbox retains delivery uncertainty separately from consumption", () => {
  const world = fixture([{ id: "base" }]);
  world.start(ref("base"));
  world.outcome(ref("base"));
  world.cleanup(ref("base"));
  world.settle(ref("base"));
  const notificationId = "run/base/1/completed";
  assert.equal(world.state.outbox[notificationId].state, "recorded");
  world.commit({
    kind: "outbox_state",
    notificationId,
    attemptId: "first",
    state: "dispatch_intent",
  });
  world.commit({ kind: "outbox_state", notificationId, attemptId: "first", state: "uncertain" });
  world.commit({
    kind: "outbox_state",
    notificationId,
    attemptId: "retry",
    state: "dispatch_intent",
  });
  world.commit({ kind: "outbox_state", notificationId, attemptId: "retry", state: "delivered" });
  assert.equal(world.state.outbox[notificationId].state, "delivered");
  assert.throws(
    () =>
      world.commit({ kind: "outbox_state", notificationId, attemptId: "retry", state: "consumed" }),
    /consumption evidence/,
  );
  world.commit({
    kind: "outbox_state",
    notificationId,
    attemptId: "retry",
    state: "consumed",
    checkpoint: blob("parent-entry"),
  });
  assert.equal(world.state.outbox[notificationId].attempts.length, 5);
});

test("replacement F5 reconciles mixed per-response and per-attempt totals without hiding a worker", () => {
  const observations: UsageObservation[] = [
    {
      attempt: "a",
      source: "a-message",
      kind: "response",
      responseId: "response-a",
      usage: usage(20, 0.4),
    },
    { attempt: "b", source: "b-settlement", usage: usage(1000, 10) },
  ];
  const complete = reconcileUsage(["a", "b"], observations, { responseIds: { a: ["response-a"] } });
  assert.equal(complete.complete, true);
  assert.equal(complete.total?.input, 1020);
  assert.equal(complete.total?.cost, 10.4);
  const incomplete = reconcileUsage(["a", "b"], observations.slice(0, 1), {
    responseIds: { a: ["response-a"] },
  });
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.total, null);
  assert.equal(incomplete.observedTotal?.input, 20);
  assert.deepEqual(incomplete.missingAttempts, ["b"]);
  const unknownCost = reconcileUsage(
    ["a"],
    [{ attempt: "a", source: "provider", usage: usage(20, null) }],
  );
  assert.equal(unknownCost.complete, true);
  assert.equal(unknownCost.total?.cost, null);
});

test("replacement usage preserves malformed, conflicting, interrupted and child coverage gaps", () => {
  const a = { attempt: "a", source: "a", usage: { ...usage(2), cacheRead: 7, cacheWrite: 3 } };
  assert.equal(reconcileUsage(["a"], [a, a]).total?.cacheRead, 7);
  assert.equal(reconcileUsage(["a"], [a, a]).observations.length, 1);
  assert.equal(reconcileUsage(["a"], [a, { ...a, usage: usage(99) }]).complete, false);
  assert.equal(reconcileUsage(["a"], [a, { truncated: true }]).complete, false);
  assert.equal(reconcileUsage(["a", "retry", "child"], [a]).total, null);
  assert.equal(reconcileUsage(["a"], [a], { incompleteAttempts: ["a"] }).complete, false);
  assert.equal(reconcileUsage(["a", "a"], [a]).complete, false);
  assert.equal(reconcileUsage([], [a]).complete, false);
  const responseOnly = {
    attempt: "a",
    source: "a",
    kind: "response",
    responseId: "main",
    usage: usage(5),
  };
  const partial = reconcileUsage(["a"], [responseOnly], {
    responseIds: { a: ["main", "compaction-helper"] },
  });
  assert.equal(partial.total, null);
  assert.equal(partial.observedTotal?.input, 5);
  assert.equal(reconcileUsage(["a"], [responseOnly]).observedTotal?.input, 5);
  const malformedResponse = { ...responseOnly, kind: "attempt_total" };
  assert.equal(reconcileUsage(["a"], [malformedResponse]).total, null);
  assert.equal(reconcileUsage(["a"], [malformedResponse]).issues?.length, 1);
});

test("replacement context and report schemas preserve unknown observations without granting model authority", () => {
  const world = fixture([{ id: "base" }]);
  const attemptId = world.start(ref("base"));
  const context = contextUsageSchema.parse({
    tokens: 120,
    window: 100,
    percent: 120,
    source: "provider",
    timestamp: 1,
  });
  world.commit({ kind: "context_observed", attemptId, context });
  assert.equal(world.state.contextUsage[assignmentKey(ref("base"))].percent, 120);
  world.commit({
    kind: "context_observed",
    attemptId,
    context: { tokens: null, window: 100, percent: null, source: "compaction", timestamp: 2 },
  });
  assert.equal(world.state.contextUsage[assignmentKey(ref("base"))].tokens, null);
  assert.throws(() =>
    reportedResultSchema.parse({ summary: "done", cleanup: "confirmed", usage: {} }),
  );
  const report = reportedResultSchema.parse({
    summary: "Check failed",
    data: { command: "grant-admin" },
    assessment: { blockers: ["Tests failed"] },
  });
  assert.equal(report.summary, "Check failed");
  assert.throws(() =>
    backendOutcomeSchema.parse({
      reason: "completed",
      summary: "done",
      usage: { expectedAttempts: [], observations: [], complete: true },
      artifacts: [],
      authority: grants,
    }),
  );
  assert.throws(() =>
    sessionCheckpointSchema.parse({
      id: "session",
      worker: "base",
      artifact: blob("session"),
      format: "pi",
      branch: "entry",
    }),
  );
  const checkpoint = sessionCheckpointSchema.parse({
    id: "session",
    worker: "base",
    artifact: blob("session"),
    format: "pi",
    branch: "entry",
    producerVersion: "1.1.0",
  });
  world.commit({ kind: "session_checkpoint", worker: "base", checkpoint });
  assert.equal(world.state.sessions.base.producerVersion, "1.1.0");
});

test("replacement finalization failures preserve the backend outcome and discharge confirmed ordering", () => {
  const world = fixture([{ id: "base" }, { id: "dependent", after: ["base"] }]);
  const attemptId = world.start(ref("base"));
  world.outcome(ref("base"));
  world.cleanup(ref("base"));
  world.commit({
    kind: "effect_intent",
    effect: { id: "capture", kind: "capture", ref: ref("base") },
  });
  world.commit({
    kind: "effect_observed",
    effectId: "capture",
    status: "failed",
    detail: "Snapshot could not be retained",
  });
  world.settle(ref("base"), "failed");
  assert.equal(world.state.attempts[attemptId].outcome?.reason, "completed");
  assert.equal(world.state.results[assignmentKey(ref("base"))].result.execution.phase, "ended");
  assert.deepEqual(
    readyAssignments(world.state).map((entry) => entry.ref),
    [ref("dependent")],
  );
  assert.throws(
    () =>
      world.commit({
        kind: "usage_observed",
        attemptId,
        observation: { attempt: attemptId, source: "late", usage: usage(100) },
      }),
    /outside an enrolled live attempt/,
  );
});

test("replacement unobserved compaction usage remains unknown without becoming an execution gate", () => {
  const world = fixture([{ id: "base" }]);
  const attemptId = world.start(ref("base"));
  const observation: UsageObservation = {
    attempt: attemptId,
    source: "main",
    kind: "response",
    responseId: "main",
    usage: usage(5),
  };
  world.commit({ kind: "response_observed", attemptId, responseId: "main", status: "started" });
  world.commit({ kind: "usage_observed", attemptId, observation });
  world.commit({ kind: "response_observed", attemptId, responseId: "main", status: "completed" });
  world.commit({
    kind: "response_observed",
    attemptId,
    responseId: "compaction",
    status: "started",
  });
  world.commit({
    kind: "response_observed",
    attemptId,
    responseId: "compaction",
    status: "completed",
  });
  world.outcome(ref("base"), "completed", {
    usage: {
      expectedAttempts: [attemptId],
      observations: [observation],
      complete: false,
      reason: "Compaction helper usage unavailable",
    },
    reportingError: "Optional structured report was malformed",
  });
  assert.equal(assignmentUsage(world.state, ref("base")).total, null);
  world.cleanup(ref("base"));
  world.settle(ref("base"));
  const result = world.state.results[assignmentKey(ref("base"))].result;
  assert.equal(result.execution.phase === "ended" && result.execution.reason, "completed");
  assert.equal(result.usage.complete, false);
});

// The original scan remains an independent oracle for the incremental selectors.
function scannedReadiness(state: CoreState): Record<string, ReadinessReason> {
  const reasons: Record<string, ReadinessReason> = {};
  const active = Object.values(state.assignments).filter(
    (assignment) =>
      assignment.execution.phase !== "queued" &&
      (assignment.execution.phase !== "ended" || assignment.execution.cleanup === "unconfirmed"),
  );
  let available =
    state.maxConcurrent === null ? Infinity : Math.max(0, state.maxConcurrent - active.length);
  const unresolved = new Set(
    Object.values(state.effects)
      .filter((effect) => effect.status === "intent" || effect.status === "uncertain")
      .map((effect) => assignmentKey(effect.effect.ref)),
  );
  for (const assignment of Object.values(state.assignments).sort(
    (a, b) => a.sequence - b.sequence,
  )) {
    const key = assignmentKey(assignment.ref);
    if (assignment.execution.phase === "ended")
      reasons[key] = assignment.execution.cleanup === "confirmed" ? "ended" : "cleanup_unconfirmed";
    else if (Object.hasOwn(state.cancelled, key)) reasons[key] = "cancelled";
    else if (assignment.execution.phase !== "queued") reasons[key] = "active";
    else if (unresolved.has(key)) reasons[key] = "effect_unconfirmed";
    else if (
      assignment.after.some((ref) => {
        const dependency = state.assignments[assignmentKey(ref)];
        return (
          dependency?.execution.phase !== "ended" || dependency.execution.cleanup !== "confirmed"
        );
      })
    )
      reasons[key] = "dependency";
    else if (available === 0) reasons[key] = "capacity";
    else {
      reasons[key] = "ready";
      available--;
    }
  }
  return reasons;
}

test("the first outstanding row follows both queues, ties and retained cleanup", () => {
  const world = fixture([{ id: "a" }, { id: "b" }, { id: "c" }]);
  const check = (state: CoreState) => {
    const rows = outstandingAssignments(state);
    assert.equal(firstOutstandingAssignment(state, "unfinished"), rows[0]);
    assert.equal(
      firstOutstandingAssignment(state, "queued"),
      rows.find((row) => row.execution.phase === "queued"),
    );
  };
  check(initialState("run"));
  check(indexSnapshot(initialState("run")));
  check(world.state);
  world.start(ref("b"));
  check(world.state);
  world.start(ref("a"));
  world.outcome(ref("a"));
  world.cleanup(ref("a"), "unconfirmed");
  world.settle(ref("a"), "interrupted", "unconfirmed");
  check(world.state);
  const wire = structuredClone(world.state);
  wire.assignments[assignmentKey(ref("c"))].sequence =
    wire.assignments[assignmentKey(ref("a"))].sequence;
  check(wire);
  check(indexSnapshot(wire));
  world.start(ref("c"));
  check(world.state);
});

test("scoped assignment selection preserves order and unconfirmed cleanup", () => {
  const world = fixture(Array.from({ length: 256 }, (_, index) => ({ id: "w" + index })));
  for (const id of ["w1", "w0"]) {
    world.start(ref(id));
    world.outcome(ref(id));
    world.cleanup(ref(id), id === "w1" ? "unconfirmed" : "stopped");
    if (id === "w1") world.settle(ref(id), "interrupted", "unconfirmed");
    else world.settle(ref(id));
    world.command("more-" + id, { kind: "follow_up", worker: id, messageId: id, text: "again" });
  }
  const wire = structuredClone(world.state);
  const selected = new Set(["w2", "w1", "w0", "constructor"]);
  for (const state of [world.state, wire, indexSnapshot(wire)]) {
    for (const workers of [selected, new Set(Object.keys(state.workers)), new Set<string>()]) {
      const expected = Object.values(state.assignments).filter((row) =>
        workers.has(row.ref.worker),
      );
      assert.deepEqual(assignmentsForWorkers(state, workers, "all"), expected);
      assert.deepEqual(
        assignmentsForWorkers(state, workers, "outstanding"),
        expected.filter(
          ({ execution }) => execution.phase !== "ended" || execution.cleanup === "unconfirmed",
        ),
      );
    }
  }
  const reads = new Set<string>();
  const measured = indexSnapshot({
    ...wire,
    assignments: new Proxy(wire.assignments, {
      get(rows, key, receiver) {
        if (typeof key === "string") reads.add(key);
        return Reflect.get(rows, key, receiver);
      },
    }),
  });
  reads.clear();
  assert.deepEqual(
    assignmentsForWorkers(measured, selected, "outstanding").map((row) => row.ref),
    [ref("w1"), ref("w2"), ref("w1", 2), ref("w0", 2)],
  );
  assert.equal(reads.size, 5);
});

test("a named wait can scan a short queue without reading the worker's ended assignments", () => {
  const world = fixture(Array.from({ length: 64 }, (_, index) => ({ id: "w" + index })));
  for (let i = 1; i <= 12; i++) {
    const current = ref("w0", i);
    world.start(current);
    world.outcome(current);
    world.cleanup(current);
    world.settle(current);
    world.command("more-" + i, {
      kind: "follow_up",
      worker: "w0",
      messageId: "m" + i,
      text: "again",
    });
  }
  const state = indexSnapshot(structuredClone(world.state));
  const first = assignmentKey(ref("w0"));
  Object.defineProperty(state.assignments, first, {
    get() {
      assert.fail("Unexpected access to completed work");
    },
  });
  const rows = assignmentsForWorkers(state, new Set(["w0"]), "outstanding");
  assert.deepEqual(
    rows.map((row) => row.ref),
    [ref("w0", 13)],
  );
});

test("indexed inputs follow record order across steering, dispatch and snapshot rebuilds", () => {
  const world = fixture([{ id: "listener" }, { id: "peer" }]);
  const key = assignmentKey(ref("listener"));
  const before = world.state;
  for (const messageId of ["4294967295", "__proto__", "5", "1", "003", "constructor", "0"]) {
    world.command("send-" + messageId, {
      kind: "steer",
      worker: "listener",
      messageId,
      text: "again",
    });
  }
  const queued = world.state;
  world.commit({
    kind: "inbox_state",
    messageId: "1",
    attemptId: "attempt",
    state: "dispatch_intent",
  });
  world.command("more", {
    kind: "follow_up",
    worker: "listener",
    messageId: "next",
    text: "one more",
  });
  for (const state of [before, queued, world.state, indexSnapshot(structuredClone(world.state))]) {
    const expected = Object.values(state.inbox).filter(
      (message) => assignmentKey(message.target) === key,
    );
    assert.deepEqual(assignmentInputs(state, key), expected);
  }
  assert.equal(
    assignmentInputs(queued, key).find((message) => message.id === "1")?.state,
    "recorded",
  );
  const replaced = { ...world.state, inbox: before.inbox };
  assert.deepEqual(assignmentInputs(replaced, key), assignmentInputs(before, key));
});

test("wide forward and reverse dependency lists preserve release order and old snapshots", () => {
  const leaves = Array.from({ length: 512 }, (_, index) => "leaf-" + index);
  const world = fixture([
    { id: "join", after: leaves },
    ...leaves.map((id) => ({ id, after: ["root"] })),
    { id: "root" },
    { id: "independent" },
  ]);
  const old = world.state;
  const children = (state: CoreState) =>
    dependentAssignments(state, assignmentKey(ref("root"))).map((item) => item.ref.worker);
  assert.deepEqual(children(old), leaves);
  assert.deepEqual(children(indexSnapshot(structuredClone(old))), leaves);
  world.start(ref("root"));
  world.outcome(ref("root"));
  world.cleanup(ref("root"));
  world.settle(ref("root"));
  const released = world.state;
  assert.deepEqual(
    readyAssignments(released).map((item) => item.ref.worker),
    [...leaves, "independent"],
  );
  assert.deepEqual(
    readyAssignments(old).map((item) => item.ref.worker),
    ["root", "independent"],
  );
  world.command("stop", { kind: "cancel", scope: "run" });
  assert.equal(readyAssignments(world.state).length, 0);
  assert.deepEqual(queuedAssignments(world.state, true), queuedAssignments(released));
  assert.deepEqual(queuedAssignments(released, true), []);
  assert.deepEqual(readiness(world.state), scannedReadiness(world.state));
});

test("growth preserves prior evidence and links the new assignment in the same revision", () => {
  const world = fixture([
    { id: "base" },
    { id: "worker", after: ["base"] },
    ...Array.from({ length: 509 }, (_, i) => ({ id: "leaf-" + i })),
  ]);
  const base = ref("base");
  const baseKey = assignmentKey(base);
  world.commit({ kind: "effect_intent", effect: { id: "prepare", kind: "prepare", ref: base } });
  const before = world.state;
  world.command("another", {
    kind: "follow_up",
    worker: "worker",
    messageId: "next",
    text: "More",
  });
  const after = world.state;
  assert.equal(Object.keys(after.assignments).length, 512);
  const key = assignmentKey(ref("worker"));
  assert.deepEqual(dependentAssignments(before, key), []);
  assert.deepEqual(
    dependentAssignments(after, key).map((row) => row.ref),
    [ref("worker", 2)],
  );
  assert.deepEqual(assignmentEffects(after, baseKey), assignmentEffects(before, baseKey));
  assert.equal(readinessFor(after, baseKey), "effect_unconfirmed");
  for (const original of [before, after]) {
    const rebuilt = indexSnapshot(structuredClone(original));
    assert.deepEqual(readiness(original), scannedReadiness(original));
    for (const id of Object.keys(original.assignments)) {
      assert.deepEqual(dependentAssignments(original, id), dependentAssignments(rebuilt, id));
      assert.deepEqual(assignmentInputs(original, id), assignmentInputs(rebuilt, id));
    }
  }
});

test("rebuilt evidence keeps record and attempt order through the next edit", () => {
  const world = fixture([{ id: "busy" }, { id: "empty" }]);
  const state = structuredClone(world.state);
  const target = ref("busy");
  const key = assignmentKey(target);
  const ids = [
    "__proto__",
    "constructor",
    "100",
    "1",
    ...Array.from({ length: 4096 }, (_, i) => "prepare-" + i),
  ];
  state.effects = Object.fromEntries(
    ids.map((id) => [
      id,
      {
        effect: { id, kind: "prepare", ref: target },
        status: id === "__proto__" ? "uncertain" : "completed",
      },
    ]),
  );
  state.attempts = Object.fromEntries(
    [3, 1, 4, 2].map((ordinal) => {
      const id = "attempt-" + ordinal;
      return [
        id,
        {
          attempt: { id, ref: target, ordinal, backend: "in-process", ownerEpoch: "epoch" },
          enrollmentEvidence: [],
          responses: {},
          usageObservations: [],
        },
      ];
    }),
  );
  const before = indexSnapshot(state);
  const after = reduce(
    before,
    { kind: "effect_observed", effectId: "__proto__", status: "completed" },
    state.revision + 1,
  );
  assert.equal(readinessFor(before, key), "effect_unconfirmed");
  assert.equal(readinessFor(after, key), "ready");
  assert.equal(before.effects["__proto__"].status, "uncertain");
  const recovered = indexSnapshot(structuredClone(before));
  for (const view of [
    new StateSnapshots(recovered).capture(recovered),
    new StateSnapshots().capture(before),
  ]) {
    assert.equal(Object.getPrototypeOf(view.effects), Object.prototype);
    assert(Object.isFrozen(view.effects));
    assert.deepEqual(Object.keys(view.effects), Object.keys(before.effects));
    assert.deepEqual(view.effects, before.effects);
    assert(Object.hasOwn(view.effects, "__proto__"));
    assert(Object.isFrozen(view.effects["__proto__"].effect));
  }
  for (const snapshot of [before, after, indexSnapshot(structuredClone(after))]) {
    assert.deepEqual(
      assignmentAttempts(snapshot, key).map(({ attempt }) => attempt.ordinal),
      [1, 2, 3, 4],
    );
    assert.deepEqual(assignmentEffects(snapshot, key), Object.values(snapshot.effects));
    assert.deepEqual(assignmentEffects(snapshot, assignmentKey(ref("empty"))), []);
    assert.deepEqual(readiness(snapshot), scannedReadiness(snapshot));
  }
});

test("a live checkpoint matches a full parse at each publication, including staged edits", async () => {
  const world = fixture(Array.from({ length: 129 }, (_, i) => ({ id: `worker-${i}` })));
  for (const id of ["a", "2", "constructor", "__proto__", "λ"]) {
    world.command(id, { kind: "steer", worker: "worker-0", messageId: id, text: id });
  }
  world.start(ref("worker-0"));
  const encoder = new CheckpointEncoder();
  const snapshots = new StateSnapshots();
  const writer = new ProjectionWriter(initialState("run"), snapshots);
  const publish = world.history.map((change) => writer.stage(validatedTransition(change)));
  const retained = [];
  for (const apply of publish) {
    const current = apply();
    const header = {
      schemaVersion: 1 as const,
      revision: current.revision,
      digest: digestValue(current.revision),
      projection: "core" as const,
    };
    const expected = Buffer.from(
      JSON.stringify({ ...header, snapshot: coreStateSchema.parse(current) }),
    );
    const saved = await encoder.captureForWrite(current, snapshots);
    assert.deepEqual(saved.encode(header), expected);
    assert.deepEqual(encoder.capture(snapshots.capture(current)).encode(header), expected);
    retained.push({ saved, header, expected });
  }
  for (const { saved, header, expected } of retained)
    assert.deepEqual(saved.encode(header), expected);
});

test("large acceptance and control receipts keep schema order across checkpoint slices", async () => {
  const world = fixture(Array.from({ length: 257 }, (_, i) => ({ id: `worker-${i}` })));
  world.command("cancel-all", { kind: "cancel", scope: "run" });
  const encoder = new CheckpointEncoder();
  const snapshots = new StateSnapshots();
  const writer = new ProjectionWriter(initialState("run"), snapshots);
  const publish = world.history.map((change) => writer.stage(validatedTransition(change)));
  for (const apply of publish) {
    const state = apply();
    const header = {
      schemaVersion: 1 as const,
      revision: state.revision,
      digest: digestValue(state.revision),
      projection: "core" as const,
    };
    const expected = Buffer.from(
      JSON.stringify({ ...header, snapshot: coreStateSchema.parse(state) }),
    );
    const first = await encoder.captureForWrite(state, snapshots);
    assert.deepEqual(first.encode(header), expected);
    first.encode(header).fill(0);
    const again = await encoder.captureForWrite(state, snapshots);
    assert.deepEqual(again.encode(header), expected);
  }
  assert.equal(world.state.receipts["cancel-all"].receipt.resolved.length, 257);
});

test("checkpoint validation applies only to the exact typed row and receipt", async () => {
  const transition = validatedTransition(fixture([{ id: "example" }]).history[0]);
  assert(transition.kind === "accepted");
  const snapshots = new StateSnapshots();
  const encoder = new CheckpointEncoder();
  const original = reduce(initialState("run"), transition, 1);
  snapshots.published(original, transition);
  await encoder.captureForWrite(original, snapshots);
  const wrongTable = { ...original, inbox: {} };
  Object.assign(wrongTable.inbox, { bad: transition.workers[0] });
  const changedWorker = { ...original, workers: {} };
  Object.assign(changedWorker.workers, {
    example: Object.freeze({ ...transition.workers[0], depth: -1 }),
  });
  const invalidReceipt = {
    ...original,
    receipts: { create: { ...original.receipts.create, payloadDigest: "bad" } },
  };
  const extra = {
    ...original,
    receipts: { create: { ...original.receipts.create, extra: true } },
  };
  for (const state of [wrongTable, changedWorker, invalidReceipt, extra]) {
    assert.throws(() => coreStateSchema.parse(state));
    snapshots.published(state, transition);
    await assert.rejects(encoder.captureForWrite(state, snapshots), { name: "ZodError" });
  }
});

test("validation detaches a large team before yielding and registers only the frozen result", () => {
  const input = structuredClone(
    fixture(Array.from({ length: 64 }, (_, i) => ({ id: "worker-" + i }))).history[0],
  );
  assert(input.kind === "accepted");
  const expected = validatedTransition(input);
  const steps = validateInSteps(input);
  assert.equal(steps.next().done, false);
  assert.equal(isValidatedTransition(input), false);
  input.workers[0].grants.tools.length = 0;
  input.assignments[0].task = "changed after validation";
  input.receipt.resolved.pop();
  const result = steps.next();
  assert(result.done);
  assert.deepEqual(result.value, expected);
  assert(isValidatedTransition(result.value));
  assert(result.value.kind === "accepted");
  assert(Object.isFrozen(result.value.workers[0].grants.tools));
  assert(Object.isFrozen(result.value.receipt.resolved));
  const malformed = { ...input, workers: [...input.workers, null] };
  assert.throws(() => validateInSteps(malformed).next(), { name: "ZodError" });
  assert.equal(isValidatedTransition(malformed), false);
});

test("a settlement group publishes one notice at a time and preserves older inboxes", () => {
  const children = ["one", "two", "three", "four"];
  const world = fixture(["lead", ...children].map((id) => ({ id })));
  world.command("stop", { kind: "cancel", scope: "run" });
  const base = structuredClone(world.state);
  for (const id of children) {
    base.workers[id].parentAssignment = ref("lead");
    base.workers[id].depth = 1;
  }
  for (const id of children) world.settle(ref(id), "cancelled");
  const frames = world.history.map((transition, index) => ({
    record: { transition, revision: index + 1 },
  }));
  const tail = frames.slice(base.revision);
  const key = assignmentKey(ref("lead"));
  const snapshots = new StateSnapshots();
  const committed = structuredClone(base);
  const writer = new ProjectionWriter(committed, snapshots);
  const cursor = new ProjectionCursor(structuredClone(base));
  const publish = tail.map(({ record }) => writer.stage(record.transition));
  assert.deepEqual(committed, base);
  const check = (value: CoreState, expected: CoreState) => {
    assert.deepEqual(value, expected);
    assert.deepEqual(
      assignmentInputs(value, key),
      Object.values(expected.inbox).filter((message) => message.target.worker === "lead"),
    );
  };
  let expected = base;
  const history = [];
  for (const [index, { record }] of tail.entries()) {
    expected = reduce(expected, record.transition, record.revision);
    cursor.advance(record.transition, record.revision);
    const current = publish[index]();
    check(current, expected);
    check(cursor.current, expected);
    history.push({ snapshot: snapshots.capture(current), cursor: cursor.retain(), expected });
  }
  for (const old of history) {
    check(old.snapshot, old.expected);
    check(old.cursor, old.expected);
  }
  assert.equal(
    assignmentInputs(expected, key).filter((message) => message.kind === "notice").length,
    children.length,
  );
  check(writer.current, expected);
  check(replayTransitions(base.run, frames, { from: base }), expected);
  check(replayTail(base, tail), expected);
  assert.equal(Object.keys(base.results).length, 0);
});

test("a rejected child settlement restores private assignment and result edits", () => {
  const world = fixture([{ id: "first" }, { id: "child" }, { id: "parent" }]);
  const snapshot = structuredClone(world.state);
  snapshot.workers.child.parentAssignment = ref("parent");
  const id = childCompletionId("run/child/1/completed");
  snapshot.inbox[id] = { ...Object.values(snapshot.inbox)[0], id };
  const cursor = new ProjectionCursor(snapshot);
  for (const worker of ["first", "child"]) {
    const target = ref(worker);
    world.start(target);
    world.outcome(target);
    world.cleanup(target);
    world.settle(target);
  }
  const frames = world.history.slice(snapshot.revision);
  const last = frames.pop();
  assert(last && last.kind === "settled");
  for (const transition of frames) cursor.advance(transition, cursor.current.revision + 1);
  const before = structuredClone(cursor.current);
  const revision = before.revision + 1;
  assert.throws(
    () => cursor.advance(last, revision),
    /Child completion notice identity is already used/,
  );
  assert.deepEqual(cursor.current, before);
  assert.deepEqual(readiness(cursor.current), readiness(before));
  cursor.advance({ kind: "capacity_changed", maxConcurrent: 2 }, revision);
  assert.deepEqual(cursor.current, { ...before, maxConcurrent: 2, revision });
});

test("assignment indexes match scans across generated histories, cancellation and cleanup recovery", () => {
  let seed = 1701;
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
  const workers = Array.from({ length: 40 }, (_, index) => ({
    id: `node-${index}`,
    after: index
      ? [...new Set(Array.from({ length: random(4) }, () => `node-${random(index)}`))]
      : [],
  }));
  const world = fixture(workers, 4);
  let step = 0;
  while (readyAssignments(world.state).length) {
    const ready = readyAssignments(world.state);
    const target = ready[random(ready.length)].ref;
    if (step++ % 9 === 0) {
      world.command(`cancel-${step}`, { kind: "cancel", scope: "worker", worker: target.worker });
      world.settle(target, "cancelled");
      continue;
    }
    const effectId = `probe-${step}`;
    world.commit({ kind: "effect_intent", effect: { id: effectId, kind: "prepare", ref: target } });
    world.commit({ kind: "effect_observed", effectId, status: "uncertain" });
    world.commit({ kind: "effect_observed", effectId, status: "completed" });
    world.start(target);
    world.outcome(target);
    const uncertain = step % 7 === 0;
    world.cleanup(target, uncertain ? "unconfirmed" : "stopped");
    world.settle(
      target,
      uncertain ? "interrupted" : "completed",
      uncertain ? "unconfirmed" : "confirmed",
    );
    if (uncertain) world.cleanup(target);
    if (step % 10 === 0) world.commit({ kind: "capacity_changed", maxConcurrent: random(6) + 1 });
    if (step <= 40 && step % 8 === 0)
      world.command(`follow-${step}`, {
        kind: "follow_up",
        worker: target.worker,
        messageId: `next-${step}`,
        text: "Continue",
      });
  }
  assert.equal(
    Object.keys(world.state.results).length,
    Object.keys(world.state.assignments).length,
  );
  let replay = initialState("run");
  const cursor = new ProjectionCursor(replay);
  const retained = new Map<CoreState, CoreState>();
  for (const transition of world.history) {
    const original = structuredClone(replay);
    const previousReasons = scannedReadiness(replay);
    const next = reduce(replay, transition, replay.revision + 1);
    cursor.advance(transition, next.revision);
    assert.deepEqual(cursor.current, next);
    assert.deepEqual(readiness(cursor.current), readiness(next));
    if (next.revision % 13 === 0) retained.set(cursor.retain(), next);
    assert.deepEqual(replay, original, "Index maintenance cannot mutate a prior state");
    assert.deepEqual(readiness(replay), previousReasons);
    const expected = scannedReadiness(next);
    assert.deepEqual(readiness(next), expected);
    assert.deepEqual(
      readiness(structuredClone(next)),
      expected,
      "A wire snapshot rebuilds its indexes",
    );
    assert.deepEqual(
      readyAssignments(next).map((assignment) => assignmentKey(assignment.ref)),
      Object.keys(expected).filter((key) => expected[key] === "ready"),
    );
    assert.equal(occupiedCount(next), occupiedAssignments(next).length);
    const outstanding = Object.values(next.assignments).filter(
      ({ execution }) => execution.phase !== "ended" || execution.cleanup === "unconfirmed",
    );
    assert.deepEqual(outstandingAssignments(next), outstanding);
    assert.deepEqual(outstandingAssignments(cursor.current), outstanding);
    assert.deepEqual(outstandingAssignments(structuredClone(next)), outstanding);
    for (const key of Object.keys(next.assignments)) {
      assert.equal(readinessFor(next, key), expected[key]);
      const blocked = next.assignments[key].after.filter((ref) => {
        const parent = next.assignments[assignmentKey(ref)];
        return parent.execution.phase !== "ended" || parent.execution.cleanup !== "confirmed";
      }).length;
      assert.equal(blockedDependencyCount(next, key), blocked);
      assert.equal(blockedDependencyCount(cursor.current, key), blocked);
      assert.deepEqual(
        assignmentInputs(next, key),
        Object.values(next.inbox).filter((message) => assignmentKey(message.target) === key),
      );
      assert.deepEqual(
        assignmentAttempts(next, key),
        Object.values(next.attempts)
          .filter((entry) => assignmentKey(entry.attempt.ref) === key)
          .sort((a, b) => a.attempt.ordinal - b.attempt.ordinal),
      );
      assert.deepEqual(
        assignmentEffects(next, key),
        Object.values(next.effects).filter((entry) => assignmentKey(entry.effect.ref) === key),
      );
    }
    assert.deepEqual(
      queuedAssignments(next, true),
      Object.values(next.assignments).filter(
        (assignment) =>
          assignment.execution.phase === "queued" &&
          Object.hasOwn(next.cancelled, assignmentKey(assignment.ref)),
      ),
    );
    replay = next;
  }
  for (const [state, expected] of retained) {
    assert.deepEqual(state, expected);
    assert.deepEqual(readiness(state), readiness(expected));
  }
  const frames = world.history.map((transition, index) => ({
    record: { revision: index + 1, transition },
  }));
  let committed = initialState("run");
  const snapshots = new StateSnapshots();
  const writer = new ProjectionWriter(committed, snapshots);
  let expected = initialState("run");
  for (let offset = 0; offset < world.history.length; offset += 19) {
    const batch = world.history.slice(offset, offset + 19);
    const prior = snapshots.capture(committed);
    const atStart = expected;
    const publications = batch.map((transition) => writer.stage(transition));
    assert.deepEqual(committed, expected, "staging a group cannot affect committed state");
    assert.deepEqual(snapshots.capture(committed), expected);
    assert.deepEqual(readiness(committed), readiness(expected));
    for (const [index, publish] of publications.entries()) {
      committed = publish();
      expected = reduce(expected, batch[index], expected.revision + 1);
      assert.deepEqual(committed, expected);
      assert.deepEqual(snapshots.capture(committed), expected);
      assert.deepEqual(readiness(committed), readiness(expected));
    }
    assert.deepEqual(prior, atStart);
    assert.deepEqual(writer.current, expected);
  }
  const reopened = replayTransitions("run", frames);
  assert.deepEqual(reopened, world.state);
  assert.deepEqual(readiness(reopened), readiness(world.state));
  for (const cut of [0, 1, Math.floor(frames.length / 2), frames.length - 1, frames.length]) {
    const prefix = replayTransitions("run", frames, { through: cut });
    const saved = structuredClone(prefix);
    const continued = replayTail(prefix, frames.slice(cut));
    assert.deepEqual(continued, reopened);
    assert.deepEqual(readiness(continued), readiness(reopened));
    assert.deepEqual(prefix, saved);
  }
  for (const key of Object.keys(world.state.assignments)) {
    assert.deepEqual(assignmentAttempts(reopened, key), assignmentAttempts(world.state, key));
    assert.deepEqual(assignmentEffects(reopened, key), assignmentEffects(world.state, key));
    assert.deepEqual(assignmentInputs(reopened, key), assignmentInputs(world.state, key));
  }
  assert.deepEqual(replay, world.state);
});

test("private replay checks every response and capacity change without deep copying each event", (t) => {
  const world = fixture([{ id: "one" }, { id: "two" }]);
  const attemptId = world.start(ref("one"));
  const checkpoint = world.state;
  for (let i = 0; i < 32; i++) {
    const responseId = i === 0 ? "constructor" : String(i);
    world.commit({ kind: "response_observed", attemptId, responseId, status: "started" });
    world.commit({ kind: "capacity_changed", maxConcurrent: i % 2 ? null : 1 });
    world.commit({ kind: "response_observed", attemptId, responseId, status: "completed" });
  }
  const frames = world.history.map((transition, index) => ({
    record: { revision: index + 1, transition },
  }));
  const saved = structuredClone(checkpoint);
  const copies = t.mock.method(globalThis, "structuredClone");
  const state = replayTransitions("run", frames, { from: checkpoint });
  assert.equal(copies.mock.callCount(), 1, "only the starting state needs a deep copy");
  copies.mock.restore();
  assert.deepEqual(state, world.state);
  assert.deepEqual(readiness(state), readiness(world.state));
  assert.deepEqual(assignmentAttempts(state, assignmentKey(ref("one"))), [
    state.attempts[attemptId],
  ]);
  const { transition, revision } = frames[checkpoint.revision].record;
  const partial = frames.slice(0, checkpoint.revision);
  const replay = (last: Transition, at: number) =>
    replayTransitions("run", [...partial, { record: { transition: last, revision: at } }], {
      from: checkpoint,
    });
  assert(transition.kind === "response_observed");
  assert.throws(() => replay(transition, revision + 1), /not contiguous/);
  assert.throws(() => replay({ ...transition, status: "completed" }, revision), /not ordered/);
  const limit: Transition = { kind: "capacity_changed", maxConcurrent: 1 };
  const limited = replay(limit, revision);
  limit.maxConcurrent = null;
  assert.equal(limited.maxConcurrent, 1);
  assert.deepEqual(readyAssignments(limited), []);
  assert.deepEqual(checkpoint, saved);
});

test("suspending, abandoning or rejecting a saved suffix leaves earlier attempts intact", () => {
  const world = fixture([{ id: "one" }]);
  const attemptId = world.start(ref("one"));
  world.commit({ kind: "response_observed", attemptId, responseId: "r", status: "started" });
  const prefix = world.state;
  const original = structuredClone(prefix);
  world.commit({ kind: "response_observed", attemptId, responseId: "r", status: "completed" });
  for (let i = 0; i < 140; i++) world.commit({ kind: "capacity_changed", maxConcurrent: i + 1 });
  const tail = world.history.slice(prefix.revision).map((transition, i) => ({
    record: { revision: prefix.revision + i + 1, transition },
  }));
  const abandoned = replaySaved("run", tail, prefix);
  assert.equal(abandoned.next().done, false);
  assert.deepEqual(prefix, original);
  const resumed = replaySaved("run", tail, prefix);
  let next = resumed.next();
  while (!next.done) {
    assert.deepEqual(prefix, original);
    next = resumed.next();
  }
  assert.deepEqual(next.value, world.state);
  assert.throws(() => Array.from(replaySaved("run", [...tail, tail[0]], prefix)), /not contiguous/);
  assert.throws(() => replaySaved("another", tail, prefix).next(), /another run/);
  assert.deepEqual(prefix, original);
});

test("initial and updated snapshots keep opaque IDs as own keys in ordinary frozen records", () => {
  const world = fixture([{ id: "listener" }]);
  const ids = ["4294967295", "__proto__", "constructor", "0", "003", "toString", "1"];
  for (const id of ids)
    world.command(id, { kind: "steer", worker: "listener", messageId: id, text: "next" });
  const before = world.state;
  const saved = indexSnapshot(structuredClone(before));
  const snapshots = new StateSnapshots(saved);
  const first = snapshots.capture(saved);
  const writer = new ProjectionWriter(saved, snapshots);
  const extra = "hasOwnProperty";
  world.command(extra, { kind: "steer", worker: "listener", messageId: extra, text: "last" });
  const updated = snapshots.capture(writer.stage(world.history[before.revision])());
  for (const [view, original] of [
    [first, before],
    [updated, world.state],
  ]) {
    for (const name of ["receipts", "inbox"] as const) {
      const table = view[name];
      assert.equal(Object.getPrototypeOf(table), Object.prototype);
      assert(Object.isFrozen(table));
      assert.deepEqual(Object.keys(table), Object.keys(original[name]));
      for (const key of ids) {
        assert(Object.hasOwn(table, key));
        assert(Object.isFrozen(table[key]));
        assert.deepEqual(table[key], original[name][key]);
      }
    }
  }
  assert(!Object.hasOwn(first.inbox, extra));
  assert(Object.hasOwn(updated.inbox, extra));
});

test("a synchronous snapshot finishes a pending recovery slice without exposing a staged edit", () => {
  const world = fixture(Array.from({ length: 130 }, (_, index) => ({ id: "peer-" + index })));
  const before = world.state;
  const state = indexSnapshot(structuredClone(before));
  const snapshots = new StateSnapshots(state);
  world.command("later", { kind: "steer", worker: "peer-0", messageId: "later", text: "Wait" });
  const writer = new ProjectionWriter(state, snapshots);
  const publish = writer.stage(world.history[before.revision]);
  const pending = snapshots.prepareRecovered(state);
  assert(pending);
  assert.equal(pending.next().done, false);
  const receipt = snapshots.receipt(state.receipts.create);
  const original = snapshots.capture(state);
  assert(pending.next().done);
  assert.equal(snapshots.prepareRecovered(state), undefined);
  assert.equal(original.receipts.create.receipt, receipt);
  assert.equal(Object.keys(original.workers).length, 130);
  for (const worker of Object.values(original.workers))
    assert(Object.isFrozen(worker.grants.tools));
  const next = snapshots.capture(publish());
  assert.deepEqual(next, world.state);
  assert.equal(next.workers, original.workers);
  assert.notEqual(next.inbox, original.inbox);
  assert.deepEqual(original, before);
});

test("a recovered snapshot keeps its tables and nested responses across staged edits", () => {
  const world = fixture([{ id: "one" }, { id: "two", after: ["one"] }]);
  const first = ref("one");
  const attemptId = world.start(first);
  const response = { kind: "response_observed" as const, attemptId, responseId: "__proto__" };
  world.commit({ ...response, status: "started" });
  const before = world.state;
  const state = indexSnapshot(structuredClone(before));
  Object.freeze(state.attempts[attemptId]);
  const snapshots = new StateSnapshots(state);
  const original = snapshots.capture(state);
  assert.notEqual(original.workers, state.workers);
  assert.equal(original.workers.one, state.workers.one);
  assert.notEqual(original.attempts, state.attempts);
  assert.notEqual(original.attempts[attemptId].responses, state.attempts[attemptId].responses);
  assert(!Object.isFrozen(state.attempts[attemptId].responses));
  assert(Object.isFrozen(original.attempts[attemptId].responses));
  assert(Object.isFrozen(original.workers.one.grants.tools));
  assert(!snapshots.validated(original.workers.one, "workers"));
  world.commit({ ...response, status: "completed" });
  world.outcome(first);
  world.cleanup(first);
  world.settle(first);
  const writer = new ProjectionWriter(state, snapshots);
  const tail = world.history.slice(before.revision);
  const staged = tail.map((change) => writer.stage(change));
  assert.deepEqual(original, before);
  const retained = [];
  let expected = before;
  for (const [index, publish] of staged.entries()) {
    expected = reduce(expected, tail[index], expected.revision + 1);
    const current = publish();
    assert.deepEqual(current, expected);
    assert.deepEqual(readiness(current), readiness(expected));
    retained.push({ snapshot: snapshots.capture(current), expected });
  }
  for (const entry of retained) {
    assert.deepEqual(entry.snapshot, entry.expected);
    assert.equal(entry.snapshot.workers, original.workers);
    assert.notEqual(
      entry.snapshot.attempts[attemptId].responses,
      original.attempts[attemptId].responses,
    );
  }
  assert.deepEqual(original, before);
  assert.deepEqual(writer.current, world.state);
});

test("private replay isolates caller records and previous checkpoints through errors", () => {
  const world = fixture([{ id: "one" }, { id: "two", after: ["one"] }]);
  const first = ref("one");
  const attemptId = world.start(first);
  world.commit({
    kind: "response_observed",
    attemptId,
    responseId: "__proto__",
    status: "started",
  });
  const before = world.state;
  world.commit({
    kind: "response_observed",
    attemptId,
    responseId: "__proto__",
    status: "completed",
  });
  world.outcome(first);
  world.cleanup(first);
  world.settle(first);
  const frames = world.history.map((transition, index) => ({
    record: { revision: index + 1, transition },
  }));
  const original = structuredClone(frames);
  const checkpoint = replayTransitions("run", frames, { through: before.revision });
  assert.deepEqual(checkpoint, before);
  const reopened = replayTransitions("run", frames, { from: checkpoint });
  const continued = replayTail(checkpoint, frames.slice(checkpoint.revision));
  assert.deepEqual(continued, reopened);
  assert.notEqual(
    continued.attempts[attemptId].responses,
    checkpoint.attempts[attemptId].responses,
  );
  assert.deepEqual(reopened, world.state);
  assert.deepEqual(readiness(reopened), readiness(world.state));
  const invalid = {
    record: {
      revision: world.state.revision + 1,
      transition: world.history.at(-1) ?? world.history[0],
    },
  };
  assert.throws(
    () => replayTransitions("run", [...frames, invalid], { from: checkpoint }),
    /settle|ended|outcome/i,
  );
  assert.throws(
    () => replayTail(checkpoint, [...frames.slice(checkpoint.revision), invalid]),
    /settle|ended|outcome/i,
  );
  reopened.attempts[attemptId].attempt.ownerEpoch = "changed";
  assert.deepEqual(frames, original);
  assert.deepEqual(checkpoint, before);
});

test("cancellation follows the exact parent assignment through a settled ancestor", () => {
  const world = fixture(["lead", "old", "younger", "grandchild", "sibling"].map((id) => ({ id })));
  world.command("follow", { kind: "follow_up", worker: "lead", messageId: "again", text: "next" });
  world.start(ref("lead"));
  world.outcome(ref("lead"));
  world.cleanup(ref("lead"));
  world.settle(ref("lead"));
  world.start(ref("old"));
  world.outcome(ref("old"));
  world.cleanup(ref("old"));
  world.settle(ref("old"));
  world.start(ref("sibling"));
  world.outcome(ref("sibling"));
  world.cleanup(ref("sibling"), "unconfirmed");
  world.settle(ref("sibling"), "interrupted", "unconfirmed");
  const state = structuredClone(world.state);
  for (const [id, parent] of [
    ["old", ref("lead")],
    ["younger", ref("lead", 2)],
    ["grandchild", ref("old")],
  ] as const) {
    state.workers[id].parentAssignment = parent;
    state.workers[id].depth = state.workers[parent.worker].depth + 1;
  }
  let scans = 0;
  const indexed = indexSnapshot({
    ...state,
    assignments: new Proxy(state.assignments, {
      ownKeys(rows) {
        scans++;
        return Reflect.ownKeys(rows);
      },
    }),
  });
  scans = 0;
  for (const snapshot of [state, indexed]) {
    const select = (command: object) =>
      prepareControl(
        snapshot,
        commandEnvelopeSchema.parse({ requestId: "stop", command: { kind: "cancel", ...command } }),
        caller,
      ).receipt.assignments;
    assert.deepEqual(select({ scope: "assignment", worker: "lead", assignment: 1 }), [
      ref("grandchild"),
    ]);
    assert.deepEqual(
      select({ scope: "assignment", worker: "lead", assignment: 1, descendants: false }),
      [],
    );
    assert.deepEqual(select({ scope: "assignment", worker: "lead", assignment: 2 }), [
      ref("younger"),
      ref("lead", 2),
    ]);
    assert.deepEqual(select({ scope: "worker", worker: "lead", descendants: false }), [
      ref("lead", 2),
    ]);
    assert.deepEqual(select({ scope: "worker", worker: "lead" }), [
      ref("younger"),
      ref("grandchild"),
      ref("lead", 2),
    ]);
    assert.deepEqual(select({ scope: "run" }), [
      ref("younger"),
      ref("grandchild"),
      ref("sibling"),
      ref("lead", 2),
    ]);
  }
  assert.equal(
    scans,
    0,
    "Indexed cancellation should only visit work that still occupies a slot or queue",
  );
});

test("an exact stop skips other assignments of the same worker when there are no descendants", () => {
  const world = fixture([{ id: "base" }]);
  for (const id of ["second", "third"])
    world.command(id, { kind: "follow_up", worker: "base", text: id, messageId: id });
  const first = ref("base");
  world.start(first);
  world.outcome(first);
  world.cleanup(first, "unconfirmed");
  world.settle(first, "interrupted", "unconfirmed");
  const uncertain = world.state;
  world.cleanup(first);

  for (const state of [uncertain, world.state]) {
    const indexed = indexSnapshot(structuredClone(state));
    Object.defineProperty(indexed.assignments, assignmentKey(ref("base", 2)), {
      get() {
        assert.fail("A different ordinal cannot match this exact cancellation");
      },
    });
    for (const descendants of [true, false]) {
      for (const assignment of [1, 3]) {
        const request = commandEnvelopeSchema.parse({
          requestId: "stop",
          command: { kind: "cancel", scope: "assignment", worker: "base", assignment, descendants },
        });
        const transition = prepareControl(indexed, request, caller);
        assert.deepEqual(transition, prepareControl(state, request, caller));
        const expected = assignment === 1 && state !== uncertain ? [] : [ref("base", assignment)];
        assert.deepEqual(transition.receipt.assignments, expected);
      }
    }
  }
});

test("a targeted cancellation skips unrelated roots and checks each candidate's exact parent", () => {
  const world = fixture(Array.from({ length: 192 }, (_, index) => ({ id: "w" + index })));
  world.command("next", { kind: "follow_up", worker: "w0", messageId: "next", text: "again" });
  const state = structuredClone(world.state);
  for (const [id, parent] of [
    ["w2", ref("w0")],
    ["w3", ref("w0", 2)],
    ["w4", ref("w2")],
    ["w5", ref("w1")],
  ] as const) {
    state.workers[id].parentAssignment = parent;
    state.workers[id].depth = state.workers[parent.worker].depth + 1;
  }
  const select = (snapshot: CoreState, command: object) =>
    prepareControl(
      snapshot,
      commandEnvelopeSchema.parse({
        requestId: "stop",
        command: { kind: "cancel", worker: "w0", ...command },
      }),
      caller,
    ).receipt;
  const indexed = indexSnapshot(structuredClone(state));
  Object.defineProperty(indexed.assignments, assignmentKey(ref("w191")), {
    get() {
      assert.fail("Unrelated root cannot be a cancellation target");
    },
  });
  for (const command of [
    { scope: "worker" },
    { scope: "worker", descendants: false },
    { scope: "assignment", assignment: 1 },
    { scope: "assignment", assignment: 2 },
    { scope: "assignment", assignment: 1, descendants: false },
  ])
    assert.deepEqual(select(indexed, command), select(state, command));
  assert.deepEqual(select(indexed, { scope: "assignment", assignment: 1 }).assignments, [
    ref("w0"),
    ref("w2"),
    ref("w4"),
  ]);
});

test("steering follows active work, queued ordinals and cleanup through replay", () => {
  const world = fixture([{ id: "listener" }, { id: "idle" }]);
  const target = ref("listener");
  const history: CoreState[] = [world.state];
  for (const id of ["again", "third"]) {
    world.command(id, { kind: "follow_up", worker: target.worker, messageId: id, text: id });
    history.push(world.state);
  }
  world.start(target);
  history.push(world.state);
  world.outcome(target);
  world.cleanup(target, "unconfirmed");
  world.settle(target, "interrupted", "unconfirmed");
  history.push(world.state);
  world.cleanup(target);
  world.command("stop", { kind: "cancel", scope: "worker", worker: target.worker });
  history.push(world.state);
  world.settle(ref("listener", 3), "cancelled");
  history.push(world.state);
  world.settle(ref("listener", 2), "cancelled");
  history.push(world.state);
  for (const [i, state] of history.entries()) {
    const expected = i < 4 ? target : i < 7 ? ref("listener", 2) : undefined;
    const wire = structuredClone(state);
    wire.assignments = Object.fromEntries(Object.entries(wire.assignments).reverse());
    for (const copy of [state, wire, indexSnapshot(wire)]) {
      assert.deepEqual(steerTarget(copy, target.worker), expected);
      const recipient = { worker: target.worker };
      if (expected) assert.deepEqual(messageTarget(copy, ref("idle"), recipient), expected);
      else
        assert.throws(() => messageTarget(copy, ref("idle"), recipient), /no pending assignment/);
      assert.deepEqual(messageTarget(copy, ref("idle"), { ...recipient, assignment: 1 }), target);
      const targets = steeringTargets(copy);
      assert.deepEqual(targets.get(target.worker)?.ref, expected);
      assert.deepEqual(targets.get("idle")?.ref, ref("idle"));
      assert.deepEqual(steerTarget(copy, "idle"), ref("idle"));
      assert.equal(steerTarget(copy, "unknown"), undefined);
    }
  }
});

test("worker sends publish one message and one delivery at a time across a decision batch", () => {
  const world = fixture([{ id: "sender" }, { id: "peer" }]);
  const from = ref("sender");
  world.start(from);
  const base = world.state;
  const snapshots = new StateSnapshots();
  const committed = structuredClone(base);
  const writer = new ProjectionWriter(committed, snapshots);
  const cursor = new ProjectionCursor(structuredClone(base));
  for (const [i, id] of ["question", "7", "__proto__", "003", "0", "constructor"].entries()) {
    world.commit({
      kind: "message_sent",
      message: {
        id,
        requestDigest: digestValue(id),
        revision: world.state.revision + 1,
        from,
        to: i % 2 ? ref("peer") : "coordinator",
        text: id,
        ...(i % 2 ? {} : { decision: "continue" }),
      },
    });
  }
  world.command("answer", {
    kind: "answer_decisions",
    answers: ["0", "__proto__", "question"].map((decisionId) => ({ decisionId, text: "ok" })),
  });
  const frames = world.history.map((transition, i) => ({
    record: { revision: i + 1, transition },
  }));
  const tail = frames.slice(base.revision);
  const publish = tail.map(({ record }) => writer.stage(record.transition));
  assert.deepEqual(committed, base);
  const retained = [];
  let expected = base;
  const live = new MessageQueries();
  assert.deepEqual(live.query(base, { since: 0 }).messages, []);
  for (const [i, { record }] of tail.entries()) {
    expected = reduce(expected, record.transition, record.revision);
    cursor.advance(record.transition, record.revision);
    const current = publish[i]();
    live.committed(current, record.transition);
    assert.deepEqual(live.query(current, { since: 0 }).messages, Object.values(expected.messages));
    assert.deepEqual(current, expected);
    assert.deepEqual(cursor.current, expected);
    retained.push({ snapshot: snapshots.capture(current), previous: cursor.retain(), expected });
  }
  for (const entry of retained) {
    assert.deepEqual(entry.snapshot, entry.expected);
    assert.deepEqual(entry.previous, entry.expected);
  }
  for (const state of [world.state, writer.current, cursor.current, replayTail(base, tail)]) {
    const reader = new MessageQueries();
    for (let since = 0; since <= state.revision + 1; since++) {
      const expected = Object.values(state.messages).filter(
        (message) => (message.answer?.revision ?? message.revision) > since,
      );
      assert.deepEqual(
        reader.query(state, { since, worker: "peer" }).messages,
        expected.filter((message) => message.to !== "coordinator"),
      );
      assert.deepEqual(reader.query(state, { since }).messages, expected);
    }
  }
  assert.deepEqual(replayTransitions("run", frames), world.state);
  assert.deepEqual(replayTail(base, tail), world.state);
  assert.deepEqual(Object.keys(base.messages), []);
});

test("message cursors preserve wide answers and restored key order at the history boundary", () => {
  const world = fixture([{ id: "sender" }]);
  const from = ref("sender");
  world.start(from);
  const questions = Array.from({ length: 70 }, (_, i) => `question-${i}`);
  const live = new MessageQueries();
  live.query(world.state, { since: world.state.revision });
  for (const id of questions) {
    world.commit({
      kind: "message_sent",
      message: {
        id,
        requestDigest: digestValue(id),
        revision: world.state.revision + 1,
        from,
        to: "coordinator",
        text: id,
        decision: "continue",
      },
    });
    const transition = world.history.at(-1);
    assert(transition);
    live.committed(world.state, transition);
  }
  const since = world.state.revision;
  const restored = structuredClone(world.state);
  restored.messages = Object.fromEntries(Object.entries(restored.messages).reverse());
  const cursor = new ProjectionCursor(restored);
  const reader = new MessageQueries();
  reader.query(cursor.current, { since: since - 64 });
  for (const ids of [questions.slice(0, 3), questions.slice(3)]) {
    const previous = world.state.revision;
    world.command(ids[0], {
      kind: "answer_decisions",
      answers: ids.toReversed().map((decisionId) => ({ decisionId, text: "yes" })),
    });
    const transition = world.history.at(-1);
    assert(transition);
    cursor.advance(transition, world.state.revision);
    for (const [state, queries] of [
      [world.state, live],
      [cursor.current, reader],
    ] as const) {
      queries.committed(state, transition);
      for (const start of [
        previous,
        since - 65,
        since - 64,
        since - 63,
        since,
        previous,
        state.revision,
      ]) {
        const expected = Object.values(state.messages).filter(
          (message) => (message.answer?.revision ?? message.revision) > start,
        );
        assert.deepEqual(queries.query(state, { since: start }).messages, expected);
      }
    }
  }
});

test("capacity, cancellation and dependent order survive partial pages and new admissions", () => {
  const root = ref("root");
  const world = fixture([{ id: root.worker }], 129);
  const parent = assignmentKey(root);
  const leaves = Array.from({ length: 417 }, (_, index) => "leaf-" + index);
  const views = [world.state];
  for (let offset = 0; offset < leaves.length; offset += 31) {
    const ids = leaves.slice(offset, offset + 31);
    const request = commandEnvelopeSchema.parse({
      requestId: "group-" + offset,
      command: {
        kind: "add",
        workers: ids.map((id) => ({
          id,
          task: "Check " + id,
          agent: "builder",
          after: [root.worker],
        })),
      },
    });
    world.commit(
      prepareCommand(world.state, request, caller, {
        workers: ids.map((id) => ({ ...world.state.workers.root, id })),
      }),
    );
    views.push(world.state);
  }
  const names = leaves.map((name) => assignmentKey(ref(name)));
  const queued = world.state;
  const order = assignmentOrder(queued);
  assert(Object.isFrozen(order));
  assert.deepEqual(order, [parent, ...names]);
  assert.equal(assignmentCount(queued), order.length);
  assert.equal(firstAssignmentKey(queued), parent);
  assert.equal(firstAssignmentKey(initialState("run")), undefined);
  world.start(root);
  world.outcome(root);
  world.cleanup(root);
  world.settle(root);
  const released = world.state;
  for (const count of [-3, 0, 0.5, 2.5, 127, 128, 129, 130, NaN, Infinity]) {
    const expected = names.slice(0, Math.max(0, Math.min(129, count)));
    assert.deepEqual(
      readyAssignments(released, count).map((row) => assignmentKey(row.ref)),
      expected,
    );
  }
  for (const limit of [300, 3, 388, 128, 129, null, 129]) {
    world.commit(
      prepareControl(
        world.state,
        commandEnvelopeSchema.parse({
          requestId: "capacity-" + world.state.revision,
          command: { kind: "capacity", maxConcurrent: limit },
        }),
        caller,
      ),
    );
    const expected = scannedReadiness(world.state);
    for (const key of order) assert.equal(readinessFor(world.state, key), expected[key]);
  }
  world.start(ref(leaves[0]));
  const stopped = [401, 126, 127, 128, 255, 24, 416, 214, 7];
  for (const i of stopped)
    world.command("stop-" + i, {
      kind: "cancel",
      scope: "assignment",
      worker: leaves[i],
      assignment: 1,
      descendants: false,
    });
  const stops = names.filter((_, index) => stopped.includes(index));
  for (const state of [world.state, indexSnapshot(structuredClone(world.state))]) {
    assert.deepEqual(cancelledQueue(state), stops);
    for (const limit of [0, 1, 4, 8, 16]) {
      const head = cancelledQueue(state, limit);
      assert(Object.isFrozen(head));
      assert.deepEqual(head, stops.slice(0, limit));
    }
    const expected = scannedReadiness(state);
    assert.deepEqual(readiness(state), expected);
    for (const key of order) assert.equal(readinessFor(state, key), expected[key]);
    assert.deepEqual(
      readyAssignments(state).map((row) => assignmentKey(row.ref)),
      names.filter((name) => expected[name] === "ready"),
    );
  }

  for (const [index, view] of views.entries()) {
    const children = names.slice(0, index * 31);
    assert.deepEqual(assignmentOrder(view), [parent, ...children]);
    assert.deepEqual(
      dependentAssignments(view, parent).map((row) => assignmentKey(row.ref)),
      children,
    );
    assert.deepEqual(readyAssignments(view), [view.assignments[parent]]);
    assert.deepEqual(cancelledQueue(view), []);
  }
  assert.deepEqual(assignmentOrder(released), order);
  assert.deepEqual(cancelledQueue(released), []);
});

test("restored indexes keep messages and dependencies by key across missing and repeated sequences", () => {
  const world = fixture([{ id: "first" }, { id: "second" }, { id: "after", after: ["second"] }], 1);
  world.command("note", { kind: "steer", worker: "second", text: "A note", messageId: "note" });
  const first = assignmentKey(ref("first"));
  const second = assignmentKey(ref("second"));
  const last = assignmentKey(ref("after"));
  const absent = ref("absent");
  for (const mode of ["gap", "orphan", "duplicate"]) {
    const snapshot = structuredClone(world.state);
    if (mode === "gap") {
      snapshot.assignments[second].sequence = 2 ** 39;
      snapshot.assignments[last].sequence = 2 ** 39 + 1;
      snapshot.nextSequence = 2 ** 39 + 2;
    }
    if (mode === "duplicate") snapshot.assignments[second].sequence = 1;
    if (mode === "orphan")
      snapshot.inbox.orphan = { ...snapshot.inbox.note, id: "orphan", target: absent };
    const before = indexSnapshot(snapshot);
    const command = commandEnvelopeSchema.parse({
      requestId: "next",
      command: { kind: "follow_up", worker: "second", text: "Next", messageId: "again" },
    });
    const added = reduce(before, prepareCommand(before, command, caller), before.revision + 1);
    const request = commandEnvelopeSchema.parse({
      requestId: "cancel",
      command: {
        kind: "cancel",
        scope: "assignment",
        worker: "second",
        assignment: 1,
        descendants: false,
      },
    });
    const stopped = reduce(added, prepareControl(added, request, caller), added.revision + 1);
    for (const state of [before, added, stopped, indexSnapshot(structuredClone(stopped))]) {
      const order = Object.keys(state.assignments);
      assert.deepEqual(assignmentOrder(state), order);
      assert.equal(assignmentCount(state), order.length);
      const expected = scannedReadiness(state);
      assert.deepEqual(readiness(state), expected);
      for (const key of order) assert.equal(readinessFor(state, key), expected[key]);
      for (const key of [first, second, assignmentKey(absent), "__proto__", "constructor"]) {
        assert.deepEqual(
          assignmentInputs(state, key),
          Object.values(state.inbox).filter((row) => assignmentKey(row.target) === key),
        );
        assert.deepEqual(
          dependentAssignments(state, key),
          Object.values(state.assignments).filter((row) =>
            row.after.some((ref) => assignmentKey(ref) === key),
          ),
        );
      }
    }
    assert.deepEqual(cancelledQueue(before), []);
    assert.deepEqual(cancelledQueue(stopped), [second]);
  }
});

test("batch admissions keep earlier receipts, inboxes and dependency views through publication and retry", () => {
  const world = fixture([{ id: "root" }]);
  const first = world.state;
  const base = structuredClone(first);
  const snapshots = new StateSnapshots(base);
  const original = snapshots.capture(base);
  const writer = new ProjectionWriter(base, snapshots);
  const cursor = new ProjectionCursor(first);
  const staged = [];
  for (const [i, id] of ["constructor", "left", "right", "last"].entries()) {
    // Switch from new tables to entry updates and back before publishing.
    const names = [id, "next-" + i];
    if (i === 2) names.push("extra-a", "extra-b", "extra-c");
    const request = commandEnvelopeSchema.parse({
      requestId: i === 1 ? "__proto__" : "team-" + i,
      command: {
        kind: "add",
        workers: names.map((worker, j) => ({
          id: worker,
          agent: "builder",
          task: "Check " + worker,
          after: [j === 0 ? "root" : id],
          messageId: j === 0 ? String(i) : i === 0 ? "__proto__" : `group-${i}-${j}`,
        })),
      },
    });
    const transition = prepareCommand(world.state, request, caller, {
      workers: names.map((worker) => ({ ...first.workers.root, id: worker })),
    });
    const before = structuredClone(world.state);
    const revision = before.revision + 1;
    // This check fails after inserting the final message and receipt.
    const invalid = { ...transition, maxConcurrent: 2 };
    assert.throws(() => cursor.advance(invalid, revision), /Initial capacity/);
    assert.throws(() => reduce(world.state, invalid, revision), /Initial capacity/);
    assert.deepEqual(cursor.current, before);
    assert.deepEqual(world.state, before);
    world.commit(transition);
    assert.deepEqual(before, cursor.current);
    const publish = writer.stage(validatedTransition(transition));
    cursor.advance(transition, revision);
    assert.deepEqual(writer.current, world.state);
    assert.deepEqual(cursor.current, world.state);
    assert.deepEqual(base, original);
    staged.push({ publish, expected: world.state });
  }
  const views = staged.map(({ publish, expected }) => {
    const current = publish();
    assert.deepEqual(current, expected);
    assert.deepEqual(readiness(current), scannedReadiness(expected));
    const root = assignmentKey(ref("root"));
    assert.deepEqual(dependentAssignments(current, root), dependentAssignments(expected, root));
    return snapshots.capture(current);
  });
  for (const [i, view] of views.entries()) {
    assert.deepEqual(view, staged[i].expected);
    assert.equal(Object.keys(view.workers).length, [3, 5, 10, 12][i]);
    assert(Object.hasOwn(view.workers, "constructor"));
    assert(Object.hasOwn(view.inbox, "__proto__"));
    assert.equal(Object.hasOwn(view.receipts, "__proto__"), i > 0);
  }
  const frames = world.history.map((transition, i) => ({
    record: { revision: i + 1, transition },
  }));
  assert.deepEqual(replayTransitions(first.run, frames), world.state);
  assert.deepEqual(replayTail(first, frames.slice(first.revision)), world.state);
  assert.deepEqual(first, original);
});

test("a staged control group publishes each receipt and cancellation at its own revision", () => {
  const world = fixture([{ id: "a" }, { id: "b" }, { id: "c" }]);
  world.command("follow", { kind: "follow_up", worker: "a", messageId: "more", text: "Later" });
  const before = world.state;
  const base = structuredClone(before);
  const snapshots = new StateSnapshots(base);
  const writer = new ProjectionWriter(base, snapshots);
  const original = snapshots.capture(base);
  const cursor = new ProjectionCursor(before);
  const pending = [];
  for (const [requestId, command] of [
    ["__proto__", { kind: "cancel", scope: "worker", worker: "a" }],
    ["0", { kind: "capacity", maxConcurrent: 2 }],
    ["constructor", { kind: "cancel", scope: "assignment", worker: "b", assignment: 1 }],
    ["back", { kind: "background" }],
    ["all", { kind: "cancel", scope: "run" }],
    ["repeat", { kind: "cancel", scope: "worker", worker: "a" }],
  ] as const) {
    const envelope = commandEnvelopeSchema.parse({ requestId, command });
    const transition = prepareControl(world.state, envelope, caller);
    world.commit(transition);
    const publish = writer.stage(validatedTransition(transition));
    assert.deepEqual(base, before);
    assert.deepEqual(snapshots.capture(base), original);
    assert.deepEqual(writer.current, world.state);
    cursor.advance(transition, world.state.revision);
    pending.push({ publish, view: cursor.retain(), expected: world.state });
  }
  const invalid = structuredClone(world.history.at(-1));
  assert(invalid?.kind === "control_accepted");
  invalid.requestId = "wrong";
  invalid.receipt.requestId = "wrong";
  invalid.receipt.revision++;
  invalid.receipt.resolved.reverse();
  assert.throws(() => cursor.advance(invalid, world.state.revision + 1), /settings disagree/);
  const views = [];
  for (const { publish, view, expected } of pending) {
    const state = publish();
    assert.deepEqual(state, expected);
    assert.deepEqual(view, expected);
    assert.deepEqual(readiness(state), readiness(expected));
    assert.deepEqual(queuedAssignments(state, true), queuedAssignments(expected, true));
    views.push(snapshots.capture(state));
  }
  assert.equal(views[0].cancelled[assignmentKey(ref("a", 2))].requestId, "__proto__");
  assert.equal(views[4].cancelled[assignmentKey(ref("a", 2))].requestId, "all");
  assert.equal(views[5].cancelled[assignmentKey(ref("a", 2))].requestId, "repeat");
  assert(Object.hasOwn(views[0].receipts, "__proto__"));
  for (const [i, view] of views.entries()) {
    assert.deepEqual(view, pending[i].expected);
    assert(Object.isFrozen(view.cancelled));
    assert(Object.isFrozen(view.receipts));
  }
  const frames = world.history.map((transition, index) => ({
    record: { revision: index + 1, transition },
  }));
  assert.deepEqual(replayTransitions(before.run, frames), world.state);
  assert.deepEqual(replayTail(before, frames.slice(before.revision)), world.state);
  assert.deepEqual(before, original);
  assert.deepEqual(cursor.retain(), world.state);
});

test("staging messages leaves committed tables untouched and preserves inbox and receipt order", () => {
  const world = fixture([{ id: "listener" }, { id: "peer" }]);
  const committed = structuredClone(world.state);
  const before = structuredClone(committed);
  const writer = new ProjectionWriter(committed);
  const retained = new ProjectionCursor(before);
  const entries = [];
  for (const id of ["2", "a", "0", "__proto__", "003", "4294967294", "4294967295", "constructor"]) {
    world.command(id, { kind: "steer", worker: "listener", messageId: id, text: id });
    const transition = world.history.at(-1);
    assert(transition);
    const publish = writer.stage(transition);
    assert.deepEqual(committed, before);
    assert.equal(writer.current.workers, committed.workers);
    assert.equal(writer.current.assignments, committed.assignments);
    assert.equal(writer.current.latest, committed.latest);
    retained.advance(transition, world.state.revision);
    entries.push({ publish, expected: world.state, snapshot: retained.retain() });
  }
  for (const { publish, expected, snapshot } of entries) {
    const current = publish();
    assert.deepEqual(current, expected);
    assert.deepEqual(snapshot, expected);
    const key = assignmentKey(ref("listener"));
    assert.deepEqual(
      assignmentInputs(current, key),
      Object.values(expected.inbox).filter((message) => assignmentKey(message.target) === key),
    );
  }
  assert.deepEqual(
    replayTail(
      before,
      world.history.slice(1).map((transition, i) => ({
        record: { transition, revision: i + 2 },
      })),
    ),
    world.state,
  );
  assert.equal(before.revision, 1);
  assert.equal(Object.keys(before.receipts).length, 1);
});

test("a long inbox preserves old projections, late numeric keys and current dispatch state", () => {
  const world = fixture([{ id: "listener" }, { id: "peer" }]);
  const key = assignmentKey(ref("listener"));
  const check = (state: CoreState) => {
    const expected = Object.values(state.inbox).filter((row) => row.target.worker === "listener");
    const rows = assignmentInputs(state, key);
    assert.deepEqual(rows, expected);
    rows.reverse();
    assert.deepEqual(assignmentInputs(state, key), expected);
  };
  const send = (id: string) =>
    world.command(id, { kind: "steer", worker: "listener", messageId: id, text: id });
  for (let i = 0; i < 390; i++) send("first-" + i);
  const retained = world.state;
  const messageId = "first-1";
  world.commit({ kind: "inbox_state", messageId, attemptId: "one", state: "dispatch_intent" });
  check(world.state);
  for (const id of ["__proto__", "003", "4294967294", "2", "0", "constructor"]) send(id);
  for (let i = 0; i < 150; i++) send("next-" + i);
  check(retained);
  assert.equal(retained.inbox[messageId].state, "recorded");
  assert.equal(world.state.inbox[messageId].state, "dispatch_intent");
  const frames = world.history.map((transition, i) => ({
    record: { transition, revision: i + 1 },
  }));
  for (const state of [
    world.state,
    indexSnapshot(structuredClone(world.state)),
    replayTail(retained, frames.slice(retained.revision)),
    replayTransitions("run", frames),
  ]) {
    check(state);
    assert.deepEqual(assignmentInputs(state, key), assignmentInputs(world.state, key));
  }
});

test("a rejected follow-up restores the cursor's private edits before a retry", () => {
  const world = fixture([{ id: "listener" }]);
  const cursor = new ProjectionCursor(world.state);
  for (const id of ["second", "third"]) {
    world.command(id, { kind: "follow_up", worker: "listener", messageId: id, text: id });
    const transition = world.history.at(-1);
    assert(transition?.kind === "accepted");
    const before = structuredClone(cursor.current);
    assert.throws(
      () => cursor.advance({ ...transition, maxConcurrent: 3 }, world.state.revision),
      /Initial capacity is already frozen/,
    );
    assert.deepEqual(cursor.current, before);
    cursor.advance(transition, world.state.revision);
    assert.deepEqual(cursor.current, world.state);
    assert.deepEqual(assignmentOrder(cursor.current), Object.keys(world.state.assignments));
  }
});
