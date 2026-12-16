import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  assignmentKey,
  surfaceCallSchema,
  runtimeQuerySchema,
  type RuntimeEvent,
  type Transition,
} from "../../engine/contracts/index.ts";
import { reduce } from "../../engine/core/state.ts";
import { prepareCommand } from "../../engine/core/accept.ts";
import { prepareControl } from "../../engine/core/control.ts";
import { createPaint } from "../../engine/ui/palette.ts";
import { assignmentDecisions } from "../../engine/ui/projection.ts";
import { renderScreen } from "../../engine/ui/render.ts";
import { ScreenRouter } from "../../engine/ui/router.ts";
import { tick, UiSource, uiState } from "./rewrite-ui-fixture.ts";

class CountedSource extends UiSource {
  reads = 0;
  override snapshot() {
    this.reads++;
    return super.snapshot();
  }
  commit(transition: Transition): Extract<RuntimeEvent, { kind: "committed" }> {
    this.state = reduce(this.state, transition, this.state.revision + 1);
    return {
      schemaVersion: 1,
      kind: "committed",
      id: `commit/${this.state.revision}`,
      ownerEpoch: this.epoch,
      revision: this.state.revision,
      transition,
    };
  }
}

test("UI projects ordered commits without snapshot reads or observing future source state", async (t) => {
  const source = new CountedSource();
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  const reads = source.reads;
  const workers = router.state.workers;
  const first = source.commit({ kind: "capacity_changed", maxConcurrent: 1 });
  const second = source.commit({ kind: "capacity_changed", maxConcurrent: 2 });
  await source.emit(first);
  assert.equal(router.state.revision, 1);
  assert.equal(router.state.maxConcurrent, 1);
  assert.equal(router.state.workers, workers, "Unchanged state remains shared within the view");
  await source.emit(second);
  assert.deepEqual(router.state, source.state);
  assert.equal(source.reads, reads);
  await source.emit(first);
  await source.emit(second);
  assert.deepEqual(router.state, source.state, "Repeated commits cannot roll the view back");
  assert.equal(source.reads, reads);
});

test("UI consumes snapshot payloads and resynchronizes gaps without losing local drafts", async (t) => {
  const source = new CountedSource();
  let now = 0;
  const router = new ScreenRouter(source, { now: () => now });
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  router.setDraft("Keep my unsent instructions");
  const selected = router.selected;
  assert(selected);
  await source.emit(
    source.commit({ kind: "assignment_state", ref: selected, execution: { phase: "preparing" } }),
  );
  now = 100;
  assert.equal(router.observedElapsed(selected), 100);
  source.commit({ kind: "capacity_changed", maxConcurrent: 1 });
  const afterGap = source.commit({ kind: "capacity_changed", maxConcurrent: 2 });
  const reads = source.reads;
  await source.emit(afterGap);
  assert.equal(source.reads, reads + 1);
  assert.deepEqual(router.state, source.state);
  assert.deepEqual(router.selected, selected);
  assert.equal(router.draft, "Keep my unsent instructions");
  assert.equal(router.observedElapsed(selected), undefined, "A gap cannot supply elapsed evidence");
  const reset = source.snapshot();
  const beforeReset = source.reads;
  await source.emit(reset);
  assert.equal(source.reads, beforeReset, "A reset already carries its complete state");
  assert.deepEqual(router.state, source.state);
});

test("UI resynchronizes a new owner and keeps activity separate from committed state", async (t) => {
  const source = new CountedSource();
  const router = new ScreenRouter(source, { mode: "observe" });
  t.after(() => router.dispose());
  await router.start();
  const selected = router.selected;
  assert(selected);
  await source.activity(1, 1, "old owner");
  source.epoch = "epoch-two";
  const event = source.commit({ kind: "capacity_changed", maxConcurrent: 2 });
  const reads = source.reads;
  await source.emit(event);
  assert.equal(source.reads, reads + 1);
  assert.deepEqual(router.state, source.state);
  assert.equal(router.activity.size, 0);
  const state = router.state;
  await source.activity(1, 1, "new owner");
  assert.equal(router.activity.get(assignmentKey(selected)), "new owner");
  assert.equal(router.state, state);
  assert.equal(source.reads, reads + 1);
});

test("UI ignores stale snapshots and clears elapsed evidence across snapshot resets", async (t) => {
  const source = new CountedSource();
  let now = 0;
  const router = new ScreenRouter(source, { now: () => now });
  t.after(() => router.dispose());
  await router.start();
  const stale = source.snapshot();
  const selected = router.selected;
  assert(selected);
  await source.emit(
    source.commit({ kind: "assignment_state", ref: selected, execution: { phase: "preparing" } }),
  );
  now = 100;
  await source.emit(stale);
  assert.equal(router.state.revision, 1);
  assert.equal(router.observedElapsed(selected), 100);
  await source.emit(source.snapshot());
  assert.equal(router.observedElapsed(selected), 100, "An unchanged snapshot retains timing");
  source.commit({ kind: "capacity_changed", maxConcurrent: 2 });
  const reset = source.snapshot();
  const reads = source.reads;
  await source.emit(reset);
  assert.deepEqual(router.state, source.state);
  assert.equal(source.reads, reads);
  assert.equal(router.observedElapsed(selected), undefined);
});

