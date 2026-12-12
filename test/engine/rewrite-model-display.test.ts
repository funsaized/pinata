import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { CoreState } from "../../engine/contracts/index.ts";
import { describeReply } from "../../engine/headless/human.ts";
import { createPaint } from "../../engine/ui/palette.ts";
import { renderScreen } from "../../engine/ui/render.ts";
import { ScreenRouter } from "../../engine/ui/router.ts";
import { UiSource, uiState } from "./rewrite-ui-fixture.ts";

function status(state: CoreState): string {
  return describeReply({
    status: "ok",
    response: { method: "query", result: { kind: "status", state } },
  });
}

test("saved status identifies who chose the model and where configured values came from", () => {
  const state = uiState();
  const worker = state.workers["worker-2"];
  worker.model = { provider: "stub", id: "small", thinking: "high" };
  assert.match(status(state), /Model +stub\/small \| high$/);
  worker.modelSource = { kind: "parent" };
  assert.match(status(state), /inherited from coordinator$/);
  worker.modelSource = { kind: "task" };
  assert.match(status(state), /requested by coordinator$/);
  worker.parentAssignment = Object.values(state.assignments)[0].ref;
  assert.match(status(state), /requested by worker-1\/1$/);
  worker.modelSource = { kind: "parent" };
  assert.match(status(state), /inherited from worker-1\/1$/);
  worker.modelSource = { kind: "definition" };
  assert.match(status(state), /@fixture definition$/);
  worker.modelSource = { kind: "agent-config", layer: "personal" };
  assert.match(status(state), /personal models\.fixture$/);
  worker.modelSource = { kind: "default-config", layer: "run" };
  assert.match(status(state), /run models\.default$/);
  worker.modelSource = { kind: "fallback", index: 2 };
  assert.match(status(state), /fallback #2$/);
});

test("Fleet and status preserve the selected model when the backend reports different thinking", async (t) => {
  const state = uiState(1);
  const worker = state.workers["worker-1"];
  worker.model = { provider: "stub", id: "\x1b[31msmall\x1b[0m", thinking: "high" };
  worker.modelSource = { kind: "agent-config", layer: "project" };
  const assignment = Object.values(state.assignments)[0];
  assignment.execution = { phase: "running" };
  const { ref } = assignment;
  state.attempts.first = {
    attempt: { id: "first", ref, ordinal: 1, backend: worker.backend, ownerEpoch: "owner" },
    model: worker.model,
    enrollmentEvidence: [],
    responses: {},
    usageObservations: [],
  };
  assert.doesNotMatch(status(state), /Observed/);
  state.attempts.first.model = { ...worker.model, thinking: "off" };
  const human = status(state);
  assert(!human.includes("\x1b"));
  assert.match(
    human,
    /Model +stub\/small \| high \| project models\.fixture\n +Observed +stub\/small \| off/,
  );

  const router = new ScreenRouter(new UiSource(state));
  t.after(() => router.dispose());
  await router.start();
  router.navigate("fleet", ref);
  function render(width: number, ascii: boolean) {
    const rows = renderScreen(router, { width, height: 50, ascii, paint: createPaint("pinata") });
    assert(rows.every((row) => visibleWidth(row) <= width));
    return rows.map(stripTerminalSequences).join("\n");
  }
  assert.match(render(180, false), /stub\/small · high · project models\.fixture/);
  router.details = true;
  const narrow = render(40, true);
  assert.match(narrow, /Model +stub\/small \| high\s+Source +project models\.fixture/);
  assert.match(narrow, /Observed +stub\/small \| off/);
  assert.doesNotMatch(narrow, /·/);
});
