import { withDemoFleet } from "../../engine/viewer/demo.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { TuiAltScreen, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  assignmentKey,
  definitionSchema,
  type AssignmentRef,
} from "../../engine/contracts/index.ts";
import { dependencyLinks, dependencyRows } from "../../engine/ui/dependencies.ts";
import { createPaint } from "../../engine/ui/palette.ts";
import { renderScreen } from "../../engine/ui/render.ts";
import { ScreenRouter } from "../../engine/ui/router.ts";
import { PinataScreen, resolveKeys } from "../../engine/ui/screen.ts";
import { MemoryTerminal, UiSource, tick, uiState } from "./rewrite-ui-fixture.ts";

const ref = (worker = 1): AssignmentRef => ({
  run: "ui-run",
  worker: `worker-${worker}`,
  assignment: 1,
});
async function setup(t: TestContext, source = new UiSource()) {
  const router = new ScreenRouter(source);
  await router.start();
  const terminal = new MemoryTerminal();
  const tui = new TuiAltScreen(terminal);
  tui.requestRender = () => {};
  const screen = new PinataScreen({ tui, router, main() {} });
  t.after(() => {
    screen.dispose();
    router.dispose();
  });
  return { source, router, terminal, screen };
}

test("Ctrl+arrows leave fleet and transcript navigation to Shift+arrows", async (t) => {
  const { router, screen } = await setup(t, new UiSource(uiState(2)));
  for (const view of ["fleet", "conversation"] as const) {
    router.navigate(view, ref());
    router.transcriptFocus = true;
    for (const arrow of ["A", "B", "C", "D"]) {
      screen.handleInput(`\u001b[1;5${arrow}`);
      assert.equal(router.screen, view);
      assert.deepEqual(router.selected, ref());
    }
    screen.handleInput("\u001b[1;2C");
    assert.equal(router.selected?.worker, "worker-2");
    screen.handleInput("\u001b[1;2D");
    assert.equal(router.selected?.worker, "worker-1");
  }
  screen.handleInput("\u001b[1;2B");
  assert.equal(router.screen, "fleet");
  screen.handleInput("\r");
  assert.equal(router.screen, "conversation");
  screen.handleInput("\u001b[1;2A");
  assert.equal(router.screen, "fleet");
  screen.handleInput("\u001b[1;2A");
  assert.equal(router.screen, "main");
});

test("Ctrl+Left and Ctrl+Right move by word in the conversation composer", async (t) => {
  const { router, screen } = await setup(t);
  router.navigate("conversation", ref());
  screen.handleInput("hello world");
  screen.handleInput("\u001b[1;5D");
  screen.handleInput("brave ");
  assert.equal(router.draft, "hello brave world");
  screen.handleInput("\u001b[1;5C");
  screen.handleInput("!");
  assert.equal(router.draft, "hello brave world!");
  assert.equal(router.screen, "conversation");
  assert.equal(router.transcriptFocus, false);
});

test("responsive footers retain help and back across fleet, message, transcript and saved views", async (t) => {
  const { router, source } = await setup(t);
  for (const control of [true, false]) {
    source.capabilities.control = control;
    for (const context of ["fleet", "message", "transcript"] as const) {
      router.navigate(context === "fleet" ? "fleet" : "conversation", ref());
      router.transcriptFocus = context === "transcript";
      for (const width of [24, 32, 60, 80, 140, 320]) {
        const rows = renderScreen(router, {
          width,
          height: 24,
          paint: createPaint("terminal-default"),
        });
        const footer = stripTerminalSequences(rows.at(-1) ?? "");
        assert(footer.includes("?"), `${context} help at ${width}`);
        assert(footer.includes("Esc"), `${context} back at ${width}`);
        assert(rows.every((row) => visibleWidth(row) <= width));
        if (context === "fleet") {
          assert(footer.includes("Enter"));
          if (width >= 80) assert(footer.includes("a actions"));
          if (width >= 32) assert(footer.includes("select"));
        }
      }
      if (!control && context === "message")
        assert.match(
          stripTerminalSequences(
            renderScreen(router, {
              width: 140,
              height: 24,
              paint: createPaint("terminal-default"),
            }).join("\n"),
          ),
          /read-only[\s\S]+Commands only/,
        );
    }
  }
});