test("UI replaces coalesced activity snapshots and ignores their replay", async (t) => {
  const source = new CountedSource();
  const router = new ScreenRouter(source, { mode: "observe" });
  t.after(() => router.dispose());
  await router.start();
  const ref = router.selected;
  assert(ref);
  await source.activity(1, 1, "older text");
  const event: RuntimeEvent = {
    schemaVersion: 1,
    kind: "activity",
    source: "stream-1",
    ordinal: 10,
    ownerEpoch: source.epoch,
    revision: source.state.revision,
    ref,
    text: "current tail",
    snapshot: true,
  };
  await source.emit(event);
  await source.emit(event);
  assert.equal(router.activity.get(assignmentKey(ref)), "current tail");
  await source.activity(1, 11, " plus delta");
  assert.equal(router.activity.get(assignmentKey(ref)), "current tail plus delta");
});

test("an activity source keeps its ordinal when the assignment changes", async (t) => {
  const source = new CountedSource();
  const router = new ScreenRouter(source, { mode: "observe" });
  t.after(() => router.dispose());
  await router.start();
  const ref = { run: source.run, worker: "worker-1", assignment: 1 };
  const emit = (ordinal: number, text: string) =>
    source.emit({
      schemaVersion: 1,
      kind: "activity",
      source: "shared-stream",
      ordinal,
      ownerEpoch: source.epoch,
      revision: source.state.revision,
      ref,
      text,
    });
  const first = assignmentKey(ref);
  await emit(1, "first");
  ref.worker = "worker-2";
  const second = assignmentKey(ref);
  await emit(1, "replayed");
  await emit(2, "second");
  await emit(3, " worker");
  ref.assignment++;
  await emit(4, "next");
  assert.equal(router.activity.get(first), "first");
  assert.equal(router.activity.get(second), "second worker");
  assert.equal(router.activity.get(assignmentKey(ref)), "next");
  const large = "x".repeat(65536) + "🍭" + "z".repeat(4095);
  await emit(5, large);
  assert.equal(router.activity.get(assignmentKey(ref)), large.slice(-4096));
});

function runningSource(workers = 2) {
  const source = new CountedSource(uiState(workers));
  for (const { ref } of Object.values(source.state.assignments)) {
    const id = ref.worker;
    const ownerEpoch = source.epoch;
    source.state.assignments[assignmentKey(ref)] = {
      ...source.state.assignments[assignmentKey(ref)],
      execution: { phase: "running" },
    };
    source.state.attempts[id] = {
      attempt: { id, ref, ordinal: 1, backend: "in-process", ownerEpoch },
      identity: { id, kind: "in-process", ownerEpoch },
      enrollmentEvidence: [],
      responses: {},
      usageObservations: [],
    };
  }
  return source;
}

test("Attention follows each new sender, batched answers and cancellation on a live cursor", async (t) => {
  const source = runningSource(3);
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  router.setFilter("attention");
  const refs = Object.values(source.state.assignments).map(({ ref }) => ref);
  const caller = {
    kind: "coordinator" as const,
    id: "coordinator",
    run: source.run,
    grants: source.state.workers["worker-1"].grants,
  };
  const paint = createPaint("terminal-default");
  function expectAttention(...workers: number[]) {
    const rows = renderScreen(router, { width: 160, height: 30, paint });
    assert.match(
      stripTerminalSequences(rows[1]),
      new RegExp("Attention " + workers.length + "\\b"),
    );
    assert.deepEqual(
      router.fleetAssignments().map(({ ref }) => ref),
      workers.map((i) => refs[i - 1]),
    );
  }
  const send = (worker: number, id: string, decision?: "wait" | "continue") =>
    source.emit(
      source.commit({
        kind: "message_sent",
        message: {
          from: refs[worker - 1],
          id,
          decision,
          requestDigest: "a".repeat(64),
          to: "coordinator",
          revision: source.state.revision + 1,
          text: "Check " + id,
        },
      }),
    );

  expectAttention();
  await send(3, "note");
  await send(2, "later", "continue");
  expectAttention(2);
  await send(1, "10", "continue");
  await send(1, "2", "wait");
  expectAttention(1, 2);
  const held = router.state;
  await send(3, "確認", "wait");
  expectAttention(1, 2, 3);
  const answers = ["10", "2"].map((decisionId) => ({ decisionId, text: "yes" }));
  await source.emit(
    source.commit(
      prepareCommand(
        source.state,
        { requestId: "answer", command: { kind: "answer_decisions", answers } },
        caller,
      ),
    ),
  );
  expectAttention(2, 3);
  // Cancel twice without retaining a new view between commands. The
  // cursor can reuse its cancellation table across both revisions.
  await source.emit(
    source.commit(
      prepareControl(
        source.state,
        {
          requestId: "stop-answered",
          command: { kind: "cancel", scope: "worker", worker: "worker-1", descendants: true },
        },
        caller,
      ),
    ),
  );
  expectAttention(2, 3);
  await source.emit(
    source.commit(
      prepareControl(
        source.state,
        {
          requestId: "stop",
          command: { kind: "cancel", scope: "worker", worker: "worker-2", descendants: true },
        },
        caller,
      ),
    ),
  );
  expectAttention(3);
  assert.deepEqual(
    assignmentDecisions(held, refs[0])?.open.map(({ id }) => id),
    ["2", "10"],
  );
  assert.deepEqual(
    assignmentDecisions(router.viewState, refs[0])?.closed.map(({ id }) => id),
    ["2", "10"],
  );
  source.epoch = "another-owner";
  await source.emit(source.snapshot());
  expectAttention(3);
});

