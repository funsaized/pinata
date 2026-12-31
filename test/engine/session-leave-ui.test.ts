import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import type { LeavePlan } from "../../engine/contracts/runtime.ts";
import { agentActions } from "../../engine/ui/panels.ts";
import { PinataScreen } from "../../engine/ui/screen.ts";
import { startRouter } from "./rewrite-router-fixture.ts";
import { MemoryTerminal, tick, UiSource, uiState } from "./rewrite-ui-fixture.ts";

test("Leave running asks about exact token spend and mixed stops, then switches to the saved view", async (t) => {
  const state = uiState(3);
  const [keep, stop] = Object.values(state.assignments);
  keep.execution = { phase: "running" };
  stop.execution = { phase: "running" };
  Object.assign(state.workers[keep.ref.worker], { backend: "process", lifetime: "surviving" });
  const saved = new UiSource(state);
  Object.assign(saved.capabilities, { live: false, control: false, recover: false });
  const plan: LeavePlan = { keep: [keep.ref], stop: [stop.ref], queued: 1, ownerEpoch: "original" };
  let eligible = false;
  const confirmed: LeavePlan[] = [];
  const source = Object.assign(new UiSource(state), {
    leavePlan: () => (eligible ? plan : undefined),
    async leaveRunning(review: LeavePlan) {
      confirmed.push(review);
      await tick();
      return saved;
    },
  });
  const router = await startRouter(t, source);
  router.navigate("fleet");
  const terminal = new MemoryTerminal();
  const tui = new TuiAltScreen(terminal);
  tui.requestRender = () => {};
  const screen = new PinataScreen({ tui, router, main() {} });
  t.after(() => screen.dispose());
  const menuIndex = () => agentActions(router).findIndex((action) => action.kind === "leave");
  assert.equal(menuIndex(), -1);
  eligible = true;
  const frame = (width: number, height = 20) => {
    terminal.rows = height;
    const rows = screen.render(width).map(stripTerminalSequences);
    assert(rows.every((row) => visibleWidth(row) <= width));
    assert.equal(rows.length, height);
    return rows.join("\n");
  };
  const review = () => {
    screen.handleInput("a");
    router.actionIndex = menuIndex();
    assert.match(frame(60), /Leave running/);
    screen.handleInput("\r");
  };
  review();
  for (const width of [30, 80, 120]) {
    const output = frame(width);
    assert.match(output, /Keep 1 running .* Stop 1/);
    assert.match(output, /May keep spending tokens\s+worker-1\/1/);
    assert.match(output, /Must stop\s+worker-2\/1/);
    assert.match(output, /1 queued/);
    assert.match(output, /Questions and child/);
    assert.match(output, /y confirm .* Esc stay/);
  }
  assert.match(frame(30, 7), /worker-1\/1/);
  screen.handleInput("\u001b[6~");
  assert.match(frame(30, 7), /worker-2\/1/);
  screen.handleInput("\u001b[6~");
  assert.match(frame(30, 7), /Questions and child/);
  screen.handleInput("\r");
  screen.handleInput("\u001b");
  assert.deepEqual(confirmed, []);
  review();
  plan.ownerEpoch = "replacement";
  screen.handleInput("y");
  assert.deepEqual(confirmed, []);
  assert.match(router.notice, /Fleet changed/);
  review();
  screen.handleInput("y");
  screen.handleInput("y");
  screen.handleInput("a");
  await tick();
  await tick();
  assert.deepEqual(confirmed, [plan]);
  assert.equal(router.source, saved);
  assert.equal(source.listeners.size, 0);
  assert.equal(saved.listeners.size, 1);
  assert.equal(menuIndex(), -1);
  assert.deepEqual(source.calls, []);
});
