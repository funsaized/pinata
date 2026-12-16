import assert from "node:assert/strict";
import test from "node:test";
import { TuiAltScreen, stripTerminalSequences } from "@earendil-works/pi-tui";
import { assignmentKey, type AssignmentRef } from "../../engine/contracts/index.ts";
import { createPaint } from "../../engine/ui/palette.ts";
import { fleetWidget, renderScreen } from "../../engine/ui/render.ts";
import { ScreenRouter } from "../../engine/ui/router.ts";
import { PinataScreen } from "../../engine/ui/screen.ts";
import { MemoryTerminal, tick, UiSource, uiState } from "./rewrite-ui-fixture.ts";

const ref = (worker = 1, assignment = 1): AssignmentRef => ({
  run: "ui-run",
  worker: `worker-${worker}`,
  assignment,
});
const paint = createPaint("terminal-default");
const fleet = (router: ScreenRouter) =>
  stripTerminalSequences(renderScreen(router, { width: 140, height: 30, paint }).join("\n"));
const widget = (source: UiSource) =>
  fleetWidget(source.state, { width: 140, paint }).map(stripTerminalSequences).join("\n");

test("settled runs open on Finished for every outcome and preserve a deliberate filter", async (t) => {
  for (const reason of ["completed", "failed", "cancelled", "interrupted"] as const) {
    for (const saved of [false, true]) {
      const source = new UiSource(uiState(1));
      source.state.assignments[assignmentKey(ref())].execution = {
        phase: "ended",
        reason,
        cleanup: "confirmed",
      };
      source.capabilities.live = !saved;
      source.capabilities.control = !saved;
      const router = new ScreenRouter(source);
      await router.start();
      const tui = new TuiAltScreen(new MemoryTerminal());
      tui.requestRender = () => {};
      const screen = new PinataScreen({ tui, router, main() {} });
      t.after(() => {
        screen.dispose();
        router.dispose();
      });
      router.navigate("fleet", ref());
      assert.equal(widget(source), "", `${reason} must not keep the compact widget alive`);
      assert.equal(router.filter, "finished");
      assert.deepEqual(router.selected, ref());
      screen.handleInput("h");
      router.navigate("main");
      router.navigate("fleet");
      assert.equal(router.filter, "unfinished");
      assert.deepEqual(router.fleetAssignments(), []);
      assert.equal(router.selected, undefined);
      assert.match(fleet(router), /No unfinished work/);
      assert.match(fleet(router), /h show finished/);
      assert.doesNotMatch(fleet(router), /Selected: worker-1|needs? attention|Enter open/);
      screen.handleInput("\r");
      assert.equal(router.screen, "fleet", "an empty fleet cannot open a hidden assignment");
      screen.handleInput("h");
      assert.equal(router.filter, "finished");
      assert.equal(router.fleetAssignments().length, 1);
      assert.match(fleet(router), /worker-1\/1/);
      assert.match(fleet(router), /\[Finished 1\]/);
      screen.handleInput("h");
      assert.equal(router.selected, undefined);
      assert.deepEqual(router.fleetAssignments(), []);
      assert.equal(
        Object.keys(source.state.assignments).length,
        1,
        "visibility never deletes evidence",
      );
      assert.equal(source.calls.length, 0, "view toggles do not control the runtime");
    }
  }
});

test("settlement removes the selected row while cleanup uncertainty remains visible", async (t) => {
  const source = new UiSource(uiState(2));
  for (const assignment of Object.values(source.state.assignments))
    assignment.execution = { phase: "running" };
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", ref());
  source.state.assignments[assignmentKey(ref())].execution = {
    phase: "ended",
    reason: "failed",
    cleanup: "unconfirmed",
  };
  await source.emit(source.snapshot());
  assert.equal(router.selected?.worker, "worker-1");
  assert.match(widget(source), /worker-1\/1/);
  assert.match(fleet(router), /Failed !/);
  source.state.assignments[assignmentKey(ref())].execution = {
    phase: "ended",
    reason: "failed",
    cleanup: "confirmed",
  };
  await source.emit(source.snapshot());
  assert.equal(router.selected?.worker, "worker-2");
  assert.doesNotMatch(widget(source), /worker-1\/1|needs? attention/);
  assert.doesNotMatch(fleet(router), /worker-1\/1|needs? attention/);
  source.state.assignments[assignmentKey(ref(2))].execution = {
    phase: "ended",
    reason: "completed",
    cleanup: "confirmed",
  };
  await source.emit(source.snapshot());
  assert.equal(router.selected, undefined);
  assert.equal(widget(source), "");
  assert.deepEqual(router.fleetAssignments(), []);
});