test("private response batches fork tables only across retained viewer revisions", async (t) => {
  const source = runningSource();
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  const initial = router.state;
  for (const size of [8, 16]) {
    const tables = new Set<unknown>();
    const previous = router.state;
    const original = structuredClone(previous);
    for (let i = 0; i < size; i++) {
      const responseId = size + "/" + i;
      for (const status of ["started", "completed"] as const) {
        await source.emit(
          source.commit({ kind: "response_observed", attemptId: "worker-2", responseId, status }),
        );
        tables.add(router.viewState.attempts);
        tables.add(router.viewState.attempts["worker-2"].responses);
        assert.deepEqual(router.viewState, source.state);
      }
    }
    assert.equal(tables.size, 2);
    assert.deepEqual(previous, original);
    assert.notEqual(router.state.attempts, previous.attempts);
    assert.equal(router.state.workers, previous.workers);
  }
  assert.deepEqual(initial.attempts["worker-2"].responses, {});
  const retained = router.state;
  source.epoch = "new-owner";
  await source.emit(source.snapshot());
  await source.emit(
    source.commit({
      kind: "response_observed",
      attemptId: "worker-2",
      responseId: "later",
      status: "started",
    }),
  );
  assert.deepEqual(router.state, source.state);
  assert(!Object.hasOwn(retained.attempts["worker-2"].responses, "later"));
});

test("Fleet follows the first queued row between frames and keeps a visible ancestor", async (t) => {
  const source = new CountedSource(uiState(132));
  const rows = Object.values(source.state.assignments);
  const router = new ScreenRouter(source, { ui: { motion: "off" } });
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  router.setFilter("queued");
  const nodes = t.mock.method(router, "fleetNodes");
  const prepare = (index: number) =>
    source.emit(
      source.commit({
        kind: "assignment_state",
        ref: rows[index].ref,
        execution: { phase: "preparing" },
      }),
    );
  for (let i = 0; i < rows.length; i++) {
    assert.deepEqual(router.selected, rows[i].ref);
    await prepare(i);
  }
  assert.equal(router.selected, undefined);
  assert.equal(nodes.mock.callCount(), 0);
  assert.deepEqual(router.fleetAssignments(), []);
  router.setFilter("unfinished");
  assert.deepEqual(router.selected, rows[0].ref);

  source.epoch = "replacement";
  source.state = uiState(3);
  source.state.workers[rows[2].ref.worker].parentAssignment = rows[1].ref;
  await source.emit(source.snapshot());
  router.setFilter("queued");
  router.navigate("fleet", rows[1].ref);
  await prepare(1);
  assert.deepEqual(router.selected, rows[1].ref);
  assert.deepEqual(
    router.fleetAssignments().map((row) => row.ref),
    rows.slice(0, 3).map((row) => row.ref),
  );
});

test("Fleet keeps a direct search hit between frames and reselects after filtering or collapse", async (t) => {
  const state = uiState(35);
  const rows = Object.values(state.assignments);
  const [parent, child, other] = rows;
  const last = rows[34];
  for (const row of [child, last]) row.task = "Look for 雪";
  const source = new CountedSource(state);
  const router = new ScreenRouter(source, { ui: { motion: "off" } });
  t.after(() => router.dispose());
  await router.start();
  router.search = "FIXTURE look for 雪";
  router.navigate("fleet", child.ref);
  router.setFilter("queued");
  const nodes = t.mock.method(router, "fleetNodes");
  const prepare = (ref: typeof child.ref) =>
    source.emit(
      source.commit({
        kind: "assignment_state",
        ref,
        execution: { phase: "preparing" },
      }),
    );
  await prepare(other.ref);
  await prepare(rows[3].ref);
  assert.deepEqual(router.selected, child.ref);
  assert.equal(nodes.mock.callCount(), 0, "a matching root needs no new tree between draws");
  assert.deepEqual(
    router.fleetAssignments().map((row) => row.ref),
    [child.ref, last.ref],
  );

  // A reconnect can put the same selected row under a collapsed parent.
  router.collapsed.add(assignmentKey(parent.ref));
  source.epoch = "changed";
  source.state = structuredClone(source.state);
  source.state.workers[child.ref.worker].parentAssignment = parent.ref;
  await source.emit(source.snapshot());
  assert.deepEqual(router.selected, last.ref);
  assert.deepEqual(
    router.fleetAssignments().map((row) => row.ref),
    [parent.ref, last.ref],
  );
  await prepare(last.ref);
  assert.deepEqual(router.selected, parent.ref);
  assert.deepEqual(
    router.fleetAssignments().map((row) => row.ref),
    [parent.ref],
  );
  router.collapsed.clear();
  router.setFilter("working");
  assert.deepEqual(router.selected, last.ref);
  router.search = "";
  router.setFilter("unfinished");
  const visible = router.fleetNodes();
  for (const [i, node] of visible.entries())
    assert.equal(router.fleetIndex(node.assignment.ref, visible), i);
});

