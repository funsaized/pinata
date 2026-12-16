import { TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import type { AssignmentRef } from "../../engine/contracts/index.ts";
import { inputAction, availableCommand, fleetStopScope } from "../../engine/ui/actions.ts";
import { agentActions } from "../../engine/ui/panels.ts";
import type { FleetRegions } from "../../engine/ui/fleet.ts";
import { createPaint } from "../../engine/ui/palette.ts";
import { renderScreen } from "../../engine/ui/render.ts";
import { PinataScreen } from "../../engine/ui/screen.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  assignmentKey,
  type ExecutionState,
  type StoredWorkerMessage,
} from "../../engine/contracts/index.ts";
import { composerAction, needsAttention, queueLabel } from "../../engine/ui/projection.ts";
import { deliveryFeedback, recoverySummary } from "../../engine/ui/feedback.ts";
import { searchTail, withoutLastGrapheme, workerLabel } from "../../engine/ui/text.ts";
import { ScreenRouter } from "../../engine/ui/router.ts";
import { MemoryTerminal, UiSource, uiState } from "./rewrite-ui-fixture.ts";

test("presentation keeps controls, cleanup and attention separate", () => {
  const state = uiState();
  const [worker] = Object.values(state.assignments);
  const cases: [ExecutionState, string, boolean][] = [
    [{ phase: "queued" }, "Steer", false],
    [{ phase: "preparing" }, "Steer", false],
    [{ phase: "running" }, "Steer", false],
    [{ phase: "stopping" }, "Finishing", false],
    [{ phase: "finalizing" }, "Finishing", false],
    [{ phase: "ended", reason: "completed", cleanup: "confirmed" }, "Follow up", false],
    [{ phase: "ended", reason: "cancelled", cleanup: "confirmed" }, "Replace", false],
    [{ phase: "ended", reason: "interrupted", cleanup: "confirmed" }, "Replace", true],
    [
      { phase: "ended", reason: "failed", cleanup: "confirmed", outputTruncated: true },
      "Replace",
      true,
    ],
    [{ phase: "ended", reason: "completed", cleanup: "unconfirmed" }, "Recover", true],
  ];
  for (const [execution, action, attention] of cases) {
    worker.execution = execution;
    assert.equal(composerAction(state, worker.ref, true), action);
    assert.equal(composerAction(state, worker.ref, false), "Inspect");
    assert.equal(needsAttention(state, worker), attention);
  }
  state.latest[worker.ref.worker] = 2;
  assert.equal(composerAction(state, worker.ref, true), "History");
});
test("a cancelled prerequisite releases its dependent without asking for attention", () => {
  const state = uiState();
  const [worker, review] = Object.values(state.assignments);
  worker.execution = { phase: "ended", reason: "cancelled", cleanup: "confirmed" };
  review.after = [worker.ref];
  const router = new ScreenRouter(new UiSource(state));
  router.navigate("fleet", review.ref);
  const [group, link] = router.dependencyRows();
  assert(group.kind === "group" && group.attention === 0 && group.completed === 0);
  assert(link.kind === "link" && link.assignment.ref.worker === worker.ref.worker);
  assert(!needsAttention(state, worker));
  router.dispose();
});
test("answered decisions leave attention whether the worker blocked or kept working", () => {
  for (const decision of ["wait", "continue"] as const) {
    const state = uiState();
    const [worker] = Object.values(state.assignments);
    worker.execution = { phase: "running" };
    const message: StoredWorkerMessage = {
      requestDigest: "a".repeat(64),
      from: worker.ref,
      id: "question",
      text: "Which?",
      to: "coordinator",
      revision: 1,
      decision,
    };
    state.messages.question = message;
    assert(needsAttention(state, worker));
    assert(
      !needsAttention(
        { ...state, messages: { question: { ...message, answer: { text: "A", revision: 2 } } } },
        worker,
      ),
    );
  }
});
test("settlement before a delayed send reply retains exact consumption evidence", async (t) => {
  const source = new UiSource();
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  const [worker, other] = Object.values(source.state.assignments);
  const ref = worker.ref;
  router.navigate("conversation", ref);
  source.respond = async (input) => {
    const {
      requestId,
      command: { messageId: id },
    } = (input as { input: { requestId: string; command: { messageId: string } } }).input;
    source.state.inbox[id] = {
      id,
      target: ref,
      sender: "me",
      kind: "steer",
      text: "new task",
      state: "consumed",
      attempts: [],
    };
    worker.execution = { phase: "ended", cleanup: "confirmed", reason: "completed" };
    source.state.revision++;
    await source.emit(source.snapshot());
    assert.match(deliveryFeedback(source.state, { id, ref: other.ref }).text, /saved/);
    assert.match(deliveryFeedback(source.state, { id: "other", ref }).text, /unconfirmed/);
    return {
      status: "ok",
      response: {
        method: "execute",
        result: { status: "accepted", requestId, revision: 1, assignments: [ref], resolved: [] },
      },
    };
  };
  router.setDraft("new task");
  await router.submit();
  assert.match(router.notice, /consumed by worker-1\/1/);
  assert.equal(router.state.assignments[assignmentKey(ref)].execution.phase, "ended");
});
test("recovery leads with the outcome, never the attempt ID", () => {
  const [worker] = Object.values(uiState().assignments);
  for (const status of [
    "active",
    "reattached",
    "unavailable",
    "uncertain",
    "finalizing",
  ] as const) {
    const summary = recoverySummary({
      ref: worker.ref,
      status,
      attemptId: "internal",
      detail: "reason",
    });
    for (const width of [30, 80, 120])
      assert(summary.slice(0, width).startsWith(status + " · worker-1/1"));
    assert(!summary.includes("internal"));
  }
});