test("search cancel restores the previous query and selection, while clear applies explicitly", async (t) => {
  const { router, source, screen } = await setup(t, new UiSource(uiState(3)));
  router.navigate("fleet", ref(2));
  screen.handleInput("/");
  screen.handleInput("worker-3");
  assert.equal(router.selected?.worker, "worker-3");
  const controls = stripTerminalSequences(screen.render(100).join("\n"));
  assert.match(controls, /Enter apply/);
  assert.match(controls, /Esc cancel/);
  assert.match(controls, /Ctrl\+U clear/);
  screen.handleInput("\u001b");
  assert.equal(router.search, "");
  assert.equal(router.selected?.worker, "worker-2");
  screen.handleInput("/");
  screen.handleInput("worker-3");
  screen.handleInput("\r");
  assert.equal(router.search, "worker-3");
  screen.handleInput("/");
  screen.handleInput("\u0015");
  screen.handleInput("\r");
  assert.equal(router.search, "");
  assert.equal(router.fleetAssignments().length, 3);
  assert.equal(source.calls.length, 0);
});

test("unavailable saved-view controls stay in the menu without requests; inspection remains available", async (t) => {
  const { source, router, screen } = await setup(t);
  source.capabilities.control = false;
  source.capabilities.live = false;
  source.capabilities.recover = false;
  router.navigate("fleet", ref());
  screen.handleInput("a");
  for (const index of [1, 2, 3, 4, 5]) {
    router.actionIndex = index;
    assert.match(stripTerminalSequences(screen.render(140).join("\n")), /Read-only. Attach/);
    screen.handleInput("\r");
    await tick();
    assert.equal(router.actions, true);
    assert.equal(source.calls.length, 0);
  }
  router.actionIndex = 0;
  screen.handleInput("\r");
  await tick();
  assert.deepEqual(source.calls, [{ method: "query", input: { kind: "result", ref: ref() } }]);
  source.capabilities.control = true;
  const calls = source.calls.length;
  assert.equal((await router.control("recover")).status, "error");
  assert.equal(source.calls.length, calls);
  assert.match(router.notice, /Recovery is unavailable/);
});

test("invalid local navigation and replacement commands preserve drafts and do not issue controls", async (t) => {
  const { router, source, screen } = await setup(t);
  router.navigate("conversation", ref());
  await tick();
  const calls = source.calls.length;
  for (const command of [
    "/worker",
    "/worker missing",
    "/worker worker-1 0",
    "/worker worker-1 1 extra",
    "/assignment",
    "/assignment 99",
    "/replace new-id",
  ]) {
    router.setDraft(command);
    screen.render(100);
    screen.handleInput("\r");
    await tick();
    assert.equal(router.draft, command);
    assert.equal(router.selected?.worker, "worker-1");
    assert.equal(source.calls.length, calls);
    assert.match(router.notice, /Use \/|unavailable/);
  }
  router.navigate("conversation", ref(2));
  router.setDraft("keep the other agent's draft");
  router.navigate("conversation", ref());
  router.setDraft("/worker worker-2");
  screen.render(100);
  screen.handleInput("\r");
  await tick();
  assert.equal(router.selected?.worker, "worker-2");
  assert.equal(router.draft, "keep the other agent's draft");
  router.navigate("conversation", ref());
  assert.equal(router.draft, "");
});

test("definition previews scroll to their end and offer their own help without a composer", async (t) => {
  const source = new UiSource(uiState(1));
  const definition = definitionSchema.parse({
    schemaVersion: 1,
    name: "reader",
    handoffDescription: "Read evidence",
    instructions: Array.from({ length: 60 }, (_, i) => `Definition line ${i + 1}`).join("\n"),
  });
  source.respond = async () => ({
    status: "ok",
    response: {
      method: "query",
      result: {
        kind: "definitions",
        definitions: [{ definition, path: "/fixture/reader.md", digest: "a".repeat(64) }],
      },
    },
  });
  const { router, screen } = await setup(t, source);
  await router.showDefinition("reader");
  await source.emit(source.snapshot());
  assert.equal(router.selected, undefined, "agent updates must not replace an open definition");
  const render = () => stripTerminalSequences(screen.render(80).join("\n"));
  assert.match(render(), /Definition @reader/);
  screen.handleInput("\u001b[6~");
  assert(router.definitionScroll > 0);
  assert.doesNotMatch(render(), /Definition @reader/);
  router.scroll(10_000);
  assert.match(render(), /Definition line 60/);
  screen.handleInput("?");
  assert.match(render(), /Piñata help · Definition/);
  assert.doesNotMatch(render(), /Send message|Stop selected/);
  screen.handleInput("\u001b[6~");
  assert(router.helpScroll > 1, "PageDown scrolls a page instead of one line");
  screen.handleInput("\u001b");
  screen.handleInput("\u001b");
  assert.equal(router.screen, "fleet");
  assert.deepEqual(router.selected, ref());
  assert.equal(router.definition, undefined);
});