test("Attention notices a new dependent outside the current search", async (t) => {
  const state = uiState(2);
  const [first] = Object.values(state.assignments);
  first.task = "Find me";
  first.execution = { phase: "ended", reason: "failed", cleanup: "confirmed" };
  const newer = { ...first.ref, assignment: 2 };
  state.assignments[assignmentKey(newer)] = {
    ...first,
    ref: newer,
    task: "Already finished",
    sequence: state.nextSequence++,
    after: [first.ref],
    execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
  };
  state.latest[first.ref.worker] = 2;
  const source = new CountedSource(state);
  const router = new ScreenRouter(source, { ui: { motion: "off" } });
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  router.search = "find ME";
  router.setFilter("attention");
  const caller = {
    kind: "coordinator" as const,
    id: "coordinator",
    run: source.run,
    grants: state.workers["worker-2"].grants,
  };
  const follow = (id: string, dependency: boolean) =>
    source.emit(
      source.commit(
        prepareCommand(
          source.state,
          {
            requestId: id,
            command: {
              kind: "follow_up",
              worker: "worker-2",
              text: "An unrelated search term",
              messageId: id,
              after: dependency ? [first.ref] : [],
            },
          },
          caller,
        ),
      ),
    );
  const paint = createPaint("terminal-default");
  function expectAttention(...expected: (typeof first.ref)[]) {
    const frame = renderScreen(router, { width: 160, height: 30, paint });
    assert.match(
      stripTerminalSequences(frame[1]),
      new RegExp("Attention " + expected.length + "\\b"),
    );
    assert.deepEqual(
      router.fleetAssignments().map((row) => row.ref),
      expected,
    );
    assert.deepEqual(router.selected, expected[0]);
  }
  expectAttention();
  await follow("other", false);
  expectAttention();
  await follow("waiting", true);
  expectAttention(first.ref);
  await follow("last", false);
  expectAttention(first.ref);
});

test("Fleet search sees new matches without mutating earlier results or reusing stale rows", async (t) => {
  const source = new CountedSource(uiState(36));
  const router = new ScreenRouter(source, { ui: { motion: "off" } });
  t.after(() => router.dispose());
  await router.start();
  const worker = "worker-1";
  const caller = {
    kind: "coordinator" as const,
    id: "coordinator",
    run: source.run,
    grants: source.state.workers[worker].grants,
  };
  const follow = async (text: string) => {
    const id = "command-" + source.state.revision;
    const request = prepareCommand(
      source.state,
      { requestId: id, command: { kind: "follow_up", worker, text, messageId: id, after: [] } },
      caller,
    );
    await source.emit(source.commit(request));
  };
  router.navigate("fleet");
  router.search = "Fixture TRACe";
  router.setFilter("queued");
  const empty = router.matchingAssignments();
  assert.equal(empty.length, 0);
  await follow("Another worker task");
  assert.equal(router.matchingAssignments(), empty);
  assert.equal(router.selected, undefined);
  await follow("Trace 一");
  const first = router.matchingAssignments();
  assert.deepEqual(
    first.map((row) => row.task),
    ["Trace 一"],
  );
  assert.deepEqual(router.selected, first[0].ref);
  await follow("Next");
  assert.equal(router.matchingAssignments(), first);
  await follow("Trace 二");
  await follow("Trace 三");
  const found = router.matchingAssignments();
  assert.deepEqual(
    found.map((row) => row.task),
    ["Trace 一", "Trace 二", "Trace 三"],
  );
  assert.deepEqual(
    first.map((row) => row.task),
    ["Trace 一"],
  );
  assert.deepEqual(empty, []);
  router.searching = true;
  router.search += " 二";
  const pair = router.matchingAssignments();
  assert.deepEqual(
    pair.map((row) => row.task),
    ["Trace 二"],
  );
  await follow("Trace 二 again");
  router.search = "Fixture TRACe";
  assert.equal(router.matchingAssignments().length, 4);
  router.search = "Inspect";
  assert.equal(router.matchingAssignments().length, 36);
  router.search = "";
  assert.equal(router.matchingAssignments().length, 42);
  router.searching = false;
  router.setFilter("working");
  assert.equal(router.selected, undefined);
  const row = Object.values(source.state.assignments)[3];
  await source.emit(
    source.commit({ kind: "assignment_state", ref: row.ref, execution: { phase: "preparing" } }),
  );
  assert.deepEqual(router.selected, row.ref);
  assert.equal(router.fleetAssignments()[0].execution.phase, "preparing");
  router.search = "Trace";
  router.setFilter("queued");
  const snapshot = structuredClone(source.state);
  snapshot.assignments[assignmentKey(first[0].ref)].task = "No longer visible";
  source.epoch = "replacement";
  source.state = snapshot;
  await source.emit(source.snapshot());
  assert.deepEqual(
    router.matchingAssignments().map((row) => row.task),
    ["Trace 二", "Trace 三", "Trace 二 again"],
  );
  assert.deepEqual(router.selected, found[1].ref);

  router.search = "Reread";
  const miss = router.matchingAssignments();
  assert.deepEqual(miss, []);
  router.search += " tomorrow";
  assert.equal(router.matchingAssignments(), miss);
  await follow("Reread today");
  assert.deepEqual(router.matchingAssignments(), []);
  router.search = "Reread";
  assert.deepEqual(
    router.matchingAssignments().map((item) => item.task),
    ["Reread today"],
  );
  assert.deepEqual(miss, []);
});