test("Fleet measures the outer terminal once and keeps mouse targets on visible rows", async (t) => {
  const source = new UiSource();
  const [running, queued] = Object.values(source.state.assignments);
  running.execution = { phase: "running" };
  queued.task = "Check " + "👩‍💻界".repeat(60);
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", queued.ref);
  for (const outerWidth of [30, 42, 59, 60, 78, 80, 82, 100, 119, 120, 122, 150, 80]) {
    const width = outerWidth - 2;
    const fleetRegions: FleetRegions = {};
    const hitRows = new Map<number, AssignmentRef>();
    const rows = renderScreen(router, {
      outerWidth,
      width,
      height: 26,
      paint: createPaint("terminal-default"),
      fleetRegions,
      hitRows,
    });
    const output = rows.join("\n");
    assert(
      rows.every((row) => visibleWidth(row) <= width),
      output,
    );
    assert.equal(Boolean(fleetRegions.inspector?.x), outerWidth >= 120, output);
    assert.equal(router.selected?.worker, queued.ref.worker);
    assert.match(output, /Enter/);
    if (outerWidth >= 80) assert.match(output, /Working 1\s+Queued 1\s+Attention 0\s+Finished 0/);
    assert.equal(hitRows.size, outerWidth < 60 ? 4 : 2, output);
    for (const [row, ref] of hitRows) {
      const expected = ref.worker === running.ref.worker ? "Running" : "Queued";
      if (outerWidth < 60 && hitRows.get(row - 1)?.worker === ref.worker)
        assert(rows[row - 1].includes(expected), output);
      else assert(rows[row].includes(expected), output);
    }
    for (const filter of fleetRegions.filters ?? []) {
      assert(rows[filter.y].slice(filter.x, filter.x + filter.width).trim().length > 0);
    }
  }
});

test("compact Fleet rows use the free cells beside short statuses for the worker ID", async (t) => {
  const source = new UiSource(uiState(12));
  const [first, second, third] = Object.values(source.state.assignments);
  first.execution = { phase: "running" };
  second.execution = { phase: "preparing" };
  third.execution = { phase: "ended", reason: "interrupted", cleanup: "unconfirmed" };
  const router = new ScreenRouter(source, { ui: { motion: "reduced" } });
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", first.ref);
  for (const ascii of [true, false]) {
    const hitRows = new Map<number, AssignmentRef>();
    const rows = renderScreen(router, {
      width: 28,
      outerWidth: 30,
      height: 36,
      paint: createPaint("terminal-default", { enabled: false }),
      ascii,
      hitRows,
    });
    const line = (worker: string) => {
      const hit = [...hitRows].find(([, ref]) => ref.worker === worker);
      assert(hit, rows.join("\n"));
      return rows[hit[0]];
    };
    assert.match(line(first.ref.worker), /worker-1\/1 +Running$/);
    assert.match(line(second.ref.worker), /worker-2\/1 Preparing$/);
    assert.match(line(third.ref.worker), /3\/1 +Interrupted !$/);
    assert.match(line("worker-10"), /worker-10\/1 +Queued$/);
    assert(rows.every((row) => visibleWidth(row) === 28));
  }
});