test("custom shortcuts cannot replace text entry, paging or reserved fleet controls", () => {
  for (const key of [
    "x",
    "shift+x",
    "space",
    "pageUp",
    "pageDown",
    "home",
    "end",
    "shift+enter",
    "ctrl+enter",
    "shift+q",
  ])
    assert.throws(() => resolveKeys({ stop: key }), /reserved|intercept message text/);
  assert.equal(resolveKeys({ stop: "f2" }).stop, "f2");
  assert.equal(resolveKeys({ stop: "ctrl+k" }).stop, "ctrl+k");
});

test("horizontal arrows enter a child branch and fold it on return", async (t) => {
  const state = uiState(4);
  state.workers["worker-2"].parentAssignment = ref();
  state.workers["worker-3"].parentAssignment = ref();
  state.assignments[assignmentKey(ref())].after = [ref(4)];
  const { router, screen } = await setup(t, new UiSource(state));
  router.navigate("fleet", ref());
  screen.render(160);

  screen.handleInput("\x1b[C");
  assert.deepEqual(router.selected, ref(2));
  screen.handleInput("\x1b[B");
  assert.deepEqual(router.selected, ref(3));
  screen.handleInput("\x1b[D");
  assert.deepEqual(router.selected, ref());
  assert.deepEqual(
    router.fleetAssignments().map(({ ref }) => ref.worker),
    ["worker-1", "worker-4"],
  );

  screen.handleInput("\x1b[C");
  assert.deepEqual(router.selected, ref());
  assert.equal(router.selectedBranchCollapsed, false);
  screen.handleInput("\x1b[B");
  assert.equal(router.focusedDependency, "prerequisites");
  screen.handleInput("\x1b[A");
  assert.equal(router.focusedDependency, undefined);
  screen.handleInput("\x1b[C");
  assert.deepEqual(router.selected, ref(2));
});

test("the dependency list can exceed the argument limit of a single push", () => {
  const state = uiState();
  state.assignments[assignmentKey(ref(2))].after = [ref()];
  const [link] = dependencyLinks(state, ref(2));
  const links = Array.from({ length: 131072 }, () => link);
  const rows = dependencyRows(state, links, () => undefined);
  assert.equal(rows.length, links.length + 1);
  assert.equal(rows[0].kind, "group");
  assert.equal(rows[1], link);
  assert.equal(rows.at(-1), link);
});

test("Fleet refreshes links after a commit or replacement snapshot and follows focus", async (t) => {
  const state = uiState(3);
  const target = ref(3);
  state.assignments[assignmentKey(target)].after = [ref(), ref(2)];
  const { source, router } = await setup(t, new UiSource(state));
  router.navigate("fleet", target);
  const links = () =>
    router
      .dependencyRows()
      .map((row) => (row.kind === "link" ? row.assignment.execution.phase : row.key));
  assert.deepEqual(links(), ["prerequisites", "queued", "queued"]);
  for (const parent of [ref(), ref(2)]) {
    source.state.assignments[assignmentKey(parent)].execution = { phase: "preparing" };
    await source.emit({
      kind: "committed",
      schemaVersion: 1,
      id: parent.worker,
      ownerEpoch: source.epoch,
      revision: ++source.state.revision,
      transition: { kind: "assignment_state", ref: parent, execution: { phase: "preparing" } },
    });
    const changed = router.dependencyRows().find((row) => row.key === assignmentKey(parent));
    assert(changed?.kind === "link");
    assert.equal(changed.assignment.execution.phase, "preparing");
  }
  for (const parent of [ref(), ref(2)])
    source.state.assignments[assignmentKey(parent)].execution = {
      phase: "ended",
      reason: "completed",
      cleanup: "confirmed",
    };
  await source.emit(source.snapshot());
  assert.deepEqual(links(), ["prerequisites"]);
  router.focusedDependency = assignmentKey(ref(2));
  assert.deepEqual(links(), ["prerequisites", "ended", "ended"]);
  router.focusedDependency = undefined;
  assert.deepEqual(links(), ["prerequisites"]);
  router.setFilter("finished");
  router.navigate("fleet", ref());
  assert.deepEqual(router.selected, ref());
  assert.deepEqual(links(), ["dependents", "queued"]);
});