test("Fleet keeps a missed search across execution changes and updates matches on backspace", async (t) => {
  const source = new CountedSource(uiState(12));
  const router = new ScreenRouter(source, { ui: { motion: "off" } });
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  router.searching = true;
  router.search = "Worker-1";
  const prefix = router.matchingAssignments();
  assert.equal(prefix.length, 4);
  router.search = "Worker-13";
  const empty = router.matchingAssignments();
  assert.deepEqual(empty, []);
  router.search += "3";
  assert.equal(router.matchingAssignments(), empty);
  router.search += "7";
  assert.equal(router.matchingAssignments(), empty);
  const prepare = async (index: number) => {
    const ref = prefix[index].ref;
    await source.emit(
      source.commit({ kind: "assignment_state", ref, execution: { phase: "preparing" } }),
    );
  };
  await prepare(0);
  assert.equal(router.matchingAssignments(), empty);
  router.search = "Worker-13";
  assert.equal(router.matchingAssignments(), empty);
  router.search = "Worker-1";
  const current = router.matchingAssignments();
  assert.equal(current[0].execution.phase, "preparing");
  assert.equal(prefix[0].execution.phase, "queued");
  router.search = "worker-10";
  const match = router.matchingAssignments();
  assert.equal(match.length, 1);
  await prepare(2);
  assert.equal(router.matchingAssignments(), match);
  await prepare(1);
  assert.equal(router.matchingAssignments()[0].execution.phase, "preparing");
  assert.equal(match[0].execution.phase, "queued");
  router.search = "";
  assert.deepEqual(router.matchingAssignments(), Object.values(source.state.assignments));
});

test("Fleet includes consecutive follow-ups and closes a stop menu with an outdated scope", async (t) => {
  const source = new CountedSource(uiState(1));
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  const worker = "worker-1";
  const grants = source.state.workers[worker].grants;
  for (const text of ["second", "third", "fourth"]) {
    const follow = prepareCommand(
      source.state,
      { requestId: text, command: { kind: "follow_up", worker, text, messageId: text, after: [] } },
      { kind: "coordinator", id: "coordinator", run: source.run, grants },
    );
    router.actions = true;
    await source.emit(source.commit(follow));
    assert.deepEqual(router.fleetAssignments(), Object.values(source.state.assignments));
    assert.deepEqual(router.matchingAssignments(), router.fleetAssignments());
    assert.equal(router.actions, false);
    assert.match(router.notice, /Reopen actions/);
  }
});

test("a visible lifecycle change leaves unrelated finished rows untouched", async (t) => {
  for (const size of [128, 256]) {
    const state = uiState(size + 1);
    const rows = Object.values(state.assignments);
    for (const row of rows.slice(0, size))
      row.execution = { phase: "ended", reason: "completed", cleanup: "confirmed" };
    const source = new CountedSource(state);
    const router = new ScreenRouter(source, { ui: { motion: "off" } });
    t.after(() => router.dispose());
    await router.start();
    let reads = 0;
    for (const row of Object.values(router.state.assignments).slice(0, size)) {
      const execution = row.execution;
      Object.defineProperty(row, "execution", {
        get() {
          reads++;
          return execution;
        },
      });
    }
    const frame = () =>
      stripTerminalSequences(
        renderScreen(router, {
          width: 140,
          height: 30,
          paint: createPaint("terminal-default"),
        }).join("\n"),
      );
    router.navigate("fleet");
    assert(frame().includes("Finished " + size));
    assert(reads > 0);
    reads = 0;
    await source.emit(
      source.commit({
        kind: "assignment_state",
        ref: rows[size].ref,
        execution: { phase: "preparing" },
      }),
    );
    assert(frame().includes("Working 1"));
    assert.equal(reads, 0);
    router.setFilter("attention");
    assert.deepEqual(router.fleetAssignments(), []);
    assert.equal(reads, 0);
  }
});

