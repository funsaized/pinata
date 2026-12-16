import assert from "node:assert/strict";
import test from "node:test";
import { TuiAltScreen, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  assignmentKey,
  type AssignmentResult,
  type ExecutionState,
  type AssignmentRef,
  type AssignmentProgress,
  type StoredWorkerMessage,
  type SurfaceReply,
} from "../../engine/contracts/index.ts";
import { prepareCommand } from "../../engine/core/accept.ts";
import { reduce } from "../../engine/core/state.ts";
import { palettePicker } from "../../engine/ui/name-picker.ts";
import { CompletionRows } from "../../engine/ui/completion.ts";
import { fleetWidget, renderScreen } from "../../engine/ui/render.ts";
import type { FleetRegions } from "../../engine/ui/fleet.ts";
import { createPaint } from "../../engine/ui/palette.ts";
import { ScreenRouter } from "../../engine/ui/router.ts";
import { PinataScreen } from "../../engine/ui/screen.ts";
import { MemoryTerminal, UiSource, uiState, tick } from "./rewrite-ui-fixture.ts";

const ref = (worker = 1): AssignmentRef => ({
  run: "ui-run",
  worker: `worker-${worker}`,
  assignment: 1,
});
const previewReply = (target: AssignmentRef, text: string): SurfaceReply => ({
  status: "ok",
  response: {
    method: "query",
    result: {
      kind: "conversation_preview",
      ref: target,
      source: "assignment",
      complete: true,
      message: { text, truncated: false },
    },
  },
});

function motionFixture() {
  let now = 0;
  const state = uiState(2);
  const rows = new CompletionRows(
    () => now,
    () => {},
  );
  const assignments = Object.values(state.assignments);
  for (const assignment of assignments) assignment.execution = { phase: "running" };
  const begin = (mode: "full" | "reduced" | "off" = "full") => rows.begin("fleet", mode);
  const frame = (visible = assignments) => {
    begin();
    const painted = visible.map((assignment, row) =>
      rows.track(state, assignment, {
        ascii: false,
        paint: createPaint("gruvbox-dark"),
        row,
        cycle: 6,
        color: "success",
      }),
    );
    rows.end();
    return painted.map(stripTerminalSequences);
  };
  function settle(
    index: number,
    execution: ExecutionState = { phase: "ended", reason: "completed", cleanup: "confirmed" },
  ) {
    const assignment = assignments[index];
    assignment.execution = execution;
    const result: AssignmentResult = {
      ref: assignment.ref,
      summary: "Handled 12界5👩🏽‍💻6789",
      execution,
      artifacts: [],
      usage: { expectedAttempts: [], observations: [], complete: true },
    };
    const artifact = { digest: "a".repeat(64), size: 0 };
    state.results[assignmentKey(assignment.ref)] = { result, artifact };
    rows.observe(
      { kind: "settled", result, resultArtifact: artifact, notificationId: "notice/" + index },
      { ...state },
    );
  }
  function accept() {
    rows.observe(
      {
        kind: "accepted",
        requestId: "pair",
        payloadDigest: "a".repeat(64),
        assignments,
        workers: Object.values(state.workers),
        messages: [],
        receipt: {
          status: "accepted",
          revision: 1,
          requestId: "pair",
          assignments: assignments.map((a) => a.ref),
          resolved: [],
        },
      },
      state,
    );
  }
  return {
    setTime(value: number) {
      now = value;
    },
    assignments,
    rows,
    state,
    begin,
    frame,
    settle,
    accept,
  };
}

test("simultaneous completions keep five-cell tracks, visible Unicode and an exact deadline", () => {
  for (const width of [40, 80, 120]) {
    const { rows, state, settle, setTime } = motionFixture();
    const frame = () =>
      fleetWidget(state, {
        width,
        mode: "observe",
        motion: "full",
        completions: rows,
        paint: createPaint("gruvbox-dark"),
      }).map(stripTerminalSequences);
    frame();
    settle(0);
    settle(1);
    const initial = frame();
    assert.equal(rows.size, 2);
    for (const time of [0, 40, 80, 140, 240, 340, 439]) {
      setTime(time);
      const current = frame();
      assert.deepEqual(frame(), current);
      assert(current.every((line) => visibleWidth(line) <= width));
      assert.equal(current.filter((line) => line.includes("completed")).length, 2);
      assert.equal(current.filter((line) => line.includes("12界5👩🏽‍💻6789")).length, 2);
      assert.deepEqual(
        current.map((line) => line.slice(8)),
        initial.map((line) => line.slice(8)),
      );
    }
    setTime(width === 80 ? 2400 : 440);
    assert.deepEqual(frame(), []);
    assert.equal(rows.delay, undefined);
  }
});