test("a short prerequisite excerpt expands to include the final waiting worker", async (t) => {
  const state = uiState(100);
  const target = ref(100);
  state.assignments[assignmentKey(target)].after = Array.from({ length: 99 }, (_, i) => ref(i + 1));
  const { router } = await setup(t, new UiSource(state));
  router.navigate("fleet", target);
  const draw = () =>
    renderScreen(router, { width: 120, height: 25, paint: createPaint("terminal-default") })
      .map(stripTerminalSequences)
      .join("\n");
  assert.match(draw(), /d to expand/);
  router.details = true;
  router.inspectorFocus = true;
  draw();
  assert(router.inspectorMaxScroll > 20);
  const pages: string[] = [];
  for (let r = 0; r <= router.inspectorMaxScroll; r += 8) {
    router.inspectorScroll = r;
    pages.push(draw());
  }
  assert.match(pages.join("\n"), /worker-99\/1 \(queued\)/);
});

test("dependency drill-in opens conversations and can reveal filtered and collapsed assignments", async (t) => {
  const state = uiState(4);
  state.workers["worker-2"].parentAssignment = ref();
  state.assignments[assignmentKey(ref(3))].after = [ref(), ref(2)];
  state.assignments[assignmentKey(ref(2))].execution = {
    phase: "ended",
    reason: "completed",
    cleanup: "confirmed",
  };
  const { router, screen } = await setup(t, new UiSource(state));
  router.navigate("fleet", ref());
  router.collapse(true);
  router.navigate("fleet", ref(3));
  screen.handleInput("\x1b[B");
  assert.equal(router.focusedDependency, "prerequisites");
  screen.handleInput("\x1b[A");
  assert.deepEqual(router.selected, ref(3));
  assert.equal(
    router.focusedDependency,
    undefined,
    "Up returns from the first row to its assignment",
  );
  screen.handleInput("\x1b[C");
  screen.handleInput("\x1b[B");
  screen.handleInput("\x1b[B");
  assert.deepEqual(router.selected, ref(4), "Down from the last link selects the next assignment");
  assert.equal(router.focusedDependency, undefined);
  router.search = "worker-3";
  router.navigate("fleet", ref(3));
  const rows = screen.render(80).map(stripTerminalSequences);
  const origin = rows.findIndex((row) => /› .*worker-3\/1/.test(row));
  assert.match(rows[origin + 1], /└─ ▾ Depends on +1\/2 complete/);
  assert.match(rows[origin + 2], /○ +├─ worker-1\/1/);
  assert.match(rows[origin + 3], /✓ +└─ worker-2\/1/);
  assert.match(rows.at(-2) ?? "", /Esc/);
  screen.handleInput("d");
  assert.equal(router.inspectorFocus, true);
  screen.handleInput("\x1b[C");
  assert.equal(router.focusedDependency, undefined, "Right stays in details");
  screen.handleInput("\x1b[D");
  assert.equal(router.inspectorFocus, false);
  assert.equal(router.selectedBranchCollapsed, false, "Left leaves details without folding links");
  screen.handleInput("\x1b[C");
  assert.equal(router.focusedDependency, assignmentKey(ref()));
  screen.handleInput("\x1b[B");
  assert.equal(router.focusedDependency, assignmentKey(ref(2)));
  screen.handleInput("\x1b[D");
  assert.equal(router.focusedDependency, undefined, "Left returns directly to the assignment");
  assert.deepEqual(router.selected, ref(3));
  assert.deepEqual(
    router.dependencyRows().map((row) => row.key),
    ["prerequisites"],
    "Left folds the group even while a prerequisite is pending",
  );
  screen.handleInput("\x1b[C");
  assert.equal(router.focusedDependency, assignmentKey(ref()), "Right reopens at the first link");
  screen.handleInput("\x1b[B");
  assert.equal(router.focusedDependency, assignmentKey(ref(2)));
  assert.deepEqual(router.selected, ref(3), "Down stays inside the dependencies");

  screen.handleInput("\r");
  assert.equal(router.screen, "conversation");
  assert.deepEqual(router.selected, ref(2));
  assert.equal(router.canReturnToDependencyOrigin, false);
  router.setDraft("Trace the HTTP parser");
  screen.handleInput("\x1b");
  assert.equal(router.screen, "fleet");
  assert.deepEqual(router.selected, ref(3));
  assert.equal(router.focusedDependency, assignmentKey(ref(2)));

  screen.handleInput("\x1b[C");
  assert.equal(router.screen, "fleet");
  assert.deepEqual(router.selected, ref(2));
  assert.equal(router.draft, "Trace the HTTP parser");
  assert(router.fleetNodes().some((node) => node.assignment.ref.worker === "worker-2"));
  assert(router.collapsed.has(assignmentKey(ref())), "revealing preserves branch settings");
  assert.equal(router.filter, "unfinished");
  screen.handleInput("\x7f");
  assert.deepEqual(router.selected, ref(3));
  assert.equal(router.focusedDependency, assignmentKey(ref(2)));
  assert.equal(router.search, "worker-3");
  assert(!router.fleetNodes().some((node) => node.assignment.ref.worker === "worker-2"));

  screen.handleInput("\x1b[A");
  screen.handleInput("\x1b[A");
  assert.equal(router.focusedDependency, "prerequisites");
  screen.handleInput("\r");
  const collapsed = screen.render(80).map(stripTerminalSequences);
  assert.doesNotMatch(collapsed.join("\n"), /✓ +└─ worker-2\/1/);
  const click = (rows: string[], label: string) => {
    const row = rows.findIndex((line) => line.includes(label));
    assert(row >= 0, label);
    assert.deepEqual(
      screen.handleMouse({
        type: "click",
        button: "left",
        x: 8,
        y: row,
        screenX: 8,
        screenY: row,
        shift: false,
        alt: false,
        ctrl: false,
        width: 80,
        height: rows.length,
      }),
      { handled: true, focus: true, render: true },
    );
  };
  click(collapsed, "▸ Depends on");
  click(screen.render(80).map(stripTerminalSequences), "└─ worker-2/1");
  assert.equal(router.screen, "conversation");
  assert.deepEqual(router.selected, ref(2));
  assert.equal(router.draft, "Trace the HTTP parser");
  screen.handleInput("\x1b");
  assert.equal(router.focusedDependency, assignmentKey(ref(2)));
});