test("Finished keeps unrelated rows but refreshes a visible parent that is still working", async (t) => {
  const state = uiState(3);
  const [parent, child, other] = Object.values(state.assignments);
  state.workers[child.ref.worker].parentAssignment = parent.ref;
  child.execution = { phase: "ended", reason: "completed", cleanup: "confirmed" };
  const source = new CountedSource(state);
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  router.setFilter("finished");
  const nodes = router.fleetNodes();
  assert.equal(router.fleetIndex(child.ref, nodes), 1);
  assert.deepEqual(
    nodes.map((node) => node.assignment.ref),
    [parent.ref, child.ref],
  );

  for (const row of [other, parent]) {
    await source.emit(
      source.commit({ kind: "assignment_state", ref: row.ref, execution: { phase: "preparing" } }),
    );
    const current = router.fleetNodes();
    if (row === other) assert.equal(current, nodes);
    assert.equal(current[0].assignment.execution.phase, row === parent ? "preparing" : "queued");
    assert.deepEqual(current[1].assignment.ref, child.ref);
  }
});

test("a past failure leaves Attention when its final queued dependent starts", async (t) => {
  const state = uiState(3);
  const [failed, first, second] = Object.values(state.assignments);
  failed.execution = { phase: "ended", reason: "failed", cleanup: "confirmed" };
  const replacement = { ...failed.ref, assignment: 2 };
  state.latest[replacement.worker] = 2;
  state.assignments[assignmentKey(replacement)] = {
    ...failed,
    ref: replacement,
    sequence: state.nextSequence++,
    execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
  };
  first.after = [failed.ref];
  second.after = [failed.ref];
  const source = new CountedSource(state);
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  const frame = () =>
    stripTerminalSequences(
      renderScreen(router, { width: 140, height: 30, paint: createPaint("terminal-default") }).join(
        "\n",
      ),
    );
  assert.match(frame(), /Attention 1/);
  for (const row of [first, second]) {
    await source.emit(
      source.commit({ kind: "assignment_state", ref: row.ref, execution: { phase: "preparing" } }),
    );
    assert(frame().includes(row === first ? "Attention 1" : "Attention 0"));
  }
  router.setFilter("attention");
  assert.deepEqual(router.fleetAssignments(), []);
  await source.emit(source.snapshot());
  assert.match(frame(), /Attention 0/);
});

test("only responses for the visible assignment reload its transcript", async (t) => {
  const source = runningSource();
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  const nodes = router.fleetNodes();
  const response = (attemptId: string, status: "started" | "completed") =>
    source.commit({ kind: "response_observed", attemptId, responseId: "response", status });
  await source.emit(response("worker-2", "started"));
  assert.equal(router.fleetNodes(), nodes);
  router.navigate("conversation", router.selected);
  await tick();
  const page = router.conversation().page;
  assert(page);
  router.setDraft("Keep this");
  const calls = source.calls.length;
  const other = response("worker-2", "completed");
  await source.emit(other);
  await source.emit(other);
  await tick();
  assert.equal(source.calls.length, calls);
  assert.equal(router.conversation().page, page);
  await source.emit(response("worker-1", "started"));
  await tick();
  await source.emit(response("worker-1", "completed"));
  await tick();
  assert.equal(source.calls.length, calls + 2);
  assert.equal(router.draft, "Keep this");
  assert.deepEqual(router.state, source.state);
});

test("background activity repaints the selected transcript only when its excerpt is evicted", async (t) => {
  const source = runningSource(65);
  const router = new ScreenRouter(source, { mode: "observe" });
  t.after(() => router.dispose());
  await router.start();
  router.navigate("conversation");
  await tick();
  const selected = router.selected;
  assert(selected);
  const key = assignmentKey(selected);
  await source.activity(1, 1, "Visible");
  let paints = 0;
  router.onChange(() => paints++);
  for (let worker = 2; worker <= 64; worker++) await source.activity(worker, 1, "Other");
  assert.equal(paints, 0);
  assert.equal(router.activity.get(key), "Visible");
  await source.activity(65, 1, "Another");
  assert.equal(paints, 1);
  assert(!router.activity.has(key));
  await source.activity(1, 2, "Fresh");
  assert.equal(paints, 2);
  assert.equal(router.activity.get(key), "Fresh");
  router.navigate("main");
  const before = paints;
  await source.activity(2, 2, "Widget");
  assert(paints > before);
});