test("only a witnessed, wholly successful group celebrates once, including after burst settlements", () => {
  const { frame, rows, setTime, accept, settle } = motionFixture();
  const paint = createPaint("terminal-default");
  frame();
  accept();
  settle(0);
  assert.equal(rows.batchCount, undefined);
  settle(1);
  assert.equal(rows.batchCount, 2);
  const stars = rows.heading(false, paint);
  setTime(180);
  frame();
  assert.notEqual(rows.heading(false, paint), stars);
  setTime(599);
  frame();
  assert.equal(rows.batchCount, 2);
  setTime(600);
  frame();
  assert.equal(rows.batchCount, undefined);
  assert.equal(rows.delay, undefined);
  for (const situation of [
    "reconnect",
    "replay",
    "cancelled",
    "interrupted",
    "failed",
    "partial",
    "question",
  ] as const) {
    const f = motionFixture();
    f.frame();
    if (situation !== "replay") f.accept();
    if (situation === "reconnect") f.rows.reset();
    if (situation === "question")
      f.state.messages.ask = {
        id: "ask",
        revision: 1,
        requestDigest: "a".repeat(64),
        from: ref(),
        to: "coordinator",
        text: "Which format?",
        decision: "continue",
      };
    switch (situation) {
      case "partial":
        f.settle(0, {
          phase: "ended",
          reason: "failed",
          outputTruncated: true,
          cleanup: "confirmed",
        });
        break;
      case "failed":
      case "interrupted":
      case "cancelled":
        f.settle(0, {
          phase: "ended",
          reason: situation,
          cleanup: situation === "interrupted" ? "unconfirmed" : "confirmed",
        });
        break;
      default:
        f.settle(0);
    }
    f.frame();
    f.settle(1);
    assert.equal(f.rows.batchCount, undefined, situation);
  }
});

test("unfold, wake, tool accents, questions and dependency diamonds use the same frame clock", () => {
  const { rows, assignments, state, setTime, frame, accept } = motionFixture();
  frame();
  accept();
  assert.equal(frame()[0], "─    ");
  setTime(120);
  assert.equal(frame()[0], "──── ");
  setTime(160);
  rows.observe({ kind: "assignment_state", execution: { phase: "running" }, ref: ref() }, state);
  assert.equal(frame()[0], "  c  ");
  setTime(280);
  assert.equal(frame()[0], " C  ·");
  setTime(360);
  rows.toolChanged(assignmentKey(ref()));
  const tool = () => {
    rows.begin("fleet", "full");
    const track = rows.track(state, assignments[0], {
      paint: createPaint("pinata"),
      ascii: false,
      row: 0,
      cycle: 5,
      color: "accent.cyan",
    });
    rows.end();
    return track;
  };
  assert(tool().includes("\x1b[1m"));
  setTime(480);
  assert(!tool().includes("\x1b[1m"));
  rows.released(ref(), [ref(2)]);
  assert.equal(frame()[1], "◆────");
  setTime(700);
  assert.equal(frame()[1], "──◆──");
  setTime(920);
  assert(!frame()[1].includes("◆"));
  const message: StoredWorkerMessage = {
    id: "ask",
    revision: 1,
    requestDigest: "a".repeat(64),
    from: ref(),
    to: "coordinator",
    text: "Which format?",
    decision: "wait",
  };
  const decision = { ...state, messages: { ask: message } };
  rows.observe({ kind: "message_sent", message }, decision);
  const pulse = () => {
    rows.begin("fleet", "full");
    const track = rows.track(decision, assignments[0], {
      paint: createPaint("terminal-default"),
      ascii: false,
      row: 0,
      cycle: 5,
      color: "accent.cyan",
    });
    rows.end();
    return track;
  };
  assert.equal(pulse(), "  ?  ");
  setTime(1020);
  assert.equal(pulse(), "· ? ·");
  setTime(1220);
  assert.equal(pulse(), "  ?  ");
  assert.equal(rows.delay, undefined);
});

test("handoffs stop on settlement, stay quiet offscreen and respect reduced and off", () => {
  const { rows, frame, setTime, settle, assignments } = motionFixture();
  frame();
  rows.released(ref(), [ref(2)]);
  frame([]);
  assert.equal(rows.delay, undefined);
  assert.match(rows.handoff(ref(), false, "full") ?? "", /◆/);
  frame();
  settle(1);
  assert.equal(rows.handoff(ref(), false, "full"), undefined);
  assert.equal(rows.handoff(ref(2), true, "full"), undefined);
  setTime(500);
  assert(!frame()[1].includes("◆"));

  for (const mode of ["reduced", "off"] as const) {
    assignments[1].execution = { phase: "queued" };
    const render = () => {
      rows.begin("fleet", mode);
      const track = rows.track(uiState(2), assignments[1], {
        ascii: false,
        paint: createPaint("pinata"),
        row: 0,
        cycle: 5,
        color: "muted",
      });
      rows.end();
      return track;
    };
    const quiet = render();
    rows.released(ref(), [ref(2)]);
    const released = render();
    assert.equal(rows.handoff(ref(), false, mode), undefined);
    assert.equal(rows.delay, mode === "reduced" ? 160 : undefined);
    assert.equal(stripTerminalSequences(released), stripTerminalSequences(quiet));
    assert.equal(quiet === released, mode === "off");
    setTime(700);
    assert.equal(render(), quiet);
    assert.equal(rows.delay, undefined);
  }
});