test("an older uncertain cleanup keeps the fleet visible until it is confirmed", async (t) => {
  const source = new UiSource(uiState(1));
  const first = source.state.assignments[assignmentKey(ref())];
  first.execution = { phase: "ended", reason: "failed", cleanup: "unconfirmed" };
  source.state.assignments[assignmentKey(ref(1, 2))] = {
    ...first,
    ref: ref(1, 2),
    sequence: 2,
    execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
  };
  source.state.latest["worker-1"] = 2;
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  assert.deepEqual(
    router.fleetAssignments().map((row) => row.ref),
    [ref()],
  );
  assert.match(widget(source), /worker-1\/1/);
  assert.match(widget(source), /1 needs attention/);
  first.execution = { phase: "ended", reason: "failed", cleanup: "confirmed" };
  await source.emit(source.snapshot());
  assert.equal(widget(source), "");
  assert.deepEqual(router.fleetAssignments(), []);
});

test("finished parents remain as context for live children and disappear with the last child", async (t) => {
  const source = new UiSource(uiState(2));
  source.state.assignments[assignmentKey(ref())].execution = {
    phase: "ended",
    reason: "completed",
    cleanup: "confirmed",
  };
  source.state.workers["worker-2"].parentAssignment = ref();
  source.state.workers["worker-2"].depth = 1;
  source.state.assignments[assignmentKey(ref(2))].execution = { phase: "running" };
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", ref(2));
  assert.equal(router.fleetAssignments().length, 2);
  assert.match(widget(source), /worker-1\/1/);
  router.navigate("fleet", ref());
  router.collapse(true);
  assert.equal(router.fleetAssignments().length, 1);
  router.collapse(false);
  assert.equal(router.fleetAssignments().length, 2);
  source.state.assignments[assignmentKey(ref(2))].execution = {
    phase: "ended",
    reason: "completed",
    cleanup: "confirmed",
  };
  await source.emit(source.snapshot());
  assert.equal(widget(source), "");
  assert.deepEqual(router.fleetAssignments(), []);
});

test("h and w switch to finished and queued views and restore the previous selection; q only exits", async (t) => {
  const source = new UiSource(uiState(3));
  source.state.assignments[assignmentKey(ref())].execution = {
    phase: "ended",
    reason: "completed",
    cleanup: "confirmed",
  };
  source.state.assignments[assignmentKey(ref(1, 2))] = {
    ...source.state.assignments[assignmentKey(ref())],
    ref: ref(1, 2),
    sequence: 4,
  };
  source.state.latest["worker-1"] = 2;
  source.state.assignments[assignmentKey(ref(2))].execution = { phase: "running" };
  const router = new ScreenRouter(source);
  await router.start();
  router.navigate("fleet", ref(2));
  const tui = new TuiAltScreen(new MemoryTerminal());
  tui.requestRender = () => {};
  let exits = 0;
  const screen = new PinataScreen({
    tui,
    router,
    main() {
      exits++;
    },
  });
  t.after(() => {
    screen.dispose();
    router.dispose();
  });
  assert.deepEqual(
    router.fleetAssignments().map((row) => row.ref),
    [ref(2), ref(3)],
  );
  screen.handleInput("h");
  assert.deepEqual(
    router.fleetAssignments().map((row) => row.ref),
    [ref(), ref(1, 2)],
  );
  router.navigate("fleet", ref());
  screen.handleInput("h");
  assert.equal(router.selected?.worker, "worker-2");
  screen.handleInput("w");
  assert.equal(router.filter, "queued");
  assert.deepEqual(
    router.fleetAssignments().map((row) => row.ref),
    [ref(3)],
  );
  screen.handleInput("Q");
  assert.equal(router.filter, "queued", "uppercase Q does not change filters");
  assert.equal(exits, 0);
  screen.handleInput("w");
  assert.equal(router.filter, "unfinished");
  screen.handleInput("?");
  assert.match(
    stripTerminalSequences(screen.render(150).join("\n")),
    /w \/ h\s+Toggle Queued \/ Finished/,
  );
  screen.handleInput("?");
  screen.handleInput("q");
  assert.equal(exits, 1);
  assert.equal(router.screen, "main");
  assert.equal(source.calls.length, 0);
});