test("a live turn appears beside Preparing without advancing the recorded phase", async (t) => {
  const source = runningSource(1);
  const [assignment] = Object.values(source.state.assignments);
  const { ref } = assignment;
  assignment.execution = { phase: "preparing" };
  const router = new ScreenRouter(source, { mode: "observe" });
  t.after(() => router.dispose());
  await router.start();
  const frame = () =>
    stripTerminalSequences(
      renderScreen(router, { width: 140, height: 30, paint: createPaint("terminal-default") }).join(
        "\n",
      ),
    );
  assert.doesNotMatch(frame(), /Model turn/);
  const revision = router.viewState.revision;
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock++);
  await source.emit({
    schemaVersion: 1,
    kind: "progress",
    ordinal: 1,
    ownerEpoch: source.epoch,
    revision,
    ref,
    current: { action: { kind: "model", turn: 1 }, startedAt: Date.now(), count: 1 },
  });
  assert.match(frame(), /preparing.*Model turn 1/is);
  let paints = 0;
  router.onChange(() => paints++);
  await source.activity(1, 1, "Hidden excerpt");
  assert.equal(paints, 0);
  router.navigate("fleet", ref);
  const fleet = frame();
  assert.match(fleet, /Preparing +Model turn 1/);
  assert.equal(fleet.match(/Model turn 1/g)?.length, 2);
  assert.equal(fleet.match(/Model turn 1 · \d+ms/g)?.length, 1);
  assert.equal(router.viewState.revision, revision);
  assert.equal(router.viewState.assignments[assignmentKey(ref)].execution.phase, "preparing");
  for (const phase of ["running", "finalizing"] as const) {
    await source.emit(source.commit({ kind: "assignment_state", ref, execution: { phase } }));
    if (phase === "running") {
      const running = frame();
      assert.match(running, /Running +Model turn 1/);
      const times = running.match(/Model turn 1 · \d+ms/g);
      assert(times && times.length === 2);
      assert.equal(times[0], times[1]);
    } else assert.doesNotMatch(frame(), /Model turn 1/);
  }
});

test("the widget reveals the latest excerpt when a visible tool finishes", async (t) => {
  const source = runningSource(8);
  const router = new ScreenRouter(source, { mode: "observe", now: () => 1000 });
  t.after(() => router.dispose());
  await router.start();
  const frame = () =>
    renderScreen(router, {
      width: 120,
      height: 20,
      paint: createPaint("terminal-default"),
    }).join("\n");
  const ref = router.selected;
  assert(ref);
  const event = {
    schemaVersion: 1,
    kind: "progress",
    ownerEpoch: source.epoch,
    revision: source.state.revision,
    ref,
  } as const;
  await source.emit({
    ...event,
    ordinal: 1,
    current: { action: { kind: "tool", name: "inspect" }, startedAt: 1000, count: 1 },
  });
  assert.match(frame(), /inspect/);
  let paints = 0;
  router.onChange(() => paints++);
  await source.activity(1, 1, "Behind");
  await source.activity(1, 2, " the tool");
  await source.activity(8, 1, "Off screen");
  assert.equal(paints, 0);
  assert.doesNotMatch(frame(), /Behind|Off screen/);
  await source.emit({ ...event, ordinal: 2 });
  assert.equal(paints, 1);
  assert.match(frame(), /Behind the tool/);
});

test("Fleet retains off-screen progress and repaints the selected inspector and visible rows", async (t) => {
  const source = runningSource(64);
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  const frame = () =>
    renderScreen(router, {
      width: 120,
      height: 14,
      paint: createPaint("terminal-default"),
    }).join("\n");
  frame();
  let paints = 0;
  router.onChange(() => paints++);
  const progress = (worker: number, ordinal: number) =>
    source.emit({
      schemaVersion: 1,
      kind: "progress",
      ownerEpoch: source.epoch,
      revision: source.state.revision,
      ref: { run: source.run, worker: "worker-" + worker, assignment: 1 },
      ordinal,
      current: { action: { kind: "tool", name: "inspect-" + worker }, startedAt: 1000, count: 1 },
    });
  await progress(64, 1);
  assert.equal(paints, 0);
  await progress(2, 1);
  assert.equal(paints, 1);
  assert.match(frame(), /inspect-2/);
  router.scroll(60);
  assert.match(frame(), /inspect-64/);
  const before = paints;
  await progress(1, 1);
  assert.equal(paints, before + 1);
  assert.match(frame(), /inspect-1/);
  await progress(64, 0);
  assert.equal(paints, before + 1);
});

test("successive cleanup confirmations move interrupted workers out of the active view", async (t) => {
  const source = runningSource(3);
  const [first, second, active] = Object.values(source.state.assignments);
  for (const row of [first, second]) {
    row.execution = { phase: "ended", reason: "interrupted", cleanup: "unconfirmed" };
    source.state.attempts[row.ref.worker].cleanup = {
      status: "unconfirmed",
      ownerEpoch: source.epoch,
      identities: [row.ref.worker],
      evidence: [],
      reasons: ["Supervisor did not reply"],
    };
  }
  const router = new ScreenRouter(source, { ui: { motion: "off" } });
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", active.ref);
  router.setFilter("unfinished");
  const retained = router.state;
  const visible = () => router.fleetAssignments().map((row) => row.ref);
  const stop = (attemptId: string) =>
    source.emit(
      source.commit({
        kind: "cleanup_observed",
        attemptId,
        receipt: {
          status: "stopped",
          ownerEpoch: source.epoch,
          identities: [attemptId],
          evidence: [{ digest: "a".repeat(64), size: 4 }],
        },
      }),
    );
  let paints = 0;
  router.onChange(() => paints++);
  assert.deepEqual(visible(), [first.ref, second.ref, active.ref]);
  assert.equal(router.finishedAttentionCount, 0);
  await stop(first.ref.worker);
  assert.deepEqual(visible(), [second.ref, active.ref]);
  assert.equal(router.finishedAttentionCount, 1);
  const afterFirst = paints;
  assert(afterFirst > 0);
  await stop(second.ref.worker);
  assert(paints > afterFirst);
  assert.deepEqual(visible(), [active.ref]);
  assert.equal(router.finishedAttentionCount, 2);
  const afterSecond = paints;
  await stop(active.ref.worker);
  assert.equal(paints, afterSecond);
  assert.deepEqual(router.state, source.state);
  for (const row of [first, second])
    assert.deepEqual(retained.assignments[assignmentKey(row.ref)].execution, row.execution);
});