test("a visible palette preview animates only while requested and retains ASCII navigation", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let height = 12;
  let requests = 0;
  let now = 0;
  let mode: "full" | "reduced" | "off" = "full";
  const picker = palettePicker({
    current: "pinata",
    ascii: true,
    height: () => height,
    paint: createPaint,
    requestRender: () => {
      requests++;
    },
    motion: () => mode,
    now: () => now,
    done() {},
  });
  const render = () => stripTerminalSequences(picker.render(48).join("\n"));
  const first = render();
  assert(!/\P{ASCII}/u.test(first));
  assert.match(first, /> C o o +builder\/1 +Running/);
  assert.match(first, /\? +reviewer\/1 +Waiting for answer/);
  assert.match(first, /\+ +scout\/1 +Completed/);
  now = 80;
  t.mock.timers.tick(80);
  assert.equal(requests, 1);
  assert.notEqual(render(), first);
  height = 6;
  assert(!render().includes("builder/1"));
  t.mock.timers.tick(1000);
  height = 12;
  for (const motion of ["reduced", "off"] as const) {
    mode = motion;
    const quiet = render();
    now += 250;
    assert.equal(render(), quiet);
    t.mock.timers.tick(1000);
  }
  mode = "full";
  render();
  picker.dispose();
  t.mock.timers.tick(1000);
  assert.equal(requests, 1);
});

test("hidden, filtered, disconnected or saved rows never keep a motion ticker alive", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const state = uiState(1);
  state.assignments[assignmentKey(ref())].execution = { phase: "running" };
  const source = new UiSource(state);
  const router = new ScreenRouter(source);
  await router.start();
  router.navigate("fleet");
  const render = () =>
    renderScreen(router, { width: 100, height: 24, paint: createPaint("terminal-default") });
  let requests = 0;
  const stop = router.onChange(() => {
    requests++;
  });
  const idle = () => {
    const before = requests;
    t.mock.timers.tick(2000);
    assert.equal(requests, before);
  };
  render();
  t.mock.timers.tick(160);
  assert(requests > 0);
  router.setCovered(true);
  idle();
  router.setCovered(false);
  const terminal = new MemoryTerminal();
  const tui = new TuiAltScreen(terminal);
  tui.requestRender = () => {};
  const screen = new PinataScreen({ tui, router, main() {} });
  screen.render(100);
  terminal.rows = 1;
  screen.render(100);
  idle();
  screen.dispose();
  router.setFilter("finished");
  render();
  idle();
  router.setFilter("working");
  render();
  for (const connection of source.connections) connection(false);
  render();
  idle();
  for (const connection of source.connections) connection(true);
  source.capabilities.live = false;
  render();
  idle();
  source.capabilities.live = true;
  render();
  stop();
  idle();
  router.dispose();
  idle();
});

test("Fleet Enter focuses the selected running Herdr workspace and falls back to its conversation", async (t) => {
  const state = uiState(3);
  const herdr = ref(2);
  state.workers[herdr.worker].backend = "herdr-pi";
  state.assignments[assignmentKey(herdr)].execution = { phase: "running" };
  state.assignments[assignmentKey(ref())].after = [herdr];
  const focused: AssignmentRef[] = [];
  let available = true;
  const source = Object.assign(new UiSource(state), {
    async focusWorkspace(target: AssignmentRef) {
      focused.push(target);
      return available;
    },
  });
  const router = new ScreenRouter(source);
  const screen = new PinataScreen({
    router,
    tui: new TuiAltScreen(new MemoryTerminal()),
    main() {},
  });
  t.after(() => {
    screen.dispose();
    router.dispose();
  });
  const enter = async () => {
    screen.handleInput("\r");
    await tick();
  };
  router.navigate("fleet", herdr);
  assert.match(stripTerminalSequences(screen.render(180).join("\n")), /Enter Herdr workspace/);
  await enter();
  assert.equal(router.screen, "fleet");
  assert.deepEqual(focused, [herdr]);

  router.navigate("fleet", ref());
  router.focusedDependency = assignmentKey(herdr);
  await enter();
  assert.deepEqual(focused, [herdr, herdr]);
  available = false;
  await enter();
  assert.equal(router.screen, "conversation");
  assert.deepEqual(router.selected, herdr);
  assert.match(router.notice, /Herdr workspace unavailable/);

  router.navigate("fleet", ref(3));
  await enter();
  assert.equal(router.screen, "conversation");
  assert.deepEqual(router.selected, ref(3));
  assert.equal(focused.length, 3);
});

test("scrolling, filtering and resizing retire offscreen effects", () => {
  const { frame, rows, settle, assignments } = motionFixture();
  frame([assignments[0]]);
  settle(0);
  settle(1);
  assert.equal(rows.size, 1, "only visible assignments get a departure");
  frame([]);
  assert.equal(rows.size, 0);
  assert.equal(rows.delay, undefined);
  for (const scope of ["fleet:finished", "fleet:80x20"]) {
    const f = motionFixture();
    f.frame();
    f.settle(1);
    assert.equal(f.rows.size, 1);
    f.rows.begin(scope, "full");
    assert.equal(f.rows.size, 0);
  }
});