test("hidden finished workers do not affect active model labels or worker navigation", async (t) => {
  const source = new UiSource(uiState(4));
  for (const [index, worker] of Object.values(source.state.workers).entries()) {
    worker.model = {
      provider: "fixture",
      id: index < 2 ? "old-model" : "current-model",
      thinking: "high",
    };
    source.state.assignments[assignmentKey(ref(index + 1))].execution =
      index < 2
        ? { phase: "ended", reason: "completed", cleanup: "confirmed" }
        : { phase: "running" };
  }
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  assert.equal(router.selected?.worker, "worker-3");
  assert.doesNotMatch(fleet(router), /old-model/);
  assert.equal(fleet(router).match(/current-model/g)?.length, 1);
  router.cycleWorker(1);
  assert.equal(router.selected?.worker, "worker-4");
  router.cycleWorker(1);
  assert.equal(router.selected?.worker, "worker-3");
});

test("moving at the end of the Fleet keeps the off-screen history out of each frame", (t) => {
  for (const size of [128, 256]) {
    const source = new UiSource(uiState(size));
    for (const assignment of Object.values(source.state.assignments))
      assignment.execution = { phase: "ended", reason: "completed", cleanup: "confirmed" };
    const router = new ScreenRouter(source, { ui: { motion: "off" } });
    t.after(() => router.dispose());
    let reads = 0;
    for (const row of Object.values(router.state.assignments).slice(0, size / 2)) {
      const { ref, execution } = row;
      Object.defineProperties(row, {
        ref: {
          get() {
            reads++;
            return ref;
          },
        },
        execution: {
          get() {
            reads++;
            return execution;
          },
        },
      });
    }
    router.navigate("fleet", ref(size));
    assert.match(fleet(router), new RegExp("Finished " + size));
    assert(reads > 0);
    reads = 0;
    for (const direction of [-1, 1]) {
      router.moveFleetSelection(direction);
      const target = direction < 0 ? size - 1 : size;
      assert.deepEqual(router.selected, ref(target));
      assert(fleet(router).includes("worker-" + target + "/1"));
    }
    assert.equal(reads, 0);
  }
});

test("Fleet search narrows after case folding and restores earlier matches on edits", (t) => {
  const source = new UiSource(uiState(4));
  const rows = Object.values(source.state.assignments);
  rows[0].task = "ΟΣ";
  rows[1].task = "ΟΣΑ";
  rows[2].task = "🍭 e\u0301";
  rows[3].task = "🍭 e\u0301 and more";
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  router.navigate("fleet");
  let reads = 0;
  const first = router.state.assignments[assignmentKey(ref())];
  const task = first.task;
  Object.defineProperty(first, "task", {
    get() {
      reads++;
      return task;
    },
  });
  function results(search: string) {
    router.search = search;
    router.refreshView();
    return router.fleetAssignments().map((row) => row.ref);
  }
  assert.deepEqual(results("🍭"), [ref(3), ref(4)]);
  assert(reads > 0);
  reads = 0;
  const nodes = router.fleetNodes();
  assert.deepEqual(results("🍭 e\u0301"), [ref(3), ref(4)]);
  assert.equal(router.fleetNodes(), nodes);
  assert.deepEqual(results("🍭 e\u0301 and"), [ref(4)]);
  assert.equal(reads, 0);
  assert.deepEqual(results("🍭"), [ref(3), ref(4)]);
  assert.deepEqual(results("ΟΣ"), [ref()]);
  assert.deepEqual(results("ΟΣΑ"), [ref(2)]);
  assert.deepEqual(results(""), [ref(), ref(2), ref(3), ref(4)]);
});

test("search preserves the exact ancestor chain, branch order and a collapsed selection", (t) => {
  const state = uiState(6);
  state.workers["worker-3"].parentAssignment = ref(1);
  state.workers["worker-4"].parentAssignment = ref(2);
  for (const index of [5, 6]) state.workers["worker-" + index].parentAssignment = ref(3);
  for (const index of [4, 5, 6]) state.assignments[assignmentKey(ref(index))].task = "needle";
  const router = new ScreenRouter(new UiSource(state));
  t.after(() => router.dispose());
  router.search = "needle";
  router.navigate("fleet", ref(3));
  const order = () => router.fleetNodes().map((node) => node.assignment.ref);
  assert.deepEqual(order(), [ref(1), ref(3), ref(5), ref(6), ref(2), ref(4)]);
  assert.equal(router.fleetNodes(true)[2].prefix, "|     |- ");
  router.collapse(true);
  assert.deepEqual(order(), [ref(1), ref(3), ref(2), ref(4)]);
  assert.deepEqual(router.selected, ref(3));
  router.collapse(false);
  router.moveFleetBranch("right");
  assert.deepEqual(router.selected, ref(5));
  router.moveFleetBranch("left");
  assert.deepEqual(router.selected, ref(3));
  assert(router.selectedBranchCollapsed);
});