test("a queued conversation shows its reason and preserves the full dependency list after a resize", async (t) => {
  const source = new UiSource(uiState(20));
  source.capabilities.control = false;
  const [child, ...parents] = Object.values(source.state.assignments);
  child.after = parents.map((parent) => parent.ref);
  const key = assignmentKey(child.ref);
  source.state.contextUsage[key] = {
    percent: 100,
    tokens: 100,
    window: 100,
    source: "fixture",
    timestamp: 0,
  };
  const router = new ScreenRouter(source, { ui: { motion: "off" } });
  t.after(() => router.dispose());
  await router.start();
  router.navigate("conversation", child.ref);
  const draw = (outerWidth: number) => {
    const rows = renderScreen(router, {
      width: outerWidth - 2,
      outerWidth,
      height: 22,
      paint: createPaint("terminal-default", { enabled: false }),
    });
    const header = rows.slice(0, 5).join("\n");
    assert.match(header, /worker-1\/1/);
    assert.match(header, /read-only/);
    assert.match(header, /100\.0%/);
    assert(rows.every((row) => visibleWidth(row) <= outerWidth - 2));
    return header;
  };
  for (const width of [30, 60, 120, 30]) {
    assert.match(draw(width), /Waiting on 19 assignments/);
    const full = queueLabel(router.viewState, router.viewState.assignments[key]);
    for (const parent of parents) assert(full.includes(parent.ref.worker + "/1 (queued)"), full);
  }
  for (const parent of parents.slice(2))
    parent.execution = { phase: "ended", reason: "completed", cleanup: "confirmed" };
  const refresh = async () => {
    source.state.revision++;
    await source.emit(source.snapshot());
  };
  await refresh();
  assert.match(draw(120), /Waiting on worker-2\/1 \(queued\), worker-3\/1 \(queued\)/);
  assert.match(draw(30), /Waiting on 2 assignments/);
  parents[0].execution = { phase: "ended", reason: "completed", cleanup: "confirmed" };
  parents[1].execution = { phase: "ended", reason: "interrupted", cleanup: "unconfirmed" };
  await refresh();
  assert(
    draw(30).includes(
      workerLabel(parents[1].ref, 28 - " cleanup unconfirmed".length) + " cleanup unconfirmed",
    ),
  );
  assert.match(draw(120), /Waiting on worker-3\/1 \(interrupted; cleanup unconfirmed\)/);
  parents[1].execution = { phase: "ended", reason: "interrupted", cleanup: "confirmed" };
  await refresh();
  assert.match(draw(30), /Ready to start/);
});

test("a narrow Fleet dependency keeps its ordinal, cleanup warning and attention count", async (t) => {
  const source = new UiSource(uiState(3));
  const { workers, assignments, latest } = source.state;
  const [parent, child, sibling] = Object.values(assignments);
  const old = child.ref.worker;
  const id = "verification-integration-104";
  workers[id] = { ...workers[old], id };
  delete workers[old];
  delete latest[old];
  delete assignments[assignmentKey(child.ref)];
  child.ref = { ...child.ref, worker: id, assignment: 12 };
  latest[id] = child.ref.assignment;
  assignments[assignmentKey(child.ref)] = child;
  child.after = [parent.ref];
  child.execution = { phase: "ended", reason: "interrupted", cleanup: "unconfirmed" };
  sibling.after = [parent.ref];
  const router = new ScreenRouter(source, { ui: { motion: "off" } });
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", parent.ref);
  router.moveFleetSelection(1);
  router.moveFleetSelection(1);
  assert.deepEqual(router.fleetEnterRef, child.ref);
  for (const ascii of [true, false]) {
    for (const outerWidth of [30, 60, 120, 30]) {
      const fleetRegions: FleetRegions = {};
      const rows = renderScreen(router, {
        width: outerWidth - 2,
        outerWidth,
        height: 32,
        paint: createPaint("terminal-default", { enabled: false }),
        fleetRegions,
        ascii,
      });
      const output = rows.join("\n");
      const links = [...(fleetRegions.dependencyRows ?? [])];
      const group = links.find(([, row]) => row.kind === "group");
      const target = links.find(([, row]) => row.key === assignmentKey(child.ref));
      assert(group && target, output);
      assert(rows.every((row) => visibleWidth(row) === outerWidth - 2));
      const line = rows[target[0]];
      if (outerWidth === 30) {
        assert.match(rows[group[0]], /Needed by 0\/2 ! 1/);
        assert(line.includes(ascii ? "ver~104/12 Cleanup !" : "ver…104/12 Cleanup !"), line);
      } else {
        assert.match(line, /104\/12 +Cleanup unconfirmed/);
      }
      assert.equal(router.focusedDependency, assignmentKey(child.ref));
    }
  }
});