test("lean fleet restores live action time, orders tool updates and clears stale progress", async (t) => {
  const source = new UiSource(uiState(1));
  source.state.assignments[assignmentKey(ref())].execution = { phase: "running" };
  const initial: AssignmentProgress = {
    kind: "progress",
    ref: ref(),
    ordinal: 5,
    current: { action: { kind: "model", turn: 10 }, startedAt: 1000, count: 1 },
    last: { action: { kind: "tool", name: "bash" }, durationMs: 210, failed: false },
  };
  t.mock.method(Date, "now", () => 136000);
  const snapshot = source.snapshot.bind(source);
  t.mock.method(source, "snapshot", () => ({ ...snapshot(), progress: [initial] }));
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", ref());
  const render = () =>
    stripTerminalSequences(
      renderScreen(router, { width: 175, height: 32, paint: createPaint("terminal-default") }).join(
        "\n",
      ),
    );
  assert.match(render(), /Model turn 10 · 2m 15s/);
  assert.match(render(), /Last action · bash finished in 210ms/);
  assert.doesNotMatch(render(), /Last message/);
  const event = {
    schemaVersion: 1 as const,
    revision: source.state.revision,
    ownerEpoch: source.epoch,
    ...initial,
  };
  await source.emit({
    ...event,
    ordinal: 6,
    current: { action: { kind: "tool", name: "read" }, startedAt: 135000, count: 2 },
  });
  await source.emit(event);
  assert.match(render(), /Running 2 tools · 1s/);
  assert.doesNotMatch(render(), /Model turn 10/);
  await source.emit({
    ...event,
    ordinal: 7,
    current: undefined,
    last: { action: { kind: "tool", name: "read" }, failed: true, durationMs: 12 },
  });
  assert.match(render(), /read failed in 12ms/);
  assert.doesNotMatch(render(), /Running 2 tools/);
  for (const change of source.connections) change(false);
  assert.doesNotMatch(render(), /read failed/);
  await source.emit({ ...snapshot(), ownerEpoch: "new-owner" });
  await source.emit(event);
  assert.equal(router.progress.size, 0);
});

test("fleet follows worker questions through coordinator answers and saved history", async (t) => {
  const state = uiState(4);
  for (const assignment of Object.values(state.assignments))
    assignment.execution = { phase: "running" };
  function message(worker: number, text: string, decision?: StoredWorkerMessage["decision"]) {
    const revision = ++state.revision;
    const id = `message/${revision}`;
    state.messages[id] = {
      id,
      revision,
      requestDigest: "a".repeat(64),
      from: ref(worker),
      to: "coordinator",
      text,
      decision,
    };
    return id;
  }
  const format = message(1, "Which format?", "continue");
  const policy = message(1, "Keep malformed lines?", "wait");
  message(2, "Use UTF-8?", "continue");
  message(3, "Progress update");
  const source = new UiSource(state);
  const router = new ScreenRouter(source);
  await router.start();
  t.after(() => router.dispose());
  router.navigate("fleet", ref());
  router.setDraft("Remember the example");
  const paint = createPaint("terminal-default");
  const render = (view = router, width = 100) =>
    renderScreen(view, { width, height: 35, paint, ascii: true }).join("\n");
  const compact = fleetWidget(router.state, { width: 90, paint }).join("\n");
  assert.match(compact, /2 need attention/);
  assert.doesNotMatch(compact, /more assignments/);
  router.setFilter("attention");
  assert.deepEqual(
    router.fleetAssignments().map((a) => a.ref),
    [ref(), ref(2)],
  );
  assert.match(render(), /\? +worker-1\/1 +Waiting +Keep malformed lines/);
  assert.match(render(), /\? +worker-2\/1 +Running +Use UTF-8/);
  assert.match(render(), /\? Waiting for coordinator\s+Keep malformed lines\?/);
  assert.match(render(), /\+1 more open/);
  router.details = true;
  assert.match(render(), /\? Also asked the coordinator\s+Which format\?/);

  const answers = [
    { decisionId: format, text: "Use CSV." },
    { decisionId: policy, text: "Keep them.\x1b]0;fake title\x07" },
  ];
  const transition = prepareCommand(
    source.state,
    { requestId: "answers", command: { kind: "answer_decisions", answers } },
    {
      id: "coordinator",
      kind: "coordinator",
      run: state.run,
      grants: state.workers["worker-1"].grants,
    },
  );
  source.state = reduce(source.state, transition, source.state.revision + 1);
  await source.emit({
    kind: "committed",
    schemaVersion: 1,
    id: "answers",
    revision: source.state.revision,
    ownerEpoch: source.epoch,
    transition,
  });
  assert.deepEqual(router.selected, ref(2));
  assert.match(render(), /\[Attention 1\]/);
  assert.match(render(), /\? Asked coordinator - still working\s+Use UTF-8\?/);
  router.setFilter("working");
  router.navigate("fleet", ref());
  assert.equal(router.draft, "Remember the example");
  assert.match(render(), /Coordinator answered\s+Keep malformed lines\?\s+> Keep them\./);
  assert.doesNotMatch(render(), /fake title|Waiting for coordinator/);

  const savedSource = new UiSource(structuredClone(source.state));
  savedSource.capabilities.control = savedSource.capabilities.live = false;
  savedSource.state.cancelled[assignmentKey(ref(2))] = { requestId: "cancel" };
  const saved = new ScreenRouter(savedSource);
  t.after(() => saved.dispose());
  saved.navigate("fleet", ref());
  saved.details = true;
  assert.match(render(saved), /Saved \| read-only/);
  assert.match(render(saved), /> Use CSV\./);
  saved.navigate("fleet", ref(2));
  assert.match(render(saved), /Closed without an answer\s+Use UTF-8\?/);
  saved.setFilter("attention");
  assert.deepEqual(saved.fleetAssignments(), []);
  assert.equal(savedSource.calls.length, 0);
});