test("committed events advance every revision without repainting hidden attempt details", async (t) => {
  const source = runningSource();
  const router = new ScreenRouter(source, { now: () => 1000 });
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  const frame = () =>
    renderScreen(router, {
      width: 160,
      height: 55,
      paint: createPaint("terminal-default"),
    });
  const first = frame();
  const selected = router.selected;
  assert(selected);
  let paints = 0;
  router.onChange(() => paints++);
  const context = { tokens: 12, percent: 12, window: 100, source: "reported", timestamp: 100 };
  const usage = { input: 12, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0 };
  const emit = (transition: Transition) => source.emit(source.commit(transition));
  await emit({ kind: "effect_intent", effect: { id: "steer", ref: selected, kind: "steer" } });
  await emit({ kind: "effect_observed", effectId: "steer", status: "completed" });
  await emit({
    kind: "response_observed",
    attemptId: "worker-2",
    responseId: "r",
    status: "started",
  });
  await emit({
    kind: "usage_observed",
    attemptId: "worker-1",
    observation: { attempt: "worker-1", source: "provider", usage },
  });
  await emit({ kind: "context_observed", attemptId: "worker-1", context });
  assert.equal(paints, 0);
  assert.deepEqual(frame(), first);
  assert.deepEqual(router.state, source.state);
  router.details = true;
  assert.match(frame().join("\n"), /12 input/);
  await emit({
    kind: "response_observed",
    attemptId: "worker-2",
    responseId: "r",
    status: "completed",
  });
  await emit({ kind: "context_observed", attemptId: "worker-2", context });
  assert.equal(paints, 0);
  await emit({
    kind: "context_observed",
    attemptId: "worker-1",
    context: { ...context, tokens: 22 },
  });
  assert.equal(paints, 1);
  assert.match(frame().join("\n"), /22 \/ 100/);
  assert.deepEqual(router.state, source.state);
});

test("a queued effect changes the displayed readiness immediately", async (t) => {
  const source = new CountedSource();
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  const ref = router.selected;
  assert(ref);
  const frames: string[] = [];
  router.onChange(() =>
    frames.push(
      renderScreen(router, {
        width: 160,
        height: 40,
        paint: createPaint("terminal-default"),
      }).join("\n"),
    ),
  );
  await source.emit(
    source.commit({ kind: "effect_intent", effect: { id: "prepare", ref, kind: "prepare" } }),
  );
  await source.emit(
    source.commit({ kind: "effect_observed", effectId: "prepare", status: "completed" }),
  );
  assert.match(frames[0], /Waiting for execution recovery/);
  assert.match(frames[1], /Ready to start/);
});

test("following checks the first page after gaps and only reuses a complete matching artifact", async (t) => {
  const source = new CountedSource();
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  const ref = router.selected;
  assert(ref);
  let digest = "a".repeat(64);
  let requests = 0;
  let damaged = false;
  source.respond = async (call) => {
    requests++;
    if (damaged)
      return { status: "error", error: { code: "context_unavailable", message: "Corrupt chunk" } };
    const request = surfaceCallSchema.parse(call);
    assert(request.method === "query");
    const query = runtimeQuerySchema.parse(request.input);
    assert(query.kind === "conversation");
    const first = !query.cursor;
    return {
      status: "ok",
      response: {
        method: "query",
        result: {
          kind: "conversation",
          ref,
          source: "checkpoint",
          artifact: { digest, size: 100 },
          entries: [{ id: first ? "one" : "two", digest }],
          complete: !first,
          ...(first ? { cursor: "after-one" } : {}),
        },
      },
    };
  };
  router.navigate("conversation", ref);
  await tick();
  const previous = router.conversation().page;
  assert.equal(previous?.entries.length, 2);
  source.commit({ kind: "capacity_changed", maxConcurrent: 2 });
  await source.emit(source.commit({ kind: "capacity_changed", maxConcurrent: 3 }));
  await tick();
  assert.equal(requests, 3);
  assert.equal(router.conversation().page, previous);
  damaged = true;
  await router.loadConversation();
  assert.equal(router.conversation().error, "Corrupt chunk");
  damaged = false;
  digest = "b".repeat(64);
  await router.loadConversation();
  assert.equal(router.conversation().error, undefined);
  assert.equal(requests, 6);
  assert.deepEqual(router.conversation().page?.entries, [
    { id: "one", digest },
    { id: "two", digest },
  ]);
});