test("short Fleet windows can focus details and page recovery evidence without leaving Fleet", async (t) => {
  const source = new UiSource();
  const router = new ScreenRouter(source);
  await router.start();
  router.navigate("fleet");
  const terminal = new MemoryTerminal();
  terminal.rows = 9;
  const tui = new TuiAltScreen(terminal);
  tui.requestRender = () => {};
  const screen = new PinataScreen({
    tui,
    router,
    main() {
      assert.fail("unexpected exit");
    },
  });
  t.after(() => {
    screen.dispose();
    router.dispose();
  });
  screen.render(30);
  screen.handleInput("d");
  assert.match(screen.render(30).join("\n"), /worker-1\/1/);
  assert(router.inspectorFocus);
  const ref = router.selected!;
  source.respond = async () => ({
    status: "ok",
    response: {
      method: "recover",
      result: [{ ref, status: "uncertain", detail: "Owner unavailable", attemptId: "proof" }],
    },
  });
  await router.control("recover");
  const start = screen.render(30).join("\n");
  assert.match(start, /uncertain/);
  assert.doesNotMatch(start, /proof/);
  for (let i = 0; i < 10; i++) screen.handleInput("\x1b[6~");
  const last = screen.render(30).join("\n");
  assert.match(last, /proof/);
  screen.handleInput("\x1b");
  assert(!router.inspection);
  assert.equal(router.screen, "fleet");
});

test("stop scope counts pending workers once across follow-ups, filters and cleanup", async (t) => {
  const source = new UiSource(uiState(3));
  const state = source.state;
  const [parent, child, other] = Object.values(state.assignments);
  parent.execution = { phase: "running" };
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", parent.ref);
  router.setFilter("working");
  assert.match(
    fleetStopScope(router),
    /3 workers \(0 child, 2 hidden\), 3 assignments \(2 queued\)/,
  );
  router.setFilter("unfinished");
  assert.match(fleetStopScope(router), /0 child, 0 hidden/);
  state.workers[child.ref.worker].parentAssignment = parent.ref;
  const follow = {
    ...child,
    sequence: state.nextSequence++,
    ref: { ...child.ref, assignment: 2 },
  };
  state.assignments[assignmentKey(follow.ref)] = follow;
  state.latest[child.ref.worker] = 2;
  child.execution = { phase: "running" };
  other.execution = { phase: "ended", reason: "interrupted", cleanup: "unconfirmed" };
  state.revision++;
  await source.emit(source.snapshot());
  assert.match(
    fleetStopScope(router),
    /2 workers \(1 child, 0 hidden\), 3 assignments \(1 queued\)/,
  );
  router.collapse(true);
  assert.match(fleetStopScope(router), /1 child, 1 hidden/);
  router.collapse(false);
  assert.match(fleetStopScope(router), /1 child, 0 hidden/);
  assert(!availableCommand(router, other.ref, "stop"));
  assert(availableCommand(router, other.ref, "stop-run"));
  router.search = parent.ref.worker;
  router.refreshView();
  assert.match(fleetStopScope(router), /1 child, 1 hidden/);
  child.execution = { phase: "ended", reason: "completed", cleanup: "confirmed" };
  parent.execution = { ...child.execution };
  state.revision++;
  await source.emit(source.snapshot());
  assert(availableCommand(router, child.ref, "stop"));
  assert(!availableCommand(router, child.ref, "stop-assignment"));
  assert.match(
    fleetStopScope(router),
    /1 workers? \(1 child, 1 hidden\), 1 assignments? \(1 queued\)/,
  );
  follow.execution = { phase: "ended", reason: "cancelled", cleanup: "confirmed" };
  state.revision++;
  await source.emit(source.snapshot());
  assert(!availableCommand(router, child.ref, "stop"));
  assert(!availableCommand(router, other.ref, "stop-run"));
  assert.match(
    fleetStopScope(router),
    /0 workers \(0 child, 0 hidden\), 0 assignments \(0 queued\)/,
  );
});