test("wide fleets keep prompt and last message beside the selected full row; stacked layouts stay near the list", async (t) => {
  const state = uiState(3);
  state.assignments[assignmentKey(ref())].execution = { phase: "running" };
  state.assignments[assignmentKey(ref())].task =
    "Inspect the contract inventory. " + "Retain exact paths and evidence. ".repeat(80);
  state.assignments[assignmentKey(ref(2))].after = [ref()];
  const router = new ScreenRouter(new UiSource(state), { project: "/work/research" });
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", ref());
  router.preview().result = {
    kind: "conversation_preview",
    ref: ref(),
    source: "assignment",
    complete: true,
    message: {
      text: "Found three retained sources. " + "Reviewing freshness. ".repeat(100),
      truncated: false,
    },
  };
  for (const [width, height] of [
    [160, 45],
    [240, 60],
    [120, 30],
    [100, 30],
    [80, 24],
    [40, 20],
    [24, 12],
  ]) {
    const fleetRegions: FleetRegions = {};
    const hitRows = new Map<number, AssignmentRef>();
    const rows = renderScreen(router, {
      width,
      height,
      paint: createPaint("pinata"),
      fleetRegions,
      hitRows,
    });
    assert.equal(rows.length, height);
    assert(rows.every((row) => visibleWidth(row) <= width));
    assert([...hitRows.values()].some((target) => assignmentKey(target) === assignmentKey(ref())));
    const plain = rows.map(stripTerminalSequences);
    if (width >= 120) {
      assert.equal(fleetRegions.inspector?.y, fleetRegions.list?.y);
      assert((fleetRegions.inspector?.width ?? 0) <= 64);
      assert(plain.findIndex((row) => row.includes("Prompt")) < height / 2);
      assert(plain.some((row) => row.includes("Found three retained sources.")));
      assert(plain.some((row) => row.includes("Inspect the contract inventory.")));
      const selectedRow = [...hitRows].find(([, target]) => target.worker === "worker-1");
      assert(selectedRow);
      const selected = rows[selectedRow[0]];
      assert(stripTerminalSequences(selected).startsWith("› "));
      assert(selected.includes("\u001b[1m"), "the selected name is bold");
      assert(!selected.includes("\u001b[1;7m"), "selection preserves state colors");
      const selection = createPaint("pinata")("selection", "ROW").split("ROW")[0];
      assert(selected.includes(selection), "the focus tint marks the selected row");
    } else if (fleetRegions.inspector) {
      assert.equal(
        fleetRegions.inspector.y,
        (fleetRegions.list?.y ?? 0) + (fleetRegions.list?.height ?? 0) + 1,
      );
      assert(fleetRegions.inspector.y < height / 2);
    }
  }
  assert.equal(router.source.run, "ui-run");
});

test("dependency groups show distinct status icons, exceptions and static fallbacks", async (t) => {
  const state = uiState(7);
  const prerequisites = [ref(), ref(2), ref(3), ref(4), ref(5)];
  state.assignments[assignmentKey(ref(6))].after = prerequisites;
  state.assignments[assignmentKey(ref(7))].after = [ref(6)];
  state.assignments[assignmentKey(ref())].execution = { phase: "running" };
  state.assignments[assignmentKey(ref(3))].execution = {
    phase: "ended",
    reason: "failed",
    cleanup: "confirmed",
  };
  state.assignments[assignmentKey(ref(4))].execution = {
    phase: "ended",
    reason: "completed",
    cleanup: "unconfirmed",
  };
  for (const worker of [5, 7])
    state.assignments[assignmentKey(ref(worker))].execution = {
      phase: "ended",
      reason: "completed",
      cleanup: "confirmed",
    };
  const router = new ScreenRouter(new UiSource(state));
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", ref(6));
  const render = (ascii = false) =>
    renderScreen(router, {
      width: 150,
      height: 32,
      paint: createPaint("terminal-default"),
      ascii,
    })
      .map(stripTerminalSequences)
      .join("\n");

  const full = render();
  assert.match(full, /▾ Depends on +1\/5 complete · 2 need attention/);
  assert.match(full, /Waiting on 3 assignments/);
  assert.match(full, /○ +│ {2}├─ worker-2\/1 +Queued/);
  assert.match(full, /× +│ {2}├─ worker-3\/1 +Failed/);
  assert.match(full, /! +│ {2}├─ worker-4\/1 +Cleanup unconfirmed/);
  assert.match(full, /✓ +│ {2}└─ worker-5\/1 +Completed/);
  assert(full.indexOf("├─ worker-3/1") < full.indexOf("├─ worker-2/1"));
  assert(full.indexOf("├─ worker-2/1") < full.indexOf("└─ worker-5/1"));
  assert.match(full, /▸ Needed by +1 complete/);
  assert.doesNotMatch(full, /└─ worker-7\/1/);
  const running = full.split("\n").filter((line) => /worker-1\/1 +Running/.test(line));
  assert.equal(running.length, 2);
  assert.match(running[0].slice(2, 7), /[cC]/);
  assert.match(running[1], /● +│ {2}├─ worker-1\/1/, "dependency links use one static marker");
  router.motion = "reduced";
  assert.match(render(), /● +│ {2}├─ worker-1\/1/);
  assert.match(render(true), /\* +\| {2}\|- worker-1\/1/);
  assert.match(render(true), /o +\| {2}\|- worker-2\/1/);
});