test("widget frames and assignment switches ignore unrelated history but retain finished ancestors", async (t) => {
  const state = uiState(130);
  const first = state.assignments[assignmentKey(ref(2))];
  for (const row of Object.values(state.assignments))
    row.execution = { phase: "ended", reason: "completed", cleanup: "confirmed" };
  const current = ref(2, 2);
  state.assignments[assignmentKey(current)] = {
    ...first,
    ref: current,
    after: [first.ref],
    sequence: state.nextSequence++,
    execution: { phase: "running" },
  };
  state.latest[current.worker] = 2;
  state.workers[current.worker].parentAssignment = ref();
  const router = new ScreenRouter(new UiSource(state));
  t.after(() => router.dispose());
  let reads = 0;
  for (const row of Object.values(router.state.assignments).slice(2, 130)) {
    for (const field of ["ref", "execution"] as const) {
      const value = row[field];
      Object.defineProperty(row, field, {
        get() {
          reads++;
          return value;
        },
      });
    }
  }
  const frame = fleetWidget(router.viewState, { width: 120, paint }).join("\n");
  assert.match(frame, /worker-1\/1.*completed.*\n.*worker-2\/2.*running/);
  assert.equal(reads, 0, "compact widget");
  router.navigate("conversation", current);
  for (const direction of [1, -1]) {
    router.cycleAssignment(direction);
    assert.deepEqual(router.selected, ref(2));
    router.cycleAssignment(direction);
    assert.deepEqual(router.selected, current);
    await tick();
  }
  assert.equal(reads, 0, "adjacent assignment and wraparound");
});

test("Fleet switches to the last visible assignment in worker order and refreshes it on a snapshot", async (t) => {
  const source = new UiSource(uiState(3));
  const state = source.state;
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", ref(3));
  router.cycleWorker(1);
  assert.deepEqual(router.selected, ref());
  const next = ref(1, 2);
  state.latest[next.worker] = 2;
  state.assignments[assignmentKey(next)] = {
    ...state.assignments[assignmentKey(ref())],
    ref: next,
    after: [ref()],
    sequence: state.nextSequence++,
    task: "later",
  };
  await source.emit(source.snapshot());
  router.cycleWorker(-1);
  assert.deepEqual(router.selected, ref(3));
  router.cycleWorker(1);
  assert.deepEqual(router.selected, next);
  router.search = "Inspect";
  router.cycleWorker(-1);
  router.cycleWorker(1);
  assert.deepEqual(router.selected, ref());
  router.cycleAssignment(-1);
  assert.equal(router.screen, "conversation");
  assert.deepEqual(router.selected, next);
});

test("editing Fleet search reuses the same visible tree, one previous query and the unfiltered view", async (t) => {
  const state = uiState(5);
  for (const [index, row] of Object.values(state.assignments).entries()) {
    if (index === 4) continue;
    row.execution = { phase: "ended", reason: "completed", cleanup: "confirmed" };
    row.task = "module " + (index < 2 ? "parser" : "server");
  }
  const source = new UiSource(state);
  const router = new ScreenRouter(source);
  await router.start();
  const tui = new TuiAltScreen(new MemoryTerminal());
  tui.requestRender = () => {};
  const screen = new PinataScreen({ router, tui, main() {} });
  t.after(() => {
    screen.dispose();
    router.dispose();
  });
  router.navigate("fleet");
  router.setFilter("finished");
  const all = router.fleetNodes();
  screen.handleInput("/");
  screen.handleInput("module");
  assert.equal(router.fleetNodes(), all, "only an unfinished row was excluded");
  assert.equal(router.matchingAssignments().length, 4);
  screen.handleInput(" p");
  const pair = router.matchingAssignments();
  assert.equal(pair.length, 2);
  screen.handleInput("x");
  assert.equal(router.matchingAssignments().length, 0);
  screen.handleInput("\x7f");
  assert.equal(router.matchingAssignments(), pair);
  screen.handleInput("\x1b");
  assert.equal(router.fleetNodes(), all);

  screen.handleInput("/");
  screen.handleInput("server");
  state.assignments[assignmentKey(ref(5))].execution = {
    phase: "ended",
    reason: "completed",
    cleanup: "confirmed",
  };
  state.revision++;
  await source.emit(source.snapshot());
  screen.handleInput("\x1b");
  assert.deepEqual(
    router.fleetAssignments().map((row) => row.ref),
    [ref(), ref(2), ref(3), ref(4), ref(5)],
  );
});