test("returning from a linked conversation restores the viewport and open groups across settlements", async (t) => {
  const state = uiState(24);
  const origin = ref(23);
  const link = ref(17);
  state.assignments[assignmentKey(origin)].after = Array.from({ length: 20 }, (_, index) =>
    ref(index + 1),
  );
  state.assignments[assignmentKey(ref(24))].after = [origin];
  const { source, router, screen } = await setup(t, new UiSource(state));
  router.navigate("fleet", origin);
  screen.handleInput("\x1b[C");
  assert.equal(router.focusedDependency, "prerequisites", "two groups offer a choice");
  screen.handleInput("\x1b[C");
  for (let index = 1; index < 17; index++) screen.handleInput("\x1b[B");
  const selectedRow = () =>
    screen
      .render(80)
      .map(stripTerminalSequences)
      .findIndex((row) => /^\s*› .*worker-17\/1/.test(row));
  const row = selectedRow();
  const scroll = router.fleetScroll;
  assert(row >= 0 && scroll > 0);
  screen.handleInput("\r");
  assert.equal(router.screen, "conversation");
  assert.deepEqual(router.selected, link);

  for (const target of [origin, ref(24)])
    source.state.assignments[assignmentKey(target)].execution = {
      phase: "ended",
      reason: "completed",
      cleanup: "confirmed",
    };
  await source.emit(source.snapshot());
  screen.handleInput("\x1b");
  assert.equal(router.screen, "fleet");
  assert.deepEqual(router.selected, origin, "the origin can finish while the transcript is open");
  assert.equal(router.focusedDependency, assignmentKey(link));
  assert.equal(selectedRow(), row);
  assert.equal(router.fleetScroll, scroll);
  assert(
    router
      .dependencyRows()
      .some((item) => item.kind === "group" && item.group === "dependents" && item.expanded),
  );
});