test("a prerequisite that settles while focused stays visible until the user leaves it", async (t) => {
  const state = uiState();
  state.assignments[assignmentKey(ref(2))].after = [ref()];
  const source = new UiSource(state);
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", ref(2));
  router.moveFleetBranch("right");
  assert.equal(router.focusedDependency, assignmentKey(ref()));
  source.state.assignments[assignmentKey(ref())].execution = {
    phase: "ended",
    reason: "completed",
    cleanup: "confirmed",
  };
  await source.emit(source.snapshot());
  const render = () =>
    renderScreen(router, { width: 80, height: 24, paint: createPaint("terminal-default") }).join(
      "\n",
    );
  assert.match(render(), /› +✓ +└─ worker-1\/1/);
  router.moveFleetBranch("left");
  assert.match(render(), /▸ Depends on +1 complete/);
  assert.equal(router.focusedDependency, undefined);
  assert.doesNotMatch(render(), /✓ +└─ worker-1\/1/);
});

test("Fleet can scroll to the last of many retained errors", async (t) => {
  const state = uiState(1);
  const key = assignmentKey(ref());
  const assignment = state.assignments[key];
  assignment.execution = { phase: "ended", reason: "completed", cleanup: "confirmed" };
  const errors = Array<string>(131072).fill("Earlier error");
  errors.push("Last cleanup error");
  state.results[key] = {
    result: {
      ref: assignment.ref,
      execution: assignment.execution,
      summary: "Done",
      artifacts: [],
      finalizationErrors: errors,
      usage: { expectedAttempts: [], observations: [], complete: true },
    },
    artifact: { digest: "a".repeat(64), size: 0 },
  };
  const router = new ScreenRouter(new UiSource(state));
  t.after(() => router.dispose());
  await router.start();
  router.setFilter("finished");
  router.navigate("fleet", ref());
  router.details = true;
  router.inspectorFocus = true;
  router.inspectorScroll = Infinity;
  const frame = renderScreen(router, {
    width: 120,
    height: 32,
    paint: createPaint("terminal-default"),
  });
  assert(router.inspectorMaxScroll > 130000);
  assert.equal(router.inspectorScroll, router.inspectorMaxScroll);
  assert.match(frame.map(stripTerminalSequences).join("\n"), /Last cleanup error/);
});

test("details use vertical arrows to scroll and Left returns to the list", async (t) => {
  const state = uiState(3);
  state.assignments[assignmentKey(ref())].execution = { phase: "running" };
  state.assignments[assignmentKey(ref())].task = Array.from(
    { length: 100 },
    (_, index) => `Prompt line ${index + 1}`,
  ).join("\n");
  const router = new ScreenRouter(new UiSource(state));
  await router.start();
  router.navigate("fleet", ref());
  const terminal = new MemoryTerminal();
  terminal.rows = 32;
  const tui = new TuiAltScreen(terminal);
  tui.requestRender = () => {};
  const screen = new PinataScreen({ tui, router, main() {} });
  t.after(() => {
    screen.dispose();
    router.dispose();
  });
  screen.render(160);
  screen.handleInput("\x1b[C");
  assert.equal(router.inspectorFocus, true, "Right focuses the preview");
  screen.handleInput("\x1b[D");
  assert.equal(router.inspectorFocus, false);
  screen.handleInput("d");
  const rows = screen.render(160).map(stripTerminalSequences);
  assert.equal(router.inspectorFocus, true);
  screen.handleInput("\x1b[B");
  assert.equal(router.inspectorScroll, 1);
  assert.deepEqual(router.selected, ref());
  screen.handleInput("\x1b[C");
  assert.equal(router.inspectorScroll, 1);
  assert.equal(router.inspectorFocus, true);
  screen.handleInput("?");
  screen.render(160);
  screen.handleInput("\x1b");
  screen.render(160);
  assert.equal(router.inspectorFocus, true, "closing help returns to details");
  screen.handleInput("\x1b[A");
  assert.equal(router.inspectorScroll, 0);
  const row = rows.findIndex((line) => line.includes("worker-2/1"));
  const divider = rows[row].indexOf("│");
  const mouse = {
    x: divider + 3,
    y: row,
    screenX: divider + 3,
    screenY: row,
    width: 160,
    height: 32,
    button: "left" as const,
    shift: false,
    alt: false,
    ctrl: false,
  };
  screen.handleMouse({ ...mouse, type: "click", clickCount: 2 });
  assert.deepEqual(router.selected, ref());
  assert.equal(router.screen, "fleet");
  assert.equal(router.inspectorFocus, true);
  screen.handleMouse({ ...mouse, type: "wheel", wheelDelta: 8 });
  assert.equal(router.inspectorScroll, 8);
  assert.equal(router.fleetScroll, 0);
  screen.handleInput("\u001b[6~");
  assert(router.inspectorScroll > 8);
  router.scroll(10_000);
  const bottom = stripTerminalSequences(screen.render(160).join("\n"));
  assert.match(bottom, /Observed time starts/);
  const bottomOffset = router.inspectorScroll;
  screen.handleInput("\x1b[D");
  assert.equal(router.inspectorFocus, false);
  assert.equal(router.inspectorScroll, bottomOffset);
  assert.equal(router.selectedBranchCollapsed, false);
  screen.handleInput("\x1b[C");
  assert.equal(router.inspectorFocus, true);
  assert.equal(router.inspectorScroll, bottomOffset);
  screen.handleInput("\t");
  assert.equal(router.filter, "working");
  assert.equal(router.inspectorFocus, false);
  screen.handleInput("d");
  assert.equal(router.inspectorFocus, false);
  assert.equal(router.inspectorScroll, 0);
  router.setFilter("unfinished");
  screen.render(160);
  screen.handleMouse({ ...mouse, x: 5, type: "click" });
  assert.deepEqual(router.selected, ref(2));
  assert.equal(router.inspectorScroll, 0);
  screen.handleInput("\x1b[B");
  assert.deepEqual(router.selected, ref(3));
});