test("Fleet search matches folded text across worker, agent and Unicode task boundaries", (t) => {
  const state = uiState(4);
  const tasks = ["ΣΟΣ review", "İstanbul", "test É 🧁", "ΟΣΑ"];
  for (const [index, row] of Object.values(state.assignments).entries()) row.task = tasks[index];
  const router = new ScreenRouter(new UiSource(state));
  t.after(() => router.dispose());
  router.searching = true;
  const rows = Object.values(state.assignments);
  for (const query of [
    "worker",
    "WORKER-1 F",
    "1 fixture ΣΟΣ",
    "fixture ",
    "ΣΟ",
    "ΣΟΣ",
    "οσ",
    "ος",
    "ΟΣΑ",
    "ΟΣ",
    "i",
    "i\u0307",
    "İSTANBUL",
    "é",
    " É ",
    "🧁",
    "fix",
    "ture t",
    " ",
    "",
  ]) {
    router.search = query;
    const expected = rows.filter(({ ref, task }) =>
      [ref.worker, state.workers[ref.worker].agent, task]
        .join(" ")
        .toLowerCase()
        .includes(query.toLowerCase()),
    );
    assert.deepEqual(router.matchingAssignments(), expected, query);
  }
});

test("the compact widget counts the queue without reading unrelated waiting rows", (t) => {
  const state = uiState(260);
  const parent = ref(259);
  const working = ref(260);
  state.assignments[assignmentKey(parent)].execution = {
    phase: "ended",
    reason: "failed",
    cleanup: "unconfirmed",
  };
  state.assignments[assignmentKey(working)].execution = { phase: "running" };
  state.workers[working.worker].parentAssignment = parent;
  state.workers[working.worker].depth = 1;
  state.messages.question = {
    id: "question",
    requestDigest: "a".repeat(64),
    from: working,
    text: "Which?",
    decision: "wait",
    to: "coordinator",
    revision: 1,
  };
  const router = new ScreenRouter(new UiSource(state));
  t.after(() => router.dispose());
  const options = { width: 120, paint, motion: "off" as const };
  const expected = fleetWidget(state, options);
  const text = expected.join("\n");
  assert.match(text, /worker-259\/1/);
  assert.match(text, /worker-260\/1/);
  assert.match(text, /2 need attention/);
  assert.match(text, /258 queued/);
  let reads = 0;
  for (const row of Object.values(router.state.assignments).slice(0, 258)) {
    const { execution } = row;
    Object.defineProperty(row, "execution", {
      get() {
        reads++;
        return execution;
      },
    });
  }
  assert.deepEqual(fleetWidget(router.viewState, options), expected);
  assert.equal(reads, 0);
});

test("a filled widget counts attention beyond the four visible rows in sequence order", () => {
  const state = uiState(7);
  const rows = Object.values(state.assignments);
  for (const row of rows) row.execution = { phase: "preparing" };
  rows[5].execution = { phase: "ended", reason: "interrupted", cleanup: "unconfirmed" };
  state.assignments = Object.fromEntries(Object.entries(state.assignments).reverse());
  const text = fleetWidget(state, { width: 120, paint }).join("\n");
  assert.match(text, /worker-1\/1.*\n.*worker-2\/1/);
  assert.match(text, /worker-4\/1/);
  assert.doesNotMatch(text, /worker-[567]\//);
  assert.match(text, /1 needs attention/);
  assert.match(text, /3 more assignments/);
});

test("the compact Fleet hint keeps its count and full command when the terminal narrows", () => {
  for (const count of [5, 24, 104]) {
    const state = uiState(count);
    for (const row of Object.values(state.assignments)) row.execution = { phase: "preparing" };
    for (const ascii of [true, false]) {
      const render = (width: number) =>
        fleetWidget(state, { width, paint, ascii }).map(stripTerminalSequences).join("\n");
      const hidden = count - 4;
      const noun = count === 5 ? "assignment" : "assignments";
      for (const width of [120, 60]) assert(render(width).includes(`${hidden} more ${noun} `));
      assert(render(30).includes(`${hidden} more`));
      for (const width of [36, 32, 31, 30, 24, 16, 12, 7])
        assert.match(render(width), /\/pinata\s*$/);
      assert.doesNotMatch(render(6), /\/pi/);
    }
  }
});