test("widget and Fleet show the actual outcome immediately and retire decoration by wall time", async () => {
  let now = 0;
  await withDemoFleet(async (source) => {
    const views = (["full", "full", "reduced", "off"] as const).map(
      (motion) => new ScreenRouter(source, { now: () => now, ui: { motion } }),
    );
    const [widget, fleet, quiet, off] = views;
    const paint = createPaint("terminal-default");
    const hitRows = new Map<number, AssignmentRef>();
    const render = (router: ScreenRouter) =>
      renderScreen(router, { width: 100, height: 20, paint, hitRows });
    try {
      for (const router of views) await router.start();
      for (const worker of ["scout", "review"]) {
        const ref = { run: source.run, worker, assignment: 1 };
        const key = assignmentKey(ref);
        const deadline = AbortSignal.timeout(5000);
        while (
          !views.every((router) => router.state.assignments[key]?.execution.phase === "running")
        ) {
          deadline.throwIfAborted();
          await tick();
        }
        fleet.navigate("fleet", ref);
        for (const router of views)
          assert(
            render(router).some((line) => line.includes(worker + "/1") && /running/i.test(line)),
          );
        const reply = await source.request({
          method: "execute",
          input: {
            requestId: "finish-" + worker,
            command: {
              kind: "steer",
              worker,
              messageId: "message-" + worker,
              text: "Finish this assignment",
            },
          },
        });
        assert.equal(reply.status, "ok");
        await source.request({ method: "wait", input: { targets: [ref] } }, deadline);
        while (
          !views.every((router) => router.state.assignments[key]?.execution.phase === "ended")
        ) {
          deadline.throwIfAborted();
          await tick();
        }
        assert(!fleet.fleetAssignments().some((a) => a.ref.worker === worker));
        assert.equal(off.completions.size, 0);
        const completed = (router: ScreenRouter) => {
          const rows = render(router);
          const row = rows.findIndex(
            (line) => line.includes(worker + "/1") && /completed/i.test(line),
          );
          assert(row >= 0, rows.join("\n"));
          assert.doesNotMatch(rows[row], /running/i);
          if (router === fleet) {
            assert(!hitRows.has(row), "a departure cannot forward input to the next assignment");
            for (const [index, target] of hitRows)
              assert(rows[index].includes(target.worker + "/" + target.assignment));
          }
          return rows[row];
        };
        const initialRows = [widget, fleet].map(completed);
        const selection = fleet.selected;
        const quietRow = completed(quiet);
        assert.match(quietRow, /✓/);
        now += 100;
        assert.equal(completed(quiet), quietRow);
        now += 160;
        assert.equal(quiet.completions.size, 1);
        render(quiet);
        assert.equal(quiet.completions.size, 0);
        for (const [i, router] of [widget, fleet].entries()) {
          const line = completed(router);
          assert.match(line, /✦ ✓ ✦/);
          const label = worker + "/1";
          assert.equal(
            line.slice(line.indexOf(label)),
            initialRows[i].slice(initialRows[i].indexOf(label)),
          );
        }
        assert.deepEqual(fleet.selected, selection);
        now += 160;
        assert.match(completed(widget), /✓/);
        assert.match(completed(fleet), /✓/);
        let repainted = false;
        const unsubscribe = widget.onChange(() => {
          repainted = true;
        });
        try {
          now += worker === "scout" ? 20 : 2000;
          while (widget.completions.size) {
            deadline.throwIfAborted();
            await tick();
          }
          assert(repainted, "a mounted widget gets a final redraw, including after a stall");
        } finally {
          unsubscribe();
        }
        render(fleet);
        assert.equal(fleet.completions.size, 0);
      }
      assert.deepEqual(render(widget), []);
      assert.match(render(fleet).join("\n"), /No unfinished work/);
      fleet.setFilter("finished");
      assert.match(render(fleet).join("\n"), /review\/1 +Completed/);
    } finally {
      for (const router of views) router.dispose();
    }
  });
});