test("filter counts exclude context parents and Attention reveals confirmed failures", async (t) => {
  const state = uiState(4);
  state.assignments[assignmentKey(ref())].execution = {
    phase: "ended",
    reason: "completed",
    cleanup: "confirmed",
  };
  state.workers["worker-2"].parentAssignment = ref();
  state.assignments[assignmentKey(ref(2))].execution = { phase: "running" };
  state.assignments[assignmentKey(ref(3))].execution = {
    phase: "ended",
    reason: "failed",
    cleanup: "confirmed",
  };
  const router = new ScreenRouter(new UiSource(state));
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", ref(2));
  const render = () =>
    stripTerminalSequences(
      renderScreen(router, { width: 160, height: 32, paint: createPaint("terminal-default") }).join(
        "\n",
      ),
    );
  assert.match(render(), /Unfinished 2/);
  assert.match(render(), /Working 1\s+Queued 1\s+Attention 1\s+Finished 2/);
  router.collapse(true);
  assert.match(render(), /Unfinished 2/);
  router.setFilter("attention");
  assert.deepEqual(
    router.fleetAssignments().map((row) => row.ref),
    [ref(3)],
  );
  router.search = "worker-2";
  router.setFilter("working");
  assert.match(render(), /Working 1\]\s+Queued 0\s+Attention 0\s+Finished 0/);
  assert.deepEqual(
    router.fleetAssignments().map((row) => row.ref),
    [ref(), ref(2)],
  );
});

test("preview replies cannot cross selection or owner epochs and disposal aborts the selected read", async (t) => {
  const source = new UiSource(uiState(2));
  for (const assignment of Object.values(source.state.assignments))
    assignment.execution = { phase: "running" };
  const requests: { resolve(reply: SurfaceReply): void; signal?: AbortSignal }[] = [];
  source.respond = (_input, signal) => new Promise((resolve) => requests.push({ resolve, signal }));
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", ref());
  router.setInspectorVisible(true);
  const first = router.loadPreview();
  router.navigate("fleet", ref(2));
  assert.equal(requests[0].signal?.aborted, true);
  const second = router.loadPreview();
  requests[1].resolve(previewReply(ref(2), "Second agent"));
  await second;
  requests[0].resolve(previewReply(ref(), "Old agent"));
  await first;
  assert.equal(router.preview().result?.message?.text, "Second agent");
  const stale = router.loadPreview();
  source.epoch = "new-owner";
  await source.emit(source.snapshot());
  requests[2].resolve(previewReply(ref(2), "Old owner"));
  await stale;
  assert.equal(router.preview().result, undefined);
  const disposing = router.loadPreview();
  router.dispose();
  assert.equal(requests[3].signal?.aborted, true);
  requests[3].resolve(previewReply(ref(2), "Disposed"));
  await disposing;
});

test("rapid selection coalesces preview reads and rendering alone never performs a source request", async (t) => {
  const source = new UiSource(uiState(3));
  for (const assignment of Object.values(source.state.assignments))
    assignment.execution = { phase: "running" };
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", ref());
  for (let index = 0; index < 20; index++)
    renderScreen(router, { width: 160, height: 32, paint: createPaint("terminal-default") });
  assert.equal(source.calls.length, 0);
  router.setInspectorVisible(true);
  router.navigate("fleet", ref(2));
  router.navigate("fleet", ref(3));
  await new Promise((resolve) => setTimeout(resolve, 120));
  await tick();
  assert.deepEqual(source.calls, [
    { method: "query", input: { kind: "conversation_preview", ref: ref(3) } },
  ]);
  router.navigate("main");
  assert.equal(source.calls.length, 1);
});