test("a run stop counts hidden and queued workers and cannot change scope during selection", async (t) => {
  const source = new UiSource(uiState(3));
  const [first] = Object.values(source.state.assignments);
  first.execution = { phase: "running" };
  source.state.workers["worker-2"].parentAssignment = first.ref;
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", first.ref);
  router.setFilter("working");
  assert.match(
    fleetStopScope(router),
    /3 workers \(1 child, 2 hidden\), 3 assignments \(2 queued\)/,
  );
  router.actions = true;
  router.actionIndex = 2;
  first.execution = { phase: "ended", cleanup: "confirmed", reason: "completed" };
  source.state.revision++;
  await source.emit(source.snapshot());
  assert.equal(router.actions, false);
  assert.match(router.notice, /Reopen actions/);
  assert(!source.calls.some((call) => (call as { method?: string }).method === "execute"));
});

test("saved runs start on results and offer inspection without control", async (t) => {
  const source = new UiSource(uiState(1));
  source.capabilities.live = source.capabilities.control = false;
  const [first] = Object.values(source.state.assignments);
  first.execution = { phase: "ended", cleanup: "confirmed", reason: "completed" };
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  assert.equal(router.filter, "finished");
  assert.equal(agentActions(router)[0].kind, "inspect");
  assert.equal(inputAction(router, first.ref), "Inspect");
  for (const command of [
    "steer",
    "continue",
    "follow-up",
    "recover",
    "stop",
    "stop-run",
    "background",
    "replace",
  ])
    assert(!availableCommand(router, first.ref, command));
  router.setFilter("queued");
  router.navigate("main");
  router.navigate("fleet");
  assert.equal(router.filter, "queued");
});

test("details, dependency links and compact search keep a single visible input target", async (t) => {
  const source = new UiSource();
  const [parent, link] = Object.values(source.state.assignments);
  parent.after = [link.ref];
  const router = new ScreenRouter(source);
  await router.start();
  router.navigate("fleet", parent.ref);
  const terminal = new MemoryTerminal();
  const tui = new TuiAltScreen(terminal);
  tui.requestRender = () => {};
  const screen = new PinataScreen({ tui, router, main() {} });
  t.after(() => {
    screen.dispose();
    router.dispose();
  });
  const mouse = {
    type: "click",
    button: "left",
    x: 91,
    y: 4,
    screenX: 91,
    screenY: 4,
    shift: false,
    alt: false,
    ctrl: false,
    width: 120,
    height: 30,
  } as const;
  screen.render(120);
  screen.handleInput("\x1b[C");
  screen.handleInput("d");
  assert.equal(router.fleetEnterRef?.worker, link.ref.worker);
  assert.equal(router.inspectorFocus, false);
  screen.handleMouse(mouse);
  assert(router.inspectorFocus);
  assert.equal(router.fleetEnterRef?.worker, parent.ref.worker);
  terminal.rows = 10;
  screen.render(80);
  screen.handleMouse({ ...mouse, x: 22, y: 1, width: 80, height: 10 });
  assert.equal(router.filter, "unfinished");
  screen.handleInput("/");
  screen.handleInput("w");
  assert.match(screen.render(80).join("\n"), /Search: w_/);
  screen.handleInput("/👩🏽‍💻e\u0301");
  assert.equal(router.search, "w/👩🏽‍💻e\u0301");
  for (const query of ["w/👩🏽‍💻", "w/", "w", "", ""]) {
    screen.handleInput("\x7f");
    assert.equal(router.search, query);
  }
  screen.handleInput("unknown");
  screen.handleInput("\x15");
  assert.equal(router.search, "");
});