test("offline demo consumes a correction, releases review and preserves the coordinator's place", async () => {
  await withDemoFleet(async (source) => {
    let now = 0;
    const router = new ScreenRouter(source, { now: () => now });
    async function waitForRunning(worker: string) {
      const deadline = AbortSignal.timeout(5000);
      while (
        !Object.values(router.state.assignments).some(
          (a) => a.ref.worker === worker && a.execution.phase === "running",
        )
      ) {
        deadline.throwIfAborted();
        await tick();
      }
    }
    try {
      await router.start();
      await waitForRunning("scout");
      const review = { run: source.run, worker: "review", assignment: 1 };
      router.navigate("fleet", review);
      router.followDependency(assignmentKey({ ...review, worker: "scout" }));
      router.navigate("conversation");
      assert.equal(router.selected?.worker, "scout");
      const loaded = AbortSignal.timeout(5000);
      while (router.conversation().loading) {
        loaded.throwIfAborted();
        await tick();
      }
      assert.equal(router.conversation().error, undefined);
      assert.match(JSON.stringify(router.conversation().page?.entries), /CLI parser/);
      router.setDraft("Trace the HTTP parser");
      const reply = await router.submit();
      assert.equal(reply.status, "ok");
      // Wait on the exact assignment, including cleanup, just as the coordinator does.
      await source.request(
        { method: "wait", input: { targets: [router.selected] } },
        AbortSignal.timeout(5000),
      );
      router.navigate("fleet");
      router.returnToDependencyOrigin();
      assert.deepEqual(router.selected, review);
      assert.match(router.handoff(false) ?? "", /◆.*review ready/);
      assert.match(router.handoff(true) ?? "", /scout -> review ready/);
      router.motion = "off";
      assert.equal(router.handoff(false), undefined);
      router.motion = "full";
      now += 2500;
      assert.equal(router.handoff(false), undefined);
      assert(
        Object.values(router.state.inbox).some((m) => m.kind === "steer" && m.state === "consumed"),
      );
      const scout = Object.values(router.state.results)[0].result;
      assert.match(scout.summary, /Correction received/);
      await waitForRunning("review");
      router.navigate("conversation", review);
      router.setDraft("Finish the review");
      await router.submit();
      await source.request(
        { method: "wait", input: { targets: [review] } },
        AbortSignal.timeout(5000),
      );
      router.setFilter("finished");
      router.navigate("fleet", review);
      assert.match(
        stripTerminalSequences(
          renderScreen(router, {
            width: 140,
            height: 40,
            paint: createPaint("terminal-default"),
          }).join("\n"),
        ),
        /Review complete/,
      );
    } finally {
      router.dispose();
    }
  });
});

test("a 30-column conversation keeps worker, access, read-only state and the full context percentage", async (t) => {
  const source = new UiSource(uiState(1));
  source.capabilities.control = false;
  source.capabilities.live = false;
  source.state.workers["worker-1"].workspace = "worktree";
  const key = assignmentKey(ref());
  source.state.assignments[key].execution = {
    phase: "ended",
    reason: "completed",
    cleanup: "confirmed",
  };
  source.state.contextUsage[key] = {
    tokens: 100,
    window: 100,
    percent: 100,
    source: "fixture",
    timestamp: 0,
  };
  const { router, screen, terminal } = await setup(t, source);
  router.navigate("conversation", ref());
  await tick();
  router.transcriptFocus = true;
  router.conversation().follow = false;
  terminal.rows = 18;
  for (const outer of [120, 60, 30, 60, 30, 120]) {
    terminal.columns = outer;
    const rows = screen.render(outer).map(stripTerminalSequences);
    assert.match(rows[0], /worker-1\/1.*read-only/);
    assert.match(rows[0], /completed|done/);
    assert.match(rows[1], /worktree.*write.*100\.0%/);
    assert.match(rows.join("\n"), /TRANSCRIPT.*history/);
    assert(rows.every((row) => visibleWidth(row) <= outer));
  }
  router.conversation().newOutput = true;
  for (const ascii of [true, false]) {
    for (const width of [28, 29, 30, 31, 32, 36, 40, 49, 50, 58, 118]) {
      const rows = renderScreen(router, {
        width,
        height: 18,
        paint: createPaint("one-light"),
        ascii,
      }).map(stripTerminalSequences);
      assert.match(rows[0], /worker-1\/1.*read-only/);
      assert.match(rows[1], /worktree.*write.*100\.0%/);
      assert.match(rows.join("\n"), /TRANSCRIPT.*new/);
      assert(rows.every((row) => visibleWidth(row) <= width));
    }
  }
});