test("run names and paths cannot inject terminal rows or reset the selected background", async () => {
  const { renderRuns } = await import("../../engine/ui/runs.ts");
  const runs = [
    {
      run: "saved\nrun\u001b[31m" + "x".repeat(100),
      directory: "/run",
      workspace: "/project\nname\u001b[2J",
      live: false,
      control: false,
    },
  ];
  const picker = {
    runs,
    selected: 0,
    scroll: 0,
    loading: false,
    skipped: 0,
    hitRows: new Map<number, number>(),
  };
  const rows = renderRuns(picker, {
    width: 60,
    height: 12,
    workspace: "/project\nname",
    paint: createPaint("pinata"),
  });
  assert.equal(rows.length, 12);
  assert(rows.every((row) => !row.includes("\n") && visibleWidth(row) <= 60));
  assert.equal(rows[3].includes("\u001b[0m"), false);
  assert.match(stripTerminalSequences(rows[3]), /^> saved runx/);
  assert.match(stripTerminalSequences(rows[4]), /project name/);
});

test("a disconnected inspector retains its preview and refreshes a finished assignment after reconnect", async (t) => {
  const source = new UiSource(uiState(1));
  source.state.assignments[assignmentKey(ref())].execution = {
    phase: "ended",
    reason: "completed",
    cleanup: "confirmed",
  };
  const router = new ScreenRouter(source);
  t.after(() => router.dispose());
  await router.start();
  router.setFilter("finished");
  router.navigate("fleet", ref());
  router.setInspectorVisible(true);
  await router.loadPreview();
  for (const change of source.connections) change(false);
  const rows = renderScreen(router, {
    width: 160,
    height: 32,
    paint: createPaint("terminal-default"),
  }).join("\n");
  assert.match(rows, /Disconnected/);
  assert.match(rows, /Retained preview · connection unavailable/);
  assert.match(rows, /Retained assistant message/);
  const count = source.calls.length;
  await router.loadPreview();
  assert.equal(source.calls.length, count);
  source.respond = async () => previewReply(ref(), "Fresh after reconnect");
  for (const change of source.connections) change(true);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(router.preview().result?.message?.text, "Fresh after reconnect");
  assert.equal(source.calls.length, count + 1);
});

test("background preview refreshes keep the last resolved sidebar state visible", async (t) => {
  const cases: { name: string; reply: SurfaceReply; expected: string }[] = [
    {
      name: "assistant message",
      reply: previewReply(ref(), "A readable progress update"),
      expected: "A readable progress update",
    },
    {
      name: "empty transcript",
      reply: {
        status: "ok",
        response: {
          method: "query",
          result: {
            kind: "conversation_preview",
            ref: ref(),
            source: "assignment",
            complete: true,
          },
        },
      },
      expected: "Prompt",
    },
    {
      name: "incomplete transcript",
      reply: {
        status: "ok",
        response: {
          method: "query",
          result: {
            kind: "conversation_preview",
            ref: ref(),
            source: "assignment",
            complete: false,
          },
        },
      },
      expected: "Preview incomplete.",
    },
    {
      name: "unavailable preview",
      reply: {
        status: "error",
        error: { code: "context_unavailable", message: "Temporary read failure" },
      },
      expected: "Preview unavailable.",
    },
  ];
  for (const scenario of cases)
    await t.test(scenario.name, async (t) => {
      const source = new UiSource(uiState(1));
      source.state.assignments[assignmentKey(ref())].execution = { phase: "running" };
      let respond: (reply: SurfaceReply) => void = () => {
        throw new Error("No pending preview request");
      };
      source.respond = () =>
        new Promise((resolve) => {
          respond = resolve;
        });
      const router = new ScreenRouter(source);
      t.after(() => router.dispose());
      await router.start();
      router.navigate("fleet", ref());
      router.setInspectorVisible(true);
      const render = () =>
        stripTerminalSequences(
          renderScreen(router, {
            width: 160,
            height: 32,
            paint: createPaint("terminal-default"),
          }).join("\n"),
        );
      const first = router.loadPreview();
      assert.match(render(), /Loading last message/);
      respond(scenario.reply);
      await first;
      assert(render().includes(scenario.expected));
      if (scenario.name === "empty transcript")
        assert.doesNotMatch(render(), /Last message|No assistant message/);
      for (let refresh = 0; refresh < 3; refresh++) {
        const pending = router.loadPreview();
        const during = render();
        assert(
          during.includes(scenario.expected),
          `${scenario.name} must remain readable during refresh`,
        );
        assert.doesNotMatch(during, /Loading last message/);
        respond(scenario.reply);
        await pending;
        assert(render().includes(scenario.expected));
      }
      const update = router.loadPreview();
      respond(previewReply(ref(), "New assistant message"));
      await update;
      assert.match(render(), /New assistant message/);
    });
});