test("an inspection reply cannot open over a newly opened conversation with the same worker", async (t) => {
  const source = new UiSource();
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  const ref = router.selected!;
  source.respond = async (input) => {
    if ((input as { input: { kind: string } }).input.kind !== "changes")
      return { status: "error", error: { code: "unsupported", message: "No results" } };
    return {
      status: "ok",
      response: {
        method: "query",
        result: { kind: "changes", ref, source: "unavailable", changes: [] },
      },
    };
  };
  const pending = router.control("changes");
  router.navigate("conversation", ref);
  await pending;
  assert(!router.inspection);
});

test("a narrow fleet keeps attention counts and wide query text within the viewport", async (t) => {
  const source = new UiSource(uiState(1000));
  const router = new ScreenRouter(source);
  await router.start();
  t.after(() => router.dispose());
  router.navigate("fleet");
  const render = (width: number) =>
    renderScreen(router, {
      width: width - 2,
      outerWidth: width,
      height: 20,
      paint: createPaint("terminal-default"),
    });
  const lines = render(80);
  assert.match(lines[1], /Queued 1000.*Attention 0.*Finished 0/);
  assert.match(render(30)[1], /! 0/);
  router.searching = true;
  router.search = "👩🏽‍💻界".repeat(18);
  const narrow = render(30);
  assert(narrow.every((row) => visibleWidth(row) <= 28 && !row.includes("\ufffd")));
  assert.match(narrow.join("\n"), /No matching/);
  assert.match(narrow[2], /Search: [~…]界?(?:👩🏽‍💻界)*👩🏽‍💻界_/);
  assert.doesNotMatch(narrow.join("\n"), /change search/);
  assert.match(narrow.join("\n"), /Ctrl\+U clear/);
  router.searching = false;
  assert.match(render(30).join("\n"), /\/ change search/);
});

test("search clips at grapheme boundaries and leaves exact fits alone", () => {
  const text = "alphabet界👩🏽‍💻e\u0301";
  assert.equal(searchTail(text, visibleWidth(text), false), text);
  assert.equal(searchTail(text, 6, true), "~界👩🏽‍💻e\u0301");
  assert.equal(searchTail(text, 5, false), "…👩🏽‍💻e\u0301");
  assert.equal(searchTail(text, 1, false), "…");
  assert.equal(searchTail(text, 0, true), "");
  assert.equal(searchTail("\u0301界", 2, true), "\u0301界");
  assert.equal(withoutLastGrapheme("flags 🇬🇷🇮🇳"), "flags 🇬🇷");
});

test("compact worker labels retain the identifying tail and exact ordinal", () => {
  const ref = { run: "run", worker: "search-module-parser-123", assignment: 42 };
  assert.equal(workerLabel(ref, 11, false), "sear…123/42");
  assert.equal(workerLabel(ref, 11, true), "sear~123/42");
  assert.equal(workerLabel(ref, 35, true), ref.worker + "/42");
});

test("hidden activity remains available without repainting Fleet or a covered transcript", async (t) => {
  const source = new UiSource();
  const router = new ScreenRouter(source, { mode: "observe" });
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet");
  let renders = 0;
  router.onChange(() => renders++);
  await source.activity(1, 1, "part one");
  assert.equal(renders, 0);
  assert.equal(router.activity.get(assignmentKey(router.selected!)), "part one");
  router.navigate("conversation");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(router.conversation().loading, false);
  router.setCovered(true);
  const before = renders;
  await source.activity(1, 2, "part two");
  assert.equal(renders, before);
  router.setCovered(false);
  await source.activity(1, 3, "visible");
  assert(renders > before);
});

test("the original recovery receipt remains inspectable when the attempt finishes", async (t) => {
  const source = new UiSource();
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("conversation");
  const ref = router.selected!;
  source.respond = async () => ({
    status: "ok",
    response: {
      method: "recover",
      result: [{ ref, status: "reattached", detail: "Original attempt" }],
    },
  });
  await router.control("recover");
  assert.match(router.notice, /reattached/);
  source.state.assignments[assignmentKey(ref)].execution = {
    phase: "ended",
    reason: "completed",
    cleanup: "confirmed",
  };
  source.state.revision++;
  await source.emit(source.snapshot());
  assert.equal(router.inspection?.content.kind, "recovery");
  assert.equal(router.recovery, undefined);
  assert.doesNotMatch(router.notice, /reattached/);
});