test("a narrow transcript shows unconfirmed cleanup along with the read-only badge", async (t) => {
  const source = new UiSource(uiState(1));
  source.capabilities.control = false;
  source.state.assignments[assignmentKey(ref())].execution = {
    phase: "ended",
    reason: "interrupted",
    cleanup: "unconfirmed",
  };
  const { router } = await setup(t, source);
  router.navigate("conversation", ref());
  await tick();
  const rows = renderScreen(router, {
    width: 28,
    height: 14,
    paint: createPaint("terminal-default"),
  });
  assert.match(rows[1], /interrupted.*read-only/);
  assert.match(rows.slice(0, 3).join("\n"), /cleanup unconfirmed/);
  assert.match(rows[0], /worker.+1\/1/);
});

test("a long read-only history keeps both ends of the worker ID on a narrow terminal", async (t) => {
  const source = new UiSource(uiState(1));
  source.capabilities.control = false;
  const { workers, assignments, latest } = source.state;
  const selected = { ...ref(), worker: "indexer-for-parser-files-77", assignment: 999 };
  workers[selected.worker] = { ...workers["worker-1"], id: selected.worker };
  assignments[assignmentKey(selected)] = {
    ...assignments[assignmentKey(ref())],
    ref: selected,
    sequence: 999,
    execution: { phase: "ended", reason: "completed", cleanup: "confirmed" },
  };
  latest[selected.worker] = 1000;
  const { router } = await setup(t, source);
  router.navigate("conversation", selected);
  await tick();
  for (const ascii of [true, false]) {
    const rows = renderScreen(router, {
      width: 28,
      height: 14,
      paint: createPaint("terminal-default"),
      ascii,
    });
    assert.match(rows[0], /^index.*77\/999 of 1000/);
    assert.match(rows[1], /completed.*read-only/);
    assert(rows.every((row) => visibleWidth(row) <= 28));
  }
});

test("overlay frames paint once and supply Pi styles to Fleet previews and conversations", async (t) => {
  const router = new ScreenRouter(new UiSource());
  const terminal = new MemoryTerminal();
  const tui = new TuiAltScreen(terminal);
  tui.requestRender = () => {};
  let backgrounds = 0;
  let presentations = 0;
  const paint = createPaint("one-light");
  const screen = new PinataScreen({
    tui,
    router,
    main() {},
    paint: () => (token, text) => {
      if (token === "background") backgrounds++;
      return paint(token, text);
    },
    presentation() {
      presentations++;
      return undefined;
    },
  });
  t.after(() => {
    screen.dispose();
    router.dispose();
  });
  for (const width of [120, 60, 30, 2, 1]) {
    terminal.columns = width;
    for (const page of ["main", "fleet", "conversation"] as const) {
      router.navigate(page, ref());
      await tick();
      backgrounds = presentations = 0;
      const rows = screen.render(width);
      assert.equal(backgrounds, rows.length);
      assert.equal(presentations, page === "main" ? 0 : 1);
      assert(rows.every((row) => visibleWidth(row) === width));
    }
  }
  router.help = true;
  presentations = 0;
  screen.render(60);
  assert.equal(presentations, 0);
});

test("a 30-column disconnect keeps drafts and shows the complete reconnect command when available", async (t) => {
  for (const reconnect of [true, false]) {
    const source = new UiSource(uiState(1));
    if (reconnect)
      Object.assign(source, {
        async reconnect() {
          source.epoch = "new-owner";
          for (const notify of source.connections) notify(true);
        },
      });
    const { router, screen } = await setup(t, source);
    router.navigate("conversation", ref());
    await tick();
    router.setDraft("Retained draft");
    for (const notify of source.connections) notify(false);
    const frame = (width: number) => stripTerminalSequences(screen.render(width).join("\n"));
    assert.match(
      frame(30),
      reconnect ? /Disconnected\. \/reconnect/ : /Disconnected\. Drafts kept/,
    );
    assert.match(frame(120), /pending receipt IDs are retained/);
    assert.equal(frame(120).includes("/reconnect"), reconnect);
    if (reconnect) await router.reconnect();
    else for (const notify of source.connections) notify(true);
    assert.match(frame(30), /Reconnected\. Drafts kept\./);
    assert.deepEqual(router.selected, ref());
    assert.equal(router.draft, "Retained draft");
    router.notice = "A new status";
    assert.match(frame(30), /A new status/);
  }
});
